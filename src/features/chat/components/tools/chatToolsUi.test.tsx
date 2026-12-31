import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatToolActivity } from "@/shared/api/types/conversations";
import { I18nProvider } from "@/shared/i18n/i18n";
import type { PausedToolCheckpoint, PendingToolCall } from "../../lib/send/chatSendTypes";
import ChatToolApprovalCard from "./ChatToolApprovalCard";
import ChatToolCheckpointCard from "./ChatToolCheckpointCard";
import ChatToolActivityList, { formatToolDuration } from "./ChatToolActivityList";
import ChatAddMenu from "./ChatAddMenu";
import ChatWebSettingsDialog from "./ChatWebSettingsDialog";
import { useChatWebSettings, type ChatWebState } from "../../hooks/tools/useChatWebSettings";
import * as chatToolsApi from "@/shared/api/chatTools";

vi.mock("@/shared/api/transport", () => ({ isNativeRuntimeAvailable: () => true, invoke: vi.fn() }));
vi.mock("@/shared/api/openTargets", () => ({ openPath: vi.fn(async () => undefined), revealPath: vi.fn(async () => undefined) }));
vi.mock("@/shared/api/chatTools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/shared/api/chatTools")>();
  return {
    ...actual,
    chatWebSettings: vi.fn(),
    chatWebSetKey: vi.fn(),
    chatWebUpdateSettings: vi.fn(),
    chatWebClearKey: vi.fn(),
  };
});

const ct = (key: string) => ({ mcpApprovalRequired: "MCP approval required", approveTool: "Approve once", rejectTool: "Reject" })[key] ?? key;

function builtin(toolName: string, argumentsValue: Record<string, unknown>, outside = false): PendingToolCall {
  return {
    kind: "builtin", toolName, argumentsValue,
    call: { id: "call-1", type: "function", function: { name: toolName, arguments: JSON.stringify(argumentsValue) } },
    request: { access: toolName === "aiolm_run_command" ? "execute" : "write", path: "C:\\work\\a.txt", outside, exists: true, mode: "ask" },
  };
}

const makeWebState = (over: Partial<ChatWebState["settings"] & object> = {}): ChatWebState => ({
  settings: { enabled: false, provider: null, keys: [], ...over }, busy: false, error: null,
  update: vi.fn(async () => true), save: vi.fn(async () => true), clearKey: vi.fn(async () => true),
  acknowledgeRemoved: vi.fn(async () => true),
});

describe("ChatAddMenu automatic skills", () => {
  it("shows the saved state and switches it", () => {
    const onToggle = vi.fn();
    render(<ChatAddMenu locale="ko" attach={{ label: "파일 첨부", disabled: false, onAttach: () => {} }} skills={{ on: true, onToggle }} />);
    fireEvent.click(screen.getByRole("button", { name: "파일·도구 추가" }));
    const item = screen.getByRole("menuitemcheckbox", { name: "스킬 자동 사용" });
    expect(item).toHaveAttribute("aria-checked", "true");
    fireEvent.click(item);
    expect(onToggle).toHaveBeenCalledWith(false);
    // Flipping a switch leaves the menu open for the next one.
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });

  it("shows a chip while automatic skills are on that turns them off, and hides it when off or omitted", () => {
    const onToggle = vi.fn();
    const attach = { label: "파일 첨부", disabled: false, onAttach: () => {} };
    const view = render(<ChatAddMenu locale="ko" attach={attach} skills={{ on: true, onToggle }} />);
    const chip = screen.getByRole("button", { name: "스킬 자동 사용 끄기" });
    expect(chip).toHaveTextContent("스킬 자동 사용");
    fireEvent.click(chip);
    expect(onToggle).toHaveBeenCalledWith(false);

    view.rerender(<ChatAddMenu locale="ko" attach={attach} skills={{ on: false, onToggle }} />);
    expect(screen.queryByRole("button", { name: "스킬 자동 사용 끄기" })).toBeNull();

    view.rerender(<ChatAddMenu locale="ko" attach={attach} />);
    expect(screen.queryByRole("button", { name: "스킬 자동 사용 끄기" })).toBeNull();
  });

  it("shows both automatic skills and web access chips in order when both are on", () => {
    const onToggle = vi.fn();
    const state = makeWebState({ enabled: true });
    render(<ChatAddMenu locale="en" attach={{ label: "Attach file", disabled: false, onAttach: vi.fn() }} web={state} skills={{ on: true, onToggle }} />);
    const skillsChip = screen.getByRole("button", { name: "Turn off automatic skills" });
    const webChip = screen.getByRole("button", { name: "Turn off web access" });
    expect(skillsChip).toHaveTextContent("Automatic skills");
    expect(webChip).toHaveTextContent("Web access");
    expect(skillsChip.compareDocumentPosition(webChip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(skillsChip);
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(false);
    expect(state.update).not.toHaveBeenCalled();

    fireEvent.click(webChip);
    expect(state.update).toHaveBeenCalledExactlyOnceWith({ enabled: false });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

describe("ChatToolApprovalCard", () => {
  it("shows an edit as a line diff and flags a path outside the work folder", () => {
    render(<ChatToolApprovalCard pending={builtin("aiolm_edit_file", { path: "a.txt", old_string: "let a = 1;", new_string: "const a = 1;" }, true)} locale="en" ct={ct} onApprove={() => {}} onReject={() => {}} />);
    expect(screen.getByText("Outside the work folder")).toBeInTheDocument();
    const change = screen.getByRole("region", { name: "Change" });
    expect(change.querySelector(".is-removed")?.textContent).toContain("let a = 1;");
    expect(change.querySelector(".is-added")?.textContent).toContain("const a = 1;");
  });

  it("shows the command and the folder it runs in", () => {
    render(<ChatToolApprovalCard pending={builtin("aiolm_run_command", { command: "npm test" })} locale="en" ct={ct} onApprove={() => {}} onReject={() => {}} />);
    expect(screen.getByRole("region", { name: "Command" })).toHaveTextContent("npm test");
    expect(screen.getByText("C:\\work\\a.txt")).toBeInTheDocument();
    expect(screen.queryByText("Outside the work folder")).toBeNull();
  });

  it("offers to keep allowing what the call implies and says how long it lasts", () => {
    const onApprove = vi.fn();
    const pending = builtin("aiolm_run_command", { command: "npx -y pkg search a" });
    if (pending.kind !== "builtin") throw new Error("expected a built-in call");
    pending.request.keep = { kind: "command", prefix: "npx -y pkg", exact: false };
    render(<ChatToolApprovalCard pending={pending} locale="en" ct={ct} onApprove={onApprove} onReject={() => {}} />);
    const keep = screen.getByRole("button", { name: "Allow for this chat" });
    expect(keep).toHaveAccessibleDescription("Allow for this chat covers “npx -y pkg …” commands in the work folder. It ends when the chat is deleted or AioLM closes.");
    fireEvent.click(keep);
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }));
    expect(onApprove.mock.calls).toEqual([[true], []]);
  });

  it("rejects with an instruction typed on the card, sent by Enter but never mid-composition", () => {
    const onReject = vi.fn();
    const onRejectWithInstruction = vi.fn();
    render(<ChatToolApprovalCard pending={builtin("aiolm_run_command", { command: "rm -rf build" })} locale="en" ct={ct}
      onApprove={() => {}} onReject={onReject} onRejectWithInstruction={onRejectWithInstruction} />);
    fireEvent.click(screen.getByRole("button", { name: "Reject and instruct" }));
    const field = screen.getByRole("textbox", { name: "What to do instead" });
    expect(field).toHaveFocus();
    expect(screen.getByRole("button", { name: "Reject and send" })).toBeDisabled();

    fireEvent.change(field, { target: { value: "List the files first" } });
    const press = (init: { keyCode?: number; isComposing?: boolean; shiftKey?: boolean } = {}) => {
      fireEvent.keyDown(field, { key: "Enter", ...init });
      fireEvent.keyUp(field, { key: "Enter" });
    };
    press({ keyCode: 229 });
    press({ isComposing: true });
    press({ shiftKey: true });
    expect(onRejectWithInstruction).not.toHaveBeenCalled();

    press();
    expect(onRejectWithInstruction).toHaveBeenCalledWith("List the files first");
    expect(onReject).not.toHaveBeenCalled();
  });

  it("closes the instruction on Escape and offers it only when a message can be sent", () => {
    const { rerender } = render(<ChatToolApprovalCard pending={builtin("aiolm_run_command", { command: "npm test" })} locale="en" ct={ct}
      onApprove={() => {}} onReject={() => {}} onRejectWithInstruction={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Reject and instruct" }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "What to do instead" }), { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "What to do instead" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reject and instruct" })).toBeInTheDocument();

    rerender(<ChatToolApprovalCard pending={builtin("aiolm_run_command", { command: "npm test" })} locale="en" ct={ct} onApprove={() => {}} onReject={() => {}} />);
    expect(screen.queryByRole("button", { name: "Reject and instruct" })).not.toBeInTheDocument();
  });

  it("offers no keep button when nothing can be kept", () => {
    render(<ChatToolApprovalCard pending={builtin("aiolm_write_file", { path: "a.txt", content: "x" })} locale="ko" ct={ct} onApprove={() => {}} onReject={() => {}} />);
    expect(screen.queryByRole("button", { name: "이 대화에서 계속 허용" })).toBeNull();
  });

  it("keeps the MCP card as it was", () => {
    const onApprove = vi.fn();
    render(<ChatToolApprovalCard pending={{ serverId: "s", serverName: "Catalog", toolName: "lookup", argumentsValue: { q: 1 }, call: { id: "c", type: "function", function: { name: "lookup", arguments: "{}" } } }}
      locale="en" ct={ct} onApprove={onApprove} onReject={() => {}} />);
    expect(screen.getByText("MCP approval required")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Approve once" }));
    expect(onApprove).toHaveBeenCalledOnce();
  });
});

describe("ChatToolActivityList", () => {
  const rows: ChatToolActivity[] = [
    { id: "a", name: "aiolm_write_file", source: "builtin", summary: "out.txt", status: "done", durationMs: 1500, files: ["C:\\work\\out.txt"], output: "Created" },
    { id: "b", name: "aiolm_run_command", source: "builtin", summary: "npm test", status: "failed", exitCode: 1, error: "boom" },
  ];

  it("folds a finished turn into one line that opens the steps", () => {
    render(<ChatToolActivityList tools={rows} locale="en" />);
    const summary = screen.getByRole("button", { name: /2 steps/ });
    expect(summary).toHaveTextContent("1.5s");
    expect(summary).toHaveTextContent("1 failed");
    expect(screen.queryByText("Write file")).toBeNull();
    fireEvent.click(summary);
    expect(screen.getByText("Write file")).toBeInTheDocument();
  });

  it("keeps the steps open while the turn runs and opens a step's files and output", () => {
    render(<ChatToolActivityList tools={rows} locale="en" active />);
    expect(screen.getByText("Write file")).toBeInTheDocument();
    expect(screen.getByText("1.5s")).toBeInTheDocument();
    expect(screen.getByText("exit 1")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^C:\\work\\out\.txt$/ })).toBeInTheDocument();
    expect(screen.getByLabelText("Output")).toHaveTextContent("Created");
  });

  it("formats durations for a glance", () => {
    expect([formatToolDuration(240), formatToolDuration(3_200), formatToolDuration(42_000), formatToolDuration(125_000)])
      .toEqual(["240ms", "3.2s", "42s", "2m 5s"]);
  });

  it("renders per-row reasoning before the tool step and keeps finished work with reasoning open when expandReasoning is on", () => {
    const withReasoning: ChatToolActivity[] = [
      { id: "w1", name: "aiolm_web_search", source: "web", summary: "weather", status: "done", reasoning: "Need current forecast." },
    ];
    const { rerender } = render(<ChatToolActivityList tools={withReasoning} locale="en" />);
    expect(screen.queryByText("Need current forecast.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /1 steps/ }));
    expect(screen.getByText("Need current forecast.")).toBeInTheDocument();

    rerender(<ChatToolActivityList tools={withReasoning} locale="en" expandReasoning />);
    const toggle = screen.getByRole("button", { name: /1 steps/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const reasoningEl = screen.getByText("Need current forecast.");
    expect(reasoningEl).toBeVisible();
    const summaryEl = screen.getByText("Web search");
    expect(Boolean(reasoningEl.compareDocumentPosition(summaryEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Need current forecast.")).toBeNull();
  });
});

describe("ChatAddMenu", () => {
  const web = makeWebState;
  const attach = () => ({ label: "Attach file", disabled: false, onAttach: vi.fn() });
  const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Add files and tools" }));

  it("attaches a file and turns web access on from the + menu", () => {
    const state = web();
    const files = attach();
    render(<ChatAddMenu locale="en" attach={files} web={state} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach file" }));
    expect(files.onAttach).toHaveBeenCalled();
    openMenu();
    const toggle = screen.getByRole("menuitemcheckbox", { name: "Web access" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(state.update).toHaveBeenCalledWith({ enabled: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // Nothing shows that web access is on until it is.
    expect(screen.queryByRole("button", { name: "Turn off web access" })).toBeNull();
  });

  it("shows a chip while web access is on that turns it off", () => {
    const state = web({ enabled: true });
    render(<ChatAddMenu locale="en" attach={attach()} web={state} />);
    const chip = screen.getByRole("button", { name: "Turn off web access" });
    expect(chip).toHaveTextContent("Web access");
    fireEvent.click(chip);
    expect(state.update).toHaveBeenCalledWith({ enabled: false });
  });

  it("offers only attaching where web access is unavailable", () => {
    render(<ChatAddMenu locale="en" attach={attach()} />);
    openMenu();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Attach file"]);
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
  });

  const openSettings = (state: ChatWebState) => {
    const view = render(<ChatAddMenu locale="en" attach={attach()} web={state} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Web access settings/ }));
    return view;
  };

  it("puts the settings under web access and names the provider only once it can search", () => {
    const items = (state: ChatWebState) => {
      const view = render(<ChatAddMenu locale="en" attach={attach()} web={state} />);
      openMenu();
      expect(screen.getByRole("menuitem", { name: /Web access settings/ })).toHaveClass("is-nested");
      const names = Array.from(screen.getByRole("menu").querySelectorAll('[role^="menuitem"]')).map((item) => item.textContent);
      view.unmount();
      return names.slice(names.indexOf("Web access"));
    };
    expect(items(web({ provider: "tavily", keys: ["tavily"] }))).toEqual(["Web access", "Web access settingsTavily"]);
    expect(items(web({ provider: "tavily" }))).toEqual(["Web access", "Web access settingsPage reading only"]);
    expect(items(web())).toEqual(["Web access", "Web access settingsPage reading only"]);
  });

  it("offers only providers with an official API, each with tags, a sentence and a link to its plans", () => {
    openSettings(web());
    const dialog = screen.getByRole("dialog", { name: "Web access settings" });
    expect(dialog).toHaveTextContent("the model can read web pages without any setup");
    expect(screen.getAllByRole("radio").map((radio) => (radio as HTMLInputElement).value)).toEqual(["brave", "tavily"]);
    const brave = screen.getByRole("radio", { name: /Brave Search/ });
    expect(brave).toHaveAccessibleDescription(/own web index/);
    expect(brave.closest("label")).toHaveTextContent("API key");
    const tavily = screen.getByRole("radio", { name: /Tavily/ });
    expect(tavily.closest("label")).toHaveTextContent("Used for AI training");
    expect(tavily).toHaveAccessibleDescription(/search terms and results are used to train AI models/);
    const pricing = screen.getByRole("link", { name: "Brave Search: Pricing and sign-up (opens in your browser)" });
    expect(pricing).toHaveAttribute("href", "https://brave.com/search/api/");
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("starts with no provider chosen, on the first one, and asks for a key once one is", () => {
    openSettings(web());
    for (const radio of screen.getAllByRole("radio")) expect(radio).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /Brave Search/ })).toHaveFocus();
    expect(screen.queryByLabelText("API key")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: /Tavily/ }));
    expect(screen.getByLabelText("API key")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("says a saved search service is gone until its settings have been seen", () => {
    const state = web({ enabled: true, removedProvider: "duckduckgo" });
    const menu = (current: ChatWebState) => <I18nProvider initialLocale="en"><ChatAddMenu locale="en" attach={attach()} web={current} /></I18nProvider>;
    const view = render(menu(state));
    expect(screen.getByRole("status")).toHaveTextContent("DuckDuckGo search is no longer available");
    fireEvent.click(within(screen.getByRole("status")).getByRole("button", { name: "Web access settings" }));
    expect(screen.getByRole("dialog", { name: "Web access settings" })).toHaveTextContent("DuckDuckGo search is no longer available");
    expect(state.acknowledgeRemoved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(state.acknowledgeRemoved).toHaveBeenCalledOnce();
    view.rerender(menu(web({ enabled: true })));
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it("saves a new key with the provider and never shows a saved key", async () => {
    const state = web({ provider: "brave" });
    const { rerender } = openSettings(state);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "synthetic-key" } });
    fireEvent.click(save);
    expect(state.save).toHaveBeenCalledWith({ provider: "brave", key: "synthetic-key" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = web({ provider: "brave", keys: ["brave"] });
    rerender(<ChatAddMenu locale="en" attach={attach()} web={saved} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Web access settings/ }));
    expect(screen.queryByLabelText("API key")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(saved.clearKey).toHaveBeenCalledWith("brave");
  });

  it("keeps a provider change until Save applies it, reusing the key saved for it", async () => {
    const state = web({ provider: "brave", keys: ["brave", "tavily"] });
    openSettings(state);
    fireEvent.click(screen.getByRole("radio", { name: /Tavily/ }));
    expect(state.update).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(state.save).toHaveBeenCalledWith({ provider: "tavily", key: undefined });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("stays open with the error when saving fails", async () => {
    const state = web();
    vi.mocked(state.save).mockResolvedValueOnce(false);
    openSettings(state);
    fireEvent.click(screen.getByRole("radio", { name: /Tavily/ }));
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "synthetic-key" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(state.save).toHaveBeenCalled());
    expect(screen.getByRole("dialog", { name: "Web access settings" })).toBeInTheDocument();
  });

  it("closes from the x at the top without saving and has no footer close button", () => {
    const state = web();
    openSettings(state);
    fireEvent.click(screen.getByRole("radio", { name: /Tavily/ }));
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Close" }).closest("header")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(state.save).not.toHaveBeenCalled();
    expect(state.update).not.toHaveBeenCalled();
  });

  it("clears stale web errors when opening and closing ChatWebSettingsDialog", () => {
    const clearError = vi.fn();
    const state = { ...web(), error: "stale error", clearError };
    const view = render(<ChatWebSettingsDialog locale="en" web={state} onClose={vi.fn()} />);
    expect(clearError).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(clearError).toHaveBeenCalledTimes(2);
  });

  it("ignores concurrent web settings updates while busy and keeps enabled returned from chatWebSetKey", async () => {
    const initial = { enabled: false, provider: null, keys: [] };
    vi.mocked(chatToolsApi.chatWebSettings).mockResolvedValue(initial);
    let resolveUpdate!: (next: chatToolsApi.ChatWebSettings) => void;
    vi.mocked(chatToolsApi.chatWebUpdateSettings).mockImplementationOnce(() => new Promise((resolve) => { resolveUpdate = resolve; }));

    const { result } = renderHook(() => useChatWebSettings(true));
    await waitFor(() => expect(result.current.settings).toEqual(initial));

    let first!: Promise<boolean>;
    let second!: Promise<boolean>;
    act(() => {
      first = result.current.update({ enabled: true });
      second = result.current.update({ enabled: false });
    });
    expect(await second).toBe(false);
    expect(chatToolsApi.chatWebUpdateSettings).toHaveBeenCalledTimes(1);

    await act(async () => { resolveUpdate({ ...initial, enabled: true }); });
    expect(await first).toBe(true);

    vi.mocked(chatToolsApi.chatWebSetKey).mockResolvedValueOnce({ enabled: false, provider: "brave", keys: ["brave"] });
    vi.mocked(chatToolsApi.chatWebUpdateSettings).mockResolvedValueOnce({ enabled: false, provider: "brave", keys: ["brave"] });
    await act(async () => { await result.current.save({ provider: "brave", key: "synthetic-key" }); });
    expect(chatToolsApi.chatWebUpdateSettings).toHaveBeenLastCalledWith(false, "brave");
  });
});

describe("ChatToolCheckpointCard", () => {
  it("renders round-limit controls with Continue primary and Summarize secondary", () => {
    const onContinue = vi.fn();
    const onWrapUp = vi.fn();
    const onDismiss = vi.fn();
    const checkpoint: PausedToolCheckpoint = { reason: "round_limit", roundsCompleted: 25, continueRounds: 25 };

    render(<ChatToolCheckpointCard checkpoint={checkpoint} locale="en" onContinue={onContinue} onWrapUp={onWrapUp} onDismiss={onDismiss} />);

    expect(screen.getByText("Paused after 25 tool rounds")).toBeInTheDocument();
    const cont = screen.getByRole("button", { name: "Continue (+25)" });
    const wrap = screen.getByRole("button", { name: "Summarize & finish" });
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(cont).toHaveClass("app-button--primary");
    expect(wrap).toHaveClass("app-button--secondary");

    fireEvent.click(cont);
    fireEvent.click(wrap);
    fireEvent.click(stop);
    expect(onContinue).toHaveBeenCalledOnce();
    expect(onWrapUp).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it("renders loop-detection controls with Summarize primary and shows localized detail", () => {
    const onContinue = vi.fn();
    const onWrapUp = vi.fn();
    const checkpoint: PausedToolCheckpoint = {
      reason: "loop_detected",
      roundsCompleted: 8,
      continueRounds: 50,
      loopKind: "repeated_failure",
      loopCount: 3,
      toolName: "aiolm_web_fetch",
      detail: "HTTP 503",
    };

    render(<ChatToolCheckpointCard checkpoint={checkpoint} locale="ko" onContinue={onContinue} onWrapUp={onWrapUp} onDismiss={vi.fn()} />);

    expect(screen.getByText("반복 루프가 감지되어 일시 정지했습니다")).toBeInTheDocument();
    expect(screen.getByText("페이지 읽기 호출이 같은 오류로 3회 연속 실패했습니다.")).toBeInTheDocument();
    expect(screen.getByText("HTTP 503")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "여기까지 정리" })).toHaveClass("app-button--primary");
    fireEvent.click(screen.getByRole("button", { name: "무시하고 계속" }));
    expect(onContinue).toHaveBeenCalledOnce();
  });
});
