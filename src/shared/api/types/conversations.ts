import type { ChatCitation, DocumentAttachment, ImageAttachment } from './media.ts';
import type { ChatMessage as ChatRequestMessage, ChatToolDefinition } from '../types.ts';
import type { ResponseMetrics } from '../../lib/metrics.ts';

export interface ChatHistoryMessage {
  role: "user" | "assistant";
  content: string;
  /**
   * Epoch milliseconds: when a question was sent, or when a reply finished,
   * stopped or failed. Absent while a reply streams and in older conversations.
   */
  createdAt?: number;
  /** Model used for this response, captured when its request starts. */
  model?: string;
  images?: ImageAttachment[];
  documents?: DocumentAttachment[];
  reasoning?: string;
  interrupted?: boolean;
  failed?: boolean;
  /** Runtime-reported termination; absent in older conversations. */
  finishReason?: string;
  /** An MCP call this reply requested was stopped or failed before its result was used. */
  toolRound?: "cancelled" | "failed";
  citations?: ChatCitation[];
  /** Tool calls made while producing this reply, in order; shown, never resent. */
  tools?: ChatToolActivity[];
  /** On a reply whose file tools wrote or edited files: what undo needs to find them. */
  fileChanges?: ChatFileChanges;
  /**
   * A summary of the conversation up to and including this message. Requests
   * send it in place of this message and every earlier one, which stay shown.
   */
  contextSummary?: string;
  metrics?: ResponseMetrics;
  /** Only on an unfinished last reply: what Retry resends after a restart or conversation switch. */
  retry?: ChatRetrySnapshot;
}

export type ChatToolActivityStatus = "running" | "waiting" | "done" | "failed" | "rejected" | "cancelled";

/**
 * The file changes a reply made with the chat's file tools. Undoing them also
 * undoes every later reply's, so the files return to how they were before.
 */
export interface ChatFileChanges {
  /** The native undo record of the reply's first request. */
  turnId: string;
  /** The changes were undone; the model is told so in later requests. */
  undone?: boolean;
  /** Some files were left as they were when the changes were undone. */
  partial?: boolean;
}

/** A web page a tool consulted, listed as a source under the reply. */
export interface ChatToolLink {
  title: string;
  url: string;
}

/**
 * One tool call of a reply as the conversation shows it. It records what was
 * done and how it ended; the model's request history is kept separately.
 */
export interface ChatToolActivity {
  /** The model's tool call id. */
  id: string;
  /** The function name the model called. */
  name: string;
  source: "builtin" | "web" | "mcp" | "skill";
  /** What the call acted on: a path, a command, a query or a tool name. */
  summary: string;
  status: ChatToolActivityStatus;
  startedAt?: number;
  durationMs?: number;
  /** The start of the result, shortened when the conversation is saved. */
  output?: string;
  error?: string;
  /** Files the call created or changed. */
  files?: string[];
  links?: ChatToolLink[];
  exitCode?: number;
  /** What the model wrote just before this batch of calls. */
  note?: string;
  /** What the model thought just before this batch of calls. */
  reasoning?: string;
}

export type ChatRetryUnavailableReason = "not-saved" | "local-instructions" | "too-large" | "tools-not-saved";

/**
 * An MCP tool a turn offered the model: which server and tool it came from and
 * the exact definition sent. It identifies the tool for Retry and grants
 * nothing, so the tool must be discovered again and every call approved again.
 */
export interface ChatRetryTool {
  serverId: string;
  serverName: string;
  toolName: string;
  definition: ChatToolDefinition;
}

/**
 * The request an unfinished reply was generated from, exactly as first
 * prepared, so Retry never rebuilds a different prompt. Local instructions
 * and skills are never written into saved conversations, so a turn that used
 * them records only why it cannot be resent once this session forgets it.
 * Auth and approvals are not part of it: a retry always uses the live session
 * and asks again before running any tool. `tools` names the MCP tools the
 * request offered; snapshots saved before it existed have none.
 */
export type ChatRetrySnapshot =
  | { version: 1; text: string; images: ImageAttachment[]; documents: DocumentAttachment[]; history: ChatRequestMessage[]; tools?: ChatRetryTool[] }
  | { version: 1; unavailable: Exclude<ChatRetryUnavailableReason, "not-saved" | "tools-not-saved"> };

export type SavedChatRetry =
  | { kind: "ready"; snapshot: Extract<ChatRetrySnapshot, { history: ChatRequestMessage[] }> }
  | { kind: "unavailable"; reason: ChatRetryUnavailableReason };

export type ChatThreadTitleSource = "default" | "fallback" | "auto" | "user";

export interface ChatThread {
  id: string;
  title: string;
  /** Origin of `title`, used to keep manual titles from being overwritten automatically. */
  titleSource?: ChatThreadTitleSource;
  systemPrompt: string;
  /** Legacy conversations keep the automatic prompt unless explicitly disabled. */
  useDefaultSystemPrompt?: boolean;
  /** Explicit model compatibility choice; legacy conversations keep text first. */
  mediaBeforeText?: boolean;
  /** Per-conversation automatic skills override; absent inherits the preference default. */
  autoSkills?: boolean;
  /** Last selected runtime session for this conversation. */
  sessionId?: string;
  /** The project (folder) the conversation started in; absent for a plain chat. */
  projectId?: string;
  /** The conversation this thread was branched from. */
  branchOf?: string;
  /** Shown in the sidebar's Pinned section. */
  pinned?: boolean;
  /** Kept out of the sidebar's sections and listed under Archived; search still finds it. */
  archived?: boolean;
  /** A reply settled while another conversation was on screen; cleared when this one is opened. */
  unread?: boolean;
  createdAt: number;
  updatedAt: number;
  messages: ChatHistoryMessage[];
}

export interface ChatWorkspace {
  activeThreadId: string;
  threads: ChatThread[];
}

export interface ChatStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  /** Optional so test doubles only need the read/write pair. */
  removeItem?: (key: string) => void;
}

export type ChatPersistenceResult = "native" | "indexeddb" | "local" | "unavailable";
export type ChatWorkspaceClearDetail = { state: "clearing" | "failed" } | { state: "cleared"; workspace: ChatWorkspace };
