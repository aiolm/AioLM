import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Locale } from "@/shared/i18n/i18nCatalog";
import { translate } from "@/shared/i18n/i18nUnified";
import { chatInteractionCopy } from "../../copy/chatInteractionCopy";
import FileReference from "./FileReference";
import { createStreamingMarkdown, parseMarkdown, type Block, type Inline } from "../../lib/message/markdown";

function renderInline(nodes: Inline[], locale: Locale): ReactNode[] {
  return nodes.map((node, index) => {
    switch (node.kind) {
      case "text": return node.value;
      case "code": return <code key={index} className="chat-markdown-code">{node.value}</code>;
      case "strong": return <strong key={index}>{renderInline(node.children, locale)}</strong>;
      case "em": return <em key={index}>{renderInline(node.children, locale)}</em>;
      case "del": return <del key={index}>{renderInline(node.children, locale)}</del>;
      // The app-wide link handler sends the click to the system browser.
      case "link": return <a key={index} href={node.href} target="_blank" rel="noreferrer" title={node.href}>{renderInline(node.children, locale)}</a>;
      case "file": return <FileReference key={index} path={node.path} line={node.line} code={node.code} locale={locale}>{renderInline(node.children, locale)}</FileReference>;
    }
  });
}

const CodeBlock = memo(function CodeBlock({ language, value, locale }: { language: string; value: string; locale: Locale }) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const timerRef = useRef<number | null>(null);
  const preRef = useRef<HTMLPreElement>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
  }, []);
  // Expand is offered only once the code is taller than its frame. A streamed
  // block grows, so this is measured again on every change of its text.
  useLayoutEffect(() => {
    const pre = preRef.current;
    if (!pre || expanded) return;
    setOverflowing(pre.scrollHeight > pre.clientHeight + 1);
  }, [value, wrapped, expanded]);
  const copy = () => {
    void navigator.clipboard?.writeText(value).then(() => {
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1800);
    }).catch(() => undefined);
  };
  const text = chatInteractionCopy[locale];
  const label = language || translate(locale, "chat.codeBlock");
  const ariaLabel = copied
    ? translate(locale, "chat.copiedCode")
    : language
      ? `${translate(locale, "chat.copyCode")} (${language})`
      : translate(locale, "chat.copyCode");
  return (
    <div className={`chat-markdown-codeblock${wrapped ? " is-wrapped" : ""}${expanded ? " is-expanded" : ""}`}>
      <div className="chat-markdown-codeblock-header">
        <span className="chat-markdown-codeblock-lang">{label}</span>
        <div className="chat-markdown-codeblock-actions">
          <button type="button" onClick={() => setWrapped(current => !current)} aria-pressed={wrapped} className="app-button app-button--ghost app-button--sm chat-markdown-codeblock-action">
            {text.wrapLines}
          </button>
          {(overflowing || expanded) && (
            <button type="button" onClick={() => setExpanded(current => !current)} aria-expanded={expanded} className="app-button app-button--ghost app-button--sm chat-markdown-codeblock-action">
              {expanded ? text.collapseCode : text.expandCode}
            </button>
          )}
          <button type="button" onClick={copy} className="app-button app-button--ghost app-button--sm chat-markdown-codeblock-copy chat-markdown-codeblock-action" data-icon="copy" aria-label={ariaLabel}>
            {copied ? translate(locale, "chat.copied") : translate(locale, "chat.copy")}
          </button>
        </div>
      </div>
      <pre ref={preRef} className="chat-markdown-block" role="region" aria-label={label} tabIndex={0} data-language={language || undefined}><code>{value}</code></pre>
    </div>
  );
});

function renderBlock(block: Block, index: number, locale: Locale): ReactNode {
  switch (block.kind) {
    case "paragraph":
      return <p key={index}>{renderInline(block.children, locale)}</p>;
    case "heading": {
      const Tag = `h${Math.min(block.level + 2, 6)}` as "h3";
      return <Tag key={index}>{renderInline(block.children, locale)}</Tag>;
    }
    case "code":
      return <CodeBlock key={index} language={block.language} value={block.value} locale={locale} />;
    case "quote":
      return <blockquote key={index}>{block.children.map((child, childIndex) => renderBlock(child, childIndex, locale))}</blockquote>;
    case "list":
      return block.ordered
        ? <ol key={index} start={block.start}>{block.items.map((item, at) => <li key={at}>{item.map((child, childIndex) => renderBlock(child, childIndex, locale))}</li>)}</ol>
        : <ul key={index}>{block.items.map((item, at) => <li key={at}>{item.map((child, childIndex) => renderBlock(child, childIndex, locale))}</li>)}</ul>;
    case "table":
      return <div key={index} className="chat-markdown-table" role="region" aria-label={translate(locale, "chat.table")} tabIndex={0}><table>
        <thead><tr>{block.header.map((cell, at) => <th key={at} style={{ textAlign: block.align[at] }}>{renderInline(cell, locale)}</th>)}</tr></thead>
        <tbody>{block.rows.map((row, at) => <tr key={at}>{row.map((cell, column) => <td key={column} style={{ textAlign: block.align[column] }}>{renderInline(cell, locale)}</td>)}</tr>)}</tbody>
      </table></div>;
    case "rule":
      return <hr key={index} />;
  }
}

const CompletedBlocks = memo(function CompletedBlocks({ blocks, locale }: { blocks: Block[]; locale: Locale }) {
  return <>{blocks.map((block, index) => renderBlock(block, index, locale))}</>;
});

/**
 * A stable stream identity opts into append-only parsing. Finished answers use
 * the full parser, including any canonical final text returned by the server.
 */
function ChatMarkdown({ source, stream, locale = "en" }: { source: string; stream?: object; locale?: Locale }) {
  const cache = useMemo(() => stream ? { parser: createStreamingMarkdown() } : null, [stream]);
  const parsed = useMemo(() => {
    if (!cache) return { completed: parseMarkdown(source), tail: [] };
    if (source.length < cache.parser.length) cache.parser = createStreamingMarkdown();
    return cache.parser.append(source.slice(cache.parser.length));
  }, [source, cache]);
  return <div className="chat-markdown">
    <CompletedBlocks blocks={parsed.completed} locale={locale} />
    {parsed.tail.map((block, index) => renderBlock(block, parsed.completed.length + index, locale))}
  </div>;
}

export default memo(ChatMarkdown);
