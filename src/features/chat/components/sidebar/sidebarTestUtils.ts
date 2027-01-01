import { fireEvent, screen, within } from "@testing-library/react";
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

/** The title in the conversation header, which opens and closes the conversation list. */
export const conversationsButton = () => document.getElementById("chat-thread-toggle-button") as HTMLButtonElement;

/** Queries inside the conversation list, where the open conversation's title also appears in the header. */
export const threadList = () => within(document.getElementById("chat-thread-panel")!);
