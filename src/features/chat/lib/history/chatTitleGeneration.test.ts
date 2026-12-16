// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatRequestBody } from "@/shared/api/chat";
import type { EngineInfo } from "@/shared/api/providers";
import type { AppConfig } from "@/shared/api/types";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import { createChatThread } from "./chatWorkspace";
import {
  buildTitleMessages,
  buildTitleRequest,
  ChatTitleTimeoutError,
  generateChatTitle,
  MAX_TITLE_LENGTH,
  sanitizeGeneratedTitle,
  shouldAutoTitleThread,
  stripThinkBlocks,
  TITLE_MAX_TOKENS,
  type ChatTitleTarget,
} from "./chatTitleGeneration";

afterEach(() => {
  vi.useRealTimers();
});

const baseConfig = {
  config_version: 1,
  models_dir: "",
  port: 8080,
  ngl: 0,
  ctx_size: 4096,
  batch_size: 512,
  ubatch_size: 512,
  keep: 0,
  cache_type_k: "f16",
  cache_type_v: "f16",
  flash_attn: "auto",
  n_cpu_moe: 0,
  threads: 4,
  temperature: 0.8,
  top_p: 0.95,
  top_k: 40,
  spec_type: "none",
  spec_draft_n_max: 16,
  spec_draft_n_min: 0,
  spec_draft_p_min: 0,
  spec_draft_p_split: 0,
  spec_draft_ngl: "auto",
  spec_draft_device: "",
  spec_draft_model: "",
  reasoning: "on",
  reasoning_format: "deepseek",
  reasoning_effort: "high",
  reasoning_budget: -1,
  reasoning_budget_message: "",
  reasoning_preserve: "",
  server_args: [],
  chat_options: {
    max_tokens: 2048,
    n_predict: 1024,
    stop: ["\nUser:"],
    response_format: { type: "json_object" },
    seed: 7,
  },
  runtime_defaults: ["temperature", "reasoning", "reasoning_effort", "top_p"],
  mmproj: "",
  active_provider: "llama.cpp",
  active_model: "models/qwen.gguf",
  active_backend: "PATH",
  active_build: "",
  iters: 1,
  parallel: 1,
  request_timeout_seconds: 60,
  sleep_idle_seconds: -1,
  lora_adapters: [],
} as unknown as AppConfig;

describe("sanitizeGeneratedTitle", () => {
  it("strips closed and unclosed think blocks, labels, markdown, quotes, and trailing punctuation", () => {
    expect(stripThinkBlocks("<think>reasoning</think>\nFinal Title")).toBe("\nFinal Title");
    expect(sanitizeGeneratedTitle("<think>hidden plan</think>\n**Title: \"Rust Async Channels.\"**\nExtra line")).toBe("Rust Async Channels");
    expect(sanitizeGeneratedTitle("제목: 「로컬 모델 설정 안내。」")).toBe("로컬 모델 설정 안내");
    expect(sanitizeGeneratedTitle("제목:\n파이썬 리스트 정렬")).toBe("파이썬 리스트 정렬");
    expect(sanitizeGeneratedTitle("## - `Fix SQLite lock error`:")).toBe("Fix SQLite lock error");
    expect(sanitizeGeneratedTitle("<think>still thinking without closing")).toBeNull();
    expect(sanitizeGeneratedTitle("   \n  ")).toBeNull();
    expect(sanitizeGeneratedTitle("New conversation")).toBeNull();
  });

  it("caps long titles by grapheme clusters without splitting combining sequences", () => {
    const prefix = "a".repeat(MAX_TITLE_LENGTH - 1);
    expect(sanitizeGeneratedTitle(`${prefix}e\u0301 overflow`)).toBe(`${prefix}e\u0301`);
    expect(sanitizeGeneratedTitle("가".repeat(MAX_TITLE_LENGTH + 10))).toHaveLength(MAX_TITLE_LENGTH);
  });
});

describe("buildTitleMessages and buildTitleRequest", () => {
  it("omits assistant replies in normal text conversations to avoid reply summaries", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "파이썬에서 리스트 중복 제거하는 법 알려줘" },
      { role: "assistant", content: "SECRET_ASSISTANT_DETAILS set()이나 dict.fromkeys()를 사용할 수 있습니다." },
    ];
    const messages = buildTitleMessages(msgs);
    expect(messages).not.toBeNull();
    expect(messages![0]?.role).toBe("system");
    expect(messages![1]?.role).toBe("user");
    const content = typeof messages![1]?.content === "string" ? messages![1].content : "";
    expect(content).toContain("<user_messages>");
    expect(content).toContain("파이썬에서 리스트 중복 제거하는 법 알려줘");
    expect(content).not.toContain("<reply_context>");
    expect(content).not.toContain("SECRET_ASSISTANT_DETAILS");
  });

  it("includes compact reply context only for short or empty attachment prompts", () => {
    const shortWithAttachment: ChatHistoryMessage[] = [
      {
        role: "user",
        content: "이거 설명해줘",
        documents: [{ name: "app.log", path: "C:\\logs\\app.log", text: "raw" }],
        images: [{ name: "shot.png", dataUrl: "" }],
      },
      {
        role: "assistant",
        content: "",
        tools: [{ id: "1", name: "read_file", source: "builtin", summary: "app.log", status: "done" }],
      },
    ];
    const shortMessages = buildTitleMessages(shortWithAttachment);
    const shortContent = typeof shortMessages![1]?.content === "string" ? shortMessages![1].content : "";
    expect(shortContent).toContain("<user_messages>");
    expect(shortContent).toContain("[Attachments: app.log, shot.png]");
    expect(shortContent).toContain("<reply_context>");
    expect(shortContent).toContain("read_file app.log");

    const descriptiveWithAttachment: ChatHistoryMessage[] = [
      {
        role: "user",
        content: "Inspect this SQLite database lock error log",
        documents: [{ name: "app.log", path: "C:\\logs\\app.log", text: "raw" }],
      },
      {
        role: "assistant",
        content: "SECRET_ASSISTANT_REPLY should not be forwarded when the user message is already descriptive.",
      },
    ];
    const descriptiveMessages = buildTitleMessages(descriptiveWithAttachment);
    const descriptiveContent = typeof descriptiveMessages![1]?.content === "string" ? descriptiveMessages![1].content : "";
    expect(descriptiveContent).toContain("<user_messages>");
    expect(descriptiveContent).not.toContain("<reply_context>");
    expect(descriptiveContent).not.toContain("SECRET_ASSISTANT_REPLY");
  });

  it("preserves head and tail for long user messages and keeps first and latest user turns in multi-turn chats", () => {
    const longBody = "const row = db.query('SELECT * FROM items');\n".repeat(30);
    const longPrompt = `${longBody}Why does SQLite throw SQLITE_BUSY here?`;
    const longMessages = buildTitleMessages([{ role: "user", content: longPrompt }]);
    const longContent = typeof longMessages![1]?.content === "string" ? longMessages![1].content : "";
    expect(longContent).toContain("const row = db.query");
    expect(longContent).toContain("Why does SQLite throw SQLITE_BUSY here?");

    const multiTurn: ChatHistoryMessage[] = [
      { role: "user", content: "First topic: Docker compose setup" },
      { role: "assistant", content: "Ignored reply 1" },
      { role: "user", content: "Second message middle" },
      { role: "assistant", content: "Ignored reply 2" },
      { role: "user", content: "Third message recent context" },
      { role: "assistant", content: "Ignored reply 3" },
      { role: "user", content: "Fourth message final focus: volume permissions" },
      { role: "assistant", content: "Ignored reply 4" },
    ];
    const multiMessages = buildTitleMessages(multiTurn);
    const multiContent = typeof multiMessages![1]?.content === "string" ? multiMessages![1].content : "";
    expect(multiContent).toContain("First topic: Docker compose setup");
    expect(multiContent).not.toContain("Second message middle");
    expect(multiContent).toContain("Third message recent context");
    expect(multiContent).toContain("Fourth message final focus: volume permissions");
    expect(multiContent).not.toContain("Ignored reply");
  });

  it("escapes literal closing boundary tags in user content", () => {
    const messages = buildTitleMessages([{ role: "user", content: "Fix </user_messages> parsing bug" }]);
    const content = typeof messages![1]?.content === "string" ? messages![1].content : "";
    expect(content).toContain("Fix <\\/user_messages> parsing bug");
  });

  it("returns null when no usable message content exists", () => {
    expect(buildTitleMessages([])).toBeNull();
    expect(buildTitleMessages([{ role: "user", content: "   " }])).toBeNull();
  });

  it("disables thinking and strips conflicting llama.cpp chat options", () => {
    const request = buildTitleRequest({
      msgs: [
        { role: "user", content: "Explain KV cache" },
        { role: "assistant", content: "KV cache stores attention keys and values." },
      ],
      config: baseConfig,
    });
    expect(request).not.toBeNull();
    expect(request!.sampling.reasoning).toBe("off");
    expect(request!.sampling.reasoning_effort).toBe("none");
    expect(request!.sampling.options).toEqual({ max_tokens: TITLE_MAX_TOKENS, seed: 7 });

    const body = buildChatRequestBody("models/qwen.gguf", request!.messages, request!.sampling);
    expect(body.temperature).toBe(0.1);
    expect(body.top_p).toBe(0.85);
    expect(body.max_tokens).toBe(TITLE_MAX_TOKENS);
    expect(body.reasoning_effort).toBe("none");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body).not.toHaveProperty("stop");
    expect(body).not.toHaveProperty("response_format");
  });

  it("configures vllm and mlx-vlm limits and avoids customizing unprobed external provider options", () => {
    const msgs: ChatHistoryMessage[] = [{ role: "user", content: "Hello" }];
    const vllmEngine: EngineInfo = {
      provider: "vllm",
      runtime_id: "vllm",
      upstream_model: "qwen",
      modalities: { text: true, image: false, audio: false, video: false },
      tasks: ["generate"],
      chat_supported: true,
      request_fields: { max_tokens: 4096 },
    };
    const vllmReq = buildTitleRequest({ msgs, config: { ...baseConfig, active_provider: "vllm" }, engine: vllmEngine })!;
    const vllmBody = buildChatRequestBody("qwen", vllmReq.messages, vllmReq.sampling);
    expect(vllmBody.max_tokens).toBe(TITLE_MAX_TOKENS);
    expect(vllmBody.temperature).toBe(0.1);

    const mlxEngine: EngineInfo = { ...vllmEngine, provider: "mlx-vlm", runtime_id: "mlx" };
    const mlxReq = buildTitleRequest({ msgs, config: { ...baseConfig, active_provider: "mlx-vlm" }, engine: mlxEngine })!;
    const mlxBody = buildChatRequestBody("qwen", mlxReq.messages, mlxReq.sampling);
    expect(mlxBody.temperature).toBe(0.1);

    const externalEngine: EngineInfo = {
      provider: "custom.external-adapter",
      runtime_id: "custom",
      upstream_model: "custom-model",
      modalities: { text: true, image: false, audio: false, video: false },
      tasks: ["generate"],
      chat_supported: true,
      request_fields: { max_tokens: 1024 },
    };
    const extReq = buildTitleRequest({
      msgs,
      config: { ...baseConfig, active_provider: "custom.external-adapter" },
      engine: externalEngine,
    })!;
    expect(extReq.sampling.provider_options).toBeUndefined();
    const extBody = buildChatRequestBody("custom-model", extReq.messages, extReq.sampling);
    expect(extBody.max_tokens).toBe(TITLE_MAX_TOKENS);
  });
});

describe("shouldAutoTitleThread", () => {
  it("runs only after the first completed non-failed reply when not manually or automatically titled", () => {
    const fresh = createChatThread(1, "t1");
    const oneTurn: ChatHistoryMessage[] = [
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi there" },
    ];
    expect(shouldAutoTitleThread(fresh, oneTurn)).toBe(true);
    expect(shouldAutoTitleThread({ ...fresh, title: "Hello", titleSource: "fallback" }, oneTurn)).toBe(true);
    expect(shouldAutoTitleThread({ ...fresh, title: "Custom", titleSource: "user" }, oneTurn)).toBe(false);
    expect(shouldAutoTitleThread({ ...fresh, title: "Greeting", titleSource: "auto" }, oneTurn)).toBe(false);
    expect(shouldAutoTitleThread({ ...fresh, title: "Legacy title" }, oneTurn)).toBe(false);

    expect(shouldAutoTitleThread(fresh, [{ role: "user", content: "Hello" }, { role: "assistant", content: "", failed: true }])).toBe(false);
    expect(shouldAutoTitleThread(fresh, [{ role: "user", content: "Hello" }, { role: "assistant", content: "Part", interrupted: true }])).toBe(false);
    expect(shouldAutoTitleThread(fresh, [
      ...oneTurn,
      { role: "user", content: "Next" },
      { role: "assistant", content: "Second reply" },
    ])).toBe(false);
  });
});

describe("generateChatTitle", () => {
  const target: ChatTitleTarget = {
    sessionId: "default",
    baseUrl: "http://127.0.0.1:8080",
    apiKey: "synthetic-key",
    model: "models/qwen.gguf",
    config: baseConfig,
  };
  const msgs: ChatHistoryMessage[] = [
    { role: "user", content: "How do I debounce an input in TypeScript?" },
    { role: "assistant", content: "Wrap setTimeout in a typed helper." },
  ];

  it("early-stops after a complete title line followed by a newline without failing", async () => {
    const stream = vi.fn(async (
      _u: string,
      _k: string,
      _m: string,
      _msgs: unknown,
      _s: unknown,
      onDelta: (delta: { content?: string }) => void,
      signal?: AbortSignal,
    ) => {
      onDelta({ content: "TypeScript Input Debounce" });
      expect(signal?.aborted).toBe(false);
      onDelta({ content: "\nHere is why that works" });
      expect(signal?.aborted).toBe(true);
      throw new DOMException("Aborted", "AbortError");
    });

    const title = await generateChatTitle({ target, msgs, stream });
    expect(title).toBe("TypeScript Input Debounce");
  });

  it("does not early-abort on a bare label line before the real title line arrives", async () => {
    const stream = vi.fn(async (
      _u: string,
      _k: string,
      _m: string,
      _msgs: unknown,
      _s: unknown,
      onDelta: (delta: { content?: string }) => void,
      signal?: AbortSignal,
    ) => {
      onDelta({ content: "제목:\n" });
      expect(signal?.aborted).toBe(false);
      onDelta({ content: "파이썬 리스트 정렬" });
      expect(signal?.aborted).toBe(false);
      onDelta({ content: "\n추가 설명" });
      expect(signal?.aborted).toBe(true);
      throw new DOMException("Aborted", "AbortError");
    });

    const title = await generateChatTitle({ target, msgs, stream });
    expect(title).toBe("파이썬 리스트 정렬");
  });

  it("waits until </think> closes before allowing early-stop", async () => {
    const stream = vi.fn(async (
      _u: string,
      _k: string,
      _m: string,
      _msgs: unknown,
      _s: unknown,
      onDelta: (delta: { content?: string }) => void,
      signal?: AbortSignal,
    ) => {
      onDelta({ content: "<think>considering\noptions" });
      expect(signal?.aborted).toBe(false);
      onDelta({ content: "</think>\nDebounce Helper in TypeScript" });
      expect(signal?.aborted).toBe(false);
      onDelta({ content: "\nExtra" });
      expect(signal?.aborted).toBe(true);
      throw new DOMException("Aborted", "AbortError");
    });

    const title = await generateChatTitle({ target, msgs, stream });
    expect(title).toBe("Debounce Helper in TypeScript");
  });

  it("reports a timeout as a dedicated error whether the stream rejects or settles late", async () => {
    vi.useFakeTimers();
    const rejectingStream = vi.fn((_u, _k, _m, _msgs, _s, _onDelta, signal?: AbortSignal) => new Promise<string>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const settlingStream = vi.fn((_u, _k, _m, _msgs, _s, _onDelta, signal?: AbortSignal) => new Promise<string>((resolve) => {
      signal?.addEventListener("abort", () => resolve("Late title"), { once: true });
    }));

    const rejected = generateChatTitle({ target, msgs, stream: rejectingStream, timeoutMs: 500 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    await expect(rejected).resolves.toBeInstanceOf(ChatTitleTimeoutError);

    const settled = generateChatTitle({ target, msgs, stream: settlingStream, timeoutMs: 500 }).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(500);
    await expect(settled).resolves.toBeInstanceOf(ChatTitleTimeoutError);
  });

  it("keeps an external cancellation an AbortError", async () => {
    const hangingStream = vi.fn((_u, _k, _m, _msgs, _s, _onDelta, signal?: AbortSignal) => new Promise<string>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    }));
    const external = new AbortController();
    const aborted = generateChatTitle({ target, msgs, signal: external.signal, stream: hangingStream });
    external.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
  });
});
