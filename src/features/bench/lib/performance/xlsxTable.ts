/**
 * Writes a single-sheet XLSX (Office Open XML) workbook holding one plain,
 * filterable table: a styled header row, wrapped body cells, per-column number
 * formats, explicit column widths and row heights, frozen panes and an
 * autofilter. It replaces a general spreadsheet library that was several
 * hundred kilobytes for this one export.
 *
 * Text is always written as shared strings, never as formulas, so values such
 * as `=1+1` or `@SUM(A1)` stay literal text in every spreadsheet app.
 */
import { zipArchive } from "./zipArchive";

export type XlsxValue = string | number | null;

export interface XlsxTableColumn {
  label: string;
  /** Width in Excel character units. */
  width: number;
  /** Number format applied to numeric cells in this column, e.g. `#,##0.0`. */
  numFmt?: string;
}

export interface XlsxTableRow {
  values: readonly XlsxValue[];
  /** Height in points. */
  height: number;
}

export interface XlsxTable {
  sheetName: string;
  columns: readonly XlsxTableColumn[];
  headerHeight: number;
  rows: readonly XlsxTableRow[];
  /** Leading columns kept visible while scrolling horizontally. */
  frozenColumns: number;
  /** ARGB colors. */
  headerFill: string;
  headerText: string;
  rowDivider: string;
  creator: string;
  /** Creation time recorded in the document properties and the ZIP entries. */
  date?: Date;
}

const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const FIRST_CUSTOM_NUMFMT = 164;
const STYLE_HEADER = 1;
const STYLE_BODY = 2;
// Excel rejects sheet names longer than 31 characters or containing these.
const INVALID_SHEET_CHARS = /[\\/?*[\]:]/g;

// XML 1.0 forbids most C0 controls even when escaped.
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g;

function escapeXml(text: string): string {
  return text
    .replace(INVALID_XML_CHARS, "")
    // Excel decodes `_xHHHH_` in text; escape a literal one so it survives.
    .replace(/_(x[0-9A-Fa-f]{4}_)/g, "_x005F_$1")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** 1 → A, 27 → AA. */
export function columnName(index: number): string {
  let name = "";
  for (let n = index; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

function cellRef(column: number, row: number): string {
  return `${columnName(column)}${row}`;
}

function sheetTitle(name: string): string {
  const clean = name.replace(INVALID_SHEET_CHARS, " ").replace(/^'+|'+$/g, "").trim();
  return [...(clean || "Sheet1")].slice(0, 31).join("");
}

function formatNumber(value: number): string {
  return Object.is(value, -0) ? "0" : String(value);
}

function stylesXml(table: XlsxTable, numFmts: readonly string[]): string {
  const formats = numFmts.length
    ? `<numFmts count="${numFmts.length}">${numFmts
        .map((code, index) => `<numFmt numFmtId="${FIRST_CUSTOM_NUMFMT + index}" formatCode="${escapeXml(code)}"/>`)
        .join("")}</numFmts>`
    : "";
  const body = (numFmtId: number) =>
    `<xf numFmtId="${numFmtId}" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"${
      numFmtId ? ' applyNumberFormat="1"' : ""
    }><alignment vertical="center" wrapText="1"/></xf>`;
  const cellXfs = [
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>',
    body(0),
    ...numFmts.map((_, index) => body(FIRST_CUSTOM_NUMFMT + index)),
  ];
  return (
    XML_HEADER +
    `<styleSheet xmlns="${MAIN_NS}">${formats}` +
    '<fonts count="2">' +
    '<font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>' +
    `<font><b/><sz val="11"/><color rgb="${table.headerText}"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>` +
    "</fonts>" +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
    `<fill><patternFill patternType="solid"><fgColor rgb="${table.headerFill}"/><bgColor indexed="64"/></patternFill></fill></fills>` +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
    `<border><left/><right/><top/><bottom style="thin"><color rgb="${table.rowDivider}"/></bottom><diagonal/></border></borders>` +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${cellXfs.length}">${cellXfs.join("")}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    "</styleSheet>"
  );
}

function paneXml(frozenColumns: number): string {
  const topLeft = cellRef(frozenColumns + 1, 2);
  const pane = frozenColumns > 0 ? "bottomRight" : "bottomLeft";
  const xSplit = frozenColumns > 0 ? ` xSplit="${frozenColumns}"` : "";
  return (
    `<pane${xSplit} ySplit="1" topLeftCell="${topLeft}" activePane="${pane}" state="frozen"/>` +
    `<selection pane="${pane}" activeCell="${topLeft}" sqref="${topLeft}"/>`
  );
}

/** Build the XLSX package bytes for `table`. */
export async function xlsxTable(table: XlsxTable): Promise<Uint8Array> {
  const date = table.date ?? new Date();
  const columnCount = Math.max(1, table.columns.length);
  const lastRow = table.rows.length + 1;
  const range = `A1:${cellRef(columnCount, lastRow)}`;
  const title = sheetTitle(table.sheetName);

  const strings: string[] = [];
  const stringIndex = new Map<string, number>();
  // `count` is every string cell; `uniqueCount` is the table length.
  let stringRefs = 0;
  const shared = (text: string) => {
    stringRefs += 1;
    let index = stringIndex.get(text);
    if (index === undefined) {
      index = strings.length;
      strings.push(text);
      stringIndex.set(text, index);
    }
    return index;
  };

  const numFmts: string[] = [];
  const columnStyle = table.columns.map((column) => {
    if (!column.numFmt) return STYLE_BODY;
    let index = numFmts.indexOf(column.numFmt);
    if (index < 0) index = numFmts.push(column.numFmt) - 1;
    return STYLE_BODY + 1 + index;
  });

  const cell = (column: number, row: number, value: XlsxValue, style: number, numericStyle = style) => {
    const ref = cellRef(column, row);
    if (typeof value === "string") return `<c r="${ref}" s="${style}" t="s"><v>${shared(value)}</v></c>`;
    // Excel reports a corrupt file for NaN or infinite values, so they stay blank.
    if (typeof value === "number" && Number.isFinite(value)) {
      return `<c r="${ref}" s="${numericStyle}"><v>${formatNumber(value)}</v></c>`;
    }
    return `<c r="${ref}" s="${style}"/>`;
  };

  const rowsXml: string[] = [];
  rowsXml.push(
    `<row r="1" ht="${table.headerHeight}" customHeight="1">${table.columns
      .map((column, index) => cell(index + 1, 1, column.label, STYLE_HEADER))
      .join("")}</row>`,
  );
  table.rows.forEach((row, rowIndex) => {
    const r = rowIndex + 2;
    const cells = table.columns.map((_, index) =>
      cell(index + 1, r, row.values[index] ?? null, STYLE_BODY, columnStyle[index]),
    );
    rowsXml.push(`<row r="${r}" ht="${row.height}" customHeight="1">${cells.join("")}</row>`);
  });

  const cols = table.columns.length
    ? `<cols>${table.columns
        .map((column, index) => `<col min="${index + 1}" max="${index + 1}" width="${column.width}" customWidth="1"/>`)
        .join("")}</cols>`
    : "";
  const sheet =
    XML_HEADER +
    `<worksheet xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
    `<dimension ref="${range}"/>` +
    `<sheetViews><sheetView tabSelected="1" workbookViewId="0">${paneXml(table.frozenColumns)}</sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    cols +
    `<sheetData>${rowsXml.join("")}</sheetData>` +
    `<autoFilter ref="${range}"/>` +
    '<pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    "</worksheet>";

  const sharedStrings =
    XML_HEADER +
    `<sst xmlns="${MAIN_NS}" count="${stringRefs}" uniqueCount="${strings.length}">${strings
      .map((text) => `<si><t xml:space="preserve">${escapeXml(text)}</t></si>`)
      .join("")}</sst>`;

  const quotedTitle = `'${title.replace(/'/g, "''")}'`;
  const absoluteRange = `$A$1:$${columnName(columnCount)}$${lastRow}`;
  const workbook =
    XML_HEADER +
    `<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}">` +
    '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="12000" windowHeight="24000"/></bookViews>' +
    `<sheets><sheet name="${escapeXml(title)}" sheetId="1" r:id="rId1"/></sheets>` +
    `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">${escapeXml(
      `${quotedTitle}!${absoluteRange}`,
    )}</definedName></definedNames>` +
    "</workbook>";

  const stamp = date.toISOString().replace(/\.\d{3}Z$/, "Z");
  const creator = escapeXml(table.creator);
  const core =
    XML_HEADER +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    `<dc:creator>${creator}</dc:creator><cp:lastModifiedBy>${creator}</cp:lastModifiedBy>` +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${stamp}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${stamp}</dcterms:modified>` +
    "</cp:coreProperties>";
  const app =
    XML_HEADER +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
    `<Application>${creator}</Application></Properties>`;

  const contentTypes =
    XML_HEADER +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    "</Types>";
  const rootRels =
    XML_HEADER +
    `<Relationships xmlns="${PKG_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    `<Relationship Id="rId3" Type="${REL_NS}/extended-properties" Target="docProps/app.xml"/>` +
    "</Relationships>";
  const workbookRels =
    XML_HEADER +
    `<Relationships xmlns="${PKG_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="${REL_NS}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId3" Type="${REL_NS}/sharedStrings" Target="sharedStrings.xml"/>` +
    "</Relationships>";

  const encoder = new TextEncoder();
  return zipArchive(
    [
      { name: "[Content_Types].xml", data: encoder.encode(contentTypes) },
      { name: "_rels/.rels", data: encoder.encode(rootRels) },
      { name: "docProps/core.xml", data: encoder.encode(core) },
      { name: "docProps/app.xml", data: encoder.encode(app) },
      { name: "xl/workbook.xml", data: encoder.encode(workbook) },
      { name: "xl/_rels/workbook.xml.rels", data: encoder.encode(workbookRels) },
      { name: "xl/styles.xml", data: encoder.encode(stylesXml(table, numFmts)) },
      { name: "xl/sharedStrings.xml", data: encoder.encode(sharedStrings) },
      { name: "xl/worksheets/sheet1.xml", data: encoder.encode(sheet) },
    ],
    { date },
  );
}
