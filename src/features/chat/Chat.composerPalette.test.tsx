import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/shared/i18n/i18n";
import * as api from "@/shared/api/index";
import { getChatPersonalization, readSkill, type ChatSkill } from "@/shared/api/personalization";
import { isNativeRuntimeAvailable } from "@/shared/api/transport";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import ChatPanel from "./Chat";
import { loadChatWorkspace, saveChatWorkspace } from "./lib/history/chatHistory";
import { createChatThread } from "./lib/history/chatWorkspace";

vi.mock("@/shared/state/modelSettingsContext", async (importOriginal) => ({ ...await importOriginal<typeof import("@/shared/state/modelSettingsContext")>(), useModelSettings: () => null }));

const nativeFiles = vi.hoisted(() => new Map<string, unknown>());

vi.mock("@/shared/api/transport", () => ({
  isNativeRuntimeAvailable: vi.fn(() => false),
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    if (command === "conversations_load") return { threads: [...nativeFiles.values()].map((item) => structuredClone(item)), warnings: [] };
    if (command === "conversation_save") {
      const thread = args.thread as { id: string };
      nativeFiles.set(thread.id, structuredClone(thread));
      return null;
    }
    if (command === "conversations_import") {
      let count = 0;
      for (const item of (args.threads as Array<{ id: string }>) ?? []) {
        if (!nativeFiles.has(item.id)) {
          nativeFiles.set(item.id, structuredClone(item));
          count += 1;
        }
      }
      return count;
    }
    return null;
  }),
}));

vi.mock("@/shared/api/personalization", () => ({
  getChatPersonalization: vi.fn(),
  readSkill: vi.fn(),
  PERSONALIZATION_CHANGED_EVENT: "aiolm-personalization-changed",
}));

vi.mock("@/shared/api/index", () => ({
  isNativeRuntimeAvailable: vi.fn(() => true),
  pickAttachment: vi.fn(),
  listAttachmentDirectory: vi.fn(async () => []),
  selectTypedAttachment: vi.fn(),
  readDocumentText: vi.fn(),
  embedText: vi.fn(),
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpListServers: vi.fn(async () => []),
  mcpListTools: vi.fn(async () => []),
  mcpCallTool: vi.fn(),
  mcpCancelToolCall: vi.fn(async () => undefined),
  sessionList: vi.fn(async () => []),
  sessionStart: vi.fn(),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => (Array.isArray(value) ? value : [])),
}));

const skillPdf: ChatSkill = { id: "aiolm:pdf", name: "pdf", description: "Work with PDFs", source: "aiolm", path: "synthetic/pdf" };
const skillReview: ChatSkill = { id: "agents:review", name: "review", description: "Review changes", source: "agents", path: "synthetic/review" };

function runningStore() {
  const base = createTestStore({ active_model: "C:/models/synthetic.gguf", ctx_size: 4096 });
  return {
    ...base,
    status: {
      state: "running" as const,
      url: "http://127.0.0.1:8080",
      api_key: "synthetic-key",
      model: "C:/models/synthetic.gguf",
    },
  };
}

function renderChat() {
  return render(
    <I18nProvider initialLocale="en">
      <ChatPanel store={runningStore()} />
    </I18nProvider>,
  );
}

describe("ChatPanel simplified CLI composer triggers and pickers", () => {
  beforeEach(() => {
    localStorage.clear();
    nativeFiles.clear();
    vi.clearAllMocks();
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(false);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(false);
    vi.mocked(getChatPersonalization).mockResolvedValue({ instructions: [], skills: [skillPdf, skillReview], warnings: [], skill_warnings: [] });
    vi.mocked(readSkill).mockImplementation(async (id) => ({
      skill: [skillPdf, skillReview].find((item) => item.id === id)!,
      content: `Skill body ${id}`,
    }));
  });

  it("keeps focus in textarea, hides unavailable recovery commands, and ensures Tab only completes without wiping /compact focus", async () => {
    const t1 = { ...createChatThread(1, "t1", "Existing thread"), messages: [{ role: "user" as const, content: "Hi" }, { role: "assistant" as const, content: "Hello" }] };
    saveChatWorkspace({ activeThreadId: "t1", threads: [t1] });
    renderChat();

    expect(screen.queryByText("MCP tools", { selector: "summary" })).not.toBeInTheDocument();
    expect(screen.queryByText("Skills", { selector: "summary" })).not.toBeInTheDocument();

    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });
    composer.focus();
    const surface = composer.closest(".chat-composer-actions") as HTMLElement;
    const toolbar = surface.querySelector(".chat-composer-toolbar") as HTMLElement;
    const tools = toolbar.querySelector(".chat-composer-tools") as HTMLElement;
    const actions = toolbar.querySelector(".chat-send-actions") as HTMLElement;
    const sessionPicker = within(tools).getByRole("combobox", { name: "Loaded sessions" });
    const attachButton = within(tools).getByRole("button", { name: "Attach file" });
    expect(attachButton.compareDocumentPosition(sessionPicker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sessionPicker.compareDocumentPosition(actions) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // `/` hides unavailable `/retry`, `/regenerate`, `/continue` on a thread where only `/regenerate` is available (no retry, not truncated).
    // File attachment lives on the toolbar `+` button, so `/attach` is no longer a command.
    fireEvent.change(composer, { target: { value: "/" } });
    const slashList = screen.getByRole("listbox", { name: "Chat commands" });
    const slashPalette = slashList.closest(".chat-cli-palette") as HTMLElement;
    expect(within(slashPalette).queryByRole("button")).not.toBeInTheDocument();
    expect(within(slashList).queryByRole("option", { name: /\/attach/ })).not.toBeInTheDocument();
    expect(within(slashList).queryByRole("option", { name: "/retry" })).not.toBeInTheDocument();
    expect(within(slashList).queryByRole("option", { name: "/continue" })).not.toBeInTheDocument();
    expect(within(slashList).getByRole("option", { name: "/regenerate" })).toBeInTheDocument();

    // Korean IME Enter must not run or dismiss-send any slash command.
    fireEvent.change(composer, { target: { value: "/new" } });
    fireEvent.keyDown(composer, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(composer, { key: "Enter", isComposing: true });
    fireEvent.keyUp(composer, { key: "Enter" });
    expect(screen.getByRole("heading", { name: "Existing thread" })).toBeInTheDocument();

    // Tab completes `/ne` -> `/new` without starting a new thread; `/com` -> `/compact ` puts caret at end without wiping args.
    fireEvent.change(composer, { target: { value: "/ne" } });
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue("/new");
    expect(screen.getByRole("heading", { name: "Existing thread" })).toBeInTheDocument();

    fireEvent.change(composer, { target: { value: "/com" } });
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue("/compact ");
    expect(composer.selectionStart).toBe("/compact ".length);
    fireEvent.change(composer, { target: { value: "/compact auth" } });
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue("/compact auth");
    expect(api.chatStream).not.toHaveBeenCalled();

    // Shift+Tab moves highlight upward without changing focus; Ctrl+N / Ctrl+P mirror ArrowDown / ArrowUp.
    fireEvent.change(composer, { target: { value: "/" } });
    const firstCmd = screen.getByRole("option", { name: "/mcp" });
    const secondCmd = screen.getByRole("option", { name: "/skills" });
    expect(firstCmd).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(composer, { key: "n", ctrlKey: true });
    expect(secondCmd).toHaveAttribute("aria-selected", "true");
    expect(composer).toHaveFocus();
    fireEvent.keyDown(composer, { key: "Tab", shiftKey: true });
    expect(firstCmd).toHaveAttribute("aria-selected", "true");
    expect(composer).toHaveFocus();
    fireEvent.keyDown(composer, { key: "p", ctrlKey: true });
    expect(composer).toHaveFocus();

    // `/config` keyword matches `/settings`.
    fireEvent.change(composer, { target: { value: "/config" } });
    expect(screen.getByRole("option", { name: "/settings" })).toHaveAttribute("aria-selected", "true");

    // Tab on `/mc` completes `/mcp` without opening picker or calling MCP servers.
    fireEvent.change(composer, { target: { value: "/mc" } });
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue("/mcp");
    expect(screen.queryByRole("listbox", { name: "MCP tools" })).not.toBeInTheDocument();
    expect(api.mcpListServers).not.toHaveBeenCalled();

    fireEvent.change(composer, { target: { value: "/new" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "New conversation" })).toBeInTheDocument());
    expect(api.chatStream).not.toHaveBeenCalled();
    // The new conversation opens with its own, empty composer.
    const newComposer = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });
    expect(newComposer).toHaveValue("");
    expect(within(slashListFallback()).queryByRole("option", { name: "/regenerate" })).not.toBeInTheDocument();

    function slashListFallback() {
      fireEvent.change(newComposer, { target: { value: "/" } });
      return screen.getByRole("listbox", { name: "Chat commands" });
    }

    // `/set` runs `/settings` and opens header settings popover.
    fireEvent.change(newComposer, { target: { value: "/set" } });
    fireEvent.keyDown(newComposer, { key: "Enter" });
    const settingsButton = screen.getByLabelText("Conversation settings", { selector: "summary" });
    expect(settingsButton.closest("details")).toHaveAttribute("open");
    expect(screen.getByLabelText("Title")).toHaveFocus();
  });

  it("guards no-arg and unknown slash commands against accidental sends while allowing Esc and paths as text", async () => {
    const t1 = { ...createChatThread(1, "guard-thread", "Existing thread"), messages: [{ role: "user" as const, content: "Hi" }, { role: "assistant" as const, content: "Hello" }] };
    saveChatWorkspace({ activeThreadId: "guard-thread", threads: [t1] });
    vi.mocked(api.chatStream).mockImplementation(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: "Plain text reply" });
      return "Plain text reply";
    });
    renderChat();

    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });
    const sendButton = () => screen.getByRole("button", { name: "Send message" });

    // No-arg `/new` with trailing prompt text shows warning, blocks Enter, and disables Send (A안 + 1안).
    fireEvent.change(composer, { target: { value: "/new 오늘 회의 정리해줘" } });
    expect(await screen.findByText(/\/new does not take arguments/)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(screen.getByRole("heading", { name: "Existing thread" })).toBeInTheDocument();
    expect(api.chatStream).not.toHaveBeenCalled();

    // Mistyped slash command `/skils 안녕` shows unknown command warning and blocks send.
    fireEvent.change(composer, { target: { value: "/skils 안녕" } });
    expect(await screen.findByText(/Unknown command: \/skils/)).toBeInTheDocument();
    expect(sendButton()).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(api.chatStream).not.toHaveBeenCalled();

    // Esc dismisses the warning so explicit literal text can be sent; `/usr/local/bin` never triggers slash guard.
    fireEvent.change(composer, { target: { value: "/new literal" } });
    expect(await screen.findByText(/\/new does not take arguments/)).toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(sendButton()).toBeEnabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(1));

    fireEvent.change(composer, { target: { value: "/usr/local/bin" } });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(sendButton()).toBeEnabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(2));

    // Clicking Send on a valid slash command (`/compact focus`) runs `/compact` rather than streaming it as user text.
    fireEvent.change(composer, { target: { value: "/compact storage layer" } });
    fireEvent.click(sendButton());
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledTimes(3));
    expect(JSON.stringify(vi.mocked(api.chatStream).mock.calls[2]?.[3])).toContain("Focus especially on: storage layer");
  });

  it("supports inline /mcp, /skills, and /model filter arguments directly from the composer", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.sessionList).mockResolvedValue([
      { id: "work", name: "Work model", state: "running", port: 8091, model: "models/work.gguf", url: "http://127.0.0.1:8091", api_key: "work-key" },
    ]);
    vi.mocked(api.mcpListServers).mockResolvedValue([
      { id: "srv1", name: "Tools", enabled: true, command: "synthetic", args: [] },
    ]);
    vi.mocked(api.mcpListTools).mockResolvedValue([
      { name: "echo", description: "Echo input", input_schema: { type: "object", properties: {} } },
      { name: "search", description: "Search docs", input_schema: { type: "object", properties: {} } },
    ]);

    renderChat();
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });
    await waitFor(() => expect(api.sessionList).toHaveBeenCalledOnce());
    composer.focus();

    // `/mcp search` opens inline MCP picker filtered to `search`, toggles it off on Tab and back on via Enter, clearing input.
    fireEvent.change(composer, { target: { value: "/mcp search" } });
    const mcpList = screen.getByRole("listbox", { name: "MCP tools" });
    const searchOpt = await within(mcpList).findByRole("option", { name: "Tools · search" });
    expect(searchOpt).toHaveAttribute("aria-selected", "true");
    expect(within(mcpList).queryByRole("option", { name: "Tools · echo" })).not.toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue("");
    const mcpGroup = () => within(screen.getByRole("group", { name: "MCP tools" }));
    expect(mcpGroup().queryByText("search")).not.toBeInTheDocument();
    expect(within(mcpGroup().getByText("echo").closest(".app-badge") as HTMLElement).getByText("Tools")).toBeInTheDocument();

    fireEvent.change(composer, { target: { value: "/mcp search" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveValue("");
    expect(within(mcpGroup().getByText("search").closest(".app-badge") as HTMLElement).getByText("Tools")).toBeInTheDocument();

    // `/skills rev` opens inline skills picker, selects `review`, and clears input; `/skills nope` blocks Enter/Send.
    fireEvent.change(composer, { target: { value: "/skills rev" } });
    const skillsList = screen.getByRole("listbox", { name: "Skills" });
    await within(skillsList).findByRole("option", { name: "review" });
    expect(within(skillsList).queryByRole("option", { name: "pdf" })).not.toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveValue("");
    expect(within(screen.getByRole("group", { name: "Selected skills" })).getByText("review")).toBeInTheDocument();

    fireEvent.change(composer, { target: { value: "/skills nope" } });
    expect(await screen.findByText("No matching skills.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(api.chatStream).not.toHaveBeenCalled();

    // `/model work` switches active model session and clears input.
    fireEvent.change(composer, { target: { value: "/model work" } });
    const modelList = screen.getByRole("listbox", { name: "Model session" });
    expect(within(modelList).getByRole("option", { name: /work\.gguf/ })).toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Loaded sessions" })).toHaveTextContent(/work\.gguf/);
    expect(api.chatStream).not.toHaveBeenCalled();
  });

  it("auto-loads /mcp on Enter, filters MCP and /model pickers with Tab/Enter/Backspace, and attaches via @file Tab/Enter without leaving a path", async () => {
    vi.mocked(api.sessionList).mockResolvedValue([
      { id: "work", name: "Work model", state: "running", port: 8091, model: "models/work.gguf", url: "http://127.0.0.1:8091", api_key: "work-key" },
    ]);
    vi.mocked(api.mcpListServers).mockResolvedValue([
      { id: "srv1", name: "Tools", enabled: true, command: "synthetic", args: [] },
    ]);
    vi.mocked(api.mcpListTools).mockResolvedValue([
      { name: "echo", description: "Echo input", input_schema: { type: "object", properties: {} } },
      { name: "search", description: "Search docs", input_schema: { type: "object", properties: {} } },
    ]);

    renderChat();
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });
    await waitFor(() => expect(api.sessionList).toHaveBeenCalledOnce());
    composer.focus();

    // `/mcp` + Enter immediately loads MCP tools; Tab toggles a tool; Backspace on empty closes the picker.
    fireEvent.change(composer, { target: { value: "/mcp" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveFocus();
    expect(composer).toHaveValue("");
    const mcpList = screen.getByRole("listbox", { name: "MCP tools" });
    expect(within(mcpList).queryByRole("option", { name: "load" })).not.toBeInTheDocument();
    await within(mcpList).findByRole("option", { name: "Tools · search" });

    fireEvent.change(composer, { target: { value: "search" } });
    expect(within(mcpList).queryByRole("option", { name: "Tools · echo" })).not.toBeInTheDocument();
    const searchOpt = within(mcpList).getByRole("option", { name: "Tools · search" });
    expect(searchOpt).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(searchOpt).toHaveAttribute("aria-selected", "false");
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(searchOpt).toHaveAttribute("aria-selected", "true");

    fireEvent.change(composer, { target: { value: "" } });
    fireEvent.keyDown(composer, { key: "Backspace" });
    expect(screen.queryByRole("listbox", { name: "MCP tools" })).not.toBeInTheDocument();
    expect(composer).toHaveValue("");
    expect(composer).toHaveFocus();

    // `/model` filters by typing in composer and selects via Tab or Enter.
    fireEvent.change(composer, { target: { value: "/mod" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveFocus();
    const modelList = screen.getByRole("listbox", { name: "Model session" });
    expect(within(modelList.closest(".chat-cli-palette") as HTMLElement).queryByRole("button")).not.toBeInTheDocument();
    fireEvent.change(composer, { target: { value: "work" } });
    expect(within(modelList).getByRole("option", { name: /work\.gguf/ })).toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(screen.queryByRole("listbox", { name: "Model session" })).not.toBeInTheDocument();
    expect(composer).toHaveFocus();
    expect(composer).toHaveValue("");
    expect(screen.getByRole("combobox", { name: "Loaded sessions" })).toHaveTextContent(/work\.gguf/);

    // Both Tab and Enter on `@file…` launch the picker, remove `@f`, and show the file only in the attachment row.
    vi.mocked(api.pickAttachment).mockResolvedValueOnce("C:/docs/tabbed.md");
    vi.mocked(api.readDocumentText).mockResolvedValueOnce("Tabbed body");
    fireEvent.change(composer, { target: { value: "Review @f" } });
    const attachOption = screen.getByRole("option", { name: "@file…" });
    expect(attachOption).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(composer, { key: "Tab" });
    await screen.findByText("tabbed.md");
    await screen.findByText("Attachment ready");
    expect(composer).toHaveValue("Review ");

    vi.mocked(api.pickAttachment).mockResolvedValueOnce("C:/docs/picked.md");
    vi.mocked(api.readDocumentText).mockResolvedValueOnce("Picked body");
    fireEvent.change(composer, { target: { value: "Review @f" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await screen.findByText("picked.md");
    expect(composer).toHaveValue("Review ");
  });

  it("exports Markdown on /copy and compacts with optional focus on /compact while preserving history on error or abort", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    const t1 = {
      ...createChatThread(1, "compact-thread", "Architecture planning"),
      messages: [
        { role: "user" as const, content: "Let's use SQLite." },
        { role: "assistant" as const, content: "Agreed on SQLite WAL mode.", model: "models/synthetic.gguf" },
      ],
    };
    saveChatWorkspace({ activeThreadId: "compact-thread", threads: [t1] });
    renderChat();

    const composer = await screen.findByRole("textbox", { name: "Chat message" });
    fireEvent.change(composer, { target: { value: "/copy" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]?.[0]).toContain("# Architecture planning");
    expect(writeText.mock.calls[0]?.[0]).toContain("Agreed on SQLite WAL mode.");
    expect(await screen.findByText("Conversation copied as Markdown.")).toBeInTheDocument();

    // Aborted /compact must leave original messages intact.
    let rejectCompact!: (err: Error) => void;
    vi.mocked(api.chatStream).mockImplementationOnce((_u, _k, _m, _msgs, _s, _onDelta, signal) => {
      return new Promise<string>((_resolve, reject) => {
        rejectCompact = reject;
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    fireEvent.change(composer, { target: { value: "/compact storage layer" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(api.chatStream).toHaveBeenCalledOnce());
    const compactCall = vi.mocked(api.chatStream).mock.calls[0]!;
    expect(JSON.stringify(compactCall[3])).toContain("Focus especially on: storage layer");
    expect(compactCall[4].tools).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Stop generation" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeInTheDocument());
    await act(async () => rejectCompact(new DOMException("Aborted", "AbortError")));
    expect(screen.getByText("Agreed on SQLite WAL mode.")).toBeInTheDocument();
    expect(loadChatWorkspace().threads[0]?.messages).toHaveLength(2);

    // Failed /compact reports error without overwriting conversation.
    vi.mocked(api.chatStream).mockRejectedValueOnce(new Error("Compaction upstream error"));
    fireEvent.change(composer, { target: { value: "/compact" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByText("Compaction upstream error")).toBeInTheDocument();
    expect(screen.getByText("Agreed on SQLite WAL mode.")).toBeInTheDocument();

    // Successful /compact replaces messages cleanly while preserving conversation title.
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: "Summary: SQLite with WAL mode chosen." });
      return "Summary: SQLite with WAL mode chosen.";
    });
    fireEvent.change(composer, { target: { value: "/compact database decision" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByText("Compacted 2 earlier messages")).toBeInTheDocument();
    expect(screen.getByText("Summary: SQLite with WAL mode chosen.")).toBeInTheDocument();
    expect(screen.queryByText("Let's use SQLite.")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Architecture planning" })).toBeInTheDocument();
    expect(await screen.findByText("Compacted 2 messages into a summary.")).toBeInTheDocument();
    await waitFor(() => {
      const saved = defined(loadChatWorkspace().threads[0]);
      expect(saved.title).toBe("Architecture planning");
      expect(saved.messages).toHaveLength(2);
      expect(saved.messages[1]?.content).toBe("Summary: SQLite with WAL mode chosen.");
    });
  });

  it("supports /regenerate, /continue, /skills badge selection, and @file attachment", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.pickAttachment).mockResolvedValue("/synthetic/spec.md");
    vi.mocked(api.readDocumentText).mockResolvedValue("Spec body");

    const thread = {
      ...createChatThread(1, "cmd-thread", "Doc thread"),
      messages: [
        { role: "user" as const, content: "Explain the spec" },
        { role: "assistant" as const, content: "First part", finishReason: "length" },
      ],
    };
    saveChatWorkspace({ activeThreadId: "cmd-thread", threads: [thread] });
    renderChat();

    const composer = await screen.findByRole("textbox", { name: "Chat message" });

    // `/continue` appears when last assistant message ended with `finishReason: "length"`.
    vi.mocked(api.chatStream).mockImplementationOnce(async (_u, _k, _m, _msgs, _s, onDelta) => {
      onDelta({ content: "Second part" });
      return "Second part";
    });
    fireEvent.change(composer, { target: { value: "/continue" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(await screen.findByText("Second part")).toBeInTheDocument();

    // Attach a local document via `@file`, then detach it from the attachment row.
    fireEvent.change(composer, { target: { value: "@file" } });
    const fileOption = screen.getByRole("option", { name: "@file…" });
    expect(fileOption).toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Enter" });
    await screen.findByText("spec.md");
    await screen.findByText("Attachment ready");
    expect(composer).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Remove attachment: spec.md" }));
    expect(screen.queryByText("spec.md")).not.toBeInTheDocument();

    // `$rev` stays plain text and does not open any skill listbox; skills are managed via `/skills`.
    fireEvent.change(composer, { target: { value: "Check spec with $rev" } });
    expect(screen.queryByRole("listbox", { name: "Skills" })).not.toBeInTheDocument();
    expect(composer).toHaveValue("Check spec with $rev");

    fireEvent.change(composer, { target: { value: "/skills" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    const skillsList = screen.getByRole("listbox", { name: "Skills" });
    await within(skillsList).findByRole("option", { name: "review" });
    fireEvent.change(composer, { target: { value: "rev" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(within(screen.getByRole("group", { name: "Selected skills" })).getByText("review")).toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(screen.queryByRole("group", { name: "Selected skills" })).not.toBeInTheDocument();
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(api.chatStream).toHaveBeenCalledTimes(1);
  });

  it("completes @ paths non-prefix/fuzzy, handles space folders with Tab, and attaches via Tab or Enter cleanly", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    const root = "C:\\synthetic\\";
    const listings: Record<string, Array<{ name: string; directory: boolean }>> = {
      [root]: [
        { name: ".aiolm", directory: true },
        { name: "Docs", directory: true },
        { name: "My Docs", directory: true },
        { name: "2026_notes.md", directory: false },
      ],
      [`${root}.aiolm\\`]: [{ name: "config.json", directory: false }],
      [`${root}My Docs\\`]: [{ name: "quarterly_report.pdf", directory: false }],
      "C:/synthetic/": [{ name: "Docs", directory: true }],
    };
    vi.mocked(api.listAttachmentDirectory).mockImplementation(async (path) => listings[path] ?? []);
    vi.mocked(api.selectTypedAttachment).mockImplementation(async (path) => path);
    vi.mocked(api.readDocumentText).mockResolvedValue('{"synthetic": true}');

    renderChat();
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });

    // A rooted path lists that folder; dot folders stay hidden until the name starts with `.`.
    fireEvent.change(composer, { target: { value: `Read @${root}` } });
    const list = await screen.findByRole("listbox", { name: "Files and context" });
    await within(list).findByRole("option", { name: "Docs\\" });
    expect(within(list).getByRole("option", { name: "2026_notes.md" })).toBeInTheDocument();
    expect(within(list).queryByRole("option", { name: ".aiolm\\" })).not.toBeInTheDocument();
    expect(within(list).queryByRole("option", { name: "@file…" })).not.toBeInTheDocument();

    // Non-prefix word match inside the folder resolves `2026_notes.md` without re-reading disk.
    fireEvent.change(composer, { target: { value: `Read @${root}notes` } });
    await within(list).findByRole("option", { name: "2026_notes.md" });
    expect(api.listAttachmentDirectory).toHaveBeenCalledTimes(1);

    // Tab enters a folder with spaces using `@"..."` quoting and stays open to list its contents.
    fireEvent.change(composer, { target: { value: `Read @${root}myd` } });
    await within(list).findByRole("option", { name: "My Docs\\" });
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue(`Read @"${root}My Docs\\`);
    await within(list).findByRole("option", { name: "quarterly_report.pdf" });

    // Navigating into `.a`, Tab opens `.aiolm\`, then Tab on `config.json` attaches directly without leaving a path in the draft.
    fireEvent.change(composer, { target: { value: `Read @${root}.a` } });
    await within(list).findByRole("option", { name: ".aiolm\\" });
    fireEvent.keyDown(composer, { key: "Tab" });
    expect(composer).toHaveValue(`Read @${root}.aiolm\\`);
    await screen.findByRole("option", { name: "config.json" });
    fireEvent.keyDown(composer, { key: "Tab" });
    const configPath = `${root}.aiolm\\config.json`;
    await waitFor(() => expect(api.selectTypedAttachment).toHaveBeenCalledWith(configPath));
    await screen.findByText("config.json");
    await screen.findByText("Attachment ready");
    expect(api.readDocumentText).toHaveBeenCalledWith(configPath);
    expect(composer).toHaveValue("Read ");
    expect(api.chatStream).not.toHaveBeenCalled();

    // Forward slashes stay forward slashes; Enter on a folder opens it instead of sending.
    fireEvent.change(composer, { target: { value: "@C:/synthetic/d" } });
    await screen.findByRole("option", { name: "Docs/" });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(composer).toHaveValue("@C:/synthetic/Docs/");
    expect(api.chatStream).not.toHaveBeenCalled();

    // A complete path typed before its folder is read still attaches on Enter.
    vi.mocked(api.listAttachmentDirectory).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(api.readDocumentText).mockResolvedValue("Later body");
    fireEvent.change(composer, { target: { value: "@~/later.md" } });
    fireEvent.keyDown(composer, { key: "Enter" });
    await waitFor(() => expect(api.selectTypedAttachment).toHaveBeenCalledWith("~/later.md"));
    await screen.findByText("later.md");
    expect(composer).toHaveValue("");

    // Relative text keeps filtering context entries instead of listing the disk.
    const listCalls = vi.mocked(api.listAttachmentDirectory).mock.calls.length;
    fireEvent.change(composer, { target: { value: "@docs/spec" } });
    expect(screen.getByRole("listbox", { name: "Files and context" })).toBeInTheDocument();
    expect(vi.mocked(api.listAttachmentDirectory).mock.calls.length).toBe(listCalls);
  });

  it("attaches a clicked @path file while no model is running and says why a file cannot be attached", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.listAttachmentDirectory).mockResolvedValue([
      { name: "blob.bin", directory: false },
      { name: "events.jsonl", directory: false },
    ]);
    vi.mocked(api.selectTypedAttachment).mockImplementation(async (path) => {
      if (path.endsWith("blob.bin")) throw new Error("unsupported attachment type: blob.bin is not an image, audio, video, or text document");
      return path;
    });
    vi.mocked(api.readDocumentText).mockResolvedValue('{"a":1}');
    render(
      <I18nProvider initialLocale="en">
        <ChatPanel store={createTestStore()} />
      </I18nProvider>,
    );
    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });

    // No model is loaded, yet attaching only edits the draft, so rows stay enabled.
    fireEvent.change(composer, { target: { value: "@C:/synthetic/ev" } });
    const row = await screen.findByRole("option", { name: "events.jsonl" });
    expect(row).not.toHaveAttribute("aria-disabled");
    fireEvent.click(row);
    await waitFor(() => expect(api.selectTypedAttachment).toHaveBeenCalledWith("C:/synthetic/events.jsonl"));
    await screen.findByText("events.jsonl");
    await screen.findByText("Attachment ready");
    expect(composer).toHaveValue("");

    // A file that cannot be attached is still listed, and choosing it explains why.
    fireEvent.change(composer, { target: { value: "@C:/synthetic/bl" } });
    fireEvent.click(await screen.findByRole("option", { name: "blob.bin" }));
    expect(await screen.findByText(/File attachment failed: unsupported attachment type: blob\.bin is not an image/)).toBeInTheDocument();
  });

  it("autocompletes slash commands on mouse click without executing them immediately, while Enter runs them and picker clicks still execute", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(api.mcpListServers).mockResolvedValue([
      { id: "srv1", name: "Tools", enabled: true, command: "synthetic", args: [] },
    ]);
    vi.mocked(api.mcpListTools).mockResolvedValue([
      { name: "echo", description: "Echo input", input_schema: { type: "object", properties: {} } },
    ]);

    const t1 = {
      ...createChatThread(1, "click-thread", "Existing thread"),
      messages: [
        { role: "user" as const, content: "Hi" },
        { role: "assistant" as const, content: "Hello" },
      ],
    };
    saveChatWorkspace({ activeThreadId: "click-thread", threads: [t1] });
    renderChat();

    const composer = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Chat message" });
    composer.focus();

    // Clicking `/new` completes it in the composer without resetting the existing conversation.
    fireEvent.change(composer, { target: { value: "/n" } });
    const newOption = screen.getByRole("option", { name: "/new" });
    fireEvent.mouseDown(newOption);
    fireEvent.click(newOption);
    expect(composer).toHaveValue("/new");
    expect(composer).toHaveFocus();
    expect(screen.getByRole("heading", { name: "Existing thread" })).toBeInTheDocument();

    // Clicking `/compact` fills `/compact ` with trailing space ready for optional focus text without calling chatStream.
    fireEvent.change(composer, { target: { value: "/com" } });
    const compactOption = screen.getByRole("option", { name: "/compact" });
    fireEvent.click(compactOption);
    expect(composer).toHaveValue("/compact ");
    expect(composer.selectionStart).toBe("/compact ".length);
    expect(api.chatStream).not.toHaveBeenCalled();

    // Clicking `/mcp` completes `/mcp` without opening the MCP picker until Enter is pressed.
    fireEvent.change(composer, { target: { value: "/m" } });
    fireEvent.click(screen.getByRole("option", { name: "/mcp" }));
    expect(composer).toHaveValue("/mcp");
    expect(screen.queryByRole("listbox", { name: "MCP tools" })).not.toBeInTheDocument();
    expect(api.mcpListServers).not.toHaveBeenCalled();

    // Pressing Enter executes the completed `/mcp` command, and clicking an item inside the MCP picker toggles it immediately.
    fireEvent.keyDown(composer, { key: "Enter" });
    const mcpList = await screen.findByRole("listbox", { name: "MCP tools" });
    const echoOpt = await within(mcpList).findByRole("option", { name: "Tools · echo" });
    expect(echoOpt).toHaveAttribute("aria-selected", "true");
    fireEvent.click(echoOpt);
    expect(echoOpt).toHaveAttribute("aria-selected", "false");
    fireEvent.click(echoOpt);
    expect(echoOpt).toHaveAttribute("aria-selected", "true");
  });
});
