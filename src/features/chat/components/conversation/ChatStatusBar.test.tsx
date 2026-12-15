import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { openPath } from "@/shared/api/openTargets";
import ChatStatusBar from "./ChatStatusBar";
import type { ChatWorkspaceState } from "../../hooks/tools/useChatWorkspace";

vi.mock("@/shared/api/openTargets", () => ({ openPath: vi.fn(async () => undefined) }));

const workspace = (over: Partial<ChatWorkspaceState> = {}): ChatWorkspaceState => ({
  info: { projectId: "p-site", path: "C:\\work\\site", name: "site", mode: "ask", instructions: false, projectFiles: { instructionsFile: null, skills: 0 } }, busy: false, error: null,
  setMode: vi.fn(async () => undefined), setInstructions: vi.fn(async () => undefined), refresh: vi.fn(), clearError: vi.fn(), ...over,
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
    const state = workspace({ info: { projectId: "p", path: "C:\\work\\site", name: "site", mode: "full", instructions: false, projectFiles: { instructionsFile: null, skills: 0 } }, error: "declined" });
    render(<ChatStatusBar locale="en" workspace={state} />);
    expect(screen.getByRole("button", { name: /Approvals/ }).className).toContain("is-full");
    expect(screen.getByText(/declined|kept/i)).toBeInTheDocument();
  });

  it("shows nothing for a plain chat, which has no folder", () => {
    const { container } = render(<ChatStatusBar locale="en" workspace={workspace({ info: null })} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("ChatStatusBar folder instructions", () => {
  const files = (instructionsFile: string | null, skills: number) => ({ instructionsFile, skills });

  it("stays hidden while the folder offers nothing and it is off", () => {
    render(<ChatStatusBar locale="en" workspace={workspace()} />);
    expect(screen.queryByRole("button", { name: /Folder instructions/ })).not.toBeInTheDocument();
  });

  it("names what the folder offers and turns it on from the menu", () => {
    const state = workspace({ info: { projectId: "p-site", path: "C:\\work\\site", name: "site", mode: "ask", instructions: false, projectFiles: files("AGENTS.md", 2) } });
    render(<ChatStatusBar locale="en" workspace={state} />);
    const trigger = screen.getByRole("button", { name: /Folder instructions: Off/ });
    expect(trigger.getAttribute("title")).toContain("AGENTS.md, 2 skill(s) from .agents/skills");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Use this folder's instructions and skills/ }));
    expect(state.setInstructions).toHaveBeenCalledWith(true);
  });

  it("can still be turned off after the folder's files are gone", () => {
    const state = workspace({ info: { projectId: "p-site", path: "C:\\work\\site", name: "site", mode: "ask", instructions: true, projectFiles: files(null, 0) } });
    render(<ChatStatusBar locale="en" workspace={state} />);
    const trigger = screen.getByRole("button", { name: /Folder instructions: On/ });
    expect(trigger.className).toContain("is-on");
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /Use this folder's instructions and skills/ }));
    expect(state.setInstructions).toHaveBeenCalledWith(false);
  });
});
