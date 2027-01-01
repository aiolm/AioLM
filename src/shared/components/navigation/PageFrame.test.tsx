import { useRef, useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import PageFrame, { SectionNavigationContext, usePageFrame, type SectionNavigation } from "./PageFrame";

const items = [{ id: "library", label: "My models", detail: 7 }, { id: "find", label: "Find", narrowOnly: true }];

function Page({ title }: { title: string }) {
  const frame = usePageFrame();
  return <PageFrame frame={frame} title={title} side={frame.wide && <p>Folder</p>}><p>Body</p></PageFrame>;
}

/** Two mounted pages of one destination, as the app shell keeps them. */
function Pages({ extra }: { extra?: SectionNavigation["extra"] }) {
  const [current, setCurrent] = useState("library");
  const focusTarget = useRef<string | null>(null);
  return items.map(({ id, label }) => (
    <section key={id} hidden={current !== id} aria-label={label}>
      <SectionNavigationContext value={{
        title: "Models", label: "Models sections", items, current: id, focusTarget, extra,
        onSelect: (next) => { focusTarget.current = next; setCurrent(next); },
      }}><Page title={label} /></SectionNavigationContext>
    </section>
  ));
}

const pageWidth = (width: number) => vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);

describe("PageFrame", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("is a plain heading on a page without sections", () => {
    render(<Page title="Settings" />);
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  });

  it("marks the current section and hands the focus to its button on the page it opens", () => {
    render(<Pages />);
    expect(screen.getByRole("heading", { level: 1, name: "Models: My models" })).toBeVisible();
    const library = screen.getByRole("button", { name: "My models" });
    expect(library).toHaveAttribute("aria-current", "page");
    expect(library).toHaveAccessibleDescription("7");
    // Nothing takes the focus until a section is chosen.
    expect(document.body).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    const chosen = screen.getByRole("button", { name: "Find" });
    expect(chosen).toHaveAttribute("aria-current", "page");
    expect(chosen).toHaveFocus();
  });

  it("keeps the list beside the body only where the page has room for both", () => {
    pageWidth(719);
    const narrow = render(<Pages extra={<p>Servers</p>} />);
    expect(screen.queryByText("Folder")).not.toBeInTheDocument();
    expect(screen.queryByText("Servers")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Find" })).toBeVisible();
    narrow.unmount();
    pageWidth(720);
    render(<Pages extra={<p>Servers</p>} />);
    expect(screen.getAllByText("Folder")[0]).toBeVisible();
    expect(screen.getAllByText("Servers")[0]).toBeVisible();
    // What the rest of the list shows is not listed twice.
    expect(screen.queryByRole("button", { name: "Find" })).not.toBeInTheDocument();
  });
});
