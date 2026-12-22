import { describe, expect, it } from "vitest";
import { isPristineThread, normalizeThread } from "./chatHistorySchema";
import { createChatThread } from "./chatWorkspace";

describe("a conversation's project and pin", () => {
  it("keeps a valid project id and a pin", () => {
    const thread = normalizeThread({ id: "t", title: "T", messages: [], projectId: "0b6f1c2e-aa11-4bd2-9c3e-123456789abc", pinned: true });
    expect(thread?.projectId).toBe("0b6f1c2e-aa11-4bd2-9c3e-123456789abc");
    expect(thread?.pinned).toBe(true);
  });

  it("reads an older conversation, or a malformed field, as a plain chat", () => {
    const older = normalizeThread({ id: "t", title: "T", messages: [] });
    expect(older).not.toHaveProperty("projectId");
    expect(older).not.toHaveProperty("pinned");
    const odd = normalizeThread({ id: "t", title: "T", messages: [], projectId: "../escape", pinned: "yes" });
    expect(odd).not.toHaveProperty("projectId");
    expect(odd).not.toHaveProperty("pinned");
  });

  it("does not reuse a pinned conversation as a new draft", () => {
    const draft = createChatThread(1, "d");
    expect(isPristineThread(draft)).toBe(true);
    expect(isPristineThread({ ...draft, pinned: true })).toBe(false);
  });

  it("retains branch metadata and keeps an empty branch instead of discarding it as a draft", () => {
    const branch = normalizeThread({ id: "branch", title: "T", messages: [], branchOf: "source" });
    expect(branch?.branchOf).toBe("source");
    expect(isPristineThread(branch!)).toBe(false);
  });
});
