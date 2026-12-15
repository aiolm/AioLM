import { invoke, isNativeRuntimeAvailable } from "./transport.ts";
import { isIpcErrorKind } from "./ipcError.ts";
import { loadPreferences } from "../config/preferences.ts";

/** Where instructions and skills come from: AioLM's data folder, the shared `~/.agents`, or the conversation's project folder. */
export type PersonalizationSource = "aiolm" | "agents" | "project";
/** The sources Settings edits; a project's files are edited in the project folder. */
export type PersonalSource = Exclude<PersonalizationSource, "project">;

export interface AgentInstructionsFile {
  source: PersonalizationSource;
  path: string;
  exists: boolean;
  /** Text with any UTF-8 byte-order mark removed; empty when the file is missing. */
  content: string;
  /** SHA-256 of the bytes on disk, or null when the file is missing. */
  revision: string | null;
}

export interface ChatSkill {
  /** Opaque, stable, source-scoped catalog id to pass back to `readSkill`: usually `<source>:<folder>`, hashed for unusual folder names. */
  id: string;
  name: string;
  description: string;
  source: PersonalizationSource;
  path: string;
}

export interface ChatPersonalization {
  /** Selected shared (`agents`) instructions first, then selected AioLM instructions, then the project's. */
  instructions: AgentInstructionsFile[];
  /** Metadata only; a same-name skill resolves to the project's, then AioLM's. */
  skills: ChatSkill[];
  /** Unusable roots and selected instruction files. */
  warnings: string[];
  /** Skill folders and SKILL.md files left out of `skills`; they matter only to turns that use skills. */
  skill_warnings: string[];
}

export interface SkillContent {
  skill: ChatSkill;
  content: string;
  /** Top-level files and folders the skill ships besides SKILL.md, such as `guides/ (194 files)`. */
  bundled?: string[];
}

/** Window event the settings UI dispatches after a successful save so the chat reloads. */
export const PERSONALIZATION_CHANGED_EVENT = "aiolm-personalization-changed";

/**
 * The browser preview has no files to read, so it chats without personalization.
 * With a conversation id, its project folder adds its instructions and skills
 * while the user lets that project supply them.
 */
export function getChatPersonalization(threadId?: string): Promise<ChatPersonalization> {
  if (!isNativeRuntimeAvailable()) return Promise.resolve({ instructions: [], skills: [], warnings: [], skill_warnings: [] });
  const selected = loadPreferences().personalization.instructionSources;
  const instructionSources = (["agents", "aiolm"] as const).filter(source => selected[source]);
  return invoke<ChatPersonalization>("chat_personalization", { instructionSources, threadId: threadId ?? null });
}

/** A project skill is found through the conversation it belongs to. */
export const readSkill = (id: string, threadId?: string) => invoke<SkillContent>("personalization_read_skill", { id, threadId: threadId ?? null });
/** Lists a folder or reads a file inside a catalog skill's folder, as numbered lines; read-only. */
export const readSkillFile = (id: string, path: string, offset?: number, limit?: number, threadId?: string) =>
  invoke<string>("personalization_read_skill_file", { id, path, offset: offset ?? null, limit: limit ?? null, threadId: threadId ?? null });

export const readAgentsFile = (source: PersonalSource) =>
  invoke<AgentInstructionsFile>("personalization_read_agents", { source });

/** Saves only while the file still has `expectedRevision` (null: still missing) and returns it with its new revision. */
export const saveAgentsFile = (source: PersonalSource, content: string, expectedRevision: string | null) =>
  invoke<AgentInstructionsFile>("personalization_save_agents", { source, content, expectedRevision });

/** True when a save was refused because the file changed after it was read; nothing was written. */
export function isAgentsFileConflict(error: unknown): boolean {
  return isIpcErrorKind(error, "busy");
}
