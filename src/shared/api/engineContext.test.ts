import { afterEach, describe, expect, it, vi } from "vitest";

// The shared test setup answers this probe with nothing; these tests need the real one.
vi.unmock("./engineContext.ts");
const { readEngineContextLimit } = await import("./engineContext.ts");

const BASE = "http://127.0.0.1:18080/v1";

/** A synthetic engine that answers the listed paths and 404s the rest. */
function engine(routes: Record<string, unknown>) {
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    return path in routes
      ? new Response(JSON.stringify(routes[path]), { status: 200, headers: { "Content-Type": "application/json" } })
      : new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("readEngineContextLimit", () => {
  it("reads llama.cpp's per-slot size from /props with the session key", async () => {
    const fetcher = engine({ "/props": { default_generation_settings: { n_ctx: 8192 }, total_slots: 2 } });
    await expect(readEngineContextLimit(BASE, "test-key", "model.gguf")).resolves.toBe(8192);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:18080/props");
    expect(init?.headers).toEqual({ Authorization: "Bearer test-key" });
  });

  it("falls back to the model's entry in /v1/models, as vLLM lists max_model_len", async () => {
    engine({ "/v1/models": { data: [{ id: "other", max_model_len: 1024 }, { id: "served", max_model_len: 32768 }] } });
    await expect(readEngineContextLimit(BASE, "", "served")).resolves.toBe(32768);
  });

  it("ignores a model's trained maximum, which the engine may not run with", async () => {
    engine({ "/v1/models": { data: [{ id: "model.gguf", meta: { n_ctx_train: 131072 } }] } });
    await expect(readEngineContextLimit(BASE, "", "model.gguf")).resolves.toBeNull();
  });

  it("reads the loaded model's size from /api/ps when nothing else says", async () => {
    engine({ "/v1/models": { data: [{ id: "chat-model" }] }, "/api/ps": { models: [{ name: "chat-model", model: "chat-model", context_length: 4096 }] } });
    await expect(readEngineContextLimit(BASE, "", "chat-model")).resolves.toBe(4096);
  });

  it("answers null when the engine is unreachable or says nothing usable", async () => {
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async () => { throw new TypeError("connection refused"); }));
    await expect(readEngineContextLimit(BASE, "", "model")).resolves.toBeNull();
    engine({ "/props": { default_generation_settings: { n_ctx: -1 } }, "/v1/models": { data: "not a list" } });
    await expect(readEngineContextLimit(BASE, "", "model")).resolves.toBeNull();
  });
});
