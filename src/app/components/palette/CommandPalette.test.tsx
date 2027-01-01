import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import CommandPalette, { type CommandPaletteItem } from "./CommandPalette";
import { I18nProvider } from "@/shared/i18n/i18n";

function makeItems(overrides?: Partial<Record<string, () => void>>): CommandPaletteItem[] {
  return [
    {
      id: "view:chat",
      label: "Chat",
      group: "views",
      keywords: "workspace conversation",
      current: true,
      onSelect: overrides?.chat ?? vi.fn(),
    },
    {
      id: "view:models",
      label: "Model library",
      group: "views",
      keywords: "models execution",
      onSelect: overrides?.models ?? vi.fn(),
    },
    {
      id: "view:settings",
      label: "Settings",
      group: "views",
      keywords: "preferences",
      shortcut: "Ctrl ,",
      onSelect: overrides?.settings ?? vi.fn(),
    },
    {
      id: "action:new-chat",
      label: "New chat",
      group: "actions",
      shortcut: "Ctrl N",
      onSelect: overrides?.newChat ?? vi.fn(),
    },
    {
      id: "setting:reduce-motion",
      label: "Reduce motion",
      group: "settings",
      subtitle: "Appearance · Off",
      keywords: "animation transitions",
      searchOnly: true,
      onSelect: overrides?.reduceMotion ?? vi.fn(),
    },
    {
      id: "engine:llama.cpp",
      label: "llama.cpp",
      group: "engines",
      subtitle: "llama-server · CUDA · Active",
      keywords: "runtime engine gguf",
      searchOnly: true,
      onSelect: overrides?.llama ?? vi.fn(),
    },
    {
      id: "chat:thread-1",
      label: "Qwen debugging session",
      group: "chats",
      subtitle: "4 messages",
      keywords: "thread prompt",
      searchOnly: true,
      onSelect: overrides?.thread1 ?? vi.fn(),
    },
  ];
}

function renderPalette(props?: {
  open?: boolean;
  items?: CommandPaletteItem[];
  onClose?: () => void;
}) {
  const onClose = props?.onClose ?? vi.fn();
  const items = props?.items ?? makeItems();
  const open = props?.open ?? true;
  return {
    onClose,
    items,
    ...render(
      <I18nProvider initialLocale="en">
        <CommandPalette open={open} items={items} onClose={onClose} />
      </I18nProvider>,
    ),
  };
}

describe("CommandPalette", () => {
  it("stays empty when closed so closed navigation labels are not duplicated", () => {
    renderPalette({ open: false });
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
  });

  it("hides searchOnly items until a query is entered", async () => {
    renderPalette();
    const search = await screen.findByRole("searchbox");
    expect(screen.getByRole("button", { name: "Chat" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Reduce motion/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /llama\.cpp/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Qwen debugging session/ })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "motion" } });
    expect(screen.getByRole("button", { name: /Reduce motion.*Appearance · Off/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Chat" })).not.toBeInTheDocument();
  });

  it("filters items by multi-token label, subtitle, and keywords and ranks exact matches first", async () => {
    const onModels = vi.fn();
    const onReduceMotion = vi.fn();
    const onSettings = vi.fn();
    const onClose = vi.fn();
    const { rerender } = renderPalette({
      items: makeItems({ models: onModels, reduceMotion: onReduceMotion, settings: onSettings }),
      onClose,
    });

    const search = await screen.findByRole("searchbox");
    await waitFor(() => expect(search).toHaveFocus());

    fireEvent.change(search, { target: { value: "execution" } });
    expect(screen.getByRole("button", { name: "Model library" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Settings/ })).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "appearance motion" } });
    expect(screen.getByRole("button", { name: /Reduce motion/ })).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "settings" } });
    const buttons = screen.getAllByRole("button").filter((btn) => btn.textContent !== "Esc");
    expect(buttons[0]).toHaveTextContent("Settings");

    fireEvent.keyDown(search, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSettings).toHaveBeenCalledTimes(1);

    rerender(
      <I18nProvider initialLocale="en">
        <CommandPalette open={false} items={makeItems()} onClose={onClose} />
      </I18nProvider>,
    );
  });

  it("finds commands however the query is spaced", async () => {
    const onLoad = vi.fn();
    renderPalette({ items: [
      ...makeItems(),
      { id: "session-load:work", label: "세션 로드: 작업용", group: "actions", subtitle: "llama.cpp · Mini-Chat", searchOnly: true, onSelect: onLoad },
    ] });
    const search = await screen.findByRole("searchbox");
    for (const query of ["세션로드", "세션 로드", "세 션로드 작업"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole("button", { name: /세션 로드: 작업용/ })).toBeInTheDocument();
    }
    fireEvent.change(search, { target: { value: "newchat" } });
    expect(screen.getByRole("button", { name: /New chat/ })).toBeInTheDocument();
    // The label and its subtitle are separate fields; joining their edges is not a match.
    fireEvent.change(search, { target: { value: "작업용llama" } });
    expect(screen.queryByRole("button", { name: /세션 로드: 작업용/ })).not.toBeInTheDocument();
  });

  it("does not select a command while an input method is confirming Enter", async () => {
    const onSelect = vi.fn();
    const { onClose } = renderPalette({ items: makeItems({ newChat: onSelect }) });
    const search = await screen.findByRole("searchbox");
    fireEvent.keyDown(search, { key: "Enter", keyCode: 229, isComposing: true });
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.compositionStart(search);
    fireEvent.compositionEnd(search, { data: "채팅" });
    fireEvent.keyDown(search, { key: "Enter", keyCode: 13, isComposing: false });
    fireEvent.keyUp(search, { key: "Enter", keyCode: 13 });
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Enter", keyCode: 13 });
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it("does not join separate keywords into a false match", async () => {
    renderPalette({
      items: [
        ...makeItems(),
        { id: "bench", label: "Benchmark", group: "views", keywords: "tok/s latency", onSelect: vi.fn() },
      ],
    });
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "slate" } });
    expect(screen.queryByRole("button", { name: "Benchmark" })).not.toBeInTheDocument();
  });

  it("moves active selection with ArrowDown and ArrowUp and wraps across groups", async () => {
    const onSettings = vi.fn();
    renderPalette({
      items: makeItems({ settings: onSettings }),
    });

    const search = await screen.findByRole("searchbox");
    // Actions are listed before the pages.
    expect(screen.getByRole("button", { name: /New chat/ })).toHaveClass("is-active");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(screen.getByRole("button", { name: "Chat" })).toHaveClass("is-active");

    fireEvent.keyDown(search, { key: "ArrowUp" });
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(screen.getByRole("button", { name: /Settings/ })).toHaveClass("is-active");

    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSettings).toHaveBeenCalledTimes(1);
  });

  it("shows empty state message when no command matches", async () => {
    renderPalette();
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "zzzz-no-match" } });
    expect(screen.getByText("No matching commands.")).toBeInTheDocument();
  });

  it("closes on Escape cancel and backdrop click", async () => {
    const onClose = vi.fn();
    renderPalette({ onClose });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });

    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("has no axe-core accessibility violations with multiple searchable groups open", async () => {
    renderPalette();
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "a" } });
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const results = await axe.run(dialog);
    expect(results.violations).toEqual([]);
  });
});
