import type { JsonObject } from "../../config/tuning/tuningValidation";
import type { EngineInfo, ProviderId } from "../providers";
import type { StreamDelta } from "../sse";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[];
  tool_call_id?: string;
  name?: string;
  tool_calls?: ChatToolCall[];
}

export interface ChatToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ChatTextPart {
  type: "text";
  text: string;
}

export interface ChatImagePart {
  type: "image_url";
  image_url: { url: string };
}

export type ChatContentPart =
  | ChatTextPart
  | ChatImagePart
  | { type: "input_audio"; input_audio: { data: string; format: string } }
  | { type: "input_video"; input_video: { data?: string; url?: string } }
  | { type: "video_url"; video_url: { url: string } }
  | { type: "aiolm_media"; media: { ref: string; kind: "image" | "audio" | "video" } };

export type ChatDelta = StreamDelta;

export interface ChatSampling {
  provider?: ProviderId;
  provider_options?: Record<string, unknown>;
  engine?: EngineInfo;
  /** Request-only output bound computed from the selected session's known context. */
  max_tokens_limit?: number;
  runtime_defaults?: string[];
  temperature: number;
  top_p: number;
  top_k: number;
  reasoning?: string;
  reasoning_effort?: string;
  options?: JsonObject;
  tools?: ChatToolDefinition[];
}

export interface ChatToolDefinition {
  type: "function";
  function: { name: string; description?: string; parameters: unknown };
}

export interface ChatRequestBody {
  model: string;
  messages: ChatMessage[];
  stream: true;
  [key: string]: unknown;
}
