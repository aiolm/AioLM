// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildChatRequestBody, chatStream } from "./chat";

describe("chatStream return_progress support", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("includes return_progress for llama.cpp and falls back once when an older runtime rejects it", async () => {
    const body = buildChatRequestBody("model.gguf", [{ role: "user", content: "hi" }], {
      temperature: 0.7,
      top_p: 0.9,
      top_k: 40,
      reasoning: "auto",
      reasoning_effort: "default",
    });
    expect(body.return_progress).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response('{"error":"unknown field: return_progress"}', { status: 400 }))
      .mockResolvedValueOnce(
        new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }),
      );

    const url = "http://127.0.0.1:49999/v1";
    const output = await chatStream(
      url,
      "secret",
      "model.gguf",
      [{ role: "user", content: "hi" }],
      { temperature: 0.7, top_p: 0.9, top_k: 40, reasoning: "auto", reasoning_effort: "default" },
      () => undefined,
    );
    expect(output).toBe("ok");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const readBody = (callIndex: number): Record<string, unknown> => {
      const body = fetchSpy.mock.calls[callIndex]![1]?.body;
      if (typeof body !== "string") throw new Error("expected JSON string body");
      return JSON.parse(body) as Record<string, unknown>;
    };
    const firstPayload = readBody(0);
    const secondPayload = readBody(1);
    expect(firstPayload.return_progress).toBe(true);
    expect(secondPayload).not.toHaveProperty("return_progress");

    // Subsequent call to the same URL skips return_progress immediately.
    fetchSpy.mockResolvedValueOnce(
      new Response('data: {"choices":[{"delta":{"content":"again"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }),
    );
    await chatStream(
      url,
      "secret",
      "model.gguf",
      [{ role: "user", content: "hi again" }],
      { temperature: 0.7, top_p: 0.9, top_k: 40, reasoning: "auto", reasoning_effort: "default" },
      () => undefined,
    );
    const thirdPayload = readBody(2);
    expect(thirdPayload).not.toHaveProperty("return_progress");
  });

  it("does not retry or blacklist return_progress for unrelated unknown-field 400 errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response('{"error":"unknown field: top_k"}', { status: 400 }));
    await expect(chatStream(
      "http://127.0.0.1:49998/v1",
      "secret",
      "model.gguf",
      [{ role: "user", content: "hi" }],
      { temperature: 0.7, top_p: 0.9, top_k: 40, reasoning: "auto", reasoning_effort: "default" },
      () => undefined,
    )).rejects.toThrow("HTTP 400");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
