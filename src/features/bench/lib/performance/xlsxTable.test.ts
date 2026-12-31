import { describe, expect, it } from "vitest";
import { ValueType, Workbook } from "exceljs";
import { columnName, xlsxTable, type XlsxTable } from "./xlsxTable";

const base: XlsxTable = {
  sheetName: "Results",
  columns: [
    { label: "Model", width: 20 },
    { label: "Tokens", width: 10, numFmt: "#,##0" },
  ],
  headerHeight: 30,
  rows: [],
  frozenColumns: 1,
  headerFill: "FF1F3A5F",
  headerText: "FFFFFFFF",
  rowDivider: "FFD9D9D9",
  creator: "AioLM",
};

/** Read one part of the package, inflating it when it was deflated. */
async function partText(bytes: Uint8Array, name: string): Promise<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.length - 22;
  let offset = view.getUint32(end + 16, true);
  for (let index = 0; index < view.getUint16(end + 10, true); index += 1) {
    const method = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 20, true);
    const nameLength = view.getUint16(offset + 28, true);
    const local = view.getUint32(offset + 42, true);
    if (new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength)) === name) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const payload = bytes.slice(start, start + size);
      if (method === 0) return new TextDecoder().decode(payload);
      const source = new ReadableStream<BufferSource>({ start(controller) { controller.enqueue(payload); controller.close(); } });
      const stream = source.pipeThrough(new DecompressionStream("deflate-raw"));
      return new Response(stream).text();
    }
    offset += 46 + nameLength;
  }
  throw new Error(`missing part ${name}`);
}

async function reopen(table: XlsxTable) {
  const workbook = new Workbook();
  await workbook.xlsx.load(new Uint8Array(await xlsxTable(table)).buffer);
  return workbook;
}

describe("xlsxTable", () => {
  it("names columns past Z like spreadsheets do", () => {
    expect([1, 26, 27, 52, 53, 702, 703].map(columnName)).toEqual(["A", "Z", "AA", "AZ", "BA", "ZZ", "AAA"]);
  });

  it("keeps XML-special, multi-line and padded text literal and drops forbidden control characters", async () => {
    const texts = ['<b>&"quotes"</b>', "line one\nline two", "  padded  ", "tab\there", "bell\u0007gone", "모델 이름"];
    const workbook = await reopen({ ...base, rows: texts.map((text) => ({ values: [text, 1], height: 20 })) });
    const sheet = workbook.worksheets[0]!;
    expect(sheet.getCell(2, 1).value).toBe('<b>&"quotes"</b>');
    expect(sheet.getCell(3, 1).value).toBe("line one\nline two");
    expect(sheet.getCell(4, 1).value).toBe("  padded  ");
    expect(sheet.getCell(5, 1).value).toBe("tab\there");
    expect(sheet.getCell(6, 1).value).toBe("bellgone");
    expect(sheet.getCell(7, 1).value).toBe("모델 이름");
  });

  it("repeats a text value through one shared string and styles every numeric cell in a formatted column", async () => {
    const workbook = await reopen({
      ...base,
      rows: [
        { values: ["same", 1234], height: 20 },
        { values: ["same", -0], height: 20 },
        { values: [null, "n/a"], height: 20 },
      ],
    });
    const sheet = workbook.worksheets[0]!;
    expect(sheet.getCell(3, 1).value).toBe("same");
    expect(sheet.getCell(3, 2).value).toBe(0);
    expect(sheet.getCell(3, 2).numFmt).toBe("#,##0");
    expect(sheet.getCell(4, 1).type).toBe(ValueType.Null);
    expect(sheet.getCell(4, 1).alignment).toMatchObject({ wrapText: true, vertical: "middle" });
    // Text in a numeric column keeps the general format.
    expect(sheet.getCell(4, 2).value).toBe("n/a");
    expect(sheet.getCell(4, 2).numFmt).toBeUndefined();
    expect(sheet.getCell(2, 2).border).toMatchObject({ bottom: { style: "thin", color: { argb: "FFD9D9D9" } } });
  });

  it("makes an Excel-safe sheet name and freezes only the header when no column is frozen", async () => {
    const workbook = await reopen({
      ...base,
      sheetName: "Results: [2026/12] *all* benchmarks of the week?",
      frozenColumns: 0,
    });
    const sheet = workbook.worksheets[0]!;
    expect(sheet.name.length).toBeLessThanOrEqual(31);
    expect(sheet.name).not.toMatch(/[\\/?*[\]:]/);
    expect(sheet.views[0]).toMatchObject({ state: "frozen", xSplit: 0, ySplit: 1 });
    expect(sheet.autoFilter).toBe("A1:B1");
  });

  it("counts every string cell in the shared string table and keeps each text once", async () => {
    const bytes = await xlsxTable({ ...base, rows: [
      { values: ["same", 1], height: 20 },
      { values: ["same", "n/a"], height: 20 },
      { values: ["other", null], height: 20 },
    ] });
    const strings = await partText(bytes, "xl/sharedStrings.xml");
    // Two header labels plus four text cells; "same" is stored once.
    expect(strings).toContain('count="6" uniqueCount="5"');
    expect(strings.match(/<si>/g)).toHaveLength(5);
  });

  it("drops the XML noncharacters U+FFFE and U+FFFF from text", async () => {
    const workbook = await reopen({ ...base, rows: [{ values: ["a￾b￿c", 1], height: 20 }] });
    expect(workbook.worksheets[0]!.getCell(2, 1).value).toBe("abc");
  });

  it("writes a readable package without compression support", async () => {
    const original = globalThis.CompressionStream;
    // @ts-expect-error simulate a WebView without CompressionStream
    delete globalThis.CompressionStream;
    try {
      const workbook = await reopen({ ...base, rows: [{ values: ["stored", 5], height: 20 }] });
      expect(workbook.worksheets[0]!.getCell(2, 1).value).toBe("stored");
    } finally {
      globalThis.CompressionStream = original;
    }
  });
});
