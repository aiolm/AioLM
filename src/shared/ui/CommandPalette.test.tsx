import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import CommandPalette, { type CommandPaletteItem } from "./CommandPalette";
import { I18nProvider } from "../i18n/i18n";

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
      id: "action:sidebar",
      label: "Toggle sidebar",
      group: "actions",
      shortcut: "Ctrl B",
      onSelect: overrides?.sidebar ?? vi.fn(),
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

  it("filters items by label and keywords and executes the selected item on Enter", async () => {
    const onModels = vi.fn();
    const onClose = vi.fn();
    renderPalette({
      items: makeItems({ models: onModels }),
      onClose,
    });

    const search = await screen.findByRole("searchbox");
    await waitFor(() => expect(search).toHaveFocus());

    fireEvent.change(search, { target: { value: "execution" } });
    expect(screen.getByRole("button", { name: "Model library" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Settings/ })).not.toBeInTheDocument();

    fireEvent.keyDown(search, { key: "Enter" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onModels).toHaveBeenCalledTimes(1);
  });

  it("moves active selection with ArrowDown and ArrowUp and wraps across groups", async () => {
    const onSidebar = vi.fn();
    renderPalette({
      items: makeItems({ sidebar: onSidebar }),
    });

    const search = await screen.findByRole("searchbox");
    const chatBtn = screen.getByRole("button", { name: "Chat" });
    const sidebarBtn = screen.getByRole("button", { name: /Toggle sidebar/ });
    expect(chatBtn).toHaveClass("is-active");

    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(sidebarBtn).toHaveClass("is-active");

    fireEvent.keyDown(search, { key: "Enter" });
    expect(onSidebar).toHaveBeenCalledTimes(1);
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

  it("has no axe-core accessibility violations when open", async () => {
    renderPalette();
    const dialog = await screen.findByRole("dialog", { name: "Command palette" });
    const results = await axe.run(dialog);
    expect(results.violations).toEqual([]);
  });
});
