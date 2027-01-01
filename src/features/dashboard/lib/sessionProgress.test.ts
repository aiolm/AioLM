// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ActiveRequestProgress, SessionTelemetry } from "@/shared/api/telemetry";
import { dashboardCopy } from "../copy/dashboardCopy";
import { buildSessionActivity } from "./sessionProgress";

const copy = dashboardCopy.en.activity;

function makeSession(overrides: Partial<SessionTelemetry> = {}): SessionTelemetry {
  return {
    id: "default",
    name: "Default",
    state: "running",
    provider: "llama.cpp",
    model: "Synthetic-Main.gguf",
    activeRequests: 0,
    idleSeconds: 0,
    throughput: {
      completedRequests: 0,
      totalPromptTokens: 0,
      totalDecodeTokens: 0,
    },
    ...overrides,
  };
}

function makeReq(overrides: Partial<ActiveRequestProgress> = {}): ActiveRequestProgress {
  return {
    id: "req-1",
    sessionId: "default",
    model: "Synthetic-Main.gguf",
    source: "chat",
    endpoint: "chat",
    phase: "prefill",
    startedAtMs: 1_700_000_000_000,
    elapsedMs: 1200,
    ...overrides,
  };
}

describe("buildSessionActivity", () => {
  it("returns null when a session has no running or queued requests", () => {
    expect(
      buildSessionActivity(
        makeSession({
          activeRequests: 0,
          queue: { running: 0, queued: 0, slotCapacity: 2, source: "engine", slots: [] },
        }),
        [],
        copy,
      ),
    ).toBeNull();
  });

  it("renders a single determinate prompt progress line without Prefill/Decode words", () => {
    const result = buildSessionActivity(
      makeSession({
        activeRequests: 1,
        queue: {
          running: 1,
          queued: 0,
          slotCapacity: 2,
          source: "engine",
          slots: [
            {
              slotId: 0,
              phase: "prefill",
              promptTokensProcessed: 2048,
              promptTokensTotal: 4096,
              decodedTokens: 0,
            },
          ],
        },
      }),
      [makeReq({ phase: "prefill" })],
      copy,
    );
    expect(result).toEqual({
      items: [
        {
          key: "slot-0-t",
          indexLabel: null,
          percent: 50,
          label: "Processing prompt",
          note: "50%, 2,048 / 4,096 tokens",
          tone: "prompt",
        },
      ],
      overflow: 0,
    });
    expect(result?.items[0]?.label).not.toMatch(/Prefill|Decode/i);
  });

  it("omits the bar for unbounded generation and shows a determinate bar only when maxTokens is known", () => {
    const unbounded = buildSessionActivity(
      makeSession({
        activeRequests: 1,
        queue: { running: 1, queued: null, slotCapacity: null, source: "relay", slots: [] },
      }),
      [makeReq({ phase: "decoding", decodedTokens: 64, maxTokens: null, liveTps: 42.5 })],
      copy,
    );
    expect(unbounded).toEqual({
      items: [
        {
          key: "req-1",
          indexLabel: null,
          percent: null,
          label: "Generating",
          note: "64 tokens, 42.5 tok/s",
          tone: "generating",
        },
      ],
      overflow: 0,
    });

    const bounded = buildSessionActivity(
      makeSession({
        activeRequests: 1,
        queue: {
          running: 1,
          queued: 0,
          slotCapacity: 1,
          source: "engine",
          slots: [{ slotId: 0, phase: "decoding", decodedTokens: 64, maxTokens: 128 }],
        },
      }),
      [],
      copy,
    );
    expect(bounded).toEqual({
      items: [
        {
          key: "slot-0-t",
          indexLabel: null,
          percent: null,
          label: "Generating",
          note: "64 / 128 tokens",
          tone: "generating",
        },
      ],
      overflow: 0,
    });
  });

  it("keeps concurrent slots on separate numbered lines and caps visible items at 4 with overflow", () => {
    const result = buildSessionActivity(
      makeSession({
        activeRequests: 5,
        queue: {
          running: 5,
          queued: 1,
          slotCapacity: 5,
          source: "engine",
          slots: [
            { slotId: 0, taskId: 1, phase: "prefill", promptTokensProcessed: 2048, promptTokensTotal: 4096 },
            { slotId: 1, taskId: 2, phase: "decoding", decodedTokens: 64, maxTokens: 128 },
            { slotId: 2, taskId: 3, phase: "decoding", decodedTokens: 12, maxTokens: null },
            { slotId: 3, taskId: 4, phase: "decoding", decodedTokens: 30, maxTokens: null },
            { slotId: 4, taskId: 5, phase: "decoding", decodedTokens: 50, maxTokens: null },
          ],
        },
      }),
      [
        makeReq({ id: "a", phase: "prefill" }),
        makeReq({ id: "b", phase: "decoding", liveTps: 42.5 }),
        makeReq({ id: "q", phase: "queued" }),
      ],
      copy,
    );
    expect(result?.items).toHaveLength(4);
    expect(result?.overflow).toBe(1);
    expect(result?.items[0]).toMatchObject({
      indexLabel: "#1",
      percent: 50,
      label: "Processing prompt",
          note: "50%, 2,048 / 4,096 tokens",
      tone: "prompt",
    });
    expect(result?.items[1]).toMatchObject({
      indexLabel: "#2",
      percent: null,
      label: "Generating",
      note: "64 / 128 tokens, 42.5 tok/s",
      tone: "generating",
    });
    for (const item of result?.items ?? []) {
      expect(`${item.label} ${item.note}`).not.toMatch(/Prefill|Decode/i);
    }
  });

  it("returns null for metrics-only sessions without token progress so slot occupancy is never disguised as a progress bar", () => {
    expect(
      buildSessionActivity(
        makeSession({
          provider: "vllm",
          activeRequests: 2,
          queue: { running: 2, queued: 3, slotCapacity: 4, source: "engine", slots: [] },
        }),
        [],
        copy,
      ),
    ).toBeNull();
  });

  it("shows elapsed text without a bar for preparing/tool/processing items and omits bare zero-elapsed entries", () => {
    const withElapsed = buildSessionActivity(
      makeSession({
        activeRequests: 2,
        queue: { running: 2, queued: null, slotCapacity: null, source: "relay", slots: [] },
      }),
      [
        makeReq({ id: "p", phase: "preparing", elapsedMs: 1200 }),
        makeReq({ id: "t", phase: "tool", elapsedMs: 800 }),
        makeReq({ id: "bare", phase: "processing", elapsedMs: 0 }),
      ],
      copy,
    );
    expect(withElapsed).toEqual({
      items: [
        { key: "p", indexLabel: "#1", percent: null, label: "Preparing", note: "1.2 s", tone: "processing" },
        { key: "t", indexLabel: "#2", percent: null, label: "Running tool", note: "0.8 s", tone: "tool" },
        { key: "bare", indexLabel: "#3", percent: null, label: "Processing", note: "", tone: "processing" },
      ],
      overflow: 0,
    });
  });

  it("shows Generating for decoding requests without token counts and hides activity for non-running sessions", () => {
    expect(buildSessionActivity(
      makeSession({ state: "crashed", activeRequests: 1 }),
      [makeReq({ phase: "processing", elapsedMs: 500 })],
      copy,
    )).toBeNull();
    expect(buildSessionActivity(
      makeSession({
        provider: "vllm",
        activeRequests: 1,
        queue: { running: 1, queued: null, slotCapacity: null, source: "relay", slots: [] },
      }),
      [makeReq({ phase: "decoding", decodedTokens: null, elapsedMs: 900 })],
      copy,
    )).toEqual({
      items: [{ key: "req-1", indexLabel: null, percent: null, label: "Generating", note: "0.9 s", tone: "generating" }],
      overflow: 0,
    });
  });
});
