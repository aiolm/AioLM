import { describe, expect, it } from "vitest";
import type { ChatThread } from "@/shared/api/types/conversations";
import { normalizeThread, safeThread, sanitizeToolActivities } from "./chatHistorySchema";
import { formatConversationMarkdown } from "./chatMarkdownExport";

const row = { id: "call-1:a", name: "aiolm_read_file", source: "builtin", summary: "notes.txt", status: "done" };

describe("saved tool rows", () => {
  it("keeps readable rows and drops the rest without rejecting the conversation", () => {
    const thread = normalizeThread({
      id: "t", title: "Tools", messages: [
        { role: "user", content: "Read it" },
        { role: "assistant", content: "Done", tools: [row, { id: 3, name: "x" }, { ...row, id: "b", source: "shell" }, "junk"] },
      ],
    });
    expect(thread?.messages[1]?.tools).toEqual([row]);
  });

  it("drops a tools field with nothing readable in it", () => {
    const thread = normalizeThread({ id: "t", title: "T", messages: [{ role: "assistant", content: "Hi", tools: "nope" }] });
    expect(thread?.messages[0]).toEqual({ role: "assistant", content: "Hi" });
  });

  it("reads a row saved while it ran as stopped, since it can no longer finish", () => {
    expect(sanitizeToolActivities([{ ...row, status: "running" }, { ...row, id: "w", status: "waiting" }])?.map((item) => item.status))
      .toEqual(["cancelled", "cancelled"]);
  });

  it("shortens long output and keeps only web links", () => {
    const [saved] = sanitizeToolActivities([{
      ...row, output: "x".repeat(20_000),
      links: [{ title: "Docs", url: "https://example.com/docs" }, { title: "Local", url: "file:///etc/passwd" }],
      files: ["C:\\work\\a.txt", 7],
    }]) ?? [];
    expect(saved?.output).toHaveLength(8 * 1024);
    expect(saved?.links).toEqual([{ title: "Docs", url: "https://example.com/docs" }]);
    expect(saved?.files).toEqual(["C:\\work\\a.txt"]);
  });

  it("saves rows on replies only", () => {
    const thread: ChatThread = {
      id: "t", title: "T", systemPrompt: "", createdAt: 1, updatedAt: 1,
      messages: [
        { role: "user", content: "Hi", tools: [row as never] },
        { role: "assistant", content: "Hello", tools: [row as never] },
      ],
    };
    const saved = safeThread(thread, true);
    expect(saved.messages[0]?.tools).toBeUndefined();
    expect(saved.messages[1]?.tools).toEqual([row]);
  });

  it("preserves per-row reasoning through normalization and safe persistence with native vs browser limits", () => {
    const longReasoning = "r".repeat(20_000);
    const thread = normalizeThread({
      id: "t", title: "Tools", messages: [
        { role: "assistant", content: "Done", tools: [
          { ...row, reasoning: longReasoning },
          { ...row, id: "call-2:b", reasoning: 123 },
        ] },
      ],
    });
    expect(thread?.messages[0]?.tools?.[0]?.reasoning).toBe(longReasoning);
    expect(thread?.messages[0]?.tools?.[1]?.reasoning).toBeUndefined();

    const nativeSaved = safeThread(thread!, true);
    expect(nativeSaved.messages[0]?.tools?.[0]?.reasoning).toHaveLength(20_000);
    const browserSaved = safeThread(thread!, false);
    expect(browserSaved.messages[0]?.tools?.[0]?.reasoning).toHaveLength(16 * 1024);
  });

  it("lists tool calls in the markdown export", () => {
    const markdown = formatConversationMarkdown("Tools", [
      { role: "assistant", content: "Answer", tools: [{ ...row, source: "builtin", status: "done", note: "Checking." } as never] },
    ]);
    expect(markdown).toContain("Checking.\n\n- Read file `notes.txt` · Done\n\nAnswer");
  });
});

describe("saved summaries and undo records", () => {
  it("keeps a summary and a reply's undo record and drops unreadable ones", () => {
    const thread = normalizeThread({
      id: "t", title: "T", messages: [
        { role: "user", content: "Q", fileChanges: { turnId: "turn-1" }, contextSummary: "   " },
        { role: "assistant", content: "A", fileChanges: { turnId: "turn-1", undone: true }, contextSummary: "## Goal\nSynthetic" },
        { role: "assistant", content: "B", fileChanges: { turnId: "../escape" } },
        { role: "assistant", content: "C", fileChanges: { turnId: "turn-2", undone: true, partial: true } },
        { role: "assistant", content: "D", fileChanges: { turnId: "turn-3", partial: true } },
      ],
    });
    expect(thread?.messages[0]).toEqual({ role: "user", content: "Q" });
    expect(thread?.messages[1]).toMatchObject({ fileChanges: { turnId: "turn-1", undone: true }, contextSummary: "## Goal\nSynthetic" });
    expect(thread?.messages[2]).toEqual({ role: "assistant", content: "B" });
    expect(thread?.messages[3]?.fileChanges).toEqual({ turnId: "turn-2", undone: true, partial: true });
    expect(thread?.messages[4]?.fileChanges).toEqual({ turnId: "turn-3" });
  });

  it("saves them with the conversation", () => {
    const thread: ChatThread = {
      id: "t", title: "T", systemPrompt: "", createdAt: 1, updatedAt: 1, messages: [
        { role: "user", content: "Q" },
        { role: "assistant", content: "A", fileChanges: { turnId: "turn-1" }, contextSummary: "Summary" },
      ],
    };
    expect(safeThread(thread, true).messages[1]).toMatchObject({ fileChanges: { turnId: "turn-1" }, contextSummary: "Summary" });
  });
});
