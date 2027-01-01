import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n";
import * as api from "@/shared/api/index";
import * as chatTools from "@/shared/api/chatTools";
import type { ChatProject } from "@/shared/api/chatTools";
import * as transport from "@/shared/api/transport";
import { defaultPreferences, type AppPreferences } from "@/shared/config/preferences";
import { cancelSessionActivity } from "@/shared/state/sessionActivity";
import type { AppStore } from "@/shared/state/store";
import { createTestStore } from "@/testing/appStore";
import ChatPanel from "./Chat";
import { chooseThreadMenuItem, threadList } from "./components/sidebar/sidebarTestUtils";
import { clearChatWorkspace, loadChatWorkspace, saveChatWorkspace } from "./lib/history/chatHistory";
import { ChatTitleTimeoutError, TITLE_TIMEOUT_MS } from "./lib/history/chatTitleGeneration";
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

vi.mock("@/shared/api/transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/shared/api/transport")>(),
  isNativeRuntimeAvailable: vi.fn(() => false),
}));

vi.mock("@/shared/api/chatTools", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/shared/api/chatTools")>(),
  chatProjects: vi.fn(async () => []),
  chatProjectRemove: vi.fn(async () => undefined),
  chatWorkspaceInfo: vi.fn(async () => null),
  chatWorkspaceUse: vi.fn(async () => undefined),
  chatWorkspaceForget: vi.fn(async () => undefined),
}));

// The data-folder store the native-runtime tests stand in for. The transport
// flag mock only reaches importers; the guard inside transport still rejects
// real IPC, so the module the workspace migration and saves go through is
// replaced with an in-memory copy instead.
const { nativeThreads } = vi.hoisted(() => ({ nativeThreads: new Map<string, { projectId?: string }>() }));

vi.mock("@/shared/api/conversations", () => ({
  conversationsLoad: vi.fn(async () => ({ threads: [...nativeThreads.values()], warnings: [] as string[] })),
  conversationsImport: vi.fn(async (threads: { id: string; projectId?: string }[]) => {
    for (const thread of threads) nativeThreads.set(thread.id, thread);
    return threads.length;
  }),
  conversationsClear: vi.fn(async () => { nativeThreads.clear(); }),
  conversationSave: vi.fn(async (thread: { id: string; projectId?: string }) => { nativeThreads.set(thread.id, thread); }),
  conversationDelete: vi.fn(async (id: string) => { nativeThreads.delete(id); }),
}));

vi.mock("@/shared/api/personalization", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/shared/api/personalization")>(),
  getChatPersonalization: vi.fn(async () => ({ instructions: [], skills: [], warnings: [], skill_warnings: [] })),
  readSkill: vi.fn(),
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
  mocked.isNativeRuntimeAvailable.mockReturnValue(false);
  vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(false);
  vi.mocked(chatTools.chatProjects).mockResolvedValue([]);
  vi.mocked(chatTools.chatProjectRemove).mockImplementation(async () => undefined);
  vi.mocked(chatTools.chatWorkspaceInfo).mockResolvedValue(null);
  vi.mocked(chatTools.chatWorkspaceUse).mockReset().mockResolvedValue(undefined as never);
  vi.mocked(chatTools.chatWorkspaceForget).mockReset().mockResolvedValue(undefined);
  nativeThreads.clear();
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
    const sidebarRow = threadList().getByRole("button", { name: "New conversation" });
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

  it("shows an error when a manual title regeneration times out", async () => {
    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    const active = {
      ...createChatThread(21, "timeout-thread", "Old Timeout Title"),
      messages: [
        { role: "user" as const, content: "Explain timeout handling" },
        { role: "assistant" as const, content: "Reject the request with its own error." },
      ],
    };
    saveChatWorkspace({ activeThreadId: active.id, threads: [active] });

    mocked.chatStream.mockRejectedValueOnce(new ChatTitleTimeoutError());
    await renderChat(prefs);
    await screen.findByRole("heading", { name: "Old Timeout Title" });

    const headerMenuButtons = screen.getAllByRole("button", { name: "More for Old Timeout Title" });
    fireEvent.click(headerMenuButtons.at(-1)!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Regenerate title" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not generate a title for this conversation.");
    expect(screen.getByRole("heading", { name: "Old Timeout Title" })).toBeInTheDocument();
  });

  it("fails silently when an automatic title generation times out", async () => {
    streamAnswer("First answer");
    mocked.chatStream.mockRejectedValueOnce(new ChatTitleTimeoutError());

    await renderChat();
    sendFromComposer("A question that gets titled");
    expect(await screen.findByText("First answer")).toBeInTheDocument();
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));
    await act(async () => { await Promise.resolve(); });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "New conversation" })).toBeInTheDocument();
    expect(loadChatWorkspace().threads[0]?.titleSource).not.toBe("auto");
  });

  it("surfaces the manual failure notification when a real title timeout expires", async () => {
    const prefs = defaultPreferences();
    prefs.chat.autoTitle = false;
    const active = {
      ...createChatThread(22, "real-timeout-thread", "Real Timeout Title"),
      messages: [
        { role: "user" as const, content: "Explain retries" },
        { role: "assistant" as const, content: "Retry with backoff." },
      ],
    };
    saveChatWorkspace({ activeThreadId: active.id, threads: [active] });
    const titleRequest = heldStream();
    await renderChat(prefs);
    await screen.findByRole("heading", { name: "Real Timeout Title" });

    const headerMenuButtons = screen.getAllByRole("button", { name: "More for Real Timeout Title" });
    fireEvent.click(headerMenuButtons.at(-1)!);
    // The menu interaction stays on real timers; the 20s deadline inside
    // generateChatTitle is what this test drives.
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("menuitem", { name: "Regenerate title" }));
      expect(titleRequest.signal?.aborted).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(TITLE_TIMEOUT_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole("alert")).toHaveTextContent("Could not generate a title for this conversation.");
      expect(screen.getByRole("heading", { name: "Real Timeout Title" })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays silent when a real automatic title timeout expires", async () => {
    streamAnswer("First answer");
    const titleRequest = heldStream();
    await renderChat();
    await screen.findByRole("heading", { name: "New conversation" });

    vi.useFakeTimers();
    try {
      sendFromComposer("A question that gets titled");
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(mocked.chatStream).toHaveBeenCalledTimes(2);
      expect(titleRequest.signal?.aborted).toBe(false);

      await act(async () => { await vi.advanceTimersByTimeAsync(TITLE_TIMEOUT_MS); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "New conversation" })).toBeInTheDocument();
      expect(screen.queryByText("Naming…")).not.toBeInTheDocument();
      expect(loadChatWorkspace().threads[0]?.titleSource).not.toBe("auto");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels an in-flight auto-title request once an edited message is sent", async () => {
    streamAnswer("First reply");
    const titleRequest = heldStream();
    await renderChat();

    sendFromComposer("Original question");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Chat message" })).toHaveValue("Original question"));
    // Nothing has changed yet, so the title being written still fits.
    expect(titleRequest.signal?.aborted).toBe(false);

    const edited = heldStream();
    sendFromComposer("Edited question");
    await waitFor(() => expect(titleRequest.signal?.aborted).toBe(true));
    await titleRequest.finish("Original Topic Title");
    await waitFor(() => expect(edited.signal).toBeDefined());
    heldStream();
    await edited.finish("Edited reply");
    await waitFor(() => {
      const thread = loadChatWorkspace().threads[0];
      expect(thread?.title).toBe("New conversation");
      expect(thread?.messages[0]?.content).toBe("Edited question");
    });
    expect(screen.queryByText("Original Topic Title")).not.toBeInTheDocument();
  });

  it("keeps the original thread's in-flight auto-title request when explicitly branching", async () => {
    streamAnswer("First reply");
    const titleRequest = heldStream();
    await renderChat();

    sendFromComposer("Original question");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    const branchButtons = screen.getAllByRole("button", { name: "Branch from here" });
    fireEvent.click(branchButtons[1]!);
    await screen.findByText("Branched", { selector: ".chat-title-branch" });
    expect(titleRequest.signal?.aborted).toBe(false);

    await titleRequest.finish("Original Topic Title");
    await waitFor(() => {
      const workspace = loadChatWorkspace();
      const original = workspace.threads.find((item) => !item.branchOf);
      const branch = workspace.threads.find((item) => item.id === workspace.activeThreadId);
      expect(branch?.branchOf).toBe(original?.id);
      expect(branch?.title).toBe("New conversation");
      expect(branch?.titleSource).not.toBe("auto");
      expect(branch?.messages).toHaveLength(2);
      expect(original?.title).toBe("Original Topic Title");
      expect(original?.titleSource).toBe("auto");
      expect(original?.messages).toHaveLength(2);
    });
  });

  it("keeps the original thread's in-flight auto-title request when explicit branching fails", async () => {
    const project: ChatProject = {
      id: "proj-edit-fail",
      name: "repo",
      path: "C:\\work\\repo",
      exists: true,
      defaultMode: "ask",
      instructions: false,
    };
    vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
    mocked.isNativeRuntimeAvailable.mockReturnValue(true);
    vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
    vi.mocked(chatTools.chatWorkspaceUse).mockRejectedValueOnce(new Error("Synthetic workspace link failure"));
    const thread = {
      ...createChatThread(50, "proj-thread-edit"),
      projectId: project.id,
      messages: [
        { role: "user" as const, content: "Old question" },
        { role: "assistant" as const, content: "", failed: true },
      ],
    };
    saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
    streamAnswer("Project answer");
    const titleRequest = heldStream();
    await renderChat();
    await screen.findByRole("heading", { name: "New conversation" });

    sendFromComposer("Question about the project");
    await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

    const branchButtons = screen.getAllByRole("button", { name: "Branch from here" });
    fireEvent.click(branchButtons.at(-1)!);
    expect(await screen.findByText("Synthetic workspace link failure")).toBeInTheDocument();
    expect(titleRequest.signal?.aborted).toBe(false);

    await titleRequest.finish("Preserved Original Title");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preserved Original Title" })).toBeInTheDocument());
    expect(nativeThreads.get("proj-thread-edit")).toMatchObject({
      title: "Preserved Original Title",
      titleSource: "auto",
    });
  });

  describe("project removal", () => {
    const project: ChatProject = {
      id: "proj-1",
      name: "repo",
      path: "C:\\work\\repo",
      exists: true,
      defaultMode: "ask",
      instructions: false,
    };

    async function renderProjectChatWithPendingTitle() {
      vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
      mocked.isNativeRuntimeAvailable.mockReturnValue(true);
      vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
      // Saved with a failed reply so the migration keeps the thread (pristine
      // ones are dropped) and the new turn is still its first completed one.
      const thread = {
        ...createChatThread(50, "proj-thread"),
        projectId: project.id,
        messages: [
          { role: "user" as const, content: "Old question" },
          { role: "assistant" as const, content: "", failed: true },
        ],
      };
      saveChatWorkspace({ activeThreadId: thread.id, threads: [thread] });
      streamAnswer("Project answer");
      const titleRequest = heldStream();
      await renderChat();
      await screen.findByRole("heading", { name: "New conversation" });
      sendFromComposer("Question about the project");
      await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));
      return titleRequest;
    }

    async function confirmProjectRemoval(alsoDelete: boolean) {
      fireEvent.click(screen.getByRole("button", { name: "More for repo" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Remove project" }));
      const dialog = await screen.findByRole("dialog", { name: "Remove project?" });
      if (alsoDelete) {
        fireEvent.click(within(dialog).getByRole("checkbox", { name: "Also delete its 1 conversations" }));
      }
      fireEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
    }

    it("cancels the project's title requests once removal with deletion succeeded", async () => {
      const titleRequest = await renderProjectChatWithPendingTitle();
      await confirmProjectRemoval(true);

      await waitFor(() => expect(titleRequest.signal?.aborted).toBe(true));
      // The removed thread is forgotten natively and dropped from the store.
      await waitFor(() => expect(chatTools.chatWorkspaceForget).toHaveBeenCalledWith("proj-thread"));
      expect(chatTools.chatProjectRemove).toHaveBeenCalledWith("proj-1");
    });

    it("keeps the title request when the native removal fails", async () => {
      vi.mocked(chatTools.chatProjectRemove).mockRejectedValueOnce(new Error("Synthetic removal failure"));
      const titleRequest = await renderProjectChatWithPendingTitle();
      await confirmProjectRemoval(true);

      // The saved history carries its own failed-reply alert, so the removal
      // error is matched by its text instead of the alert role.
      expect(await screen.findByText("Synthetic removal failure")).toBeInTheDocument();
      expect(titleRequest.signal?.aborted).not.toBe(true);
      expect(chatTools.chatWorkspaceForget).not.toHaveBeenCalled();
      expect(nativeThreads.has("proj-thread")).toBe(true);
    });

    it("keeps the title request and the conversation when it stays behind", async () => {
      const titleRequest = await renderProjectChatWithPendingTitle();
      await confirmProjectRemoval(false);

      await waitFor(() => {
        const saved = nativeThreads.get("proj-thread");
        expect(saved).toBeDefined();
        expect(saved?.projectId).toBeUndefined();
      });
      expect(titleRequest.signal?.aborted).not.toBe(true);
      expect(chatTools.chatWorkspaceForget).not.toHaveBeenCalled();
    });

    it("cancels only the deleted scope's pending title requests during bulk delete", async () => {
      vi.mocked(transport.isNativeRuntimeAvailable).mockReturnValue(true);
      mocked.isNativeRuntimeAvailable.mockReturnValue(true);
      vi.mocked(chatTools.chatProjects).mockResolvedValue([project]);
      const projThread = {
        ...createChatThread(100, "proj-thread", "Repo thread"),
        projectId: project.id,
        messages: [{ role: "user" as const, content: "Repo question" }],
      };
      const plainThread = {
        ...createChatThread(50, "plain-thread", "Plain thread"),
        messages: [{ role: "user" as const, content: "Plain question" }],
      };
      saveChatWorkspace({ activeThreadId: projThread.id, threads: [projThread, plainThread] });

      const projTitle = heldStream();
      const plainTitle = heldStream();
      await renderChat();
      const sidebar = await screen.findByRole("complementary", { name: "Conversations" });
      await within(sidebar).findByRole("button", { name: "Repo thread" });

      chooseThreadMenuItem("Repo thread", "regenerateTitle");
      await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(1));
      chooseThreadMenuItem("Plain thread", "regenerateTitle");
      await waitFor(() => expect(mocked.chatStream).toHaveBeenCalledTimes(2));

      fireEvent.click(within(sidebar).getByRole("button", { name: "More for repo" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete all chats" }));
      const projDialog = await screen.findByRole("dialog", { name: "Delete all chats in repo?" });
      fireEvent.click(within(projDialog).getByRole("button", { name: "Delete all chats" }));

      await waitFor(() => expect(projTitle.signal?.aborted).toBe(true));
      expect(plainTitle.signal?.aborted).not.toBe(true);
      expect(chatTools.chatProjectRemove).not.toHaveBeenCalled();

      fireEvent.click(within(sidebar).getByRole("button", { name: "More for Chats" }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Delete all chats" }));
      const plainDialog = await screen.findByRole("dialog", { name: "Delete all chats?" });
      fireEvent.click(within(plainDialog).getByRole("button", { name: "Delete all chats" }));

      await waitFor(() => expect(plainTitle.signal?.aborted).toBe(true));
    });
  });
});
