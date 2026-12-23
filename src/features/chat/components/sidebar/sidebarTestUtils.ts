import { fireEvent, screen } from "@testing-library/react";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { chatSidebarCopy, fillSidebarCopy } from "../../copy/chatSidebarCopy";
import { chatTitlePreview } from "../../lib/history/chatThreadTitle";

type MenuItem = "delete" | "rename" | "regenerateTitle" | "pin" | "unpin" | "archive" | "unarchive" | "markUnread" | "markRead" | "copyMarkdown" | "exportMarkdown" | "exportJson";

/** Open a sidebar conversation's `⋯` menu and choose one of its items. */
export function chooseThreadMenuItem(title: string, item: MenuItem, locale: Locale = "en"): void {
  const copy = chatSidebarCopy[locale];
  const menuLabel = fillSidebarCopy(copy.threadMenu, { title: chatTitlePreview(title) });
  const buttons = screen.getAllByRole("button", { name: menuLabel });
  // The sidebar row comes before the header's menu for the same conversation.
  fireEvent.click(buttons[0]!);
  fireEvent.click(screen.getByRole("menuitem", { name: copy[item] }));
}
