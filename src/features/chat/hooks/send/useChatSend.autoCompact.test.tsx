import { useRef, useState } from "react";
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/shared/api/index";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import type { AppConfig } from "@/shared/api/types";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import type { DocumentAttachment, ImageAttachment } from "@/shared/api/types/media";
import { defaultPreferences } from "@/shared/config/preferences";
import { useChatSend } from "./useChatSend";
import { chatContextCopy } from "../../copy/chatContextCopy";
import { measuredContext } from "../../lib/context/contextUsage";
import { resolveContextLimit } from "../../lib/context/contextLimit";
import type { ChatPhase } from "../../lib/send/chatSendTypes";
import type { ChatMcpTool } from "../conversation/useChatMcpTools";

vi.mock("@/shared/api/index", () => ({
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpCallTool: vi.fn(async () => ({ content: "Tool result" })),
  isNativeRuntimeAvailable: vi.fn(() => true),
}));
vi.mock("@/shared/api/personalization", () => ({
  getChatPersonalization: vi.fn(async () => ({ instructions: [], skills: [], warnings: [], skill_warnings: [] })),
  readSkill: vi.fn(),
  PERSONALIZATION_CHANGED_EVENT: "aiolm-personalization-changed",
}));
vi.mock("@/shared/lib/notifications", () => ({ notifyCompletion: vi.fn(async () => undefined) }));

const streamMock = vi.mocked(api.chatStream);
const thread: ChatThread = { id: "t-compact", title: "Long chat", systemPrompt: "SYSTEM", messages: [], createdAt: 1, updatedAt: 1 };

/** A synthetic conversation well past a 2048-token window. */
function longHistory(): ChatHistoryMessage[] {
  return Array.from({ length: 24 }, (_, index) => ({
    role: index % 2 === 0 ? "user" as const : "assistant" as const,
    content: `Synthetic turn ${index}: ${"words ".repeat(120)}`,
  }));
}

/** A reply the engine counted: `contextTokens` is its prompt, as the engine reported it. */
function counted(content: string, contextTokens: number): ChatHistoryMessage {
  return { role: "assistant", content, model: "model.gguf", metrics: { pp: {}, tg: { tokens: 20 }, contextTokens } };
}

function setup({
  autoCompact = true,
  history = longHistory,
  baseUrl = "http://127.0.0.1:8080",
  configOverrides,
  systemPrompt = thread.systemPrompt,
  mcpEntryByFunctionName = new Map<string, ChatMcpTool>(),
  mcpDefinitions = [],
}: {
  autoCompact?: boolean;
  history?: () => ChatHistoryMessage[];
  baseUrl?: string;
  configOverrides?: Partial<AppConfig>;
  systemPrompt?: string;
  mcpEntryByFunctionName?: Map<string, ChatMcpTool>;
  mcpDefinitions?: api.ChatToolDefinition[];
} = {}) {
  const defaults = defaultPreferences();
  const preferences = { ...defaults, chat: { ...defaults.chat, autoCompact } };
  const store = createTestStore({ ctx_size: 2048, ...configOverrides });
  const activeThread = { ...thread, systemPrompt };
  return renderHook(() => {
    const [msgs, setMsgs] = useState<ChatHistoryMessage[]>(history);
    const [input, setInput] = useState("Next question");
    const [phase, setPhase] = useState<ChatPhase>("idle");
    const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
    const [documents, setDocuments] = useState<DocumentAttachment[]>([]);
    const atBottomRef = useRef(true);
    const send = useChatSend({
      store, effectiveConfig: store.cfg, modelProfile: null, preferences,
      sessionId: "compact-session", baseUrl, apiKey: "test-key", model: "model.gguf",
      activeThread, msgs, setMsgs, input, setInput, phase, setPhase,
      attachments, setAttachments, documents, setDocuments, atBottomRef,
      mcpEntryByFunctionName, mcpDefinitions,
    });
    return { ...send, msgs, setInput, store };
  });
}

function request(index: number): api.ChatMessage[] {
  return defined(streamMock.mock.calls[index])[3];
}

beforeEach(() => {
  vi.clearAllMocks();
  streamMock.mockReset();
  localStorage.clear();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation(() => 1);
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => undefined);
});

describe("automatic summaries", () => {
  it("summarizes what no longer fits, sends the summary in its place and keeps every message", async () => {
    streamMock.mockResolvedValueOnce("## Goal\nSynthetic summary").mockResolvedValueOnce("Answer");
    const { result } = setup();
    await act(async () => { await result.current.send(); });

    expect(streamMock).toHaveBeenCalledTimes(2);
    // The summary request is tool-free and asks for the structured summary.
    expect(request(0)[0]?.content).toContain("summarizing an ongoing conversation");
    expect(defined(streamMock.mock.calls[0])[4].tools).toBeUndefined();

    const sent = request(1);
    expect(sent.slice(1, 3)).toEqual([
      { role: "user", content: "Summarize our conversation so far." },
      { role: "assistant", content: "## Goal\nSynthetic summary" },
    ]);
    expect(sent.at(-1)).toEqual({ role: "user", content: "Next question" });

    const summarized = result.current.msgs.findIndex((message) => message.contextSummary);
    expect(result.current.msgs[summarized]?.contextSummary).toBe("## Goal\nSynthetic summary");
    // Messages after the summary go word for word, starting with a question.
    expect(result.current.msgs[summarized + 1]?.role).toBe("user");
    expect(sent[3]?.content).toBe(result.current.msgs[summarized + 1]?.content);
    // Nothing was removed from the conversation itself.
    expect(result.current.msgs).toHaveLength(26);
    expect(result.current.contextWarning).toContain("summarized");
  });

  it("sends the kept summary with later turns without summarizing again", async () => {
    streamMock.mockResolvedValueOnce("First summary").mockResolvedValueOnce("Answer");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    act(() => result.current.setInput("Follow-up"));
    streamMock.mockResolvedValueOnce("Second answer");
    await act(async () => { await result.current.send(); });
    // Two requests for the first turn, one for the second.
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(request(2).slice(1, 3)).toEqual([
      { role: "user", content: "Summarize our conversation so far." },
      { role: "assistant", content: "First summary" },
    ]);
    expect(request(2).at(-1)).toEqual({ role: "user", content: "Follow-up" });
  });

  it("leaves out the oldest messages instead when turned off", async () => {
    streamMock.mockResolvedValueOnce("Answer");
    const { result } = setup({ autoCompact: false });
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(request(0).some((message) => message.content === "Summarize our conversation so far.")).toBe(false);
    expect(result.current.msgs.some((message) => message.contextSummary)).toBe(false);
  });

  it("falls back to leaving out the oldest messages when the summary fails", async () => {
    streamMock.mockRejectedValueOnce(new Error("summary server error")).mockResolvedValueOnce("Answer");
    const { result } = setup();
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(request(1)[1]?.content).not.toBe("Summarize our conversation so far.");
    expect(result.current.contextWarning).toContain("summary server error");
    expect(result.current.msgs.at(-1)?.content).toBe("Answer");
  });

  it("clears the summarizing indicator when stopped while pre-send summarization is running", async () => {
    streamMock.mockImplementationOnce((_url, _key, _model, _messages, _sampling, _onDelta, signal) =>
      new Promise<string>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
      }));
    const { result } = setup();
    let sending!: Promise<void>;
    act(() => { sending = result.current.send(); });
    await act(async () => { await Promise.resolve(); });
    expect(result.current.contextWarning).toBe(chatContextCopy.en.summarizing);

    act(() => { result.current.stop(); });
    await act(async () => { await sending; });
    expect(result.current.contextWarning).toBeNull();
  });

  it("clears the summarizing indicator when overflow refit fails to shrink the request", async () => {
    const shortTurn = "word ".repeat(20);
    const history = () => [
      { role: "user" as const, content: `Q1: ${shortTurn}` },
      { role: "assistant" as const, content: `A1: ${shortTurn}` },
      { role: "user" as const, content: `Q2: ${shortTurn}` },
      { role: "assistant" as const, content: `A2: ${shortTurn}` },
    ];
    streamMock
      .mockRejectedValueOnce(new Error('HTTP 400: {"error":{"code":400,"message":"request (300 tokens) exceeds the available context size (256 tokens), try increasing it","type":"exceed_context_size_error"}}'))
      .mockRejectedValueOnce(new Error("summary failed"));
    const { result } = setup({ history, baseUrl: "http://127.0.0.1:18089", configOverrides: { ctx_size: 4096 } });
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.current.error).toContain("exceed_context_size_error");
    expect(result.current.contextWarning).toBeNull();
  });
});

describe("summaries by the engine's count", () => {
  it("summarizes when the engine counted past the threshold, however short the text looks", async () => {
    // 2048 tokens of context: past 75% by the engine's count, far under it by the text.
    const history = () => [
      { role: "user" as const, content: `Question one: ${"word ".repeat(30)}` },
      { role: "assistant" as const, content: `Answer one: ${"word ".repeat(30)}` },
      { role: "user" as const, content: `Question two: ${"word ".repeat(30)}` },
      counted(`Answer two: ${"word ".repeat(30)}`, 1600),
    ];
    streamMock.mockResolvedValueOnce("Counted summary").mockResolvedValueOnce("Answer");
    const { result } = setup({ history });
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(request(0)[0]?.content).toContain("summarizing an ongoing conversation");
    expect(request(1).slice(1, 3)).toEqual([
      { role: "user", content: "Summarize our conversation so far." },
      { role: "assistant", content: "Counted summary" },
    ]);
  });

  it("neither summarizes nor cuts when the engine counted few tokens, however long the text looks", async () => {
    const history = () => [...longHistory().slice(0, -1), counted(`Synthetic turn 23: ${"words ".repeat(120)}`, 600)];
    streamMock.mockResolvedValueOnce("Answer");
    const { result } = setup({ history });
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(1);
    // The system prompt, all 24 messages and the new question.
    expect(request(0)).toHaveLength(26);
    expect(result.current.contextWarning).toBeNull();
  });

  it("summarizes and sends once more when the engine rejects the request as too long", async () => {
    const history = () => [...longHistory().slice(0, -1), counted(`Synthetic turn 23: ${"words ".repeat(120)}`, 600)];
    streamMock
      .mockRejectedValueOnce(new Error('HTTP 400: {"error":{"code":400,"message":"request (3900 tokens) exceeds the available context size (1024 tokens), try increasing it","type":"exceed_context_size_error"}}'))
      .mockResolvedValueOnce("Retry summary")
      .mockResolvedValueOnce("Answer");
    // An engine address of its own: the size it names is remembered for it.
    const { result } = setup({ history, baseUrl: "http://127.0.0.1:18081" });
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(request(1)[0]?.content).toContain("summarizing an ongoing conversation");
    expect(request(2).slice(1, 3)).toEqual([
      { role: "user", content: "Summarize our conversation so far." },
      { role: "assistant", content: "Retry summary" },
    ]);
    expect(result.current.error).toBeNull();
    expect(result.current.msgs.at(-1)?.content).toBe("Answer");
    expect(result.current.msgs.some((message) => message.contextSummary === "Retry summary")).toBe(true);
    // The count from before the summary no longer describes what is sent.
    expect(measuredContext(result.current.msgs)).toBeNull();
  });

  it("shows other failures as they are, without sending again", async () => {
    streamMock.mockRejectedValueOnce(new Error("HTTP 500: synthetic failure"));
    const history = () => [{ role: "user" as const, content: "Hello" }, counted("Hi", 100)];
    const { result } = setup({ history });
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(result.current.error).toContain("synthetic failure");
  });

  it("scales system prompt growth between turns using requestScale and keeps calibration across summaries", async () => {
    const history = (): ChatHistoryMessage[] => [
      { role: "user", content: `Q1: ${"word ".repeat(80)}` },
      { role: "assistant", content: `A1: ${"word ".repeat(80)}`, model: "model.gguf", metrics: { pp: {}, tg: { tokens: 10 }, contextTokens: 1000, promptEstimate: 400 } },
      { role: "user", content: `Q2: ${"word ".repeat(80)}` },
      { role: "assistant", content: `A2: ${"word ".repeat(80)}`, model: "model.gguf", metrics: { pp: {}, tg: { tokens: 10 }, contextTokens: 1250, promptEstimate: 500 } },
      { role: "user", content: `Q3: ${"word ".repeat(80)}` },
      { role: "assistant", content: `A3: ${"word ".repeat(80)}`, model: "model.gguf", metrics: { pp: {}, tg: { tokens: 10 }, contextTokens: 1500, promptEstimate: 600 } },
    ];
    // Scale is 2.5x; growing the system prompt pushes total scaled tokens past 1536 (75% of 2048) while unscaled text stays well below it.
    streamMock
      .mockResolvedValueOnce("## Goal\nScaled summary")
      .mockResolvedValueOnce("Answer after scaling");
    const { result } = setup({
      history,
      systemPrompt: "Instruction ".repeat(80),
    });
    act(() => result.current.setInput("Next question with extra context details for the next turn"));
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(request(0)[0]?.content).toContain("summarizing an ongoing conversation");
    expect(request(1).slice(1, 3)).toEqual([
      { role: "user", content: "Summarize our conversation so far." },
      { role: "assistant", content: "## Goal\nScaled summary" },
    ]);

    // Subsequent turn still uses the 2.5x calibrated scale even after earlier counts were summarized.
    act(() => result.current.setInput("short ".repeat(110)));
    streamMock
      .mockResolvedValueOnce("## Goal\nUpdated summary")
      .mockResolvedValueOnce("Follow-up answer");
    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(4);
    expect(request(2)[0]?.content).toContain("summarizing an ongoing conversation");
  });
});

describe("silent cut detection", () => {
  const assumedProvider: Partial<AppConfig> = { active_provider: "vllm", provider_options: { vllm: {} } };

  it("detects a large prompt drop on an assumed-size engine, learns the cut size, summarizes, and regenerates once", async () => {
    const baseUrl = "http://127.0.0.1:18101/v1";
    const history = (): ChatHistoryMessage[] => Array.from({ length: 16 }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      content: `Turn ${index}: ${"word ".repeat(120)}`,
    }));
    streamMock
      .mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta) => {
        onDelta({ content: "Cut answer", usage: { prompt_tokens: 1400, completion_tokens: 500 } });
        return Promise.resolve("Cut answer");
      })
      .mockResolvedValueOnce("## Goal\nCut recovery summary")
      .mockResolvedValueOnce("Regenerated answer");

    const { result } = setup({ history, baseUrl, configOverrides: assumedProvider });
    await act(async () => { await result.current.send(); });

    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(request(1)[0]?.content).toContain("summarizing an ongoing conversation");
    expect(result.current.msgs.at(-1)?.content).toBe("Regenerated answer");
    expect(result.current.contextWarning).toContain("without saying so");
    await expect(resolveContextLimit({
      baseUrl, apiKey: "test-key", model: "model.gguf", config: result.current.store.cfg,
    })).resolves.toEqual({ size: 1400, source: "engine" });
  });

  it("detects a plateau when prompt size grows without engine count growth on an assumed-size engine", async () => {
    const baseUrl = "http://127.0.0.1:18102/v1";
    const history = (): ChatHistoryMessage[] => [
      { role: "user", content: `Q1: ${"word ".repeat(350)}` },
      { role: "assistant", content: `A1: ${"word ".repeat(350)}`, model: "model.gguf", metrics: { pp: {}, tg: { tokens: 20 }, contextTokens: 1500, promptEstimate: 1200 } },
      { role: "user", content: `Q2: ${"word ".repeat(350)}` },
      { role: "assistant", content: `A2: ${"word ".repeat(350)}`, model: "model.gguf", metrics: { pp: {}, tg: { tokens: 20 }, contextTokens: 1500, promptEstimate: 1200 } },
    ];
    streamMock
      .mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta) => {
        onDelta({ content: "Plateau answer", usage: { prompt_tokens: 1500, completion_tokens: 40 } });
        return Promise.resolve("Plateau answer");
      })
      .mockResolvedValueOnce("## Goal\nPlateau summary")
      .mockResolvedValueOnce("Full answer");

    const { result } = setup({ history, baseUrl, configOverrides: assumedProvider });
    await act(async () => { await result.current.send(); });

    expect(streamMock).toHaveBeenCalledTimes(3);
    expect(result.current.msgs.at(-1)?.content).toBe("Full answer");
    expect(result.current.contextWarning).toContain("without saying so");
    await expect(resolveContextLimit({
      baseUrl, apiKey: "test-key", model: "model.gguf", config: result.current.store.cfg,
    })).resolves.toEqual({ size: 1500, source: "engine" });
  });

  it("keeps the reply and warns when a silent cut cannot be shrunk further", async () => {
    const baseUrl = "http://127.0.0.1:18103/v1";
    const mcpEntryByFunctionName = new Map<string, ChatMcpTool>([
      ["lookup", { serverId: "catalog", serverName: "Catalog", tool: { name: "lookup", input_schema: { type: "object" } } }],
    ]);
    const mcpDefinitions: api.ChatToolDefinition[] = [
      { type: "function", function: { name: "lookup", parameters: { type: "object" } } },
    ];
    vi.mocked(api.mcpCallTool).mockResolvedValueOnce({ content: "result ".repeat(1500) });

    streamMock
      .mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta) => {
        onDelta({ tool_calls: [{ index: 0, id: "call-1", name: "lookup", arguments: "{}" }] });
        return Promise.resolve("");
      })
      .mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta) => {
        onDelta({ content: "Kept reply", usage: { prompt_tokens: 1100, completion_tokens: 20 } });
        return Promise.resolve("Kept reply");
      });

    const { result } = setup({
      history: () => [],
      baseUrl,
      configOverrides: assumedProvider,
      mcpEntryByFunctionName,
      mcpDefinitions,
    });
    await act(async () => { await result.current.send(); });
    await act(async () => { await result.current.approvePendingTool(); });

    expect(streamMock).toHaveBeenCalledTimes(2);
    expect(result.current.msgs.at(-1)?.content).toBe("Kept reply");
    expect(result.current.contextWarning).toContain("Later messages are summarized");
  });

  it("does not trigger silent-cut recovery when context size came from config", async () => {
    const baseUrl = "http://127.0.0.1:18104/v1";
    const history = (): ChatHistoryMessage[] => Array.from({ length: 16 }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      content: `Turn ${index}: ${"word ".repeat(120)}`,
    }));
    streamMock.mockImplementationOnce((_url, _key, _model, _messages, _sampling, onDelta) => {
      onDelta({ content: "Config reply", usage: { prompt_tokens: 1050, completion_tokens: 20 } });
      return Promise.resolve("Config reply");
    });

    const { result } = setup({
      history,
      baseUrl,
      configOverrides: { ctx_size: 8192 },
    });

    await act(async () => { await result.current.send(); });
    expect(streamMock).toHaveBeenCalledTimes(1);
    expect(result.current.msgs.at(-1)?.content).toBe("Config reply");
    expect(result.current.contextWarning).toBeNull();
  });
});
