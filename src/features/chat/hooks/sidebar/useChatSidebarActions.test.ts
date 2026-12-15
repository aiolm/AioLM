import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ChatProject } from "@/shared/api/chatTools";
import type { ChatThread } from "@/shared/api/types/conversations";
import type { ChatProjectsState } from "./useChatProjects";
import { useChatSidebarActions } from "./useChatSidebarActions";

const project: ChatProject = {
  id: "proj-1",
  name: "repo",
  path: "C:\\work\\repo",
  exists: true,
  defaultMode: "ask",
  instructions: false,
};

const thread: ChatThread = {
  id: "t-1",
  projectId: project.id,
  title: "Busy thread",
  systemPrompt: "",
  createdAt: 1,
  updatedAt: 1,
  messages: [{ role: "user", content: "Working" }],
};

function makeProjects(remove = vi.fn(async () => true)): ChatProjectsState {
  return {
    projects: [project],
    error: null,
    add: vi.fn(async () => null),
    rename: vi.fn(async () => true),
    setDefaultMode: vi.fn(async () => undefined),
    setInstructions: vi.fn(async () => undefined),
    remove,
    reorder: vi.fn(async () => undefined),
    refresh: vi.fn(),
    clearError: vi.fn(),
  };
}

describe("useChatSidebarActions", () => {
  it("refuses project removal before deleting natively while a project thread is busy", async () => {
    let idle = false;
    const remove = vi.fn(async () => true);
    const onReleaseProject = vi.fn(() => true);
    const { result } = renderHook(() => useChatSidebarActions({
      locale: "en",
      fallbackTitle: "New conversation",
      threads: [thread],
      liveMessages: () => null,
      projects: makeProjects(remove),
      onSelect: vi.fn(),
      onDelete: vi.fn(),
      onUpdateThread: vi.fn(),
      canReleaseProject: () => idle,
      onReleaseProject,
      onNewChat: vi.fn(),
      notify: vi.fn(),
      fail: vi.fn(),
    }));

    act(() => result.current.projectActions.onRemove(project));
    expect(result.current.removal).toBeNull();
    expect(remove).not.toHaveBeenCalled();

    // Even if a dialog opens while idle, starting work before confirmation still aborts removal.
    idle = true;
    act(() => result.current.projectActions.onRemove(project));
    expect(result.current.removal).toEqual({ project, count: 1, deleteThreads: false });

    idle = false;
    await act(async () => { await result.current.confirmRemoval(); });
    expect(result.current.removal).toBeNull();
    expect(remove).not.toHaveBeenCalled();
    expect(onReleaseProject).not.toHaveBeenCalled();
  });
});
