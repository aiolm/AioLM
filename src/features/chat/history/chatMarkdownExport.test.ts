import { describe, expect, it } from "vitest";
import { formatConversationMarkdown } from "./chatMarkdownExport";

describe("formatConversationMarkdown", () => {
  it("exports empty and multi-turn conversations with localized roles, model names, and attachment names", () => {
    expect(formatConversationMarkdown("Empty chat", [], "en")).toBe("# Empty chat\n");

    const markdown = formatConversationMarkdown(
      "Synthetic Thread",
      [
        {
          role: "user",
          content: "Summarize the diagram and doc.",
          documents: [{ name: "notes.md", path: "/synthetic/notes.md", text: "Notes" }],
          images: [{ name: "chart.png", dataUrl: "data:image/png;base64,SECRETBASE64" }],
        },
        {
          role: "assistant",
          content: "Here is the summary.",
          model: "models/synthetic-chat.gguf",
        },
      ],
      "ko",
    );

    expect(markdown).toContain("# Synthetic Thread");
    expect(markdown).toContain("## 사용자");
    expect(markdown).toContain("_첨부: notes.md, chart.png_");
    expect(markdown).toContain("## 어시스턴트 (models/synthetic-chat.gguf)");
    expect(markdown).toContain("Here is the summary.");
    expect(markdown).not.toContain("SECRETBASE64");
  });
});
