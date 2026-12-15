import { readBoundedResponseText } from "./http.ts";

/** One probe's time limit: an endpoint an engine lacks must not hold up a message. */
const PROBE_TIMEOUT_MS = 3000;
/** llama.cpp's `/props` carries the chat template, which can run to tens of KiB. */
const PROBE_MAX_BYTES = 1024 * 1024;
/** Fields OpenAI-compatible engines use for a listed model's context size. */
const MODEL_CONTEXT_FIELDS = ["max_model_len", "context_length", "max_context_length", "loaded_context_length", "context_window"] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function entries(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record).filter((entry): entry is Record<string, unknown> => entry !== null) : [];
}

/** The entry for `model`, or the only one listed. */
function pick(list: Record<string, unknown>[], model: string, keys: string[]): Record<string, unknown> | undefined {
  return list.find((entry) => keys.some((key) => entry[key] === model)) ?? (list.length === 1 ? list[0] : undefined);
}

/** A JSON GET that yields `null` for anything but a readable answer. */
async function getJson(url: string, apiKey: string, signal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const forward = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", forward, { once: true });
  try {
    const response = await fetch(url, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: controller.signal });
    if (!response.ok) return null;
    return JSON.parse(await readBoundedResponseText(response, PROBE_MAX_BYTES)) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", forward);
  }
}

/**
 * The context one request may fill on a running engine, as the engine itself
 * reports it, or `null` when it does not say. Asked in turn: llama.cpp's
 * `/props` (the size of one slot), the model's entry in `/v1/models` (vLLM's
 * `max_model_len` and the like), then `/api/ps` for engines that list their
 * loaded models there. A model's trained maximum (llama.cpp's
 * `meta.n_ctx_train`) is not used: the engine may run it with less.
 */
export async function readEngineContextLimit(baseUrl: string, apiKey: string, model: string, signal?: AbortSignal): Promise<number | null> {
  const origin = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  const props = record(await getJson(`${origin}/props`, apiKey, signal));
  const slot = positiveInteger(record(props?.default_generation_settings)?.n_ctx) ?? positiveInteger(props?.n_ctx);
  if (slot !== null) return slot;
  signal?.throwIfAborted();
  const listed = pick(entries(record(await getJson(`${origin}/v1/models`, apiKey, signal))?.data), model, ["id"]);
  for (const field of MODEL_CONTEXT_FIELDS) {
    const size = positiveInteger(listed?.[field]);
    if (size !== null) return size;
  }
  signal?.throwIfAborted();
  const loaded = pick(entries(record(await getJson(`${origin}/api/ps`, apiKey, signal))?.models), model, ["model", "name"]);
  signal?.throwIfAborted();
  return positiveInteger(loaded?.context_length);
}
