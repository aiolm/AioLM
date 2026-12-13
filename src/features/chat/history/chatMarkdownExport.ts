import type { ChatHistoryMessage } from "../../../shared/api/conversationTypes";
import type { Locale } from "../../../shared/i18n/i18nCatalog";
import { normalizeDisplayPath, normalizeDisplayText } from "../../../shared/lib/displayPaths";
import { chatToolCopy } from "../copy/chatToolCopy";

const ROLE_LABELS: Record<Locale, { user: string; assistant: string; attachments: string }> = {
  en: { user: "User", assistant: "Assistant", attachments: "Attachments" },
  ko: { user: "사용자", assistant: "어시스턴트", attachments: "첨부" },
  ja: { user: "ユーザー", assistant: "アシスタント", attachments: "添付" },
  zh: { user: "用户", assistant: "助手", attachments: "附件" },
};

/** Exports the active conversation into clean Markdown without inline base64 data. */
export function formatConversationMarkdown(
  title: string,
  messages: readonly ChatHistoryMessage[],
  locale: Locale = "en",
): string {
  const safeTitle = normalizeDisplayText(title).trim() || "Conversation";
  if (messages.length === 0) return `# ${safeTitle}\n`;

  const labels = ROLE_LABELS[locale] ?? ROLE_LABELS.en;
  const sections = messages.map((message) => {
    const roleHeading = message.role === "user" ? labels.user : labels.assistant;
    const modelSuffix = message.role === "assistant" && message.model?.trim()
      ? ` (${normalizeDisplayText(message.model.trim())})`
      : "";
    const attachmentNames = [
      ...(message.documents ?? []).map((doc) => normalizeDisplayPath(doc.name)),
      ...(message.images ?? []).map((image) => normalizeDisplayPath(image.name)),
    ].filter(Boolean);
    const lines = [`## ${roleHeading}${modelSuffix}`];
    if (attachmentNames.length > 0) {
      lines.push(`_${labels.attachments}: ${attachmentNames.join(", ")}_`);
    }
    // Tool calls read as a list, with the text written before each batch.
    for (const row of message.role === "assistant" ? message.tools ?? [] : []) {
      const copy = chatToolCopy[locale] ?? chatToolCopy.en;
      if (row.note?.trim()) lines.push(row.note.trim());
      const name = row.source === "skill" ? copy.readSkill : row.source === "mcp" ? copy.mcpTool : copy.toolNames[row.name] ?? row.name;
      const target = row.summary ? ` \`${normalizeDisplayText(row.summary).replace(/`/g, "'")}\`` : "";
      lines.push(`- ${name}${target} · ${copy.status[row.status]}`);
    }
    const body = message.content.trim();
    if (body) lines.push(body);
    return lines.join("\n\n");
  });

  return `# ${safeTitle}\n\n${sections.join("\n\n")}\n`;
}
