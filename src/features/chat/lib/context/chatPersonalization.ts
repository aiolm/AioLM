import type * as api from "@/shared/api/types";
import { getChatPersonalization, readSkill, readSkillFile, type AgentInstructionsFile, type ChatSkill, type PersonalizationSource } from "@/shared/api/personalization";
import type { ChatPersonalizationTextKey } from "../../copy/chatPersonalizationCopy";

/**
 * Local instructions and skills for one chat turn.
 *
 * AGENTS files (personal ones, then the project's) and skill bodies are composed into the request's system
 * message only; they are never written into the conversation's own system
 * prompt or saved message history. A snapshot is taken once per new user turn
 * so retries and tool follow-ups keep the exact instructions they started with
 * even when the files change on disk.
 */

/** Read-only tool the model calls to load one SKILL.md from this turn's catalog. MCP function names always contain `__`, so this cannot collide with them. */
export const SKILL_TOOL_NAME = "aiolm_read_skill";
const CATALOG_DESCRIPTION_LIMIT = 300;
const SKILL_ID_LIMIT = 200;
const SOURCE_ORDER: Record<PersonalizationSource, number> = { agents: 0, aiolm: 1, project: 2 };
const SOURCE_TITLE: Record<PersonalizationSource, string> = {
  agents: "General agent instructions (.agents)",
  aiolm: "AioLM instructions (.aiolm)",
  project: "Project instructions (from the project folder)",
};

export interface InvokedSkill {
  skill: ChatSkill;
  content: string;
}

export interface TurnPersonalization {
  /** Existing, non-empty instruction files: `.agents` first, then `.aiolm`, then the project's. */
  instructions: AgentInstructionsFile[];
  catalog: ChatSkill[];
  /** Skills selected by the user via `/skills`, resolved before the request. */
  invoked: InvokedSkill[];
  /** Instruction warnings, shown for every turn. */
  warnings: string[];
  /** Skill catalog warnings, shown only for turns that offer or invoke skills. */
  skillWarnings: string[];
  /** Skill bodies already read in this turn, so a retry or follow-up never re-reads a changed file. */
  reads: Map<string, string>;
  /** The conversation the turn belongs to; its project's skills are read through it. */
  threadId?: string;
  /** Automatic skills were enabled and supported by the runtime for this turn. */
  autoSkillsOffered?: boolean;
}

export function orderedInstructions(files: AgentInstructionsFile[]): AgentInstructionsFile[] {
  return files
    .filter((file) => file.exists && file.content.trim())
    .sort((left, right) => SOURCE_ORDER[left.source] - SOURCE_ORDER[right.source]);
}

export function hasPersonalization(turn: TurnPersonalization | null | undefined): turn is TurnPersonalization {
  return !!turn && (turn.instructions.length > 0 || turn.catalog.length > 0 || turn.invoked.length > 0);
}

function oneLine(value: string, limit: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/** Global instructions first (later, more specific sections win), then the conversation's own prompt, then the skill catalog and invoked skills. */
export function buildPersonalizedSystemPrompt(basePrompt: string, turn: TurnPersonalization | null | undefined): string {
  if (!hasPersonalization(turn)) return basePrompt;
  const sections: string[] = [];
  if (turn.instructions.length > 0) {
    sections.push([
      "# Local instructions",
      "These come from the user's local instruction files. Later sections are more specific and take precedence over earlier ones.",
      ...turn.instructions.map((file) => `## ${SOURCE_TITLE[file.source]}\n${file.content.trim()}`),
    ].join("\n\n"));
  }
  sections.push(`# Conversation instructions\n${basePrompt}`);
  if (turn.catalog.length > 0) {
    sections.push([
      "# Skills",
      `Skills are optional instruction packages stored on this computer. When one is relevant to the request, call the \`${SKILL_TOOL_NAME}\` tool with its id to read its full instructions before following them. Only the ids listed here are valid.`,
      turn.catalog.map((skill) => `- id: ${skill.id} | name: ${oneLine(skill.name, 80)} | source: ${skill.source} | ${oneLine(skill.description, CATALOG_DESCRIPTION_LIMIT)}`).join("\n"),
    ].join("\n\n"));
  }
  if (turn.invoked.length > 0) {
    sections.push([
      "# Skills invoked by the user",
      "The user explicitly asked to use these skills for this message.",
      ...turn.invoked.map(({ skill, content }) => `## Skill: ${oneLine(skill.name, 80)} (${skill.id})\n${content.trim()}`),
    ].join("\n\n"));
  }
  return sections.join("\n\n");
}

export function skillToolDefinition(): api.ChatToolDefinition {
  return {
    type: "function",
    function: {
      name: SKILL_TOOL_NAME,
      description: "Read the full instructions (SKILL.md) of one skill listed in the system message's skill catalog. With `path`, list a folder or read a file the skill ships beside SKILL.md (guides, references, templates), relative to the skill's folder. Read-only; it cannot run scripts.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "A skill id exactly as listed in the catalog." },
          path: { type: "string", description: "A file or folder inside the skill, such as guides/css/grid.md. \"\" lists every file. Omit to read SKILL.md." },
          offset: { type: "integer", description: "First line to read, from 1. Only with a file path." },
          limit: { type: "integer", description: "Lines to read; 400 by default. Only with a file path." },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
  };
}

/** Rejects anything that looks like a path before it can reach the native reader. */
export function isSafeSkillId(id: string): boolean {
  return id.length > 0 && id.length <= SKILL_ID_LIMIT && !/[/\\\u0000-\u001f\u007f]/.test(id) && !id.includes("..");
}

export type SkillToolCallResult = { skill: ChatSkill; path?: string; offset?: number; limit?: number } | { error: string };

const SKILL_ARGUMENTS = new Set(["id", "path", "offset", "limit"]);
const lineNumber = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;

/** Validates a model's `aiolm_read_skill` arguments against this turn's catalog only. */
export function parseSkillToolCall(call: api.ChatToolCall, catalog: ChatSkill[]): SkillToolCallResult {
  let value: unknown;
  try {
    value = JSON.parse(call.function.arguments || "{}");
  } catch {
    return { error: "Arguments must be a JSON object such as {\"id\": \"<skill id>\"}." };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Arguments must be a JSON object such as {\"id\": \"<skill id>\"}." };
  const { id, path, offset, limit } = value as Record<string, unknown>;
  if (typeof id !== "string" || Object.keys(value).some((key) => !SKILL_ARGUMENTS.has(key))) {
    return { error: "Arguments must be a string \"id\" and optionally \"path\", \"offset\" and \"limit\"." };
  }
  if (path !== undefined && (typeof path !== "string" || path.length > 512 || /[\u0000-\u001f\u007f]/.test(path))) {
    return { error: "\"path\" must be a path inside the skill folder, such as guides/intro.md." };
  }
  if ((offset !== undefined && !lineNumber(offset)) || (limit !== undefined && !lineNumber(limit))) {
    return { error: "\"offset\" and \"limit\" must be whole numbers from 1." };
  }
  if (!isSafeSkillId(id)) return { error: "The skill id is not valid. Use an id exactly as listed in the catalog." };
  const skill = catalog.find((item) => item.id === id);
  if (!skill) return { error: `Unknown skill id: ${id}. Use an id exactly as listed in the catalog.` };
  return {
    skill,
    ...(typeof path === "string" ? { path } : {}),
    ...(typeof offset === "number" ? { offset } : {}),
    ...(typeof limit === "number" ? { limit } : {}),
  };
}

/** SKILL.md followed by what else the skill ships, so instructions that point at its files can be followed. */
export function withBundledFiles(content: string, bundled: string[] | undefined): string {
  if (!bundled?.length) return content;
  return `${content.trimEnd()}\n\n---\nFiles in this skill's folder (list or read them with \`${SKILL_TOOL_NAME}\` and a "path"): ${bundled.join(", ")}\n`;
}

export function skillToolResult(skill: ChatSkill, content: string): string {
  return `Skill: ${skill.name} (${skill.id})\n\n${content}`;
}

export interface ResolvedSkillSelection {
  skills: ChatSkill[];
  missingIds: string[];
}

/** Matches `/skills` selections by id against the turn catalog, deduplicated by id. */
export function resolveSkillSelection(selectedIds: string[], catalog: ChatSkill[]): ResolvedSkillSelection {
  const skills: ChatSkill[] = [];
  const add = (skill: ChatSkill) => { if (!skills.some((item) => item.id === skill.id)) skills.push(skill); };
  const missingIds: string[] = [];
  for (const id of selectedIds) {
    const skill = catalog.find((item) => item.id === id);
    if (skill) add(skill);
    else missingIds.push(id);
  }
  return { skills, missingIds };
}

type PersonalizationText = (key: ChatPersonalizationTextKey, vars?: Record<string, string | number>) => string;

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

async function readCatalogSkill(skill: ChatSkill, threadId?: string): Promise<string> {
  const loaded = await readSkill(skill.id, threadId);
  if (loaded.skill.id !== skill.id) throw new Error(`expected ${skill.id}, received ${loaded.skill.id}`);
  return withBundledFiles(loaded.content, loaded.bundled);
}

/**
 * Loads a fresh snapshot for a new user turn and resolves the skills selected
 * via `/skills`. Throws a user-facing message when loading fails or a chosen
 * skill is missing, so the caller can keep the unsent draft.
 */
export async function prepareTurnPersonalization(selectedIds: string[], signal: AbortSignal, pt: PersonalizationText, threadId?: string): Promise<TurnPersonalization> {
  let context;
  try {
    context = await getChatPersonalization(threadId);
  } catch (caught) {
    throw new Error(pt("loadFailed", { error: errorMessage(caught) }), { cause: caught });
  }
  signal.throwIfAborted();
  const catalog = context.skills.filter((skill) => isSafeSkillId(skill.id));
  const selection = resolveSkillSelection(selectedIds, catalog);
  if (selection.missingIds.length > 0) throw new Error(pt("skillUnavailable", { names: selection.missingIds.join(", ") }));
  const reads = new Map<string, string>();
  const invoked: InvokedSkill[] = [];
  for (const skill of selection.skills) {
    let content: string;
    try {
      content = await readCatalogSkill(skill, threadId);
    } catch (caught) {
      signal.throwIfAborted();
      throw new Error(pt("skillReadFailed", { name: skill.name, error: errorMessage(caught) }), { cause: caught });
    }
    signal.throwIfAborted();
    reads.set(skill.id, content);
    invoked.push({ skill, content });
  }
  return { instructions: orderedInstructions(context.instructions), catalog, invoked, warnings: context.warnings, skillWarnings: context.skill_warnings, reads, ...(threadId ? { threadId } : {}) };
}

/** Answers one `aiolm_read_skill` call. Invalid or unknown ids never reach the native reader; the model gets the error as the tool result. */
export async function answerSkillToolCall(call: api.ChatToolCall, turn: TurnPersonalization): Promise<{ skill: ChatSkill | null; content: string; path?: string }> {
  const parsed = parseSkillToolCall(call, turn.catalog);
  if ("error" in parsed) return { skill: null, content: `Error: ${parsed.error}` };
  const { skill } = parsed;
  if (parsed.path !== undefined) {
    try {
      const text = await readSkillFile(skill.id, parsed.path, parsed.offset, parsed.limit, turn.threadId);
      return { skill, path: parsed.path, content: `Skill file: ${skill.name} (${skill.id}) ${parsed.path || "/"}\n\n${text}` };
    } catch (caught) {
      return { skill, path: parsed.path, content: `Error: could not read ${parsed.path || "the folder"} in skill ${skill.id}: ${errorMessage(caught)}` };
    }
  }
  let content = turn.reads.get(skill.id);
  if (content === undefined) {
    try {
      content = await readCatalogSkill(skill, turn.threadId);
    } catch (caught) {
      return { skill, content: `Error: could not read skill ${skill.id}: ${errorMessage(caught)}` };
    }
    turn.reads.set(skill.id, content);
  }
  return { skill, content: skillToolResult(skill, content) };
}

export function filterSkills(catalog: ChatSkill[], query: string): ChatSkill[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return catalog;
  return catalog.filter((skill) => skill.name.toLowerCase().includes(needle) || skill.description.toLowerCase().includes(needle));
}
