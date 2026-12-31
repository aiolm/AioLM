import { describe, expect, it } from "vitest";
import type { ChatToolActivity } from "@/shared/api/types/conversations";
import { formatToolWorkDigest, PARTLY_UNDONE_FILE_CHANGES_NOTE, toChatMessage, UNDONE_FILE_CHANGES_NOTE } from "./chatSendHelpers";

describe("replies whose file changes were undone", () => {
  it("tell the model so, and only once undone", () => {
    expect(toChatMessage({ role: "assistant", content: "Wrote a.txt", fileChanges: { turnId: "turn-1", undone: true } }).content)
      .toBe(`Wrote a.txt${UNDONE_FILE_CHANGES_NOTE}`);
    expect(toChatMessage({ role: "assistant", content: "Wrote a.txt", fileChanges: { turnId: "turn-1", undone: true, partial: true } }).content)
      .toBe(`Wrote a.txt${PARTLY_UNDONE_FILE_CHANGES_NOTE}`);
    expect(toChatMessage({ role: "assistant", content: "Wrote a.txt", fileChanges: { turnId: "turn-1" } }).content).toBe("Wrote a.txt");
  });
});

describe("tool work digest for unfinished tool replies", () => {
  it("attaches a tool digest only for empty replies or rejected calls", () => {
    const tools: ChatToolActivity[] = [
      { id: "1", name: "aiolm_read_file", source: "builtin", summary: "src/app.ts", status: "done", files: ["src/app.ts"] },
      { id: "2", name: "aiolm_run_command", source: "builtin", summary: "npm test", status: "failed", exitCode: 1, error: "exit status 1" },
    ];
    const emptyReply = toChatMessage({ role: "assistant", content: "", tools });
    expect(emptyReply.content).toContain("[Tool activity from this unfinished reply:");
    expect(emptyReply.content).toContain("- aiolm_read_file src/app.ts [done; files: src/app.ts]");
    expect(emptyReply.content).toContain("- aiolm_run_command npm test [failed; exit 1; error: exit status 1]");

    // Completed replies with their own text stay untouched.
    const answeredReply = toChatMessage({ role: "assistant", content: "Tests failed.", tools });
    expect(answeredReply.content).toBe("Tests failed.");
  });

  it("keeps a rejected call visible when the assistant has text", () => {
    const tools: ChatToolActivity[] = [
      { id: "3", name: "aiolm_run_command", source: "builtin", summary: "rm -rf build", status: "rejected", note: "Pre-tool note" },
    ];
    const reply = toChatMessage({ role: "assistant", content: "I will check the archive.", tools });
    expect(reply.content).toContain("I will check the archive.");
    expect(reply.content).toContain("Pre-tool note");
    expect(reply.content).toContain("rm -rf build");
    expect(reply.content).toContain("declined by the user");
  });

  it("keeps rejected rows when earlier tool text is long", () => {
    const tools: ChatToolActivity[] = [
      { id: "long", name: "aiolm_read_file", source: "builtin", summary: "x".repeat(1900), status: "done" },
      { id: "rejected", name: "aiolm_run_command", source: "builtin", summary: "rm -rf build", status: "rejected" },
    ];
    const digest = formatToolWorkDigest(tools);
    expect(digest).toContain("rm -rf build");
    expect(digest).toContain("declined by the user");
    expect(digest.length).toBeLessThanOrEqual(2100);
  });

  it("keeps the rejected command and status when its note is long", () => {
    const tools: ChatToolActivity[] = [
      { id: "rejected", name: "aiolm_run_command", source: "builtin", summary: "rm -rf build", status: "rejected", note: "n".repeat(2400) },
    ];
    const digest = formatToolWorkDigest(tools);
    expect(digest).toContain("rm -rf build");
    expect(digest).toContain("declined by the user");
    expect(digest.length).toBeLessThanOrEqual(2100);
  });

  it("caps both step count and digest character length", () => {
    const manyTools: ChatToolActivity[] = Array.from({ length: 25 }, (_, idx) => ({
      id: `id-${idx}`,
      name: "aiolm_read_file",
      source: "builtin",
      summary: `src/file-${idx}-${"x".repeat(120)}.ts`,
      status: "done",
    }));
    const digest = formatToolWorkDigest(manyTools);
    expect(digest).toContain("(5 earlier tool steps omitted)");
    expect(digest.length).toBeLessThanOrEqual(2100);
  });
});
