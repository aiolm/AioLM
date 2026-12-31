import { invoke } from "./transport.ts";

/** How freely a conversation's built-in tools run; enforced natively. */
export type ChatToolAccessMode = "ask" | "workspace" | "full";

/** A folder the user added as a project; conversations started in it work there. */
export interface ChatProject {
  id: string;
  name: string;
  path: string;
  /** False once the folder was moved or deleted. */
  exists: boolean;
  /** The mode new conversations in the project start with; never `full`. */
  defaultMode: ChatToolAccessMode;
  /** Conversations in the project follow the folder's own instructions and skills. */
  instructions: boolean;
}

/** What a project folder offers the chat. */
export interface ChatProjectFiles {
  /** `AGENTS.md` or `CLAUDE.md`, whichever would be read; null when neither exists. */
  instructionsFile: string | null;
  /** Skill folders in `.agents/skills`. */
  skills: number;
}

/** A conversation's project folder as the native side keeps it. */
export interface ChatWorkspaceInfo {
  projectId: string;
  path: string;
  name: string;
  mode: ChatToolAccessMode;
  /** The project's instructions and skills are in use. */
  instructions: boolean;
  projectFiles: ChatProjectFiles;
}

/** Sent after a project's settings change, so every view reads them again. */
export const CHAT_PROJECTS_CHANGED_EVENT = "aiolm-chat-projects-changed";

/** What the approval card shows for a call waiting on the user. */
export interface ChatToolApprovalRequest {
  access: "read" | "write" | "execute";
  path: string;
  outside: boolean;
  exists: boolean;
  mode: ChatToolAccessMode;
  /** What "keep allowing in this conversation" would allow; absent when it is not offered. */
  keep?: ChatToolKeepOffer;
}

/** A rule kept in memory for one conversation: reads in a folder, or commands with a given start. */
export type ChatToolKeepOffer =
  | { kind: "read_folder"; path: string }
  | { kind: "command"; prefix: string; exact: boolean };

export type ChatToolOutcome =
  | { status: "approval_required"; request: ChatToolApprovalRequest }
  | { status: "done"; content: string; files?: string[]; exit_code?: number; timed_out?: boolean; duration_ms?: number };

export const chatProjects = () => invoke<ChatProject[]>("chat_projects");
/** Opens the native folder picker; `null` when cancelled. A folder added before returns its project. */
export const chatProjectAdd = () => invoke<ChatProject | null>("chat_project_add");
export const chatProjectRename = (projectId: string, name: string) => invoke<ChatProject>("chat_project_rename", { projectId, name });
/** Raising the default asks natively first and rejects as `denied` when declined. */
export const chatProjectSetDefaultMode = (projectId: string, mode: ChatToolAccessMode) =>
  invoke<ChatProject>("chat_project_set_default_mode", { projectId, mode });
/** The mode a project added from now on gives its new conversations; never `full`. */
export const chatNewProjectMode = () => invoke<ChatToolAccessMode>("chat_new_project_mode");
/** Projects already added keep theirs. Raising it asks natively first and rejects as `denied` when declined. */
export const chatSetNewProjectMode = (mode: ChatToolAccessMode) =>
  invoke<ChatToolAccessMode>("chat_set_new_project_mode", { mode });
/**
 * Lets the project's conversations follow the folder's AGENTS.md (or CLAUDE.md)
 * and `.agents/skills`. Turning it on asks natively first and rejects as
 * `denied` when declined.
 */
export const chatProjectSetInstructions = (projectId: string, enabled: boolean) =>
  invoke<ChatProject>("chat_project_set_instructions", { projectId, enabled });
/** Arrange the projects; `projectIds` names every project once. */
export const chatProjectReorder = (projectIds: string[]) => invoke<ChatProject[]>("chat_project_reorder", { projectIds });
/** The project's conversations lose the folder; the folder itself is untouched. */
export const chatProjectRemove = (projectId: string) => invoke<void>("chat_project_remove", { projectId });
export const chatWorkspaceInfo = (threadId: string) => invoke<ChatWorkspaceInfo | null>("chat_workspace_info", { threadId });
/** Start a conversation in a project, by id only. */
export const chatWorkspaceUse = (threadId: string, projectId: string) => invoke<ChatWorkspaceInfo>("chat_workspace_use", { threadId, projectId });
/** Save Markdown through the native save dialog; `false` when cancelled. */
export const chatExportMarkdown = (contents: string, title: string) => invoke<boolean>("chat_export_markdown", { contents, title });
/** Save JSON through the native save dialog; `false` when cancelled. */
export const chatExportJson = (contents: string, title: string) => invoke<boolean>("chat_export_json", { contents, title });
/** Raising the mode asks natively first and rejects as `denied` when declined. */
export const chatWorkspaceSetMode = (threadId: string, mode: ChatToolAccessMode) =>
  invoke<ChatWorkspaceInfo>("chat_workspace_set_mode", { threadId, mode });
/** Forgets a deleted conversation's project, mode and undo records; the folder is untouched. */
export const chatWorkspaceForget = (threadId: string) => invoke<void>("chat_workspace_forget", { threadId });
/**
 * Runs one built-in tool call. `confirmed` carries the in-app approval; a call
 * that needs approval still asks natively. `keep` asks to keep allowing calls
 * like it in this conversation, which the native prompt names before it applies.
 * `turnId` records the reply's writes and edits so the reply can be undone.
 * Stop it with `mcpCancelToolCall(callId)`.
 */
export const chatToolCall = (threadId: string, name: string, argumentsValue: Record<string, unknown>, callId: string, confirmed: boolean, keep = false, turnId?: string) =>
  invoke<ChatToolOutcome>("chat_tool_call", { threadId, name, arguments: argumentsValue, callId, confirmed, keep, turnId: turnId ?? null });

/** Where a file stands compared with what the chat wrote to it. */
export type ChatUndoFileState = "ready" | "changed" | "current" | "unsaved" | "unavailable";

/** One file undoing a reply would touch. */
export interface ChatUndoFile {
  path: string;
  /** The reply created the file, so undo removes it. */
  created: boolean;
  state: ChatUndoFileState;
}

export interface ChatFileComparison {
  /** Null when the reply created the file. */
  before: string | null;
  /** The file as it stood when the reply finished. */
  current: string;
}

/** One file a reply changed, with an optional turn-end text comparison. */
export interface ChatFileChange extends ChatUndoFile {
  comparison: ChatFileComparison | null;
}

export interface ChatUndoReport {
  restored: string[];
  removed: string[];
  /** Left as they are: changed since and not overwritten, or too large to have been kept. */
  kept: string[];
}

/** The files undoing a reply (and every later one) would put back. */
export const chatUndoPreview = (threadId: string, turnId: string) => invoke<ChatUndoFile[]>("chat_undo_preview", { threadId, turnId });
/** The files a reply changed, with optional turn-end comparisons. */
export const chatFileChanges = (threadId: string, turnId: string) =>
  invoke<ChatFileChange[]>("chat_file_changes", { threadId, turnId });

/** Undoes the file changes of a reply and every later one after a native prompt; rejects as `denied` when declined. */
export const chatUndo = (threadId: string, turnId: string, overwriteChanged: boolean) =>
  invoke<ChatUndoReport>("chat_undo", { threadId, turnId, overwriteChanged });

/** Search services with an official API; each needs the user's own key. */
export type ChatWebProvider = "brave" | "tavily";

/** Web access settings as the native side keeps them; keys themselves never leave it. */
export interface ChatWebSettings {
  enabled: boolean;
  /** Null until a search provider is set up; pages can be read without one. */
  provider: ChatWebProvider | null;
  /** Providers with an API key in the system credential store. */
  keys: string[];
  /** A search service saved by an earlier version that is no longer offered, until the user has been told. */
  removedProvider?: "duckduckgo" | "searxng";
}

export interface ChatWebOutcome {
  content: string;
  links: { title: string; url: string }[];
}

export const chatWebSettings = () => invoke<ChatWebSettings>("chat_web_settings");
export const chatWebUpdateSettings = (enabled: boolean, provider: ChatWebProvider | null) =>
  invoke<ChatWebSettings>("chat_web_update_settings", { enabled, provider });
export const chatWebSetKey = (provider: ChatWebProvider, key: string) => invoke<ChatWebSettings>("chat_web_set_key", { provider, key });
/** The user has seen that the saved search service is gone. */
export const chatWebAcknowledgeRemoved = () => invoke<ChatWebSettings>("chat_web_acknowledge_removed");
export const chatWebClearKey = (provider: ChatWebProvider) => invoke<ChatWebSettings>("chat_web_clear_key", { provider });
/** Runs one web search or page read; refused natively while web access is off. Stop it with `mcpCancelToolCall(callId)`. */
export const chatWebCall = (name: string, argumentsValue: Record<string, unknown>, callId: string) =>
  invoke<ChatWebOutcome>("chat_web_call", { name, arguments: argumentsValue, callId });
