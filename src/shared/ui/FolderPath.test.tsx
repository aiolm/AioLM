import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import FolderPath from "./FolderPath";

describe("FolderPath", () => {
  it("shows the whole configured folder under its label without an editable field", () => {
    const raw = String.raw`\\?\C:\synthetic\a-long-models-folder\nested\deeper\library`;
    const shown = String.raw`C:\synthetic\a-long-models-folder\nested\deeper\library`;
    render(<FolderPath label="Models directory" path={raw} empty="Loading" />);
    const folder = screen.getByRole("group", { name: "Models directory" });
    expect(within(folder).getByText(shown)).toHaveAttribute("title", shown);
    expect(folder.textContent).not.toContain("\\\\?\\");
    expect(within(folder).queryByRole("textbox")).toBeNull();
    expect(folder.querySelector("input, textarea, [contenteditable]")).toBeNull();
  });

  it("names the pending state until a folder is known", () => {
    render(<FolderPath label="Destination" path={null} empty="Loading" />);
    expect(screen.getByRole("group", { name: "Destination" })).toHaveTextContent("Loading");
  });

  it("treats whitespace-only paths as empty instead of showing an empty mono span", () => {
    render(<FolderPath label="Destination" path="   " empty="Not set" />);
    const group = screen.getByRole("group", { name: "Destination" });
    expect(group).toHaveTextContent("Not set");
    expect(within(group).getByText("Not set")).toHaveAttribute("title", "Not set");
  });
});
