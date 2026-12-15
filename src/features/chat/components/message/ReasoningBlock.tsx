import type { Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";

interface ReasoningBlockProps {
  reasoning: string;
  expandReasoning?: boolean;
  locale: Locale;
}

/** Expandable thinking trace; clicking its body folds it away unless selecting text. */
export default function ReasoningBlock({ reasoning, expandReasoning = false, locale }: ReasoningBlockProps) {
  return (
    // React applies `open` only when the setting changes, so a block the
    // reader folded or unfolded stays that way through streaming updates.
    <details open={expandReasoning} className="chat-reasoning">
      <summary className="cursor-pointer select-none font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-focus)] ui-color-faint">
        {translate(locale, "chat.thinking")}
      </summary>
      {/* The body collapses on click too, so a long trace can be put away
          from wherever the reader's eye already is. Copying text out of it
          still works: a click that ends a selection is not a toggle. */}
      <button
        type="button"
        className="chat-reasoning-body mt-1.5 block select-text whitespace-pre-wrap break-words text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ui-focus)]"
        onClick={(event) => {
          if (!window.getSelection()?.isCollapsed) return;
          const details = event.currentTarget.closest("details");
          if (details) details.open = false;
        }}
      >{reasoning}</button>
    </details>
  );
}
