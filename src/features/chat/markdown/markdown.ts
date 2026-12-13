/**
 * Markdown for assistant answers.
 *
 * Covers what local models actually emit — fenced code, inline code, emphasis,
 * headings, lists, quotes, tables, links and rules — and leaves anything it does
 * not know as the literal text the model wrote, which is what the panel showed
 * before. Parsing produces a tree the renderer turns into React elements, so
 * model output never reaches `innerHTML` and there is no HTML to sanitize.
 */

export type Inline =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "del"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] }
  /**
   * A local file the answer points at. `code` marks one written as inline
   * code, which keeps its code styling; a relative path needs the
   * conversation's work folder to resolve against.
   */
  | { kind: "file"; path: string; line?: number; code: boolean; children: Inline[] };

export type Alignment = "left" | "center" | "right";

export type Block =
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "code"; language: string; value: string }
  | { kind: "quote"; children: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "table"; align: Alignment[]; header: Inline[][]; rows: Inline[][][] }
  | { kind: "rule" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
/** Word character, so `_` emphasis can be refused inside a word. */
const WORD = /[\p{L}\p{N}]/u;
/** Only schemes a local chat has any business following. */
const SAFE_HREF = /^(?:https?:\/\/|mailto:)[^\s]+$/i;
/** A bare web address in running text; trailing punctuation is trimmed after. */
const BARE_URL = /^https?:\/\/[^\s<>"'`]+/i;
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/])/;
/**
 * Absolute POSIX paths are recognized only under the usual top-level folders,
 * so the path part of a URL or an API route (`/v1/chat`) does not become a file.
 */
const POSIX_ABSOLUTE = /^\/(?:home|Users|tmp|var|etc|opt|usr|mnt|srv|media|root|private|Volumes|Library|Applications|System|nix|run|data|workspaces?)(?:\/|$)/;
/** A relative path needs a folder separator and a file extension to count. */
const RELATIVE_FILE = /^(?:\.{1,2}[\\/])?(?:[^\s\\/:*?"<>|]+[\\/])+[^\s\\/:*?"<>|]*\.[A-Za-z0-9]{1,10}$/;
const LINE_SUFFIX = /(?::(\d{1,7})(?::\d{1,7})?|#L(\d{1,7})(?:-L?\d{1,7})?)$/;

/**
 * The file a link target or inline code names, or `null` when it does not
 * look like a local path. `file://` URLs are decoded to their path.
 */
export function fileReference(raw: string): { path: string; line?: number } | null {
  let value = raw.trim();
  if (!value || value.length > 1024 || /[\n\r\0]/.test(value)) return null;
  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.host && url.host !== "localhost") return null;
      let path = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
      return path && path !== "/" ? { path } : null;
    } catch {
      return null;
    }
  }
  // Any other scheme (`https:`, `vscode:`) is not a local path; a drive letter is.
  if (/^[A-Za-z][A-Za-z0-9+.-]+:/.test(value)) return null;
  let line: number | undefined;
  const suffix = LINE_SUFFIX.exec(value);
  if (suffix) {
    line = Number.parseInt(suffix[1] ?? suffix[2] ?? "", 10);
    value = value.slice(0, suffix.index);
  }
  const isPath = WINDOWS_ABSOLUTE.test(value)
    || POSIX_ABSOLUTE.test(value)
    || /^~[\\/]./.test(value)
    || (!value.startsWith("@") && !value.startsWith("/") && RELATIVE_FILE.test(value));
  if (!isPath) return null;
  return line === undefined || !Number.isFinite(line) ? { path: value } : { path: value, line };
}

/** Whether a path resolves only against a work folder. */
export function isRelativeFilePath(path: string): boolean {
  return !WINDOWS_ABSOLUTE.test(path) && !path.startsWith("/") && !/^~(?:[\\/]|$)/.test(path);
}

const CLOSING_PAIRS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** Drops sentence punctuation and unmatched closing brackets from a bare URL. */
function trimBareUrl(url: string): string {
  let end = url.length;
  while (end > 0) {
    const last = url.charAt(end - 1);
    if (".,;:!?*_~'\"".includes(last)) { end -= 1; continue; }
    const open = CLOSING_PAIRS[last];
    if (open) {
      const body = url.slice(0, end);
      if (body.split(last).length > body.split(open).length) { end -= 1; continue; }
    }
    break;
  }
  return url.slice(0, end);
}

function startsBlock(line: string): boolean {
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);
}

export function parseMarkdown(source: string): Block[] {
  return parseBlocks(source.replace(/\r\n?/g, "\n").split("\n"));
}

/**
 * Append-only markdown: completed blocks retain their parsed identity, while
 * the open suffix is parsed again. Keep boundary lookahead in that suffix:
 * tables need a divider, and lists may continue after an indented blank line.
 */
export function createStreamingMarkdown() {
  let completed: Block[] = [];
  let pending = "";
  let afterCR = false;
  let length = 0;
  return {
    get length() { return length; },
    append(fragment: string): { completed: Block[]; tail: Block[] } {
      length += fragment.length;
      if (fragment) {
        const incoming = afterCR && fragment.startsWith("\n") ? fragment.slice(1) : fragment;
        afterCR = fragment.endsWith("\r");
        pending += incoming.replace(/\r\n?/g, "\n");
      }
      const lines = pending.split("\n");
      const ends: number[] = [];
      const blocks = parseBlocks(lines, (_block, next) => ends.push(next));
      let count = 0;
      let end = 0;
      for (const block of blocks) {
        const next = ends[count];
        if (next === undefined) break;
        // A heading/rule or closed fence needs only its terminating newline.
        // Other blocks retain two complete lookahead lines, so a partial
        // divider or list continuation cannot change a committed boundary.
        const independent = block.kind === "heading" || block.kind === "rule" || block.kind === "code";
        if (independent ? next > lines.length - 1 : next + 1 >= lines.length - 1) break;
        end = next;
        count += 1;
      }
      if (count) {
        completed = [...completed, ...blocks.slice(0, count)];
        pending = lines.slice(end).join("\n");
      }
      return { completed, tail: blocks.slice(count) };
    },
  };
}

function parseBlocks(lines: string[], onBlock?: (block: Block, next: number) => void): Block[] {
  const blocks: Block[] = [];
  let index = 0;
  const append = (block: Block) => {
    blocks.push(block);
    onBlock?.(block, index);
  };
  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    if (!line.trim()) { index += 1; continue; }

    const fence = FENCE.exec(line);
    if (fence) {
      const [, marker = "", language = ""] = fence;
      const closing = new RegExp(`^ {0,3}\\${marker.charAt(0)}{${marker.length},}\\s*$`);
      const body: string[] = [];
      index += 1;
      // An unterminated fence runs to the end: mid-stream that is exactly the
      // code block the model is still writing.
      while (index < lines.length) {
        const codeLine = lines[index];
        if (codeLine === undefined || closing.test(codeLine)) break;
        body.push(codeLine);
        index += 1;
      }
      index += 1;
      append({ kind: "code", language, value: body.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      index += 1;
      const [, marker = "", content = ""] = heading;
      append({ kind: "heading", level: marker.length, children: parseInline(content) });
      continue;
    }

    if (RULE.test(line)) { index += 1; append({ kind: "rule" }); continue; }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (index < lines.length) {
        const quoteLine = lines[index];
        if (quoteLine === undefined || !QUOTE.test(quoteLine)) break;
        body.push(quoteLine.replace(/^ {0,3}> ?/, ""));
        index += 1;
      }
      append({ kind: "quote", children: parseBlocks(body) });
      continue;
    }

    const table = parseTable(lines, index);
    if (table) { index = table.next; append(table.block); continue; }

    const list = parseList(lines, index);
    if (list) { index = list.next; append(list.block); continue; }

    const body = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const paragraphLine = lines[index];
      if (paragraphLine === undefined || !paragraphLine.trim() || startsBlock(paragraphLine) || parseTable(lines, index)) break;
      body.push(paragraphLine.trim());
      index += 1;
    }
    append({ kind: "paragraph", children: parseInline(body.join("\n")) });
  }
  return blocks;
}

function parseList(lines: string[], start: number): { block: Block; next: number } | null {
  const firstLine = lines[start];
  if (firstLine === undefined) return null;
  const first = ITEM.exec(firstLine);
  if (!first) return null;
  const [, indentation = "", marker = ""] = first;
  const indent = indentation.length;
  const ordered = /\d/.test(marker);
  const items: string[][] = [];
  let index = start;

  while (index < lines.length) {
    const line = lines[index];
    if (line === undefined) break;
    const match = ITEM.exec(line);
    if (!match) break;
    const [, itemIndent = "", itemMarker = "", content = ""] = match;
    if (itemIndent.length !== indent || /\d/.test(itemMarker) !== ordered) break;
    // Everything the marker is followed by, so a nested list keeps the relative
    // indentation that tells `parseBlocks` it is nested.
    const offset = match[0].length - content.length;
    const item = [content];
    index += 1;
    while (index < lines.length) {
      const line = lines[index];
      if (line === undefined) break;
      // One blank line is allowed inside an item; two end the list.
      if (!line.trim()) {
        const following = lines[index + 1];
        if (following === undefined || !following.trim() || following.search(/\S/) <= indent) break;
        item.push("");
        index += 1;
        continue;
      }
      const sibling = ITEM.exec(line);
      if (sibling && (sibling[1] ?? "").length <= indent) break;
      if (!sibling && line.search(/\S/) <= indent && startsBlock(line)) break;
      item.push(line.slice(Math.min(offset, line.search(/\S/))));
      index += 1;
    }
    items.push(item);
  }

  if (items.length === 0) return null;
  const start1 = ordered ? Number.parseInt(marker, 10) : 1;
  return {
    block: { kind: "list", ordered, start: Number.isFinite(start1) ? start1 : 1, items: items.map(item => parseBlocks(item)) },
    next: index,
  };
}

/** Cells of one `| a | b |` row, or `null` when the line is not one. */
function tableRow(line: string | undefined): string[] | null {
  if (line === undefined) return null;
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const body = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let cell = "";
  for (let at = 0; at < body.length; at += 1) {
    if (body[at] === "\\" && body[at + 1] === "|") { cell += "|"; at += 1; continue; }
    if (body[at] === "|") { cells.push(cell.trim()); cell = ""; continue; }
    cell += body[at];
  }
  cells.push(cell.trim());
  return cells;
}

function parseTable(lines: string[], start: number): { block: Block; next: number } | null {
  const header = tableRow(lines[start]);
  const divider = tableRow(lines[start + 1]);
  if (!header || !divider || header.length < 2 || divider.length !== header.length) return null;
  const align: Alignment[] = [];
  for (const cell of divider) {
    if (/^:-+:$/.test(cell)) align.push("center");
    else if (/^-+:$/.test(cell)) align.push("right");
    else if (/^:?-+$/.test(cell)) align.push("left");
    else return null;
  }
  const rows: Inline[][][] = [];
  let index = start + 2;
  while (index < lines.length) {
    const cells = tableRow(lines[index]);
    if (!cells || !lines[index]?.trim()) break;
    // Ragged rows are padded rather than dropped: a truncated stream should not
    // make the whole table disappear.
    while (cells.length < header.length) cells.push("");
    rows.push(cells.slice(0, header.length).map(parseInline));
    index += 1;
  }
  return { block: { kind: "table", align, header: header.map(parseInline), rows }, next: index };
}

const MARKS = [
  { token: "**", kind: "strong" },
  { token: "__", kind: "strong" },
  { token: "~~", kind: "del" },
  { token: "*", kind: "em" },
  { token: "_", kind: "em" },
] as const;

export function parseInline(source: string): Inline[] {
  const nodes: Inline[] = [];
  let literal = "";
  const flush = () => { if (literal) { nodes.push({ kind: "text", value: literal }); literal = ""; } };
  let at = 0;

  while (at < source.length) {
    const rest = source.slice(at);
    const character = source.charAt(at);

    if (character === "\\" && at + 1 < source.length && "\\`*_~[]()".includes(source.charAt(at + 1))) {
      literal += source.charAt(at + 1);
      at += 2;
      continue;
    }

    if (character === "`") {
      const run = /^`+/.exec(rest)![0];
      const close = source.indexOf(run, at + run.length);
      if (close !== -1) {
        flush();
        const value = source.slice(at + run.length, close).trim();
        const file = fileReference(value);
        nodes.push(file ? { kind: "file", ...file, code: true, children: [{ kind: "text", value }] } : { kind: "code", value });
        at = close + run.length;
        continue;
      }
    }

    if (character === "[") {
      // `<...>` destinations may hold spaces, as Windows paths often do.
      const link = /^\[([^\][]*)\]\(\s*(?:<([^<>\n]*)>|([^\s)]*))\s*\)/.exec(rest);
      if (link) {
        flush();
        // An unfollowable scheme keeps its markdown text rather than becoming a
        // link the app would refuse to open anyway.
        const [, label = "", bracketed, plain] = link;
        const href = bracketed ?? plain ?? "";
        const file = SAFE_HREF.test(href) ? null : fileReference(href);
        if (file) nodes.push({ kind: "file", ...file, code: false, children: parseInline(label || file.path) });
        else if (SAFE_HREF.test(href)) nodes.push({ kind: "link", href, children: parseInline(label) });
        else nodes.push({ kind: "text", value: link[0] });
        at += link[0].length;
        continue;
      }
    }

    if (character === "<") {
      const autolink = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/i.exec(rest);
      if (autolink) {
        flush();
        const href = autolink[1]!;
        nodes.push({ kind: "link", href, children: [{ kind: "text", value: href }] });
        at += autolink[0].length;
        continue;
      }
    }

    // A bare address starts a link only at a word boundary, so `xhttps://`
    // or a path segment never does.
    if ((character === "h" || character === "H") && (at === 0 || !/[\p{L}\p{N}/]/u.test(source.charAt(at - 1)))) {
      const bare = BARE_URL.exec(rest);
      const href = bare ? trimBareUrl(bare[0]) : "";
      if (/^https?:\/\/[^/?#\s]+/i.test(href)) {
        flush();
        nodes.push({ kind: "link", href, children: [{ kind: "text", value: href }] });
        at += href.length;
        continue;
      }
    }

    const mark = MARKS.find(candidate => rest.startsWith(candidate.token));
    if (mark && (mark.token[0] !== "_" || at === 0 || !WORD.test(source.charAt(at - 1)))) {
      const close = findClosing(source, at + mark.token.length, mark.token);
      if (close !== -1 && (mark.token[0] !== "_" || !WORD.test(source[close + mark.token.length] ?? ""))) {
        flush();
        nodes.push({ kind: mark.kind, children: parseInline(source.slice(at + mark.token.length, close)) });
        at = close + mark.token.length;
        continue;
      }
    }

    literal += character;
    at += 1;
  }

  flush();
  return nodes;
}

/** The matching closer for an emphasis run, skipping escapes and inline code. */
function findClosing(source: string, from: number, token: string): number {
  if (source[from] === undefined || /\s/.test(source.charAt(from))) return -1;
  for (let at = from; at < source.length; at += 1) {
    if (source[at] === "\\") { at += 1; continue; }
    if (source[at] === "`") {
      const run = /^`+/.exec(source.slice(at))![0];
      const close = source.indexOf(run, at + run.length);
      if (close === -1) return -1;
      at = close + run.length - 1;
      continue;
    }
    if (source.startsWith(token, at) && at > from && !/\s/.test(source.charAt(at - 1))) return at;
  }
  return -1;
}
