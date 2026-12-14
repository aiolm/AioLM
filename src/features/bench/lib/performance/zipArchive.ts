/**
 * Minimal ZIP writer for generated documents such as XLSX packages.
 *
 * Entries are raw-deflated with the platform `CompressionStream` when it
 * supports `deflate-raw` and that makes the entry smaller; otherwise they are
 * stored uncompressed, which every ZIP reader accepts. No ZIP64, encryption or
 * comments: the archives this app writes are small and generated in memory.
 */

export interface ZipEntry {
  /** Forward-slash path inside the archive, e.g. `xl/workbook.xml`. */
  name: string;
  data: Uint8Array;
}

export interface ZipOptions {
  /** Try raw deflate (default true). */
  compress?: boolean;
  /** Modification time recorded for every entry (default: now). */
  date?: Date;
}

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const UTF8_FLAG = 0x0800;
const VERSION = 20;

let crcTable: Uint32Array | null = null;

function table(): Uint32Array {
  if (crcTable) return crcTable;
  const result = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    result[n] = c >>> 0;
  }
  crcTable = result;
  return result;
}

/** CRC-32 (IEEE 802.3), as required for every ZIP entry. */
export function crc32(data: Uint8Array): number {
  const lookup = table();
  let crc = 0xffffffff;
  for (const byte of data) crc = lookup[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** DOS date/time fields; ZIP cannot represent years before 1980. */
function dosDateTime(date: Date): { time: number; day: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

async function deflateRaw(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === "undefined") return null;
  let stream: CompressionStream;
  try {
    stream = new CompressionStream("deflate-raw");
  } catch {
    // Older WebKit builds only offer "deflate" and "gzip".
    return null;
  }
  try {
    const writer = stream.writable.getWriter();
    const written = writer.write(new Uint8Array(data)).then(() => writer.close());
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      length += value.length;
    }
    await written;
    const out = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  } catch {
    return null;
  }
}

class ByteWriter {
  private parts: Uint8Array[] = [];
  length = 0;

  bytes(data: Uint8Array): void {
    this.parts.push(data);
    this.length += data.length;
  }

  u16(value: number): void {
    this.bytes(new Uint8Array([value & 0xff, (value >>> 8) & 0xff]));
  }

  u32(value: number): void {
    this.bytes(new Uint8Array([value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff]));
  }

  concat(): Uint8Array {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const part of this.parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }
}

/** Build a ZIP archive containing `entries` in order. */
export async function zipArchive(entries: readonly ZipEntry[], options: ZipOptions = {}): Promise<Uint8Array> {
  const { time, day } = dosDateTime(options.date ?? new Date());
  const encoder = new TextEncoder();
  const body = new ByteWriter();
  const directory = new ByteWriter();

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const deflated = options.compress === false ? null : await deflateRaw(entry.data);
    const useDeflate = deflated !== null && deflated.length < entry.data.length;
    const payload = useDeflate ? deflated : entry.data;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const offset = body.length;

    body.u32(0x04034b50);
    body.u16(VERSION);
    body.u16(UTF8_FLAG);
    body.u16(method);
    body.u16(time);
    body.u16(day);
    body.u32(crc);
    body.u32(payload.length);
    body.u32(entry.data.length);
    body.u16(name.length);
    body.u16(0);
    body.bytes(name);
    body.bytes(payload);

    directory.u32(0x02014b50);
    directory.u16(VERSION);
    directory.u16(VERSION);
    directory.u16(UTF8_FLAG);
    directory.u16(method);
    directory.u16(time);
    directory.u16(day);
    directory.u32(crc);
    directory.u32(payload.length);
    directory.u32(entry.data.length);
    directory.u16(name.length);
    directory.u16(0); // extra field length
    directory.u16(0); // comment length
    directory.u16(0); // disk number
    directory.u16(0); // internal attributes
    directory.u32(0); // external attributes
    directory.u32(offset);
    directory.bytes(name);
  }

  const directoryOffset = body.length;
  const directoryBytes = directory.concat();
  body.bytes(directoryBytes);
  body.u32(0x06054b50);
  body.u16(0);
  body.u16(0);
  body.u16(entries.length);
  body.u16(entries.length);
  body.u32(directoryBytes.length);
  body.u32(directoryOffset);
  body.u16(0);
  return body.concat();
}
