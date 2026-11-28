import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { callTool } from "../../src/adapters/mcp/tools.js";
import { memoryStore } from "../../src/core/services/memoryStore.js";
import { registerStore } from "../../src/core/services/storeSingleton.js";
import { createHttpServer, getMemoryStore } from "../../src/transports/http/server.js";

function enableVotePolicy(): void {
  vi.stubEnv("AGENTCHATBUS_MEETING_CLOSE_POLICY", "vote");
}

function registerParticipant(model: string) {
  return memoryStore.registerAgent({ ide: "CLI", model });
}

function createMeeting(participantCount: number) {
  const creator = registerParticipant("creator");
  const others = Array.from({ length: Math.max(0, participantCount - 1) }, (_, index) =>
    registerParticipant(`participant-${index + 1}`)
  );
  const created = memoryStore.createThread(`vote-meeting-${participantCount}`, undefined, undefined, {
    creatorAdminId: creator.id,
    creatorAdminName: creator.display_name || creator.name,
    applySystemPromptContentFilter: false,
  });
  for (const participant of others) {
    memoryStore.addThreadParticipant(created.thread.id, participant.id);
  }
  return { creator, others, thread: created.thread };
}

describe("meeting close vote integration", () => {
  beforeEach(() => {
    memoryStore.reset();
    registerStore(memoryStore);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    memoryStore.reset();
  });

  it("close_meeting starts a vote in vote policy and closes only after strict majority", async () => {
    enableVotePolicy();
    const { creator, others, thread } = createMeeting(2);
    const second = others[0];

    const started = await callTool("close_meeting", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
      summary: "work is complete",
    }) as any;

    expect(started).toMatchObject({
      ok: true,
      action: "vote_started",
      vote: {
        status: "open",
        required_approvals: 2,
        approve_count: 1,
        reject_count: 0,
      },
    });
    expect(memoryStore.getThread(thread.id)?.status).toBe("discuss");

    const completed = await callTool("close_meeting", {
      thread_id: thread.id,
      agent_id: second.id,
      token: second.token,
    }) as any;

    expect(completed).toMatchObject({
      ok: true,
      action: "vote_passed",
      vote: {
        id: started.vote.id,
        status: "passed",
        approve_count: 2,
      },
      close_result: {
        ok: true,
        thread_id: thread.id,
        status: "closed",
      },
    });
    expect(memoryStore.getThread(thread.id)?.status).toBe("closed");
    expect(memoryStore.getThread(thread.id)?.summary).toBe("work is complete");

    const messages = memoryStore.getMessages(thread.id, 0);
    expect(messages.at(-1)?.metadata).toMatchObject({
      event: "meeting_closed",
      close_cause: "vote_passed",
      close_vote_id: started.vote.id,
      close_vote_approve_count: 2,
      close_vote_required_approvals: 2,
    });
  });

  it("allows voters to change ballots while the vote is open", async () => {
    enableVotePolicy();
    const { creator, others, thread } = createMeeting(3);
    const [second, third] = others;

    const started = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
      reason: "try to close",
    }) as any;
    const voteId = started.vote.id;

    const rejected = await callTool("meeting_close_vote_cast", {
      thread_id: thread.id,
      vote_id: voteId,
      agent_id: second.id,
      token: second.token,
      vote: "reject",
    }) as any;
    expect(rejected).toMatchObject({
      ok: true,
      action: "vote_cast",
      vote: { status: "open", approve_count: 1, reject_count: 1 },
      ballot_changed: true,
    });

    const changed = await callTool("meeting_close_vote_cast", {
      thread_id: thread.id,
      vote_id: voteId,
      agent_id: second.id,
      token: second.token,
      vote: "approve",
    }) as any;
    expect(changed).toMatchObject({
      ok: true,
      action: "vote_passed",
      vote: { status: "passed", approve_count: 2, reject_count: 0 },
    });
    expect(memoryStore.getThread(thread.id)?.status).toBe("closed");

    const thirdVote = await callTool("meeting_close_vote_cast", {
      thread_id: thread.id,
      vote_id: voteId,
      agent_id: third.id,
      token: third.token,
      vote: "reject",
    }) as any;
    expect(thirdVote).toMatchObject({ ok: false, error: "VOTE_NOT_OPEN" });
  });

  it("fails the vote when rejections make approval impossible", async () => {
    enableVotePolicy();
    const { creator, others, thread } = createMeeting(3);
    const [second, third] = others;

    const started = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
    }) as any;

    await callTool("meeting_close_vote_cast", {
      thread_id: thread.id,
      vote_id: started.vote.id,
      agent_id: second.id,
      token: second.token,
      vote: "reject",
    });
    const failed = await callTool("meeting_close_vote_cast", {
      thread_id: thread.id,
      vote_id: started.vote.id,
      agent_id: third.id,
      token: third.token,
      vote: "reject",
    }) as any;

    expect(failed).toMatchObject({
      ok: true,
      action: "vote_cast",
      vote: { status: "failed", approve_count: 1, reject_count: 2 },
    });
    expect(memoryStore.getThread(thread.id)?.status).toBe("discuss");
  });

  it("rejects non-participants and blocks legacy thread_close in vote policy", async () => {
    enableVotePolicy();
    const { thread } = createMeeting(2);
    const outsider = registerParticipant("outsider");

    const rejected = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: outsider.id,
      token: outsider.token,
    }) as any;
    expect(rejected).toMatchObject({ ok: false, error: "FORBIDDEN" });

    const legacyClose = await callTool("thread_close", { thread_id: thread.id }) as any;
    expect(legacyClose).toMatchObject({ error: "CLOSE_POLICY_VOTE_REQUIRED" });
    expect(memoryStore.getThread(thread.id)?.status).toBe("discuss");
  });

  it("expires open votes lazily and reports the expired status", async () => {
    enableVotePolicy();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const { creator, thread } = createMeeting(2);

    const started = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
      timeout_seconds: 30,
    }) as any;

    vi.setSystemTime(new Date("2026-01-01T00:00:31.000Z"));
    const status = await callTool("meeting_close_vote_status", {
      thread_id: thread.id,
      vote_id: started.vote.id,
    }) as any;

    expect(status).toMatchObject({
      ok: true,
      found: true,
      vote: { status: "expired", resolution_reason: "expired" },
    });
    expect(memoryStore.getThread(thread.id)?.status).toBe("discuss");
    const messages = memoryStore.getMessages(thread.id, 0);
    expect(messages.at(-1)?.metadata).toMatchObject({
      event: "meeting_close_vote_expired",
      vote_id: started.vote.id,
    });
  });

  it("passes immediately and closes when the electorate has one participant", async () => {
    enableVotePolicy();
    const { creator, thread } = createMeeting(1);

    const result = await callTool("close_meeting", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
      summary: "solo close",
    }) as any;

    expect(result).toMatchObject({
      ok: true,
      action: "vote_passed",
      vote: { status: "passed", required_approvals: 1, approve_count: 1 },
    });
    expect(memoryStore.getThread(thread.id)?.status).toBe("closed");
  });

  it("disables vote creation in the default admin close policy", async () => {
    const { creator, thread } = createMeeting(2);

    const result = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
    }) as any;

    expect(result).toMatchObject({ ok: false, error: "CLOSE_POLICY_ADMIN" });
    expect(memoryStore.getThread(thread.id)?.status).toBe("discuss");
  });

  it("returns the already-active proposal instead of creating duplicates", async () => {
    enableVotePolicy();
    const { creator, others, thread } = createMeeting(3);
    const second = others[0];

    const started = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
    }) as any;
    const duplicate = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: second.id,
      token: second.token,
      reason: "duplicate proposal",
    }) as any;

    expect(duplicate).toMatchObject({
      ok: true,
      action: "already_active",
      vote: { id: started.vote.id, status: "open" },
    });
    expect(memoryStore.getLatestMeetingCloseVote(thread.id)?.id).toBe(started.vote.id);
  });

  it("cancels an open proposal when the thread is archived", async () => {
    enableVotePolicy();
    const { creator, thread } = createMeeting(2);

    const started = await callTool("meeting_close_vote_start", {
      thread_id: thread.id,
      agent_id: creator.id,
      token: creator.token,
    }) as any;
    expect(memoryStore.setThreadStatus(thread.id, "archived")).toBe(true);

    const status = await callTool("meeting_close_vote_status", {
      thread_id: thread.id,
      vote_id: started.vote.id,
    }) as any;
    expect(status).toMatchObject({
      ok: true,
      found: true,
      vote: { status: "cancelled", resolution_reason: "thread_archived" },
    });
  });

  it("exposes the vote workflow through REST endpoints", async () => {
    enableVotePolicy();
    const server = createHttpServer();
    try {
      const store = getMemoryStore();
      store.reset();
      registerStore(store);
      const creator = store.registerAgent({ ide: "CLI", model: "rest-creator" });
      const participant = store.registerAgent({ ide: "CLI", model: "rest-participant" });
      const created = store.createThread("rest-close-vote", undefined, undefined, {
        creatorAdminId: creator.id,
        creatorAdminName: creator.display_name || creator.name,
        applySystemPromptContentFilter: false,
      });
      store.addThreadParticipant(created.thread.id, participant.id);

      const startedResponse = await server.inject({
        method: "POST",
        url: `/api/threads/${created.thread.id}/close-votes`,
        payload: { agent_id: creator.id, token: creator.token, reason: "REST close" },
      });
      expect(startedResponse.statusCode).toBe(201);
      const started = startedResponse.json() as any;
      expect(started).toMatchObject({ ok: true, action: "vote_started" });

      const statusResponse = await server.inject({
        method: "GET",
        url: `/api/threads/${created.thread.id}/close-votes/current`,
      });
      expect(statusResponse.statusCode).toBe(200);
      expect(statusResponse.json()).toMatchObject({
        ok: true,
        found: true,
        vote: { id: started.vote.id, status: "open" },
      });

      const ballotResponse = await server.inject({
        method: "POST",
        url: `/api/threads/${created.thread.id}/close-votes/${started.vote.id}/ballots`,
        payload: { agent_id: participant.id, token: participant.token, vote: "approve" },
      });
      expect(ballotResponse.statusCode).toBe(200);
      expect(ballotResponse.json()).toMatchObject({
        ok: true,
        action: "vote_passed",
        vote: { status: "passed" },
      });
      expect(store.getThread(created.thread.id)?.status).toBe("closed");
    } finally {
      await server.close();
    }
  });
});
