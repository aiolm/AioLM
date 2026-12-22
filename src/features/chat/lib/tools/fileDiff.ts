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

/** Count lines without allocating an array for every line of a large file. */
function lineCount(text: string): number {
  if (text.length === 0) return 0;
  let count = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) count += 1;
  }
  return text.endsWith("\n") ? count - 1 : count;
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

/**
 * A bounded preview of a file diff. Counts describe the whole input; only the
 * rendered lines are capped. Very large inputs use the same whole-replacement
 * fallback as the existing edit preview, without building an LCS matrix.
 */
export function diffFile(
  before: string,
  current: string,
  previewLines = DEFAULT_PREVIEW_LINES,
): FileDiff {
  const limit = Math.max(1, Math.floor(previewLines));
  const beforeCount = lineCount(before);
  const currentCount = lineCount(current);
  if (before.length + current.length > MAX_LCS_INPUT_CHARS || beforeCount * currentCount > DIFF_CELL_LIMIT) {
    return wholeReplacement(before, current, limit);
  }
  const lines = diffFileLines(before, current);
  let additions = 0;
  let deletions = 0;
  for (const line of lines) {
    if (line.kind === "added") additions += 1;
    else if (line.kind === "removed") deletions += 1;
  }
  return {
    lines: lines.slice(0, limit),
    additions,
    deletions,
    truncated: lines.length > limit,
    wholeReplacement: false,
  };
}
