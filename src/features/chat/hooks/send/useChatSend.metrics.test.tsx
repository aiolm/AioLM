import { useRef, useState, useSyncExternalStore } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { sessionHasActivity } from "@/shared/state/sessionActivity";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import { defaultPreferences } from "@/shared/config/preferences";
import { useChatSend } from "./useChatSend";
import { estimateRequestTokens } from "../../lib/chatUtils";
import type { ChatPhase } from "../../lib/send/chatSendTypes";

vi.mock("@/shared/api/index", () => ({
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpCallTool: vi.fn(async () => ({ content: "Tool result" })),
  isNativeRuntimeAvailable: vi.fn(() => true),
  telemetryRecordInference: vi.fn(async () => undefined),
  telemetryRequestStart: vi.fn(async () => undefined),
  telemetryRequestUpdate: vi.fn(async () => undefined),
  telemetryRequestEnd: vi.fn(async () => undefined),
}));

type Options = Parameters<typeof useChatSend>[0];
let now = 1000;
let renderFrame: FrameRequestCallback | undefined;

function setup(overrides: Partial<Options> & { initialMsgs?: ChatHistoryMessage[]; configOverrides?: Partial<api.AppConfig> } = {}) {
  const { initialMsgs = [], configOverrides, ...sendOverrides } = overrides;
  const store = createTestStore(configOverrides);
  return renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>(initialMsgs);
    const [input, setInput] = useState("Hello");
    const [phase, setPhase] = useState<ChatPhase>("idle");
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
    const atBottomRef = useRef(true);
    const send = useChatSend({
      store, effectiveConfig: store.cfg, modelProfile: null,
      sessionId: "metrics-session", baseUrl: "http://127.0.0.1:8080", apiKey: "test-key", model: "model.gguf",
      activeThread: undefined, msgs, setMsgs, input, setInput, phase, setPhase,
      attachments, setAttachments, documents, setDocuments, atBottomRef,
      mcpDefinitions: [], mcpEntryByFunctionName: new Map(), ...sendOverrides,
    });
    const streamingDraft = useSyncExternalStore(send.streamingDraftStore.subscribe, send.streamingDraftStore.getSnapshot, send.streamingDraftStore.getSnapshot);
    return { ...send, streamingDraft, msgs, phase, store };
  });
}

function controlledStream() {
  let emit!: (delta: api.ChatDelta) => void;
  let finish!: (text: string) => void;
  let fail!: (error: Error) => void;
  vi.mocked(api.chatStream).mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta, signal) => {
    emit = onDelta;
    return new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
      signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
    });
  });
  return {
    emit: (delta: api.ChatDelta) => act(() => {
      emit(delta);
      const frame = renderFrame;
      renderFrame = undefined;
      frame?.(now);
    }),
    finish: async (text: string) => act(async () => finish(text)),
    fail: async (error: Error) => act(async () => fail(error)),
  };
}

describe("request-scoped response metrics", () => {
  it("preserves the output limit reason across trailing usage frames and resets it for the next answer", async () => {
    const stream = controlledStream();
    const { result } = setup({ input: "Question" });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    stream.emit({ content: "Partial answer", finish_reason: "length" });
    stream.emit({ finish_reason: null, usage: { completion_tokens: 128 } });
    await stream.finish("Partial answer");
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Partial answer", finishReason: "length", metrics: { tg: { tokens: 128 } } });
    expect(result.current.error).toBeNull();
    expect(result.current.pendingToolCall).toBeNull();
    const next = controlledStream();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));
    next.emit({ content: "Complete answer", finish_reason: "stop" });
    await next.finish("Complete answer");
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Complete answer", finishReason: "stop" });
    expect(sessionHasActivity("metrics-session")).toBe(false);
  });

  it("does not request approval for a tool response cut off by the output limit", async () => {
    const stream = controlledStream();
    const { result } = setup({ mcpEntryByFunctionName: new Map([['lookup', {
      serverId: 'synthetic', serverName: 'Synthetic', tool: { name: 'lookup', input_schema: {} },
    }]]) });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    stream.emit({ content: "Partial tool request", tool_calls: [{ index: 0, id: 'call-limit', name: 'lookup', arguments: '{}' }], finish_reason: "length" });
    await stream.finish("Partial tool request");
    expect(result.current.pendingToolCall).toBeNull();
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Partial tool request", finishReason: "length" });
    expect(sessionHasActivity("metrics-session")).toBe(false);
  });

  it("retains the request model when the selected model changes during generation", async () => {
    const stream = controlledStream();
    const options = { model: "Qwen-example.gguf" };
    const { result, rerender } = setup(options);
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(result.current.msgs.at(-1)?.model).toBe("Qwen-example.gguf");
    options.model = "gemma-example.gguf";
    rerender();
    stream.emit({ content: "Answer" });
    await stream.finish("Answer");
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Answer", model: "Qwen-example.gguf" });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    now = 1000;
    renderFrame = undefined;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => { renderFrame = callback; return 1; });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => { renderFrame = undefined; });
    vi.mocked(api.serverActivity).mockResolvedValue(undefined);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.telemetryRecordInference).mockResolvedValue(undefined);
    vi.mocked(api.telemetryRequestStart).mockResolvedValue(undefined);
    vi.mocked(api.telemetryRequestUpdate).mockResolvedValue(undefined);
    vi.mocked(api.telemetryRequestEnd).mockResolvedValue(undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("starts decoding at the first generated output, not at empty or statistics-only frames", async () => {
    const firstOutputs: api.ChatDelta[] = [
      { content: "Answer" },
      { reasoning: "Reasoning before the final answer" },
      { tool_calls: [{ index: 0, name: "lookup" }] },
      { tool_calls: [{ index: 0, arguments: "{" }] },
    ];
    for (const delta of firstOutputs) {
      now = 1000;
      const stream = controlledStream();
      const { result, unmount } = setup();
      act(() => { void result.current.send(); });
      await waitFor(() => expect(result.current.phase).toBe("prefill"));
      stream.emit({});
      stream.emit({ content: "", reasoning: "", tool_calls: [{ index: 0, id: "call-progress", name: "", arguments: "" }] });
      stream.emit({ usage: { prompt_tokens: 12 }, timings: { prompt_n: 12 }, metrics: { generation_time_ms: 0 } });
      expect(result.current.phase).toBe("prefill");
      expect(result.current.streamingDraft?.metrics?.firstTokenMs).toBeUndefined();
      now = 1200;
      stream.emit(delta);
      expect(result.current.phase).toBe("decoding");
      now = 1400;
      stream.emit(delta);
      stream.emit({ usage: { completion_tokens: 2 } });
      expect(result.current.phase).toBe("decoding");
      expect(result.current.streamingDraft?.metrics?.firstTokenMs).toBe(200);
      act(() => result.current.stop());
      await waitFor(() => expect(result.current.phase).toBe("idle"));
      expect(result.current.pendingToolCall).toBeNull();
      unmount();
    }
  });

  it("separates preparation and TTFT from server PP/TG durations and updates only the draft", async () => {
    vi.mocked(api.serverActivity).mockImplementationOnce(async () => { now = 5000; });
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    const messages = result.current.msgs;
    stream.emit({ usage: { prompt_tokens: 110, prompt_tokens_details: { cached_tokens: 10 } } });
    expect(result.current.streamingDraft?.metrics?.firstTokenMs).toBeUndefined();
    now = 5200;
    stream.emit({ reasoning: "Thinking", timings: { prompt_n: 100, prompt_ms: 100, prompt_per_second: 999 } });
    now = 5600;
    stream.emit({ content: "Answer", timings: { predicted_n: 20, predicted_ms: 400 } });
    expect(result.current.msgs).toBe(messages);
    expect(result.current.streamingDraft?.metrics).toMatchObject({
      pp: { tokens: 100, durationMs: 100, tokensPerSecond: 999 },
      tg: { tokens: 20, durationMs: 400, tokensPerSecond: 50 },
      preparationMs: 4000, firstTokenMs: 200, requestMs: 600, cachedTokens: 10,
    });
    now = 6200;
    stream.emit({ timings: { predicted_n: 50, predicted_ms: 1000 } });
    await stream.finish("Answer");
    expect(result.current.msgs.at(-1)).toMatchObject({
      content: "Answer", reasoning: "Thinking",
      metrics: { tg: { tokens: 50, durationMs: 1000, tokensPerSecond: 50 }, firstTokenMs: 200, requestMs: 1200 },
    });
    expect(result.current.streamingDraft).toBeNull();
    expect(sessionHasActivity("metrics-session")).toBe(false);
  });

  it("shows text as it arrives together with its statistics", async () => {
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(result.current.phase).toBe("prefill");
    now = 1200;
    stream.emit({ content: "Streamed answer", reasoning: "Thinking", usage: { completion_tokens: 4 } });
    expect(result.current.phase).toBe("decoding");
    expect(result.current.streamingDraft).toMatchObject({ content: "Streamed answer", reasoning: "Thinking", metrics: { tg: { tokens: 4 } } });
    await stream.finish("Streamed answer");
    expect(result.current.msgs.at(-1)).toMatchObject({ content: "Streamed answer", metrics: { tg: { tokens: 4 } } });
    expect(result.current.phase).toBe("idle");
  });

  it("retains vLLM's final telemetry frame after the finish reason and persists decode metrics", async () => {
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1300;
    stream.emit({ content: "Answer" });
    now = 1400;
    stream.emit({ finish_reason: "stop" });
    stream.emit({
      usage: { prompt_tokens: 100, completion_tokens: 6, prompt_tokens_details: { cached_tokens: 20 } },
      metrics: { generation_time_ms: 100, time_to_first_token_ms: 250, tokens_per_second: 17.14 },
    });
    await stream.finish("Answer");
    expect(result.current.msgs.at(-1)?.metrics).toEqual({
      pp: { tokens: 80 }, tg: { tokens: 6, durationMs: 100, tokensPerSecond: 50 },
      cachedTokens: 20, contextTokens: 100,
      promptEstimate: estimateRequestTokens(defined(vi.mocked(api.chatStream).mock.calls[0])[3]),
      firstTokenMs: 300, preparationMs: 0, requestMs: 400,
    });
  });

  it("accepts backend telemetry that arrives after the text", async () => {
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1200;
    stream.emit({ content: "Streamed answer", usage: { completion_tokens: 3 } });
    now = 1300;
    stream.emit({ metrics: { generation_time_ms: 100 } });
    expect(result.current.streamingDraft).toMatchObject({
      content: "Streamed answer", metrics: { tg: { tokens: 3, durationMs: 100, tokensPerSecond: 20 } },
    });
    await stream.finish("Streamed answer");
    expect(result.current.msgs.at(-1)?.metrics?.tg).toEqual({ tokens: 3, durationMs: 100, tokensPerSecond: 20 });
  });

  it.each(["abort", "error"] as const)("saves partial %s metrics and starts a retry without stale statistics", async (ending) => {
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1200;
    stream.emit({ content: "Partial", timings: { prompt_n: 30, predicted_n: 5, predicted_ms: 100 } });
    now = 1500;
    if (ending === "abort") await act(async () => result.current.stop());
    else await stream.fail(new Error("Connection lost"));
    expect(result.current.msgs.at(-1)).toMatchObject({
      content: "Partial", interrupted: ending === "abort", failed: ending === "error",
      metrics: { pp: { tokens: 30 }, tg: { tokens: 5 }, requestMs: 500 },
    });
    const retry = controlledStream();
    now = 3000;
    act(() => { void result.current.send(true); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));
    expect(result.current.phase).toBe("prefill");
    stream.emit({ reasoning: "Late output from the old request", usage: { completion_tokens: 99 } });
    expect(result.current.phase).toBe("prefill");
    expect(result.current.streamingDraft).toMatchObject({ content: "", reasoning: "" });
    expect(result.current.streamingDraft?.metrics?.firstTokenMs).toBeUndefined();
    now = 3100;
    retry.emit({ content: "Fresh answer" });
    expect(result.current.phase).toBe("decoding");
    await retry.finish("Fresh answer");
    expect(result.current.phase).toBe("idle");
    expect(result.current.msgs).toHaveLength(2);
    expect(result.current.msgs.at(-1)).toMatchObject({
      content: "Fresh answer", metrics: { pp: {}, tg: {}, firstTokenMs: 100, requestMs: 100 },
    });
    expect(result.current.msgs.at(-1)?.failed).toBeUndefined();
  });

  it("keeps an issued response cancelled before any output for Retry, with only the statistics the engine reported", async () => {
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    stream.emit({ timings: { prompt_n: 100, prompt_ms: 300 } });
    await act(async () => result.current.stop());
    expect(result.current.msgs).toEqual([
      expect.objectContaining({ role: "user" }),
      expect.objectContaining({ role: "assistant", content: "", reasoning: "", interrupted: true }),
    ]);
    const metrics = defined(result.current.msgs[1]).metrics;
    expect(metrics?.pp).toMatchObject({ tokens: 100, durationMs: 300 });
    expect(metrics?.tg.tokens).toBeUndefined();
    expect(result.current.streamingDraft).toBeNull();
    expect(result.current.failedRef.current).not.toBeNull();
  });

  it("cancels during preparation without starting metrics or releasing the session lock early", async () => {
    let wake!: () => void;
    vi.mocked(api.serverActivity).mockImplementationOnce(() => new Promise<void>((resolve) => { wake = resolve; }));
    const { result } = setup();
    act(() => { void result.current.send(); });
    expect(result.current.phase).toBe("preparing");
    expect(sessionHasActivity("metrics-session")).toBe(true);
    expect(result.current.streamingDraft).toBeNull();
    act(() => result.current.stop());
    await act(async () => wake());
    expect(api.chatStream).not.toHaveBeenCalled();
    expect(result.current.msgs).toEqual([]);
    expect(result.current.phase).toBe("idle");
    expect(sessionHasActivity("metrics-session")).toBe(false);
  });

  it("adds the follow-up to the tool request's metrics while retaining the original session and settings", async () => {
    let finishTool!: (result: unknown) => void;
    vi.mocked(api.mcpCallTool).mockImplementationOnce(() => new Promise(resolve => { finishTool = resolve; }));
    const store = createTestStore({ temperature: 0.3 });
    const stream = controlledStream();
    const { result, rerender } = setup({
      store, effectiveConfig: store.cfg,
      mcpEntryByFunctionName: new Map([["lookup", {
        serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } },
      }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(result.current.phase).toBe("prefill");
    now = 1100;
    stream.emit({ tool_calls: [{ index: 0, id: "call-1", name: "lookup", arguments: "{}" }], timings: { predicted_n: 10, predicted_ms: 100 } });
    expect(result.current.phase).toBe("decoding");
    await stream.finish("");
    expect(result.current.pendingToolCall).not.toBeNull();
    expect(result.current.phase).toBe("idle");
    expect(result.current.msgs.at(-1)?.metrics).toMatchObject({ tg: { tokens: 10 }, firstTokenMs: 100 });
    expect(sessionHasActivity("metrics-session")).toBe(true);
    store.cfg!.temperature = 0.9;
    rerender();
    now = 5000;
    const followup = controlledStream();
    act(() => { void result.current.approvePendingTool(); });
    await waitFor(() => expect(api.mcpCallTool).toHaveBeenCalledOnce());
    expect(result.current.phase).toBe("preparing");
    expect(api.chatStream).toHaveBeenCalledOnce();
    await act(async () => { finishTool({ content: "Tool result" }); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));
    expect(result.current.phase).toBe("prefill");
    // Waiting on the follow-up keeps the tool request's measurements in view.
    expect(result.current.streamingDraft?.metrics).toMatchObject({ tg: { tokens: 10, durationMs: 100 }, firstTokenMs: 100 });
    expect(result.current.streamingDraft?.metrics?.requests).toHaveLength(2);
    stream.emit({ content: "Stale tool request output" });
    expect(result.current.phase).toBe("prefill");
    expect(result.current.streamingDraft?.content).toBe("");
    followup.emit({ usage: { prompt_tokens: 40 } });
    expect(result.current.phase).toBe("prefill");
    expect(api.chatStream).toHaveBeenLastCalledWith(
      "http://127.0.0.1:8080", "test-key", "model.gguf", expect.any(Array),
      expect.objectContaining({ temperature: 0.3 }), expect.any(Function), expect.any(AbortSignal),
    );
    now = 5200;
    followup.emit({ content: "Final answer", timings: { predicted_n: 2, predicted_ms: 200 } });
    expect(result.current.phase).toBe("decoding");
    await followup.finish("Final answer");
    expect(result.current.phase).toBe("idle");
    expect(result.current.msgs).toHaveLength(2);
    const lookupTool: api.ChatToolDefinition[] = [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }];
    const firstEstimate = estimateRequestTokens(defined(vi.mocked(api.chatStream).mock.calls[0])[3], lookupTool);
    const followupEstimate = estimateRequestTokens(defined(vi.mocked(api.chatStream).mock.calls[1])[3], lookupTool);
    expect(result.current.msgs.at(-1)?.metrics).toEqual({
      pp: {}, tg: { tokens: 12, durationMs: 300, tokensPerSecond: 40 }, preparationMs: 0, firstTokenMs: 100, requestMs: 300,
      contextTokens: 40, promptEstimate: followupEstimate,
      requests: [
        { pp: {}, tg: { tokens: 10, durationMs: 100, tokensPerSecond: 100 }, preparationMs: 0, firstTokenMs: 100, requestMs: 100, promptEstimate: firstEstimate },
        { pp: {}, tg: { tokens: 2, durationMs: 200, tokensPerSecond: 10 }, preparationMs: 0, firstTokenMs: 200, requestMs: 200, contextTokens: 40, promptEstimate: followupEstimate },
      ],
    });
    expect(vi.mocked(api.serverActivity).mock.calls).toEqual([["start", "metrics-session"], ["end", "metrics-session"]]);
    expect(store.updateConfig).not.toHaveBeenCalled();
    expect(sessionHasActivity("metrics-session")).toBe(false);
  });

  it("keeps the tool request's totals when its follow-up is stopped before reporting", async () => {
    const stream = controlledStream();
    const { result } = setup({
      mcpEntryByFunctionName: new Map([["lookup", {
        serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } },
      }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1100;
    stream.emit({
      tool_calls: [{ index: 0, id: "call-1", name: "lookup", arguments: "{}" }],
      timings: { prompt_n: 50, prompt_ms: 100, predicted_n: 10, predicted_ms: 100 },
    });
    await stream.finish("");
    controlledStream();
    act(() => { void result.current.approvePendingTool(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));
    now = 1300;
    await act(async () => result.current.stop());
    const reply = result.current.msgs.at(-1);
    expect(reply).toMatchObject({
      interrupted: true,
      metrics: { pp: { tokens: 50, durationMs: 100, tokensPerSecond: 500 }, tg: { tokens: 10, durationMs: 100, tokensPerSecond: 100 } },
    });
    expect(reply?.metrics?.requests).toHaveLength(2);
  });

  it("reports throttled live and completed inference throughput telemetry for native sessions", async () => {
    const stream = controlledStream();
    const { result } = setup({ input: "Telemetry question" });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());

    now = 1150;
    stream.emit({
      content: "Hi",
      timings: { prompt_n: 40, prompt_per_second: 380.0, predicted_n: 8, predicted_per_second: 52.0 },
    });
    expect(api.telemetryRecordInference).toHaveBeenCalledWith({
      sessionId: "metrics-session",
      source: "chat",
      phase: "live",
      promptTps: 380.0,
      decodeTps: 52.0,
      promptTokens: 40,
      decodeTokens: 8,
      ttftMs: 150,
      contextTokens: 40,
    });

    // Throttled within 300ms for live deltas
    now = 1250;
    stream.emit({
      content: " there",
      timings: { predicted_n: 12, predicted_per_second: 55.0 },
    });
    expect(api.telemetryRecordInference).toHaveBeenCalledTimes(1);

    now = 1500;
    stream.emit({
      content: "!",
      timings: { prompt_n: 40, prompt_per_second: 390.0, predicted_n: 20, predicted_per_second: 61.5 },
    });
    expect(api.telemetryRecordInference).toHaveBeenCalledTimes(2);

    await stream.finish("Hi there!");
    expect(api.telemetryRecordInference).toHaveBeenLastCalledWith({
      sessionId: "metrics-session",
      source: "chat",
      phase: "complete",
      promptTps: 390.0,
      decodeTps: 61.5,
      promptTokens: 40,
      decodeTokens: 20,
      ttftMs: 150,
      contextTokens: 40,
    }, { requestMs: 500, outputSpanMs: 350, outputBytes: 9 });
  });

  it("reports observed output for an engine that sends no token usage or timings", async () => {
    const stream = controlledStream();
    const { result } = setup({ input: "Telemetry question" });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());

    now = 1100;
    stream.emit({ reasoning: "생각" });
    now = 1300;
    stream.emit({ content: "Hi" });
    now = 1600;
    await stream.finish("Hi");

    expect(api.telemetryRecordInference).toHaveBeenCalledExactlyOnceWith({
      sessionId: "metrics-session", source: "chat", phase: "complete", ttftMs: 100,
    }, { requestMs: 600, outputSpanMs: 200, outputBytes: 8 });
  });

  it("updates requestMs live during prefill, preserves cache/context across tool follow-ups, and stamps createdAt only when finished", async () => {
    const intervals: Array<{ id: number; callback: () => void; cleared: boolean }> = [];
    const realSetInterval = window.setInterval.bind(window);
    const realClearInterval = window.clearInterval.bind(window);
    let nextTimerId = 9000;
    vi.spyOn(window, "setInterval").mockImplementation(((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (timeout === 250 && typeof handler === "function") {
        const id = ++nextTimerId;
        const callback = handler as (...fnArgs: unknown[]) => void;
        intervals.push({ id, callback: () => { callback(...args); }, cleared: false });
        return id;
      }
      return realSetInterval(handler, timeout, ...args);
    }) as typeof window.setInterval);
    vi.spyOn(window, "clearInterval").mockImplementation(((id?: number) => {
      const entry = intervals.find((item) => item.id === id);
      if (entry) {
        entry.cleared = true;
        return;
      }
      realClearInterval(id);
    }) as typeof window.clearInterval);

    let finishTool!: (result: unknown) => void;
    vi.mocked(api.mcpCallTool).mockImplementationOnce(() => new Promise((resolve) => { finishTool = resolve; }));
    const stream = controlledStream();
    const { result } = setup({
      mcpEntryByFunctionName: new Map([["lookup", {
        serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } },
      }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });

    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(intervals).toHaveLength(1);
    now = 1250;
    act(() => {
      intervals[0]!.callback();
      const frame = renderFrame;
      renderFrame = undefined;
      frame?.(now);
    });
    expect(result.current.streamingDraft?.metrics?.requestMs).toBe(250);

    now = 1400;
    stream.emit({
      tool_calls: [{ index: 0, id: "call-1", name: "lookup", arguments: "{}" }],
      usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 } },
      timings: { prompt_n: 60, prompt_ms: 120, predicted_n: 10, predicted_ms: 100 },
    });
    expect(intervals[0]!.cleared).toBe(true);
    await stream.finish("");
    // Still awaiting tool approval/execution: no final createdAt stamp yet.
    expect(result.current.msgs.at(-1)?.createdAt).toBeUndefined();
    expect(result.current.replyInProgress).toBe(false);

    now = 5000;
    const followup = controlledStream();
    act(() => { void result.current.approvePendingTool(); });
    await waitFor(() => expect(api.mcpCallTool).toHaveBeenCalledOnce());
    expect(result.current.replyInProgress).toBe(true);
    await act(async () => { finishTool({ content: "Tool result" }); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));

    expect(intervals).toHaveLength(2);
    expect(result.current.streamingDraft?.metrics).toMatchObject({
      requestMs: 400, cachedTokens: 40, contextTokens: 100,
    });
    now = 5300;
    act(() => {
      intervals[1]!.callback();
      const frame = renderFrame;
      renderFrame = undefined;
      frame?.(now);
    });
    expect(result.current.streamingDraft?.metrics).toMatchObject({
      requestMs: 700, cachedTokens: 40, contextTokens: 100,
    });

    now = 5400;
    followup.emit({ content: "Final answer", timings: { predicted_n: 4, predicted_ms: 200 } });
    expect(intervals[1]!.cleared).toBe(true);
    await followup.finish("Final answer");
    expect(result.current.replyInProgress).toBe(false);
    expect(result.current.msgs.at(-1)?.createdAt).toEqual(expect.any(Number));
  });

  it("does not double-count responseMetrics when MCP tool validation throws after a round", async () => {
    const stream1 = controlledStream();
    const { result } = setup({
      mcpEntryByFunctionName: new Map([["lookup", {
        serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } },
      }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1100;
    stream1.emit({ tool_calls: [{ index: 0, id: "call-1", name: "lookup", arguments: "{}" }], timings: { predicted_n: 10, predicted_ms: 100 } });
    await stream1.finish("");

    const stream2 = controlledStream();
    now = 2000;
    act(() => { void result.current.approvePendingTool(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));
    now = 2150;
    stream2.emit({ tool_calls: [{ index: 0, id: "call-2", name: "lookup", arguments: "{invalid-json" }], timings: { predicted_n: 5, predicted_ms: 50 } });
    await stream2.finish("");

    const reply = defined(result.current.msgs.at(-1));
    expect(reply.failed).toBe(true);
    expect(reply.metrics?.requests).toHaveLength(2);
    expect(reply.metrics?.tg).toEqual({ tokens: 15, durationMs: 150, tokensPerSecond: 100 });
  });

  it("resets request timing cleanly on context-overflow refit", async () => {
    const history: ChatHistoryMessage[] = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      content: `Turn ${index}: ${"word ".repeat(120)}`,
    }));
    const defaults = defaultPreferences();
    const first = controlledStream();
    const { result } = setup({
      baseUrl: "http://127.0.0.1:19101/v1",
      initialMsgs: history,
      preferences: { ...defaults, chat: { ...defaults.chat, autoCompact: false } },
    });

    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1300;
    const second = controlledStream();
    await first.fail(new Error("HTTP 400: request exceeds the available context size (1024 tokens)"));
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));

    now = 1450;
    second.emit({ content: "Recovered", timings: { predicted_n: 4, predicted_ms: 100 } });
    now = 1750;
    await second.finish("Recovered");
    expect(result.current.msgs.at(-1)?.metrics).toMatchObject({
      preparationMs: 300,
      firstTokenMs: 150,
      requestMs: 450,
    });
  });

  it("excludes the discarded generation from preparationMs on silent-cut refit", async () => {
    const history: ChatHistoryMessage[] = Array.from({ length: 16 }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      content: `Turn ${index}: ${"word ".repeat(120)}`,
    }));
    const { result } = setup({
      baseUrl: "http://127.0.0.1:19102/v1",
      initialMsgs: history,
      configOverrides: { active_provider: "vllm", provider_options: { vllm: {} } },
    });

    vi.mocked(api.chatStream)
      .mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
        now = 6000;
        onDelta({ content: "Cut answer", usage: { prompt_tokens: 1400, completion_tokens: 500 } });
        return "Cut answer";
      })
      .mockImplementationOnce(async () => {
        now = 6200;
        return "## Goal\nSummary";
      })
      .mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
        now = 6350;
        onDelta({ content: "Full answer", usage: { prompt_tokens: 900, completion_tokens: 20 } });
        now = 6700;
        return "Full answer";
      });

    await act(async () => { await result.current.send(); });
    expect(api.chatStream).toHaveBeenCalledTimes(3);
    expect(result.current.msgs.at(-1)?.content).toBe("Full answer");
    expect(result.current.msgs.at(-1)?.metrics).toMatchObject({
      preparationMs: 200,
      firstTokenMs: 150,
      requestMs: 500,
    });
  });

  it("preserves prior completed tool rows and metrics when retrying a failed follow-up round", async () => {
    let finishTool!: (result: unknown) => void;
    vi.mocked(api.mcpCallTool).mockImplementationOnce(() => new Promise((resolve) => { finishTool = resolve; }));
    const round1 = controlledStream();
    const { result } = setup({
      mcpEntryByFunctionName: new Map([["lookup", {
        serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } },
      }]]),
      mcpDefinitions: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });

    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    now = 1100;
    round1.emit({
      reasoning: "Round 1 reasoning",
      tool_calls: [{ index: 0, id: "call-1", name: "lookup", arguments: "{}" }],
      timings: { prompt_n: 40, predicted_n: 10, predicted_ms: 100 },
    });
    await round1.finish("");

    const round2 = controlledStream();
    now = 2000;
    act(() => { void result.current.approvePendingTool(); });
    await waitFor(() => expect(api.mcpCallTool).toHaveBeenCalledOnce());
    await act(async () => { finishTool({ content: "Tool output" }); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));
    now = 2250;
    await round2.fail(new Error("Round 2 network failure"));
    expect(result.current.error).toBe("Round 2 network failure");

    const retry = controlledStream();
    now = 3000;
    act(() => { void result.current.send(true); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(3));
    now = 3150;
    retry.emit({ content: "Recovered after retry", timings: { predicted_n: 6, predicted_ms: 150 } });
    await retry.finish("Recovered after retry");

    const finalReply = defined(result.current.msgs.at(-1));
    expect(finalReply.content).toBe("Recovered after retry");
    expect(finalReply.failed).toBeUndefined();
    expect(finalReply.tools).toHaveLength(1);
    expect(finalReply.tools?.[0]?.id).toMatch(/^call-1/);
    expect(finalReply.tools?.[0]).toMatchObject({
      name: "lookup",
      status: "done",
      reasoning: "Round 1 reasoning",
    });
    expect(finalReply.metrics?.requests).toHaveLength(2);
    expect(finalReply.metrics?.tg).toEqual({ tokens: 16, durationMs: 250, tokensPerSecond: 64 });
  });

  it("reports prompt_progress and tracks request start/update/end through decoding and completion", async () => {
    const startSpy = vi.mocked(api.telemetryRequestStart);
    const updateSpy = vi.mocked(api.telemetryRequestUpdate);
    const endSpy = vi.mocked(api.telemetryRequestEnd);
    const stream = controlledStream();
    const { result } = setup();
    act(() => { void result.current.send(); });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    expect(startSpy).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "metrics-session",
      source: "chat",
      endpoint: "chat",
      phase: "preparing",
    }));

    now = 1100;
    stream.emit({ prompt_progress: { total: 1000, processed: 600, cache: 200 } });
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({
      phase: "prefill",
      promptTokensProcessed: 600,
      promptTokensTotal: 1000,
      promptTokensCached: 200,
    })));

    now = 1300;
    stream.emit({ content: "Hello" });
    await waitFor(() => expect(updateSpy).toHaveBeenCalledWith(expect.objectContaining({ phase: "decoding" })));

    await stream.finish("Hello");
    await waitFor(() => expect(endSpy).toHaveBeenCalledOnce());
  });
});
