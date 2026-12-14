import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatToolActivity } from "@/shared/api/types/conversations";
import type { PendingToolCall } from "../../lib/send/chatSendTypes";
import ChatToolApprovalCard from "./ChatToolApprovalCard";
import ChatToolActivityList, { formatToolDuration } from "./ChatToolActivityList";
import ChatAddMenu from "./ChatAddMenu";
import type { ChatWebState } from "../../hooks/tools/useChatWebSettings";

vi.mock("@/shared/api/transport", () => ({ isNativeRuntimeAvailable: () => true, invoke: vi.fn() }));
vi.mock("@/shared/api/openTargets", () => ({ openPath: vi.fn(async () => undefined), revealPath: vi.fn(async () => undefined) }));

const ct = (key: string) => ({ mcpApprovalRequired: "MCP approval required", approveTool: "Approve once", rejectTool: "Reject" })[key] ?? key;

function builtin(toolName: string, argumentsValue: Record<string, unknown>, outside = false): PendingToolCall {
  return {
    kind: "builtin", toolName, argumentsValue,
    call: { id: "call-1", type: "function", function: { name: toolName, arguments: JSON.stringify(argumentsValue) } },
    request: { access: toolName === "aiolm_run_command" ? "execute" : "write", path: "C:\\work\\a.txt", outside, exists: true, mode: "ask" },
  };
}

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
});

describe("ChatAddMenu", () => {
  const web = (over: Partial<ChatWebState["settings"] & object> = {}): ChatWebState => ({
    settings: { enabled: false, provider: "duckduckgo", searxngUrl: null, keys: [], ...over }, busy: false, error: null,
    update: vi.fn(async () => true), save: vi.fn(async () => true), clearKey: vi.fn(async () => true),
  });
  const attach = () => ({ label: "Attach file", disabled: false, onAttach: vi.fn() });
  const openMenu = () => fireEvent.click(screen.getByRole("button", { name: "Add files and tools" }));

  it("attaches a file and turns web search on from the + menu", () => {
    const state = web();
    const files = attach();
    render(<ChatAddMenu locale="en" attach={files} web={state} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Attach file" }));
    expect(files.onAttach).toHaveBeenCalled();
    openMenu();
    const toggle = screen.getByRole("menuitemcheckbox", { name: "Web search" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(state.update).toHaveBeenCalledWith({ enabled: true });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    // Nothing shows that search is on until it is.
    expect(screen.queryByRole("button", { name: "Turn off web search" })).toBeNull();
  });

  it("shows a chip while web search is on that turns it off", () => {
    const state = web({ enabled: true });
    render(<ChatAddMenu locale="en" attach={attach()} web={state} />);
    const chip = screen.getByRole("button", { name: "Turn off web search" });
    expect(chip).toHaveTextContent("Web search");
    fireEvent.click(chip);
    expect(state.update).toHaveBeenCalledWith({ enabled: false });
  });

  it("offers only attaching where web search is unavailable", () => {
    render(<ChatAddMenu locale="en" attach={attach()} />);
    openMenu();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Attach file"]);
    expect(screen.queryByRole("menuitemcheckbox")).toBeNull();
  });

  const openSettings = (state: ChatWebState) => {
    const view = render(<ChatAddMenu locale="en" attach={attach()} web={state} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Web search settings/ }));
    return view;
  };

  it("puts the search settings under web search and names the provider in use", () => {
    render(<ChatAddMenu locale="en" attach={attach()} web={web({ provider: "tavily" })} />);
    openMenu();
    const names = Array.from(screen.getByRole("menu").querySelectorAll('[role^="menuitem"]')).map((item) => item.textContent);
    expect(names.indexOf("Web search settingsTavily")).toBe(names.indexOf("Web search") + 1);
    expect(screen.getByRole("menuitem", { name: /Web search settings/ })).toHaveClass("is-nested");
  });

  it("describes every provider with tags, a sentence and a link to its own page", () => {
    openSettings(web());
    const dialog = screen.getByRole("dialog", { name: "Web search settings" });
    expect(dialog).toHaveTextContent("When web search is on in the + menu");
    const brave = screen.getByRole("radio", { name: /Brave Search/ });
    expect(brave).toHaveAccessibleDescription(/own web index/);
    expect(brave.closest("label")).toHaveTextContent("API key");
    const pricing = screen.getByRole("link", { name: "Brave Search: Pricing and sign-up (opens in your browser)" });
    expect(pricing).toHaveAttribute("href", "https://brave.com/search/api/");
    expect(screen.getByRole("link", { name: /^DuckDuckGo: Learn more/ })).toHaveAttribute("href", "https://duckduckgo.com/privacy");
    expect(screen.getAllByRole("link")).toHaveLength(4);
  });

  it("saves a new key with the provider and never shows a saved key", async () => {
    const state = web({ provider: "brave" });
    const { rerender } = openSettings(state);
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "synthetic-key" } });
    fireEvent.click(save);
    expect(state.save).toHaveBeenCalledWith({ provider: "brave", searxngUrl: null, key: "synthetic-key" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = web({ provider: "brave", keys: ["brave"] });
    rerender(<ChatAddMenu locale="en" attach={attach()} web={saved} />);
    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /^Web search settings/ }));
    expect(screen.queryByLabelText("API key")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove key" }));
    expect(saved.clearKey).toHaveBeenCalledWith("brave");
  });

  it("keeps provider and address changes until Save applies them together", async () => {
    const state = web();
    openSettings(state);
    fireEvent.click(screen.getByRole("radio", { name: /SearXNG/ }));
    fireEvent.change(screen.getByLabelText("SearXNG address"), { target: { value: " https://search.example/ " } });
    expect(state.update).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(state.save).toHaveBeenCalledWith({ provider: "searxng", searxngUrl: "https://search.example/", key: undefined });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("stays open with the error when saving fails", async () => {
    const state = web();
    vi.mocked(state.save).mockResolvedValueOnce(false);
    openSettings(state);
    fireEvent.click(screen.getByRole("radio", { name: /Tavily/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(state.save).toHaveBeenCalled());
    expect(screen.getByRole("dialog", { name: "Web search settings" })).toBeInTheDocument();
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
});
