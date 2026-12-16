import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n";
import * as api from "@/shared/api/index";
import { defaultPreferences, type AppPreferences } from "@/shared/config/preferences";
import { cancelSessionActivity } from "@/shared/state/sessionActivity";
import type { AppStore } from "@/shared/state/store";
import { createTestStore } from "@/testing/appStore";
import ChatPanel from "./Chat";
import { chooseThreadMenuItem } from "./components/sidebar/sidebarTestUtils";
import { clearChatWorkspace, loadChatWorkspace, saveChatWorkspace } from "./lib/history/chatHistory";
import { createChatThread } from "./lib/history/chatWorkspace";

vi.mock("@/shared/state/modelSettingsContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/shared/state/modelSettingsContext")>(),
  useModelSettings: vi.fn(() => null),
}));

vi.mock("@/shared/api/index", () => ({
  isNativeRuntimeAvailable: vi.fn(() => false),
  pickAttachment: vi.fn(),
  readDocumentText: vi.fn(),
  importMedia: vi.fn(),
  embedText: vi.fn(),
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  telemetryRecordInference: vi.fn(async () => undefined),
  mcpListServers: vi.fn(async () => []),
  mcpListTools: vi.fn(async () => []),
  mcpCallTool: vi.fn(),
  mcpCancelToolCall: vi.fn(async () => undefined),
  sessionList: vi.fn(async () => []),
  sessionStart: vi.fn(),
  sessionStop: vi.fn(async () => undefined),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => (Array.isArray(value) ? value : [])),
}));

const mocked = api as unknown as { [K in keyof typeof api]: Mock };

function makeStore(): AppStore {
  const base = createTestStore({
    active_model: "C:/models/qwen.gguf",
    active_provider: "llama.cpp",
  });
  return {
    ...base,
    status: {
      state: "running",
      url: "http://127.0.0.1:8080",
      api_key: "synthetic-key",
      model: "C:/models/qwen.gguf",
    },
  };
}

function streamAnswer(text: string) {
  mocked.chatStream.mockImplementationOnce(async (
    _u: string,
    _k: string,
    _m: string,
    _msgs: unknown,
    _s: unknown,
    onDelta: (delta: { content?: string }) => void,
  ) => {
    onDelta({ content: text });
    return text;
  });
}

function heldStream() {
  let resolve!: (text: string) => void;
  let capturedSignal: AbortSignal | undefined;
  mocked.chatStream.mockImplementationOnce((
    _u: string,
    _k: string,
    _m: string,
    _msgs: unknown,
    _s: unknown,
    _onDelta: (delta: { content?: string }) => void,
    signal?: AbortSignal,
  ) => {
    capturedSignal = signal;
    return new Promise<string>((res, rej) => {
      resolve = res;
      signal?.addEventListener("abort", () => rej(new DOMException("Aborted", "AbortError")), { once: true });
    });
  });
  return {
    finish: async (text: string) => {
      await act(async () => { resolve(text); });
    },
    get signal() {
      return capturedSignal;
    },
  };
}

function sendFromComposer(text: string) {
  const composer = screen.getByRole("textbox", { name: "Chat message" });
  fireEvent.change(composer, { target: { value: text } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
}

async function renderChat(preferences: AppPreferences = defaultPreferences(), store = makeStore()) {
  const view = render(
    <I18nProvider initialLocale="en">
      <ChatPanel store={store} preferences={preferences} />
    </I18nProvider>,
  );
  await waitFor(() => expect(localStorage.getItem("aiolm.chat-workspace.v2")).not.toBeNull());
  return view;
}

beforeEach(async () => {
  localStorage.clear();
  vi.clearAllMocks();
  mocked.chatStream.mockReset();
  mocked.sessionList.mockResolvedValue([]);
  await clearChatWorkspace();
});

afterEach(() => {
  cleanup();
});

describe("ChatPanel automatic and manual title generation", () => {
  it("generates a title after the first turn with an in-progress indicator, never blocks activity/telemetry, and skips the second turn", async () => {
    const firstReply = heldStream();
    const titleRequest = heldStream();
    await renderChat();

    const firstPrompt = "How do I debounce an input in React?";
    sendFromComposer(firstPrompt);

    expect(await screen.findByRole("button", { name: "Stop generation" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: firstPrompt })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "New conversation" })).toBeInTheDocument();

    await firstReply.finish("You can debounce an input with setTimeout.");

    expect(await screen.findByText("You can debounce an input with setTimeout.")).toBeInTheDocument();
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    // Only the primary chat turn registers server activity.
    expect(mocked.serverActivity).toHaveBeenCalledTimes(2);
    expect(mocked.serverActivity).toHaveBeenNthCalledWith(1, "start", "default");
    expect(mocked.serverActivity).toHaveBeenNthCalledWith(2, "end", "default");
    expect(mocked.telemetryRecordInference).not.toHaveBeenCalled();

    // Header and sidebar keep the default title (never the first prompt) while naming is in progress.
    expect(screen.queryByRole("heading", { name: firstPrompt })).not.toBeInTheDocument();
    const heading = screen.getByRole("heading", { name: "New conversation" });
    expect(heading).toHaveClass("is-naming");
    expect(screen.getByRole("status", { name: "" })).toHaveTextContent("Naming…");
    const sidebarRow = screen.getByRole("button", { name: "New conversation" });
    expect(within(sidebarRow).getByText("Naming…")).toBeInTheDocument();
    expect(sidebarRow.querySelector(".chat-side-title")).toHaveClass("is-naming");

    await waitFor(() => expect(loadChatWorkspace().threads[0]?.messages).toHaveLength(2));
    const beforeFinishUpdatedAt = loadChatWorkspace().threads[0]!.updatedAt;
    await titleRequest.finish('"Debouncing React Input"');

    await waitFor(() => expect(screen.getByRole("heading", { name: "Debouncing React Input" })).toBeInTheDocument());
    expect(screen.queryByText("Naming…")).not.toBeInTheDocument();
    const saved = loadChatWorkspace().threads[0]!;
    expect(saved.title).toBe("Debouncing React Input");
    expect(saved.titleSource).toBe("auto");
    expect(saved.updatedAt).toBe(beforeFinishUpdatedAt);

    // Second turn must not trigger automatic title generation again.
    streamAnswer("Use useEffect cleanup.");
    sendFromComposer("What about cleanup?");
    expect(await screen.findByText("Use useEffect cleanup.")).toBeInTheDocument();
    expect(mocked.chatStream).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("heading", { name: "Debouncing React Input" })).toBeInTheDocument();
  });

  it("does not automatically generate titles when autoTitle is turned off", async () => {
    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    streamAnswer("First reply");
    await renderChat(prefs);

    sendFromComposer("Plain fallback title");
    expect(await screen.findByText("First reply")).toBeInTheDocument();
    expect(mocked.chatStream).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "Plain fallback title" })).toBeInTheDocument();
  });

  it("cancels in-flight auto-naming on manual rename and keeps the user title", async () => {
    streamAnswer("First reply");
    const titleRequest = heldStream();
    await renderChat();

    const firstPrompt = "Initial question text";
    sendFromComposer(firstPrompt);
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    chooseThreadMenuItem("New conversation", "rename");
    const input = screen.getByRole("textbox", { name: "New name" });
    fireEvent.change(input, { target: { value: "My Custom Title" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(titleRequest.signal?.aborted).toBe(true);
    expect(screen.getByRole("heading", { name: "My Custom Title" })).toBeInTheDocument();
    expect(screen.queryByText("Naming…")).not.toBeInTheDocument();

    await titleRequest.finish("Model Suggested Title");
    expect(screen.getByRole("heading", { name: "My Custom Title" })).toBeInTheDocument();
    expect(loadChatWorkspace().threads[0]?.titleSource).toBe("user");
  });

  it("cancels an in-flight auto-title request when the user sends a second message", async () => {
    streamAnswer("First reply");
    const titleRequest = heldStream();
    streamAnswer("Second reply");
    await renderChat();

    sendFromComposer("First message");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    sendFromComposer("Follow-up message");
    await waitFor(() => expect(titleRequest.signal?.aborted).toBe(true));
    expect(await screen.findByText("Second reply")).toBeInTheDocument();
    expect(loadChatWorkspace().threads[0]?.title).toBe("New conversation");
  });

  it("supports manual Regenerate title from sidebar and header menus even when autoTitle is off, and surfaces manual failures", async () => {
    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    const active = {
      ...createChatThread(20, "active-thread", "Old Active Title"),
      messages: [
        { role: "user" as const, content: "Explain Rust traits" },
        { role: "assistant" as const, content: "Traits define shared behavior." },
      ],
    };
    const inactive = {
      ...createChatThread(10, "bg-thread", "Old Background Title"),
      messages: [
        { role: "user" as const, content: "Compare B-trees and LSM trees" },
        { role: "assistant" as const, content: "B-trees optimize reads; LSM trees optimize writes." },
      ],
    };
    saveChatWorkspace({ activeThreadId: active.id, threads: [active, inactive] });

    const bgTitleReq = heldStream();
    await renderChat(prefs);
    await screen.findByRole("heading", { name: "Old Active Title" });

    // Regenerate an inactive background thread from the sidebar row menu.
    chooseThreadMenuItem("Old Background Title", "regenerateTitle");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(1));
    expect(within(screen.getByRole("button", { name: "Old Background Title" })).getByText("Naming…")).toBeInTheDocument();

    await bgTitleReq.finish("B-Trees vs LSM Trees");
    await waitFor(() => expect(screen.getByRole("button", { name: "B-Trees vs LSM Trees" })).toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Old Active Title" })).toBeInTheDocument();

    // Regenerate the active thread from the header menu, then simulate a manual failure.
    mocked.chatStream.mockRejectedValueOnce(new Error("Synthetic title error"));
    const headerMenuButtons = screen.getAllByRole("button", { name: "More for Old Active Title" });
    fireEvent.click(headerMenuButtons.at(-1)!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Regenerate title" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not generate a title for this conversation.");
    expect(screen.getByRole("heading", { name: "Old Active Title" })).toBeInTheDocument();
  });

  it("fails silently on automatic title generation errors and aborts on model unload", async () => {
    streamAnswer("First answer");
    mocked.chatStream.mockRejectedValueOnce(new Error("Upstream 500 error"));

    const view = await renderChat();
    sendFromComposer("Fallback stays intact");
    expect(await screen.findByText("First answer")).toBeInTheDocument();
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "New conversation" })).toBeInTheDocument();

    view.unmount();
    await clearChatWorkspace();
    vi.clearAllMocks();
    mocked.sessionList.mockResolvedValue([]);

    streamAnswer("New reply");
    const unloadTitleReq = heldStream();
    await renderChat();
    sendFromComposer("Unload test question");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    act(() => { cancelSessionActivity("default"); });
    await waitFor(() => expect(unloadTitleReq.signal?.aborted).toBe(true));
    expect(screen.queryByText("Naming…")).not.toBeInTheDocument();
  });
});
