import { invoke, isNativeRuntimeAvailable } from "./transport.ts";
import { isIpcErrorKind } from "./ipcError.ts";
import { loadPreferences } from "../config/preferences.ts";

/** Where personal instructions and skills come from: AioLM's data folder or the shared `~/.agents`. */
export type PersonalizationSource = "aiolm" | "agents";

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
  /** Selected shared (`agents`) instructions first, then selected AioLM instructions. */
  instructions: AgentInstructionsFile[];
  /** Metadata only; same-name skills resolve to the AioLM one. */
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

/** The browser preview has no files to read, so it chats without personalization. */
export function getChatPersonalization(): Promise<ChatPersonalization> {
  if (!isNativeRuntimeAvailable()) return Promise.resolve({ instructions: [], skills: [], warnings: [], skill_warnings: [] });
  const selected = loadPreferences().personalization.instructionSources;
  const instructionSources = (["agents", "aiolm"] as const).filter(source => selected[source]);
  return invoke<ChatPersonalization>("chat_personalization", { instructionSources });
}

export const readSkill = (id: string) => invoke<SkillContent>("personalization_read_skill", { id });
/** Lists a folder or reads a file inside a catalog skill's folder, as numbered lines; read-only. */
export const readSkillFile = (id: string, path: string, offset?: number, limit?: number) =>
  invoke<string>("personalization_read_skill_file", { id, path, offset: offset ?? null, limit: limit ?? null });

export const readAgentsFile = (source: PersonalizationSource) =>
  invoke<AgentInstructionsFile>("personalization_read_agents", { source });

/** Saves only while the file still has `expectedRevision` (null: still missing) and returns it with its new revision. */
export const saveAgentsFile = (source: PersonalizationSource, content: string, expectedRevision: string | null) =>
  invoke<AgentInstructionsFile>("personalization_save_agents", { source, content, expectedRevision });

/** True when a save was refused because the file changed after it was read; nothing was written. */
export function isAgentsFileConflict(error: unknown): boolean {
  return isIpcErrorKind(error, "busy");
}
