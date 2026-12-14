import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { openPath } from "@/shared/api/openTargets";
import ChatStatusBar from "./ChatStatusBar";
import type { ChatWorkspaceState } from "../../hooks/tools/useChatWorkspace";

vi.mock("@/shared/api/openTargets", () => ({ openPath: vi.fn(async () => undefined) }));

const workspace = (over: Partial<ChatWorkspaceState> = {}): ChatWorkspaceState => ({
  info: { projectId: "p-site", path: "C:\\work\\site", name: "site", mode: "ask" }, busy: false, error: null,
  setMode: vi.fn(async () => undefined), refresh: vi.fn(), clearError: vi.fn(), ...over,
});

describe("ChatStatusBar", () => {
  it("opens the project folder and changes the access mode", () => {
    const state = workspace();
    render(<ChatStatusBar locale="en" workspace={state} />);
    fireEvent.click(screen.getByRole("button", { name: "site" }));
    expect(openPath).toHaveBeenCalledWith("C:\\work\\site");
    fireEvent.click(screen.getByRole("button", { name: /Approvals/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Full access/ }));
    expect(state.setMode).toHaveBeenCalledWith("full");
  });

  it("marks full access and says when raising it was declined", () => {
    const state = workspace({ info: { projectId: "p", path: "C:\\work\\site", name: "site", mode: "full" }, error: "declined" });
    render(<ChatStatusBar locale="en" workspace={state} />);
    expect(screen.getByRole("button", { name: /Approvals/ }).className).toContain("is-full");
    expect(screen.getByText(/declined|kept/i)).toBeInTheDocument();
  });

  it("shows nothing for a plain chat, which has no folder", () => {
    const { container } = render(<ChatStatusBar locale="en" workspace={workspace({ info: null })} />);
    expect(container).toBeEmptyDOMElement();
  });
});
