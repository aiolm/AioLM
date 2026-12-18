// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { StreamTimings, StreamUsage } from "../api/sse";
import { buildResponseMetrics, combineResponseMetrics, sanitizeResponseMetrics, type ResponseMetrics } from "./metrics";

describe("response metrics", () => {
  it("keeps server phase counts and rates separate from client request time", () => {
    expect(buildResponseMetrics(
      { prompt_tokens: 1600, completion_tokens: 240, prompt_tokens_details: { cached_tokens: 64 } },
      { prompt_n: 1536, prompt_ms: 800, prompt_per_second: 1919.5, predicted_n: 256, predicted_ms: 4000, predicted_per_second: 63.9, cache_n: 63 },
      { preparationMs: 3000, firstTokenMs: 900, requestMs: 5000 },
    )).toEqual({
      pp: { tokens: 1536, durationMs: 800, tokensPerSecond: 1919.5 },
      tg: { tokens: 256, durationMs: 4000, tokensPerSecond: 63.9 },
      cachedTokens: 63, preparationMs: 3000, firstTokenMs: 900, requestMs: 5000,
      // llama.cpp's processed and cached parts make up the context.
      contextTokens: 1599,
    });
  });

  it("derives rates only from matching phase durations and subtracts a known cache count", () => {
    expect(buildResponseMetrics(
      { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 30 } },
      { prompt_ms: 200, predicted_ms: 1000 },
    )).toEqual({
      pp: { tokens: 400, durationMs: 200, tokensPerSecond: 2000 },
      tg: { tokens: 50, durationMs: 1000, tokensPerSecond: 50 },
      cachedTokens: 600, contextTokens: 1000,
    });
  });

  it("leaves PP unknown when only a total prompt count is supplied", () => {
    expect(buildResponseMetrics({ prompt_tokens: 1000, completion_tokens: 10 }, undefined, { firstTokenMs: 100, requestMs: 200 })).toEqual({
      pp: {}, tg: { tokens: 10 }, firstTokenMs: 100, requestMs: 200, contextTokens: 1000,
    });
    expect(buildResponseMetrics({ prompt_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } }, undefined)).toEqual({ pp: {}, tg: {}, cachedTokens: 4, contextTokens: 2 });
    expect(buildResponseMetrics({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: null }, undefined))
      .toEqual({ pp: {}, tg: { tokens: 10 }, contextTokens: 100 });
  });

  it("uses vLLM's decode interval without presenting overall throughput or TTFT as a phase measurement", () => {
    expect(buildResponseMetrics(
      { prompt_tokens: 100, completion_tokens: 11, prompt_tokens_details: { cached_tokens: 20 } },
      undefined,
      { firstTokenMs: 850, requestMs: 1100 },
      { generation_time_ms: 200, time_to_first_token_ms: 800, queue_time_ms: 40, tokens_per_second: 11, mean_itl_ms: 20 },
    )).toEqual({
      pp: { tokens: 80 }, tg: { tokens: 11, durationMs: 200, tokensPerSecond: 50 },
      cachedTokens: 20, firstTokenMs: 850, requestMs: 1100, contextTokens: 100,
    });
  });

  it("keeps native phase timings authoritative when per-request telemetry is also present", () => {
    expect(buildResponseMetrics(
      { completion_tokens: 11 },
      { predicted_n: 10, predicted_ms: 100, predicted_per_second: 99 },
      {},
      { generation_time_ms: 200, tokens_per_second: 1 },
    ).tg).toEqual({ tokens: 10, durationMs: 100, tokensPerSecond: 99 });
  });

  it("does not invent decode speed from absent, invalid or zero vLLM intervals", () => {
    expect(buildResponseMetrics({ completion_tokens: 1 }, undefined, {}, { generation_time_ms: 0, tokens_per_second: 100 }).tg)
      .toEqual({ tokens: 1, durationMs: 0 });
    expect(buildResponseMetrics({ completion_tokens: 1 }, undefined, {}, { generation_time_ms: 20 }).tg)
      .toEqual({ tokens: 1, durationMs: 20, tokensPerSecond: 0 });
    expect(buildResponseMetrics(undefined, undefined, {}, { generation_time_ms: 20 }).tg)
      .toEqual({ durationMs: 20 });
    expect(buildResponseMetrics({ completion_tokens: 2 }, undefined, {}, { generation_time_ms: null, tokens_per_second: 100 }).tg)
      .toEqual({ tokens: 2 });
    expect(buildResponseMetrics({ completion_tokens: 2 }, undefined, {}, { generation_time_ms: -1 }).tg)
      .toEqual({ tokens: 2 });
  });

  it("preserves zero counts and durations without dividing by zero", () => {
    expect(buildResponseMetrics(
      { prompt_tokens: 10, completion_tokens: 0, prompt_tokens_details: { cached_tokens: 10 } },
      { prompt_ms: 0, predicted_ms: 0 },
      { preparationMs: 0, firstTokenMs: 0, requestMs: 0 },
    )).toEqual({
      pp: { tokens: 0, durationMs: 0 }, tg: { tokens: 0, durationMs: 0 },
      cachedTokens: 10, preparationMs: 0, firstTokenMs: 0, requestMs: 0, contextTokens: 10,
    });
    expect(buildResponseMetrics(undefined, { predicted_n: 0, predicted_ms: 100 }).tg.tokensPerSecond).toBe(0);
    expect(buildResponseMetrics(undefined, { predicted_n: 1, predicted_ms: 0, predicted_per_second: 0 }).tg.tokensPerSecond).toBe(0);
  });

  it("rejects malformed values and falls back to valid server fields", () => {
    const timings = {
      prompt_n: 1.5, prompt_ms: "20", prompt_per_second: Infinity,
      predicted_n: -2, predicted_ms: 1000, predicted_per_second: NaN, cache_n: "0",
    } as unknown as StreamTimings;
    expect(buildResponseMetrics(
      { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
      timings, { firstTokenMs: -1, requestMs: Infinity },
    )).toEqual({ pp: { tokens: 100 }, tg: { tokens: 20, durationMs: 1000, tokensPerSecond: 20 }, cachedTokens: 0, contextTokens: 100 });
    expect(buildResponseMetrics(
      { completion_tokens: "20" } as unknown as StreamUsage,
      { predicted_n: Number.MAX_VALUE, predicted_ms: Number.MIN_VALUE },
    ).tg).toEqual({ durationMs: Number.MIN_VALUE });
    expect(buildResponseMetrics(undefined, { predicted_n: 1, predicted_ms: Number.MIN_VALUE }).tg.tokensPerSecond).toBeUndefined();
  });

  it("keeps cached prompt tokens in contextTokens when timings.prompt_n arrives without timings.cache_n, and supports input/output tokens", () => {
    expect(buildResponseMetrics(
      { prompt_tokens: 1000, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 600 } },
      { prompt_n: 400, predicted_n: 80 },
    )).toEqual({
      pp: { tokens: 400 }, tg: { tokens: 80 }, cachedTokens: 600, contextTokens: 1000,
    });
    expect(buildResponseMetrics(
      undefined,
      { prompt_n: 400, predicted_n: 80 },
    )).toEqual({
      pp: { tokens: 400 }, tg: { tokens: 80 }, contextTokens: 400,
    });
    expect(buildResponseMetrics(
      { input_tokens: 320, output_tokens: 45 },
      undefined,
    )).toEqual({
      pp: {}, tg: { tokens: 45 }, contextTokens: 320,
    });
  });
});

describe("persisted response metrics", () => {
  it("retains valid measurements and removes malformed and unknown fields", () => {
    const stored = {
      pp: { tokens: 0, durationMs: 2.5, tokensPerSecond: Infinity, extra: "discard" },
      tg: { tokens: 2.5, durationMs: -1, tokensPerSecond: 2.5 },
      cachedTokens: 0, contextTokens: 4096, preparationMs: "10", firstTokenMs: 0, requestMs: NaN, extra: { unexpected: true },
    };
    expect(sanitizeResponseMetrics(stored)).toEqual({
      pp: { tokens: 0, durationMs: 2.5 }, tg: { tokensPerSecond: 2.5 }, cachedTokens: 0, contextTokens: 4096, firstTokenMs: 0,
    });
    expect(stored.pp.extra).toBe("discard");
  });

  it("restores partial observations and leaves missing measurements absent", () => {
    expect(sanitizeResponseMetrics({ requestMs: 20 })).toEqual({ pp: {}, tg: {}, requestMs: 20 });
    const valid = buildResponseMetrics(undefined, { prompt_n: 12, predicted_n: 4, predicted_ms: 200 });
    expect(sanitizeResponseMetrics(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
  });

  it.each([undefined, null, [], "metrics", {}, { pp: {}, tg: {} }, { pp: [], tg: { tokens: "4" }, requestMs: -1 }])(
    "ignores records without usable measurements: %j", (value) => {
      expect(sanitizeResponseMetrics(value)).toBeUndefined();
    },
  );

  it("retains valid promptEstimate values and discards invalid ones across builds and combines", () => {
    const built = buildResponseMetrics({ prompt_tokens: 120 }, undefined, { promptEstimate: 100 });
    expect(built.promptEstimate).toBe(100);
    expect(buildResponseMetrics({ prompt_tokens: 120 }, undefined, { promptEstimate: -5 }).promptEstimate).toBeUndefined();
    expect(buildResponseMetrics({ prompt_tokens: 120 }, undefined, { promptEstimate: 10.5 }).promptEstimate).toBeUndefined();
    expect(sanitizeResponseMetrics({ pp: {}, tg: {}, contextTokens: 120, promptEstimate: 100 })).toEqual({
      pp: {}, tg: {}, contextTokens: 120, promptEstimate: 100,
    });
    expect(sanitizeResponseMetrics({ pp: {}, tg: {}, contextTokens: 120, promptEstimate: -1 })).toEqual({
      pp: {}, tg: {}, contextTokens: 120,
    });
    const combined = combineResponseMetrics([
      { pp: {}, tg: {}, contextTokens: 100, promptEstimate: 90 },
      { pp: {}, tg: {}, contextTokens: 250, promptEstimate: 210 },
    ]);
    expect(combined).toMatchObject({ contextTokens: 250, promptEstimate: 210 });
  });
});

describe("reply metrics across tool-call requests", () => {
  const toolRequest: ResponseMetrics = {
    pp: { tokens: 1000, durationMs: 500, tokensPerSecond: 2000 },
    tg: { tokens: 40, durationMs: 800, tokensPerSecond: 50 },
    preparationMs: 300, firstTokenMs: 520, requestMs: 1400, cachedTokens: 0, contextTokens: 1000,
  };
  const answerRequest: ResponseMetrics = {
    pp: { tokens: 200, durationMs: 400, tokensPerSecond: 500 },
    tg: { tokens: 60, durationMs: 1200, tokensPerSecond: 50 },
    preparationMs: 0, firstTokenMs: 410, requestMs: 1700, cachedTokens: 1040, contextTokens: 1240,
  };

  it("shows a single request exactly as measured, without a breakdown", () => {
    expect(combineResponseMetrics([], toolRequest)).toEqual(toolRequest);
    expect(combineResponseMetrics([toolRequest])).toEqual(toolRequest);
    expect(combineResponseMetrics([])).toBeUndefined();
  });

  it("adds up counts and durations, weighs rates by tokens and keeps each request", () => {
    expect(combineResponseMetrics([toolRequest, answerRequest])).toEqual({
      pp: { tokens: 1200, durationMs: 900, tokensPerSecond: 1200 / 0.9 },
      tg: { tokens: 100, durationMs: 2000, tokensPerSecond: 50 },
      preparationMs: 300, firstTokenMs: 520, requestMs: 3100, cachedTokens: 1040, contextTokens: 1240,
      requests: [toolRequest, answerRequest],
    });
  });

  it("weighs each request by its own reported rate rather than its duration", () => {
    // vLLM-style decode: 11 tokens timed over 10 intervals reports 10 tok/s over 1 s.
    const combined = combineResponseMetrics([
      { pp: {}, tg: { tokens: 11, durationMs: 1000, tokensPerSecond: 10 } },
      { pp: {}, tg: { tokens: 0, durationMs: 0, tokensPerSecond: 0 } },
    ]);
    expect(combined?.tg).toEqual({ tokens: 11, durationMs: 1000, tokensPerSecond: 10 });
  });

  it("leaves a total unknown when a finished request did not report its part", () => {
    const combined = combineResponseMetrics([{ ...toolRequest, pp: { tokens: 1000 } }, answerRequest]);
    expect(combined?.pp).toEqual({ tokens: 1200 });
    expect(combined?.tg).toEqual({ tokens: 100, durationMs: 2000, tokensPerSecond: 50 });
  });

  it("keeps earlier totals while the current request has not reported a phase yet", () => {
    const waiting: ResponseMetrics = { pp: {}, tg: {}, preparationMs: 0, requestMs: 150 };
    const combined = combineResponseMetrics([toolRequest], waiting);
    expect(combined?.pp).toEqual(toolRequest.pp);
    expect(combined?.tg).toEqual(toolRequest.tg);
    expect(combined?.requestMs).toBe(1550);
    expect(combined?.requests).toEqual([toolRequest, waiting]);
    const prefilled = combineResponseMetrics([toolRequest], { ...waiting, pp: { tokens: 200, durationMs: 400, tokensPerSecond: 500 } });
    expect(prefilled?.tg).toEqual(toolRequest.tg);
    expect(prefilled?.pp).toEqual({ tokens: 1200, durationMs: 900, tokensPerSecond: 1200 / 0.9 });
  });

  it("restores a stored breakdown and drops one that is malformed or oversized", () => {
    const stored = combineResponseMetrics([toolRequest, answerRequest]);
    expect(sanitizeResponseMetrics(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    const { requests: _requests, ...totals } = stored!;
    expect(sanitizeResponseMetrics({ ...stored, requests: [toolRequest, "broken"] })).toEqual(totals);
    expect(sanitizeResponseMetrics({ ...stored, requests: [toolRequest] })).toEqual(totals);
    // A reply paused at the default 100 tool rounds and continued once.
    const continued = Array.from({ length: 201 }, () => toolRequest);
    expect(sanitizeResponseMetrics({ ...stored, requests: continued })?.requests).toEqual(continued);
    expect(sanitizeResponseMetrics({ ...stored, requests: Array.from({ length: 257 }, () => toolRequest) })).toEqual(totals);
    expect(sanitizeResponseMetrics({ ...stored, requests: [{ ...toolRequest, requests: [answerRequest] }, answerRequest] })?.requests)
      .toEqual([toolRequest, answerRequest]);
  });

  it("preserves cachedTokens, contextTokens, and promptEstimate from completed rounds while current has not reported them", () => {
    const completed: ResponseMetrics = {
      pp: { tokens: 100, durationMs: 50, tokensPerSecond: 2000 },
      tg: { tokens: 20, durationMs: 400, tokensPerSecond: 50 },
      preparationMs: 100, firstTokenMs: 60, requestMs: 500,
      cachedTokens: 400, contextTokens: 1200, promptEstimate: 1100,
    };
    const waiting: ResponseMetrics = { pp: {}, tg: {}, preparationMs: 0, requestMs: 150, promptEstimate: 1350 };
    expect(combineResponseMetrics([completed], waiting)).toEqual({
      pp: completed.pp,
      tg: completed.tg,
      preparationMs: 100,
      firstTokenMs: 60,
      requestMs: 650,
      cachedTokens: 400,
      contextTokens: 1200,
      promptEstimate: 1350,
      requests: [completed, waiting],
    });
    const withoutEstimate: ResponseMetrics = { pp: {}, tg: {}, preparationMs: 0, requestMs: 150 };
    expect(combineResponseMetrics([completed], withoutEstimate)?.promptEstimate).toBe(1100);
  });

  it("keeps earlier phase rate intact when current has partial phase tokens without a rate", () => {
    const completed: ResponseMetrics = {
      pp: { tokens: 100, durationMs: 50, tokensPerSecond: 2000 },
      tg: { tokens: 20, durationMs: 400, tokensPerSecond: 50 },
    };
    const tokenOne = combineResponseMetrics([completed], { pp: {}, tg: { tokens: 1, durationMs: 0 } });
    expect(tokenOne?.tg).toEqual({ tokens: 21, durationMs: 400, tokensPerSecond: 50 });

    const usageOnly = combineResponseMetrics([completed], { pp: {}, tg: { tokens: 5 } });
    expect(usageOnly?.tg).toEqual({ tokens: 25, durationMs: 400, tokensPerSecond: 50 });

    const settled = combineResponseMetrics([completed], { pp: {}, tg: { tokens: 10, durationMs: 100, tokensPerSecond: 100 } });
    expect(settled?.tg).toEqual({ tokens: 30, durationMs: 500, tokensPerSecond: 60 });
  });
});
