import { describe, expect, it } from "vitest";
import type { ChatHistoryMessage } from "@/shared/api/types/conversations";
import type { ResponseMetrics } from "@/shared/lib/metrics";
import { estimateMessageTokens } from "../chatUtils";
import {
  calibratedScale, conversationContext, conversationScale, measuredContext,
  previousPromptCount, replyContextTokens, replyOutputTokens, requestScale, silentCutSize, withoutContextCount,
} from "./contextUsage";

const counted = (contextTokens: number, written = 50, extra: Partial<ResponseMetrics> = {}): ResponseMetrics => ({
  pp: {}, tg: { tokens: written }, contextTokens, ...extra,
});
const replyText = (content: string) => estimateMessageTokens({ role: "assistant", content });

describe("replyContextTokens", () => {
  it("excludes reasoning by proportionally splitting decode tokens while keeping engine tokenization", () => {
    const reply: ChatHistoryMessage = { role: "assistant", content: "Short answer", reasoning: "long thinking ".repeat(500), metrics: counted(1200, 4000) };
    expect(replyContextTokens(reply)).toBe(1211);
    const koreanAnswer = "가".repeat(300);
    const koreanReasoningReply: ChatHistoryMessage = {
      role: "assistant",
      content: koreanAnswer,
      reasoning: "thought ".repeat(50),
      metrics: counted(1000, 750),
    };
    expect(replyContextTokens(koreanReasoningReply)).toBe(1473);
  });

  it("uses actual decode tokens for plain replies instead of underestimating non-ASCII or dense text", () => {
    const reply: ChatHistoryMessage = { role: "assistant", content: "가".repeat(300), metrics: counted(1000, 600) };
    expect(replyContextTokens(reply)).toBe(1604);
  });

  it("guards against hidden unstreamed reasoning inflating short replies", () => {
    const reply: ChatHistoryMessage = { role: "assistant", content: "OK", reasoning: "", metrics: counted(500, 2000) };
    expect(replyContextTokens(reply)).toBe(500 + replyText("OK"));
  });

  it("starts from the first request of a reply that called tools and uses only the final request decode count", () => {
    const metrics: ResponseMetrics = { ...counted(3000), requests: [counted(900), counted(3000)] };
    expect(replyContextTokens({ role: "assistant", content: "Done", metrics })).toBe(900 + replyText("Done"));

    const finishedToolMetrics: ResponseMetrics = {
      ...counted(3000, 380),
      requests: [counted(900, 300), counted(3000, 80)],
    };
    expect(replyContextTokens({ role: "assistant", content: "최종 답변입니다. ".repeat(8), metrics: finishedToolMetrics })).toBe(984);

    // An unfinished tool-call response must not add its tool-call JSON decode tokens as answer prose.
    expect(replyContextTokens({
      role: "assistant",
      content: "Checking",
      finishReason: "tool_calls",
      metrics: counted(900, 18),
    })).toBe(900 + replyText("Checking"));
    expect(replyOutputTokens({ role: "assistant", content: "" })).toBe(0);
  });

  it("gives nothing without the engine's count", () => {
    expect(replyContextTokens({ role: "assistant", content: "Answer", metrics: { pp: {}, tg: { tokens: 20 } } })).toBeNull();
    expect(replyContextTokens({ role: "assistant", content: "Answer" })).toBeNull();
  });
});

describe("measuredContext", () => {
  it("finds the newest counted reply and the model that counted it", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "One" },
      { role: "assistant", content: "First", metrics: counted(500), model: "model-a" },
      { role: "user", content: "Two" },
      { role: "assistant", content: "Uncounted" },
    ];
    expect(measuredContext(msgs)).toEqual({ tokens: 500 + replyText("First"), index: 1, model: "model-a" });
  });

  it("ignores counts from before the newest summary", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "One" },
      { role: "assistant", content: "First", metrics: counted(5000), contextSummary: "Summary" },
      { role: "user", content: "Two" },
    ];
    expect(measuredContext(msgs)).toBeNull();
  });

  it("drops the prompt counts of a reply whose request was not the conversation", () => {
    const metrics: ResponseMetrics = { ...counted(9000), cachedTokens: 10, requests: [counted(9000)] };
    const stripped = withoutContextCount(metrics);
    expect(stripped.contextTokens).toBeUndefined();
    expect(stripped.requests?.[0]?.contextTokens).toBeUndefined();
    expect(stripped.cachedTokens).toBe(10);
    expect(replyContextTokens({ role: "assistant", content: "Summary", metrics: stripped })).toBeNull();
  });
});

describe("requestScale, calibratedScale and conversationScale", () => {
  it("accepts ratios within [0.5, 4] and rejects implausible or missing counts", () => {
    expect(requestScale(counted(150, 10, { promptEstimate: 100 }))).toBe(1.5);
    expect(requestScale(counted(50, 10, { promptEstimate: 100 }))).toBe(0.5);
    expect(requestScale(counted(400, 10, { promptEstimate: 100 }))).toBe(4);
    expect(requestScale(counted(40, 10, { promptEstimate: 100 }))).toBeNull();
    expect(requestScale(counted(450, 10, { promptEstimate: 100 }))).toBeNull();
    expect(requestScale(counted(100, 10, { promptEstimate: 0 }))).toBeNull();
    expect(requestScale(counted(100, 10))).toBeNull();
  });

  it("walks back across uncalibrated or summarized messages and filters by model", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1", model: "model-a", metrics: counted(200, 10, { promptEstimate: 100 }), contextSummary: "Summary" },
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2", model: "model-b", metrics: counted(300, 10, { promptEstimate: 100 }) },
      { role: "user", content: "U3" },
      { role: "assistant", content: "A3", model: "model-a", metrics: counted(50, 10, { promptEstimate: 200 }) },
    ];
    expect(calibratedScale(msgs, "model-a")).toBe(2);
    expect(calibratedScale(msgs, "model-b")).toBe(3);
    expect(calibratedScale(msgs, "model-c")).toBeNull();
    expect(conversationScale(msgs, "model-c")).toBe(1);
    expect(conversationScale(msgs, "model-a")).toBe(2);
  });
});

describe("previousPromptCount", () => {
  it("returns the latest prompt count and estimate after the newest summary for the model", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1", model: "model-a", metrics: counted(1400, 10, { promptEstimate: 1300 }), contextSummary: "Summary" },
      { role: "user", content: "U2" },
      { role: "assistant", content: "A2", model: "model-a", metrics: counted(1600, 10, { promptEstimate: 1500 }) },
      { role: "assistant", content: "A3", model: "model-b", metrics: counted(1800, 10, { promptEstimate: 1700 }) },
    ];
    expect(previousPromptCount(msgs, "model-a")).toEqual({ contextTokens: 1600, promptEstimate: 1500 });
    expect(previousPromptCount(msgs.slice(0, 2), "model-a")).toBeNull();
  });
});

describe("conversationContext", () => {
  it("returns null before any settled reply, ignoring empty streaming placeholders", () => {
    expect(conversationContext([{ role: "user", content: "Hello" }])).toBeNull();
    expect(conversationContext([
      { role: "user", content: "Hello" },
      { role: "assistant", content: "", reasoning: "" },
    ])).toBeNull();
  });

  it("falls back to a scaled estimate with summaries, images, and decode counts when prompt counts are missing", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "U1" },
      { role: "assistant", content: "A1", model: "model-a", metrics: counted(200, 10, { promptEstimate: 100 }), contextSummary: "Summary text" },
      { role: "user", content: "Look", images: [{ name: "pic.png", dataUrl: "data:image/png;base64,AA", kind: "image" }] },
      { role: "assistant", content: "Done", createdAt: 1000 },
    ];
    const result = conversationContext(msgs, "model-a");
    expect(result).toMatchObject({ index: -1, estimated: true });
    expect(result!.tokens).toBeGreaterThan(512);

    const decodeOnly: ChatHistoryMessage[] = [
      { role: "user", content: "안녕" },
      { role: "assistant", content: "가".repeat(300), createdAt: 1000, metrics: { pp: {}, tg: { tokens: 600 } } },
    ];
    expect(conversationContext(decodeOnly)).toEqual({
      tokens: estimateMessageTokens({ role: "user", content: "안녕" }) + 604,
      index: -1,
      estimated: true,
    });
  });

  it("adds trailing uncounted turns after measuredContext while ignoring empty placeholders", () => {
    const msgs: ChatHistoryMessage[] = [
      { role: "user", content: "U1" },
      { role: "assistant", content: "First", model: "model-a", metrics: counted(500, 10) },
      { role: "user", content: "Next question" },
      { role: "assistant", content: "가".repeat(300), createdAt: 2000, metrics: { pp: {}, tg: { tokens: 550 } } },
      { role: "assistant", content: "", reasoning: "" },
    ];
    expect(conversationContext(msgs, "model-a")).toEqual({
      tokens: 500 + 14 + estimateMessageTokens({ role: "user", content: "Next question" }) + 554,
      index: 1,
      model: "model-a",
    });
  });
});

describe("silentCutSize", () => {
  it("detects a large prompt drop (Condition A) and returns the counted prompt without decode tokens", () => {
    expect(silentCutSize(counted(1500, 800), 3000)).toBe(1500);
    expect(silentCutSize(counted(900, 50), 3000)).toBeNull();
    // Cached tokens added back show the engine processed the full prompt.
    expect(silentCutSize(counted(1500, 50, { cachedTokens: 1400 }), 3000)).toBeNull();
  });

  it("detects a plateau when the prompt grew significantly without engine count growth (Condition B)", () => {
    const previous = { contextTokens: 2048, promptEstimate: 2000 };
    expect(silentCutSize(counted(2048, 40, { promptEstimate: 2400 }), 2400, previous)).toBe(2048);
    // Normal growth does not trigger plateau detection.
    expect(silentCutSize(counted(2450, 40, { promptEstimate: 2400 }), 2400, previous)).toBeNull();
    // Small prompt change does not trigger plateau detection.
    expect(silentCutSize(counted(2048, 40, { promptEstimate: 2100 }), 2100, previous)).toBeNull();
  });
});
