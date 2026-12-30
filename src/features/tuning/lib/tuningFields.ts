import type { SliderScale } from "@/shared/config/tuning/sliderScale";
import { CACHE_TYPE_OPTIONS, MIROSTAT_OPTIONS } from "@/shared/config/tuning/tuningValidation";
import { serverAliasesForRequest } from '@/shared/config/tuning/tuningDefaults';
import type { TooltipContent } from "@/shared/components/controls/Tooltip";
import { tuningHelp } from "../copy/tuningHelp";
import type { Locale } from "@/shared/i18n/i18n";
import { matchesOptionFilter } from "../components/OptionFilterContext";

export type NumericKey =
  | "ngl" | "ctx_size" | "batch_size" | "ubatch_size" | "keep"
  | "n_cpu_moe" | "threads" | "parallel"
  | "request_timeout_seconds" | "sleep_idle_seconds" | "temperature" | "top_p" | "top_k"
  | "spec_draft_n_max" | "spec_draft_n_min" | "spec_draft_p_min" | "spec_draft_p_split"
  | "reasoning_budget";

export type ServerTextKey =
  | "spec_type" | "spec_draft_ngl" | "spec_draft_device" | "spec_draft_model"
  | "reasoning" | "reasoning_format" | "reasoning_budget_message" | "reasoning_preserve" | "mmproj"
  | "cache_type_k" | "cache_type_v";

/** Field categories used to distinguish request options from server options. */
export type TuningCategoryId =
  | "runtime"
  | "context"
  | "sampling"
  | "reasoning"
  | "speculative"
  | "multimodal"
  | "options"
  | "advanced";

/** Small, serializable tooltip payload shared by option editors. */
export type TuningTooltip = TooltipContent;

interface TuningFieldMetadata {
  /** Semantic category used by option descriptions. */
  category: TuningCategoryId;
  /** Localizable description shared by the field and search index. */
  tooltip: TuningTooltip;
  /** Upstream names, including aliases when a field maps to more than one. */
  aliases?: readonly string[];
  /** Upstream request key when it differs from the persisted/UI key. */
  requestKey?: string;
  /**
   * What the slider covers and how it moves. Typing accepts any value from
   * `min` to `max`, which are the setting's own bounds rather than a guess at
   * what is sensible.
   */
  slider?: SliderScale;
}

/** Type bounds for settings whose size the runtime, not this app, judges. */
const U32_MAX = 4_294_967_295;
const I32_MAX = 2_147_483_647;
const FLOAT_MAX = Number.MAX_VALUE;

/** Slider stops shared by settings measured the same way. */
const CONTEXT_STOPS = [0, 512, 1024, 2048, 4096, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072, 196608, 262144, 524288, 1048576];
const BATCH_STOPS = [32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384];
const TOKEN_WINDOW_STOPS = [0, 16, 32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768];
const DRAFT_TOKEN_STOPS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 20, 24, 32, 48, 64];

export interface NumericField extends TuningFieldMetadata {
  key: NumericKey;
  label: string;
  /** Arrow-key increment while typing; 1 or more also means whole numbers only. */
  step: number;
  min: number;
  max: number;
  excludedValues?: readonly number[];
  allowZero?: boolean;
  server: boolean;
  hint: string;
}

export interface ChatOptionField extends TuningFieldMetadata {
  key: string;
  label: string;
  /** Arrow-key increment while typing; 1 or more also means whole numbers only. */
  step: number;
  min: number;
  /** Whether the lower endpoint itself is invalid (for example repeat_penalty > 0). */
  minExclusive?: boolean;
  max: number;
  defaultValue: number;
  hint: string;
  options?: readonly { value: number; label: string }[];
}

export const SERVER_FIELDS: NumericField[] = [
  { key: "ngl", label: "GPU layers (ngl)", step: 1, min: 0, max: 999, slider: { max: 99 }, server: true, hint: "0–999. 0 keeps inference on CPU; a value past the layer count offloads all of them.", category: "runtime", tooltip: { title: "GPU layers", description: "Number of model layers offloaded to the selected GPU." }, aliases: ["--n-gpu-layers", "--gpu-layers", "-ngl"] },
  { key: "ctx_size", label: "Context size", step: 1, min: 512, max: U32_MAX, slider: { stops: CONTEXT_STOPS }, allowZero: true, server: true, hint: "0 uses the model context size; explicit context sizes start at 512 in this app. Restart required.", category: "context", tooltip: { title: "Context size", description: "Maximum prompt and generation context allocated by the server. 0 uses the model context size; this app accepts explicit sizes of at least 512 tokens." }, aliases: ["--ctx-size", "-c"] },
  { key: "batch_size", label: "Batch size", step: 1, min: 1, max: U32_MAX, slider: { stops: BATCH_STOPS }, server: true, hint: "Logical prompt-processing batch. Restart required.", category: "context", tooltip: { title: "Batch size", description: "Maximum number of tokens processed together during prompt evaluation." }, aliases: ["--batch-size", "-b"] },
  { key: "ubatch_size", label: "Micro batch size", step: 1, min: 1, max: U32_MAX, slider: { stops: BATCH_STOPS }, server: true, hint: "Physical micro-batch; keep it at or below batch size.", category: "context", tooltip: { title: "Micro batch size", description: "Physical batch submitted to the backend at once; smaller values reduce peak memory." }, aliases: ["--ubatch-size", "-ub"] },
  { key: "keep", label: "Keep prompt tokens", step: 1, min: -1, max: I32_MAX, slider: { stops: [-1, 0, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768] }, server: true, hint: "−1 keeps all initial prompt tokens; 0 keeps none. Restart required.", category: "context", tooltip: { title: "Keep prompt tokens", description: "Number of initial prompt tokens retained when the context window shifts; −1 keeps all and 0 keeps none." }, aliases: ["--keep"] },
  { key: "n_cpu_moe", label: "CPU MoE (n-cpu-moe)", step: 1, min: 0, max: U32_MAX, slider: { max: 99 }, server: true, hint: "MoE weights of the first N layers kept on CPU.", category: "runtime", tooltip: { title: "CPU MoE", description: "Keep the mixture-of-experts weights of the first N layers on the CPU, not N individual experts." }, aliases: ["--n-cpu-moe", "-ncmoe"] },
  { key: "threads", label: "Threads", step: 1, min: 0, max: U32_MAX, slider: { stops: [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 32, 48, 64, 96, 128] }, server: true, hint: "0 = auto. Restart required.", category: "runtime", tooltip: { title: "CPU threads", description: "Inference thread count; zero lets llama.cpp choose automatically." }, aliases: ["--threads", "-t"] },
  { key: "parallel", label: "Server slots", step: 1, min: 0, max: U32_MAX, slider: { stops: [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 16, 24, 32, 64] }, server: true, hint: "0 = auto. More slots increase concurrent memory use.", category: "runtime", tooltip: { title: "Server slots", description: "Concurrent request slots. More slots increase KV memory use." }, aliases: ["--parallel", "-np"] },
  { key: "request_timeout_seconds", label: "Request timeout (seconds)", step: 1, min: 1, max: 86400, slider: { stops: [30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 43200, 86400] }, server: true, hint: "llama-server read/write timeout. Restart required.", category: "runtime", tooltip: { title: "Request timeout", description: "Maximum time llama-server waits for a request or response." }, aliases: ["--timeout", "-to"] },
  { key: "sleep_idle_seconds", label: "Sleep after idle (seconds)", step: 1, min: -1, max: 604800, slider: { stops: [-1, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400, 28800, 43200, 86400] }, excludedValues: [0], server: true, hint: "−1 disables sleep; otherwise use a positive number of seconds.", category: "runtime", tooltip: { title: "Idle sleep", description: "Release idle compute state after a positive number of seconds; −1 disables sleep. 0 is not accepted by llama.cpp." }, aliases: ["--sleep-idle-seconds"] },
];

export const MTP_FIELDS: NumericField[] = [
  { key: "spec_draft_n_max", label: "Draft max tokens", step: 1, min: 0, max: U32_MAX, slider: { stops: DRAFT_TOKEN_STOPS }, server: true, hint: "Maximum number of tokens proposed by the draft model.", category: "speculative", tooltip: { title: "Draft max tokens", description: "Upper bound for tokens proposed by the speculative draft model." }, aliases: ["--spec-draft-n-max"] },
  { key: "spec_draft_n_min", label: "Draft min tokens", step: 1, min: 0, max: U32_MAX, slider: { stops: DRAFT_TOKEN_STOPS }, server: true, hint: "--spec-draft-n-min. Default: 0.", category: "speculative", tooltip: { title: "Draft min tokens", description: "Minimum draft proposal size before verification." }, aliases: ["--spec-draft-n-min"] },
  { key: "spec_draft_p_min", label: "Draft min probability", step: 0.01, min: 0, max: 1, slider: { step: 0.05 }, server: true, hint: "--spec-draft-p-min. 0 disables the threshold.", category: "speculative", tooltip: { title: "Draft min probability", description: "Reject draft tokens below this probability threshold." }, aliases: ["--spec-draft-p-min", "--draft-p-min"] },
  { key: "spec_draft_p_split", label: "Draft split probability", step: 0.01, min: 0, max: 1, slider: { step: 0.05 }, server: true, hint: "Probability threshold for splitting speculative draft work.", category: "speculative", tooltip: { title: "Draft split probability", description: "Probability used to split speculative draft work." }, aliases: ["--spec-draft-p-split", "--draft-p-split"] },
];

export const REASONING_FIELDS: NumericField[] = [
  { key: "reasoning_budget", label: "Reasoning token budget", step: 1, min: -1, max: I32_MAX, slider: { stops: [-1, 0, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072] }, server: true, hint: "−1 is unlimited; 0 ends thinking immediately.", category: "reasoning", tooltip: { title: "Reasoning budget", description: "Maximum reasoning tokens at server start; −1 leaves the budget unlimited." }, aliases: ["--reasoning-budget"] },
];

export const SAMPLING_FIELDS: NumericField[] = [
  { key: "temperature", label: "Temperature", step: 0.05, min: 0, max: FLOAT_MAX, slider: { max: 2 }, server: false, hint: "0–2 slider range. Not a probability; values above 1 are valid.", category: "sampling", tooltip: { title: "Temperature", description: "Controls output randomness, not a probability. 0 selects greedily; values above 1 are valid and produce more varied responses. The slider uses a 0–2 range." }, aliases: ["temperature"] },
  { key: "top_p", label: "Top-p", step: 0.01, min: 0.01, max: 1, slider: { min: 0.05, step: 0.05 }, server: false, hint: "0.01–1. Nucleus sampling.", category: "sampling", tooltip: { title: "Top-p", description: "Limits sampling to the smallest set of tokens within this cumulative probability." }, aliases: ["top_p"] },
  { key: "top_k", label: "Top-k", step: 1, min: 0, max: I32_MAX, slider: { stops: [0, 1, 5, 10, 20, 30, 40, 50, 64, 80, 100, 150, 200] }, server: false, hint: "0 disables Top-k; otherwise limits the candidate pool.", category: "sampling", tooltip: { title: "Top-k", description: "Limits sampling to the most likely K candidate tokens; 0 disables this filter." }, aliases: ["top_k"] },
];

export const ADVANCED_SAMPLING_FIELDS: ChatOptionField[] = [
  { key: "min_p", label: "Min-p", step: 0.01, min: 0, max: 1, slider: { max: 0.5 }, defaultValue: 0.05, hint: "0 disables. Minimum probability relative to the best token.", category: "sampling", tooltip: { title: "Min-p", description: "Discard tokens below this share of the most likely token's probability." }, aliases: ["min_p"] },
  { key: "top_n_sigma", label: "Top-n-sigma", step: 0.01, min: -1, max: FLOAT_MAX, slider: { stops: [-1, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5] }, defaultValue: -1, hint: "−1 disables sigma sampling.", category: "sampling", tooltip: { title: "Top-n-sigma", description: "Use the logits distribution's standard deviation to trim candidates." }, aliases: ["top_n_sigma"] },
  { key: "typical_p", label: "Typical-p", step: 0.01, min: 0, max: 1, slider: { step: 0.05 }, defaultValue: 1, hint: "1 disables locally typical sampling.", category: "sampling", tooltip: { title: "Typical-p", description: "Prefer tokens whose information content is typical for the distribution." }, aliases: ["typical_p"] },
  { key: "xtc_probability", label: "XTC probability", step: 0.01, min: 0, max: 1, slider: { step: 0.05 }, defaultValue: 0, hint: "0 disables XTC sampling.", category: "sampling", tooltip: { title: "XTC probability", description: "Probability of applying the XTC token filter." }, aliases: ["xtc_probability"] },
  { key: "xtc_threshold", label: "XTC threshold", step: 0.01, min: 0, max: 1, slider: { max: 0.5 }, defaultValue: 0.1, hint: "1 disables XTC token filtering.", category: "sampling", tooltip: { title: "XTC threshold", description: "Minimum candidate probability used by XTC filtering." }, aliases: ["xtc_threshold"] },
  { key: "dynatemp_range", label: "Dynamic temperature range", step: 0.05, min: 0, max: FLOAT_MAX, slider: { max: 2 }, defaultValue: 0, hint: "0 disables dynamic temperature.", category: "sampling", tooltip: { title: "Dynamic temperature range", description: "Amount by which temperature can vary with the distribution." }, aliases: ["dynatemp_range"] },
  { key: "dynatemp_exponent", label: "Dynamic temperature exponent", step: 0.05, min: 0.1, max: FLOAT_MAX, slider: { max: 3, step: 0.1 }, defaultValue: 1, hint: "Exponent used when dynamic temperature is enabled.", category: "sampling", tooltip: { title: "Dynamic temperature exponent", description: "Exponent applied to the dynamic temperature adjustment." }, aliases: ["dynatemp_exponent"] },
  { key: "repeat_last_n", label: "Repeat last n", step: 1, min: 0, max: I32_MAX, slider: { stops: TOKEN_WINDOW_STOPS }, defaultValue: 64, hint: "0 disables repetition penalties. Negative windows are not accepted by the current request schema.", category: "sampling", tooltip: { title: "Repeat window", description: "Number of recent tokens examined for repetition penalties; 0 disables them. Negative windows are not accepted by the current request schema." }, aliases: ["repeat_last_n"] },
  { key: "repeat_penalty", label: "Repeat penalty", step: 0.01, min: 0, minExclusive: true, max: FLOAT_MAX, slider: { min: 0.8, max: 1.5 }, defaultValue: 1, hint: "Must be greater than 0; 1 disables the traditional repetition penalty.", category: "sampling", tooltip: { title: "Repeat penalty", description: "Penalize tokens that appeared in the repetition window. Must be greater than 0; 1 disables the penalty." }, aliases: ["repeat_penalty"] },
  { key: "presence_penalty", label: "Presence penalty", step: 0.01, min: -2, max: 2, slider: { step: 0.1 }, defaultValue: 0, hint: "0 disables presence penalty.", category: "sampling", tooltip: { title: "Presence penalty", description: "Adjust the likelihood of tokens that have appeared at least once." }, aliases: ["presence_penalty"] },
  { key: "frequency_penalty", label: "Frequency penalty", step: 0.01, min: -2, max: 2, slider: { step: 0.1 }, defaultValue: 0, hint: "0 disables frequency penalty.", category: "sampling", tooltip: { title: "Frequency penalty", description: "Adjust token likelihood based on how often each token appeared." }, aliases: ["frequency_penalty"] },
  { key: "dry_multiplier", label: "DRY multiplier", step: 0.05, min: 0, max: FLOAT_MAX, slider: { max: 2, step: 0.1 }, defaultValue: 0, hint: "0 disables DRY repetition control.", category: "sampling", tooltip: { title: "DRY multiplier", description: "Strength of the DRY repetition penalty." }, aliases: ["dry_multiplier"] },
  { key: "dry_base", label: "DRY base", step: 0.05, min: 1, max: FLOAT_MAX, slider: { max: 3 }, defaultValue: 1.75, hint: "Exponential base for DRY penalties.", category: "sampling", tooltip: { title: "DRY base", description: "Exponential base used to scale DRY penalties." }, aliases: ["dry_base"] },
  { key: "dry_allowed_length", label: "DRY allowed length", step: 1, min: 0, max: I32_MAX, slider: { max: 20 }, defaultValue: 2, hint: "Repeated sequence length allowed before DRY applies.", category: "sampling", tooltip: { title: "DRY allowed length", description: "Repeated sequence length allowed before DRY is applied." }, aliases: ["dry_allowed_length"] },
  { key: "dry_penalty_last_n", label: "DRY penalty last n", step: 1, min: 0, max: I32_MAX, slider: { stops: TOKEN_WINDOW_STOPS }, defaultValue: 64, hint: "0 disables the DRY scan window.", category: "sampling", tooltip: { title: "DRY scan window", description: "Number of recent tokens scanned for repeated sequences." }, aliases: ["dry_penalty_last_n"] },
  { key: "mirostat", label: "Mirostat mode", step: 1, min: 0, max: 2, defaultValue: 0, options: MIROSTAT_OPTIONS, hint: "0 off, 1 Mirostat, 2 Mirostat 2.0.", category: "sampling", tooltip: { title: "Mirostat mode", description: "Adaptive sampler mode; 0 leaves Mirostat disabled." }, aliases: ["mirostat"] },
  { key: "mirostat_lr", label: "Mirostat learning rate", step: 0.01, min: 0, max: 1, slider: { max: 0.5 }, defaultValue: 0.1, hint: "Eta parameter used by Mirostat.", category: "sampling", tooltip: { title: "Mirostat learning rate", description: "CLI alias for request field mirostat_eta.", }, aliases: ["--mirostat-lr", "mirostat_lr"], requestKey: "mirostat_eta" },
  { key: "mirostat_ent", label: "Mirostat target entropy", step: 0.1, min: 0, max: FLOAT_MAX, slider: { max: 10, step: 0.5 }, defaultValue: 5, hint: "Tau parameter used by Mirostat.", category: "sampling", tooltip: { title: "Mirostat target entropy", description: "CLI alias for request field mirostat_tau.", }, aliases: ["--mirostat-ent", "mirostat_ent"], requestKey: "mirostat_tau" },
  { key: "seed", label: "Seed", step: 1, min: -1, max: 4294967295, slider: false, defaultValue: -1, hint: "−1 selects a random seed for each request.", category: "sampling", tooltip: { title: "Seed", description: "Seed for deterministic sampling; −1 selects a random seed." }, aliases: ["seed"] },
  { key: "max_tokens", label: "Max tokens", step: 1, min: -1, max: I32_MAX, slider: { stops: [-1, 128, 256, 512, 1024, 2048, 4096, 8192, 16384, 32768, 65536, 131072] }, defaultValue: -1, hint: "−1 uses the server default / available context.", category: "sampling", tooltip: { title: "Max tokens", description: "Maximum completion tokens; sent as max_tokens on the chat request." }, aliases: ["max_tokens", "max_completion_tokens", "n_predict"], requestKey: "max_tokens" },
  { key: "n_probs", label: "Token probabilities", step: 1, min: 0, max: I32_MAX, slider: { max: 20 }, defaultValue: 0, hint: "0 disables probability data in the response.", category: "sampling", tooltip: { title: "Token probabilities", description: "Number of token probabilities to request in the response." }, aliases: ["n_probs", "logprobs"] },
  { key: "min_keep", label: "Minimum kept tokens", step: 1, min: 0, max: I32_MAX, slider: { max: 20 }, defaultValue: 0, hint: "0 lets samplers choose freely.", category: "sampling", tooltip: { title: "Minimum kept tokens", description: "Keep at least this many candidates through sampler stages." }, aliases: ["min_keep"] },
  { key: "t_max_predict_ms", label: "Prediction time limit (ms)", step: 1, min: -1, max: 3600000, slider: { stops: [-1, 1000, 5000, 10000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000] }, defaultValue: -1, hint: "-1 or 0 disables the generation time limit.", category: "sampling", tooltip: { title: "Prediction time limit", description: "Stop generation after this many milliseconds; non-positive values disable the limit." }, aliases: ["t_max_predict_ms"] },
  { key: "id_slot", label: "Slot id", step: 1, min: -1, max: I32_MAX, slider: false, defaultValue: -1, hint: "−1 lets llama-server choose an idle slot.", category: "sampling", tooltip: { title: "Slot id", description: "Pin this request to a llama-server slot; −1 selects automatically." }, aliases: ["id_slot"] },
];

export interface ServerTextField extends TuningFieldMetadata {
  key: ServerTextKey;
  label: string;
  options?: readonly string[];
}

/** Non-numeric dedicated controls included in the same category/search index. */
export const SERVER_TEXT_FIELDS: ServerTextField[] = [
  { key: "spec_type", label: "Speculative type", category: "speculative", tooltip: { title: "Speculative type", description: "Select the draft or n-gram strategy used by llama.cpp." }, aliases: ["--spec-type"] },
  { key: "spec_draft_ngl", label: "Draft GPU layers", category: "speculative", tooltip: { title: "Draft GPU layers", description: "GPU layers used by the speculative draft model." }, aliases: ["--spec-draft-ngl", "--gpu-layers-draft", "--n-gpu-layers-draft"] },
  { key: "spec_draft_device", label: "Draft device", category: "speculative", tooltip: { title: "Draft device", description: "Optional device selector for speculative decoding." }, aliases: ["--spec-draft-device", "-devd", "--device-draft"] },
  { key: "spec_draft_model", label: "Draft model", category: "speculative", tooltip: { title: "Draft model", description: "Optional GGUF draft model used by draft-based speculation." }, aliases: ["--spec-draft-model", "-md", "--model-draft"] },
  { key: "reasoning", label: "Reasoning mode", category: "reasoning", tooltip: { title: "Reasoning mode", description: "Server-side reasoning mode: automatic, on, or off." }, aliases: ["--reasoning", "-rea"] },
  { key: "reasoning_format", label: "Reasoning format", category: "reasoning", tooltip: { title: "Reasoning format", description: "Format used to expose reasoning content from the runtime." }, aliases: ["--reasoning-format"] },
  { key: "reasoning_budget_message", label: "Reasoning budget message", category: "reasoning", tooltip: { title: "Budget message", description: "Optional message emitted when the reasoning budget is exhausted." }, aliases: ["--reasoning-budget-message"] },
  { key: "reasoning_preserve", label: "Preserve reasoning", category: "reasoning", tooltip: { title: "Preserve reasoning", description: "Choose whether reasoning content is preserved between template stages." }, aliases: ["--reasoning-preserve", "--no-reasoning-preserve"] },
  { key: "mmproj", label: "Vision projector", category: "multimodal", tooltip: { title: "Vision projector", description: "Local mmproj GGUF sidecar used for image input." }, aliases: ["--mmproj", "-mm"] },
  { key: "cache_type_k", label: "KV cache key type", category: "context", tooltip: { title: "KV cache key type", description: "Data type used for key vectors in the server KV cache." }, aliases: ["--cache-type-k", "-ctk"], options: CACHE_TYPE_OPTIONS },
  { key: "cache_type_v", label: "KV cache value type", category: "context", tooltip: { title: "KV cache value type", description: "Data type used for value vectors in the server KV cache." }, aliases: ["--cache-type-v", "-ctv"], options: CACHE_TYPE_OPTIONS },
];

export interface TuningFieldCatalogEntry {
  key: string;
  label: string;
  category: TuningCategoryId;
  tooltip: TuningTooltip;
  aliases?: readonly string[];
  requestKey?: string;
  options?: readonly string[] | readonly { value: number; label: string }[];
  kind: "numeric" | "text" | "chat-option";
}

/** Field descriptions shared by the model settings and runtime option editors. */
export const TUNING_FIELD_CATALOG: readonly TuningFieldCatalogEntry[] = [
  ...SERVER_FIELDS.map((field) => ({ ...field, kind: "numeric" as const })),
  ...MTP_FIELDS.map((field) => ({ ...field, kind: "numeric" as const })),
  ...REASONING_FIELDS.map((field) => ({ ...field, kind: "numeric" as const })),
  ...SAMPLING_FIELDS.map((field) => ({ ...field, kind: "numeric" as const })),
  ...ADVANCED_SAMPLING_FIELDS.map((field) => ({ ...field, kind: "chat-option" as const })),
  ...SERVER_TEXT_FIELDS.map((field) => ({ ...field, kind: "text" as const })),
];

export const chatOptionValue = (cfg: { chat_options?: Record<string, unknown>; server_args?: string[] }, field: ChatOptionField): number => {
  const options = cfg.chat_options;
  const keys = [field.requestKey ?? field.key, field.key, ...(field.aliases ?? [])];
  const key = keys.find(name => !name.startsWith('-') && options?.[name] !== undefined);
  const value = key === undefined ? undefined : options?.[key];
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const args = cfg.server_args ?? [];
  const flags = serverAliasesForRequest(field.key);
  let inherited = field.defaultValue;
  for (let index = 0; index < args.length; index++) {
    const token = args[index]!; // The loop bound proves this index exists in the unchanged argument array.
    if (!flags.includes(token.split('=', 1)[0] ?? token)) continue;
    const raw = token.includes('=') ? token.slice(token.indexOf('=') + 1) : args[index + 1];
    const parsed = raw?.trim() ? Number(raw) : NaN;
    if (Number.isFinite(parsed)) inherited = parsed;
  }
  return inherited;
};

function tuningFieldSuffix(key: string): string {
  return key.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join("");
}

type FieldTranslator = (key: import("@/shared/i18n/i18nUnified").UnifiedKey, vars?: import("@/shared/i18n/i18nUnified").TranslationVars) => string;

function translateFieldKey(
  t: FieldTranslator,
  key: string,
  fallback: string,
): string {
  const translated = t(key as import("@/shared/i18n/i18nUnified").UnifiedKey);
  // i18n returns the key itself when missing; fallback to hardcoded English
  return translated === key || translated.startsWith("extra.") || translated.startsWith("panel.") ? fallback : translated;
}

export function tuningFieldLabel(
  t: FieldTranslator,
  field: { key: string; label: string },
): string {
  const suffix = tuningFieldSuffix(field.key);
  return translateFieldKey(t, `extra.tuningField${suffix}Label`, field.label);
}

export function tuningFieldHint(
  t: FieldTranslator,
  field: { key: string; hint?: string },
): string {
  const suffix = tuningFieldSuffix(field.key);
  const fallback = field.hint ?? "";
  return translateFieldKey(t, `extra.tuningField${suffix}Hint`, fallback);
}

export function tuningFieldTooltip(
  t: FieldTranslator,
  field: { key: string; tooltip: TuningTooltip },
): TuningTooltip {
  const suffix = tuningFieldSuffix(field.key);
  return {
    title: translateFieldKey(t, `extra.tuningField${suffix}TooltipTitle`, field.tooltip.title),
    description: translateFieldKey(t, `extra.tuningField${suffix}TooltipDesc`, field.tooltip.description),
  };
}

/** One complete explanation, including any special values, without repeating hints. */
export function tuningFieldDescription(
  t: FieldTranslator,
  field: { key: string; tooltip: TuningTooltip; hint?: string },
): string {
  const description = tuningFieldTooltip(t, field).description;
  return description || tuningFieldHint(t, field);
}

/** Combined searchable terms (key, flags, label, description) for inline option filtering. */
export function tuningFieldSearchText(
  t: FieldTranslator,
  field: { key: string; label: string; aliases?: readonly string[]; requestKey?: string; tooltip: TuningTooltip; hint?: string },
  extraTerms: readonly (string | undefined)[] = [],
): string {
  return [
    field.key,
    tuningFieldLabel(t, field),
    ...serverAliasesForRequest(field.key),
    ...(field.aliases ?? []),
    field.requestKey,
    tuningFieldDescription(t, field),
    ...extraTerms,
  ].filter(Boolean).join(' ');
}

/** Search terms for a SERVER_TEXT_FIELDS entry by key, merged with extra localized strings. */
export function serverTextSearchText(
  t: FieldTranslator,
  key: ServerTextKey,
  extraTerms: readonly (string | undefined)[] = [],
): string {
  const field = SERVER_TEXT_FIELDS.find(item => item.key === key);
  return field ? tuningFieldSearchText(t, field, extraTerms) : [key, ...extraTerms].filter(Boolean).join(' ');
}

/** Shared match check per native tuning group so sections and fields filter in lockstep. */
export function tuningSectionMatches(query: string, t: FieldTranslator, locale: Locale, benchmark: boolean) {
  const help = tuningHelp[locale];
  const tuning = SERVER_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)))
    || matchesOptionFilter(query, `flash_attn --flash-attn -fa ${t("ui.flashAttention")} ${help.flashAttention}`)
    || (["cache_type_k", "cache_type_v"] as const).some(key => matchesOptionFilter(query, serverTextSearchText(t, key)));
  const sampling = !benchmark && (
    SAMPLING_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)))
    || matchesOptionFilter(query, `samplers --samplers ${t("ui.samplerChain")} ${t("extra.samplerChainTitle")} ${help.samplerChain}`)
    || ADVANCED_SAMPLING_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)))
  );
  const reasoning = matchesOptionFilter(query, serverTextSearchText(t, "reasoning", [t("ui.reasoningMode"), help.reasoning]))
    || matchesOptionFilter(query, serverTextSearchText(t, "reasoning_format", [t("ui.reasoningFormat"), help.reasoningFormat]))
    || matchesOptionFilter(query, serverTextSearchText(t, "reasoning_preserve", [t("ui.reasoningPreserve"), help.reasoningPreserve]))
    || (!benchmark && matchesOptionFilter(query, `reasoning_effort --reasoning-effort ${t("ui.reasoningEffort")} ${help.reasoningEffort}`))
    || REASONING_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)))
    || matchesOptionFilter(query, serverTextSearchText(t, "reasoning_budget_message", [t("ui.budgetMessageLabel"), help.reasoningBudgetMessage]));
  const speculative = matchesOptionFilter(query, serverTextSearchText(t, "spec_type", [t("ui.specTypeLabel"), help.specType]))
    || matchesOptionFilter(query, serverTextSearchText(t, "spec_draft_model", [t("ui.specDraftModelLabel"), help.specDraftModel]))
    || matchesOptionFilter(query, serverTextSearchText(t, "spec_draft_ngl", [t("ui.specDraftNglLabel"), help.specDraftGpuLayers]))
    || MTP_FIELDS.some(field => matchesOptionFilter(query, tuningFieldSearchText(t, field)));
  return { tuning, sampling, reasoning, speculative };
}
