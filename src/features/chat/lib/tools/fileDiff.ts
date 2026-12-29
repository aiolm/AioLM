import { DIFF_CELL_LIMIT, diffFileLines, type DiffLine } from "./toolDiff";

export interface FileDiff {
  /** At most the requested number of lines are returned for rendering. */
  lines: DiffLine[];
  additions: number;
  deletions: number;
  truncated: boolean;
  /** True when a large input uses the bounded whole-file fallback. */
  wholeReplacement: boolean;
}

const MAX_LCS_INPUT_CHARS = 200_000;
const DEFAULT_PREVIEW_LINES = 400;
const CONTEXT_LINES = 3;

/** Count lines without allocating an array for every line of a large file. */
function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return text.endsWith("\n") ? count - 1 : count;
}

/** Split logical LF/CRLF lines, treating a trailing line break as a terminator. */
function splitLogicalLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (text.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Iterate logical LF/CRLF lines without allocating the full line array. */
function* textLines(text: string): Generator<string> {
  if (text.length === 0) return;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== 10) continue;
    let end = index;
    if (end > start && text.charCodeAt(end - 1) === 13) end -= 1;
    yield text.slice(start, end);
    start = index + 1;
  }
  if (start < text.length) yield text.slice(start);
}

function takeLines(text: string, limit: number, kind: DiffLine["kind"]): DiffLine[] {
  const lines: DiffLine[] = [];
  if (limit <= 0) return lines;
  for (const textLine of textLines(text)) {
    lines.push({ kind, text: textLine });
    if (lines.length >= limit) break;
  }
  return lines;
}

function wholeReplacement(before: string, current: string, limit: number): FileDiff {
  const beforeCount = lineCount(before);
  const currentCount = lineCount(current);
  const beforeLimit = Math.ceil(limit / 2);
  const currentLimit = limit - beforeLimit;
  return {
    lines: [
      ...takeLines(before, beforeLimit, "removed"),
      ...takeLines(current, currentLimit, "added"),
    ],
    additions: currentCount,
    deletions: beforeCount,
    truncated: beforeCount > beforeLimit || currentCount > currentLimit,
    wholeReplacement: true,
  };
}

/** Keep context lines around changes so edits late in a file stay visible. */
function collectHunkLines(lines: readonly DiffLine[], limit: number): { lines: DiffLine[]; truncated: boolean } {
  const changed = new Array<boolean>(lines.length).fill(false);
  let hasChange = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.kind !== "same") {
      hasChange = true;
      const start = Math.max(0, index - CONTEXT_LINES);
      const end = Math.min(lines.length - 1, index + CONTEXT_LINES);
      for (let at = start; at <= end; at += 1) changed[at] = true;
    }
  }
  if (!hasChange) {
    return {
      lines: lines.slice(0, limit),
      truncated: lines.length > limit,
    };
  }
  const focused: DiffLine[] = [];
  let skipping = false;
  let truncated = false;
  for (let index = 0; index < lines.length; index += 1) {
    if (changed[index]) {
      if (skipping) {
        if (focused.length >= limit) { truncated = true; break; }
        focused.push({ kind: "same", text: "…" });
        skipping = false;
      }
      if (focused.length >= limit) { truncated = true; break; }
      focused.push(lines[index]!);
    } else if (focused.length > 0) {
      skipping = true;
    }
  }
  return { lines: focused, truncated };
}

/**
 * A bounded preview of a file diff. Counts describe the whole input; only the
 * rendered lines are capped. Common prefix and suffix lines are trimmed before
 * checking the LCS limit so localized edits in large files stay exact.
 */
export function diffFile(
  before: string,
  current: string,
  previewLines = DEFAULT_PREVIEW_LINES,
): FileDiff {
  const limit = Math.max(1, Math.floor(previewLines));
  if (before.length === 0) {
    const additions = lineCount(current);
    return {
      lines: takeLines(current, limit, "added"),
      additions,
      deletions: 0,
      truncated: additions > limit,
      wholeReplacement: false,
    };
  }
  if (current.length === 0) {
    const deletions = lineCount(before);
    return {
      lines: takeLines(before, limit, "removed"),
      additions: 0,
      deletions,
      truncated: deletions > limit,
      wholeReplacement: false,
    };
  }
  const beforeLines = splitLogicalLines(before);
  const currentLines = splitLogicalLines(current);
  let prefix = 0;
  const minLength = Math.min(beforeLines.length, currentLines.length);
  while (prefix < minLength && beforeLines[prefix] === currentLines[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < minLength - prefix
    && beforeLines[beforeLines.length - 1 - suffix] === currentLines[currentLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const middleBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const middleCurrent = currentLines.slice(prefix, currentLines.length - suffix);
  if (middleBefore.length === 0 && middleCurrent.length === 0) {
    return {
      lines: beforeLines.slice(0, limit).map((text) => ({ kind: "same" as const, text })),
      additions: 0,
      deletions: 0,
      truncated: beforeLines.length > limit,
      wholeReplacement: false,
    };
  }
  const middleBeforeText = middleBefore.join("\n");
  const middleCurrentText = middleCurrent.join("\n");
  if (
    middleBeforeText.length + middleCurrentText.length > MAX_LCS_INPUT_CHARS
    || middleBefore.length * middleCurrent.length > DIFF_CELL_LIMIT
  ) {
    return wholeReplacement(before, current, limit);
  }
  const middleLines = diffFileLines(middleBeforeText, middleCurrentText);
  let additions = 0;
  let deletions = 0;
  for (const line of middleLines) {
    if (line.kind === "added") additions += 1;
    else if (line.kind === "removed") deletions += 1;
  }
  const leadingContext = beforeLines.slice(Math.max(0, prefix - CONTEXT_LINES), prefix).map((text) => ({ kind: "same" as const, text }));
  const trailingStart = beforeLines.length - suffix;
  const trailingContext = beforeLines.slice(trailingStart, trailingStart + CONTEXT_LINES).map((text) => ({ kind: "same" as const, text }));
  const assembled: DiffLine[] = [...leadingContext, ...middleLines, ...trailingContext];
  const hunked = collectHunkLines(assembled, limit);
  return {
    lines: hunked.lines,
    additions,
    deletions,
    truncated: hunked.truncated,
    wholeReplacement: false,
  };
}
