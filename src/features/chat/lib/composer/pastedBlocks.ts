export const PASTE_COLLAPSE_MIN_LINES = 10;
export const PASTE_COLLAPSE_MIN_CHARS = 800;

/** Whether the current draft still meets the long-paste collapse threshold. */
export function isLongPasteDraft(text: string): boolean {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").length;
  return lines >= PASTE_COLLAPSE_MIN_LINES || text.length >= PASTE_COLLAPSE_MIN_CHARS;
}

/** Long text pasted at an edge is collapsed; an in-sentence paste stays inline. */
export function shouldCollapsePaste(pastedText: string, before = "", after = ""): boolean {
  const middleOfSentence = before.trim().length > 0 && after.trim().length > 0;
  return isLongPasteDraft(pastedText) && !middleOfSentence;
}
