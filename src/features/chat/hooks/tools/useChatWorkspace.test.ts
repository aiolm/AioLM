import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatWorkspaceInfo, chatWorkspaceSetMode } from "@/shared/api/chatTools";
import { IpcError } from "@/shared/api/ipcError";
import { useChatWorkspace } from "./useChatWorkspace";

vi.mock("@/shared/api/chatTools", () => ({
  CHAT_PROJECTS_CHANGED_EVENT: "aiolm-chat-projects-changed",
  chatWorkspaceInfo: vi.fn(), chatWorkspaceSetMode: vi.fn(), chatProjectSetInstructions: vi.fn(),
}));

const site = { projectId: "p-site", path: "C:\\work\\site", name: "site", mode: "ask" as const, instructions: false, projectFiles: { instructionsFile: null, skills: 0 } };

beforeEach(() => {
  vi.mocked(chatWorkspaceInfo).mockReset().mockResolvedValue(site);
  vi.mocked(chatWorkspaceSetMode).mockReset();
});

describe("useChatWorkspace", () => {
  it("asks nothing natively for a plain chat or while disabled", () => {
    renderHook(() => useChatWorkspace("t", true));
    renderHook(() => useChatWorkspace("t", false, "p-site"));
    expect(chatWorkspaceInfo).not.toHaveBeenCalled();
  });

  it("reads the project folder of a conversation in a project", async () => {
    const { result } = renderHook(() => useChatWorkspace("t", true, "p-site"));
    await waitFor(() => expect(result.current.info).toEqual(site));
    expect(chatWorkspaceInfo).toHaveBeenCalledWith("t");
  });

  it("changes the mode and reports a declined raise as declined", async () => {
    const { result } = renderHook(() => useChatWorkspace("t", true, "p-site"));
    await waitFor(() => expect(result.current.info).not.toBeNull());
    vi.mocked(chatWorkspaceSetMode).mockResolvedValueOnce({ ...site, mode: "workspace" });
    await act(async () => { await result.current.setMode("workspace"); });
    expect(result.current.info?.mode).toBe("workspace");
    vi.mocked(chatWorkspaceSetMode).mockRejectedValueOnce(new IpcError("denied", "declined"));
    await act(async () => { await result.current.setMode("full"); });
    expect(result.current.error).toBe("declined");
    expect(result.current.loadError).toBeNull();
    expect(result.current.info?.mode).toBe("workspace");
  });

  it("forgets the previous conversation's folder when switching", async () => {
    let thread = "a";
    let project: string | undefined = "p-site";
    const { result, rerender } = renderHook(() => useChatWorkspace(thread, true, project));
    await waitFor(() => expect(result.current.info).toEqual(site));
    thread = "b";
    project = undefined;
    rerender();
    expect(result.current.info).toBeNull();
  });

  it("tracks ready and loadError across plain, clean null, resolved, and rejected project folder loads", async () => {
    const plain = renderHook(() => useChatWorkspace("plain", true));
    expect(plain.result.current.ready).toBe(true);
    expect(plain.result.current.loadError).toBeNull();
    const disabled = renderHook(() => useChatWorkspace("t", false, "p-site"));
    expect(disabled.result.current.ready).toBe(true);
    expect(disabled.result.current.loadError).toBeNull();

    let resolveInfo!: (value: typeof site | null) => void;
    let rejectInfo!: (error: Error) => void;
    vi.mocked(chatWorkspaceInfo).mockReturnValueOnce(new Promise((resolve) => { resolveInfo = resolve; }));
    const { result } = renderHook(() => useChatWorkspace("proj-thread", true, "p-site"));
    expect(result.current.ready).toBe(false);
    expect(result.current.info).toBeNull();
    expect(result.current.loadError).toBeNull();

    await act(async () => { resolveInfo(site); });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.info).toEqual(site);
    expect(result.current.loadError).toBeNull();
    expect(result.current.error).toBeNull();

    vi.mocked(chatWorkspaceInfo).mockResolvedValueOnce(null);
    act(() => { result.current.refresh(); });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.info).toBeNull();
    expect(result.current.loadError).toBeNull();
    expect(result.current.error).toBeNull();

    vi.mocked(chatWorkspaceInfo).mockReturnValueOnce(new Promise((_resolve, reject) => { rejectInfo = reject; }));
    act(() => { result.current.refresh(); });
    expect(result.current.ready).toBe(false);
    expect(result.current.info).toBeNull();
    expect(result.current.loadError).toBeNull();

    await act(async () => { rejectInfo(new Error("Synthetic load failure")); });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.info).toBeNull();
    expect(result.current.loadError).toBe("Synthetic load failure");
    expect(result.current.error).toBeNull();

    vi.mocked(chatWorkspaceInfo).mockResolvedValueOnce(site);
    act(() => { result.current.refresh(); });
    await waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.info).toEqual(site);
    expect(result.current.loadError).toBeNull();
  });
});
