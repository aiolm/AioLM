import { describe, expect, it } from "vitest";
import { crc32, zipArchive } from "./zipArchive";

const encoder = new TextEncoder();

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Read entries back through the central directory, as ZIP readers do. */
function readEntries(bytes: Uint8Array) {
  const data = view(bytes);
  const end = bytes.length - 22;
  expect(data.getUint32(end, true)).toBe(0x06054b50);
  const count = data.getUint16(end + 10, true);
  let offset = data.getUint32(end + 16, true);
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    expect(data.getUint32(offset, true)).toBe(0x02014b50);
    const method = data.getUint16(offset + 10, true);
    const crc = data.getUint32(offset + 16, true);
    const compressed = data.getUint32(offset + 20, true);
    const size = data.getUint32(offset + 24, true);
    const nameLength = data.getUint16(offset + 28, true);
    const local = data.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLength));
    expect(data.getUint32(local, true)).toBe(0x04034b50);
    const start = local + 30 + data.getUint16(local + 26, true) + data.getUint16(local + 28, true);
    entries.push({ name, method, crc, size, payload: bytes.subarray(start, start + compressed) });
    offset += 46 + nameLength;
  }
  return entries;
}

describe("zipArchive", () => {
  it("computes the standard CRC-32 check value", () => {
    expect(crc32(encoder.encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("stores entries uncompressed with sizes, CRCs and UTF-8 names when compression is off", async () => {
    const files = [
      { name: "[Content_Types].xml", data: encoder.encode("<Types/>") },
      { name: "xl/결과.xml", data: encoder.encode("x".repeat(500)) },
    ];
    const bytes = await zipArchive(files, { compress: false, date: new Date(2026, 0, 2, 3, 4, 6) });
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe("PK");
    const entries = readEntries(bytes);
    expect(entries.map((entry) => entry.name)).toEqual(files.map((file) => file.name));
    entries.forEach((entry, index) => {
      expect(entry.method).toBe(0);
      expect(entry.size).toBe(files[index]!.data.length);
      expect(entry.crc).toBe(crc32(files[index]!.data));
      expect(Array.from(entry.payload)).toEqual(Array.from(files[index]!.data));
    });
  });

  it("deflates entries that shrink and keeps tiny ones stored", async () => {
    const repetitive = encoder.encode("<row>".repeat(2000));
    const tiny = encoder.encode("a");
    const entries = readEntries(await zipArchive([
      { name: "big.xml", data: repetitive },
      { name: "tiny.txt", data: tiny },
    ]));
    const big = entries[0]!;
    if (typeof CompressionStream !== "undefined") {
      expect(big.method).toBe(8);
      expect(big.payload.length).toBeLessThan(repetitive.length);
    }
    expect(big.size).toBe(repetitive.length);
    expect(big.crc).toBe(crc32(repetitive));
    expect(entries[1]!.method).toBe(0);
  });
});
