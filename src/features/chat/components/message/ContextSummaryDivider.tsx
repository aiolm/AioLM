import { useState } from "react";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatContextCopy } from "../../copy/chatContextCopy";
import ChatMarkdown from "./ChatMarkdown";

/**
 * Marks where a summary takes over: the messages above stay on screen, but
 * requests send the summary in their place. The summary itself can be read.
 */
export default function ContextSummaryDivider({ summary, locale }: { summary: string; locale: Locale }) {
  const copy = chatContextCopy[locale];
  const [open, setOpen] = useState(false);
  return (
    <details className="chat-summary-divider" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="chat-summary-divider-label">{copy.summaryDivider}</span>
        <span className="chat-summary-divider-toggle">{open ? copy.hideSummary : copy.showSummary}</span>
      </summary>
      {open && <div className="chat-summary-divider-body">
        <ChatMarkdown source={summary} locale={locale} />
      </div>}
    </details>
  );
}
