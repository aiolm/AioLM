import type { AttachmentDirectoryEntry } from "../../../shared/api/commands";

export type ComposerPathSeparator = "/" | "\\";

export interface ComposerPathQuery {
  /** Folder to list, exactly as typed (the native side expands `~`). */
  directory: string;
  /** Typed text up to and including the last separator; completions append to it. */
  base: string;
  /** Partial name after the last separator. */
  prefix: string;
  /** The separator style the user typed, kept in completions. */
  separator: ComposerPathSeparator;
}

/**
 * An `@` query is a path only when it starts at a known root: a drive (`C:\`,
 * `C:/`), a filesystem root or UNC prefix (`/`, `\`), or the home folder
 * (`~`, `~/`, `~\`). Relative paths have no obvious base folder in a chat, so
 * they stay searches of the context entries.
 */
const PATH_ROOT_RE = /^(?:[A-Za-z]:[\\/]|[\\/]|~(?:[\\/]|$))/;
const WORD_BOUNDARY_PREV_RE = /[-_.\s([{/\\]/;

export const MAX_PATH_COMPLETIONS = 50;

/** Formats a path into an `@` composer token, quoting whenever spaces exist or quoting started. */
export function formatComposerPathTrigger(path: string, preserveQuote = false): string {
  return preserveQuote || /\s/.test(path) ? `@"${path}` : `@${path}`;
}

export function parseComposerPath(rawQuery: string): ComposerPathQuery | null {
  const quoted = rawQuery.startsWith('"');
  let query = quoted ? rawQuery.slice(1) : rawQuery;
  if (quoted && query.endsWith('"')) query = query.slice(0, -1);
  if (!PATH_ROOT_RE.test(query)) return null;
  if (query === "~") return { directory: "~", base: "~/", prefix: "", separator: "/" };
  const cut = Math.max(query.lastIndexOf("/"), query.lastIndexOf("\\"));
  const base = query.slice(0, cut + 1);
  return {
    directory: base,
    base,
    prefix: query.slice(cut + 1),
    separator: query[cut] === "\\" ? "\\" : "/",
  };
}

export interface TextMatchScore {
  raw: string;
  lower: string;
  tier: 0 | 1 | 2 | 3 | 4;
  idx: number;
  boundaryHits: number;
  consecutiveHits: number;
  gaps: number;
}

function isWordBoundary(raw: string, idx: number): boolean {
  if (idx <= 0) return true;
  if (raw[idx] === ".") return true;
  const prev = raw[idx - 1] ?? "";
  if (WORD_BOUNDARY_PREV_RE.test(prev)) return true;
  const curr = raw[idx] ?? "";
  if (/[a-z]/.test(prev) && /[A-Z]/.test(curr)) return true;
  if ((/\d/.test(prev) && /[a-zA-Z]/.test(curr)) || (/[a-zA-Z]/.test(prev) && /\d/.test(curr))) return true;
  return false;
}

/** Scores a candidate string against an already lowercased non-empty needle. */
export function scoreTextMatch(raw: string, needle: string): TextMatchScore | null {
  if (!needle) return null;
  const lower = raw.toLowerCase();
  if (lower === needle) {
    return { raw, lower, tier: 0, idx: 0, boundaryHits: needle.length, consecutiveHits: needle.length, gaps: 0 };
  }
  if (lower.startsWith(needle)) {
    return { raw, lower, tier: 1, idx: 0, boundaryHits: needle.length, consecutiveHits: needle.length, gaps: 0 };
  }
  let pos = lower.indexOf(needle, 1);
  while (pos !== -1) {
    if (isWordBoundary(raw, pos)) {
      return { raw, lower, tier: 2, idx: pos, boundaryHits: 1, consecutiveHits: needle.length, gaps: 0 };
    }
    pos = lower.indexOf(needle, pos + 1);
  }
  const anyIdx = lower.indexOf(needle);
  if (anyIdx >= 0) {
    return { raw, lower, tier: 3, idx: anyIdx, boundaryHits: 0, consecutiveHits: needle.length, gaps: 0 };
  }
  if (needle.length < 2) return null;

  // Backward scan computes the rightmost valid index per needle character so forward matching never dead-ends.
  const maxEnd = new Array<number>(needle.length);
  let scan = lower.length - 1;
  for (let k = needle.length - 1; k >= 0; k -= 1) {
    const ch = needle[k] ?? "";
    while (scan >= 0 && lower[scan] !== ch) scan -= 1;
    if (scan < 0) return null;
    maxEnd[k] = scan;
    scan -= 1;
  }

  let searchFrom = 0;
  let firstIdx = -1;
  let lastIdx = -1;
  let boundaryHits = 0;
  let consecutiveHits = 0;
  for (let k = 0; k < needle.length; k += 1) {
    const ch = needle[k] ?? "";
    const limit = maxEnd[k] ?? -1;
    let chosen = -1;
    if (k > 0 && searchFrom <= limit && lower[searchFrom] === ch) {
      chosen = searchFrom;
    } else {
      for (let i = searchFrom; i <= limit; i += 1) {
        if (lower[i] === ch && isWordBoundary(raw, i)) {
          chosen = i;
          break;
        }
      }
      if (chosen === -1) {
        for (let i = searchFrom; i <= limit; i += 1) {
          if (lower[i] === ch) {
            chosen = i;
            break;
          }
        }
      }
    }
    if (chosen === -1) return null;
    if (firstIdx === -1) firstIdx = chosen;
    if (k > 0 && chosen === lastIdx + 1) consecutiveHits += 1;
    if (isWordBoundary(raw, chosen)) boundaryHits += 1;
    lastIdx = chosen;
    searchFrom = chosen + 1;
  }

  return {
    raw,
    lower,
    tier: 4,
    idx: firstIdx,
    boundaryHits,
    consecutiveHits,
    gaps: lastIdx - firstIdx + 1 - needle.length,
  };
}

function compareScores(a: TextMatchScore, subA: number, b: TextMatchScore, subB: number): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.tier === 0) {
    if (subA !== subB) return subA - subB;
    return a.lower.localeCompare(b.lower);
  }
  if (a.tier === 1) {
    if (subA !== subB) return subA - subB;
    return a.lower.localeCompare(b.lower);
  }
  if (a.tier === 2 || a.tier === 3) {
    if (a.idx !== b.idx) return a.idx - b.idx;
    if (subA !== subB) return subA - subB;
    if (a.raw.length !== b.raw.length) return a.raw.length - b.raw.length;
    return a.lower.localeCompare(b.lower);
  }
  if (b.boundaryHits !== a.boundaryHits) return b.boundaryHits - a.boundaryHits;
  if (b.consecutiveHits !== a.consecutiveHits) return b.consecutiveHits - a.consecutiveHits;
  if (a.gaps !== b.gaps) return a.gaps - b.gaps;
  if (a.idx !== b.idx) return a.idx - b.idx;
  if (subA !== subB) return subA - subB;
  if (a.raw.length !== b.raw.length) return a.raw.length - b.raw.length;
  return a.lower.localeCompare(b.lower);
}

/** Filters and ranks arbitrary items by matching against their candidate text fields. */
export function rankByMatch<T>(
  items: readonly T[],
  query: string,
  getFields: (item: T) => readonly (string | undefined)[],
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...items];
  const scored: Array<{ item: T; score: TextMatchScore; fieldIndex: number; order: number }> = [];
  items.forEach((item, order) => {
    const fields = getFields(item);
    let bestScore: TextMatchScore | null = null;
    let bestField = 0;
    for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex += 1) {
      const candidate = fields[fieldIndex];
      if (!candidate) continue;
      const score = scoreTextMatch(candidate, needle);
      if (!score) continue;
      if (!bestScore || compareScores(score, fieldIndex, bestScore, bestField) < 0) {
        bestScore = score;
        bestField = fieldIndex;
      }
    }
    if (bestScore) scored.push({ item, score: bestScore, fieldIndex: bestField, order });
  });
  scored.sort((left, right) => {
    const diff = compareScores(left.score, left.fieldIndex, right.score, right.fieldIndex);
    return diff !== 0 ? diff : left.order - right.order;
  });
  return scored.map((entry) => entry.item);
}

/**
 * Case-insensitive ranked matching across exact, prefix, word-boundary,
 * substring, and fuzzy subsequence tiers. Empty query hides dotfiles; `.` lists
 * dot-prefixed entries only; an exact file match leads on its exact name so
 * Enter attaches what was typed in full.
 */
export function matchPathEntries(entries: readonly AttachmentDirectoryEntry[], prefix: string): AttachmentDirectoryEntry[] {
  const needle = prefix.toLowerCase();
  if (needle === "") {
    return entries.filter((entry) => !entry.name.startsWith(".")).slice(0, MAX_PATH_COMPLETIONS);
  }
  if (needle === ".") {
    return entries.filter((entry) => entry.name.startsWith(".")).slice(0, MAX_PATH_COMPLETIONS);
  }
  const dotQuery = needle.startsWith(".");
  const ranked: Array<{ entry: AttachmentDirectoryEntry; hiddenPenalty: number; score: TextMatchScore; sub: number }> = [];
  for (const entry of entries) {
    const score = scoreTextMatch(entry.name, needle);
    if (!score) continue;
    const hiddenPenalty = entry.name.startsWith(".") && !dotQuery ? 1 : 0;
    const sub = score.tier === 0 ? (entry.directory ? 1 : 0) : (entry.directory ? 0 : 1);
    ranked.push({ entry, hiddenPenalty, score, sub });
  }
  ranked.sort((left, right) => {
    if (left.hiddenPenalty !== right.hiddenPenalty) return left.hiddenPenalty - right.hiddenPenalty;
    return compareScores(left.score, left.sub, right.score, right.sub);
  });
  return ranked.slice(0, MAX_PATH_COMPLETIONS).map((item) => item.entry);
}
