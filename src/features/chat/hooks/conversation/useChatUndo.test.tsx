import { useState } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatUndo, chatUndoPreview } from "@/shared/api/chatTools";
import { IpcError } from "@/shared/api/ipcError";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import { I18nProvider } from "@/shared/i18n/i18n";
import UndoFileChangesDialog from "../../components/message/UndoFileChangesDialog";
import { useChatUndo } from "./useChatUndo";

vi.mock("@/shared/api/chatTools", () => ({ chatUndo: vi.fn(), chatUndoPreview: vi.fn() }));

const conversation = (): ChatHistoryMessage[] => [
  { role: "user", content: "Write a" },
  { role: "assistant", content: "Wrote a", fileChanges: { turnId: "turn-1" } },
  { role: "user", content: "Write b" },
  { role: "assistant", content: "Wrote b", fileChanges: { turnId: "turn-2" } },
];

function setup(canUndo = true) {
  const notify = vi.fn();
  const hook = renderHook(() => {
    const [msgs, setMsgs] = useState(conversation);
    const undo = useChatUndo({ threadId: "t-undo", msgs, setMsgs, canUndo, locale: "en", notify });
    return { undo, msgs };
  });
  return { ...hook, notify };
}

beforeEach(() => {
  vi.mocked(chatUndoPreview).mockReset().mockResolvedValue([
    { path: "C:\\work\\a.txt", created: false, state: "ready" },
    { path: "C:\\work\\b.txt", created: true, state: "changed" },
  ]);
  vi.mocked(chatUndo).mockReset().mockResolvedValue({ restored: ["C:\\work\\a.txt"], removed: [], kept: ["C:\\work\\b.txt"] });
});

describe("undoing a reply's file changes", () => {
  it("previews the files, then marks the reply and every later one as undone", async () => {
    const { result, notify } = setup();
    act(() => result.current.undo.open(1));
    await waitFor(() => expect(result.current.undo.files).toHaveLength(2));
    expect(chatUndoPreview).toHaveBeenCalledWith("t-undo", "turn-1");

    await act(async () => { await result.current.undo.confirm(); });
    expect(chatUndo).toHaveBeenCalledWith("t-undo", "turn-1", false);
    expect(result.current.msgs.map((message) => message.fileChanges?.undone ?? null)).toEqual([null, true, null, true]);
    // One file was left alone, so the replies say the undo was partial.
    expect(result.current.msgs[1]?.fileChanges?.partial).toBe(true);
    expect(result.current.undo.index).toBeNull();
    expect(notify).toHaveBeenCalledWith("Restored 1, removed 0, left 1 as they are.");
  });

  it("keeps the reply undoable when the native prompt is declined", async () => {
    vi.mocked(chatUndo).mockRejectedValueOnce(new IpcError("denied", "declined"));
    const { result, notify } = setup();
    act(() => result.current.undo.open(3));
    await waitFor(() => expect(result.current.undo.files).not.toBeNull());
    await act(async () => { await result.current.undo.confirm(); });
    expect(result.current.msgs[3]?.fileChanges).toEqual({ turnId: "turn-2" });
    expect(notify).toHaveBeenCalledWith("Undo was cancelled.");
  });

  it("opens nothing while a reply could still be writing", () => {
    const { result } = setup(false);
    act(() => result.current.undo.open(1));
    expect(result.current.undo.index).toBeNull();
    expect(chatUndoPreview).not.toHaveBeenCalled();
  });

  it("lists each file and lets changed files be overwritten", async () => {
    const { result } = setup();
    act(() => result.current.undo.open(1));
    await waitFor(() => expect(result.current.undo.files).not.toBeNull());
    render(<I18nProvider initialLocale="en"><UndoFileChangesDialog locale="en" undo={result.current.undo} /></I18nProvider>);
    expect(screen.getByText("will be restored")).toBeInTheDocument();
    expect(screen.getByText(/changed since; kept unless you overwrite it/)).toBeInTheDocument();
    expect(screen.getByText(/not undone/)).toBeInTheDocument();
    expect(screen.getByText(/can no longer be put back/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /overwrite files changed since/i }));
    await waitFor(() => expect(result.current.undo.overwrite).toBe(true));
    cleanup();
    render(<I18nProvider initialLocale="en"><UndoFileChangesDialog locale="en" undo={result.current.undo} /></I18nProvider>);
    expect(screen.queryByText(/can no longer be put back/)).not.toBeInTheDocument();
  });
});
