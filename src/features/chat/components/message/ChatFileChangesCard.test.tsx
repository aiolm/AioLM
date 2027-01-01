import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { chatFileChanges, type ChatFileChange } from "@/shared/api/chatTools";
import ChatFileChangesCard from "./ChatFileChangesCard";
import MessageBubble from "./MessageBubble";

vi.mock("@/shared/api/chatTools", () => ({ chatFileChanges: vi.fn() }));

const readyFile: ChatFileChange = {
  path: "C:\\work\\a.txt",
  created: false,
  state: "ready",
  comparison: { before: "one\ntwo\n", current: "one\nchanged\n" },
};

function renderCard() {
  const onUndo = vi.fn();
  const view = render(<ChatFileChangesCard threadId="thread-1" turnId="turn-1" locale="en" isLast={false} onUndo={onUndo} />);
  return { ...view, onUndo };
}

function openOuterCard(container: HTMLElement) {
  const summary = container.querySelector(".chat-file-changes-details > summary");
  if (!summary) throw new Error("file changes summary is missing");
  fireEvent.click(summary);
}

beforeEach(() => {
  vi.mocked(chatFileChanges).mockReset();
});

describe("ChatFileChangesCard", () => {
  it("loads on expansion and offers unified and side-by-side comparisons", async () => {
    vi.mocked(chatFileChanges).mockResolvedValue([readyFile]);
    const { container, onUndo } = renderCard();
    openOuterCard(container);
    await screen.findByText("1 file(s) · +1 −1");
    expect(chatFileChanges).toHaveBeenCalledWith("thread-1", "turn-1");
    expect(screen.getByText("Before ↔ current · turn-end state")).toBeInTheDocument();

    const fileSummary = screen.getByText(/a\.txt/).closest("summary");
    if (!fileSummary) throw new Error("file row summary is missing");
    fireEvent.click(fileSummary);
    expect(screen.getByRole("region", { name: "Unified" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
    expect(screen.getByRole("region", { name: "Side by side" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Before" })).toBeInTheDocument();
    expect(screen.getByRole("columnheader", { name: "Current (turn end)" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Undo file changes" }));
    expect(onUndo).toHaveBeenCalledOnce();
  });

  it("shows state instead of content after a later edit", async () => {
    const changed: ChatFileChange = { ...readyFile, state: "changed", comparison: null };
    vi.mocked(chatFileChanges).mockResolvedValue([changed]);
    const { container } = renderCard();
    openOuterCard(container);
    const fileSummary = await screen.findByText(/a\.txt/);
    fireEvent.click(fileSummary.closest("summary")!);
    expect(screen.getByText("Changed after this reply")).toBeInTheDocument();
    expect(screen.getByText("No content comparison is available for this file state.")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Unified" })).not.toBeInTheDocument();
  });

  it("does not present a partial total as a whole-file total", async () => {
    const changed: ChatFileChange = { ...readyFile, path: "C:\\work\\b.txt", state: "changed", comparison: null };
    vi.mocked(chatFileChanges).mockResolvedValue([readyFile, changed]);
    const { container } = renderCard();
    openOuterCard(container);
    await screen.findByText("2 file(s) · exact comparison unavailable");
    expect(screen.queryByText("2 file(s) · +1 −1")).not.toBeInTheDocument();
  });

  it("refreshes the comparison when reopened after an external edit", async () => {
    const changed: ChatFileChange = { ...readyFile, state: "changed", comparison: null };
    vi.mocked(chatFileChanges)
      .mockResolvedValueOnce([readyFile])
      .mockResolvedValueOnce([changed]);
    const { container } = renderCard();
    const summary = container.querySelector(".chat-file-changes-details > summary")!;
    fireEvent.click(summary);
    await screen.findByText("1 file(s) · +1 −1");
    fireEvent.click(summary);
    fireEvent.click(summary);
    await screen.findByText("1 file(s) · exact comparison unavailable");
    expect(chatFileChanges).toHaveBeenCalledTimes(2);
  });

  it("starts a fresh request when reopened while the previous request is pending", async () => {
    const replies: Array<(files: ChatFileChange[]) => void> = [];
    // This project targets ES2020, before Promise.withResolvers.
    vi.mocked(chatFileChanges).mockImplementation(() => new Promise<ChatFileChange[]>((resolve) => { replies.push(resolve); }));
    const { container } = renderCard();
    const summary = container.querySelector(".chat-file-changes-details > summary")!;
    fireEvent.click(summary);
    await waitFor(() => expect(chatFileChanges).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(summary).toHaveTextContent("Reading file changes…"));
    fireEvent.click(summary);
    await waitFor(() => expect(summary).toHaveTextContent("Open to compare"));
    fireEvent.click(summary);
    await waitFor(() => expect(chatFileChanges).toHaveBeenCalledTimes(2));
    const changed: ChatFileChange = { ...readyFile, state: "changed", comparison: null };
    await act(async () => {
      replies[0]?.([readyFile]);
      replies[1]?.([changed]);
    });
    await screen.findByText("1 file(s) · exact comparison unavailable");
  });

  it("shows the empty state when there is no comparison record", async () => {
    vi.mocked(chatFileChanges).mockResolvedValue([]);
    const { container } = renderCard();
    openOuterCard(container);
    await screen.findByText("No file changes to compare.", { selector: "p" });
  });

  it("keeps undo available for callers without a thread id", () => {
    const onUndoFileChanges = vi.fn();
    render(<MessageBubble
      message={{ role: "assistant", content: "Done", fileChanges: { turnId: "turn-1" } }}
      index={0}
      isLast
      phase="idle"
      copied={false}
      locale="en"
      onCopy={vi.fn()}
      onUndoFileChanges={onUndoFileChanges}
    />);
    fireEvent.click(screen.getByRole("button", { name: "Undo file changes" }));
    expect(onUndoFileChanges).toHaveBeenCalledWith(0);
    expect(chatFileChanges).not.toHaveBeenCalled();
  });

  it("is reachable from a completed assistant message and keeps one undo action", async () => {
    vi.mocked(chatFileChanges).mockResolvedValue([readyFile]);
    const onUndoFileChanges = vi.fn();
    render(<MessageBubble
      threadId="thread-1"
      message={{ role: "assistant", content: "Done", fileChanges: { turnId: "turn-1" } }}
      index={0}
      isLast
      phase="idle"
      copied={false}
      locale="en"
      onCopy={vi.fn()}
      onUndoFileChanges={onUndoFileChanges}
    />);
    await waitFor(() => expect(chatFileChanges).toHaveBeenCalledWith("thread-1", "turn-1"));
    expect(screen.getAllByRole("button", { name: "Undo file changes" })).toHaveLength(1);
    // The newest reply shows its changes without being opened.
    expect(await screen.findByText(/a\.txt/)).toBeVisible();
  });

  it("shows a single created label, keeps loaded data visible on reopen, and surfaces errors in summary", async () => {
    const created: ChatFileChange = { path: "C:\\work\\new.txt", created: true, state: "ready", comparison: { before: null, current: "hello\n" } };
    vi.mocked(chatFileChanges).mockResolvedValueOnce([created]).mockResolvedValueOnce([created]);
    const { container } = render(<ChatFileChangesCard threadId="thread-1" turnId="turn-1" locale="en" autoLoad isLast={false} onUndo={vi.fn()} />);
    await screen.findByText("1 file(s) · +1 −0");
    openOuterCard(container);
    await waitFor(() => expect(chatFileChanges).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Created by this reply")).toBeInTheDocument();
    expect(screen.queryByText(/Created by this reply · Changed/)).not.toBeInTheDocument();
    expect(screen.queryByText("Reading file changes…")).not.toBeInTheDocument();

    vi.mocked(chatFileChanges).mockRejectedValueOnce(new Error("disk offline"));
    const details = container.querySelector(".chat-file-changes-details")!;
    openOuterCard(container);
    await waitFor(() => expect(details).not.toHaveAttribute("open"));
    openOuterCard(container);
    await waitFor(() => expect(chatFileChanges).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(container.querySelector(".chat-file-changes-summary-meta")).toHaveTextContent("disk offline"));
  });

  it("uses binary copy when a ready file has no text comparison", async () => {
    const binary: ChatFileChange = { path: "C:\\work\\bin.dat", created: false, state: "ready", comparison: null };
    vi.mocked(chatFileChanges).mockResolvedValue([binary]);
    const { container } = renderCard();
    openOuterCard(container);
    const fileSummary = await screen.findByText(/bin\.dat/);
    fireEvent.click(fileSummary.closest("summary")!);
    expect(screen.getByText("Binary or non-UTF-8 content cannot be compared as text.")).toBeInTheDocument();
  });
});
