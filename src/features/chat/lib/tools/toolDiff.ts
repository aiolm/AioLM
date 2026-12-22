export interface DiffLine {
  kind: "same" | "removed" | "added";
  text: string;
}

/** Beyond this many line pairs the table would cost more than the preview is worth. */
export const DIFF_CELL_LIMIT = 250_000;

/**
 * A line diff for the edit approval card: the longest common subsequence of
 * the two texts' lines. Very large inputs show every old line removed and
 * every new line added instead.
 */
function diffLinesInput(text: string, trimFinalEmpty: boolean): string[] {
  if (trimFinalEmpty && text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (trimFinalEmpty && text.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function diffLinesImpl(before: string, after: string, trimFinalEmpty: boolean): DiffLine[] {
  const left = diffLinesInput(before, trimFinalEmpty);
  const right = diffLinesInput(after, trimFinalEmpty);
  if (left.length * right.length > DIFF_CELL_LIMIT) {
    return [...left.map((text) => ({ kind: "removed" as const, text })), ...right.map((text) => ({ kind: "added" as const, text }))];
  }
  const width = right.length + 1;
  const lengths = new Uint32Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = left[i] === right[j]
        ? lengths[(i + 1) * width + j + 1]! + 1
        : Math.max(lengths[(i + 1) * width + j]!, lengths[i * width + j + 1]!);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      lines.push({ kind: "same", text: left[i]! });
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j]! >= lengths[i * width + j + 1]!) {
      lines.push({ kind: "removed", text: left[i]! });
      i += 1;
    } else {
      lines.push({ kind: "added", text: right[j]! });
      j += 1;
    }
  }
  while (i < left.length) lines.push({ kind: "removed", text: left[i++]! });
  while (j < right.length) lines.push({ kind: "added", text: right[j++]! });
  return lines;
}

/** The original edit-preview behavior, including its empty-line semantics. */
export function diffLines(before: string, after: string): DiffLine[] {
  return diffLinesImpl(before, after, false);
}

/** File diffs treat a final line break as a terminator, not an extra line. */
export function diffFileLines(before: string, after: string): DiffLine[] {
  return diffLinesImpl(before, after, true);
}
