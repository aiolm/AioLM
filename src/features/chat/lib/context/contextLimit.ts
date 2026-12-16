import * as api from "@/shared/api/index";
import type { AppConfig } from "@/shared/api/types";
import { isExternalProvider, providerOf, type EngineInfo } from "@/shared/api/providers";
import { configuredContextSize } from "./providerChatContext";

/**
 * Where a context size came from, most trusted first: the running engine (or
 * its own "too long" error), the session's settings, the user, the model's
 * declared maximum, or nothing at all.
 */
export type ContextLimitSource = "engine" | "config" | "user" | "model" | "assumed";

export interface ContextLimit {
  size: number;
  source: ContextLimitSource;
}

/** What chat assumes when nothing says. Small, so a conversation is summarized early rather than cut off. */
export const ASSUMED_CONTEXT_SIZE = 4096;
/** Share of the context past which the conversation is summarized before the next message. */
export const SUMMARY_THRESHOLD = 0.75;
/** Fired when a context size is learned or set, so what shows it reads it again. */
export const CONTEXT_LIMIT_CHANGED_EVENT = "aiolm-chat-context-limit-changed";

const USER_SIZES_KEY = "aiolm.chat.contextSizes";
const SEEN_PROMPTS_KEY = "aiolm.chat.contextSizePromptSeen";
const MAX_SEEN_PROMPTS = 200;
export const MIN_CONTEXT_SIZE = 256;
export const MAX_CONTEXT_SIZE = 4_294_967_295;

/** What a request goes to: enough to ask the engine and to name the model. */
export interface ContextTarget {
  baseUrl: string;
  apiKey: string;
  model: string;
  config: AppConfig | null;
  engine?: EngineInfo;
  /** Identifies the running engine process so restarts do not inherit old engine sizes. */
  instance?: string;
}

/** The last size each engine and model reported or rejected a request with. */
const engineSizes = new Map<string, number>();
/** Declared maximums by model path; a model file does not change under a running engine. */
const declaredSizes = new Map<string, number | null>();

const engineKey = (target: ContextTarget) => `${target.baseUrl}\n${target.model}\n${target.instance ?? ""}`;
const providerOfTarget = (target: ContextTarget) => target.engine?.provider ?? providerOf(target.config ?? {});
/** Names the engine and model a user-set size belongs to. */
const userKey = (target: ContextTarget) => `${providerOfTarget(target)}\n${target.model}`;

/** Stable key identifying an engine/provider and model for context settings and one-time prompts. */
export function contextSizeTargetKey(target: ContextTarget): string {
  return userKey(target);
}

function announce() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CONTEXT_LIMIT_CHANGED_EVENT));
}

function validSize(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= MIN_CONTEXT_SIZE && value <= MAX_CONTEXT_SIZE ? value : null;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readUserSizes(): Record<string, number> {
  try {
    const parsed = JSON.parse(storage()?.getItem(USER_SIZES_KEY) ?? "{}") as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const sizes: Record<string, number> = {};
    for (const [key, size] of Object.entries(parsed)) {
      const valid = validSize(size);
      if (valid !== null) sizes[key] = valid;
    }
    return sizes;
  } catch {
    return {};
  }
}

/** The size the user set for this engine and model, if any. */
export function userContextSize(target: ContextTarget): number | null {
  return readUserSizes()[userKey(target)] ?? null;
}

/** Saves the user's size for this engine and model; `null` goes back to the automatic size. */
export function setUserContextSize(target: ContextTarget, size: number | null) {
  const sizes = readUserSizes();
  const key = userKey(target);
  const valid = validSize(size);
  if (valid === null) delete sizes[key];
  else sizes[key] = valid;
  try {
    storage()?.setItem(USER_SIZES_KEY, JSON.stringify(sizes));
  } catch {
    // A full or blocked store keeps the size for this session only.
  }
  announce();
}

function readSeenPrompts(): string[] {
  try {
    const parsed = JSON.parse(storage()?.getItem(SEEN_PROMPTS_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0).slice(-MAX_SEEN_PROMPTS);
  } catch {
    return [];
  }
}

/** Whether the user has already been prompted once to set a context size for this engine and model. */
export function hasSeenContextSizePrompt(key: string): boolean {
  return key ? readSeenPrompts().includes(key) : false;
}

/** Records that the user engaged with the one-time context size prompt for this engine and model. */
export function markContextSizePromptSeen(key: string): void {
  if (!key) return;
  const next = readSeenPrompts().filter((item) => item !== key);
  next.push(key);
  try {
    storage()?.setItem(SEEN_PROMPTS_KEY, JSON.stringify(next.slice(-MAX_SEEN_PROMPTS)));
  } catch {
    // A full or blocked store keeps the dismissal for this session only.
  }
}

function rememberEngineSize(target: ContextTarget, size: number) {
  if (!target.baseUrl) return;
  const key = engineKey(target);
  const modelPrefix = `${target.baseUrl}\n${target.model}\n`;
  for (const existing of engineSizes.keys()) {
    if (existing !== key && existing.startsWith(modelPrefix)) engineSizes.delete(existing);
  }
  if (engineSizes.get(key) === size) return;
  engineSizes.set(key, size);
  announce();
}

/** Drops cached engine-reported sizes for `baseUrl` when a session unloads or restarts. */
export function clearEngineContextLimits(baseUrl: string): void {
  if (!baseUrl) return;
  const prefix = `${baseUrl}\n`;
  let removed = false;
  for (const key of engineSizes.keys()) {
    if (key.startsWith(prefix)) {
      engineSizes.delete(key);
      removed = true;
    }
  }
  if (removed) announce();
}

/** A size the engine revealed by rejecting a request, kept like one it reported. */
export function learnContextLimit(target: ContextTarget, size: number) {
  const valid = validSize(size);
  if (valid !== null) rememberEngineSize(target, valid);
}

/** Built-in engines run a library model by default with its declared maximum. */
async function declaredSize(target: ContextTarget): Promise<number | null> {
  if (isExternalProvider(providerOfTarget(target)) || !target.model) return null;
  if (declaredSizes.has(target.model)) return declaredSizes.get(target.model) ?? null;
  try {
    const size = validSize(await api.modelContextLength(target.model));
    declaredSizes.set(target.model, size);
    return size;
  } catch {
    return null;
  }
}

/**
 * The context one request may fill, known before it is sent. The engine is
 * asked each time, since a restarted engine may run with another size; when
 * it does not say, the last size it reported or revealed is kept, then the
 * settings, the user's size, the model's own maximum, and last
 * `ASSUMED_CONTEXT_SIZE`.
 */
export async function resolveContextLimit(target: ContextTarget, signal?: AbortSignal): Promise<ContextLimit> {
  if (target.baseUrl) {
    let reported: number | null = null;
    try {
      const probeModel = target.engine?.upstream_model || target.model;
      reported = validSize(await api.readEngineContextLimit(target.baseUrl, target.apiKey, probeModel, signal));
    } catch (caught) {
      if (signal?.aborted) throw caught;
    }
    if (reported !== null) rememberEngineSize(target, reported);
    const engine = engineSizes.get(engineKey(target));
    if (engine !== undefined) return { size: engine, source: "engine" };
  }
  const configured = configuredContextSize(target.config);
  if (configured !== null) return { size: configured, source: "config" };
  const user = userContextSize(target);
  if (user !== null) return { size: user, source: "user" };
  const declared = await declaredSize(target);
  signal?.throwIfAborted();
  if (declared !== null) return { size: declared, source: "model" };
  return { size: ASSUMED_CONTEXT_SIZE, source: "assumed" };
}

/** A size only assumed may be far too small, so nothing is cut or capped on its account. */
export function isKnownLimit(limit: ContextLimit): boolean {
  return limit.source !== "assumed";
}

/** The user may set the size only where nothing more reliable gives it. */
export function canSetContextSize(limit: ContextLimit): boolean {
  return limit.source === "user" || limit.source === "model" || limit.source === "assumed";
}

const OVERFLOW = /exceed_context_size_error|context_length_exceeded|exceeds the available context size|maximum context length|maximum model length|longer than the model's context length|greater than the context length|context length of only|prompt is too long/i;
const OVERFLOW_SIZE = [
  /available context size \((\d+) tokens?\)/i,
  /maximum context length is (\d+) tokens?/i,
  /maximum model length of (\d+)/i,
  /model's context length \((\d+) tokens?\)/i,
  /context length of only (\d+) tokens?/i,
];

/**
 * Whether a failed request was rejected for not fitting the context, and the
 * size the engine named if it did: llama.cpp, vLLM, SGLang and LM Studio say
 * so in their own words, and OpenAI-style APIs with `context_length_exceeded`.
 */
export function contextOverflow(error: unknown): { size: number | null } | null {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (!OVERFLOW.test(message)) return null;
  for (const pattern of OVERFLOW_SIZE) {
    const size = validSize(Number(message.match(pattern)?.[1]));
    if (size !== null) return { size };
  }
  return { size: null };
}
