export type ComposerTriggerKind = "slash" | "mention";

export type ComposerSlashSubcommand = "compact" | "mcp" | "skills" | "model";

export interface ComposerTriggerMatch {
  kind: ComposerTriggerKind;
  trigger: "/" | "@";
  start: number;
  end: number;
  query: string;
}

const COMPACT_SUBCOMMAND_PATTERN = /^(compact|summarize|압축|요약)\s([\s\S]*)$/i;
const MCP_SUBCOMMAND_PATTERN = /^mcp\s([\s\S]*)$/i;
const SKILLS_SUBCOMMAND_PATTERN = /^skills?\s([\s\S]*)$/i;
const MODEL_SUBCOMMAND_PATTERN = /^model\s([\s\S]*)$/i;
const OPENING_BOUNDARY_RE = /[\s([{'"「『【〈《]/;
const TOKEN_CHAR_DISALLOWED_RE = /[\s`]/;
const QUOTED_MENTION_RE = /(?:^|[\s([{'"「『【〈《])(@"([^"\n`]*)"?)$/;

/** Returns true when `caret` lies inside an open markdown fence or inline code span. */
function isInsideCode(text: string, caret: number): boolean {
  const before = text.slice(0, caret);
  const lines = before.split("\n");
  let fence: { char: "`" | "~"; length: number } | null = null;
  for (let index = 0; index < lines.length - 1; index += 1) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[index] ?? "")?.[1];
    if (!marker) continue;
    const char = marker[0] as "`" | "~";
    if (!fence) {
      fence = { char, length: marker.length };
    } else if (fence.char === char && marker.length >= fence.length) {
      fence = null;
    }
  }
  if (fence) return true;
  const currentLine = lines[lines.length - 1] ?? "";
  if (/^\s{0,3}(`{3,}|~{3,})/.test(currentLine)) return true;

  let openBackticks = 0;
  let pos = 0;
  while (pos < currentLine.length) {
    if (currentLine[pos] === "`") {
      let run = 1;
      while (currentLine[pos + run] === "`") run += 1;
      if (openBackticks === 0) openBackticks = run;
      else if (run === openBackticks) openBackticks = 0;
      pos += run;
    } else {
      pos += 1;
    }
  }
  return openBackticks > 0;
}

export function parseSlashSubcommand(query: string): { subcommand: ComposerSlashSubcommand | null; rest: string } {
  const compact = COMPACT_SUBCOMMAND_PATTERN.exec(query);
  if (compact) return { subcommand: "compact", rest: compact[2] ?? "" };
  const mcp = MCP_SUBCOMMAND_PATTERN.exec(query);
  if (mcp) return { subcommand: "mcp", rest: mcp[1] ?? "" };
  const skills = SKILLS_SUBCOMMAND_PATTERN.exec(query);
  if (skills) return { subcommand: "skills", rest: skills[1] ?? "" };
  const model = MODEL_SUBCOMMAND_PATTERN.exec(query);
  if (model) return { subcommand: "model", rest: model[1] ?? "" };
  return { subcommand: null, rest: "" };
}

/**
 * Detects an active `/` or `@` autocomplete trigger at `caret`.
 * - `/` triggers whenever the message starts with `/` (optional leading
 *   whitespace) unless the first token is a path (`/usr/bin`) or whitespace
 *   immediately follows `/`.
 * - `@` triggers mid-sentence only after whitespace or opening punctuation
 *   (including `@"..."` quoted paths), never for emails, URLs, or escaped `\@`.
 */
export function detectComposerTrigger(
  text: string,
  caret: number,
  hasSelection = false,
): ComposerTriggerMatch | null {
  if (hasSelection || caret < 0 || caret > text.length) return null;
  if (isInsideCode(text, caret)) return null;

  const fullSlashMatch = /^([ \t]*)(\/([\s\S]*))$/.exec(text);
  if (fullSlashMatch) {
    const leading = fullSlashMatch[1] ?? "";
    const fullQuery = fullSlashMatch[3] ?? "";
    const firstWord = fullQuery.split(/\s/, 1)[0] ?? "";
    const hasSpace = /\s/.test(fullQuery);
    if (caret > leading.length && !firstWord.includes("/") && (!hasSpace || firstWord.length > 0)) {
      return { kind: "slash", trigger: "/", start: leading.length, end: text.length, query: fullQuery };
    }
  }

  const before = text.slice(0, caret);
  const lineStart = before.lastIndexOf("\n") + 1;
  const line = before.slice(lineStart);
  const quotedMatch = QUOTED_MENTION_RE.exec(line);
  if (quotedMatch) {
    const token = quotedMatch[1] ?? "";
    const start = caret - token.length;
    if (start === lineStart || before[start - 1] !== "\\") {
      return {
        kind: "mention",
        trigger: "@",
        start,
        end: caret,
        query: token.slice(1),
      };
    }
  }

  for (let index = caret - 1; index >= lineStart; index -= 1) {
    const ch = before[index];
    if (ch === "@") {
      if (index > lineStart && before[index - 1] === "\\") return null;
      if (index > lineStart && !OPENING_BOUNDARY_RE.test(before[index - 1] ?? "")) return null;
      const query = before.slice(index + 1);
      if (query.startsWith('"')) return null;
      return {
        kind: "mention",
        trigger: "@",
        start: index,
        end: caret,
        query,
      };
    }
    if (TOKEN_CHAR_DISALLOWED_RE.test(ch ?? "")) return null;
  }
  return null;
}

/** Replaces a detected trigger slice with `replacement`, returning updated text and caret. */
export function replaceTriggerToken(
  text: string,
  match: ComposerTriggerMatch,
  replacement: string,
): { nextText: string; nextCaret: number } {
  const prefix = text.slice(0, match.start);
  const suffix = text.slice(match.end);
  if (replacement === "") {
    if (prefix.endsWith(" ") && suffix.startsWith(" ")) {
      const nextText = `${prefix}${suffix.slice(1)}`;
      return { nextText, nextCaret: prefix.length };
    }
    const combined = `${prefix}${suffix}`;
    if (!combined.trim()) return { nextText: "", nextCaret: 0 };
    return { nextText: combined, nextCaret: match.start };
  }
  const nextText = `${prefix}${replacement}${suffix}`;
  return { nextText, nextCaret: match.start + replacement.length };
}
