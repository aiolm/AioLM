import { describe, expect, it } from "vitest";
import type { ChatToolActivity } from "@/shared/api/types/conversations";
import { formatToolWorkDigest, toChatMessage, UNDONE_FILE_CHANGES_NOTE } from "./chatSendHelpers";

describe("replies whose file changes were undone", () => {
  it("tell the model so, and only once undone", () => {
    expect(toChatMessage({ role: "assistant", content: "Wrote a.txt", fileChanges: { turnId: "turn-1", undone: true } }).content)
      .toBe(`Wrote a.txt${UNDONE_FILE_CHANGES_NOTE}`);
    expect(toChatMessage({ role: "assistant", content: "Wrote a.txt", fileChanges: { turnId: "turn-1" } }).content).toBe("Wrote a.txt");
  });
});

describe("tool work digest for unfinished tool-only replies", () => {
  it("attaches a tool digest only when an assistant reply has empty content and completed tools", () => {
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
