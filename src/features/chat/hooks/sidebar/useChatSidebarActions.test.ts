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

  it("prepares and confirms bulk delete for plain and project chats with pinned/archived counts", () => {
    const plainNormal: ChatThread = { ...thread, id: "p-normal", projectId: undefined };
    const plainPinned: ChatThread = { ...thread, id: "p-pinned", projectId: undefined, pinned: true };
    const plainArchived: ChatThread = { ...thread, id: "p-archived", projectId: undefined, pinned: true, archived: true };
    const projNormal: ChatThread = { ...thread, id: "r-normal", projectId: project.id };
    const projArchived: ChatThread = { ...thread, id: "r-archived", projectId: project.id, archived: true };
    const all = [plainNormal, plainPinned, plainArchived, projNormal, projArchived];

    const onDeleteThreads = vi.fn<(predicate: (thread: ChatThread) => boolean) => boolean>(() => true);
    let allowIdle = true;
    const { result } = renderHook(() => useChatSidebarActions({
      locale: "en",
      fallbackTitle: "New conversation",
      threads: all,
      liveMessages: () => null,
      projects: makeProjects(),
      onSelect: vi.fn(),
      onDelete: vi.fn(),
      onUpdateThread: vi.fn(),
      canDeleteThreads: () => allowIdle,
      onDeleteThreads,
      onReleaseProject: vi.fn(() => true),
      onNewChat: vi.fn(),
      notify: vi.fn(),
      fail: vi.fn(),
    }));

    expect(result.current.canDeletePlainChats).toBe(true);
    act(() => result.current.onDeleteAllPlainChats());
    expect(result.current.bulkDelete).toEqual({ kind: "plain", count: 3, pinned: 1, archived: 1 });

    act(() => result.current.confirmBulkDelete());
    expect(result.current.bulkDelete).toBeNull();
    expect(onDeleteThreads).toHaveBeenCalledTimes(1);
    const plainPredicate = onDeleteThreads.mock.calls[0]![0];
    expect(all.filter(plainPredicate).map((item) => item.id)).toEqual(["p-normal", "p-pinned", "p-archived"]);

    onDeleteThreads.mockClear();
    allowIdle = false;
    act(() => result.current.projectActions.onDeleteAllChats(project));
    expect(result.current.bulkDelete).toBeNull();

    allowIdle = true;
    act(() => result.current.projectActions.onDeleteAllChats(project));
    expect(result.current.bulkDelete).toEqual({ kind: "project", project, count: 2, pinned: 0, archived: 1 });

    act(() => result.current.confirmBulkDelete());
    expect(result.current.bulkDelete).toBeNull();
    expect(onDeleteThreads).toHaveBeenCalledTimes(1);
    const projectPredicate = onDeleteThreads.mock.calls[0]![0];
    expect(all.filter(projectPredicate).map((item) => item.id)).toEqual(["r-normal", "r-archived"]);
  });

  it("withholds project-linked threads from plain bulk delete while projects are loading", () => {
    const onlyProjectThread: ChatThread = { ...thread, id: "proj-only", projectId: project.id };
    const { result } = renderHook(() => useChatSidebarActions({
      locale: "en",
      fallbackTitle: "New conversation",
      threads: [onlyProjectThread],
      liveMessages: () => null,
      projects: { ...makeProjects(), projects: null },
      knownProjectIds: null,
      onSelect: vi.fn(),
      onDelete: vi.fn(),
      onUpdateThread: vi.fn(),
      onDeleteThreads: vi.fn(() => true),
      onReleaseProject: vi.fn(() => true),
      onNewChat: vi.fn(),
      notify: vi.fn(),
      fail: vi.fn(),
    }));

    expect(result.current.canDeletePlainChats).toBe(false);
    act(() => result.current.onDeleteAllPlainChats());
    expect(result.current.bulkDelete).toBeNull();
  });
});
