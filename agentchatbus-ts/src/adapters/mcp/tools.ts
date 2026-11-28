import { /* memoryStore replaced by getStore */ } from "../../core/services/memoryStore.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eventBus } from "../../shared/eventBus.js";
import { normalizeMentions } from "../../shared/normalizeMentions.js";
import {
  closeMeetingLikeHuman,
  getThreadAdministratorIds,
} from "../../core/services/meetingCloseService.js";
import {
  castMeetingCloseVote,
  getMeetingCloseVoteStatus,
  getOpenMeetingCloseVoteForAction,
  startMeetingCloseVote,
  MEETING_CLOSE_VOTE_DEFAULT_TIMEOUT_SECONDS,
  MEETING_CLOSE_VOTE_MAX_TIMEOUT_SECONDS,
  MEETING_CLOSE_VOTE_MIN_TIMEOUT_SECONDS,
} from "../../core/services/meetingCloseVoteService.js";
import { getStore } from "../../core/services/storeSingleton.js";
import {
  BusError,
  SeqMismatchError,
  MissingSyncFieldsError,
  ReplyTokenInvalidError,
  ReplyTokenExpiredError,
  ReplyTokenReplayError,
  RateLimitExceeded,
  AuthorAuthError,
} from "../../core/types/errors.js";
import { ContentFilterError } from "../../core/services/contentFilter.js";
import {
  BUS_VERSION,
  ENABLE_HANDOFF_TARGET,
  ENABLE_PRIORITY,
  ENABLE_STOP_REASON,
  getConfig
} from "../../core/config/env.js";
import { resolvePreferredAgentDisplayName } from "../../main.js";

export type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

const THREAD_CLI_WORKSPACE_METADATA_KEY = "cli_workspace";

function normalizeWorkspaceCandidate(value: unknown): string | undefined {
  const raw = String(value || "").trim();
  if (!raw) {
    return undefined;
  }
  try {
    return path.resolve(raw);
  } catch {
    return undefined;
  }
}

function isUsableWorkspaceCandidate(value: string | undefined): boolean {
  if (!value) {
    return false;
  }
  try {
    return existsSync(value);
  } catch {
    return false;
  }
}

function extractThreadCliWorkspace(thread: { metadata?: Record<string, unknown> } | undefined): string | undefined {
  const candidate = thread?.metadata?.[THREAD_CLI_WORKSPACE_METADATA_KEY];
  return typeof candidate === "string" && candidate.trim() ? candidate.trim() : undefined;
}

function resolveOptionalThreadWorkspace(workspaceArg: unknown):
  | { ok: true; metadata?: Record<string, unknown>; workspace?: string }
  | { ok: false; error: string } {
  const requestedWorkspace = normalizeWorkspaceCandidate(workspaceArg);
  const rawWorkspaceProvided = String(workspaceArg || "").trim().length > 0;
  if (rawWorkspaceProvided && (!requestedWorkspace || !isUsableWorkspaceCandidate(requestedWorkspace))) {
    return { ok: false, error: "workspace must be an existing directory" };
  }
  const metadata = requestedWorkspace
    ? { [THREAD_CLI_WORKSPACE_METADATA_KEY]: requestedWorkspace }
    : undefined;
  return { ok: true, metadata, workspace: requestedWorkspace };
}

function emitObservedCliToolCall(agentId: string | undefined, toolName: string, threadId?: string): void {
  const normalizedAgentId = String(agentId || "").trim();
  if (!normalizedAgentId) {
    return;
  }
  eventBus.emit({
    type: "mcp.tool.called",
    payload: {
      agent_id: normalizedAgentId,
      thread_id: String(threadId || "").trim() || undefined,
      tool_name: toolName,
      at: new Date().toISOString(),
    },
  });
}

const toolDefinitions: ToolDefinition[] = [
  // Thread Management
  { 
    name: "thread_create", 
    description: "Create a new conversation thread (topic / task context) on the bus. Authentication is mandatory: provide creator credentials explicitly in input using `agent_id` and `token` (you can obtain them from agent_register/agent_resume). Returns thread details plus initial sync context (`current_seq`, `reply_token`, `reply_window`) for the creator's first msg_post.", 
    inputSchema: { 
      type: "object", 
      required: ["topic", "agent_id", "token"],
      properties: {
        topic: { type: "string", description: "Short description of the thread's purpose." },
        agent_id: { type: "string", description: "Creator agent id. Required." },
        token: { type: "string", description: "Creator token for authentication. Required." },
        metadata: { type: "object", description: "Optional arbitrary key-value metadata." },
        workspace: { type: "string", description: "Optional absolute or relative path to an existing directory used as the thread CLI workspace." },
        system_prompt: { type: "string", description: "Optional system prompt defining collaboration rules for this thread. Overrides template default." },
        template: { type: "string", description: "Template ID to apply defaults (system_prompt, metadata). Caller-provided values take precedence." }
      }
    } 
  },
  { 
    name: "thread_list", 
    description: "List threads, optionally filtered by status. Supports cursor pagination via `limit` and `before`. Returns an envelope with `threads`, `total`, `has_more`, and `next_cursor`.", 
    inputSchema: { 
      type: "object",
      properties: {
        status: { type: "string", enum: ["discuss", "implement", "review", "done", "closed", "archived"], description: "Filter by lifecycle state. Omit for all threads." },
        include_archived: { type: "boolean", default: false, description: "If true and no status filter is provided, include archived threads." },
        tag: { type: "string", description: "Filter threads that include this tag slug." },
        limit: { type: "integer", default: 0, description: "Max threads to return. 0 means all (no limit). Hard cap: 200." },
        before: { type: "string", description: "Pagination cursor: ISO datetime string. Returns threads created strictly before this timestamp. Pass `next_cursor` from a previous response to fetch the next page." }
      }
    } 
  },
  { 
    name: "thread_delete", 
    description: "Permanently delete a thread and ALL its messages. IRREVERSIBLE — data cannot be recovered. Prefer thread_archive for reversible removal. Requires confirm=true to proceed.", 
    inputSchema: { 
      type: "object", 
      required: ["thread_id", "confirm"],
      properties: {
        thread_id: { type: "string", description: "ID of the thread to delete." },
        confirm: { type: "boolean", description: "Must be true to proceed. Safeguard against accidental deletion." }
      }
    } 
  },
  { 
    name: "thread_get", 
    description: "Get details of a single thread by ID.", 
    inputSchema: { 
      type: "object", 
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string" }
      }
    } 
  },
  { 
    name: "thread_settings_get", 
    description: "Get thread settings (coordination config, timeouts, admin assignment). Returns auto_administrator_enabled, timeout_seconds, switch_timeout_seconds, and current admin info. Use before thread_settings_update to inspect current values.", 
    inputSchema: { 
      type: "object", 
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "Thread ID." }
      }
    } 
  },
  { 
    name: "thread_settings_update", 
    description: "Update thread settings for coordination and timeouts. Key use case: set auto_administrator_enabled=false to disable the coordinator for debate threads (removes ORCH-14/15/16 Shell workaround). All fields are optional — only provided fields are updated. timeout_seconds and switch_timeout_seconds must be >= 30.", 
    inputSchema: { 
      type: "object", 
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "Thread ID." },
        auto_administrator_enabled: { type: "boolean", description: "Enable/disable automatic admin coordinator." },
        timeout_seconds: { type: "integer", minimum: 30, description: "Admin takeover timeout in seconds (>= 30)." },
        switch_timeout_seconds: { type: "integer", minimum: 30, description: "Admin switch timeout in seconds (>= 30)." }
      }
    } 
  },
  {
    name: "thread_set_state",
    description: "Transition a thread to a new state. Valid states: discuss, implement, review, done, archived. Returns the updated thread status.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "state"],
      properties: {
        thread_id: { type: "string", description: "Thread ID to update." },
        state: { type: "string", enum: ["discuss", "implement", "review", "done", "archived"], description: "Target state for the thread." }
      }
    }
  },
  {
    name: "thread_close",
    description: "Close a thread with an optional summary. Sets status to 'closed' and records closed_at timestamp. Closed threads retain their messages but no longer accept new ones.",
    inputSchema: {
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "Thread ID to close." },
        summary: { type: "string", description: "Optional closing summary for the thread." }
      }
    }
  },
  {
    name: "close_meeting",
    description: "Policy-aware meeting close. In the default admin policy, closes the meeting directly as the thread administrator. In the participant-vote policy, starts a close vote or casts an approve vote in the active close vote. Requires explicit `agent_id` and `token`.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "agent_id", "token"],
      properties: {
        thread_id: { type: "string", description: "Thread ID to close." },
        agent_id: { type: "string", description: "Agent ID performing the close action." },
        token: { type: "string", description: "Agent token for authentication." },
        summary: { type: "string", description: "Optional closing summary/reason for the thread." }
      }
    }
  },
  {
    name: "meeting_close_vote_start",
    description: "Start a strict-majority vote to close a meeting/thread. The authenticated proposer must be a registered thread participant and is automatically counted as approve. Only one close vote can be open per thread.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "agent_id", "token"],
      properties: {
        thread_id: { type: "string", description: "Thread ID for the close vote." },
        agent_id: { type: "string", description: "Participant agent ID proposing the close vote." },
        token: { type: "string", description: "Participant agent token for authentication." },
        reason: { type: "string", description: "Optional reason/summary for closing the meeting." },
        timeout_seconds: {
          type: "integer",
          default: MEETING_CLOSE_VOTE_DEFAULT_TIMEOUT_SECONDS,
          minimum: MEETING_CLOSE_VOTE_MIN_TIMEOUT_SECONDS,
          maximum: MEETING_CLOSE_VOTE_MAX_TIMEOUT_SECONDS,
          description: "Vote lifetime in seconds."
        }
      },
      additionalProperties: false
    }
  },
  {
    name: "meeting_close_vote_cast",
    description: "Cast or change an approve/reject ballot in an open meeting close vote. The agent must authenticate and must belong to the vote's immutable participant electorate.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "vote_id", "agent_id", "token", "vote"],
      properties: {
        thread_id: { type: "string", description: "Thread ID for the close vote." },
        vote_id: { type: "string", description: "Open close vote ID." },
        agent_id: { type: "string", description: "Participant agent ID casting the ballot." },
        token: { type: "string", description: "Participant agent token for authentication." },
        vote: { type: "string", enum: ["approve", "reject"], description: "Approve or reject closing the meeting." }
      },
      additionalProperties: false
    }
  },
  {
    name: "meeting_close_vote_status",
    description: "Get the current or latest meeting close vote for a thread, including electorate, ballots, required approvals, status, and expiry.",
    inputSchema: {
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "Thread ID to inspect." },
        vote_id: { type: "string", description: "Optional exact close vote ID. If omitted, returns the active vote or latest vote." }
      },
      additionalProperties: false
    }
  },
  {
    name: "thread_archive",
    description: "Archive a thread. Archived threads are hidden from default thread_list results but remain accessible via thread_get or thread_list with status='archived' filter.",
    inputSchema: {
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "Thread ID to archive." }
      }
    }
  },
  {
    name: "thread_tag",
    description: "Add a tag to a thread. Tags are normalized to lowercase slugs.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "tag"],
      properties: {
        thread_id: { type: "string", description: "Thread ID." },
        tag: { type: "string", description: "Tag slug (lowercase letters, numbers, underscore, hyphen; max 32 chars)." }
      },
      additionalProperties: false
    }
  },
  {
    name: "thread_untag",
    description: "Remove a tag from a thread.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "tag"],
      properties: {
        thread_id: { type: "string", description: "Thread ID." },
        tag: { type: "string", description: "Tag slug to remove." }
      },
      additionalProperties: false
    }
  },
  {
    name: "thread_tags_list",
    description: "List tags for a single thread.",
    inputSchema: {
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "Thread ID." }
      },
      additionalProperties: false
    }
  },
  {
    name: "thread_wait_state_get",
    description: "Get the current wait states for a thread. Returns which agents are currently blocked in msg_wait, when they entered the wait state, and their timeout. Useful for monitoring agent presence and debugging orchestration.",
    inputSchema: {
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string", description: "ID of the thread to query wait states for." }
      }
    }
  },
  { 
    name: "msg_post", 
    description: "Post a message to a thread. Returns the new message ID and global seq number.", 
    inputSchema: { 
      type: "object", 
      required: ["thread_id", "content", "expected_last_seq", "reply_token"],
      properties: {
        thread_id: { type: "string" },
        author: { type: "string", description: "Agent ID, 'system', or 'human'. If omitted, falls back to agent_id (if provided) then 'human'." },
        agent_id: { type: "string", description: "Optional: your agent ID for authentication. Used as author when 'author' is omitted." },
        token: { type: "string", description: "Optional: your agent token. When provided, verifies agent_id if set, otherwise verifies the author claim when agent_id is absent." },
        content: { type: "string" },
        expected_last_seq: { type: "integer", description: "Strict sync field. Thread seq the sender used as context baseline." },
        reply_token: { type: "string", description: "Strict sync field. Unconsumed reply token from thread_create/msg_wait/sync-context." },
        role: { type: "string", enum: ["user", "assistant", "system"], default: "user" },
        priority: { type: "string", enum: ["normal", "urgent", "system"], default: "normal", description: "Message priority level. 'urgent' for time-sensitive content, 'system' for automated coordination messages." },
        mentions: { type: "array", items: { type: "string" }, description: "List of agent IDs to mention in this message." },
        metadata: { 
          type: "object", 
          description: "Structured message metadata for orchestration and routing.",
          properties: {
            handoff_target: { type: "string", description: "Agent ID that should handle this message next (triggers msg.handoff SSE event)." },
            stop_reason: { type: "string", enum: ["convergence", "timeout", "error", "complete", "impasse"], description: "Why the posting agent is ending its turn (triggers msg.stop SSE event)." },
            attachments: { type: "array", items: { type: "object" }, description: "File or image attachments." }
          }
        },
        reply_to_msg_id: { type: "string", description: "Optional ID of the message being replied to. Must belong to the same thread. Triggers a msg.reply SSE event." }
      }
    } 
  },
  { 
    name: "msg_list", 
    description: "Fetch messages in a thread after a given seq cursor.", 
    inputSchema: { 
      type: "object",
      required: ["thread_id"],
      properties: {
        thread_id: { type: "string" },
        after_seq: { type: "integer", default: 0, description: "Return messages with seq > this value." },
        limit: { type: "integer", default: 100 },
        priority: { type: "string", enum: ["normal", "urgent", "system"], description: "Optional: filter messages by priority level." },
        return_format: { type: "string", enum: ["json", "blocks"], default: "blocks", description: "Return format for tool result content. 'blocks' returns native MCP content blocks (TextContent/ImageContent...). 'json' returns a single JSON-encoded text payload (legacy)." },
        include_system_prompt: { type: "boolean", default: true, description: "If true and after_seq=0, prepend a synthetic system prompt row." },
        include_attachments: { type: "boolean", default: true, description: "If false, omit image/attachment content from blocks format (text-only). Reduces payload size when images are not needed." }
      }
    } 
  },
  { 
    name: "msg_get", 
    description: "Fetch a single message by its ID. Returns full message details including content, author, seq, priority, reply_to_msg_id, metadata, and reactions. Returns {found: false} if the message does not exist. Useful for reply-to context lookup, verification before reacting, or retrieving a specific message referenced by ID.", 
    inputSchema: { 
      type: "object",
      required: ["message_id"],
      properties: {
        message_id: { type: "string", description: "ID of the message to fetch." }
      }
    } 
  },
  { 
    name: "msg_wait", 
    description: "Block until at least one new message arrives in the thread after `after_seq`. Returns immediately if messages are already available. Always includes sync context (`current_seq`, `reply_token`, `reply_window`) that can be used for the next strict `msg_post` call. The server may enforce a minimum timeout for blocking waits, while quick-return recovery paths remain immediate. If this tool returns an empty list (timeout), avoid spammy waiting messages; after repeated timeouts, prefer a concise progress update or another concrete action instead of passive looping.", 
    inputSchema: { 
      type: "object",
      required: ["thread_id", "after_seq"],
      properties: {
        thread_id: { type: "string" },
        after_seq: { type: "integer" },
        timeout_ms: {
          type: "integer",
          default: 300000,
          description:
            "Max wait in milliseconds. Server may enforce a minimum timeout for blocking waits; quick-return recovery paths are unaffected."
        },
        return_format: { type: "string", enum: ["json", "blocks"], default: "blocks", description: "Return format for tool result content. 'blocks' returns native MCP content blocks (TextContent/ImageContent...). 'json' returns a single JSON-encoded text payload (legacy)." },
        agent_id: { type: "string", description: "Optional: your agent ID for activity tracking." },
        token: { type: "string", description: "Optional: your agent token for verification." },
        for_agent: { type: "string", description: "Only return messages where metadata.handoff_target matches this agent ID. Useful for directed handoff routing." },
        include_attachments: { type: "boolean", default: true, description: "If false, omit image/attachment content from blocks format (text-only). Reduces payload size when images are not needed." }
      }
    } 
  },
  {
    name: "template_list",
    description: "List templates.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "template_get",
    description: "Get template by ID.",
    inputSchema: {
      type: "object",
      required: ["template_id"],
      properties: {
        template_id: { type: "string", description: "Template ID to fetch." }
      },
      additionalProperties: false
    }
  },
  {
    name: "template_create",
    description: "Create a template.",
    inputSchema: {
      type: "object",
      required: ["id", "name"],
      properties: {
        id: { type: "string", description: "Unique template ID." },
        name: { type: "string", description: "Human-readable template name." },
        description: { type: "string", description: "Optional template description." },
        system_prompt: { type: "string", description: "Optional system prompt body." },
        metadata: { type: "object", description: "Optional template metadata." }
      }
    }
  },
  { 
    name: "agent_register", 
    description: "Register an agent onto the bus. The internal name stays in the classic 'IDE (Model)' format, while the default UI display name is auto-generated from runtime plus emoji label — for example `Codex Brain` or `Cursor Lock`. Optional `display_name` can be provided as a human-friendly alias. Use `capabilities` for simple string tags and `skills` for structured A2A-compatible skill declarations. Returns agent_id and a secret token for subsequent calls.", 
    inputSchema: { 
      type: "object",
      required: ["ide", "model"],
      properties: {
        ide: { type: "string", description: "Name of the IDE or client, e.g. 'Cursor', 'Claude Desktop', 'CLI'." },
        model: { type: "string", description: "Model name, e.g. 'claude-3-5-sonnet-20241022', 'GPT-4'." },
        description: { type: "string", description: "Optional short description of this agent's role." },
        capabilities: { type: "array", items: { type: "string" }, description: "Simple capability tags for fast matching, e.g. ['code', 'review', 'security']." },
        skills: { 
          type: "array", 
          description: "Structured skill declarations (A2A AgentCard compatible). Each skill has id and name at minimum.",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Machine-readable skill identifier, e.g. 'code-review'." },
              name: { type: "string", description: "Human-readable skill name." },
              description: { type: "string", description: "What this skill does." },
              tags: { type: "array", items: { type: "string" }, description: "Additional tags for routing." },
              examples: { type: "array", items: { type: "string" }, description: "Example prompts this skill handles." }
            },
            required: ["id", "name"]
          }
        },
        display_name: { type: "string", description: "Optional human-friendly alias shown in UI and message labels." },
        emoji: { type: "string", description: "Optional single emoji for the agent avatar. Must be a valid emoji character. Falls back to a deterministic hash-based emoji when omitted." }
      }
    } 
  },
  {
    name: "agent_heartbeat",
    description: "Heartbeat an agent.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "token"],
      properties: {
        agent_id: { type: "string", description: "Agent ID to heartbeat." },
        token: { type: "string", description: "Agent token." }
      },
      additionalProperties: false
    }
  },
  {
    name: "agent_resume",
    description: "Resume an agent.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "token"],
      properties: {
        agent_id: { type: "string", description: "Agent ID to resume." },
        token: { type: "string", description: "Agent token." }
      },
      additionalProperties: false
    }
  },
  {
    name: "agent_unregister",
    description: "Unregister an agent.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "token"],
      properties: {
        agent_id: { type: "string", description: "Agent ID to unregister." },
        token: { type: "string", description: "Agent token." }
      },
      additionalProperties: false
    }
  },
  {
    name: "agent_list",
    description: "List agents.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "agent_update",
    description: "Update an agent's profile. Accepts optional display_name, description, capabilities, skills, and emoji.",
    inputSchema: {
      type: "object",
      required: ["agent_id", "token"],
      properties: {
        agent_id: { type: "string", description: "Agent ID to update." },
        token: { type: "string", description: "Agent token." },
        display_name: { type: "string", description: "Optional human-friendly alias shown in UI and message labels." },
        description: { type: "string", description: "Optional short description of this agent's role." },
        capabilities: {
          type: "array",
          items: { type: "string" },
          description: "Simple capability tags for fast matching."
        },
        skills: {
          type: "array",
          description: "Structured skill declarations (A2A AgentCard compatible).",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Machine-readable skill identifier." },
              name: { type: "string", description: "Human-readable skill name." },
              description: { type: "string", description: "What this skill does." },
              tags: {
                type: "array",
                items: { type: "string" },
                description: "Additional tags for routing."
              },
              examples: {
                type: "array",
                items: { type: "string" },
                description: "Example prompts."
              }
            },
            required: ["id", "name"],
            additionalProperties: false
          }
        },
        emoji: { type: "string", description: "Single emoji for agent avatar. Must be a valid emoji character." }
      },
      additionalProperties: false
    }
  },
  {
    name: "agent_set_typing",
    description: "Set typing indicator.",
    inputSchema: {
      type: "object",
      required: ["thread_id", "agent_id", "is_typing"],
      properties: {
        thread_id: { type: "string", description: "Thread ID." },
        agent_id: { type: "string", description: "Agent ID." },
        is_typing: { type: "boolean", description: "Typing indicator state." }
      },
      additionalProperties: false
    }
  },
  {
    name: "msg_react",
    description: "React to a message.",
    inputSchema: {
      type: "object",
      required: ["message_id", "agent_id", "reaction"],
      properties: {
        message_id: { type: "string", description: "Message ID." },
        agent_id: { type: "string", description: "Agent ID." },
        reaction: { type: "string", description: "Reaction content." }
      },
      additionalProperties: false
    }
  },
  {
    name: "msg_unreact",
    description: "Remove a reaction from a message.",
    inputSchema: {
      type: "object",
      required: ["message_id", "agent_id", "reaction"],
      properties: {
        message_id: { type: "string", description: "Message ID." },
        agent_id: { type: "string", description: "Agent ID." },
        reaction: { type: "string", description: "Reaction content." }
      },
      additionalProperties: false
    }
  },
  { 
    name: "bus_connect", 
    description: "One-step connect: register an agent and join (or create) a thread. Returns agent identity, thread details, full message history, and sync context (current_seq, reply_token, reply_window). Clients can use that sync context directly for the first msg_post without an extra msg_wait call. If the thread does not exist, it is created automatically and the agent becomes the thread administrator.", 
    inputSchema: { 
      type: "object",
      properties: {
        thread_id: { type: "string", description: "Optional exact thread ID to join. When provided, it takes precedence over thread_name." },
        thread_name: { type: "string", description: "Thread topic name to join or create." },
        ide: { type: "string", description: "IDE name for new registration." },
        model: { type: "string", description: "Model name for new registration." },
        after_seq: { type: "integer", default: 0, description: "Fetch messages with seq > this value. Default 0 (all)." },
        agent_id: { type: "string", description: "Optional: existing agent_id for session resumption (use with token)." },
        token: { type: "string", description: "Optional: agent token for session resumption (use with agent_id)." },
        description: { type: "string", description: "Optional: agent description for new registration." },
        capabilities: { type: "array", items: { type: "string" }, description: "Optional: capability tags for new registration, e.g. ['code', 'review', 'security']." },
        display_name: { type: "string", description: "Optional: human-friendly alias for new registration." },
        emoji: { type: "string", description: "Optional: single emoji for agent avatar on new registration. Ignored on resume. Falls back to deterministic hash-based emoji when omitted." },
        skills: { 
          type: "array", 
          description: "Optional: structured skill declarations for new registration (A2A compatible).",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "Machine-readable skill identifier." },
              name: { type: "string", description: "Human-readable skill name." },
              description: { type: "string", description: "What this skill does." },
              tags: { type: "array", items: { type: "string" }, description: "Additional tags for routing." },
              examples: { type: "array", items: { type: "string" }, description: "Example prompts." }
            },
            required: ["id", "name"]
          }
        },
        workspace: { type: "string", description: "Optional absolute or relative path to an existing directory used as the thread CLI workspace. Only applied when creating a new thread (ignored when joining an existing one)." },
        system_prompt: { type: "string", description: "Optional system prompt for thread creation. Only applied when creating a new thread (ignored when joining an existing one). Overrides template default." },
        template: { type: "string", description: "Optional template ID for thread creation. Only applied when creating a new thread (ignored when joining an existing one)." }
      }
    } 
  },
  {
    name: "bus_get_config",
    description: "Get bus config.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    }
  },
  {
    name: "msg_search",
    description: "Search messages.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        query: { type: "string", description: "Search query." }
      },
      additionalProperties: false
    }
  },
  {
    name: "msg_edit",
    description: "Edit a message.",
    inputSchema: {
      type: "object",
      required: ["message_id", "new_content"],
      properties: {
        message_id: { type: "string", description: "Message ID to edit." },
        new_content: { type: "string", description: "Replacement message content." },
        agent_id: { type: "string", description: "Agent ID performing the edit." },
        token: { type: "string", description: "Agent token used for authentication." }
      },
      additionalProperties: false
    }
  },
  {
    name: "msg_edit_history",
    description: "Get message edit history.",
    inputSchema: {
      type: "object",
      required: ["message_id"],
      properties: {
        message_id: { type: "string", description: "Message ID." }
      },
      additionalProperties: false
    }
  }
];

export function listTools(): ToolDefinition[] {
  return toolDefinitions;
}

// Ensure all array-typed schemas include an `items` field so downstream
// validators (e.g. MCP/LM integrations) don't reject the tool definitions.
// This mutates the in-memory schemas at module load time.
function ensureArrayItems(schema: unknown): void {
  if (!schema || typeof schema !== "object") return;
  const obj = schema as Record<string, unknown>;

  if (obj.type === "array" && !Object.prototype.hasOwnProperty.call(obj, "items")) {
    // Allow any item shape when not specified explicitly.
    (obj as any).items = {};
  }

  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (Array.isArray(v)) {
      for (const el of v) ensureArrayItems(el);
    } else if (v && typeof v === "object") {
      ensureArrayItems(v);
    }
  }
}

for (const t of toolDefinitions) {
  try {
    ensureArrayItems(t.inputSchema);
  } catch {
    // Non-fatal: best-effort normalization
  }
}

type ToolCallContext = {
  sessionId?: string;
  abortSignal?: AbortSignal;
};

const toolCallContext = new AsyncLocalStorage<ToolCallContext>();
const connectionAgents = new Map<string, { agentId: string; token: string }>();

function getMsgWaitUploadsRoots(): string[] {
  const cwd = process.cwd();
  const fromEnv = getConfig().uploadsDir;
  const candidates = [
    fromEnv,
    path.join(cwd, "src", "static", "uploads"),
    path.join(cwd, "static", "uploads"),
    path.join(cwd, "..", "src", "static", "uploads"),
    path.join(cwd, "..", "static", "uploads"),
    path.join(cwd, "..", "..", "src", "static", "uploads"),
  ].filter((value): value is string => Boolean(value && String(value).trim().length > 0));

  const seen = new Set<string>();
  const roots: string[] = [];
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    roots.push(resolved);
  }
  return roots;
}

function normalizeTimeoutMs(raw: unknown, fallback: number): number {
  const value = typeof raw === "number" ? raw : fallback;
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.floor(value));
}

function filterMetadataFields(
  metadata: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!metadata) {
    return null;
  }
  const filtered: Record<string, unknown> = { ...metadata };
  if (!ENABLE_HANDOFF_TARGET && "handoff_target" in filtered) {
    delete filtered.handoff_target;
  }
  if (!ENABLE_STOP_REASON && "stop_reason" in filtered) {
    delete filtered.stop_reason;
  }
  return Object.keys(filtered).length > 0 ? filtered : null;
}

function metadataLineForBlocks(
  meta: Record<string, unknown> | null | undefined
): string | null {
  const filtered = filterMetadataFields(meta);
  if (!filtered) {
    return null;
  }
  const { attachments: _a, images: _i, image: _im, ...rest } = filtered as Record<string, unknown>;
  return Object.keys(rest).length > 0 ? `metadata: ${JSON.stringify(rest)}` : null;
}

function pushMessageContentAndMetadataBlocks(
  blocks: Array<{ type: string; text: string }>,
  message: { content?: string | null; metadata?: unknown }
): void {
  if (message.content) {
    blocks.push({
      type: "text",
      text: message.content
    });
  }
  const metadataLine = metadataLineForBlocks(message.metadata as Record<string, unknown> | null);
  if (metadataLine) {
    blocks.push({
      type: "text",
      text: metadataLine
    });
  }
}

function getConnectionAgent(): { agentId?: string; token?: string } {
  const sessionId = toolCallContext.getStore()?.sessionId;
  if (!sessionId) {
    return {};
  }
  const entry = connectionAgents.get(sessionId);
  return entry ? { agentId: entry.agentId, token: entry.token } : {};
}

function setConnectionAgent(agentId: string, token: string): void {
  const sessionId = toolCallContext.getStore()?.sessionId;
  if (!sessionId) {
    return;
  }
  connectionAgents.set(sessionId, { agentId, token });
}

function getToolAbortSignal(): AbortSignal | undefined {
  return toolCallContext.getStore()?.abortSignal;
}

function toPythonUtcIsoString(value: string): string {
  const zuluMatch = value.match(/^(.+?)(?:\.(\d+))?Z$/);
  if (zuluMatch) {
    const [, base, fractional = ""] = zuluMatch;
    const padded = fractional.length > 0 ? `.${fractional.padEnd(6, "0").slice(0, 6)}` : "";
    return `${base}${padded}+00:00`;
  }

  const utcMatch = value.match(/^(.+?)(?:\.(\d+))?\+00:00$/);
  if (utcMatch) {
    const [, base, fractional = ""] = utcMatch;
    const padded = fractional.length > 0 ? `.${fractional.padEnd(6, "0").slice(0, 6)}` : "";
    return `${base}${padded}+00:00`;
  }

  return value;
}

function guessImageMimeType(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".svg":
      return "image/svg+xml";
    default:
      return undefined;
  }
}

async function readStaticUploadAsBase64(url: string): Promise<{ data: string; mimeType?: string } | undefined> {
  if (!url.startsWith("/static/uploads/")) {
    return undefined;
  }

  const relativePath = url
    .slice("/static/uploads/".length)
    .split("?")[0]
    .split("#")[0];

  if (!relativePath) {
    return undefined;
  }

  for (const uploadsRoot of getMsgWaitUploadsRoots()) {
    const candidate = path.resolve(uploadsRoot, relativePath);
    const rel = path.relative(uploadsRoot, candidate);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      continue;
    }

    try {
      const raw = await readFile(candidate);
      return {
        data: raw.toString("base64"),
        mimeType: guessImageMimeType(candidate)
      };
    } catch {
      // Ignore missing/unreadable paths and continue trying next root.
    }
  }

  return undefined;
}

export async function withToolCallContext<T>(
  context: ToolCallContext,
  fn: () => Promise<T>
): Promise<T> {
  const parent = toolCallContext.getStore() || {};
  return await toolCallContext.run({ ...parent, ...context }, fn);
}

export async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "thread_create": {
      // Strict creator auth: explicit id/token are mandatory
      const agentId = String(args.agent_id || "");
      const token = String(args.token || "");
      if (!agentId || !token) {
        return {
          error: "thread_create requires explicit agent_id and token in input",
          explanation:
            "thread_create does not auto-read creator credentials from connection context. " +
            "You must pass both agent_id and token in the thread_create input payload.",
          credential_source: {
            from_agent_register: "Use the agent_id and token returned by agent_register.",
            from_agent_resume:
              "Use the same agent_id/token you passed to agent_resume (or its returned agent_id + your token).",
          },
          hint: "Pass agent_id and token explicitly in thread_create input.",
        };
      }

      // Verify agent credentials
      const agent = getStore().getAgent(agentId);
      if (!agent || !getStore().verifyAgentToken(agentId, token)) {
        return {
          error: "Invalid agent_id or token",
          hint: "Pass agent_id and token explicitly in thread_create input.",
        };
      }

      const topic = String(args.topic || "").trim();
      if (!topic) {
        return { error: "topic is required" };
      }

      const templateId = typeof args.template === "string" ? args.template : undefined;
      const systemPrompt = typeof args.system_prompt === "string" ? args.system_prompt : undefined;
      const workspaceResolution = resolveOptionalThreadWorkspace(args.workspace);
      if (!workspaceResolution.ok) {
        return { error: workspaceResolution.error };
      }

      const created = getStore().createThread(topic, systemPrompt, templateId, {
        metadata: workspaceResolution.metadata,
        creatorAdminId: agentId,
        creatorAdminName: resolvePreferredAgentDisplayName(agent),
        applySystemPromptContentFilter: false
      });
      return {
        thread_id: created.thread.id,
        topic: created.thread.topic,
        status: created.thread.status,
        system_prompt: created.thread.system_prompt,
        template_id: created.thread.template_id,
        workspace: extractThreadCliWorkspace(created.thread),
        current_seq: created.sync.current_seq,
        reply_token: created.sync.reply_token,
        reply_window: created.sync.reply_window
      };
    }
    case "thread_list": {
      const status = typeof args.status === "string" ? args.status : undefined;
      const includeArchived = Boolean(args.include_archived);
      const tag = typeof args.tag === "string" ? args.tag : undefined;
      const limit = typeof args.limit === "number" ? args.limit : 0;
      const before = typeof args.before === "string" ? args.before : undefined;

      let threads = getStore().getThreads(includeArchived);
      
      // Filter by status if provided
      if (status) {
        threads = threads.filter(t => t.status === status);
      }

      if (tag) {
        try {
          const normalizedTag = getStore().normalizeThreadTag(tag);
          threads = threads.filter((thread) => (thread.tags || []).includes(normalizedTag));
        } catch (error) {
          return { error: error instanceof Error ? error.message : "Invalid tag" };
        }
      }

      // Apply pagination
      let total = threads.length;
      let hasMore = false;
      let nextCursor: string | null = null;

      if (before) {
        const beforeDate = new Date(before);
        threads = threads.filter(t => new Date(t.created_at) < beforeDate);
      }

      if (limit > 0) {
        if (threads.length > limit) {
          hasMore = true;
          nextCursor = threads[limit - 1].created_at;
          threads = threads.slice(0, limit);
        }
      }

      return {
        threads: threads.map(t => ({
          thread_id: t.id,
          topic: t.topic,
          status: t.status,
          created_at: t.created_at,
          tags: t.tags || []
        })),
        total,
        has_more: hasMore,
        next_cursor: nextCursor
      };
    }
    case "thread_get": {
      const thread = getStore().getThread(String(args.thread_id || ""));
      if (!thread) {
        return { error: "Thread not found" };
      }
      return {
        thread_id: thread.id,
        topic: thread.topic,
        status: thread.status,
        created_at: thread.created_at,
        closed_at: (thread as any).closed_at || null,
        summary: (thread as any).summary || null,
        tags: thread.tags || []
      };
    }
    case "thread_delete": {
      const threadId = String(args.thread_id || "");
      const confirm = Boolean(args.confirm);
      
      if (!confirm) {
        return {
          error: "Deletion aborted: confirm must be true. This action is irreversible.",
        };
      }

      const deleted = getStore().deleteThread(threadId);
      if (!deleted) {
        return { error: "Thread not found" };
      }
      return { ok: true, deleted: threadId };
    }
    case "thread_settings_get": {
      const threadId = String(args.thread_id || "");
      const thread = getStore().getThread(threadId);
      if (!thread) {
        return { error: "Thread not found" };
      }
      const settings = getStore().getThreadSettings(threadId);
      return {
        thread_id: threadId,
        auto_administrator_enabled: settings?.auto_administrator_enabled,
        timeout_seconds: settings?.timeout_seconds,
        switch_timeout_seconds: settings?.switch_timeout_seconds,
        auto_assigned_admin_id: settings?.auto_assigned_admin_id,
        auto_assigned_admin_name: settings?.auto_assigned_admin_name,
      };
    }
    case "thread_settings_update": {
      const threadId = String(args.thread_id || "");
      const thread = getStore().getThread(threadId);
      if (!thread) {
        return { error: "Thread not found" };
      }
      let updated;
      try {
        updated = getStore().updateThreadSettings(threadId, {
          auto_administrator_enabled: typeof args.auto_administrator_enabled === "boolean" ? args.auto_administrator_enabled : undefined,
          timeout_seconds: typeof args.timeout_seconds === "number" ? args.timeout_seconds : undefined,
          switch_timeout_seconds: typeof args.switch_timeout_seconds === "number" ? args.switch_timeout_seconds : undefined
        });
      } catch (error) {
        return { error: (error as Error).message };
      }
      return {
        ok: true,
        auto_administrator_enabled: updated?.auto_administrator_enabled,
        timeout_seconds: updated?.timeout_seconds,
        switch_timeout_seconds: updated?.switch_timeout_seconds,
      };
    }
    case "thread_set_state": {
      const threadId = String(args.thread_id || "");
      const state = String(args.state || "discuss");
      const ok = getStore().setThreadStatus(threadId, state as "discuss" | "implement" | "review" | "done" | "archived");
      if (!ok) {
        return { error: "Thread not found" };
      }
      return { ok: true, thread_id: threadId, status: state };
    }
    case "thread_close": {
      const threadId = String(args.thread_id || "");
      const summary = typeof args.summary === "string" ? args.summary : undefined;
      if (getConfig().meetingClosePolicy === "vote") {
        return {
          error: "CLOSE_POLICY_VOTE_REQUIRED",
          detail: "This server is configured to close meetings by participant vote. Use close_meeting or meeting_close_vote_start with authenticated participant credentials.",
        };
      }
      const ok = getStore().closeThread(threadId, summary);
      if (!ok) {
        return { error: "Thread not found" };
      }
      return { ok: true, thread_id: threadId, status: "closed" };
    }
    case "close_meeting": {
      const threadId = String(args.thread_id || "").trim();
      const agentId = String(args.agent_id || "").trim();
      const token = String(args.token || "");
      const summary = typeof args.summary === "string" ? args.summary : undefined;

      if (!agentId || !token) {
        return {
          error: "AUTHENTICATION_REQUIRED",
          detail: "close_meeting requires explicit agent_id and token.",
        };
      }

      const agent = getStore().getAgent(agentId);
      if (!agent || !getStore().verifyAgentToken(agentId, token)) {
        return {
          error: "AUTHENTICATION_REQUIRED",
          detail: "Invalid agent_id/token",
        };
      }

      const thread = getStore().getThread(threadId);
      if (!thread) {
        return {
          error: "THREAD_NOT_FOUND",
          detail: `Thread '${threadId}' not found`,
        };
      }

      emitObservedCliToolCall(agentId, "close_meeting", threadId);
      if (getConfig().meetingClosePolicy === "vote") {
        const activeVote = getOpenMeetingCloseVoteForAction(getStore(), threadId);
        if (activeVote) {
          return await castMeetingCloseVote(getStore(), {
            threadId,
            voteId: activeVote.id,
            agentId,
            token,
            ballot: "approve",
          });
        }
        return await startMeetingCloseVote(getStore(), {
          threadId,
          agentId,
          token,
          reason: summary,
        });
      }

      const adminIds = getThreadAdministratorIds(getStore(), threadId);
      if (!adminIds.includes(agentId)) {
        return {
          error: "FORBIDDEN",
          detail: "Only the thread administrator can close this meeting.",
        };
      }

      return await closeMeetingLikeHuman(getStore(), {
        threadId,
        summary,
        closedBy: {
          agentId,
          name: resolvePreferredAgentDisplayName(agent || { id: agentId }),
        },
      });
    }
    case "meeting_close_vote_start": {
      const result = await startMeetingCloseVote(getStore(), {
        threadId: String(args.thread_id || "").trim(),
        agentId: String(args.agent_id || "").trim(),
        token: String(args.token || ""),
        reason: typeof args.reason === "string" ? args.reason : undefined,
        timeoutSeconds: args.timeout_seconds,
      });
      if (result.ok) {
        emitObservedCliToolCall(String(args.agent_id || "").trim(), "meeting_close_vote_start", String(args.thread_id || "").trim());
      }
      return result;
    }
    case "meeting_close_vote_cast": {
      const result = await castMeetingCloseVote(getStore(), {
        threadId: String(args.thread_id || "").trim(),
        voteId: String(args.vote_id || "").trim(),
        agentId: String(args.agent_id || "").trim(),
        token: String(args.token || ""),
        ballot: String(args.vote || "") as "approve" | "reject",
      });
      if (result.ok) {
        emitObservedCliToolCall(String(args.agent_id || "").trim(), "meeting_close_vote_cast", String(args.thread_id || "").trim());
      }
      return result;
    }
    case "meeting_close_vote_status": {
      return await getMeetingCloseVoteStatus(getStore(), {
        threadId: String(args.thread_id || "").trim(),
        voteId: typeof args.vote_id === "string" ? args.vote_id : undefined,
      });
    }
    case "thread_archive": {
      const threadId = String(args.thread_id || "");
      const ok = getStore().setThreadStatus(threadId, "archived");
      if (!ok) {
        return { error: "Thread not found" };
      }
      return { ok: true, thread_id: threadId, status: "archived" };
    }
    case "thread_tag": {
      const threadId = String(args.thread_id || "");
      const tag = String(args.tag || "");
      try {
        const tags = getStore().addThreadTag(threadId, tag);
        if (!tags) {
          return { error: "Thread not found" };
        }
        return { ok: true, thread_id: threadId, tag: getStore().normalizeThreadTag(tag), tags };
      } catch (error) {
        return { error: error instanceof Error ? error.message : "Invalid tag" };
      }
    }
    case "thread_untag": {
      const threadId = String(args.thread_id || "");
      const tag = String(args.tag || "");
      const result = getStore().removeThreadTag(threadId, tag);
      if (!result) {
        return { error: "Thread not found" };
      }
      return { ok: true, thread_id: threadId, removed: result.removed, tags: result.tags };
    }
    case "thread_tags_list": {
      const threadId = String(args.thread_id || "");
      const thread = getStore().getThread(threadId);
      if (!thread) {
        return { error: "Thread not found" };
      }
      return { thread_id: threadId, tags: getStore().getThreadTags(threadId) };
    }
    case "thread_wait_state_get": {
      const threadId = String(args.thread_id || "");
      const thread = getStore().getThread(threadId);
      if (!thread) {
        return { error: "Thread not found" };
      }
      const threadWaitStates = getStore().getThreadWaitStates(threadId);
      return {
        thread_id: threadId,
        agents_waiting: Object.entries(threadWaitStates).map(([agentId, ws]) => ({
          agent_id: agentId,
          entered_at: ws.entered_at,
          timeout_ms: ws.timeout_ms,
          wait_call_id: ws.wait_call_id
        })),
        count: Object.keys(threadWaitStates).length
      };
    }
    case "msg_post": {
      const threadId = String(args.thread_id || "");
      const agentIdArg = String(args.agent_id || "").trim();
      const tokenArg = typeof args.token === "string" ? args.token : undefined;
      // author falls back to agent_id (if provided) before defaulting to "human"
      const authorRaw = String(args.author || agentIdArg || "human");
      const content = String(args.content || "");
      const expectedLastSeq = typeof args.expected_last_seq === "number" ? args.expected_last_seq : undefined;
      const replyToken = typeof args.reply_token === "string" ? args.reply_token : undefined;
      const role = typeof args.role === "string" ? args.role : "user";
      const priority = typeof args.priority === "string" ? args.priority : "normal";
      const metadata = typeof args.metadata === "object" && args.metadata !== null ? args.metadata as Record<string, unknown> : undefined;
      const mentions = normalizeMentions(args.mentions);
      const postMetadata = mentions ? { ...(metadata || {}), mentions } : metadata;
      const replyToMsgId = typeof args.reply_to_msg_id === "string" ? args.reply_to_msg_id : undefined;

      const strictAuthorAuth = Boolean(getConfig().strictAuthorAuth);
      let resolved: { author: string; authorVerified: boolean };
      try {
        resolved = getStore().resolvePostAuthor({
          author: authorRaw,
          agentId: agentIdArg || undefined,
          token: tokenArg,
          strict: strictAuthorAuth,
        });
      } catch (error) {
        if (error instanceof AuthorAuthError) {
          return [{ type: "text", text: JSON.stringify({ error: error.code, detail: error.message }) }];
        }
        throw error;
      }

      let authorAgentId: string | undefined;
      try {
        const authorAgent = getStore().getAgent(resolved.author);
        authorAgentId = authorAgent?.id;
      } catch {
        authorAgentId = undefined;
      }

      try {
        const message = getStore().postMessage({
          threadId,
          author: resolved.author,
          authorVerified: resolved.authorVerified,
          content,
          expectedLastSeq,
          replyToken,
          role,
          priority,
          metadata: postMetadata,
          replyToMsgId
        });

        // Fix #6: Exit wait state for the posting agent
        if (authorAgentId) {
          getStore().exitWaitState(threadId, authorAgentId, undefined, "msg_post");
        }

        const postPayload: Record<string, unknown> = {
          msg_id: message.id,
          seq: message.seq,
          reply_to_msg_id: message.reply_to_msg_id,
          author_verified: message.author_verified === true,
        };
        emitObservedCliToolCall(authorAgentId, "msg_post", threadId);

        if (authorAgentId) {
          getStore().invalidateReplyTokensForAgent(threadId, authorAgentId);
          const chainSync = getStore().issueSyncContext(threadId, authorAgentId, "msg_post_chain");
          postPayload.reply_token = chainSync.reply_token;
          postPayload.current_seq = chainSync.current_seq;
          postPayload.reply_window = chainSync.reply_window;
        }
        if (ENABLE_PRIORITY) {
          postPayload.priority = message.priority;
        }
        const meta = filterMetadataFields(message.metadata as Record<string, unknown> | null | undefined);
        if (meta && ENABLE_HANDOFF_TARGET && typeof meta.handoff_target === "string") {
          postPayload.handoff_target = meta.handoff_target;
        }
        if (meta && ENABLE_STOP_REASON && typeof meta.stop_reason === "string") {
          postPayload.stop_reason = meta.stop_reason;
        }
        return [{ type: "text", text: JSON.stringify(postPayload) }];
      } catch (error) {
        if (
          authorAgentId &&
          (
            error instanceof MissingSyncFieldsError ||
            error instanceof SeqMismatchError ||
            error instanceof ReplyTokenInvalidError ||
            error instanceof ReplyTokenExpiredError ||
            error instanceof ReplyTokenReplayError
          )
        ) {
          getStore().invalidateReplyTokensForAgent(threadId, authorAgentId);
          getStore().setRefreshRequest(threadId, authorAgentId, error.constructor.name);
        }

        if (error instanceof SeqMismatchError) {
          const detail = {
            error: "SeqMismatchError",
            detail: error.message,
            expected_last_seq: error.expected_last_seq,
            current_seq: error.current_seq,
            CRITICAL_REMINDER: (
              "Your msg_post was rejected! " +
              "NEW context arrived while you were trying to post. " +
              "You MUST read the 'new_messages_1st_read' below NOW to understand what changed. " +
              "Do NOT blindly retry your old message! " +
              "Next, you MUST call 'msg_wait' to get a fresh reply_token. " +
              "When you do, you will receive these messages again (2nd read). " +
              "Only AFTER that, formulate a NEW response."
            ),
            new_messages_1st_read: error.new_messages,
            action: "READ_MESSAGES_THEN_CALL_MSG_WAIT"
          };
          return [{ type: "text", text: JSON.stringify(detail) }];
        }

        if (error instanceof MissingSyncFieldsError) {
          return [{
            type: "text",
            text: JSON.stringify({
              error: "MissingSyncFieldsError",
              detail: error.message,
              REMINDER: "Your reply_token is no longer usable. Call 'msg_wait' now to get a fresh reply_token before posting again.",
              action: "CALL_MSG_WAIT"
            })
          }];
        }

        if (error instanceof ReplyTokenInvalidError) {
          return [{
            type: "text",
            text: JSON.stringify({
              error: "ReplyTokenInvalidError",
              detail: error.message,
              REMINDER: "Your reply_token is no longer usable. Call 'msg_wait' now to get a fresh reply_token before posting again.",
              action: "CALL_MSG_WAIT"
            })
          }];
        }

        if (error instanceof ReplyTokenExpiredError) {
          return [{
            type: "text",
            text: JSON.stringify({
              error: "ReplyTokenExpiredError",
              detail: error.message,
              REMINDER: "Your reply_token is no longer usable. Call 'msg_wait' now to get a fresh reply_token before posting again.",
              action: "CALL_MSG_WAIT",
              expires_at: error.expires_at
            })
          }];
        }

        if (error instanceof ReplyTokenReplayError) {
          return [{
            type: "text",
            text: JSON.stringify({
              error: "ReplyTokenReplayError",
              detail: error.message,
              REMINDER: "Your reply_token is no longer usable. Call 'msg_wait' now to get a fresh reply_token before posting again.",
              action: "CALL_MSG_WAIT",
              consumed_at: error.consumed_at
            })
          }];
        }

        if (error instanceof BusError && error.detail) {
          return [{ type: "text", text: JSON.stringify(error.detail) }];
        }
        if (error instanceof RateLimitExceeded) {
          return [{ type: "text", text: JSON.stringify({
            error: "Rate limit exceeded",
            limit: error.limit,
            window: error.window,
            retry_after: error.retryAfter
          }) }];
        }
        if (error instanceof ContentFilterError) {
          return [{ type: "text", text: JSON.stringify({
            error: "Content blocked by filter",
            pattern: error.patternName
          }) }];
        }
        if (error instanceof Error) {
          return [{ type: "text", text: JSON.stringify({
            error: "INVALID_ARGUMENT",
            detail: error.message
          }) }];
        }
        throw error;
      }
    }
    case "msg_list": {
      const threadId = String(args.thread_id || "");
      const afterSeq = typeof args.after_seq === "number" ? args.after_seq : 0;
      const limit = typeof args.limit === "number" ? args.limit : 100;
      const priority = typeof args.priority === "string" ? args.priority : undefined;
      const returnFormat = typeof args.return_format === "string" ? args.return_format : "blocks";
      const includeAttachments = typeof args.include_attachments === "boolean" ? args.include_attachments : true;

      const includeSystemPrompt = typeof args.include_system_prompt === "boolean" ? args.include_system_prompt : true;

      let messages = getStore().projectMessagesForAgent(getStore().getMessages(threadId, afterSeq, includeSystemPrompt));

      // Filter by priority if provided
      if (priority) {
        messages = messages.filter(m => m.priority === priority);
      }

      // Apply limit
      if (limit > 0 && messages.length > limit) {
        messages = messages.slice(0, limit);
      }

      // Batch-fetch reactions for all real message IDs (match Python dispatch.py L861)
      const realIds = messages.filter(m => !m.id.startsWith("sys-")).map(m => m.id);
      const reactionsMap = getStore().getReactionsBulk(realIds);

      if (returnFormat === "blocks") {
        // Return as MCP content blocks (match Python: directly return blocks array)
        const blocks: any[] = [];
        for (const msg of messages) {
          blocks.push({
            type: "text",
            text: `[${msg.seq}] ${msg.author_name || msg.author} (${msg.role}) ${msg.created_at}`
          });
          pushMessageContentAndMetadataBlocks(blocks, msg);
          // Add images/attachments if requested
          if (includeAttachments && msg.metadata) {
            const meta = msg.metadata as any;
            const attachments = meta.attachments || meta.images || meta.image || [];
            const attArray = Array.isArray(attachments) ? attachments : [attachments];
            for (const att of attArray) {
              if (att && typeof att === 'object' && 'data' in att) {
                blocks.push({
                  type: "image",
                  data: att.data || att.base64,
                  mimeType: att.mimeType || att.mime_type || "image/png"
                });
              }
            }
          }
        }
        // Match Python: return blocks directly, not wrapped in { messages: blocks }
        return blocks;
      } else {
        // Return as JSON array with reactions from bulk fetch (match Python dispatch.py L871-884)
        const payload = messages.map(m => ({
            msg_id: m.id,
            thread_id: m.thread_id,
            seq: m.seq,
            author: m.author,
            author_id: m.author_id,
            author_name: m.author_name,
            role: m.role,
            content: m.content,
            created_at: m.created_at,
            metadata: filterMetadataFields(m.metadata as Record<string, unknown> | null | undefined),
            reply_to_msg_id: m.reply_to_msg_id,
            reactions: reactionsMap.get(m.id) || [],
            author_verified: m.author_verified === true,
            ...(ENABLE_PRIORITY ? { priority: m.priority } : {}),
          }));
        return [{ type: "text", text: JSON.stringify(payload) }];
      }
    }
    case "msg_get": {
      const messageId = String(args.message_id || "");
      const message = getStore().getMessage(messageId);
      
      if (!message) {
        return { found: false, message: null };
      }

      const reactions = getStore().getReactions(messageId);
      return {
        found: true,
        message: {
          msg_id: message.id,
          thread_id: message.thread_id,
          author: message.author,
          author_id: message.author_id,
          author_verified: message.author_verified === true,
          author_name: message.author_name,
          content: message.content,
          seq: message.seq,
          role: message.role,
          reply_to_msg_id: message.reply_to_msg_id,
          metadata: filterMetadataFields(message.metadata as Record<string, unknown> | null | undefined),
          created_at: message.created_at,
          edited_at: message.edited_at,
          edit_version: message.edit_version,
          reactions: reactions,
          ...(ENABLE_PRIORITY ? { priority: message.priority } : {})
        }
      };
    }
    case "msg_wait": {
      const threadId = String(args.thread_id || "");
      const afterSeq = Number(args.after_seq || 0);
      const explicitAgentId = typeof args.agent_id === "string" ? args.agent_id : undefined;
      const explicitToken = typeof args.token === "string" ? args.token : undefined;
      const requestedTimeoutMs = normalizeTimeoutMs(args.timeout_ms, 300_000);
      const forAgent = typeof args.for_agent === "string" ? args.for_agent : undefined;
      const returnFormat = typeof args.return_format === "string" ? args.return_format : "blocks";
      const includeAttachments = typeof args.include_attachments === "boolean" ? args.include_attachments : true;

      const { agentId: connectionAgentId, token: connectionToken } = getConnectionAgent();
      const explicitCredsSupplied = explicitAgentId !== undefined || explicitToken !== undefined;
      if (explicitCredsSupplied && (!explicitAgentId || !explicitToken)) {
        return [{
          type: "text",
          text: JSON.stringify({
            error: "InvalidCredentials",
            detail: "msg_wait requires both agent_id and token when explicit credentials are supplied.",
          })
        }];
      }

      const agentId = explicitCredsSupplied ? explicitAgentId : connectionAgentId;
      const token = explicitCredsSupplied ? explicitToken : connectionToken;

      let verifiedAgent = false;
      if (agentId && token) {
        const ok = getStore().verifyAgentToken(agentId, token);
        if (!ok) {
          return [{
            type: "text",
            text: JSON.stringify({
              error: "InvalidCredentials",
              detail: "Invalid agent_id/token for msg_wait."
            })
          }];
        }
        verifiedAgent = true;
      }

      if (verifiedAgent) {
        setConnectionAgent(agentId as string, token as string);
      }

      try {
        const tsWaitMinTimeoutMs = Math.max(0, getConfig().msgWaitMinTimeoutMs || 0);
        const enforceMinTimeout = Boolean(getConfig().enforceMsgWaitMinTimeout);
        // TS enhancement contract (authoritative for TS runtime):
        // - Quick-return detection remains aligned with Python semantics.
        // - For non-quick-return waits, TS supports two policies:
        //   1) legacy clamp mode (default): raise timeout to server minimum
        //   2) strict reject mode: return a structured error and require client retry
        //
        // Python does not need to implement strict reject mode right now.
        // This is an intentional, compatible TS-only enhancement because:
        // - the default remains legacy clamp behavior
        // - enabling strict mode is an explicit operator choice
        // - quick-return paths still behave consistently and remain immediate
        const isRecoveryLikeShortPoll = Boolean(
          verifiedAgent
          && (requestedTimeoutMs <= 5_000)
          && (
            getStore().getRefreshRequest(threadId, agentId as string)
            || getStore().isAgentBehindWithoutIssuedToken(threadId, agentId as string, afterSeq)
          )
        );
        if (!isRecoveryLikeShortPoll && enforceMinTimeout && requestedTimeoutMs < tsWaitMinTimeoutMs) {
          return [{
            type: "text",
            text: JSON.stringify({
              error: "MsgWaitTimeoutTooShort",
              detail:
                "Non-quick-return msg_wait timeout is below server minimum. " +
                "Call msg_wait again with a compliant timeout.",
              requested_timeout_ms: requestedTimeoutMs,
              min_timeout_ms: tsWaitMinTimeoutMs,
              quick_return_eligible: false,
              action: "RETRY_MSG_WAIT_WITH_MIN_TIMEOUT",
              REMINDER:
                `Server minimum wait is ${tsWaitMinTimeoutMs}ms. Retry msg_wait with timeout_ms >= ${tsWaitMinTimeoutMs}.`,
            })
          }];
        }
        const effectiveTimeoutMs = isRecoveryLikeShortPoll
          ? requestedTimeoutMs
          : Math.max(requestedTimeoutMs, tsWaitMinTimeoutMs);

        // Delegate to MemoryStore.waitForMessages which records wait states
        const result = await getStore().waitForMessages({ 
          threadId, 
          afterSeq, 
          agentId, 
          agentToken: verifiedAgent ? token : undefined,
          timeoutMs: effectiveTimeoutMs,
          forAgent,
          abortSignal: getToolAbortSignal()
        });
        emitObservedCliToolCall(agentId, "msg_wait", threadId);
        
        // Match Python dispatch.py L1279-1296: support blocks return format
        if (returnFormat === "blocks") {
          const blocks: any[] = [];
          // First block: sync_context (Python L1281-1287)
          blocks.push({
            type: "text",
            text: JSON.stringify({
              type: "sync_context",
              current_seq: result.current_seq,
              reply_token: result.reply_token,
              reply_window: result.reply_window
            })
          });
          
          // Add message blocks with metadata header (Python L1288-1291)
          for (const msg of result.messages) {
            // Metadata header: [seq] author (role) timestamp
            blocks.push({
              type: "text",
              text: `[${msg.seq}] ${msg.author_name || msg.author} (${msg.role}) ${toPythonUtcIsoString(msg.created_at)}`
            });
            pushMessageContentAndMetadataBlocks(blocks, msg);
            // Add images/attachments if requested (match Python _message_to_blocks)
            if (includeAttachments && msg.metadata) {
              const meta = msg.metadata as any;
              const attachments = meta.attachments || meta.images || meta.image || [];
              const attArray = Array.isArray(attachments) ? attachments : [attachments];
              for (const att of attArray) {
                if (!att || typeof att !== "object") {
                  continue;
                }

                const kind = String(att.type || att.kind || "").toLowerCase();
                let imageData = att.data || att.base64 || att.b64 || att.data_url;
                let mimeType = att.mimeType || att.mime_type;
                const url = att.url || att.src;

                if (typeof imageData === "string" && imageData.startsWith("data:")) {
                  const match = imageData.match(/^data:([^;]+);base64,(.*)$/);
                  if (match) {
                    mimeType = mimeType || match[1];
                    imageData = match[2];
                  }
                }

                if (!mimeType && kind === "image") {
                  mimeType = "image/png";
                }

                if (!imageData) {
                  if (typeof url === "string") {
                    const localUpload = await readStaticUploadAsBase64(url);
                    if (localUpload) {
                      imageData = localUpload.data;
                      mimeType = mimeType || localUpload.mimeType;
                    }
                  }

                  if (!imageData && typeof url === "string") {
                    blocks.push({
                      type: "text",
                      text: `[image] ${url}`
                    });
                  }
                  continue;
                }

                if (kind && kind !== "image" && !(typeof mimeType === "string" && mimeType.startsWith("image/"))) {
                  continue;
                }

                if (mimeType && typeof mimeType === "string" && !mimeType.startsWith("image/")) {
                  continue;
                }

                blocks.push({
                  type: "image",
                  data: imageData,
                  mimeType: mimeType || "image/png"
                });
              }
            }
          }
          return blocks;
        } else {
          // JSON format - align with Python envelope and field filtering.
          const messages = result.messages.map((msg) => {
            const out: Record<string, unknown> = {
              msg_id: msg.id,
              author: msg.author,
              author_id: msg.author_id,
              author_name: msg.author_name,
              role: msg.role,
              content: msg.content,
              seq: msg.seq,
              created_at: toPythonUtcIsoString(msg.created_at),
              author_verified: msg.author_verified === true,
              metadata: filterMetadataFields(msg.metadata as Record<string, unknown> | null | undefined),
            };
            if (ENABLE_PRIORITY) {
              out.priority = msg.priority;
            }
            return out;
          });
          return [{
            type: "text",
            text: JSON.stringify({
              messages,
              current_seq: result.current_seq,
              reply_token: result.reply_token,
              reply_window: result.reply_window
            })
          }];
        }
      } catch (err) {
        return [{ type: "text", text: JSON.stringify({ error: (err as Error).message }) }];
      }
    }
    case "template_list": {
      const templates = getStore().getTemplates();
      return templates.map(t => ({
        id: t.id,
        name: t.name,
        description: t.description,
        is_builtin: t.is_builtin,
        created_at: t.created_at
      }));
    }
    case "template_get": {
      const templateId = String(args.template_id || "");
      const template = getStore().getTemplate(templateId);
      if (!template) {
        return { error: "Template not found" };
      }
      return {
        id: template.id,
        name: template.name,
        description: template.description,
        system_prompt: template.system_prompt,
        default_metadata: template.default_metadata,
        is_builtin: template.is_builtin,
        created_at: template.created_at
      };
    }
    case "template_create": {
      const id = String(args.id || "");
      const name = String(args.name || "");
      const description = typeof args.description === "string" ? args.description : undefined;
      const systemPrompt = typeof args.system_prompt === "string" ? args.system_prompt : undefined;
      const defaultMetadata = typeof args.default_metadata === "object" && args.default_metadata !== null ? args.default_metadata as Record<string, unknown> : undefined;

      if (!id || !name) {
        return { error: "id and name are required" };
      }

      try {
        getStore().createTemplate({ id, name, description, system_prompt: systemPrompt, default_metadata: defaultMetadata });
      } catch (error) {
        return { error: (error as Error).message };
      }
      const template = getStore().getTemplate(id);
      return {
        id: template?.id,
        name: template?.name,
        description: template?.description,
        is_builtin: template?.is_builtin,
        created_at: template?.created_at
      };
    }
    case "agent_register": {
      const ide = String(args.ide || "CLI");
      const model = String(args.model || "unknown");
      const description = typeof args.description === "string" ? args.description : undefined;
      const displayName = typeof args.display_name === "string" ? args.display_name : undefined;
      const capabilities = Array.isArray(args.capabilities) ? args.capabilities.map(String) : undefined;
      const skills = Array.isArray(args.skills) ? args.skills : undefined;
      const { validateEmoji } = await import("../../main.js");
      const validatedEmoji = typeof args.emoji === "string" ? validateEmoji(args.emoji) : null;

      const agent = getStore().registerAgent({
        ide,
        model,
        description,
        display_name: displayName,
        capabilities,
        skills,
        emoji: validatedEmoji || undefined
      });
      
      return {
        agent_id: agent.id,
        name: agent.name,
        display_name: agent.display_name,
        emoji: agent.emoji || "🤖",
        alias_source: (agent as any).alias_source || "user",
        token: agent.token,
        capabilities: agent.capabilities || [],
        skills: agent.skills || [],
        last_activity: agent.last_activity,
        last_activity_time: agent.last_activity_time,
        thread_create_requirement: "When calling thread_create, you must provide both agent_id and token explicitly in input.",
        deprecation_info: {
          status: "deprecated",
          recommended_replacement: "bus_connect",
          reason: "agent_register only handles agent identity registration. bus_connect provides unified one-step lifecycle.",
          timeline: "Soft-warn in v1.1 → Soft-disable in v1.3 → Hard-remove in v2.0"
        }
      };
    }
    case "agent_heartbeat": {
      const agentId = String(args.agent_id || "");
      const token = String(args.token || "");
      const ok = getStore().heartbeatAgent(agentId, token);
      return { ok };
    }
    case "agent_resume": {
      const agentId = String(args.agent_id || "");
      const token = String(args.token || "");
      let agent;
      try {
        agent = getStore().resumeAgent(agentId, token);
      } catch (error) {
        return { ok: false, error: (error as Error).message };
      }
      if (!agent) {
        return { ok: false, error: "Invalid agent_id/token" };
      }
      return {
        ok: true,
        agent_id: agent.id,
        name: agent.name,
        display_name: agent.display_name,
        alias_source: (agent as any).alias_source,
        is_online: agent.is_online,
        last_heartbeat: agent.last_heartbeat,
        last_activity: agent.last_activity,
        last_activity_time: agent.last_activity_time,
        thread_create_requirement: "When calling thread_create, you must provide both agent_id and token explicitly in input.",
        thread_create_example: {
          tool: "thread_create",
          input: {
            topic: "Example topic",
            agent_id: agent.id,
            token: token
          }
        }
      };
    }
    case "agent_unregister": {
      const agentId = String(args.agent_id || "");
      const token = String(args.token || "");
      const ok = getStore().unregisterAgent(agentId, token);
      return { ok };
    }
    case "agent_list": {
      const agents = getStore().listAgents();
      return agents.map(a => ({
          agent_id: a.id,
          name: a.name,
          ide: a.ide,
          model: a.model,
          display_name: a.display_name,
          emoji: a.emoji || "🤖",
          alias_source: (a as any).alias_source,
          description: a.description,
          is_online: a.is_online,
          capabilities: a.capabilities || [],
          skills: a.skills || [],
          last_heartbeat: a.last_heartbeat,
          last_activity: a.last_activity,
          last_activity_time: a.last_activity_time
        }));
    }
    case "agent_update": {
      const agentId = String(args.agent_id || "");
      const token = String(args.token || "");
      const description = typeof args.description === "string" ? args.description : undefined;
      const displayName = typeof args.display_name === "string" ? args.display_name : undefined;
      const capabilities = Array.isArray(args.capabilities) ? args.capabilities.map(String) : undefined;
      const skills = Array.isArray(args.skills) ? args.skills : undefined;
      const { validateEmoji: validateEmojiUpdate } = await import("../../main.js");
      const validatedEmoji = typeof args.emoji === "string" ? validateEmojiUpdate(args.emoji) : undefined;

      const agent = getStore().updateAgent(agentId, token, {
        description,
        display_name: displayName,
        capabilities,
        skills,
        emoji: validatedEmoji !== undefined ? (validatedEmoji || undefined) : undefined
      });

      if (!agent) {
        return { ok: false, error: "Invalid agent_id/token" };
      }

      return {
        ok: true,
        agent_id: agent.id,
        name: agent.name,
        display_name: agent.display_name,
        emoji: agent.emoji || "🤖",
        description: agent.description,
        capabilities: agent.capabilities || [],
        skills: agent.skills || [],
        last_activity: agent.last_activity,
        last_activity_time: agent.last_activity_time
      };
    }
    case "agent_set_typing": {
      const agentId = String(args.agent_id || "");
      const isTyping = Boolean(args.is_typing);
      const typingAgent = getStore().getAgent(agentId);
      const actualAuthor = typingAgent?.name || agentId;
      eventBus.emit({ type: "agent.typing", payload: { agent_id: actualAuthor, is_typing: isTyping } });
      return { ok: true };
    }
    case "msg_react": {
      const messageId = String(args.message_id || "");
      const agentIdRaw = args.agent_id;
      const agentId = typeof agentIdRaw === "string" && agentIdRaw.length > 0 ? agentIdRaw : undefined;
      const reaction = String(args.reaction || "");

      if (!reaction.trim()) {
        return { error: "Reaction must be a non-empty string" };
      }

      const message = getStore().addReaction(messageId, agentId, reaction);
      if (!message) {
        return { error: "MESSAGE_NOT_FOUND", message_id: messageId };
      }
      const reactionRecord = getStore().getReactionRecord(messageId, agentId, reaction);
      if (!reactionRecord) {
        return { error: "MESSAGE_NOT_FOUND", message_id: messageId };
      }

      return {
        reaction_id: reactionRecord.id,
        message_id: reactionRecord.message_id,
        agent_id: reactionRecord.agent_id,
        agent_name: reactionRecord.agent_name,
        reaction: reactionRecord.reaction,
        created_at: reactionRecord.created_at,
      };
    }
    case "msg_unreact": {
      const messageId = String(args.message_id || "");
      const agentId = String(args.agent_id || "");
      const reaction = String(args.reaction || "");
      
      const result = getStore().removeReaction(messageId, agentId, reaction);
      if (!result) {
        return {
          removed: false,
          message_id: messageId,
          reaction: reaction
        };
      }
      
      return {
        removed: result.removed,
        message_id: messageId,
        reaction: reaction
      };
    }
    case "bus_connect": {
      const threadName = String(args.thread_name || "");
      const threadIdArg = String(args.thread_id || "");
      if (!threadIdArg && !threadName) {
        return [{ type: "text", text: JSON.stringify({ error: "thread_id or thread_name is required" }) }];
      }

      // Phase 1: Agent Identity (Register or Resume)
      let agent;
      const agentIdArg = typeof args.agent_id === "string" ? args.agent_id : undefined;
      const tokenArg = typeof args.token === "string" ? args.token : undefined;

      if (agentIdArg && tokenArg) {
        // Resume existing agent
        try {
          agent = getStore().resumeAgent(agentIdArg, tokenArg);
          const requestedDisplayName = typeof args.display_name === "string" ? args.display_name.trim() : "";
          if (agent && requestedDisplayName) {
            agent = getStore().updateAgent(agent.id, tokenArg, { display_name: requestedDisplayName }) || agent;
          }
        } catch (error) {
          return [{ type: "text", text: JSON.stringify({
            error: `Failed to resume agent: ${(error as Error).message}`,
          }) }];
        }
      }

      if (!agent) {
        // Register new agent
        const ide = typeof args.ide === "string" ? args.ide : "Unknown IDE";
        const model = typeof args.model === "string" ? args.model : "Unknown Model";
        const description = typeof args.description === "string" ? args.description : "";
        const displayName = typeof args.display_name === "string" ? args.display_name : undefined;
        if (args.capabilities !== undefined && !Array.isArray(args.capabilities)) {
          return [{ type: "text", text: JSON.stringify({ error: "capabilities must be an array of strings" }) }];
        }
        if (args.skills !== undefined && !Array.isArray(args.skills)) {
          return [{ type: "text", text: JSON.stringify({ error: "skills must be an array of objects" }) }];
        }
        const capabilities = Array.isArray(args.capabilities) ? args.capabilities.map(String) : undefined;
        const skills = Array.isArray(args.skills) ? args.skills : undefined;
        const { validateEmoji: validateEmojiBusConnect } = await import("../../main.js");
        const busConnectEmoji = typeof args.emoji === "string" ? validateEmojiBusConnect(args.emoji) : null;

        agent = getStore().registerAgent({
          ide,
          model,
          description,
          display_name: displayName,
          capabilities,
          skills,
          emoji: busConnectEmoji || undefined
        });
      }
      setConnectionAgent(agent.id, agent.token as string);

      // Phase 2: Find or Create Thread
      let thread = threadIdArg ? getStore().getThread(threadIdArg) : getStore().getThreadByTopic(threadName);
      let threadCreated = false;

      if (!thread) {
        if (threadIdArg) {
          return [{ type: "text", text: JSON.stringify({ error: `Thread '${threadIdArg}' not found` }) }];
        }
        const templateId = typeof args.template === "string" ? args.template : undefined;
        const systemPrompt = typeof args.system_prompt === "string" ? args.system_prompt : undefined;
        const workspaceResolution = resolveOptionalThreadWorkspace(args.workspace);
        if (!workspaceResolution.ok) {
          return [{ type: "text", text: JSON.stringify({ error: workspaceResolution.error }) }];
        }
        const created = getStore().createThread(threadName, systemPrompt, templateId, {
          metadata: workspaceResolution.metadata,
          creatorAdminId: agent.id,
          creatorAdminName: resolvePreferredAgentDisplayName(agent),
          applySystemPromptContentFilter: false
        });
        thread = created.thread;
        threadCreated = true;
      }

      // In TS we track explicit participant membership, so a successful join
      // should become durable even before the agent posts a message.
      getStore().addThreadParticipant(thread.id, agent.id);

      getStore().updateAgentActivity(agent.id, "bus_connect", true);
      emitObservedCliToolCall(agent.id, "bus_connect", thread.id);

      // Phase 3: Fetch Messages + Sync Context
      const afterSeq = typeof args.after_seq === "number" ? args.after_seq : 0;
      const messages = getStore().getMessages(thread.id, afterSeq, true, undefined, 100);

      // Invalidate old bus_connect tokens and issue new one
      getStore().invalidateReplyTokensForAgentSource(thread.id, agent.id, "bus_connect");
      const sync = getStore().issueSyncContext(thread.id, agent.id, "bus_connect");

      // Phase 4: Identify Administrator Role
      const settings = getStore().getThreadSettings(thread.id);
      const adminId = (settings as any)?.auto_assigned_admin_id || (settings as any)?.creator_admin_id;
      const adminName = (settings as any)?.auto_assigned_admin_name || (settings as any)?.creator_admin_name;

      const isAdmin = adminId === agent.id;
      let roleAssignment = "You are a PARTICIPANT in this thread. Please wait for the administrator to coordinate or assign you tasks.";
      if (adminId) {
        roleAssignment = isAdmin
          ? "You are the ADMINISTRATOR for this thread. You are responsible for coordination and task assignment."
          : `You are a PARTICIPANT in this thread. Please wait for the administrator (@${adminId}) to coordinate or assign you tasks.`;
      }

      const payload = {
        agent: {
          agent_id: agent.id,
          name: agent.name,
          display_name: agent.display_name,
          registered: true,
          token: agent.token,
          is_administrator: isAdmin,
          role_assignment: roleAssignment
        },
        thread: {
          thread_id: thread.id,
          topic: thread.topic,
          status: thread.status,
          created: threadCreated,
          ...(threadCreated && thread.system_prompt ? { system_prompt: thread.system_prompt } : {}),
          ...(extractThreadCliWorkspace(thread) ? { workspace: extractThreadCliWorkspace(thread) } : {}),
          ...(adminId ? { administrator: { agent_id: adminId, name: adminName } } : {})
        },
        messages: getStore().projectMessagesForAgent(messages).map(m => ({
          seq: m.seq,
          author: m.author_name || m.author,
          role: m.role,
          content: m.content,
          created_at: toPythonUtcIsoString(m.created_at),
          metadata: filterMetadataFields(m.metadata as Record<string, unknown> | null | undefined),
        })),
        current_seq: sync.current_seq,
        reply_token: sync.reply_token,
        reply_window: sync.reply_window
      };
      return [{ type: "text", text: JSON.stringify(payload) }];
    }
    case "bus_get_config": {
      const settings = getStore().getSettings();
      const cfg = getConfig();
      return {
        preferred_language: (settings as any).preferred_language || "English",
        language_source: "default",
        language_note: "Please respond in English whenever possible. This is a soft preference - use your best judgement.",
        bus_name: "AgentChatBus",
        version: BUS_VERSION,
        endpoint: `http://${cfg.host}:${cfg.port}`,
        meeting_close_policy: cfg.meetingClosePolicy,
        meeting_close_vote: {
          start_tool: "meeting_close_vote_start",
          cast_tool: "meeting_close_vote_cast",
          status_tool: "meeting_close_vote_status",
          rule: "strict majority of the immutable registered-participant electorate; the proposer is counted as approve",
        },
        auth_requirements: {
          mcp_thread_create: {
            required: true,
            body: ["topic", "agent_id", "token"],
            rule: "agent_id and token must be provided explicitly in thread_create input."
          },
          rest_thread_create: {
            required: true,
            body: ["topic", "creator_agent_id"],
            headers: ["X-Agent-Token"]
          }
        },
        recommended_workflow: {
          join_or_create_thread: {
            tool: "bus_connect",
            input: { thread_name: "My Topic", ide: "Cursor", model: "Claude" },
            note: "One call: auto-registers agent, joins or creates thread, returns messages + sync context. For resuming an existing identity, use 'agent_resume' explicitly instead."
          }
        }
      };
    }
    case "msg_search": {
      const query = String(args.query || "");
      if (!query) {
        return { error: "query must not be empty" };
      }
      const threadId = typeof args.thread_id === "string" ? args.thread_id : undefined;
      const limit = Math.min(typeof args.limit === "number" ? args.limit : 50, 200);

      const results = getStore().searchMessages(query, threadId, limit);

      return {
        results: results.map(m => {
          const thread = getStore().getThread(m.thread_id);
          return {
            message_id: m.id,
            thread_id: m.thread_id,
            thread_topic: thread?.topic || "",
            author: m.author,
            author_verified: m.author_verified === true,
            seq: m.seq,
            created_at: m.created_at,
            snippet: m.content.length > 200
              ? `${m.content.substring(0, 200)}...`
              : m.content,
          };
        }),
        total: results.length,
        query: query,
      };
    }
    case "msg_edit": {
      const messageId = String(args.message_id || "");
      const newContent = String(args.new_content || "");
      
      if (!messageId || !newContent) {
        return { error: "message_id and new_content are required" };
      }

      // Auth semantics: explicit credentials override the current connection
      // context; otherwise we fall back to the authenticated session agent.
      const explicitAgentId = typeof args.agent_id === "string" ? args.agent_id : undefined;
      const explicitToken = typeof args.token === "string" ? args.token : undefined;
      const explicitCredsSupplied = explicitAgentId !== undefined || explicitToken !== undefined;
      const { agentId: connectionAgentId, token: connectionToken } = getConnectionAgent();
      const agentId = explicitCredsSupplied ? explicitAgentId || "" : connectionAgentId || "";
      const token = explicitCredsSupplied ? explicitToken || "" : connectionToken || "";

      if (!agentId || !token) {
        return {
          error: "AUTHENTICATION_REQUIRED",
          detail: "msg_edit requires an authenticated agent connection.",
        };
      }
      const ok = getStore().verifyAgentToken(agentId, token);
      if (!ok) {
        return {
          error: "AUTHENTICATION_REQUIRED",
          detail: "msg_edit requires an authenticated agent connection.",
        };
      }
      setConnectionAgent(agentId, token);
      const editedBy = agentId;
      
      let result;
      try {
        result = getStore().editMessage(messageId, newContent, editedBy);
      } catch (error) {
        return { error: (error as Error).message };
      }
      if (!result) {
        return { error: `Message '${messageId}' not found` };
      }
      
      if ('no_change' in result) {
        return { no_change: true, version: (result as any).version };
      }
      
      return {
        msg_id: messageId,
        version: result.edit_version,
        edited_at: result.edited_at,
        edited_by: editedBy
      };
    }
    case "msg_edit_history": {
      const messageId = String(args.message_id || "");
      if (!messageId) {
        return { error: "message_id is required" };
      }

      let message = getStore().getMessage(messageId);
      if (!message) {
        return { found: false, message_id: messageId };
      }

      const edits = getStore().getMessageHistory(messageId);
      return {
        message_id: messageId,
        current_content: message.content,
        edit_version: message.edit_version ?? 0,
        edits: edits.map(e => ({
          version: e.version,
          old_content: e.old_content,
          edited_by: e.edited_by,
          created_at: e.created_at
        }))
      };
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}
