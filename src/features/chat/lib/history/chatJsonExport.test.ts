import { describe, expect, it } from "vitest";
import type { ChatHistoryMessage, ChatThread } from "@/shared/api/types/conversations";
import { CONVERSATION_JSON_EXPORT_SCHEMA, formatConversationJson } from "./chatJsonExport";

const exportedAt = "2026-12-23T04:41:53.000Z";
const thread: ChatThread = {
  id: "thread-1",
  title: "Synthetic conversation",
  systemPrompt: "Be concise.",
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_001_000,
  projectId: "local-project",
  sessionId: "local-session",
  branchOf: "source-thread",
  pinned: true,
  messages: [],
};

interface ExportedMessage {
  model?: string;
  retry?: unknown;
  fileChanges?: unknown;
  attachments: {
    documents: Array<Record<string, unknown>>;
    media: Array<Record<string, unknown>>;
  };
  citations: Array<Record<string, unknown>>;
  metrics: { requestMs?: number };
}

interface ExportedJson {
  schema: string;
  exportedAt: string;
  conversation: {
    projectId?: unknown;
    sessionId?: unknown;
    title: string;
    messages: ExportedMessage[];
  };
}

function parseExport(serialized: string): ExportedJson {
  const value: unknown = JSON.parse(serialized);
  return value as ExportedJson;
}

describe("JSON conversation export", () => {
  it("keeps useful message data while excluding local and inline internals", () => {
    const message: ChatHistoryMessage = {
      role: "assistant",
      content: "Answer",
      model: "C:\\models\\Synthetic.gguf",
      images: [{
        name: "chart.png",
        dataUrl: "data:image/png;base64,AAAA",
        mime: "image/png",
        sizeBytes: 4,
        preparation: { kind: "transcription", text: "internal frame", sessionId: "session", model: "model" },
      }],
      documents: [{ name: "notes.md", path: "C:\\work\\notes.md", text: "1234" }],
      citations: [{ name: "notes.md", path: "C:\\work\\notes.md", offset: 0, score: 0.5 }],
      tools: [{
        id: "call-1", name: "read", source: "builtin", summary: "notes.md", status: "done",
        links: [{ title: "Source", url: "https://example.com" }],
      }],
      retry: { version: 1, unavailable: "local-instructions" },
      fileChanges: { turnId: "turn-1" },
      metrics: { pp: {}, tg: {}, requestMs: 800 },
    };
    const serialized = formatConversationJson(thread, [message], exportedAt);
    const parsed = parseExport(serialized);
    expect(parsed.schema).toBe(CONVERSATION_JSON_EXPORT_SCHEMA);
    expect(parsed.exportedAt).toBe(exportedAt);
    expect(parsed.conversation.projectId).toBeUndefined();
    expect(parsed.conversation.sessionId).toBeUndefined();
    expect(parsed.conversation.messages).toHaveLength(1);
    const exported = parsed.conversation.messages[0]!;
    expect(exported.model).not.toContain("C:");
    expect(exported.model).toContain("Synthetic");
    expect(exported.retry).toBeUndefined();
    expect(exported.fileChanges).toBeUndefined();
    expect(exported.attachments.documents).toEqual([{ name: "notes.md", charCount: 4 }]);
    expect(exported.attachments.media[0]!).not.toHaveProperty("dataUrl");
    expect(exported.attachments.media[0]!).not.toHaveProperty("preparation");
    expect(exported.citations[0]!).not.toHaveProperty("path");
    expect(exported.metrics.requestMs).toBe(800);
    expect(serialized).not.toContain("AAAA");
    expect(serialized).not.toContain("internal frame");
    expect(serialized).not.toContain("local-instructions");
    expect(serialized).not.toContain("turn-1");
    expect(serialized).not.toContain("C:\\work");
    expect(serialized.endsWith("\n")).toBe(true);
  });

  it("exports an empty conversation with a safe title", () => {
    const parsed = parseExport(formatConversationJson({ ...thread, title: "" }, [], exportedAt));
    expect(parsed.conversation.title).toBe("Conversation");
    expect(parsed.conversation.messages).toEqual([]);
  });

  it("normalizes relative snapshot model labels and tool output text", () => {
    const message: ChatHistoryMessage = {
      role: "assistant",
      content: "Done",
      model: "models--org--synthetic-model/snapshots/0123456789abcdef0123456789abcdef01234567",
      tools: [{
        id: "call-2",
        name: "run",
        source: "builtin",
        summary: "checked",
        status: "done",
        output: "file:///C:/work/file.txt",
        error: "err",
      }],
    };
    const serialized = formatConversationJson(thread, [message], exportedAt);
    expect(serialized).not.toContain("snapshots/");
    expect(serialized).toContain("synthetic-model");
    expect(serialized).toContain("output");
  });
});
