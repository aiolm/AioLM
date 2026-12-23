export const PASTE_COLLAPSE_MIN_LINES = 10;
export const PASTE_COLLAPSE_MIN_CHARS = 800;

/** Long text pasted at an edge is collapsed; an in-sentence paste stays inline. */
export function shouldCollapsePaste(pastedText: string, before = "", after = ""): boolean {
  const lines = pastedText.replace(/\r\n?/g, "\n").split("\n").length;
  const longEnough = lines >= PASTE_COLLAPSE_MIN_LINES || pastedText.length >= PASTE_COLLAPSE_MIN_CHARS;
  const middleOfSentence = before.trim().length > 0 && after.trim().length > 0;
  return longEnough && !middleOfSentence;
}
