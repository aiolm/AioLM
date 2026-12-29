import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { ChatThread, ChatWorkspace } from "@/shared/api/types/conversations";
import { clearChatWorkspace, loadChatWorkspaceAsync, saveChatWorkspaceAsync } from "../../lib/history/chatHistory";
import { createChatThread } from "../../lib/history/chatWorkspace";
import { chatWorkspaceForget, chatWorkspaceUse, type ChatWorkspaceInfo } from "@/shared/api/chatTools";
import { removeDocumentVectorsForPaths } from "../../lib/context/documentIndex";
import { isNativeRuntimeAvailable } from "@/shared/api/transport";
import { useChatThreads, type ChatThreadLive } from "./useChatThreads";
import { defined } from "@/testing/assertDefined";

const thread = (id: string, title: string, updatedAt: number): ChatThread => ({
  id, title, systemPrompt: "", createdAt: updatedAt, updatedAt,
  messages: [{ role: "user", content: `${title} question` }],
});
const workspace: ChatWorkspace = {
  activeThreadId: "older",
  threads: [thread("older", "Recipes", 1), thread("newer", "Release notes", 2)],
};

vi.mock("@/shared/api/chatTools", () => ({
  chatWorkspaceForget: vi.fn(async () => undefined),
  chatWorkspaceUse: vi.fn(async () => undefined),
}));
vi.mock("@/shared/api/conversations", () => ({
  conversationsLoad: vi.fn(async () => ({ threads: [], warnings: [] })),
  conversationsImport: vi.fn(async () => 0),
  conversationsClear: vi.fn(async () => undefined),
  conversationSave: vi.fn(async () => undefined),
  conversationDelete: vi.fn(async () => undefined),
}));
vi.mock("@/shared/api/transport", () => ({
  isNativeRuntimeAvailable: vi.fn(() => false),
}));
vi.mock("../../lib/context/documentIndex", () => ({
  removeDocumentVectorsForPaths: vi.fn(async () => 0),
}));
vi.mock("../../lib/history/chatHistory", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../lib/history/chatHistory")>(),
  loadChatWorkspace: () => workspace,
  loadChatWorkspaceAsync: vi.fn(async () => workspace),
  saveChatWorkspaceAsync: vi.fn(async () => "local"),
}));

const live = (entries: Array<[string, ChatThreadLive]>) => () => new Map(entries);
const answering = (messages: ChatThreadLive["messages"] = null): ChatThreadLive => ({ state: "generating", keepAlive: true, messages });

describe("useChatThreads", () => {
  beforeEach(() => {
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue(workspace);
    vi.mocked(saveChatWorkspaceAsync).mockReset().mockResolvedValue("local");
    vi.mocked(isNativeRuntimeAvailable).mockReset().mockReturnValue(false);
    vi.mocked(chatWorkspaceForget).mockReset().mockResolvedValue(undefined);
    vi.mocked(chatWorkspaceUse).mockClear();
    vi.mocked(removeDocumentVectorsForPaths).mockReset().mockResolvedValue(0);
  });

  it("writes a settled turn into its own conversation while another one is being read", async () => {
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.selectThread(defined(workspace.threads[1])));
    const messages = [...defined(workspace.threads[0]).messages, { role: "assistant" as const, content: "Answer for the first conversation" }];
    act(() => result.current.commitMessages("older", messages));
    expect(result.current.workspace.activeThreadId).toBe("newer");
    expect(result.current.workspace.threads.find(item => item.id === "older")?.messages).toBe(messages);
    expect(result.current.workspace.threads.find(item => item.id === "newer")?.messages).toEqual(defined(workspace.threads[1]).messages);
  });

  it("marks a reply that settles off screen unread until its conversation is opened", async () => {
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.selectThread(defined(workspace.threads[1])));
    act(() => result.current.commitMessages("older", [...defined(workspace.threads[0]).messages, { role: "assistant", content: "Background answer" }]));
    // The conversation on screen settles read.
    act(() => result.current.commitMessages("newer", [...defined(workspace.threads[1]).messages, { role: "assistant", content: "Answer on screen" }]));
    expect(result.current.workspace.threads.find(item => item.id === "older")?.unread).toBe(true);
    expect(result.current.workspace.threads.find(item => item.id === "newer")?.unread).toBeUndefined();

    act(() => result.current.selectThread(defined(result.current.workspace.threads.find(item => item.id === "older"))));
    expect(result.current.workspace.threads.find(item => item.id === "older")?.unread).toBeUndefined();

    // Marked unread by hand while open, it stays so until the reader leaves and returns.
    act(() => result.current.updateThread("older", { unread: true }));
    expect(result.current.workspace.threads.find(item => item.id === "older")?.unread).toBe(true);
    act(() => result.current.updateThread("older", { unread: false }));
    expect(result.current.workspace.threads.find(item => item.id === "older")).not.toHaveProperty("unread");
  });

  it("names an automatically titled conversation after its first message when its turn is written back", async () => {
    const fresh = createChatThread(3, "fresh");
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({ activeThreadId: fresh.id, threads: [fresh] });
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.commitMessages(fresh.id, [{ role: "user", content: "Synthetic first question" }]));
    expect(defined(result.current.workspace.threads[0]).title).toBe("Synthetic first question");
  });

  it("keeps the default conversation title on commit when titleFromFirstMessage is disabled", async () => {
    const fresh = createChatThread(3, "fresh");
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({ activeThreadId: fresh.id, threads: [fresh] });
    const { result } = renderHook(() => useChatThreads({ titleFromFirstMessage: false }));
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.commitMessages(fresh.id, [{ role: "user", content: "Synthetic first question" }]));
    expect(defined(result.current.workspace.threads[0]).title).toBe("New conversation");
    expect(defined(result.current.workspace.threads[0]).titleSource).toBeUndefined();
  });

  it("keeps committed messages available and retries saving the current workspace", async () => {
    vi.mocked(saveChatWorkspaceAsync).mockResolvedValue("unavailable");
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });
    await act(async () => {
      result.current.commitMessages("older", [...defined(workspace.threads[0]).messages, { role: "assistant", content: "Unsaved synthetic reply" }]);
    });
    expect(result.current.saveFailed).toBe(true);
    vi.mocked(saveChatWorkspaceAsync).mockResolvedValue("native");
    await act(async () => { result.current.retrySave(); });
    expect(result.current.saveFailed).toBe(false);
    expect(defined(result.current.workspace.threads[0]).messages.at(-1)?.content).toBe("Unsaved synthetic reply");
  });

  it('hydrates an unchanged workspace without serializing the existing conversations', async () => {
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      const { result } = renderHook(() => useChatThreads());
      await act(async () => { await Promise.resolve(); });
      const historyReads = stringify.mock.calls.filter(([value]) => value === workspace || value === defined(workspace.threads[0]).messages);
      expect(historyReads).toHaveLength(0);
      expect(result.current.activeThread?.messages).toEqual(defined(workspace.threads[0]).messages);
    } finally {
      stringify.mockRestore();
    }
  });

  it('keeps the messages of every answering conversation when delayed history hydration finishes', async () => {
    let resolveHydration!: (stored: ChatWorkspace) => void;
    vi.mocked(loadChatWorkspaceAsync).mockReturnValue(new Promise(resolve => { resolveHydration = resolve; }));
    const olderReply = [...defined(workspace.threads[0]).messages, { role: 'assistant' as const, content: 'Reply in progress' }];
    const newerReply = [...defined(workspace.threads[1]).messages, { role: 'assistant' as const, content: 'Second reply in progress' }];
    const { result } = renderHook(() => useChatThreads({ liveThreads: live([['older', answering(olderReply)], ['newer', answering(newerReply)]]) }));
    act(() => result.current.selectThread(defined(workspace.threads[1])));
    await act(async () => { resolveHydration(workspace); });
    expect(result.current.workspace.activeThreadId).toBe('newer');
    expect(result.current.workspace.threads.find(item => item.id === 'older')?.messages).toEqual(olderReply);
    expect(result.current.workspace.threads.find(item => item.id === 'newer')?.messages).toEqual(newerReply);
  });

  it('retains a preparing conversation that is absent from the hydrated history', async () => {
    let resolveHydration!: (stored: ChatWorkspace) => void;
    vi.mocked(loadChatWorkspaceAsync).mockReturnValue(new Promise(resolve => { resolveHydration = resolve; }));
    const { result } = renderHook(() => useChatThreads({ liveThreads: live([['older', answering()]]) }));
    await act(async () => { resolveHydration({ activeThreadId: 'newer', threads: [defined(workspace.threads[1])] }); });
    expect(result.current.workspace.activeThreadId).toBe('older');
    expect(result.current.workspace.threads.find(item => item.id === 'older')?.messages).toEqual(defined(workspace.threads[0]).messages);
    expect(result.current.workspace.threads.find(item => item.id === 'newer')?.messages).toEqual(defined(workspace.threads[1]).messages);
  });

  it('keeps an untouched conversation that is taking its first turn when the reader moves on', async () => {
    const fresh = createChatThread(3, 'fresh');
    const idle = createChatThread(4, 'idle');
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({ activeThreadId: fresh.id, threads: [fresh, idle, ...workspace.threads] });
    const { result } = renderHook(() => useChatThreads({ liveThreads: live([[fresh.id, answering()]]) }));
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.selectThread(defined(workspace.threads[1])));
    expect(result.current.workspace.threads.map(item => item.id)).toEqual([fresh.id, 'older', 'newer']);
    // A new chat never reuses a conversation that is answering.
    act(() => result.current.newThread());
    expect(result.current.workspace.activeThreadId).not.toBe(fresh.id);
    expect(result.current.workspace.threads.some(item => item.id === fresh.id)).toBe(true);
  });

  it('lets each busy conversation refuse its own deletion or move while others change freely', async () => {
    const requireIdle = vi.fn((id: string) => id !== 'older');
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({
      activeThreadId: 'older',
      threads: workspace.threads.map(item => ({ ...item, projectId: 'project' })),
    });
    const { result } = renderHook(() => useChatThreads({ requireIdle }));
    await act(async () => { await Promise.resolve(); });
    act(() => result.current.performDeleteThread(defined(result.current.workspace.threads[0])));
    expect(result.current.workspace.threads).toHaveLength(2);
    let released = true;
    act(() => { released = result.current.releaseProject('project', false); });
    expect(released).toBe(false);
    expect(result.current.workspace.threads.every(item => item.projectId === 'project')).toBe(true);
    act(() => result.current.performDeleteThread(defined(result.current.workspace.threads[1])));
    expect(result.current.workspace.threads.map(item => item.id)).toEqual(['older']);
    expect(requireIdle).toHaveBeenCalledWith('older');
    expect(requireIdle).toHaveBeenCalledWith('newer');
  });

  it("keeps a searched thread list across renders that leave threads and query unchanged", async () => {
    const { result, rerender } = renderHook(() => useChatThreads({ requireIdle: () => true }));
    await act(async () => { await Promise.resolve(); });

    act(() => result.current.setThreadQuery("re"));
    const searched = result.current.visibleThreads;
    expect(searched.map((item) => item.id)).toEqual(["newer", "older"]);

    // A composer keystroke or streaming tick re-renders the panel with fresh callbacks.
    rerender();
    expect(result.current.visibleThreads).toBe(searched);

    act(() => result.current.setThreadQuery("recipes"));
    expect(result.current.visibleThreads.map((item) => item.id)).toEqual(["older"]);
  });

  it("reports whether a project can be released and forgets dropped pristine project threads natively", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    const projectDraft = { ...createChatThread(5, "proj-draft"), projectId: "proj-busy" };
    const plainDraft = createChatThread(4, "plain-draft");
    const busyOther = { ...thread("busy-thread", "Active work", 3), projectId: "proj-busy" };
    const idleProjectThread = { ...thread("idle-thread", "Idle work", 2), projectId: "proj-idle" };
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({
      activeThreadId: projectDraft.id,
      threads: [projectDraft, plainDraft, busyOther, idleProjectThread],
    });
    const requireIdle = vi.fn((id: string) => id !== busyOther.id);
    const { result } = renderHook(() => useChatThreads({ requireIdle }));
    await act(async () => { await Promise.resolve(); });

    expect(result.current.canReleaseProject("proj-busy")).toBe(false);
    expect(result.current.canReleaseProject("proj-idle")).toBe(true);

    // Switching away drops both pristine drafts, forgetting only the project-linked one natively.
    act(() => result.current.selectThread(idleProjectThread));
    expect(vi.mocked(chatWorkspaceForget)).toHaveBeenCalledExactlyOnceWith("proj-draft");
    expect(result.current.workspace.threads.some((item) => item.id === "proj-draft")).toBe(false);

    vi.mocked(chatWorkspaceForget).mockClear();
    const secondProjectDraft = { ...createChatThread(6, "proj-draft-2"), projectId: "proj-idle" };
    act(() => {
      result.current.newThread({ id: secondProjectDraft.id, projectId: "proj-idle" });
    });
    act(() => result.current.newThread());
    expect(vi.mocked(chatWorkspaceForget)).toHaveBeenCalledExactlyOnceWith("proj-draft-2");
  });

  it("branches without changing the source and links a project branch natively", async () => {
    const source: ChatThread = {
      ...thread("source", "Source", 1),
      projectId: "project",
      pinned: true,
      messages: [
        { role: "user", content: "Question" },
        {
          role: "assistant",
          content: "Answer",
          fileChanges: { turnId: "turn-1" },
          retry: { version: 1, unavailable: "too-large" },
        },
      ],
    };
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({ activeThreadId: source.id, threads: [source] });
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });

    let createdId = "";
    await act(async () => {
      createdId = await result.current.branchThread(source, 2) ?? "";
    });

    expect(createdId).not.toBe("");
    expect(chatWorkspaceUse).toHaveBeenCalledWith(createdId, "project");
    expect(chatWorkspaceForget).not.toHaveBeenCalledWith("source");
    expect(result.current.workspace.threads.find((item) => item.id === "source")).toEqual(source);
    const branch = result.current.workspace.threads.find((item) => item.id === createdId);
    expect(branch?.branchOf).toBe("source");
    expect(branch?.projectId).toBe("project");
    expect(branch?.pinned).toBeUndefined();
    expect(branch?.messages).toHaveLength(2);
    expect(branch?.messages[1]).not.toHaveProperty("fileChanges");
    expect(branch?.messages[1]).not.toHaveProperty("retry");
    expect(source.messages[1]?.fileChanges).toBeDefined();
    expect(source.messages[1]?.retry).toBeDefined();
  });

  it("refuses to branch or link natively while workspace clearing is in progress", async () => {
    const source: ChatThread = { ...thread("source", "Source", 1), projectId: "project" };
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({ activeThreadId: source.id, threads: [source] });
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });

    let releaseClear!: () => void;
    let clearing!: Promise<ChatWorkspace>;
    act(() => {
      clearing = clearChatWorkspace(() => new Promise<void>((resolve) => { releaseClear = resolve; }));
    });
    let createdId: string | null = "unexpected";
    await act(async () => {
      createdId = await result.current.branchThread(source);
    });
    expect(createdId).toBeNull();
    expect(chatWorkspaceUse).not.toHaveBeenCalled();
    expect(result.current.workspace.threads).toHaveLength(1);

    await act(async () => {
      releaseClear();
      await clearing;
    });
  });

  it("forgets a newly linked branch and does not resurrect it when clearing completes mid-branch", async () => {
    const source: ChatThread = { ...thread("source", "Source", 1), projectId: "project" };
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({ activeThreadId: source.id, threads: [source] });
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });

    let resolveLink!: () => void;
    const workspaceInfo: ChatWorkspaceInfo = {
      projectId: "project",
      path: "C:\\work\\project",
      name: "project",
      mode: "ask",
      instructions: false,
      projectFiles: { instructionsFile: null, skills: 0 },
    };
    vi.mocked(chatWorkspaceUse).mockImplementationOnce(() => new Promise<ChatWorkspaceInfo>((resolve) => {
      resolveLink = () => resolve(workspaceInfo);
    }));

    let branchPromise!: Promise<string | null>;
    await act(async () => {
      branchPromise = result.current.branchThread(source);
    });
    expect(chatWorkspaceUse).toHaveBeenCalledTimes(1);
    const linkedBranchId = defined(vi.mocked(chatWorkspaceUse).mock.calls[0])[0];

    await act(async () => {
      await clearChatWorkspace();
    });
    let createdId: string | null = "unexpected";
    await act(async () => {
      resolveLink();
      createdId = await branchPromise;
    });

    expect(createdId).toBeNull();
    expect(chatWorkspaceForget).toHaveBeenCalledExactlyOnceWith(linkedBranchId);
    expect(chatWorkspaceForget).not.toHaveBeenCalledWith("source");
    // Compare branch metadata instead of id because defaultChatWorkspace() can share the same Date.now() millisecond.
    expect(result.current.workspace.threads).toHaveLength(1);
    expect(result.current.workspace.threads[0]?.branchOf).toBeUndefined();
    expect(result.current.workspace.threads[0]?.projectId).toBeUndefined();
    expect(result.current.workspace.threads[0]?.messages).toEqual([]);
  });

  it("bulk deletes plain chats without touching project chats or the active project pane", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    const projectThread: ChatThread = { ...thread("proj-1", "Repo work", 3), projectId: "p-1" };
    const plainOne = thread("plain-1", "Plain one", 2);
    const plainTwo = { ...thread("plain-2", "Plain two", 1), pinned: true };
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({
      activeThreadId: projectThread.id,
      threads: [projectThread, plainOne, plainTwo],
    });
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });
    const beforeRevision = result.current.switchRevision;

    let deleted: string[] | null = null;
    act(() => {
      deleted = result.current.deleteThreads((item) => !item.projectId);
    });

    expect(deleted).toEqual(["plain-1", "plain-2"]);
    expect(result.current.workspace.activeThreadId).toBe("proj-1");
    expect(result.current.switchRevision).toBe(beforeRevision);
    expect(result.current.workspace.threads).toEqual([projectThread]);
    expect(chatWorkspaceForget).toHaveBeenCalledTimes(2);
    expect(chatWorkspaceForget).toHaveBeenCalledWith("plain-1");
    expect(chatWorkspaceForget).toHaveBeenCalledWith("plain-2");
    expect(chatWorkspaceForget).not.toHaveBeenCalledWith("proj-1");
  });

  it("bulk deletes a project's chats, forgets only their workspaces, and drops only orphaned document vectors", async () => {
    vi.mocked(isNativeRuntimeAvailable).mockReturnValue(true);
    const sharedDoc = { name: "shared.md", path: "C:\\docs\\shared.md", text: "shared" };
    const onlyADoc = { name: "only-a.md", path: "C:\\docs\\only-a.md", text: "only-a" };
    const projA1: ChatThread = {
      ...thread("a-1", "A one", 4),
      projectId: "p-a",
      messages: [{ role: "user", content: "q", documents: [sharedDoc, onlyADoc] }],
    };
    const projA2: ChatThread = {
      ...thread("a-2", "A two", 3),
      projectId: "p-a",
      archived: true,
      messages: [{ role: "user", content: "q", documents: [onlyADoc] }],
    };
    const projB: ChatThread = {
      ...thread("b-1", "B one", 2),
      projectId: "p-b",
      messages: [{ role: "user", content: "q", documents: [sharedDoc] }],
    };
    const plain: ChatThread = { ...thread("plain-1", "Plain", 1), unread: true };
    const archivedPlain: ChatThread = { ...thread("plain-arch", "Archived plain", 5), archived: true };
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({
      activeThreadId: projA1.id,
      threads: [archivedPlain, projA1, projA2, projB, plain],
    });
    const { result } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });

    let deleted: string[] | null = null;
    await act(async () => {
      deleted = result.current.deleteThreads((item) => item.projectId === "p-a");
    });

    expect(deleted).toEqual(["a-1", "a-2"]);
    expect(result.current.workspace.threads.map((item) => item.id)).toEqual(["plain-arch", "b-1", "plain-1"]);
    // Picks the first non-archived remaining thread when the active one is deleted.
    expect(result.current.workspace.activeThreadId).toBe("b-1");
    expect(chatWorkspaceForget).toHaveBeenCalledTimes(2);
    expect(chatWorkspaceForget).toHaveBeenCalledWith("a-1");
    expect(chatWorkspaceForget).toHaveBeenCalledWith("a-2");
    expect(removeDocumentVectorsForPaths).toHaveBeenCalledExactlyOnceWith(["C:\\docs\\only-a.md"]);
  });

  it("clears unread on the replacement thread and creates a fresh draft when all threads are deleted", async () => {
    const unreadRemaining: ChatThread = { ...thread("keep", "Keep", 2), projectId: "p-1", unread: true };
    const plain: ChatThread = thread("plain", "Plain", 1);
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({
      activeThreadId: plain.id,
      threads: [unreadRemaining, plain],
    });
    const { result, rerender } = renderHook(() => useChatThreads());
    await act(async () => { await Promise.resolve(); });

    act(() => {
      result.current.deleteThreads((item) => !item.projectId);
    });
    expect(result.current.workspace.activeThreadId).toBe("keep");
    expect(result.current.workspace.threads[0]?.unread).toBeUndefined();

    // Deleting the last remaining thread yields a fresh plain draft.
    act(() => {
      result.current.deleteThreads((item) => item.projectId === "p-1");
    });
    rerender();
    expect(result.current.workspace.threads).toHaveLength(1);
    expect(result.current.workspace.threads[0]?.projectId).toBeUndefined();
    expect(result.current.workspace.threads[0]?.messages).toEqual([]);
    // Calling deleteThreads on that lone pristine plain draft is a no-op.
    let noop: string[] | null = ["unexpected"];
    act(() => {
      noop = result.current.deleteThreads((item) => !item.projectId);
    });
    expect(noop).toBeNull();
  });

  it("blocks bulk delete only when a target thread is busy and refuses while clearing", async () => {
    const plain = thread("plain", "Plain", 2);
    const proj = { ...thread("proj", "Proj", 1), projectId: "p-1" };
    vi.mocked(loadChatWorkspaceAsync).mockResolvedValue({
      activeThreadId: plain.id,
      threads: [plain, proj],
    });
    const requireIdle = vi.fn((id: string) => id !== "plain");
    const { result } = renderHook(() => useChatThreads({ requireIdle }));
    await act(async () => { await Promise.resolve(); });

    expect(result.current.canDeleteThreads((item) => !item.projectId)).toBe(false);
    expect(result.current.canDeleteThreads((item) => item.projectId === "p-1")).toBe(true);

    let refused: string[] | null = ["unexpected"];
    act(() => {
      refused = result.current.deleteThreads((item) => !item.projectId);
    });
    expect(refused).toBeNull();
    expect(result.current.workspace.threads).toHaveLength(2);

    // Non-target busy thread does not block deleting another scope.
    let deletedProj: string[] | null = null;
    act(() => {
      deletedProj = result.current.deleteThreads((item) => item.projectId === "p-1");
    });
    expect(deletedProj).toEqual(["proj"]);
    expect(result.current.workspace.threads.map((item) => item.id)).toEqual(["plain"]);

    let releaseClear!: () => void;
    let clearing!: Promise<ChatWorkspace>;
    const clearGate = new Promise<void>((resolve) => { releaseClear = resolve; });
    act(() => {
      clearing = clearChatWorkspace(() => clearGate);
    });
    requireIdle.mockReturnValue(true);
    let duringClear: string[] | null = ["unexpected"];
    act(() => {
      duringClear = result.current.deleteThreads(() => true);
    });
    expect(duringClear).toBeNull();
    await act(async () => {
      releaseClear();
      await clearing;
    });
  });
});
