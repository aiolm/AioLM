import { describe, expect, it } from "vitest";
import { createTestStore } from "@/testing/appStore";
import type { ChatMessage } from "@/shared/api/types";
import { estimateChatTokens } from "../chatUtils";
import { buildCompactionRequest, latestToolRound, planContextSummary, pruneToolResults, summarizedHistory, summaryRequestMessages } from "./chatCompaction";
import { UNDONE_FILE_CHANGES_NOTE } from "./chatSendHelpers";

describe("buildCompactionRequest", () => {
  it("builds a tool-free [system, user] compaction request with optional focus and trims earliest turns under budget", () => {
    const config = createTestStore({ ctx_size: 1024, temperature: 0.3 }).cfg!;
    const msgs = Array.from({ length: 12 }, (_, index) => ({
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: `Turn ${index}: ` + "detail ".repeat(80),
    }));

    const { messages, sampling } = buildCompactionRequest({
      msgs,
      focus: "API migration decisions",
      config,
      contextLimit: { size: 1024, source: "config" },
    });

    expect(messages).toHaveLength(2);
    expect(messages[0]?.role).toBe("system");
    expect(messages[1]?.role).toBe("user");
    const rawContent = messages[1]?.content;
    const promptText = typeof rawContent === "string" ? rawContent : "";
    expect(promptText).toContain("Focus especially on: API migration decisions");
    expect(promptText).toContain("Turn 11:");
    expect(promptText).toContain("earliest message(s) omitted");
    expect(sampling.tools).toBeUndefined();
    expect(sampling.temperature).toBe(0.3);
  });

  it("marks assistant replies whose file changes were undone so summaries do not treat them as active", () => {
    const config = createTestStore({ ctx_size: 4096 }).cfg!;
    const { messages } = buildCompactionRequest({
      msgs: [
        { role: "user", content: "Create config.json" },
        { role: "assistant", content: "Created config.json.", fileChanges: { turnId: "t1", undone: true } },
        { role: "user", content: "Update README.md" },
        { role: "assistant", content: "Updated README.md.", fileChanges: { turnId: "t2", undone: false } },
      ],
      config,
      contextLimit: { size: 4096, source: "config" },
    });

    const promptText = messages[1]?.content as string;
    const expectedNote = UNDONE_FILE_CHANGES_NOTE.trim();
    expect(promptText).toContain(`Created config.json.\n${expectedNote}`);
    expect(promptText).not.toContain(`Updated README.md.\n${expectedNote}`);
  });

  it("includes rejected tool calls when the assistant reply has text", () => {
    const config = createTestStore({ ctx_size: 4096 }).cfg!;
    const { messages } = buildCompactionRequest({
      msgs: [{
        role: "assistant",
        content: "I will check the archive.",
        tools: [{ id: "call-1", name: "aiolm_run_command", source: "builtin", summary: "rm -rf build", status: "rejected", note: "Pre-tool note" }],
      }],
      config,
      contextLimit: { size: 4096, source: "config" },
    });
    const promptText = messages[1]?.content as string;
    expect(promptText).toContain("I will check the archive.");
    expect(promptText).toContain("Pre-tool note");
    expect(promptText).toContain("rm -rf build");
    expect(promptText).toContain("declined by the user");
  });
});

describe("automatic summaries", () => {
  const turns = (count: number, size = 40) => Array.from({ length: count }, (_, index) => ({
    role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
    content: `Turn ${index}: ` + "detail ".repeat(size),
  }));

  it("sends the newest summary in place of the messages it covers", () => {
    const msgs = [...turns(4).slice(0, 2), { ...turns(4)[1]!, contextSummary: "Older summary" }, ...turns(4).slice(2)];
    const { summary, messages, covered } = summarizedHistory(msgs);
    expect(summary).toBe("Older summary");
    expect(covered).toBe(3);
    expect(messages).toEqual(msgs.slice(3));
    expect(summaryRequestMessages("S").map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(summarizedHistory(turns(2))).toMatchObject({ summary: null, covered: 0 });
  });

  it("summarizes all but the newest turns, keeping a question at the start of what stays", () => {
    const msgs = turns(12);
    const plan = summarizeTarget(msgs, 500);
    expect(plan).not.toBeNull();
    expect(msgs[plan!.through + 1]?.role).toBe("user");
    expect(plan!.messages).toEqual(msgs.slice(0, plan!.through + 1));
    expect(plan!.previousSummary).toBeNull();
  });

  it("continues from an earlier summary and has nothing to do when nothing follows it", () => {
    const msgs = turns(12).map((message, index) => index === 5 ? { ...message, contextSummary: "Earlier" } : message);
    const plan = summarizeTarget(msgs, 500);
    expect(plan?.previousSummary).toBe("Earlier");
    expect(plan?.messages[0]).toBe(msgs[6]);
    expect(summarizeTarget(msgs.slice(0, 6), 500)).toBeNull();
    // A turn too large to keep word for word is summarized as well.
    expect(summarizeTarget([...msgs.slice(0, 6), ...turns(2, 4000)], 500)?.through).toBe(7);
  });

  it("asks for an update of the earlier summary rather than a new one", () => {
    const config = createTestStore({ ctx_size: 4096 }).cfg!;
    const { messages } = buildCompactionRequest({ msgs: turns(2), config, previousSummary: "## Goal\nShip it" });
    const prompt = messages[1]?.content as string;
    expect(prompt).toContain("### Earlier summary\n## Goal\nShip it");
    expect(prompt).toContain("Update the earlier summary");
    expect(messages[0]?.content).toContain("## Goal");
  });
});

describe("pruneToolResults", () => {
  const result = (id: string, size: number): ChatMessage => ({ role: "tool", tool_call_id: id, name: "aiolm_read_file", content: "x".repeat(size) });

  it("shortens the oldest results until the request fits and never this round's", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "S" },
      { role: "user", content: "Read them" },
      { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "aiolm_read_file", arguments: "{}" } }] },
      result("a", 8000),
      { role: "assistant", content: "", tool_calls: [{ id: "b", type: "function", function: { name: "aiolm_read_file", arguments: "{}" } }] },
      result("b", 8000),
      { role: "assistant", content: "", tool_calls: [{ id: "c", type: "function", function: { name: "aiolm_read_file", arguments: "{}" } }] },
      result("c", 8000),
    ];
    const total = estimateChatTokens(messages);
    // Just over budget: the oldest result alone is shortened.
    const { messages: pruned, pruned: count } = pruneToolResults(messages, 6, total - 100);
    expect(count).toBe(1);
    expect(pruned[3]?.content).toMatch(/^\[Earlier tool result: aiolm_read_file returned 8000 characters/);
    expect(pruned[5]).toBe(messages[5]);
    // Far over budget: every earlier result goes, this round's stays whole.
    const tight = pruneToolResults(messages, 6, 10);
    expect(tight.pruned).toBe(2);
    expect(tight.messages[7]).toBe(messages[7]);
    expect(pruneToolResults(messages, 6, total).pruned).toBe(0);
    // A follow-up the engine rejected starts its protected part at the newest round.
    expect(latestToolRound(messages)).toBe(6);
    expect(latestToolRound(messages.slice(0, 2))).toBe(2);
  });
});

function summarizeTarget(msgs: Parameters<typeof planContextSummary>[0], budget: number) {
  return planContextSummary(msgs, budget);
}
