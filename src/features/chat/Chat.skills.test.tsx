import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import ChatPanel from "./Chat";
import { I18nProvider } from "@/shared/i18n/i18n";
import * as api from "@/shared/api/index";
import { getChatPersonalization, readSkill, type ChatSkill } from "@/shared/api/personalization";
import { isNativeRuntimeAvailable } from "@/shared/api/transport";
import { createTestStore } from "@/testing/appStore";
import { defined } from "@/testing/assertDefined";
import type { AppStore } from "@/shared/state/store";
import { resetPersonalizationWarningDismissalForTests } from "./lib/context/personalizationWarningDismissal";

vi.mock("@/shared/state/modelSettingsContext", async (importOriginal) => ({ ...await importOriginal<typeof import("@/shared/state/modelSettingsContext")>(), useModelSettings: vi.fn(() => null) }));
vi.mock("@/shared/api/index", () => ({
  pickAttachment: vi.fn(),
  readDocumentText: vi.fn(),
  embedText: vi.fn(),
  chatStream: vi.fn(),
  serverActivity: vi.fn(async () => undefined),
  mcpListServers: vi.fn(),
  mcpListTools: vi.fn(),
  mcpCallTool: vi.fn(),
  sessionList: vi.fn(async () => []),
  sessionStart: vi.fn(),
  normalizeSessionList: vi.fn((value: unknown): unknown[] => Array.isArray(value) ? value : []),
}));
vi.mock("@/shared/api/personalization", () => ({
  getChatPersonalization: vi.fn(),
  readSkill: vi.fn(),
  PERSONALIZATION_CHANGED_EVENT: "aiolm-personalization-changed",
}));
// The chat reads its native web search setting and the conversation's work
// folder when it opens; web search stays off and no folder is chosen here.
vi.mock("@/shared/api/transport", () => ({
  isNativeRuntimeAvailable: vi.fn(() => true),
  invoke: vi.fn(async (command: string) => command === "chat_web_settings"
    ? { enabled: false, provider: "duckduckgo", searxngUrl: null, keys: [] }
    : command === "chat_workspace_trusted" ? [] : null),
}));

const streamMock = vi.mocked(api.chatStream);
const loadMock = vi.mocked(getChatPersonalization);
const readMock = vi.mocked(readSkill);
const nativeMock = vi.mocked(isNativeRuntimeAvailable);

const pdf: ChatSkill = { id: "aiolm:pdf", name: "pdf", description: "Work with PDF files", source: "aiolm", path: "synthetic/pdf" };
const review: ChatSkill = { id: "agents:review", name: "review", description: "Review code changes", source: "agents", path: "synthetic/review" };

function renderPanel() {
  const base = createTestStore();
  const store = { ...base, status: { state: "running", url: "http://127.0.0.1:8080", api_key: "test-key", model: "model.gguf" } } as AppStore;
  return render(createElement(I18nProvider, { initialLocale: "en", children: createElement(ChatPanel, { store }) }));
}

function answers(text: string) {
  streamMock.mockImplementationOnce(async (_url, _key, _model, _messages, _sampling, onDelta) => {
    onDelta({ content: text });
    return text;
  });
}

function openSkillsView() {
  const textarea = screen.getByLabelText("Chat message");
  textarea.focus();
  fireEvent.change(textarea, { target: { value: "/skills" } });
  fireEvent.keyDown(textarea, { key: "Enter" });
  return { textarea, list: screen.getByRole("listbox", { name: "Skills" }) };
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  resetPersonalizationWarningDismissalForTests();
  nativeMock.mockReturnValue(true);
  loadMock.mockResolvedValue({ instructions: [], skills: [pdf, review], warnings: [], skill_warnings: [] });
  readMock.mockImplementation(async (id) => ({ skill: [pdf, review].find((skill) => skill.id === id)!, content: `BODY-OF-${id}` }));
});

describe("chat /skills picker", () => {
  it("explains that skills need the desktop app instead of showing an empty success in the browser", async () => {
    nativeMock.mockReturnValue(false);
    renderPanel();
    await screen.findByRole("log", { name: "Conversation" });
    const { list } = openSkillsView();
    const palette = list.closest(".chat-cli-palette") as HTMLElement;
    expect(within(palette).getByText("Local instructions and skills are available only in the desktop app.")).toBeInTheDocument();
    expect(within(palette).queryByRole("button")).not.toBeInTheDocument();
    expect(loadMock).not.toHaveBeenCalled();
  });

  it("keeps focus in composer while filtering and toggling skills via /skills, ignores $, and clears the selection after one send", async () => {
    renderPanel();
    await screen.findByRole("log", { name: "Conversation" });

    // Typing `$` in composer does not open any skill popup or touch local personalization.
    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "Check $rev" } });
    expect(screen.queryByRole("listbox", { name: "Skills" })).not.toBeInTheDocument();

    // `/skills` keeps focus in textarea, filters by typing, toggles via Enter/Tab, and closes with Esc.
    const { list } = openSkillsView();
    expect(textarea).toHaveFocus();
    await within(list).findByRole("option", { name: "review" });
    fireEvent.change(textarea, { target: { value: "code" } });
    expect(within(list).queryByRole("option", { name: "pdf" })).not.toBeInTheDocument();
    expect(within(list).getByRole("option", { name: "review" })).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Enter" });
    const chips = screen.getByRole("group", { name: "Selected skills" });
    expect(within(chips).getByText("review")).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(textarea).toHaveFocus();
    expect(textarea).toHaveValue("");
    expect(streamMock).not.toHaveBeenCalled();

    answers("Reviewed");
    fireEvent.change(textarea, { target: { value: "Use $nope please" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Reviewed", { exact: true });
    // Read through the conversation, so a project skill would be found too.
    expect(readMock.mock.calls).toEqual([["agents:review", expect.any(String)]]);
    const content = defined(defined(streamMock.mock.calls[0])[3][0]).content;
    expect(typeof content).toBe("string");
    if (typeof content !== "string") throw new Error("Expected text content");
    expect(content.split("BODY-OF-agents:review").length - 1).toBe(1);
    expect(screen.queryByRole("group", { name: "Selected skills" })).not.toBeInTheDocument();
  });

  it("lets a skill warning that returns on every refresh and send be dismissed until it changes", async () => {
    const skipped = "Skill skipped: synthetic/huge/SKILL.md is larger than 64 KiB.";
    loadMock.mockResolvedValue({ instructions: [], skills: [pdf], warnings: [], skill_warnings: [skipped] });
    renderPanel();
    await screen.findByRole("log", { name: "Conversation" });
    const { textarea, list } = openSkillsView();
    const palette = list.closest(".chat-cli-palette") as HTMLElement;
    expect(await within(palette).findByText(`Local instructions: ${skipped}`)).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Escape" });

    answers("Done");
    fireEvent.change(textarea, { target: { value: "Hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await screen.findByText("Done", { exact: true });
    expect(screen.getByText(`Local instructions: ${skipped}`)).toBeInTheDocument();

    const second = openSkillsView();
    const secondPalette = second.list.closest(".chat-cli-palette") as HTMLElement;
    await waitFor(() => expect(within(secondPalette).queryByText("Loading skills…")).not.toBeInTheDocument());
    expect(screen.getAllByText(`Local instructions: ${skipped}`)).toHaveLength(2);

    // Dismissing the composer banner hides the same warning list across both composer and `/skills`.
    const bannerDismiss = within(screen.getByLabelText("Context warning")).getByRole("button", { name: "Dismiss" });
    fireEvent.click(bannerDismiss);
    expect(screen.queryByText(`Local instructions: ${skipped}`)).not.toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Escape" });

    // Reopening `/skills` refreshes; finding the same problem stays quiet.
    const callsBefore = loadMock.mock.calls.length;
    const reopened = openSkillsView();
    const reopenedPalette = reopened.list.closest(".chat-cli-palette") as HTMLElement;
    await waitFor(() => expect(loadMock.mock.calls.length).toBe(callsBefore + 1));
    await waitFor(() => expect(within(reopenedPalette).queryByText("Loading skills…")).not.toBeInTheDocument());
    expect(screen.queryByText(`Local instructions: ${skipped}`)).not.toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: "Escape" });

    // A different problem is news and shows again.
    const unreadable = "Skill skipped: synthetic/pdf2/SKILL.md is not UTF-8 text.";
    loadMock.mockResolvedValue({ instructions: [], skills: [pdf], warnings: [], skill_warnings: [unreadable] });
    const updated = openSkillsView();
    const updatedPalette = updated.list.closest(".chat-cli-palette") as HTMLElement;
    expect(await within(updatedPalette).findByText(`Local instructions: ${unreadable}`)).toBeInTheDocument();
  });

  it("keeps the draft and selection when a selected skill is no longer available", async () => {
    renderPanel();
    await screen.findByRole("log", { name: "Conversation" });
    const { textarea, list } = openSkillsView();
    await within(list).findByRole("option", { name: "pdf" });
    fireEvent.keyDown(textarea, { key: " " });
    fireEvent.keyDown(textarea, { key: "Escape" });
    loadMock.mockResolvedValueOnce({ instructions: [], skills: [review], warnings: [], skill_warnings: [] });
    fireEvent.change(textarea, { target: { value: "Use pdf please" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(await screen.findByText(/A selected skill is no longer available: aiolm:pdf/)).toBeInTheDocument();
    expect(streamMock).not.toHaveBeenCalled();
    expect(textarea).toHaveValue("Use pdf please");
    expect(within(screen.getByRole("group", { name: "Selected skills" })).getByText("pdf")).toBeInTheDocument();
  });

  it("never sends while an IME composition is confirming with Enter", async () => {
    renderPanel();
    await screen.findByRole("log", { name: "Conversation" });
    const textarea = screen.getByLabelText("Chat message");
    fireEvent.change(textarea, { target: { value: "한글" } });
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    await act(async () => { await Promise.resolve(); });
    expect(loadMock).not.toHaveBeenCalled();
    expect(streamMock).not.toHaveBeenCalled();
  });

  it("reloads the catalog when personalization changes and ignores a late stale response", async () => {
    renderPanel();
    await screen.findByRole("log", { name: "Conversation" });
    const { list } = openSkillsView();
    const palette = list.closest(".chat-cli-palette") as HTMLElement;
    await within(list).findByRole("option", { name: "review" });

    let resolveStale!: (value: Awaited<ReturnType<typeof getChatPersonalization>>) => void;
    loadMock.mockReturnValueOnce(new Promise((resolve) => { resolveStale = resolve; }));
    loadMock.mockResolvedValueOnce({ instructions: [], skills: [pdf], warnings: [], skill_warnings: ["agents/skills/bad: unreadable"] });
    const changed = () => window.dispatchEvent(new CustomEvent("aiolm-personalization-changed", { detail: { source: "agents" } }));
    await act(changed);
    await act(changed);
    await waitFor(() => expect(within(list).queryByRole("option", { name: "review" })).not.toBeInTheDocument());
    expect(within(palette).getByText(/unreadable/)).toBeInTheDocument();
    await act(async () => { resolveStale({ instructions: [], skills: [], warnings: [], skill_warnings: [] }); });
    expect(within(list).getByRole("option", { name: "pdf" })).toBeInTheDocument();
  });
});
