export interface PromptProgress {
  total: number;
  processed: number;
  cache?: number;
  time_ms?: number;
}

export interface StreamDelta {
  content?: string;
  reasoning?: string;
  tool_calls?: ToolCallDelta[];
  finish_reason?: string | null;
  usage?: StreamUsage;
  timings?: StreamTimings;
  metrics?: StreamMetrics;
  prompt_progress?: PromptProgress;
  id?: string;
  model?: string;
}

export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  arguments?: string;
}

export interface StreamUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  input_tokens?: number;
  output_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; [key: string]: unknown } | null;
  [key: string]: unknown;
}

export interface StreamTimings {
  cache_n?: number;
  prompt_n?: number;
  prompt_ms?: number;
  prompt_per_second?: number;
  predicted_n?: number;
  predicted_ms?: number;
  predicted_per_second?: number;
}

/** vLLM's per-request telemetry uses a decode interval, unlike its overall throughput. */
export interface StreamMetrics {
  time_to_first_token_ms?: number | null;
  generation_time_ms?: number | null;
  queue_time_ms?: number | null;
  mean_itl_ms?: number | null;
  tokens_per_second?: number | null;
}

export type NormalizedStreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_delta"; toolCall: ToolCallDelta }
  | { type: "prompt_progress"; progress: PromptProgress }
  | { type: "stats"; usage?: StreamUsage; timings?: StreamTimings; metrics?: StreamMetrics }
  | { type: "completed"; finishReason?: string | null; usage?: StreamUsage; timings?: StreamTimings; metrics?: StreamMetrics };

// Neither one SSE frame nor the whole streamed answer is capped: a model's
// output and its tool-call arguments are read whole.

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return value && typeof value === "object" ? value as JsonRecord : {};
}

function parsePromptProgress(raw: unknown): PromptProgress | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as JsonRecord;
  const total = typeof record.total === "number" && Number.isFinite(record.total) && record.total > 0
    ? record.total : undefined;
  const processed = typeof record.processed === "number" && Number.isFinite(record.processed) && record.processed >= 0
    ? record.processed : undefined;
  if (total === undefined || processed === undefined) return undefined;
  const cache = typeof record.cache === "number" && Number.isFinite(record.cache) && record.cache >= 0
    ? record.cache : undefined;
  const timeMs = typeof record.time_ms === "number" && Number.isFinite(record.time_ms) && record.time_ms >= 0
    ? record.time_ms : undefined;
  return {
    total,
    processed,
    ...(cache !== undefined ? { cache } : {}),
    ...(timeMs !== undefined ? { time_ms: timeMs } : {}),
  };
}

export function normalizeStreamDelta(delta: StreamDelta): NormalizedStreamEvent[] {
  const events: NormalizedStreamEvent[] = [];
  if (delta.prompt_progress) events.push({ type: "prompt_progress", progress: delta.prompt_progress });
  if (delta.reasoning) events.push({ type: "reasoning_delta", text: delta.reasoning });
  if (delta.content) events.push({ type: "text_delta", text: delta.content });
  for (const toolCall of delta.tool_calls ?? []) {
    events.push({ type: "tool_call_delta", toolCall });
  }
  if (delta.finish_reason != null) {
    events.push({ type: "completed", finishReason: delta.finish_reason, usage: delta.usage, timings: delta.timings, ...(delta.metrics ? { metrics: delta.metrics } : {}) });
  } else if (delta.usage || delta.timings || delta.metrics) {
    events.push({ type: "stats", usage: delta.usage, timings: delta.timings, ...(delta.metrics ? { metrics: delta.metrics } : {}) });
  }
  return events;
}

export class SseParser {
  private buffer = "";
  private result = "";
  private finished = false;
  private readonly onDelta: (delta: StreamDelta) => void;

  constructor(onDelta: (delta: StreamDelta) => void) {
    this.onDelta = onDelta;
  }

  push(chunk: string): boolean {
    if (this.finished) return true;
    this.buffer += chunk;
    const lines = this.buffer.split("\n");
    this.buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (this.consumeLine(line.replace(/\r$/, ""))) return true;
    }
    return false;
  }

  finish(): string {
    if (!this.finished && this.buffer.trim()) this.consumeLine(this.buffer);
    this.buffer = "";
    return this.result;
  }

  value(): string {
    return this.result;
  }

  isFinished(): boolean {
    return this.finished;
  }

  private consumeLine(line: string): boolean {
    const text = line.trim();
    if (!text || text.startsWith(":")) return false;
    if (!text.startsWith("data:")) return false;
    const payload = text.slice(5).trim();
    if (payload === "[DONE]") {
      this.finished = true;
      return true;
    }
    let json: JsonRecord;
    try {
      const parsed: unknown = JSON.parse(payload);
      json = asRecord(parsed);
    } catch {
      throw new Error("The server returned an invalid SSE frame.");
    }
    if (json.error) {
      const detail = typeof json.error === "string" ? json.error : JSON.stringify(json.error);
      throw new Error(`The server returned an inference error: ${detail.slice(0, 500)}`);
    }
    const choices = Array.isArray(json.choices) ? json.choices : [];
    const choice = asRecord(choices[0]);
    const delta = asRecord(choice.delta);
    const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : "";
    const content = typeof delta.content === "string" ? delta.content : "";
    const rawToolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    const toolCalls: ToolCallDelta[] = rawToolCalls
      .map((value: unknown, index: number) => {
        const toolCall = asRecord(value);
        const fn = asRecord(toolCall.function);
        return {
          index: typeof toolCall.index === "number" ? toolCall.index : index,
          id: typeof toolCall.id === "string" ? toolCall.id : undefined,
          name: typeof fn.name === "string" ? fn.name : undefined,
          arguments: typeof fn.arguments === "string" ? fn.arguments : undefined,
        };
      })
      .filter((toolCall) => !!toolCall.id || !!toolCall.name || !!toolCall.arguments);
    const finishReason = typeof choice.finish_reason === "string" || choice.finish_reason === null
      ? choice.finish_reason
      : undefined;
    const usage = json.usage && typeof json.usage === "object" && !Array.isArray(json.usage)
      ? json.usage as StreamUsage : undefined;
    const timings = json.timings && typeof json.timings === "object" && !Array.isArray(json.timings)
      ? json.timings as StreamTimings : undefined;
    const metrics = json.metrics && typeof json.metrics === "object" && !Array.isArray(json.metrics)
      ? json.metrics as StreamMetrics : undefined;
    const promptProgress = parsePromptProgress(json.prompt_progress);
    if (reasoning || content || toolCalls.length || finishReason !== undefined || usage || timings || metrics || promptProgress) {
      this.onDelta({
        id: typeof json?.id === "string" ? json.id : undefined,
        model: typeof json?.model === "string" ? json.model : undefined,
        reasoning: reasoning || undefined,
        content: content || undefined,
        tool_calls: toolCalls.length ? toolCalls : undefined,
        finish_reason: finishReason,
        usage,
        timings,
        ...(metrics ? { metrics } : {}),
        ...(promptProgress ? { prompt_progress: promptProgress } : {}),
      });
      if (content) this.result += content;
    }
    return false;
  }
}
