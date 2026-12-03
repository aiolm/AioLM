import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { createElement, type ComponentProps } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChatHistoryMessage, ChatWorkspace } from "../../shared/api/conversationTypes";
import { defined } from "../../testing/assertDefined";
import type * as SidebarModule from "./ChatThreadSidebar";
import type * as HeaderModule from "./ChatConversationHeader";
import type * as ComposerModule from "./ChatComposer";
import type * as MessageLogModule from "./ChatMessageLog";

/**
 * Streaming regression: Chat.tsx used to pass
 * ChatMessageLog a brand-new `onCopy` closure on every render, which broke
 * MessageBubble's `memo()` bailout for every earlier bubble whenever a
 * streaming tick patched only the newest message. MessageBubble.perf.test.tsx
 * proves memo() itself works, but it hand-rolls a stable `onCopy` and never
 * renders through Chat.tsx, so it could not have caught that bug. This test
 * drives the real ChatPanel -> ChatMessageLog -> MessageBubble production
 * path with 220 seeded messages and asserts that streaming ticks only ever
 * re-render the newest bubble.
 */

const SEED_MESSAGE_COUNT = 220;
const NEW_ASSISTANT_INDEX = SEED_MESSAGE_COUNT + 1;

const { bubbleRenderSpy, regionRenderSpy, seedWorkspace } = vi.hoisted(() => {
  const messages: ChatHistoryMessage[] = Array.from({ length: 220 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `seed message ${index}`,
  }));
  // The send() flow strips a trailing assistant bubble as "dangling" before appending a
  // new turn; force the seed to end on a user message so all 220 seeded bubbles survive.
  messages[messages.length - 1] = { role: "user", content: `seed message ${messages.length - 1}` };
  const workspace: ChatWorkspace = {
    activeThreadId: "thread-seed",
    threads: [{
      id: "thread-seed",
      title: "Seed thread",
      systemPrompt: "You are a helpful assistant.",
      createdAt: 0,
      updatedAt: 0,
      messages,
    }],
  };
  return { bubbleRenderSpy: vi.fn(), regionRenderSpy: vi.fn(), seedWorkspace: workspace };
});

vi.mock("./MessageBubble", async () => {
  const React = await import("react");
  interface StubProps { index: number; message: { content: string } }
  function MessageBubbleStub({ index, message }: StubProps) {
    bubbleRenderSpy(index);
    return React.createElement("div", { "data-testid": `bubble-${index}` }, message.content);
  }
  return { default: React.memo(MessageBubbleStub), MessageBubble: MessageBubbleStub };
});

vi.mock("./ChatThreadSidebar", async () => {
  const actual = await vi.importActual<typeof SidebarModule>("./ChatThreadSidebar");
  return { default: (props: ComponentProps<typeof actual.default>) => {
    regionRenderSpy("sidebar");
    return createElement(actual.default, props);
  } };
});

vi.mock("./ChatConversationHeader", async () => {
  const actual = await vi.importActual<typeof HeaderModule>("./ChatConversationHeader");
  return { default: (props: ComponentProps<typeof actual.default>) => {
    regionRenderSpy("header");
    return createElement(actual.default, props);
  } };
});

vi.mock("./ChatComposer", async () => {
  const actual = await vi.importActual<typeof ComposerModule>("./ChatComposer");
  return { default: (props: ComponentProps<typeof actual.default>) => {
    regionRenderSpy("composer");
    return createElement(actual.default, props);
  } };
});

vi.mock("./ChatMessageLog", async () => {
  const actual = await vi.importActual<typeof MessageLogModule>("./ChatMessageLog");
  return { default: (props: ComponentProps<typeof actual.default>) => {
    regionRenderSpy("log");
    return createElement(actual.default, props);
  } };
});

vi.mock("./history/chatHistory", async () => {
  const actual = await vi.importActual<typeof import("./history/chatHistory")>("./history/chatHistory");
  return {
    ...actual,
    loadChatWorkspace: () => seedWorkspace,
    loadChatWorkspaceAsync: async () => seedWorkspace,
  };
});

vi.mock("../../shared/api/index", () => ({
  pickAttachment: vi.fn(),
  readDocumentText: vi.fn(),
  readDocumentBinding: vi.fn(),
  readImageData: vi.fn(),
  embedText: vi.fn(),
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpListServers: vi.fn(),
  mcpListTools: vi.fn(),
  mcpCallTool: vi.fn(),
  sessionList: vi.fn(async () => []),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => Array.isArray(value) ? value : []),
}));

import ChatPanel from "./Chat";
import { I18nProvider } from "../../shared/i18n/i18n";
import * as api from "../../shared/api/index";
import type { AppStore } from "../../shared/state/store";

const mocked = api as unknown as { [K in keyof typeof api]: Mock };

const cfg = {
  config_version: 1,
  models_dir: "",
  port: 8080,
  ngl: 0,
  ctx_size: 4096,
  batch_size: 2048,
  ubatch_size: 512,
  keep: 0,
  cache_type_k: "f16",
  cache_type_v: "f16",
  flash_attn: "auto",
  n_cpu_moe: 0,
  threads: 8,
  temperature: 0.7,
  top_p: 0.9,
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
  reasoning_effort: "default",
  reasoning_budget: -1,
  reasoning_budget_message: "",
  reasoning_preserve: "",
  server_args: [],
  chat_options: { max_tokens: 512 },
  mmproj: "",
  active_model: "C:/models/example.gguf",
  active_backend: "PATH",
  active_build: "",
  iters: 1,
  parallel: 1,
  request_timeout_seconds: 60,
  sleep_idle_seconds: -1,
  lora_adapters: [],
} satisfies api.AppConfig;

const store = {
  cfg,
  status: { state: "running", url: "http://127.0.0.1:8080", api_key: "test-key", model: cfg.active_model },
  busy: false,
  updateConfig: async () => cfg,
  start: async () => "",
  stop: async () => undefined,
  refreshStatus: async () => undefined,
} as unknown as AppStore;

function renderPanel() {
  return render(createElement(I18nProvider, { initialLocale: "en", children: createElement(ChatPanel, { store }) }));
}

/** Let each rendered delta acknowledge the next one instead of racing CI timers. */
function controlledStream() {
  let emit!: (delta: api.ChatDelta) => void;
  let finish!: (text: string) => void;
  mocked.chatStream.mockImplementationOnce((_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: typeof emit) => {
    emit = onDelta;
    return new Promise<string>((resolve) => { finish = resolve; });
  });
  return {
    emit: (content: string) => emit({ content }),
    emitStats: (timings: api.ChatDelta["timings"]) => emit({ timings }),
    finish: (text: string) => finish(text),
  };
}

describe("ChatPanel streaming re-render isolation (P1-7)", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.clearAllMocks();
    mocked.serverActivity.mockResolvedValue(undefined);
  });

  it("offers a stopped response retry without duplicating the user message or partial answer", async () => {
    let emit!: (delta: api.ChatDelta) => void;
    mocked.chatStream.mockImplementationOnce((_url: string, _key: string, _model: string, _messages: unknown, _sampling: unknown, onDelta: typeof emit, signal: AbortSignal) => {
      emit = onDelta;
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
      });
    });
    renderPanel();
    await screen.findByTestId(`bubble-${SEED_MESSAGE_COUNT - 1}`);
    fireEvent.change(screen.getByLabelText("Chat message"), { target: { value: "Explain the moon" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledOnce());
    act(() => emit({ content: "Partial answer" }));
    await screen.findByText("Partial answer");
    fireEvent.click(screen.getByRole("button", { name: "Stop generation" }));
    const retry = await screen.findByRole("button", { name: "Retry last message" });
    expect(retry).toBeEnabled();
    expect(screen.getByText("Partial answer")).toBeInTheDocument();
    const originalHistory: unknown = defined(mocked.chatStream.mock.calls[0])[3];
    const replacement = controlledStream();
    fireEvent.click(retry);
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));
    expect(defined(mocked.chatStream.mock.calls[1])[3]).toEqual(originalHistory);
    expect(screen.getAllByText("Explain the moon")).toHaveLength(1);
    expect(screen.queryByText("Partial answer")).not.toBeInTheDocument();
    await act(async () => replacement.finish("Complete answer"));
    expect(screen.getByText("Complete answer")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry last message" })).not.toBeInTheDocument();
  });

  it("re-renders only the newest bubble across streaming ticks in a 220-message thread", async () => {
    renderPanel();

    await screen.findByTestId(`bubble-${SEED_MESSAGE_COUNT - 1}`);
    const seededIndexes = new Set(bubbleRenderSpy.mock.calls.map((call) => call[0] as number));
    expect(seededIndexes.size).toBe(SEED_MESSAGE_COUNT);

    const stream = controlledStream();
    fireEvent.change(screen.getByLabelText("Chat message"), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalled());
    act(() => stream.emit("Hello "));

    // Start measuring after the first output lands to isolate steady-state
    // streaming updates from the request's phase transitions.
    await waitFor(() => expect(screen.getByTestId(`bubble-${NEW_ASSISTANT_INDEX}`)).toHaveTextContent("Hello"));
    bubbleRenderSpy.mockClear();
    regionRenderSpy.mockClear();

    act(() => stream.emit("there "));
    await waitFor(() => expect(screen.getByTestId(`bubble-${NEW_ASSISTANT_INDEX}`)).toHaveTextContent("Hello there"));
    act(() => stream.emit("friend."));
    await waitFor(() => expect(screen.getByTestId(`bubble-${NEW_ASSISTANT_INDEX}`)).toHaveTextContent("Hello there friend."));

    const callsDuringTicks = bubbleRenderSpy.mock.calls.map((call) => call[0] as number);
    const seedCallsDuringTicks = callsDuringTicks.filter((index) => index < SEED_MESSAGE_COUNT);
    expect(seedCallsDuringTicks).toEqual([]);

    const newBubbleCalls = callsDuringTicks.filter((index) => index === NEW_ASSISTANT_INDEX);
    expect(newBubbleCalls.length).toBeGreaterThanOrEqual(2);
    bubbleRenderSpy.mockClear();
    act(() => stream.emitStats({ predicted_n: 12, predicted_ms: 240 }));
    await waitFor(() => expect(bubbleRenderSpy).toHaveBeenCalledWith(NEW_ASSISTANT_INDEX));
    expect(bubbleRenderSpy.mock.calls.every(([index]) => index === NEW_ASSISTANT_INDEX)).toBe(true);
    expect(regionRenderSpy).not.toHaveBeenCalled();
    await act(async () => stream.finish("Hello there friend."));
  });

  it("follows later streaming deltas until the user scrolls up", async () => {
    renderPanel();
    await screen.findByTestId(`bubble-${SEED_MESSAGE_COUNT - 1}`);
    const log = screen.getByRole("log");
    let height = 400;
    const readHeight = vi.fn(() => height);
    Object.defineProperties(log, {
      scrollHeight: { configurable: true, get: readHeight },
      clientHeight: { configurable: true, value: 200 },
    });
    log.scrollTop = 200;
    const scroll = vi.spyOn(log, "scrollTo").mockImplementation(() => { log.scrollTop = height - 200; });
    const stream = controlledStream();
    fireEvent.change(screen.getByLabelText("Chat message"), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalled());
    act(() => stream.emit("Hello "));
    await waitFor(() => expect(screen.getByTestId(`bubble-${NEW_ASSISTANT_INDEX}`)).toHaveTextContent("Hello"));
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ top: 400, behavior: "auto" }));
    scroll.mockClear();

    height = 600;
    act(() => stream.emit("there "));
    await waitFor(() => expect(screen.getByTestId(`bubble-${NEW_ASSISTANT_INDEX}`)).toHaveTextContent("Hello there"));
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ top: 600, behavior: "auto" }));
    scroll.mockClear();

    log.scrollTop = 0;
    fireEvent.scroll(log);
    readHeight.mockClear();
    height = 800;
    act(() => stream.emit("friend."));
    await waitFor(() => expect(screen.getByTestId(`bubble-${NEW_ASSISTANT_INDEX}`)).toHaveTextContent("Hello there friend."));
    await act(async () => stream.finish("Hello there friend."));
    expect(scroll).not.toHaveBeenCalled();
    expect(log.scrollTop).toBe(0);
    expect(readHeight).not.toHaveBeenCalled();
  });
});
