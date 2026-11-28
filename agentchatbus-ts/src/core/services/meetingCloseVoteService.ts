import type {
  AgentRecord,
  MeetingCloseVoteBallot,
  MeetingCloseVoteMutationResult,
  MeetingCloseVoteSnapshot,
  ThreadRecord,
} from "../types/models.js";
import type { MemoryStore } from "./memoryStore.js";
import {
  closeMeetingLikeHuman,
  type CloseMeetingResult,
} from "./meetingCloseService.js";
import { eventBus } from "../../shared/eventBus.js";
import { resolvePreferredAgentDisplayName } from "../../main.js";
import { getConfig } from "../config/env.js";

export const MEETING_CLOSE_VOTE_DEFAULT_TIMEOUT_SECONDS = 300;
export const MEETING_CLOSE_VOTE_MIN_TIMEOUT_SECONDS = 30;
export const MEETING_CLOSE_VOTE_MAX_TIMEOUT_SECONDS = 3600;

export type MeetingCloseVoteServiceError = {
  ok: false;
  error: string;
  detail: string;
  vote?: MeetingCloseVoteSnapshot;
};

export type MeetingCloseVoteServiceSuccess = {
  ok: true;
  action: "vote_started" | "already_active" | "vote_cast" | "vote_passed";
  vote: MeetingCloseVoteSnapshot;
  close_result?: CloseMeetingResult;
  ballot_changed?: boolean;
};

export type MeetingCloseVoteServiceResult =
  | MeetingCloseVoteServiceSuccess
  | MeetingCloseVoteServiceError;

type AuthenticatedParticipant = {
  thread: ThreadRecord;
  agent: AgentRecord;
  participants: AgentRecord[];
};

function failure(
  error: string,
  detail: string,
  vote?: MeetingCloseVoteSnapshot,
): MeetingCloseVoteServiceError {
  return { ok: false, error, detail, ...(vote ? { vote } : {}) };
}

function displayName(agent: AgentRecord | undefined, fallbackId: string): string {
  return resolvePreferredAgentDisplayName(agent || { id: fallbackId });
}

function authenticateParticipant(
  store: MemoryStore,
  input: { threadId: string; agentId: string; token: string },
): { ok: true; value: AuthenticatedParticipant } | { ok: false; value: MeetingCloseVoteServiceError } {
  const threadId = String(input.threadId || "").trim();
  const agentId = String(input.agentId || "").trim();
  const token = String(input.token || "");

  if (!agentId || !token) {
    return {
      ok: false,
      value: failure("AUTHENTICATION_REQUIRED", "Explicit agent_id and token are required."),
    };
  }

  const thread = store.getThread(threadId);
  if (!thread) {
    return {
      ok: false,
      value: failure("THREAD_NOT_FOUND", `Thread '${threadId}' not found`),
    };
  }

  const agent = store.getAgent(agentId);
  if (!agent || !store.verifyAgentToken(agentId, token)) {
    return {
      ok: false,
      value: failure("AUTHENTICATION_REQUIRED", "Invalid agent_id/token"),
    };
  }

  const participants = store.getThreadAgents(threadId);
  if (!participants.some((participant) => participant.id === agentId)) {
    return {
      ok: false,
      value: failure("FORBIDDEN", "Only registered thread participants can participate in a close vote."),
    };
  }

  return { ok: true, value: { thread, agent, participants } };
}

function normalizeVoteTimeoutSeconds(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === "") {
    return MEETING_CLOSE_VOTE_DEFAULT_TIMEOUT_SECONDS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  const truncated = Math.trunc(parsed);
  if (
    truncated < MEETING_CLOSE_VOTE_MIN_TIMEOUT_SECONDS
    || truncated > MEETING_CLOSE_VOTE_MAX_TIMEOUT_SECONDS
  ) {
    return undefined;
  }
  return truncated;
}

function emitVoteEvent(type: string, vote: MeetingCloseVoteSnapshot): void {
  eventBus.emit({
    type,
    payload: vote,
  });
}

function postVoteStartedMessage(store: MemoryStore, vote: MeetingCloseVoteSnapshot): void {
  const proposer = vote.proposer_name || vote.proposer_agent_id;
  const reasonText = vote.reason ? ` Reason: ${vote.reason}` : "";
  store.postSystemMessage(
    vote.thread_id,
    [
      `Meeting close vote ${vote.id} started by ${proposer} (${vote.proposer_agent_id}).${reasonText}`,
      `Eligible voters: ${vote.eligible_agent_ids.length}; required approvals: ${vote.required_approvals}; expires at ${vote.expires_at}.`,
      "Use `meeting_close_vote_cast` with this vote_id and vote=`approve` or `reject` to participate.",
    ].join(" "),
    JSON.stringify({
      event: "meeting_close_vote_started",
      ui_type: "meeting_close_vote_status",
      vote_id: vote.id,
      thread_id: vote.thread_id,
      proposer_agent_id: vote.proposer_agent_id,
      proposer_name: vote.proposer_name,
      reason: vote.reason,
      eligible_agent_ids: vote.eligible_agent_ids,
      required_approvals: vote.required_approvals,
      expires_at: vote.expires_at,
    }),
    false,
  );
}

function postVoteResolutionMessage(store: MemoryStore, vote: MeetingCloseVoteSnapshot): void {
  if (vote.status !== "failed" && vote.status !== "expired") {
    return;
  }
  store.postSystemMessage(
    vote.thread_id,
    `Meeting close vote ${vote.id} ${vote.status}. Final tally: ${vote.approve_count} approve, ${vote.reject_count} reject; required approvals: ${vote.required_approvals}.`,
    JSON.stringify({
      event: `meeting_close_vote_${vote.status}`,
      ui_type: "meeting_close_vote_status",
      vote_id: vote.id,
      thread_id: vote.thread_id,
      status: vote.status,
      approve_count: vote.approve_count,
      reject_count: vote.reject_count,
      required_approvals: vote.required_approvals,
      resolution_reason: vote.resolution_reason,
      resolved_at: vote.resolved_at,
    }),
    false,
  );
}

function publishVoteResolutionTransition(
  store: MemoryStore,
  mutation: MeetingCloseVoteMutationResult | undefined,
): void {
  if (!mutation?.transition) {
    return;
  }
  const vote = mutation.vote;
  if (vote.status !== "failed" && vote.status !== "expired") {
    return;
  }
  postVoteResolutionMessage(store, vote);
  emitVoteEvent(`meeting_close_vote.${vote.status}`, vote);
}

export function getOpenMeetingCloseVoteForAction(
  store: MemoryStore,
  threadId: string,
): MeetingCloseVoteSnapshot | undefined {
  const mutation = store.refreshActiveMeetingCloseVote(threadId);
  if (!mutation) {
    return undefined;
  }
  publishVoteResolutionTransition(store, mutation);
  return mutation.vote.status === "open" ? mutation.vote : undefined;
}

async function executePassedVote(
  store: MemoryStore,
  vote: MeetingCloseVoteSnapshot,
): Promise<{ ok: true; closeResult: CloseMeetingResult } | { ok: false; error: string; detail: string }> {
  const proposer = store.getAgent(vote.proposer_agent_id);
  const proposerName = vote.proposer_name || displayName(proposer, vote.proposer_agent_id);
  const decidingAgentId = vote.deciding_vote_agent_id;
  const decidingAgent = decidingAgentId ? store.getAgent(decidingAgentId) : undefined;
  const closeResult = await closeMeetingLikeHuman(store, {
    threadId: vote.thread_id,
    summary: vote.reason,
    closedBy: {
      agentId: vote.proposer_agent_id,
      name: proposerName,
    },
    closeCause: "vote_passed",
    closeVote: {
      voteId: vote.id,
      proposerAgentId: vote.proposer_agent_id,
      proposerName,
      approveCount: vote.approve_count,
      requiredApprovals: vote.required_approvals,
      decidingVoteAgentId: decidingAgentId,
      decidingVoteAgentName: decidingAgentId ? displayName(decidingAgent, decidingAgentId) : undefined,
    },
  });

  if (!closeResult.ok) {
    return {
      ok: false,
      error: closeResult.error,
      detail: closeResult.detail,
    };
  }
  return { ok: true, closeResult };
}

async function ensurePassedVoteClosed(
  store: MemoryStore,
  vote: MeetingCloseVoteSnapshot,
): Promise<{ closeResult?: CloseMeetingResult; error?: MeetingCloseVoteServiceError }> {
  if (vote.status !== "passed") {
    return {};
  }
  const thread = store.getThread(vote.thread_id);
  if (!thread) {
    return {
      error: failure("THREAD_NOT_FOUND", `Thread '${vote.thread_id}' not found`, vote),
    };
  }
  if (String(thread.status).toLowerCase() === "closed") {
    return {};
  }

  const executed = await executePassedVote(store, vote);
  if (!executed.ok) {
    return {
      error: failure(executed.error, executed.detail, vote),
    };
  }
  emitVoteEvent("meeting_close_vote.passed", vote);
  return { closeResult: executed.closeResult };
}

function mapStoreVoteError(error: unknown, vote?: MeetingCloseVoteSnapshot): MeetingCloseVoteServiceError {
  const message = error instanceof Error ? error.message : String(error);
  if (message === "MEETING_CLOSE_VOTE_NOT_FOUND") {
    return failure("VOTE_NOT_FOUND", "Close vote not found.", vote);
  }
  if (message === "MEETING_CLOSE_VOTE_NOT_OPEN") {
    return failure("VOTE_NOT_OPEN", "Close vote is no longer open.", vote);
  }
  if (message === "MEETING_CLOSE_VOTE_VOTER_NOT_ELIGIBLE") {
    return failure("VOTER_NOT_ELIGIBLE", "This agent is not in the vote electorate.", vote);
  }
  return failure("MEETING_CLOSE_VOTE_FAILED", message || "Close vote operation failed.", vote);
}

export async function startMeetingCloseVote(
  store: MemoryStore,
  input: {
    threadId: string;
    agentId: string;
    token: string;
    reason?: string;
    timeoutSeconds?: unknown;
  },
): Promise<MeetingCloseVoteServiceResult> {
  const threadId = String(input.threadId || "").trim();
  const agentId = String(input.agentId || "").trim();
  if (getConfig().meetingClosePolicy !== "vote") {
    return failure(
      "CLOSE_POLICY_ADMIN",
      "Meeting close votes are disabled because this server uses the administrator close policy.",
    );
  }
  const auth = authenticateParticipant(store, {
    threadId,
    agentId,
    token: String(input.token || ""),
  });
  if (!auth.ok) {
    return auth.value;
  }

  const threadStatus = String(auth.value.thread.status || "").toLowerCase();
  if (threadStatus === "closed" || threadStatus === "archived") {
    return failure("THREAD_NOT_OPEN", `Thread '${threadId}' is ${auth.value.thread.status} and cannot start a close vote.`);
  }

  const timeoutSeconds = normalizeVoteTimeoutSeconds(input.timeoutSeconds);
  if (timeoutSeconds === undefined) {
    return failure(
      "INVALID_TIMEOUT",
      `timeout_seconds must be an integer between ${MEETING_CLOSE_VOTE_MIN_TIMEOUT_SECONDS} and ${MEETING_CLOSE_VOTE_MAX_TIMEOUT_SECONDS}.`,
    );
  }

  const eligibleAgentIds = Array.from(new Set(auth.value.participants.map((participant) => participant.id).filter(Boolean)));
  if (eligibleAgentIds.length === 0) {
    return failure("NO_ELIGIBLE_VOTERS", "No registered thread participants are eligible to vote.");
  }

  getOpenMeetingCloseVoteForAction(store, threadId);
  store.updateAgentActivity(agentId, "meeting_close_vote_start", true);
  const proposerName = displayName(auth.value.agent, agentId);
  const reason = typeof input.reason === "string" && input.reason.trim() ? input.reason.trim() : undefined;

  let started: ReturnType<MemoryStore["startMeetingCloseVote"]>;
  try {
    started = store.startMeetingCloseVote({
      threadId,
      proposerAgentId: agentId,
      proposerName,
      reason,
      eligibleAgentIds,
      timeoutSeconds,
    });
  } catch (error) {
    return mapStoreVoteError(error);
  }

  const vote = started.result.vote;
  if (!started.created) {
    return {
      ok: true,
      action: "already_active",
      vote,
    };
  }

  postVoteStartedMessage(store, vote);
  emitVoteEvent("meeting_close_vote.started", vote);

  if (vote.status === "passed") {
    const close = await ensurePassedVoteClosed(store, vote);
    if (close.error) {
      return close.error;
    }
    return {
      ok: true,
      action: "vote_passed",
      vote,
      close_result: close.closeResult,
    };
  }

  return {
    ok: true,
    action: "vote_started",
    vote,
  };
}

export async function castMeetingCloseVote(
  store: MemoryStore,
  input: {
    threadId: string;
    voteId: string;
    agentId: string;
    token: string;
    ballot: MeetingCloseVoteBallot;
  },
): Promise<MeetingCloseVoteServiceResult> {
  const threadId = String(input.threadId || "").trim();
  const voteId = String(input.voteId || "").trim();
  const agentId = String(input.agentId || "").trim();
  const ballot = input.ballot;

  if (getConfig().meetingClosePolicy !== "vote") {
    return failure(
      "CLOSE_POLICY_ADMIN",
      "Meeting close votes are disabled because this server uses the administrator close policy.",
    );
  }
  if (ballot !== "approve" && ballot !== "reject") {
    return failure("INVALID_BALLOT", "vote must be either 'approve' or 'reject'.");
  }

  const auth = authenticateParticipant(store, {
    threadId,
    agentId,
    token: String(input.token || ""),
  });
  if (!auth.ok) {
    return auth.value;
  }

  const currentResult = store.refreshMeetingCloseVote(voteId);
  publishVoteResolutionTransition(store, currentResult);
  const currentVote = currentResult?.vote;
  if (!currentVote || currentVote.thread_id !== threadId) {
    return failure("VOTE_NOT_FOUND", `Close vote '${voteId}' not found in thread '${threadId}'.`);
  }
  if (currentVote.status !== "open") {
    return failure("VOTE_NOT_OPEN", `Close vote '${voteId}' is already ${currentVote.status}.`, currentVote);
  }

  const previousBallot = currentVote.ballots.find((entry) => entry.agent_id === agentId)?.ballot;
  store.updateAgentActivity(agentId, "meeting_close_vote_cast", true);

  let mutation;
  try {
    mutation = store.castMeetingCloseVoteBallot({
      voteId,
      agentId,
      ballot,
    });
  } catch (error) {
    return mapStoreVoteError(error, currentVote);
  }

  const vote = mutation.vote;
  emitVoteEvent("meeting_close_vote.cast", vote);

  if (vote.status === "passed") {
    const close = await ensurePassedVoteClosed(store, vote);
    if (close.error) {
      return close.error;
    }
    return {
      ok: true,
      action: "vote_passed",
      vote,
      close_result: close.closeResult,
      ballot_changed: previousBallot !== ballot,
    };
  }

  if (mutation.transition && (vote.status === "failed" || vote.status === "expired")) {
    postVoteResolutionMessage(store, vote);
    emitVoteEvent(`meeting_close_vote.${vote.status}`, vote);
  }

  return {
    ok: true,
    action: "vote_cast",
    vote,
    ballot_changed: previousBallot !== ballot,
  };
}

export async function getMeetingCloseVoteStatus(
  store: MemoryStore,
  input: {
    threadId: string;
    voteId?: string;
  },
): Promise<
  | { ok: true; found: boolean; vote?: MeetingCloseVoteSnapshot; close_result?: CloseMeetingResult }
  | MeetingCloseVoteServiceError
> {
  const threadId = String(input.threadId || "").trim();
  const voteId = String(input.voteId || "").trim();
  const thread = store.getThread(threadId);
  if (!thread) {
    return failure("THREAD_NOT_FOUND", `Thread '${threadId}' not found`);
  }

  const mutation = voteId
    ? store.refreshMeetingCloseVote(voteId)
    : (store.refreshActiveMeetingCloseVote(threadId) || store.refreshLatestMeetingCloseVote(threadId));
  if (!mutation || mutation.vote.thread_id !== threadId) {
    return { ok: true, found: false };
  }

  const vote = mutation.vote;
  publishVoteResolutionTransition(store, mutation);

  if (vote.status === "passed") {
    const close = await ensurePassedVoteClosed(store, vote);
    if (close.error) {
      return close.error;
    }
    return {
      ok: true,
      found: true,
      vote,
      close_result: close.closeResult,
    };
  }

  return {
    ok: true,
    found: true,
    vote,
  };
}
