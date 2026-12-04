import { xlsxTable } from '../../../shared/lib/xlsxTable';
import type { BenchmarkReport } from './benchmarkReport';

const HEADER_FILL = 'FF1F3A5F';
const HEADER_TEXT = 'FFFFFFFF';
const ROW_DIVIDER = 'FFD9D9D9';
// Default Excel font (Calibri 11) draws 15pt lines. Rows carry an explicit height so the wrapped
// text is visible even in viewers that do not auto-fit; Excel refuses anything above 409pt.
const LINE_HEIGHT = 15;
const ROW_PADDING = 5;
const MIN_ROW_HEIGHT = 20;
const MIN_HEADER_HEIGHT = 30;
const MAX_ROW_HEIGHT = 409;
// Keep frozen columns narrow enough that the remaining columns stay scrollable on a laptop screen.
const MAX_FROZEN_COLUMNS = 2;
const MAX_FROZEN_WIDTH = 70;

const FULL_WIDTH = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/u;

/** Column width is measured in digit widths, and Hangul, kana and Han characters take about two. */
function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += FULL_WIDTH.test(char) ? 2 : 1;
  return width;
}

/** Estimate how many lines a wrapped cell needs, breaking at spaces and hyphens like Excel does. */
function lineCount(text: string, columnWidth: number): number {
  // Cell padding and bold headers make a column fit slightly less text than its nominal width.
  const usable = Math.max(1, columnWidth - 2);
  let lines = 0;
  for (const paragraph of text.split(/\r?\n/)) {
    let count = 1;
    let used = 0;
    for (const token of paragraph.match(/[^\s-]+[\s-]*|[\s-]+/g) ?? []) {
      const width = textWidth(token.trimEnd());
      if (used > 0 && used + width > usable) { count += 1; used = 0; }
      // A token wider than a whole line is broken mid-word.
      const overflow = Math.max(0, Math.ceil(width / usable) - 1);
      count += overflow;
      used += textWidth(token) - overflow * usable;
    }
    lines += count;
  }
  return lines;
}

function rowHeight(cells: Array<string | number | null>, columns: BenchmarkReport['columns'], minHeight: number): number {
  const lines = cells.reduce<number>((most, cell, index) => (
    typeof cell === 'string' && columns[index] ? Math.max(most, lineCount(cell, columns[index].width)) : most
  ), 1);
  return Math.min(MAX_ROW_HEIGHT, Math.max(minHeight, lines * LINE_HEIGHT + ROW_PADDING));
}

function frozenColumnCount(columns: BenchmarkReport['columns']): number {
  let count = 0;
  let width = 0;
  // Always leave at least one scrolling column.
  while (count < Math.min(MAX_FROZEN_COLUMNS, columns.length - 1)) {
    const column = columns[count];
    if (!column) break;
    width += column.width;
    if (width > MAX_FROZEN_WIDTH) break;
    count += 1;
  }
  return count;
}

/**
 * Build an XLSX file with one plain, filterable table: a contrasting header,
 * wrapped and vertically centred cells, numeric columns with their number
 * format (text and numbers stay separate), frozen header and identifying
 * columns, and an autofilter over all rows.
 */
export async function benchmarkWorkbook(report: BenchmarkReport): Promise<Uint8Array> {
  const { columns, rows } = report;
  const labels = columns.map((column) => column.label);
  return xlsxTable({
    sheetName: report.sheetName,
    columns: columns.map(({ label, width, numFmt }) => ({ label, width, numFmt })),
    headerHeight: rowHeight(labels, columns, MIN_HEADER_HEIGHT),
    rows: rows.map((values) => ({ values, height: rowHeight(values, columns, MIN_ROW_HEIGHT) })),
    frozenColumns: frozenColumnCount(columns),
    headerFill: HEADER_FILL,
    headerText: HEADER_TEXT,
    rowDivider: ROW_DIVIDER,
    creator: 'AioLM',
  });
}
