import { describe, expect, it } from "vitest";
import { createTestStore } from "../../../testing/appStore";
import { buildCompactionRequest } from "./chatCompaction";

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
});
