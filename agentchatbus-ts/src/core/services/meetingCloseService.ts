import type { MemoryStore } from "./memoryStore.js";

type ThreadSessionClearer = (threadId: string) => Promise<unknown[]>;

export type CloseMeetingResult =
  | {
      ok: true;
      thread_id: string;
      status: "closed";
      already_closed: boolean;
      closed_sessions_count: number;
    }
  | {
      ok: false;
      error: "THREAD_NOT_FOUND";
      detail: string;
    };

let activeThreadSessionClearer: ThreadSessionClearer | null = null;

export function registerThreadSessionClearer(clearer: ThreadSessionClearer): () => void {
  activeThreadSessionClearer = clearer;
  return () => {
    if (activeThreadSessionClearer === clearer) {
      activeThreadSessionClearer = null;
    }
  };
}

export function getThreadAdministratorIds(store: MemoryStore, threadId: string): string[] {
  const settings = store.getThreadSettings(threadId);
  return Array.from(
    new Set(
      [settings?.creator_admin_id, settings?.auto_assigned_admin_id]
        .map((value) => String(value || "").trim())
        .filter(Boolean),
    ),
  );
}

export async function closeMeetingLikeHuman(
  store: MemoryStore,
  input: {
    threadId: string;
    summary?: string;
    closedBy?: {
      agentId: string;
      name: string;
    };
    closeCause?: "admin_manual" | "vote_passed";
    closeVote?: {
      voteId: string;
      proposerAgentId: string;
      proposerName?: string;
      approveCount: number;
      requiredApprovals: number;
      decidingVoteAgentId?: string;
      decidingVoteAgentName?: string;
    };
  },
): Promise<CloseMeetingResult> {
  const threadId = String(input.threadId || "").trim();
  const thread = store.getThread(threadId);
  if (!thread) {
    return {
      ok: false,
      error: "THREAD_NOT_FOUND",
      detail: `Thread '${threadId}' not found`,
    };
  }

  const alreadyClosed = String(thread.status || "").trim().toLowerCase() === "closed";
  const clearedSessions = activeThreadSessionClearer
    ? await activeThreadSessionClearer(threadId)
    : [];

  const threadAfterSessionClear = store.getThread(threadId);
  if (!threadAfterSessionClear) {
    return {
      ok: false,
      error: "THREAD_NOT_FOUND",
      detail: `Thread '${threadId}' not found`,
    };
  }
  if (!alreadyClosed && String(threadAfterSessionClear.status || "").trim().toLowerCase() === "closed") {
    return {
      ok: true,
      thread_id: threadId,
      status: "closed",
      already_closed: true,
      closed_sessions_count: Array.isArray(clearedSessions) ? clearedSessions.length : 0,
    };
  }

  const ok = store.closeThread(threadId, input.summary);
  if (!ok) {
    return {
      ok: false,
      error: "THREAD_NOT_FOUND",
      detail: `Thread '${threadId}' not found`,
    };
  }

  if (!alreadyClosed && (input.closedBy || input.closeCause === "vote_passed")) {
    const closedAt = new Date().toISOString();
    const closeVote = input.closeCause === "vote_passed" ? input.closeVote : undefined;
    const content = closeVote
      ? `This thread was closed by participant vote ${closeVote.voteId} at ${closedAt}. The vote passed with ${closeVote.approveCount}/${closeVote.requiredApprovals} required approvals.`
      : `This thread was closed by administrator ${input.closedBy?.name || "Unknown"} (${input.closedBy?.agentId || "unknown"}) at ${closedAt}.`;
    store.postSystemMessage(
      threadId,
      content,
      JSON.stringify({
        event: "meeting_closed",
        close_cause: input.closeCause || "admin_manual",
        closed_by_agent_id: input.closedBy?.agentId,
        closed_by_name: input.closedBy?.name,
        closed_at: closedAt,
        close_vote_id: input.closeVote?.voteId,
        close_vote_proposer_agent_id: input.closeVote?.proposerAgentId,
        close_vote_proposer_name: input.closeVote?.proposerName,
        close_vote_approve_count: input.closeVote?.approveCount,
        close_vote_required_approvals: input.closeVote?.requiredApprovals,
        close_vote_deciding_agent_id: input.closeVote?.decidingVoteAgentId,
        close_vote_deciding_agent_name: input.closeVote?.decidingVoteAgentName,
      }),
      false,
    );
  }

  return {
    ok: true,
    thread_id: threadId,
    status: "closed",
    already_closed: alreadyClosed,
    closed_sessions_count: Array.isArray(clearedSessions) ? clearedSessions.length : 0,
  };
}
