/**
 * Browser + Node.js compatible Figma (.fig ZIP / fig-kiwi), JSON, and SVG codec.
 * Zero external dependencies: uses dynamic `await import('node:zlib')` in Node and
 * CompressionStream/DecompressionStream + pure-JS CRC32/ZIP/Kiwi in browsers.
 */

import {
  computeAutoLayoutOffsets,
  createDefaultNode,
  createEmptyDocument,
  createEmptyPage,
  flattenVisibleNodes,
  formatCssFontFamily,
  generateId,
  getNodeWorldTransform,
  getSelectionBounds,
  hexToRgba,
  normalizeColor,
  normalizeDocument,
  resolveImageDataUrl,
  rgbaToHex,
} from '../model/schema.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const f32Scratch = new ArrayBuffer(4);
const f32View = new DataView(f32Scratch);

const MAX_ENTRY_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_DECOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_KIWI_ARRAY_COUNT = 2_000_000;
const MAX_SVG_NESTING_DEPTH = 128;
const MAX_EXPANDED_NODES = 100_000;

// ============================================================================
// Runtime Compression Helpers (Node node:zlib vs Browser Web Streams)
// ============================================================================

const isNodeRuntime =
  typeof process !== 'undefined' && Boolean(process.versions?.node);

let cachedNodeZlib = null;
async function getNodeZlib() {
  if (!isNodeRuntime) return null;
  if (!cachedNodeZlib) {
    cachedNodeZlib = await import('node:zlib');
  }
  return cachedNodeZlib;
}

async function runWebTransform(u8, createStream, maxOutputBytes = Infinity) {
  const stream = createStream();
  const writer = stream.writable.getWriter();
  const writing = writer.write(u8).then(() => writer.close());
  const reader = stream.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxOutputBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(
            `Decompressed stream exceeds maximum allowed ${maxOutputBytes} bytes`
          );
        }
        chunks.push(value);
      }
    }
    await writing;
  } catch (err) {
    await writing.catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function inflateRawBytes(u8, maxBytes = MAX_ENTRY_DECOMPRESSED_BYTES) {
  const zlib = await getNodeZlib();
  if (zlib) {
    return new Uint8Array(zlib.inflateRawSync(u8, { maxOutputLength: maxBytes }));
  }
  if (typeof DecompressionStream === 'function') {
    return runWebTransform(
      u8,
      () => new DecompressionStream('deflate-raw'),
      maxBytes
    );
  }
  throw new Error('No raw DEFLATE decompressor available in this runtime');
}

async function deflateRawBytes(u8) {
  const zlib = await getNodeZlib();
  if (zlib) {
    return { data: new Uint8Array(zlib.deflateRawSync(u8)), method: 8 };
  }
  if (typeof CompressionStream === 'function') {
    try {
      const data = await runWebTransform(
        u8,
        () => new CompressionStream('deflate-raw')
      );
      return { data, method: 8 };
    } catch {
      return { data: u8, method: 0 };
    }
  }
  return { data: u8, method: 0 };
}

async function inflateZlibBytes(u8, maxBytes = MAX_ENTRY_DECOMPRESSED_BYTES) {
  const zlib = await getNodeZlib();
  if (zlib) {
    return new Uint8Array(zlib.inflateSync(u8, { maxOutputLength: maxBytes }));
  }
  if (typeof DecompressionStream === 'function') {
    return runWebTransform(
      u8,
      () => new DecompressionStream('deflate'),
      maxBytes
    );
  }
  throw new Error('No zlib decompressor available in this runtime');
}

function isZstdMagic(u8) {
  return (
    u8.length >= 4 &&
    u8[0] === 0x28 &&
    u8[1] === 0xb5 &&
    u8[2] === 0x2f &&
    u8[3] === 0xfd
  );
}

async function tryDecompressZstd(u8, maxBytes = MAX_ENTRY_DECOMPRESSED_BYTES) {
  const zlib = await getNodeZlib();
  if (zlib && typeof zlib.zstdDecompressSync === 'function') {
    try {
      return {
        ok: true,
        data: new Uint8Array(
          zlib.zstdDecompressSync(u8, { maxOutputLength: maxBytes })
        ),
      };
    } catch (err) {
      return {
        ok: false,
        warning: `Zstandard (zstd) chunk decompression failed: ${err.message}`,
      };
    }
  }
  return {
    ok: false,
    warning:
      'Zstandard (zstd) compressed chunk encountered; zstd decoding is unavailable in this runtime.',
  };
}

// ============================================================================
// Pure-JS CRC32 + SHA-1 + Base64 Helpers
// ============================================================================

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sha1Bytes(data) {
  const ml = data.length * 8;
  const padLen = ((56 - ((data.length + 1) % 64)) + 64) % 64;
  const total = data.length + 1 + padLen + 8;
  const buf = new Uint8Array(total);
  buf.set(data, 0);
  buf[data.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, Math.floor(ml / 0x100000000), false);
  dv.setUint32(total - 4, ml >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < total; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = dv.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = ((x << 1) | (x >>> 31)) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f = 0;
      let k = 0;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = ((((a << 5) | (a >>> 27)) >>> 0) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) >>> 0;
      b = a;
      a = temp;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const len = Math.floor(clean.length / 2);
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(u8) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(u8).toString('base64');
  }
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function detectImageMime(u8, name = '') {
  if (
    u8.length >= 4 &&
    u8[0] === 0x89 &&
    u8[1] === 0x50 &&
    u8[2] === 0x4e &&
    u8[3] === 0x47
  ) {
    return 'image/png';
  }
  if (u8.length >= 3 && u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    u8.length >= 4 &&
    u8[0] === 0x47 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x38
  ) {
    return 'image/gif';
  }
  if (
    u8.length >= 12 &&
    u8[0] === 0x52 &&
    u8[1] === 0x49 &&
    u8[2] === 0x46 &&
    u8[3] === 0x46 &&
    u8[8] === 0x57 &&
    u8[9] === 0x45 &&
    u8[10] === 0x42 &&
    u8[11] === 0x50
  ) {
    return 'image/webp';
  }
  const head = textDecoder
    .decode(u8.subarray(0, Math.min(200, u8.length)))
    .trimStart();
  if (head.startsWith('<svg') || head.includes('<svg')) {
    return 'image/svg+xml';
  }
  const lower = name.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  return 'image/png';
}

function dataUrlToBytes(dataUrl) {
  if (typeof dataUrl !== 'string') return null;
  const m = dataUrl.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m) return null;
  if (m[2]) {
    return base64ToBytes(m[3].trim());
  }
  return textEncoder.encode(decodeURIComponent(m[3]));
}

// ============================================================================
// Pure-JS ZIP Parser & Writer (with CRC32 verification & bomb caps)
// ============================================================================

function findEocdOffset(u8) {
  const minPos = Math.max(0, u8.length - 65557);
  for (let i = u8.length - 22; i >= minPos; i -= 1) {
    if (
      u8[i] === 0x50 &&
      u8[i + 1] === 0x4b &&
      u8[i + 2] === 0x05 &&
      u8[i + 3] === 0x06
    ) {
      const dv = new DataView(u8.buffer, u8.byteOffset + i, 22);
      const commentLen = dv.getUint16(20, true);
      if (i + 22 + commentLen <= u8.length) {
        return i;
      }
    }
  }
  return -1;
}

export async function parseZipArchive(input) {
  const u8 = input instanceof Uint8Array ? input : new Uint8Array(input);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const entries = new Map();
  const warnings = [];

  const eocdOffset = findEocdOffset(u8);
  const records = [];

  if (eocdOffset >= 0) {
    const cdSize = dv.getUint32(eocdOffset + 12, true);
    const cdOffset = dv.getUint32(eocdOffset + 16, true);
    let pos = cdOffset;
    const end = Math.min(u8.length, cdOffset + cdSize);

    while (pos + 46 <= end) {
      const sig = dv.getUint32(pos, true);
      if (sig !== 0x02014b50) break;
      const flags = dv.getUint16(pos + 8, true);
      const method = dv.getUint16(pos + 10, true);
      const expectedCrc = dv.getUint32(pos + 16, true);
      let compSize = dv.getUint32(pos + 20, true);
      let uncompSize = dv.getUint32(pos + 24, true);
      const nameLen = dv.getUint16(pos + 28, true);
      const extraLen = dv.getUint16(pos + 30, true);
      const commentLen = dv.getUint16(pos + 32, true);
      let localOffset = dv.getUint32(pos + 42, true);

      const nameStart = pos + 46;
      const nameEnd = nameStart + nameLen;
      if (nameEnd > u8.length) break;
      const name = textDecoder.decode(u8.subarray(nameStart, nameEnd));

      if (
        (compSize === 0xffffffff ||
          uncompSize === 0xffffffff ||
          localOffset === 0xffffffff) &&
        extraLen > 0
      ) {
        let exPos = nameEnd;
        const exEnd = Math.min(u8.length, nameEnd + extraLen);
        while (exPos + 4 <= exEnd) {
          const headerId = dv.getUint16(exPos, true);
          const dataSize = dv.getUint16(exPos + 2, true);
          if (headerId === 0x0001) {
            let cur = exPos + 4;
            if (uncompSize === 0xffffffff && cur + 8 <= exEnd) {
              uncompSize = Number(dv.getBigUint64(cur, true));
              cur += 8;
            }
            if (compSize === 0xffffffff && cur + 8 <= exEnd) {
              compSize = Number(dv.getBigUint64(cur, true));
              cur += 8;
            }
            if (localOffset === 0xffffffff && cur + 8 <= exEnd) {
              localOffset = Number(dv.getBigUint64(cur, true));
            }
            break;
          }
          exPos += 4 + dataSize;
        }
      }

      records.push({
        name,
        flags,
        method,
        expectedCrc,
        hasCrc: true,
        compSize,
        uncompSize,
        localOffset,
      });
      pos = nameEnd + extraLen + commentLen;
    }
  } else {
    let pos = 0;
    while (pos + 30 <= u8.length) {
      const sig = dv.getUint32(pos, true);
      if (sig !== 0x04034b50) break;
      const flags = dv.getUint16(pos + 6, true);
      const method = dv.getUint16(pos + 8, true);
      const expectedCrc = dv.getUint32(pos + 14, true);
      const compSize = dv.getUint32(pos + 18, true);
      const uncompSize = dv.getUint32(pos + 22, true);
      const nameLen = dv.getUint16(pos + 26, true);
      const extraLen = dv.getUint16(pos + 28, true);
      const nameStart = pos + 30;
      const name = textDecoder.decode(
        u8.subarray(nameStart, nameStart + nameLen)
      );
      const dataStart = nameStart + nameLen + extraLen;
      records.push({
        name,
        flags,
        method,
        expectedCrc,
        hasCrc: (flags & 0x08) === 0,
        compSize,
        uncompSize,
        localOffset: pos,
      });
      pos = dataStart + compSize;
      if (flags & 0x08 && compSize === 0) break;
    }
  }

  let totalDecompressed = 0;
  for (const rec of records) {
    if (!rec.name || rec.name.endsWith('/')) continue;
    const lp = rec.localOffset;
    if (lp + 30 > u8.length || dv.getUint32(lp, true) !== 0x04034b50) {
      warnings.push(`Invalid local header for ZIP entry "${rec.name}"`);
      continue;
    }
    const localNameLen = dv.getUint16(lp + 26, true);
    const localExtraLen = dv.getUint16(lp + 28, true);
    const dataStart = lp + 30 + localNameLen + localExtraLen;
    const dataEnd = Math.min(u8.length, dataStart + rec.compSize);
    const compressed = u8.subarray(dataStart, dataEnd);

    const remainingTotal = MAX_TOTAL_DECOMPRESSED_BYTES - totalDecompressed;
    if (remainingTotal <= 0) {
      warnings.push(
        `ZIP archive exceeded total decompressed size limit (${MAX_TOTAL_DECOMPRESSED_BYTES} bytes); skipped remaining entries.`
      );
      break;
    }
    const entryBudget = Math.min(MAX_ENTRY_DECOMPRESSED_BYTES, remainingTotal);

    if (rec.uncompSize > entryBudget) {
      warnings.push(
        `ZIP entry "${rec.name}" declared size (${rec.uncompSize} bytes) exceeds safety limit (${entryBudget} bytes).`
      );
      continue;
    }

    let extracted = null;
    if (rec.method === 0) {
      if (compressed.length > entryBudget) {
        warnings.push(
          `ZIP entry "${rec.name}" exceeds safety size limit (${entryBudget} bytes).`
        );
        continue;
      }
      extracted = compressed.slice();
    } else if (rec.method === 8) {
      try {
        extracted = await inflateRawBytes(compressed, entryBudget);
      } catch (err) {
        warnings.push(
          `Failed to DEFLATE-decompress ZIP entry "${rec.name}": ${err.message}`
        );
      }
    } else if (rec.method === 93) {
      const res = await tryDecompressZstd(compressed, entryBudget);
      if (res.ok) {
        extracted = res.data;
      } else {
        warnings.push(`ZIP entry "${rec.name}": ${res.warning}`);
      }
    } else {
      warnings.push(
        `Unsupported ZIP compression method ${rec.method} for "${rec.name}"`
      );
    }

    if (extracted) {
      if (rec.hasCrc && crc32(extracted) !== rec.expectedCrc) {
        warnings.push(
          `CRC32 checksum mismatch for ZIP entry "${rec.name}".`
        );
      }
      totalDecompressed += extracted.length;
      entries.set(rec.name, extracted);
    }
  }

  return { entries, warnings };
}

export async function buildZipArchive(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const file of files) {
    const nameBytes = textEncoder.encode(file.name);
    const raw =
      file.data instanceof Uint8Array
        ? file.data
        : textEncoder.encode(String(file.data ?? ''));
    const fileCrc = crc32(raw);

    let payload = raw;
    let method = 0;
    if (file.compress !== false && raw.length > 32) {
      const def = await deflateRawBytes(raw);
      if (def.method === 8 && def.data.length < raw.length) {
        payload = def.data;
        method = 8;
      }
    }

    const lfh = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(lfh.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true);
    ldv.setUint16(8, method, true);
    ldv.setUint16(10, dosTime, true);
    ldv.setUint16(12, dosDate, true);
    ldv.setUint32(14, fileCrc, true);
    ldv.setUint32(18, payload.length, true);
    ldv.setUint32(22, raw.length, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    localChunks.push(lfh, payload);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cdh.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, method, true);
    cdv.setUint16(12, dosTime, true);
    cdv.setUint16(14, dosDate, true);
    cdv.setUint32(16, fileCrc, true);
    cdv.setUint32(20, payload.length, true);
    cdv.setUint32(24, raw.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);

    centralChunks.push(cdh);
    offset += lfh.length + payload.length;
  }

  let cdSize = 0;
  for (const c of centralChunks) cdSize += c.length;

  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, files.length, true);
  edv.setUint16(10, files.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);
  edv.setUint16(20, 0, true);

  const totalSize = offset + cdSize + 22;
  const out = new Uint8Array(totalSize);
  let pos = 0;
  for (const chunk of localChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  for (const chunk of centralChunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  out.set(eocd, pos);
  return out;
}

// ============================================================================
// Kiwi Binary Buffer + Schema + Message Parser/Encoder
// ============================================================================

const KIWI_PRIMITIVES = [
  'bool',
  'byte',
  'int',
  'uint',
  'float',
  'string',
  'int64',
  'uint64',
];

const KIWI_KINDS = ['ENUM', 'STRUCT', 'MESSAGE'];

export class KiwiByteBuffer {
  constructor(data) {
    if (data instanceof Uint8Array) {
      this._u8 = data;
      this._len = data.length;
      this._pos = 0;
    } else {
      this._u8 = new Uint8Array(1024);
      this._len = 0;
      this._pos = 0;
    }
  }

  get offset() {
    return this._pos;
  }

  get length() {
    return this._len;
  }

  get remaining() {
    return Math.max(0, this._len - this._pos);
  }

  hasMore() {
    return this._pos < this._len;
  }

  toUint8Array() {
    return this._u8.slice(0, this._len);
  }

  _ensure(extra) {
    const needed = this._pos + extra;
    if (needed <= this._u8.length) return;
    let nextCap = this._u8.length || 256;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this._u8.subarray(0, this._len), 0);
    this._u8 = next;
  }

  readByte() {
    if (this._pos >= this._len) {
      throw new Error('Unexpected EOF reading Kiwi byte');
    }
    return this._u8[this._pos++];
  }

  writeByte(v) {
    this._ensure(1);
    this._u8[this._pos++] = v & 0xff;
    if (this._pos > this._len) this._len = this._pos;
  }

  readBytes(count) {
    if (count < 0 || count > this.remaining) {
      throw new Error(
        `Unexpected EOF reading Kiwi byte array (${count} > ${this.remaining})`
      );
    }
    const slice = this._u8.slice(this._pos, this._pos + count);
    this._pos += count;
    return slice;
  }

  writeBytes(bytes) {
    this._ensure(bytes.length);
    this._u8.set(bytes, this._pos);
    this._pos += bytes.length;
    if (this._pos > this._len) this._len = this._pos;
  }

  readVarUint() {
    let value = 0;
    let shift = 0;
    while (true) {
      const b = this.readByte();
      value |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) throw new Error('Kiwi varuint overflow');
    }
    return value >>> 0;
  }

  writeVarUint(v) {
    let val = v >>> 0;
    while (val >= 0x80) {
      this.writeByte((val & 0x7f) | 0x80);
      val >>>= 7;
    }
    this.writeByte(val);
  }

  readVarInt() {
    const u = this.readVarUint();
    return (u >>> 1) ^ -(u & 1);
  }

  writeVarInt(v) {
    const n = v | 0;
    this.writeVarUint(((n << 1) ^ (n >> 31)) >>> 0);
  }

  // Evan Wallace Kiwi 64-bit varint spec: max 9 bytes; bytes 0..7 carry 7 payload bits + MSB continuation,
  // and byte 8 carries all 8 payload bits (bits 56..63).
  _readRawVarUint64BigInt() {
    let value = 0n;
    for (let i = 0; i < 8; i += 1) {
      const b = BigInt(this.readByte());
      value |= (b & 0x7fn) << BigInt(i * 7);
      if ((b & 0x80n) === 0n) return value;
    }
    const last = BigInt(this.readByte());
    return value | (last << 56n);
  }

  readVarUint64() {
    const value = this._readRawVarUint64BigInt();
    return value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }

  writeVarUint64(v) {
    let val = BigInt.asUintN(64, BigInt(v || 0));
    for (let i = 0; i < 8; i += 1) {
      const byte = Number(val & 0x7fn);
      val >>= 7n;
      if (val === 0n) {
        this.writeByte(byte);
        return;
      }
      this.writeByte(byte | 0x80);
    }
    this.writeByte(Number(val & 0xffn));
  }

  readVarInt64() {
    const value = this._readRawVarUint64BigInt();
    const signed = BigInt.asIntN(64, (value >> 1n) ^ -(value & 1n));
    return signed >= BigInt(Number.MIN_SAFE_INTEGER) &&
      signed <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(signed)
      : signed.toString();
  }

  writeVarInt64(v) {
    const n = BigInt.asIntN(64, BigInt(v || 0));
    const zz = BigInt.asUintN(64, (n << 1n) ^ (n >> 63n));
    this.writeVarUint64(zz);
  }

  readVarFloat() {
    const first = this.readByte();
    if (first === 0) return 0;
    const bits =
      first |
      (this.readByte() << 8) |
      (this.readByte() << 16) |
      (this.readByte() << 24);
    const restored = ((bits << 23) | (bits >>> 9)) >>> 0;
    f32View.setUint32(0, restored, true);
    return f32View.getFloat32(0, true);
  }

  writeVarFloat(v) {
    const num = Number(v);
    if (!num) {
      this.writeByte(0);
      return;
    }
    f32View.setFloat32(0, num, true);
    let bits = f32View.getUint32(0, true);
    bits = ((bits >>> 23) | (bits << 9)) >>> 0;
    if ((bits & 0xff) === 0) {
      this.writeByte(0);
      return;
    }
    this.writeByte(bits & 0xff);
    this.writeByte((bits >>> 8) & 0xff);
    this.writeByte((bits >>> 16) & 0xff);
    this.writeByte((bits >>> 24) & 0xff);
  }

  readString() {
    const start = this._pos;
    while (this._pos < this._len && this._u8[this._pos] !== 0) {
      this._pos += 1;
    }
    if (this._pos >= this._len) {
      throw new Error('Unterminated Kiwi string');
    }
    const str = textDecoder.decode(this._u8.subarray(start, this._pos));
    this._pos += 1;
    return str;
  }

  writeString(str) {
    const safe = String(str ?? '').replace(/\0/g, '');
    const bytes = textEncoder.encode(safe);
    this.writeBytes(bytes);
    this.writeByte(0);
  }
}

export function decodeKiwiSchema(bytes) {
  const bb = new KiwiByteBuffer(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  );
  const defCount = bb.readVarUint();
  if (defCount > bb.remaining || defCount > MAX_KIWI_ARRAY_COUNT) {
    throw new Error(
      `Invalid Kiwi definition count (${defCount}) exceeds remaining ${bb.remaining} bytes`
    );
  }
  const definitions = [];

  for (let i = 0; i < defCount; i += 1) {
    const name = bb.readString();
    const kindByte = bb.readByte();
    const kind = KIWI_KINDS[kindByte] || 'MESSAGE';
    const fieldCount = bb.readVarUint();
    if (fieldCount > bb.remaining || fieldCount > MAX_KIWI_ARRAY_COUNT) {
      throw new Error(
        `Invalid Kiwi field count (${fieldCount}) exceeds remaining ${bb.remaining} bytes`
      );
    }
    const fields = [];
    for (let j = 0; j < fieldCount; j += 1) {
      const fname = bb.readString();
      const rawType = bb.readVarInt();
      const isArray = bb.readByte() !== 0;
      const value = bb.readVarUint();
      fields.push({ name: fname, rawType, isArray, value, type: null });
    }
    definitions.push({ name, kind, fields });
  }

  for (const def of definitions) {
    for (const f of def.fields) {
      if (f.rawType < 0) {
        const primIdx = ~f.rawType;
        f.type = KIWI_PRIMITIVES[primIdx] || `primitive_${f.rawType}`;
      } else if (f.rawType < definitions.length) {
        f.type = definitions[f.rawType].name;
      } else {
        f.type = `unknown_${f.rawType}`;
      }
    }
  }

  return definitions;
}

export function encodeKiwiSchema(definitions) {
  const bb = new KiwiByteBuffer();
  const defIndexMap = new Map();
  definitions.forEach((d, idx) => defIndexMap.set(d.name, idx));

  bb.writeVarUint(definitions.length);
  for (const def of definitions) {
    bb.writeString(def.name);
    bb.writeByte(Math.max(0, KIWI_KINDS.indexOf(def.kind)));
    bb.writeVarUint(def.fields.length);
    for (const f of def.fields) {
      bb.writeString(f.name);
      const primIdx = KIWI_PRIMITIVES.indexOf(f.type);
      if (primIdx >= 0) {
        bb.writeVarInt(~primIdx);
      } else {
        const idx = defIndexMap.get(f.type);
        if (idx === undefined) {
          throw new Error(`Unknown Kiwi schema type "${f.type}"`);
        }
        bb.writeVarInt(idx);
      }
      bb.writeByte(f.isArray ? 1 : 0);
      bb.writeVarUint(f.value ?? 0);
    }
  }
  return bb.toUint8Array();
}

export function decodeKiwiMessage(definitions, rootName, bytes, warnings = []) {
  const bb = new KiwiByteBuffer(
    bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  );
  const defMap = new Map();
  const enumValueMaps = new Map();
  const messageFieldMaps = new Map();

  for (const def of definitions) {
    defMap.set(def.name, def);
    if (def.kind === 'ENUM') {
      const m = new Map();
      for (const f of def.fields) m.set(f.value, f.name);
      enumValueMaps.set(def.name, m);
    } else if (def.kind === 'MESSAGE') {
      const m = new Map();
      for (const f of def.fields) m.set(f.value, f);
      messageFieldMaps.set(def.name, m);
    }
  }

  function assertArrayLen(count, label) {
    if (count > MAX_KIWI_ARRAY_COUNT || count > bb.remaining) {
      throw new Error(
        `Invalid Kiwi array length (${count}) in "${label}" exceeds remaining ${bb.remaining} bytes`
      );
    }
  }

  function readSingle(typeName, depth) {
    if (depth > 64) throw new Error('Kiwi nesting depth exceeded');
    switch (typeName) {
      case 'bool':
        return bb.readByte() !== 0;
      case 'byte':
        return bb.readByte();
      case 'int':
        return bb.readVarInt();
      case 'uint':
        return bb.readVarUint();
      case 'float':
        return bb.readVarFloat();
      case 'string':
        return bb.readString();
      case 'int64':
        return bb.readVarInt64();
      case 'uint64':
        return bb.readVarUint64();
      default:
        break;
    }

    const def = defMap.get(typeName);
    if (!def) {
      throw new Error(`Unknown Kiwi type "${typeName}"`);
    }

    if (def.kind === 'ENUM') {
      const code = bb.readVarUint();
      return enumValueMaps.get(def.name)?.get(code) ?? code;
    }

    if (def.kind === 'STRUCT') {
      const obj = {};
      for (const f of def.fields) {
        if (f.isArray) {
          const count = bb.readVarUint();
          assertArrayLen(count, `${def.name}.${f.name}`);
          if (f.type === 'byte') {
            obj[f.name] = bb.readBytes(count);
          } else {
            const arr = new Array(count);
            for (let i = 0; i < count; i += 1) {
              arr[i] = readSingle(f.type, depth + 1);
            }
            obj[f.name] = arr;
          }
        } else {
          obj[f.name] = readSingle(f.type, depth + 1);
        }
      }
      return obj;
    }

    const obj = {};
    const fieldMap = messageFieldMaps.get(def.name);
    while (bb.hasMore()) {
      const fieldId = bb.readVarUint();
      if (fieldId === 0) break;
      const field = fieldMap?.get(fieldId);
      if (!field) {
        warnings.push(
          `Unrecognized Kiwi field ID ${fieldId} in "${def.name}"; stopped reading remaining fields of this message.`
        );
        break;
      }
      if (field.isArray) {
        const count = bb.readVarUint();
        assertArrayLen(count, `${def.name}.${field.name}`);
        if (field.type === 'byte') {
          obj[field.name] = bb.readBytes(count);
        } else {
          const arr = new Array(count);
          for (let i = 0; i < count; i += 1) {
            arr[i] = readSingle(field.type, depth + 1);
          }
          obj[field.name] = arr;
        }
      } else {
        obj[field.name] = readSingle(field.type, depth + 1);
      }
    }
    return obj;
  }

  let root = rootName;
  if (!defMap.has(root)) {
    const msgs = definitions.filter((d) => d.kind === 'MESSAGE');
    root = msgs.length > 0 ? msgs[msgs.length - 1].name : definitions[0]?.name;
  }
  if (!root) {
    throw new Error('Empty Kiwi schema');
  }
  return readSingle(root, 0);
}

export function encodeKiwiMessage(definitions, rootName, payload) {
  const bb = new KiwiByteBuffer();
  const defMap = new Map();
  const enumNameMaps = new Map();

  for (const def of definitions) {
    defMap.set(def.name, def);
    if (def.kind === 'ENUM') {
      const m = new Map();
      for (const f of def.fields) m.set(f.name, f.value);
      enumNameMaps.set(def.name, m);
    }
  }

  function writeSingle(typeName, val) {
    switch (typeName) {
      case 'bool':
        bb.writeByte(val ? 1 : 0);
        return;
      case 'byte':
        bb.writeByte(Number(val) & 0xff);
        return;
      case 'int':
        bb.writeVarInt(Number(val) || 0);
        return;
      case 'uint':
        bb.writeVarUint(Number(val) || 0);
        return;
      case 'float':
        bb.writeVarFloat(Number(val) || 0);
        return;
      case 'string':
        bb.writeString(val ?? '');
        return;
      case 'int64':
        bb.writeVarInt64(val ?? 0);
        return;
      case 'uint64':
        bb.writeVarUint64(val ?? 0);
        return;
      default:
        break;
    }

    const def = defMap.get(typeName);
    if (!def) throw new Error(`Unknown Kiwi type "${typeName}"`);

    if (def.kind === 'ENUM') {
      const map = enumNameMaps.get(def.name);
      const code =
        typeof val === 'number'
          ? val
          : map?.get(val) ?? def.fields[0]?.value ?? 0;
      bb.writeVarUint(code);
      return;
    }

    if (def.kind === 'STRUCT') {
      const obj = val && typeof val === 'object' ? val : {};
      for (const f of def.fields) {
        const fv = obj[f.name];
        if (f.isArray) {
          if (f.type === 'byte') {
            const bytes =
              fv instanceof Uint8Array ? fv : new Uint8Array(fv || []);
            bb.writeVarUint(bytes.length);
            bb.writeBytes(bytes);
          } else {
            const arr = Array.isArray(fv) ? fv : [];
            bb.writeVarUint(arr.length);
            for (const item of arr) writeSingle(f.type, item);
          }
        } else {
          writeSingle(f.type, fv);
        }
      }
      return;
    }

    const obj = val && typeof val === 'object' ? val : {};
    for (const f of def.fields) {
      const fv = obj[f.name];
      if (fv === undefined || fv === null) continue;
      bb.writeVarUint(f.value);
      if (f.isArray) {
        if (f.type === 'byte') {
          const bytes = fv instanceof Uint8Array ? fv : new Uint8Array(fv);
          bb.writeVarUint(bytes.length);
          bb.writeBytes(bytes);
        } else {
          const arr = Array.isArray(fv) ? fv : [];
          bb.writeVarUint(arr.length);
          for (const item of arr) writeSingle(f.type, item);
        }
      } else {
        writeSingle(f.type, fv);
      }
    }
    bb.writeVarUint(0);
  }

  writeSingle(rootName, payload);
  return bb.toUint8Array();
}

export const FIGMA_KIWI_SCHEMA = [
  {
    name: 'MessageType',
    kind: 'ENUM',
    fields: [
      { name: 'JOIN_START', type: 'uint', isArray: false, value: 0 },
      { name: 'NODE_CHANGES', type: 'uint', isArray: false, value: 1 },
    ],
  },
  {
    name: 'NodePhase',
    kind: 'ENUM',
    fields: [
      { name: 'CREATED', type: 'uint', isArray: false, value: 0 },
      { name: 'REMOVED', type: 'uint', isArray: false, value: 1 },
    ],
  },
  {
    name: 'NodeType',
    kind: 'ENUM',
    fields: [
      { name: 'NONE', type: 'uint', isArray: false, value: 0 },
      { name: 'DOCUMENT', type: 'uint', isArray: false, value: 1 },
      { name: 'CANVAS', type: 'uint', isArray: false, value: 2 },
      { name: 'GROUP', type: 'uint', isArray: false, value: 3 },
      { name: 'FRAME', type: 'uint', isArray: false, value: 4 },
      { name: 'BOOLEAN_OPERATION', type: 'uint', isArray: false, value: 5 },
      { name: 'VECTOR', type: 'uint', isArray: false, value: 6 },
      { name: 'STAR', type: 'uint', isArray: false, value: 7 },
      { name: 'LINE', type: 'uint', isArray: false, value: 8 },
      { name: 'ELLIPSE', type: 'uint', isArray: false, value: 9 },
      { name: 'RECTANGLE', type: 'uint', isArray: false, value: 10 },
      { name: 'REGULAR_POLYGON', type: 'uint', isArray: false, value: 11 },
      { name: 'ROUNDED_RECTANGLE', type: 'uint', isArray: false, value: 12 },
      { name: 'TEXT', type: 'uint', isArray: false, value: 13 },
      { name: 'SLICE', type: 'uint', isArray: false, value: 14 },
      { name: 'SYMBOL', type: 'uint', isArray: false, value: 15 },
      { name: 'INSTANCE', type: 'uint', isArray: false, value: 16 },
      { name: 'SECTION', type: 'uint', isArray: false, value: 21 },
    ],
  },
  {
    name: 'PaintType',
    kind: 'ENUM',
    fields: [
      { name: 'SOLID', type: 'uint', isArray: false, value: 0 },
      { name: 'GRADIENT_LINEAR', type: 'uint', isArray: false, value: 1 },
      { name: 'GRADIENT_RADIAL', type: 'uint', isArray: false, value: 2 },
      { name: 'GRADIENT_ANGULAR', type: 'uint', isArray: false, value: 3 },
      { name: 'GRADIENT_DIAMOND', type: 'uint', isArray: false, value: 4 },
      { name: 'IMAGE', type: 'uint', isArray: false, value: 5 },
    ],
  },
  {
    name: 'BlendMode',
    kind: 'ENUM',
    fields: [
      { name: 'PASS_THROUGH', type: 'uint', isArray: false, value: 0 },
      { name: 'NORMAL', type: 'uint', isArray: false, value: 1 },
      { name: 'DARKEN', type: 'uint', isArray: false, value: 2 },
      { name: 'MULTIPLY', type: 'uint', isArray: false, value: 3 },
      { name: 'COLOR_BURN', type: 'uint', isArray: false, value: 4 },
      { name: 'LIGHTEN', type: 'uint', isArray: false, value: 5 },
      { name: 'SCREEN', type: 'uint', isArray: false, value: 6 },
      { name: 'COLOR_DODGE', type: 'uint', isArray: false, value: 7 },
      { name: 'OVERLAY', type: 'uint', isArray: false, value: 8 },
      { name: 'SOFT_LIGHT', type: 'uint', isArray: false, value: 9 },
      { name: 'HARD_LIGHT', type: 'uint', isArray: false, value: 10 },
      { name: 'DIFFERENCE', type: 'uint', isArray: false, value: 11 },
      { name: 'EXCLUSION', type: 'uint', isArray: false, value: 12 },
    ],
  },
  {
    name: 'StrokeAlign',
    kind: 'ENUM',
    fields: [
      { name: 'CENTER', type: 'uint', isArray: false, value: 0 },
      { name: 'INSIDE', type: 'uint', isArray: false, value: 1 },
      { name: 'OUTSIDE', type: 'uint', isArray: false, value: 2 },
    ],
  },
  {
    name: 'StrokeCap',
    kind: 'ENUM',
    fields: [
      { name: 'NONE', type: 'uint', isArray: false, value: 0 },
      { name: 'ROUND', type: 'uint', isArray: false, value: 1 },
      { name: 'SQUARE', type: 'uint', isArray: false, value: 2 },
      { name: 'ARROW_LINES', type: 'uint', isArray: false, value: 3 },
      { name: 'ARROW_EQUILATERAL', type: 'uint', isArray: false, value: 4 },
      { name: 'TRIANGLE_FILLED', type: 'uint', isArray: false, value: 5 },
      { name: 'CIRCLE_FILLED', type: 'uint', isArray: false, value: 6 },
      { name: 'DIAMOND_FILLED', type: 'uint', isArray: false, value: 7 },
    ],
  },
  {
    name: 'EffectType',
    kind: 'ENUM',
    fields: [
      { name: 'INNER_SHADOW', type: 'uint', isArray: false, value: 0 },
      { name: 'DROP_SHADOW', type: 'uint', isArray: false, value: 1 },
      { name: 'FOREGROUND_BLUR', type: 'uint', isArray: false, value: 2 },
      { name: 'BACKGROUND_BLUR', type: 'uint', isArray: false, value: 3 },
    ],
  },
  {
    name: 'TextAlignHorizontal',
    kind: 'ENUM',
    fields: [
      { name: 'LEFT', type: 'uint', isArray: false, value: 0 },
      { name: 'CENTER', type: 'uint', isArray: false, value: 1 },
      { name: 'RIGHT', type: 'uint', isArray: false, value: 2 },
      { name: 'JUSTIFIED', type: 'uint', isArray: false, value: 3 },
    ],
  },
  {
    name: 'TextDecoration',
    kind: 'ENUM',
    fields: [
      { name: 'NONE', type: 'uint', isArray: false, value: 0 },
      { name: 'UNDERLINE', type: 'uint', isArray: false, value: 1 },
      { name: 'STRIKETHROUGH', type: 'uint', isArray: false, value: 2 },
    ],
  },
  {
    name: 'StackMode',
    kind: 'ENUM',
    fields: [
      { name: 'NONE', type: 'uint', isArray: false, value: 0 },
      { name: 'HORIZONTAL', type: 'uint', isArray: false, value: 1 },
      { name: 'VERTICAL', type: 'uint', isArray: false, value: 2 },
    ],
  },
  {
    name: 'StackAlign',
    kind: 'ENUM',
    fields: [
      { name: 'MIN', type: 'uint', isArray: false, value: 0 },
      { name: 'CENTER', type: 'uint', isArray: false, value: 1 },
      { name: 'MAX', type: 'uint', isArray: false, value: 2 },
      { name: 'SPACE_BETWEEN', type: 'uint', isArray: false, value: 3 },
    ],
  },
  {
    name: 'StackPositioning',
    kind: 'ENUM',
    fields: [
      { name: 'AUTO', type: 'uint', isArray: false, value: 0 },
      { name: 'ABSOLUTE', type: 'uint', isArray: false, value: 1 },
    ],
  },
  {
    name: 'ConstraintType',
    kind: 'ENUM',
    fields: [
      { name: 'MIN', type: 'uint', isArray: false, value: 0 },
      { name: 'CENTER', type: 'uint', isArray: false, value: 1 },
      { name: 'MAX', type: 'uint', isArray: false, value: 2 },
      { name: 'STRETCH', type: 'uint', isArray: false, value: 3 },
      { name: 'SCALE', type: 'uint', isArray: false, value: 4 },
    ],
  },
  {
    name: 'ImageScaleMode',
    kind: 'ENUM',
    fields: [
      { name: 'STRETCH', type: 'uint', isArray: false, value: 0 },
      { name: 'FIT', type: 'uint', isArray: false, value: 1 },
      { name: 'FILL', type: 'uint', isArray: false, value: 2 },
      { name: 'TILE', type: 'uint', isArray: false, value: 3 },
    ],
  },
  {
    name: 'NumberUnits',
    kind: 'ENUM',
    fields: [
      { name: 'RAW', type: 'uint', isArray: false, value: 0 },
      { name: 'PIXELS', type: 'uint', isArray: false, value: 1 },
      { name: 'PERCENT', type: 'uint', isArray: false, value: 2 },
    ],
  },
  {
    name: 'GUID',
    kind: 'STRUCT',
    fields: [
      { name: 'sessionID', type: 'uint', isArray: false, value: 0 },
      { name: 'localID', type: 'uint', isArray: false, value: 0 },
    ],
  },
  {
    name: 'Color',
    kind: 'STRUCT',
    fields: [
      { name: 'r', type: 'float', isArray: false, value: 0 },
      { name: 'g', type: 'float', isArray: false, value: 0 },
      { name: 'b', type: 'float', isArray: false, value: 0 },
      { name: 'a', type: 'float', isArray: false, value: 0 },
    ],
  },
  {
    name: 'Vector',
    kind: 'STRUCT',
    fields: [
      { name: 'x', type: 'float', isArray: false, value: 0 },
      { name: 'y', type: 'float', isArray: false, value: 0 },
    ],
  },
  {
    name: 'Matrix',
    kind: 'STRUCT',
    fields: [
      { name: 'm00', type: 'float', isArray: false, value: 0 },
      { name: 'm01', type: 'float', isArray: false, value: 0 },
      { name: 'm02', type: 'float', isArray: false, value: 0 },
      { name: 'm10', type: 'float', isArray: false, value: 0 },
      { name: 'm11', type: 'float', isArray: false, value: 0 },
      { name: 'm12', type: 'float', isArray: false, value: 0 },
    ],
  },
  {
    name: 'ParentIndex',
    kind: 'STRUCT',
    fields: [
      { name: 'guid', type: 'GUID', isArray: false, value: 0 },
      { name: 'position', type: 'string', isArray: false, value: 0 },
    ],
  },
  {
    name: 'ColorStop',
    kind: 'STRUCT',
    fields: [
      { name: 'color', type: 'Color', isArray: false, value: 0 },
      { name: 'position', type: 'float', isArray: false, value: 0 },
    ],
  },
  {
    name: 'Number',
    kind: 'STRUCT',
    fields: [
      { name: 'value', type: 'float', isArray: false, value: 0 },
      { name: 'units', type: 'NumberUnits', isArray: false, value: 0 },
    ],
  },
  {
    name: 'FontName',
    kind: 'STRUCT',
    fields: [
      { name: 'family', type: 'string', isArray: false, value: 0 },
      { name: 'style', type: 'string', isArray: false, value: 0 },
      { name: 'postscript', type: 'string', isArray: false, value: 0 },
    ],
  },
  {
    name: 'GUIDPath',
    kind: 'MESSAGE',
    fields: [{ name: 'guids', type: 'GUID', isArray: true, value: 1 }],
  },
  {
    name: 'Image',
    kind: 'MESSAGE',
    fields: [
      { name: 'hash', type: 'byte', isArray: true, value: 1 },
      { name: 'name', type: 'string', isArray: false, value: 2 },
    ],
  },
  {
    name: 'Paint',
    kind: 'MESSAGE',
    fields: [
      { name: 'type', type: 'PaintType', isArray: false, value: 1 },
      { name: 'color', type: 'Color', isArray: false, value: 2 },
      { name: 'opacity', type: 'float', isArray: false, value: 3 },
      { name: 'visible', type: 'bool', isArray: false, value: 4 },
      { name: 'blendMode', type: 'BlendMode', isArray: false, value: 5 },
      { name: 'stops', type: 'ColorStop', isArray: true, value: 6 },
      { name: 'transform', type: 'Matrix', isArray: false, value: 7 },
      { name: 'image', type: 'Image', isArray: false, value: 8 },
      { name: 'imageScaleMode', type: 'ImageScaleMode', isArray: false, value: 9 },
    ],
  },
  {
    name: 'Effect',
    kind: 'MESSAGE',
    fields: [
      { name: 'type', type: 'EffectType', isArray: false, value: 1 },
      { name: 'color', type: 'Color', isArray: false, value: 2 },
      { name: 'offset', type: 'Vector', isArray: false, value: 3 },
      { name: 'radius', type: 'float', isArray: false, value: 4 },
      { name: 'spread', type: 'float', isArray: false, value: 5 },
      { name: 'visible', type: 'bool', isArray: false, value: 6 },
    ],
  },
  {
    name: 'TextData',
    kind: 'MESSAGE',
    fields: [{ name: 'characters', type: 'string', isArray: false, value: 1 }],
  },
  {
    name: 'VectorData',
    kind: 'MESSAGE',
    fields: [
      { name: 'vectorNetworkBlob', type: 'uint', isArray: false, value: 1 },
      { name: 'normalizedSize', type: 'Vector', isArray: false, value: 2 },
    ],
  },
  {
    name: 'Blob',
    kind: 'MESSAGE',
    fields: [{ name: 'bytes', type: 'byte', isArray: true, value: 1 }],
  },
  {
    name: 'SymbolOverride',
    kind: 'MESSAGE',
    fields: [
      { name: 'guidPath', type: 'GUIDPath', isArray: false, value: 1 },
      { name: 'name', type: 'string', isArray: false, value: 2 },
      { name: 'visible', type: 'bool', isArray: false, value: 3 },
      { name: 'opacity', type: 'float', isArray: false, value: 4 },
      { name: 'fillPaints', type: 'Paint', isArray: true, value: 5 },
      { name: 'textData', type: 'TextData', isArray: false, value: 6 },
      { name: 'characters', type: 'string', isArray: false, value: 7 },
    ],
  },
  {
    name: 'SymbolData',
    kind: 'MESSAGE',
    fields: [
      { name: 'symbolID', type: 'GUID', isArray: false, value: 1 },
      { name: 'symbolOverrides', type: 'SymbolOverride', isArray: true, value: 2 },
    ],
  },
  {
    name: 'NodeChange',
    kind: 'MESSAGE',
    fields: [
      { name: 'guid', type: 'GUID', isArray: false, value: 1 },
      { name: 'phase', type: 'NodePhase', isArray: false, value: 2 },
      { name: 'parentIndex', type: 'ParentIndex', isArray: false, value: 3 },
      { name: 'type', type: 'NodeType', isArray: false, value: 4 },
      { name: 'name', type: 'string', isArray: false, value: 5 },
      { name: 'visible', type: 'bool', isArray: false, value: 6 },
      { name: 'locked', type: 'bool', isArray: false, value: 7 },
      { name: 'opacity', type: 'float', isArray: false, value: 8 },
      { name: 'blendMode', type: 'BlendMode', isArray: false, value: 9 },
      { name: 'size', type: 'Vector', isArray: false, value: 10 },
      { name: 'transform', type: 'Matrix', isArray: false, value: 11 },
      { name: 'fillPaints', type: 'Paint', isArray: true, value: 12 },
      { name: 'strokePaints', type: 'Paint', isArray: true, value: 13 },
      { name: 'strokeWeight', type: 'float', isArray: false, value: 14 },
      { name: 'strokeAlign', type: 'StrokeAlign', isArray: false, value: 15 },
      { name: 'dashPattern', type: 'float', isArray: true, value: 16 },
      { name: 'strokeCap', type: 'StrokeCap', isArray: false, value: 17 },
      { name: 'terminalCap', type: 'StrokeCap', isArray: false, value: 18 },
      { name: 'effects', type: 'Effect', isArray: true, value: 19 },
      { name: 'cornerRadius', type: 'float', isArray: false, value: 20 },
      { name: 'rectangleTopLeftCornerRadius', type: 'float', isArray: false, value: 21 },
      { name: 'rectangleTopRightCornerRadius', type: 'float', isArray: false, value: 22 },
      { name: 'rectangleBottomRightCornerRadius', type: 'float', isArray: false, value: 23 },
      { name: 'rectangleBottomLeftCornerRadius', type: 'float', isArray: false, value: 24 },
      { name: 'rectangleCornerRadiiIndependent', type: 'bool', isArray: false, value: 25 },
      { name: 'frameMaskDisabled', type: 'bool', isArray: false, value: 26 },
      { name: 'stackMode', type: 'StackMode', isArray: false, value: 27 },
      { name: 'stackSpacing', type: 'float', isArray: false, value: 28 },
      { name: 'stackPaddingTop', type: 'float', isArray: false, value: 29 },
      { name: 'stackPaddingRight', type: 'float', isArray: false, value: 30 },
      { name: 'stackPaddingBottom', type: 'float', isArray: false, value: 31 },
      { name: 'stackPaddingLeft', type: 'float', isArray: false, value: 32 },
      { name: 'stackPrimaryAlignItems', type: 'StackAlign', isArray: false, value: 33 },
      { name: 'stackCounterAlignItems', type: 'StackAlign', isArray: false, value: 34 },
      { name: 'horizontalConstraint', type: 'ConstraintType', isArray: false, value: 35 },
      { name: 'verticalConstraint', type: 'ConstraintType', isArray: false, value: 36 },
      { name: 'textData', type: 'TextData', isArray: false, value: 37 },
      { name: 'fontSize', type: 'float', isArray: false, value: 38 },
      { name: 'fontName', type: 'FontName', isArray: false, value: 39 },
      { name: 'fontWeight', type: 'float', isArray: false, value: 40 },
      { name: 'textAlignHorizontal', type: 'TextAlignHorizontal', isArray: false, value: 41 },
      { name: 'textDecoration', type: 'TextDecoration', isArray: false, value: 42 },
      { name: 'lineHeight', type: 'Number', isArray: false, value: 43 },
      { name: 'letterSpacing', type: 'Number', isArray: false, value: 44 },
      { name: 'count', type: 'uint', isArray: false, value: 45 },
      { name: 'starInnerScale', type: 'float', isArray: false, value: 46 },
      { name: 'vectorData', type: 'VectorData', isArray: false, value: 47 },
      { name: 'backgroundColor', type: 'Color', isArray: false, value: 48 },
      { name: 'backgroundEnabled', type: 'bool', isArray: false, value: 49 },
      { name: 'stackPositioning', type: 'StackPositioning', isArray: false, value: 50 },
      { name: 'symbolData', type: 'SymbolData', isArray: false, value: 51 },
      { name: 'internalOnly', type: 'bool', isArray: false, value: 52 },
      { name: 'isMask', type: 'bool', isArray: false, value: 53 },
    ],
  },
  {
    name: 'Message',
    kind: 'MESSAGE',
    fields: [
      { name: 'type', type: 'MessageType', isArray: false, value: 1 },
      { name: 'sessionID', type: 'uint', isArray: false, value: 2 },
      { name: 'ackID', type: 'uint', isArray: false, value: 3 },
      { name: 'nodeChanges', type: 'NodeChange', isArray: true, value: 4 },
      { name: 'blobs', type: 'Blob', isArray: true, value: 5 },
    ],
  },
];

// ============================================================================
// VectorNetwork Blob Encoder / Decoder (for Kiwi VECTOR nodes)
// ============================================================================

function encodeVectorNetworkBlob(paths, width, height) {
  const vertices = [];
  const segments = [];

  for (const path of paths || []) {
    let pts = Array.isArray(path?.points) ? path.points : [];
    let closed = Boolean(path?.closed);
    if (pts.length === 0 && typeof path?.d === 'string' && path.d.trim()) {
      const parsedSubpaths = parseSvgPathD(path.d);
      for (const sub of parsedSubpaths) {
        if (!sub.points || sub.points.length === 0) continue;
        const baseIdx = vertices.length;
        for (const pt of sub.points) {
          vertices.push({ x: Number(pt.x) || 0, y: Number(pt.y) || 0 });
        }
        const segCount = sub.closed
          ? sub.points.length
          : Math.max(0, sub.points.length - 1);
        for (let i = 0; i < segCount; i += 1) {
          const p0 = sub.points[i];
          const p1 = sub.points[(i + 1) % sub.points.length];
          segments.push({
            startVertex: baseIdx + i,
            startDx: Number(p0.handleOut?.x) || 0,
            startDy: Number(p0.handleOut?.y) || 0,
            endVertex: baseIdx + ((i + 1) % sub.points.length),
            endDx: Number(p1.handleIn?.x) || 0,
            endDy: Number(p1.handleIn?.y) || 0,
          });
        }
      }
      continue;
    }

    if (pts.length === 0) continue;
    const baseIdx = vertices.length;
    for (const pt of pts) {
      vertices.push({ x: Number(pt.x) || 0, y: Number(pt.y) || 0 });
    }
    const segCount = closed ? pts.length : Math.max(0, pts.length - 1);
    for (let i = 0; i < segCount; i += 1) {
      const i0 = i;
      const i1 = (i + 1) % pts.length;
      const p0 = pts[i0];
      const p1 = pts[i1];
      segments.push({
        startVertex: baseIdx + i0,
        startDx: Number(p0.handleOut?.x) || 0,
        startDy: Number(p0.handleOut?.y) || 0,
        endVertex: baseIdx + i1,
        endDx: Number(p1.handleIn?.x) || 0,
        endDy: Number(p1.handleIn?.y) || 0,
      });
    }
  }

  const byteLen = 12 + vertices.length * 12 + segments.length * 28;
  const out = new Uint8Array(byteLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, vertices.length, true);
  dv.setUint32(4, segments.length, true);
  dv.setUint32(8, 0, true);

  let pos = 12;
  for (const v of vertices) {
    dv.setUint32(pos, 0, true);
    dv.setFloat32(pos + 4, v.x, true);
    dv.setFloat32(pos + 8, v.y, true);
    pos += 12;
  }
  for (const s of segments) {
    dv.setUint32(pos, 0, true);
    dv.setUint32(pos + 4, s.startVertex, true);
    dv.setFloat32(pos + 8, s.startDx, true);
    dv.setFloat32(pos + 12, s.startDy, true);
    dv.setUint32(pos + 16, s.endVertex, true);
    dv.setFloat32(pos + 20, s.endDx, true);
    dv.setFloat32(pos + 24, s.endDy, true);
    pos += 28;
  }

  return {
    bytes: out,
    normalizedSize: { x: width || 1, y: height || 1 },
  };
}

function decodeVectorNetworkBlob(
  blobBytes,
  targetSize,
  normalizedSize,
  warnings = []
) {
  if (!(blobBytes instanceof Uint8Array) || blobBytes.length < 12) {
    return [];
  }
  const dv = new DataView(
    blobBytes.buffer,
    blobBytes.byteOffset,
    blobBytes.byteLength
  );
  const vertexCount = dv.getUint32(0, true);
  const segmentCount = dv.getUint32(4, true);
  const regionCount = dv.getUint32(8, true);
  if (regionCount > 0) {
    warnings.push(
      `VectorNetwork has ${regionCount} fill region(s); region winding topology omitted and imported as contours.`
    );
  }
  let pos = 12;
  if (pos + vertexCount * 12 > blobBytes.length) return [];

  const normX = normalizedSize?.x > 0 ? normalizedSize.x : targetSize?.x || 1;
  const normY = normalizedSize?.y > 0 ? normalizedSize.y : targetSize?.y || 1;
  const scaleX = targetSize?.x > 0 ? targetSize.x / normX : 1;
  const scaleY = targetSize?.y > 0 ? targetSize.y / normY : 1;

  const vertices = [];
  for (let i = 0; i < vertexCount; i += 1) {
    const x = dv.getFloat32(pos + 4, true) * scaleX;
    const y = dv.getFloat32(pos + 8, true) * scaleY;
    vertices.push({ x, y });
    pos += 12;
  }

  if (pos + segmentCount * 28 > blobBytes.length) return [];
  const segments = [];
  for (let i = 0; i < segmentCount; i += 1) {
    const startVertex = dv.getUint32(pos + 4, true);
    const startDx = dv.getFloat32(pos + 8, true) * scaleX;
    const startDy = dv.getFloat32(pos + 12, true) * scaleY;
    const endVertex = dv.getUint32(pos + 16, true);
    const endDx = dv.getFloat32(pos + 20, true) * scaleX;
    const endDy = dv.getFloat32(pos + 24, true) * scaleY;
    segments.push({
      startVertex,
      startDx,
      startDy,
      endVertex,
      endDx,
      endDy,
    });
    pos += 28;
  }

  if (segments.length === 0) {
    if (vertices.length === 0) return [];
    return [
      {
        closed: false,
        points: vertices.map((v) => ({
          x: v.x,
          y: v.y,
          handleIn: null,
          handleOut: null,
        })),
      },
    ];
  }

  // Build undirected adjacency so reversed segments (endVertex -> startVertex) connect cleanly
  const used = new Array(segments.length).fill(false);
  const adj = new Map();
  const addEdge = (vIdx, edge) => {
    if (!adj.has(vIdx)) adj.set(vIdx, []);
    adj.get(vIdx).push(edge);
  };

  segments.forEach((s, idx) => {
    addEdge(s.startVertex, {
      segIdx: idx,
      from: s.startVertex,
      to: s.endVertex,
      outDx: s.startDx,
      outDy: s.startDy,
      inDx: s.endDx,
      inDy: s.endDy,
      forward: true,
    });
    addEdge(s.endVertex, {
      segIdx: idx,
      from: s.endVertex,
      to: s.startVertex,
      outDx: s.endDx,
      outDy: s.endDy,
      inDx: s.startDx,
      inDy: s.startDy,
      forward: false,
    });
  });

  const pickNext = (vIdx) => {
    const list = adj.get(vIdx) || [];
    const fwd = list.find((e) => !used[e.segIdx] && e.forward);
    if (fwd) return fwd;
    return list.find((e) => !used[e.segIdx]) || null;
  };

  const paths = [];
  for (let i = 0; i < segments.length; i += 1) {
    if (used[i]) continue;
    used[i] = true;
    const s0 = segments[i];
    const chain = [
      {
        from: s0.startVertex,
        to: s0.endVertex,
        outDx: s0.startDx,
        outDy: s0.startDy,
        inDx: s0.endDx,
        inDy: s0.endDy,
      },
    ];

    let head = s0.startVertex;
    let tail = s0.endVertex;

    while (tail !== head) {
      const next = pickNext(tail);
      if (!next) break;
      used[next.segIdx] = true;
      chain.push(next);
      tail = next.to;
    }

    // If still open, try extending backward from head
    while (tail !== head) {
      const prev = pickNext(head);
      if (!prev) break;
      used[prev.segIdx] = true;
      // Prepend edge reversed so it enters `head` from `prev.to`
      chain.unshift({
        from: prev.to,
        to: head,
        outDx: prev.inDx,
        outDy: prev.inDy,
        inDx: prev.outDx,
        inDy: prev.outDy,
      });
      head = prev.to;
    }

    const closed = tail === head;
    const pts = [];
    for (let k = 0; k < chain.length; k += 1) {
      const seg = chain[k];
      const v = vertices[seg.from] || { x: 0, y: 0 };
      const prevSeg = k > 0 ? chain[k - 1] : closed ? chain[chain.length - 1] : null;
      const handleIn =
        prevSeg && (prevSeg.inDx !== 0 || prevSeg.inDy !== 0)
          ? { x: prevSeg.inDx, y: prevSeg.inDy }
          : null;
      const handleOut =
        seg.outDx !== 0 || seg.outDy !== 0
          ? { x: seg.outDx, y: seg.outDy }
          : null;
      pts.push({ x: v.x, y: v.y, handleIn, handleOut });
    }
    if (!closed) {
      const lastSeg = chain[chain.length - 1];
      const v = vertices[lastSeg.to] || { x: 0, y: 0 };
      const handleIn =
        lastSeg.inDx !== 0 || lastSeg.inDy !== 0
          ? { x: lastSeg.inDx, y: lastSeg.inDy }
          : null;
      pts.push({ x: v.x, y: v.y, handleIn, handleOut: null });
    }
    paths.push({ closed, points: pts });
  }

  return paths;
}

// ============================================================================
// Kiwi <-> Canonical Document Conversion
// ============================================================================

function guidKey(guid) {
  if (!guid || typeof guid !== 'object') return '';
  return `${guid.sessionID ?? 0}:${guid.localID ?? 0}`;
}

function invert2x3Matrix(t) {
  const m00 = Number(t?.m00 ?? 1);
  const m01 = Number(t?.m01 ?? 0);
  const m02 = Number(t?.m02 ?? 0);
  const m10 = Number(t?.m10 ?? 0);
  const m11 = Number(t?.m11 ?? 1);
  const m12 = Number(t?.m12 ?? 0);
  const det = m00 * m11 - m01 * m10;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-8) return null;
  const inv00 = m11 / det;
  const inv01 = -m01 / det;
  const inv10 = -m10 / det;
  const inv11 = m00 / det;
  const inv02 = -(inv00 * m02 + inv01 * m12);
  const inv12 = -(inv10 * m02 + inv11 * m12);
  return { m00: inv00, m01: inv01, m02: inv02, m10: inv10, m11: inv11, m12: inv12 };
}

function apply2x3(m, x, y) {
  return {
    x: Number((m.m00 * x + m.m01 * y + m.m02).toFixed(6)),
    y: Number((m.m10 * x + m.m11 * y + m.m12).toFixed(6)),
  };
}

function gradientHandlesToKiwiTransform(type, handles) {
  const h = Array.isArray(handles) ? handles : [];
  if (type === 'GRADIENT_RADIAL') {
    const h0 = h[0] || { x: 0.5, y: 0.5 };
    const h1 = h[1] || { x: 1, y: 0.5 };
    const e1x = 2 * (h1.x - h0.x);
    const e1y = 2 * (h1.y - h0.y);
    const h2 = h[2] || { x: h0.x - (h1.y - h0.y), y: h0.y + (h1.x - h0.x) };
    let e2x = 2 * (h2.x - h0.x);
    let e2y = 2 * (h2.y - h0.y);
    if (Math.abs(e1x * e2y - e1y * e2x) < 1e-6) {
      e2x = -e1y;
      e2y = e1x;
    }
    const inv = {
      m00: e1x,
      m01: e2x,
      m02: h0.x - 0.5 * e1x - 0.5 * e2x,
      m10: e1y,
      m11: e2y,
      m12: h0.y - 0.5 * e1y - 0.5 * e2y,
    };
    return invert2x3Matrix(inv) || { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
  }

  // GRADIENT_LINEAR: h0 = inv(0, 0.5), h1 = inv(1, 0.5), h2 = inv(0, 1)
  const h0 = h[0] || { x: 0, y: 0.5 };
  const h1 = h[1] || { x: 1, y: 0.5 };
  const e1x = h1.x - h0.x;
  const e1y = h1.y - h0.y;
  const h2 = h[2];
  let e2x = h2 ? 2 * (h2.x - h0.x) : -e1y;
  let e2y = h2 ? 2 * (h2.y - h0.y) : e1x;
  if (Math.abs(e1x * e2y - e1y * e2x) < 1e-6) {
    e2x = -e1y;
    e2y = e1x;
  }
  const inv = {
    m00: e1x,
    m01: e2x,
    m02: h0.x - 0.5 * e2x,
    m10: e1y,
    m11: e2y,
    m12: h0.y - 0.5 * e2y,
  };
  return invert2x3Matrix(inv) || { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };
}

function kiwiTransformToGradientHandles(type, transform) {
  const inv = invert2x3Matrix(transform);
  if (!inv) {
    return type === 'GRADIENT_RADIAL'
      ? [
          { x: 0.5, y: 0.5 },
          { x: 1, y: 0.5 },
          { x: 0.5, y: 1 },
        ]
      : [
          { x: 0, y: 0.5 },
          { x: 1, y: 0.5 },
          { x: 0, y: 1 },
        ];
  }
  if (type === 'GRADIENT_RADIAL') {
    return [apply2x3(inv, 0.5, 0.5), apply2x3(inv, 1, 0.5), apply2x3(inv, 0.5, 1)];
  }
  return [apply2x3(inv, 0, 0.5), apply2x3(inv, 1, 0.5), apply2x3(inv, 0, 1)];
}

function matrixFromNodeGeometry(node) {
  const x = Number(node.x) || 0;
  const y = Number(node.y) || 0;
  const w = Number(node.width) || 0;
  const h = Number(node.height) || 0;
  const rot = Number(node.rotation) || 0;
  const sx = node.flipX ? -1 : 1;
  const sy = node.flipY ? -1 : 1;
  if (Math.abs(rot) < 1e-6 && sx === 1 && sy === 1) {
    return { m00: 1, m01: 0, m02: x, m10: 0, m11: 1, m12: y };
  }
  const rad = (rot * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const m00 = cos * sx;
  const m01 = -sin * sy;
  const m10 = sin * sx;
  const m11 = cos * sy;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const tx = cx - (m00 * w + m01 * h) / 2;
  const ty = cy - (m10 * w + m11 * h) / 2;
  return { m00, m01, m02: tx, m10, m11, m12: ty };
}

function geometryFromMatrixAndSize(transform, size) {
  const w = Math.max(0, Number(size?.x) || 0);
  const h = Math.max(0, Number(size?.y) || 0);
  if (!transform || typeof transform !== 'object') {
    return { x: 0, y: 0, width: w, height: h, rotation: 0, flipX: false, flipY: false };
  }
  const m00 = Number(transform.m00 ?? 1);
  const m01 = Number(transform.m01 ?? 0);
  const m02 = Number(transform.m02 ?? 0);
  const m10 = Number(transform.m10 ?? 0);
  const m11 = Number(transform.m11 ?? 1);
  const m12 = Number(transform.m12 ?? 0);

  const det = m00 * m11 - m01 * m10;
  let flipX = false;
  let flipY = false;
  let rotation;

  if (det < 0) {
    const rotIfFlipX = (Math.atan2(-m10, -m00) * 180) / Math.PI;
    const rotIfFlipY = (Math.atan2(m10, m00) * 180) / Math.PI;
    if (Math.abs(rotIfFlipY) < Math.abs(rotIfFlipX)) {
      flipY = true;
      rotation = rotIfFlipY;
    } else {
      flipX = true;
      rotation = rotIfFlipX;
    }
  } else {
    rotation = (Math.atan2(m10, m00) * 180) / Math.PI;
  }

  if (Math.abs(rotation) < 1e-5) rotation = 0;
  const cx = m02 + (m00 * w + m01 * h) / 2;
  const cy = m12 + (m10 * w + m11 * h) / 2;
  return {
    x: cx - w / 2,
    y: cy - h / 2,
    width: w,
    height: h,
    rotation,
    flipX,
    flipY,
  };
}

function fontStyleFromWeight(weight) {
  const w = Number(weight) || 400;
  if (w >= 900) return 'Black';
  if (w >= 800) return 'ExtraBold';
  if (w >= 700) return 'Bold';
  if (w >= 600) return 'SemiBold';
  if (w >= 500) return 'Medium';
  if (w <= 200) return 'Thin';
  if (w <= 300) return 'Light';
  return 'Regular';
}

function fontWeightFromStyle(styleStr, explicitWeight) {
  if (Number.isFinite(Number(explicitWeight)) && Number(explicitWeight) >= 100) {
    return Number(explicitWeight);
  }
  const s = String(styleStr || '')
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  if (s.includes('black') || s.includes('heavy')) return 900;
  if (s.includes('extrabold') || s.includes('ultrabold')) return 800;
  if (s.includes('semibold') || s.includes('demibold')) return 600;
  if (s.includes('bold')) return 700;
  if (s.includes('medium')) return 500;
  if (s.includes('extralight') || s.includes('ultralight')) return 200;
  if (s.includes('light')) return 300;
  if (s.includes('thin') || s.includes('hairline')) return 100;
  return 400;
}

function mapArrowCapToKiwi(cap) {
  if (cap === 'ARROW') return 'ARROW_LINES';
  if (cap === 'TRIANGLE') return 'TRIANGLE_FILLED';
  if (cap === 'CIRCLE') return 'CIRCLE_FILLED';
  if (cap === 'DIAMOND') return 'DIAMOND_FILLED';
  return 'NONE';
}

function mapKiwiCapToArrow(cap) {
  if (cap === 'ARROW_LINES' || cap === 'ARROW_EQUILATERAL') return 'ARROW';
  if (cap === 'TRIANGLE_FILLED') return 'TRIANGLE';
  if (cap === 'CIRCLE_FILLED') return 'CIRCLE';
  if (cap === 'DIAMOND_FILLED') return 'DIAMOND';
  return 'NONE';
}

function documentToKiwiMessage(doc) {
  const norm = normalizeDocument(doc);
  const nodeChanges = [];
  const blobs = [];
  const extractedImages = new Map();
  let nextLocalId = 1;

  const docGuid = { sessionID: 0, localID: nextLocalId++ };
  nodeChanges.push({
    guid: docGuid,
    phase: 'CREATED',
    type: 'DOCUMENT',
    name: norm.name,
    visible: true,
  });

  function registerImageDataUrl(dataUrl, preferredHash) {
    if (typeof dataUrl !== 'string' || !dataUrl) return null;
    const rawBytes = dataUrlToBytes(dataUrl);
    if (!rawBytes) return null;
    const hashBytes = sha1Bytes(rawBytes);
    const hashHex =
      typeof preferredHash === 'string' && preferredHash.length === 40
        ? preferredHash
        : bytesToHex(hashBytes);
    if (!extractedImages.has(hashHex)) {
      extractedImages.set(hashHex, rawBytes);
    }
    return hexToBytes(hashHex);
  }

  for (const [h, url] of Object.entries(norm.images || {})) {
    registerImageDataUrl(url, h);
  }

  function convertPaintToKiwi(p, nodeFallbackImageUrl = null, nodeFallbackHash = null) {
    const type =
      p.type === 'GRADIENT_LINEAR' ||
      p.type === 'GRADIENT_RADIAL' ||
      p.type === 'IMAGE'
        ? p.type
        : 'SOLID';
    const kp = {
      type,
      visible: p.visible !== false,
      opacity: p.opacity ?? 1,
      blendMode: p.blendMode || 'NORMAL',
    };
    if (type === 'SOLID') {
      kp.color = normalizeColor(p.color);
    } else if (type === 'GRADIENT_LINEAR' || type === 'GRADIENT_RADIAL') {
      kp.stops = (p.gradientStops || []).map((s) => ({
        color: normalizeColor(s.color),
        position: s.position ?? 0,
      }));
      kp.transform = gradientHandlesToKiwiTransform(
        type,
        p.gradientHandlePositions
      );
    } else if (type === 'IMAGE') {
      const url =
        p.imageDataUrl ||
        nodeFallbackImageUrl ||
        (p.imageHash && norm.images?.[p.imageHash]) ||
        (nodeFallbackHash && norm.images?.[nodeFallbackHash]);
      const hashHex = p.imageHash || nodeFallbackHash || '';
      const hashBytes = url ? registerImageDataUrl(url, hashHex) : hexToBytes(hashHex);
      if (hashBytes && hashBytes.length > 0) {
        kp.image = { hash: hashBytes, name: hashHex };
      }
      kp.imageScaleMode =
        p.scaleMode === 'FIT' || p.scaleMode === 'TILE' ? p.scaleMode : 'FILL';
    }
    return kp;
  }

  function convertEffectsToKiwi(effects) {
    return (effects || []).map((fx) => ({
      type:
        fx.type === 'LAYER_BLUR'
          ? 'FOREGROUND_BLUR'
          : fx.type === 'BACKGROUND_BLUR'
            ? 'BACKGROUND_BLUR'
            : fx.type || 'DROP_SHADOW',
      color: normalizeColor(fx.color),
      offset: { x: fx.offset?.x ?? 0, y: fx.offset?.y ?? 0 },
      radius: fx.radius ?? 0,
      spread: fx.spread ?? 0,
      visible: fx.visible !== false,
    }));
  }

  function posToken(idx) {
    return String(idx + 1).padStart(6, '0');
  }

  function walkNode(node, parentGuid, index) {
    const guid = { sessionID: 1, localID: nextLocalId++ };
    let kiwiType = node.type;
    if (kiwiType === 'POLYGON') kiwiType = 'REGULAR_POLYGON';
    else if (kiwiType === 'ARROW') kiwiType = 'LINE';
    else if (kiwiType === 'IMAGE') kiwiType = 'RECTANGLE';

    let fillPaints = (node.fills || []).map((p) =>
      convertPaintToKiwi(p, node.imageDataUrl, node.imageHash)
    );
    const imgUrl = resolveImageDataUrl(norm, node);
    if (
      node.type === 'IMAGE' &&
      !fillPaints.some((p) => p.type === 'IMAGE') &&
      (imgUrl || node.imageHash)
    ) {
      const hashBytes = imgUrl
        ? registerImageDataUrl(imgUrl, node.imageHash)
        : hexToBytes(node.imageHash);
      if (hashBytes && hashBytes.length > 0) {
        fillPaints = [
          {
            type: 'IMAGE',
            visible: true,
            opacity: 1,
            blendMode: 'NORMAL',
            image: { hash: hashBytes, name: node.imageHash || node.name },
            imageScaleMode:
              node.scaleMode === 'FIT' || node.scaleMode === 'TILE'
                ? node.scaleMode
                : 'FILL',
          },
          ...fillPaints,
        ];
      }
    }

    const primaryStroke = node.strokes?.[0];
    const nc = {
      guid,
      phase: 'CREATED',
      parentIndex: { guid: parentGuid, position: posToken(index) },
      type: kiwiType,
      name: node.name,
      visible: node.visible !== false,
      locked: Boolean(node.locked),
      opacity: node.opacity ?? 1,
      blendMode: node.blendMode || 'NORMAL',
      size: { x: node.width || 0, y: node.height || 0 },
      transform: matrixFromNodeGeometry(node),
      fillPaints,
      strokePaints: (node.strokes || []).map((s) => convertPaintToKiwi(s)),
      strokeWeight: primaryStroke?.weight ?? node.strokeWeight ?? 1,
      strokeAlign: primaryStroke?.align ?? node.strokeAlign ?? 'CENTER',
      dashPattern: primaryStroke?.dashPattern ?? node.dashPattern ?? [],
      effects: convertEffectsToKiwi(node.effects),
      cornerRadius: node.cornerRadius ?? 0,
      frameMaskDisabled: !node.clipsContent,
      stackMode: node.layoutMode || 'NONE',
      stackPositioning: node.layoutPositioning || 'AUTO',
      stackSpacing: node.itemSpacing ?? 0,
      stackPaddingTop: node.padding?.top ?? 0,
      stackPaddingRight: node.padding?.right ?? 0,
      stackPaddingBottom: node.padding?.bottom ?? 0,
      stackPaddingLeft: node.padding?.left ?? 0,
      stackPrimaryAlignItems: node.primaryAxisAlignItems || 'MIN',
      stackCounterAlignItems: node.counterAxisAlignItems || 'MIN',
      horizontalConstraint: node.constraints?.horizontal || 'MIN',
      verticalConstraint: node.constraints?.vertical || 'MIN',
    };

    if (Array.isArray(node.cornerRadii) && node.cornerRadii.length === 4) {
      nc.rectangleCornerRadiiIndependent = true;
      nc.rectangleTopLeftCornerRadius = node.cornerRadii[0];
      nc.rectangleTopRightCornerRadius = node.cornerRadii[1];
      nc.rectangleBottomRightCornerRadius = node.cornerRadii[2];
      nc.rectangleBottomLeftCornerRadius = node.cornerRadii[3];
    }

    if (node.type === 'LINE' || node.type === 'ARROW') {
      nc.strokeCap = mapArrowCapToKiwi(node.arrowStart);
      nc.terminalCap = mapArrowCapToKiwi(
        node.arrowEnd || (node.type === 'ARROW' ? 'TRIANGLE' : 'NONE')
      );
    }

    if (node.type === 'POLYGON' || node.type === 'STAR') {
      nc.count = node.pointCount ?? (node.type === 'STAR' ? 5 : 3);
      if (node.type === 'STAR') {
        nc.starInnerScale = node.innerRadiusRatio ?? 0.382;
      }
    }

    if (node.type === 'TEXT') {
      const cleanFamily = String(node.fontFamily || 'Inter')
        .split(',')[0]
        .trim()
        .replace(/^["']|["']$/g, '');
      nc.textData = { characters: node.characters ?? '' };
      nc.fontSize = node.fontSize ?? 16;
      nc.fontWeight = node.fontWeight ?? 400;
      nc.fontName = {
        family: cleanFamily || 'Inter',
        style: fontStyleFromWeight(node.fontWeight),
        postscript: '',
      };
      nc.textAlignHorizontal = node.textAlignHorizontal || 'LEFT';
      nc.textDecoration = node.textDecoration || 'NONE';
      nc.lineHeight = {
        value: node.lineHeight ?? 1.4,
        units: (node.lineHeight ?? 1.4) <= 5 ? 'RAW' : 'PIXELS',
      };
      nc.letterSpacing = {
        value: node.letterSpacing ?? 0,
        units: 'PIXELS',
      };
    }

    if (node.type === 'VECTOR' && Array.isArray(node.paths) && node.paths.length > 0) {
      const vn = encodeVectorNetworkBlob(node.paths, node.width, node.height);
      const blobIndex = blobs.length;
      blobs.push({ bytes: vn.bytes });
      nc.vectorData = {
        vectorNetworkBlob: blobIndex,
        normalizedSize: vn.normalizedSize,
      };
    }

    nodeChanges.push(nc);

    if (Array.isArray(node.children)) {
      node.children.forEach((child, cIdx) => walkNode(child, guid, cIdx));
    }
  }

  norm.pages.forEach((page, pIdx) => {
    const pageGuid = { sessionID: 1, localID: nextLocalId++ };
    nodeChanges.push({
      guid: pageGuid,
      phase: 'CREATED',
      parentIndex: { guid: docGuid, position: posToken(pIdx) },
      type: 'CANVAS',
      name: page.name,
      visible: true,
      backgroundColor: normalizeColor(page.backgroundColor),
      backgroundEnabled: true,
    });
    page.children.forEach((child, cIdx) => walkNode(child, pageGuid, cIdx));
  });

  return {
    message: {
      type: 'NODE_CHANGES',
      sessionID: 1,
      ackID: 0,
      nodeChanges,
      blobs,
    },
    extractedImages,
  };
}

function kiwiMessageToDocument(msg, imagesByHash, metaName = '', warnings = []) {
  const nodeChanges = Array.isArray(msg?.nodeChanges) ? msg.nodeChanges : [];
  const blobs = Array.isArray(msg?.blobs) ? msg.blobs : [];

  const docImages = {};
  for (const [k, v] of imagesByHash.entries()) {
    docImages[k] = v;
  }

  let expandedNodeCount = 0;
  const byKey = new Map();
  const childrenByParentKey = new Map();
  let docChange = null;

  for (const nc of nodeChanges) {
    if (!nc || nc.phase === 'REMOVED') continue;
    const key = guidKey(nc.guid);
    if (!key) continue;
    if (nc.type === 'DOCUMENT') {
      docChange = nc;
    }
    byKey.set(key, nc);
    const parentKey = guidKey(nc.parentIndex?.guid);
    if (parentKey) {
      if (!childrenByParentKey.has(parentKey)) {
        childrenByParentKey.set(parentKey, []);
      }
      childrenByParentKey.get(parentKey).push(nc);
    }
  }

  for (const list of childrenByParentKey.values()) {
    list.sort((a, b) => {
      const pa = String(a.parentIndex?.position ?? '');
      const pb = String(b.parentIndex?.position ?? '');
      if (pa < pb) return -1;
      if (pa > pb) return 1;
      return 0;
    });
  }

  function resolvePaintImage(paint) {
    let hashHex = null;
    if (paint?.image?.hash instanceof Uint8Array && paint.image.hash.length > 0) {
      hashHex = bytesToHex(paint.image.hash);
    } else if (typeof paint?.image?.hash === 'string' && paint.image.hash) {
      hashHex = paint.image.hash.toLowerCase();
    } else if (typeof paint?.image?.name === 'string' && paint.image.name) {
      hashHex = paint.image.name.toLowerCase();
    }
    if (hashHex && !docImages[hashHex]) {
      warnings.push(`Referenced image hash "${hashHex}" not found in archive.`);
    }
    // Store ONLY imageHash on paint/node; full data URL lives once in doc.images[hashHex]
    return { hashHex };
  }

  function convertKiwiPaint(p) {
    const rawType = String(p?.type || 'SOLID').toUpperCase();
    if (rawType === 'IMAGE') {
      const { hashHex } = resolvePaintImage(p);
      return {
        id: generateId('paint'),
        type: 'IMAGE',
        visible: p.visible !== false,
        opacity: p.opacity ?? 1,
        blendMode:
          p.blendMode === 'PASS_THROUGH' ? 'NORMAL' : p.blendMode || 'NORMAL',
        scaleMode: ['FILL', 'FIT', 'CROP', 'TILE'].includes(p.imageScaleMode)
          ? p.imageScaleMode
          : 'FILL',
        imageHash: hashHex,
        imageDataUrl: null,
      };
    }
    if (
      rawType === 'GRADIENT_LINEAR' ||
      rawType === 'GRADIENT_RADIAL' ||
      rawType === 'GRADIENT_ANGULAR' ||
      rawType === 'GRADIENT_DIAMOND'
    ) {
      const type =
        rawType === 'GRADIENT_RADIAL' ? 'GRADIENT_RADIAL' : 'GRADIENT_LINEAR';
      const stops =
        Array.isArray(p.stops) && p.stops.length >= 2
          ? p.stops.map((s) => ({
              position: s.position ?? 0,
              color: normalizeColor(s.color),
            }))
          : [
              { position: 0, color: { r: 0.145, g: 0.388, b: 0.922, a: 1 } },
              { position: 1, color: { r: 0.25, g: 0.35, b: 0.95, a: 1 } },
            ];
      const handles = kiwiTransformToGradientHandles(type, p.transform);
      return {
        id: generateId('paint'),
        type,
        visible: p.visible !== false,
        opacity: p.opacity ?? 1,
        blendMode:
          p.blendMode === 'PASS_THROUGH' ? 'NORMAL' : p.blendMode || 'NORMAL',
        gradientStops: stops,
        gradientHandlePositions: handles,
      };
    }
    return {
      id: generateId('paint'),
      type: 'SOLID',
      visible: p.visible !== false,
      opacity: p.opacity ?? 1,
      blendMode:
        p.blendMode === 'PASS_THROUGH' ? 'NORMAL' : p.blendMode || 'NORMAL',
      color: normalizeColor(p.color),
    };
  }

  function convertKiwiNode(
    nc,
    visited = new Set(),
    symbolStack = new Set(),
    instantiatedMap = null
  ) {
    const key = guidKey(nc.guid);
    if (visited.has(key)) return null;
    expandedNodeCount += 1;
    if (expandedNodeCount > MAX_EXPANDED_NODES) {
      throw new Error(
        `Document exceeds maximum expanded node limit (${MAX_EXPANDED_NODES}) during component instance expansion`
      );
    }
    const nextVisited = new Set(visited);
    nextVisited.add(key);

    const rawType = String(nc.type || 'RECTANGLE').toUpperCase();
    let canonType = rawType;
    if (rawType === 'ROUNDED_RECTANGLE') canonType = 'RECTANGLE';
    else if (rawType === 'REGULAR_POLYGON') canonType = 'POLYGON';
    else if (rawType === 'BOOLEAN_OPERATION') {
      canonType = 'GROUP';
      warnings.push(
        `BOOLEAN_OPERATION "${nc.name || key}" imported as GROUP; boolean vector combining is not performed.`
      );
    } else if (rawType === 'SYMBOL' || rawType === 'INSTANCE') {
      canonType = 'FRAME';
    }

    if (nc.isMask) {
      warnings.push(
        `Mask property (isMask) on "${nc.name || key}" is not supported and was ignored.`
      );
    }
    if (nc.arcData && rawType === 'ELLIPSE') {
      warnings.push(
        `Ellipse arcData on "${nc.name || key}" is not supported and was imported as full ellipse.`
      );
    }

    const geom = geometryFromMatrixAndSize(nc.transform, nc.size);
    const fills = Array.isArray(nc.fillPaints)
      ? nc.fillPaints.map(convertKiwiPaint)
      : [];

    const arrowStart = mapKiwiCapToArrow(nc.strokeCap);
    const arrowEnd = mapKiwiCapToArrow(nc.terminalCap);
    if (canonType === 'LINE' && (arrowStart !== 'NONE' || arrowEnd !== 'NONE')) {
      canonType = 'ARROW';
    }

    // Only promote RECTANGLE to IMAGE when it has a single visible opaque IMAGE fill
    const imgFill = fills.find((f) => f.type === 'IMAGE');
    if (
      canonType === 'RECTANGLE' &&
      imgFill &&
      fills.length === 1 &&
      imgFill.visible !== false &&
      (imgFill.opacity ?? 1) >= 0.9999 &&
      imgFill.imageHash
    ) {
      canonType = 'IMAGE';
    }

    const strokeWeight = nc.strokeWeight ?? 1;
    const strokeAlign = nc.strokeAlign || 'CENTER';
    const dashPattern = Array.isArray(nc.dashPattern) ? nc.dashPattern : [];
    const strokes = Array.isArray(nc.strokePaints)
      ? nc.strokePaints.map((sp) => ({
          ...convertKiwiPaint(sp),
          weight: strokeWeight,
          align: strokeAlign,
          dashPattern,
        }))
      : [];

    const effects = Array.isArray(nc.effects)
      ? nc.effects.map((fx) => ({
          id: generateId('fx'),
          type:
            fx.type === 'FOREGROUND_BLUR' || fx.type === 'LAYER_BLUR'
              ? 'LAYER_BLUR'
              : fx.type === 'BACKGROUND_BLUR'
                ? 'BACKGROUND_BLUR'
                : fx.type === 'INNER_SHADOW'
                  ? 'INNER_SHADOW'
                  : 'DROP_SHADOW',
          visible: fx.visible !== false,
          color: normalizeColor(fx.color, { r: 0, g: 0, b: 0, a: 0.25 }),
          offset: { x: fx.offset?.x ?? 0, y: fx.offset?.y ?? 4 },
          radius: fx.radius ?? 8,
          spread: fx.spread ?? 0,
        }))
      : [];

    const cornerRadii = nc.rectangleCornerRadiiIndependent
      ? [
          nc.rectangleTopLeftCornerRadius ?? nc.cornerRadius ?? 0,
          nc.rectangleTopRightCornerRadius ?? nc.cornerRadius ?? 0,
          nc.rectangleBottomRightCornerRadius ?? nc.cornerRadius ?? 0,
          nc.rectangleBottomLeftCornerRadius ?? nc.cornerRadius ?? 0,
        ]
      : null;

    let childNodes = [];
    const directChildren = childrenByParentKey.get(key) || [];
    if (rawType === 'INSTANCE' && directChildren.length === 0) {
      const symKey = guidKey(nc.symbolData?.symbolID);
      const symbolNc = symKey ? byKey.get(symKey) : null;
      if (!symbolNc) {
        if (symKey) {
          warnings.push(
            `Instance "${nc.name || key}" references missing symbol ${symKey}.`
          );
        }
      } else if (!symbolStack.has(symKey)) {
        const nextSymStack = new Set(symbolStack);
        nextSymStack.add(symKey);
        const symDescMap = new Map();
        const symChildren = childrenByParentKey.get(symKey) || [];
        childNodes = symChildren
          .map((c) => convertKiwiNode(c, nextVisited, nextSymStack, symDescMap))
          .filter(Boolean);

        // Scale children proportionally if instance dimensions differ from symbol
        const sw = Number(symbolNc.size?.x) || 0;
        const sh = Number(symbolNc.size?.y) || 0;
        if (
          sw > 0 &&
          sh > 0 &&
          (Math.abs(geom.width - sw) > 0.5 || Math.abs(geom.height - sh) > 0.5)
        ) {
          const sx = geom.width / sw;
          const sy = geom.height / sh;
          for (const ch of childNodes) {
            ch.x *= sx;
            ch.y *= sy;
            ch.width *= sx;
            ch.height *= sy;
          }
        }

        // Apply basic symbolOverrides (characters, fillPaints, visible, name, opacity)
        const overridesList =
          nc.symbolData?.symbolOverrides || nc.derivedSymbolData || [];
        if (Array.isArray(overridesList)) {
          for (const ov of overridesList) {
            const guids = ov?.guidPath?.guids;
            if (!Array.isArray(guids) || guids.length === 0) continue;
            const targetKey = guidKey(guids[guids.length - 1]);
            const targetNode = symDescMap.get(targetKey);
            if (!targetNode) continue;
            if (ov.name !== undefined) targetNode.name = ov.name;
            if (ov.visible !== undefined) targetNode.visible = Boolean(ov.visible);
            if (ov.opacity !== undefined) targetNode.opacity = ov.opacity;
            const ovChars = ov.textData?.characters ?? ov.characters;
            if (ovChars !== undefined && targetNode.type === 'TEXT') {
              targetNode.characters = ovChars;
            }
            if (Array.isArray(ov.fillPaints)) {
              targetNode.fills = ov.fillPaints.map(convertKiwiPaint);
            }
          }
        }
      }
    } else {
      const childSymStack = rawType === 'SYMBOL' ? new Set([...symbolStack, key]) : symbolStack;
      childNodes = directChildren
        .map((c) => convertKiwiNode(c, nextVisited, childSymStack, instantiatedMap))
        .filter(Boolean);
    }

    const overrides = {
      name: nc.name || canonType,
      visible: nc.visible !== false,
      locked: Boolean(nc.locked),
      x: geom.x,
      y: geom.y,
      width: geom.width,
      height: geom.height,
      rotation: geom.rotation,
      flipX: geom.flipX,
      flipY: geom.flipY,
      opacity: nc.opacity ?? 1,
      blendMode:
        nc.blendMode === 'PASS_THROUGH' ? 'NORMAL' : nc.blendMode || 'NORMAL',
      fills: canonType === 'IMAGE' ? [] : fills,
      strokes,
      strokeWeight,
      strokeAlign,
      dashPattern,
      effects,
      cornerRadius: nc.cornerRadius ?? 0,
      cornerRadii,
      clipsContent:
        nc.frameMaskDisabled !== undefined
          ? !nc.frameMaskDisabled
          : canonType === 'FRAME',
      layoutMode: nc.stackMode || 'NONE',
      layoutPositioning: nc.stackPositioning === 'ABSOLUTE' ? 'ABSOLUTE' : 'AUTO',
      itemSpacing: nc.stackSpacing ?? 0,
      padding: {
        top:
          nc.stackPaddingTop ?? nc.stackVerticalPadding ?? nc.stackPadding ?? 0,
        right:
          nc.stackPaddingRight ??
          nc.stackHorizontalPadding ??
          nc.stackPadding ??
          0,
        bottom:
          nc.stackPaddingBottom ??
          nc.stackVerticalPadding ??
          nc.stackPadding ??
          0,
        left:
          nc.stackPaddingLeft ??
          nc.stackHorizontalPadding ??
          nc.stackPadding ??
          0,
      },
      primaryAxisAlignItems: nc.stackPrimaryAlignItems || 'MIN',
      counterAxisAlignItems: nc.stackCounterAlignItems || 'MIN',
      constraints: {
        horizontal: nc.horizontalConstraint || 'MIN',
        vertical: nc.verticalConstraint || 'MIN',
      },
      children: childNodes,
    };

    if (canonType === 'TEXT') {
      overrides.characters = nc.textData?.characters ?? nc.characters ?? '';
      overrides.fontSize = nc.fontSize ?? 16;
      overrides.fontFamily = formatCssFontFamily(nc.fontName?.family || 'Inter');
      overrides.fontWeight = fontWeightFromStyle(
        nc.fontName?.style,
        nc.fontWeight
      );
      overrides.textAlignHorizontal = nc.textAlignHorizontal || 'LEFT';
      overrides.textDecoration = nc.textDecoration || 'NONE';
      if (nc.lineHeight && typeof nc.lineHeight === 'object') {
        overrides.lineHeight =
          nc.lineHeight.units === 'PERCENT'
            ? (nc.lineHeight.value || 140) / 100
            : nc.lineHeight.value || 1.4;
      }
      if (nc.letterSpacing && typeof nc.letterSpacing === 'object') {
        overrides.letterSpacing =
          nc.letterSpacing.units === 'PERCENT'
            ? ((nc.letterSpacing.value || 0) / 100) * overrides.fontSize
            : nc.letterSpacing.value || 0;
      }
    }

    if (canonType === 'POLYGON') {
      overrides.pointCount = nc.count ?? 3;
    }

    if (canonType === 'STAR') {
      overrides.pointCount = nc.count ?? 5;
      overrides.innerRadiusRatio = nc.starInnerScale ?? 0.382;
    }

    if (canonType === 'LINE' || canonType === 'ARROW') {
      overrides.arrowStart = arrowStart;
      overrides.arrowEnd = arrowEnd;
    }

    if (canonType === 'IMAGE' && imgFill) {
      overrides.imageHash = imgFill.imageHash;
      overrides.imageDataUrl = null;
      overrides.scaleMode = imgFill.scaleMode || 'FILL';
    }

    if (canonType === 'VECTOR') {
      const blobIdx = nc.vectorData?.vectorNetworkBlob;
      const blob = blobIdx !== undefined ? blobs[blobIdx]?.bytes : null;
      if (blob instanceof Uint8Array) {
        overrides.paths = decodeVectorNetworkBlob(
          blob,
          nc.size,
          nc.vectorData?.normalizedSize,
          warnings
        );
      }
    }

    const resultNode = createDefaultNode(canonType, overrides);
    if (instantiatedMap) {
      instantiatedMap.set(key, resultNode);
    }
    return resultNode;
  }

  const isInternalCanvas = (nc) =>
    nc.internalOnly === true || nc.name === 'Internal Only Canvas';

  const canvasNodes = [];
  if (docChange) {
    const docKey = guidKey(docChange.guid);
    for (const child of childrenByParentKey.get(docKey) || []) {
      if (child.type === 'CANVAS' && !isInternalCanvas(child)) {
        canvasNodes.push(child);
      }
    }
  }
  if (canvasNodes.length === 0) {
    for (const nc of nodeChanges) {
      if (
        nc.type === 'CANVAS' &&
        nc.phase !== 'REMOVED' &&
        !isInternalCanvas(nc)
      ) {
        canvasNodes.push(nc);
      }
    }
  }

  const pages = [];
  if (canvasNodes.length > 0) {
    for (const canvasNc of canvasNodes) {
      const canvasKey = guidKey(canvasNc.guid);
      const children = (childrenByParentKey.get(canvasKey) || [])
        .map((c) => convertKiwiNode(c))
        .filter(Boolean);
      pages.push(
        createEmptyPage(canvasNc.name || `Page ${pages.length + 1}`, {
          backgroundColor: canvasNc.backgroundColor,
          children,
        })
      );
    }
  } else {
    const roots = nodeChanges
      .filter(
        (nc) =>
          nc.phase !== 'REMOVED' &&
          nc.type !== 'DOCUMENT' &&
          nc.type !== 'CANVAS' &&
          !byKey.has(guidKey(nc.parentIndex?.guid))
      )
      .map((nc) => convertKiwiNode(nc))
      .filter(Boolean);
    pages.push(createEmptyPage('Page 1', { children: roots }));
  }

  const doc = createEmptyDocument(
    metaName || docChange?.name || 'Imported Figma Design'
  );
  doc.pages = pages.length > 0 ? pages : [createEmptyPage('Page 1')];
  doc.currentPageId = doc.pages[0].id;
  doc.images = docImages;
  return normalizeDocument(doc);
}

// ============================================================================
// fig-kiwi Binary Framing (Parse & Encode)
// ============================================================================

function hasFigKiwiHeader(u8) {
  if (u8.length < 12) return false;
  const magic = textDecoder.decode(u8.subarray(0, 8));
  return magic === 'fig-kiwi' || magic === 'fig-jam.';
}

async function decompressKiwiChunk(rawChunk, chunkLabel) {
  if (isZstdMagic(rawChunk)) {
    const res = await tryDecompressZstd(rawChunk);
    if (res.ok) return res.data;
    throw new Error(`${chunkLabel}: ${res.warning}`);
  }
  try {
    return await inflateRawBytes(rawChunk);
  } catch {
    try {
      return await inflateZlibBytes(rawChunk);
    } catch {
      return rawChunk;
    }
  }
}

async function parseFigKiwiBytes(u8, metaName = '', imagesMap = new Map()) {
  const warnings = [];
  if (!hasFigKiwiHeader(u8)) {
    throw new Error('Missing fig-kiwi binary header');
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let offset = 12;
  const rawChunks = [];

  while (offset + 4 <= u8.length) {
    const chunkLen = dv.getUint32(offset, true);
    offset += 4;
    if (chunkLen === 0 || offset + chunkLen > u8.length) {
      throw new Error(`Truncated fig-kiwi chunk at offset ${offset}`);
    }
    rawChunks.push(u8.subarray(offset, offset + chunkLen));
    offset += chunkLen;
  }

  if (rawChunks.length < 2) {
    throw new Error(
      `Invalid fig-kiwi payload: expected at least 2 chunks, found ${rawChunks.length}`
    );
  }

  const schemaBytes = await decompressKiwiChunk(rawChunks[0], 'Kiwi schema chunk');
  const msgBytes = await decompressKiwiChunk(rawChunks[1], 'Kiwi message chunk');

  const definitions = decodeKiwiSchema(schemaBytes);
  const msg = decodeKiwiMessage(definitions, 'Message', msgBytes, warnings);

  const document = kiwiMessageToDocument(msg, imagesMap, metaName, warnings);
  return { document, warnings };
}

async function encodeFigKiwiBytes(doc) {
  const { message, extractedImages } = documentToKiwiMessage(doc);
  const schemaBytes = encodeKiwiSchema(FIGMA_KIWI_SCHEMA);
  const messageBytes = encodeKiwiMessage(FIGMA_KIWI_SCHEMA, 'Message', message);

  const schemaDef = await deflateRawBytes(schemaBytes);
  const msgDef = await deflateRawBytes(messageBytes);

  const header = new Uint8Array(12);
  header.set(textEncoder.encode('fig-kiwi'), 0);
  new DataView(header.buffer).setUint32(8, 15, true);

  const totalLen = 12 + 4 + schemaDef.data.length + 4 + msgDef.data.length;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  out.set(header, 0);
  let pos = 12;
  dv.setUint32(pos, schemaDef.data.length, true);
  pos += 4;
  out.set(schemaDef.data, pos);
  pos += schemaDef.data.length;
  dv.setUint32(pos, msgDef.data.length, true);
  pos += 4;
  out.set(msgDef.data, pos);

  return { figKiwiBytes: out, extractedImages };
}

// ============================================================================
// Figma REST API JSON & Native JSON Parser
// ============================================================================

function mapRestConstraint(val, axis) {
  const s = String(val || 'MIN').toUpperCase();
  if (s === 'MIN' || s === 'CENTER' || s === 'MAX' || s === 'STRETCH' || s === 'SCALE') {
    return s;
  }
  if (axis === 'horizontal') {
    if (s === 'LEFT') return 'MIN';
    if (s === 'RIGHT') return 'MAX';
    if (s === 'LEFT_RIGHT') return 'STRETCH';
  } else {
    if (s === 'TOP') return 'MIN';
    if (s === 'BOTTOM') return 'MAX';
    if (s === 'TOP_BOTTOM') return 'STRETCH';
  }
  return 'MIN';
}

function parseFigmaRestApiJson(raw) {
  const docRoot = raw.document || raw;
  const name = raw.name || docRoot.name || 'Imported Figma JSON';
  const restImages =
    raw.images && typeof raw.images === 'object' ? raw.images : {};

  function mapRestPaint(p) {
    if (!p || typeof p !== 'object') return null;
    const type = String(p.type || 'SOLID').toUpperCase();
    if (type === 'IMAGE') {
      const hash = p.imageRef || null;
      return {
        id: generateId('paint'),
        type: 'IMAGE',
        visible: p.visible !== false,
        opacity: p.opacity ?? 1,
        blendMode:
          p.blendMode === 'PASS_THROUGH' ? 'NORMAL' : p.blendMode || 'NORMAL',
        scaleMode: ['FILL', 'FIT', 'CROP', 'TILE'].includes(p.scaleMode)
          ? p.scaleMode
          : 'FILL',
        imageHash: hash,
        imageDataUrl: null,
      };
    }
    if (type === 'GRADIENT_LINEAR' || type === 'GRADIENT_RADIAL') {
      return {
        id: generateId('paint'),
        type,
        visible: p.visible !== false,
        opacity: p.opacity ?? 1,
        blendMode:
          p.blendMode === 'PASS_THROUGH' ? 'NORMAL' : p.blendMode || 'NORMAL',
        gradientStops: Array.isArray(p.gradientStops)
          ? p.gradientStops.map((s) => ({
              position: s.position ?? 0,
              color: normalizeColor(s.color),
            }))
          : [],
        gradientHandlePositions: Array.isArray(p.gradientHandlePositions)
          ? p.gradientHandlePositions
          : [
              { x: 0, y: 0.5 },
              { x: 1, y: 0.5 },
              { x: 0, y: 1 },
            ],
      };
    }
    return {
      id: generateId('paint'),
      type: 'SOLID',
      visible: p.visible !== false,
      opacity: p.opacity ?? 1,
      blendMode:
        p.blendMode === 'PASS_THROUGH' ? 'NORMAL' : p.blendMode || 'NORMAL',
      color: normalizeColor(p.color),
    };
  }

  function mapRestNode(r, parentAbsBox) {
    let x = 0;
    let y = 0;
    let width = Number(r.size?.x ?? r.absoluteBoundingBox?.width ?? 100);
    let height = Number(r.size?.y ?? r.absoluteBoundingBox?.height ?? 100);
    let rotation = Number(r.rotation ?? 0);
    let flipX = false;
    let flipY = false;

    if (Array.isArray(r.relativeTransform) && r.relativeTransform.length === 2) {
      const m00 = Number(r.relativeTransform[0]?.[0] ?? 1);
      const m01 = Number(r.relativeTransform[0]?.[1] ?? 0);
      const m02 = Number(r.relativeTransform[0]?.[2] ?? 0);
      const m10 = Number(r.relativeTransform[1]?.[0] ?? 0);
      const m11 = Number(r.relativeTransform[1]?.[1] ?? 1);
      const m12 = Number(r.relativeTransform[1]?.[2] ?? 0);
      const geom = geometryFromMatrixAndSize(
        { m00, m01, m02, m10, m11, m12 },
        { x: width, y: height }
      );
      x = geom.x;
      y = geom.y;
      rotation = geom.rotation;
      flipX = geom.flipX;
      flipY = geom.flipY;
    } else if (r.absoluteBoundingBox) {
      x = Number(r.absoluteBoundingBox.x || 0) - (parentAbsBox?.x || 0);
      y = Number(r.absoluteBoundingBox.y || 0) - (parentAbsBox?.y || 0);
    } else {
      x = Number(r.x ?? 0);
      y = Number(r.y ?? 0);
      width = Number(r.width ?? width);
      height = Number(r.height ?? height);
    }

    let type = String(r.type || 'RECTANGLE').toUpperCase();
    if (type === 'COMPONENT' || type === 'COMPONENT_SET' || type === 'INSTANCE') {
      type = 'FRAME';
    } else if (type === 'ROUNDED_RECTANGLE') {
      type = 'RECTANGLE';
    } else if (type === 'REGULAR_POLYGON') {
      type = 'POLYGON';
    } else if (type === 'BOOLEAN_OPERATION') {
      type = 'GROUP';
    }

    const fills = Array.isArray(r.fills)
      ? r.fills.map(mapRestPaint).filter(Boolean)
      : [];
    const strokes = Array.isArray(r.strokes)
      ? r.strokes
          .map(mapRestPaint)
          .filter(Boolean)
          .map((s) => ({
            ...s,
            weight: r.strokeWeight ?? 1,
            align: r.strokeAlign || 'CENTER',
            dashPattern: Array.isArray(r.strokeDashes) ? r.strokeDashes : [],
          }))
      : [];

    const effects = Array.isArray(r.effects)
      ? r.effects.map((fx) => ({
          id: generateId('fx'),
          type:
            fx.type === 'BACKGROUND_BLUR'
              ? 'BACKGROUND_BLUR'
              : fx.type === 'FOREGROUND_BLUR'
                ? 'LAYER_BLUR'
                : fx.type || 'DROP_SHADOW',
          visible: fx.visible !== false,
          color: normalizeColor(fx.color, { r: 0, g: 0, b: 0, a: 0.25 }),
          offset: { x: fx.offset?.x ?? 0, y: fx.offset?.y ?? 4 },
          radius: fx.radius ?? 8,
          spread: fx.spread ?? 0,
        }))
      : [];

    const selfAbsBox = r.absoluteBoundingBox || {
      x: (parentAbsBox?.x || 0) + x,
      y: (parentAbsBox?.y || 0) + y,
      width,
      height,
    };

    const children = Array.isArray(r.children)
      ? r.children.map((c) => mapRestNode(c, selfAbsBox))
      : [];

    const overrides = {
      name: r.name || type,
      visible: r.visible !== false,
      locked: Boolean(r.locked),
      x,
      y,
      width,
      height,
      rotation,
      flipX,
      flipY,
      opacity: r.opacity ?? 1,
      blendMode:
        r.blendMode === 'PASS_THROUGH' ? 'NORMAL' : r.blendMode || 'NORMAL',
      fills,
      strokes,
      strokeWeight: r.strokeWeight ?? 1,
      strokeAlign: r.strokeAlign || 'CENTER',
      dashPattern: Array.isArray(r.strokeDashes) ? r.strokeDashes : [],
      effects,
      cornerRadius: r.cornerRadius ?? 0,
      cornerRadii: Array.isArray(r.rectangleCornerRadii)
        ? r.rectangleCornerRadii
        : null,
      clipsContent:
        r.clipsContent !== undefined ? Boolean(r.clipsContent) : type === 'FRAME',
      layoutMode: r.layoutMode || 'NONE',
      layoutPositioning:
        r.layoutPositioning === 'ABSOLUTE' ? 'ABSOLUTE' : 'AUTO',
      itemSpacing: r.itemSpacing ?? 0,
      padding: {
        top: r.paddingTop ?? 0,
        right: r.paddingRight ?? 0,
        bottom: r.paddingBottom ?? 0,
        left: r.paddingLeft ?? 0,
      },
      primaryAxisAlignItems: r.primaryAxisAlignItems || 'MIN',
      counterAxisAlignItems: r.counterAxisAlignItems || 'MIN',
      constraints: {
        horizontal: mapRestConstraint(r.constraints?.horizontal, 'horizontal'),
        vertical: mapRestConstraint(r.constraints?.vertical, 'vertical'),
      },
      children,
    };

    if (type === 'TEXT') {
      overrides.characters = r.characters ?? '';
      overrides.fontFamily = formatCssFontFamily(r.style?.fontFamily || 'Inter');
      overrides.fontWeight = r.style?.fontWeight ?? 400;
      overrides.fontSize = r.style?.fontSize ?? 16;
      overrides.lineHeight =
        r.style?.lineHeightPx && overrides.fontSize
          ? Number((r.style.lineHeightPx / overrides.fontSize).toFixed(3))
          : 1.4;
      overrides.letterSpacing = r.style?.letterSpacing ?? 0;
      overrides.textAlignHorizontal = r.style?.textAlignHorizontal || 'LEFT';
      overrides.textDecoration = r.style?.textDecoration || 'NONE';
    }

    if (
      type === 'VECTOR' &&
      Array.isArray(r.fillGeometry) &&
      r.fillGeometry.length > 0
    ) {
      overrides.paths = r.fillGeometry
        .map((g) => (typeof g.path === 'string' ? parseSvgPathD(g.path) : []))
        .flat();
    }

    return createDefaultNode(type, overrides);
  }

  const doc = createEmptyDocument(name);
  const rawChildren = Array.isArray(docRoot.children) ? docRoot.children : [];
  if (rawChildren.some((c) => c.type === 'CANVAS')) {
    doc.pages = rawChildren
      .filter((c) => c.type === 'CANVAS')
      .map((canvas, idx) =>
        createEmptyPage(canvas.name || `Page ${idx + 1}`, {
          backgroundColor: canvas.backgroundColor,
          children: Array.isArray(canvas.children)
            ? canvas.children.map((n) => mapRestNode(n, null))
            : [],
        })
      );
  } else if (docRoot.type && docRoot.type !== 'DOCUMENT') {
    doc.pages = [
      createEmptyPage('Page 1', {
        children: [mapRestNode(docRoot, null)],
      }),
    ];
  } else {
    doc.pages = [
      createEmptyPage('Page 1', {
        children: rawChildren.map((n) => mapRestNode(n, null)),
      }),
    ];
  }
  doc.currentPageId = doc.pages[0].id;
  doc.images = restImages;
  return normalizeDocument(doc);
}

// ============================================================================
// Pure-JS O(n) SVG/XML Parser & SVG Importer (DOM-free for Node + Browser)
// ============================================================================

const CSS_NAMED_COLORS = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  lime: '#00ff00',
  blue: '#0000ff',
  yellow: '#ffff00',
  cyan: '#00ffff',
  aqua: '#00ffff',
  magenta: '#ff00ff',
  fuchsia: '#ff00ff',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  maroon: '#800000',
  olive: '#808000',
  purple: '#800080',
  teal: '#008080',
  navy: '#000080',
  orange: '#ffa500',
  pink: '#ffc0cb',
  coral: '#ff7f50',
  salmon: '#fa8072',
  gold: '#ffd700',
  indigo: '#4b0082',
  violet: '#ee82ee',
  brown: '#a52a2a',
  chocolate: '#d2691e',
  crimson: '#dc143c',
  dodgerblue: '#1e90ff',
  deepskyblue: '#00bfff',
  forestgreen: '#228b22',
  hotpink: '#ff69b4',
  ivory: '#fffff0',
  khaki: '#f0e68c',
  lavender: '#e6e6fa',
  lightblue: '#add8e6',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  lightgreen: '#90ee90',
  midnightblue: '#191970',
  mintcream: '#f5fffa',
  orchid: '#da70d6',
  plum: '#dda0dd',
  royalblue: '#4169e1',
  seagreen: '#2e8b57',
  skyblue: '#87ceeb',
  slateblue: '#6a5acd',
  slategray: '#708090',
  slategrey: '#708090',
  springgreen: '#00ff7f',
  steelblue: '#4682b4',
  tan: '#d2b48c',
  tomato: '#ff6347',
  turquoise: '#40e0d0',
  wheat: '#f5deb3',
  whitesmoke: '#f5f5f5',
};

function parseCssColor(str, currentColorStr = '#000000') {
  if (!str || typeof str !== 'string') return null;
  let s = str.trim().toLowerCase();
  if (!s || s === 'none') return null;
  if (s === 'currentcolor') {
    const resolved = String(currentColorStr || '#000000').trim().toLowerCase();
    if (resolved === 'currentcolor' || resolved === 'none') {
      return { r: 0, g: 0, b: 0, a: 1 };
    }
    s = resolved;
  }
  if (s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  if (CSS_NAMED_COLORS[s]) {
    return hexToRgba(CSS_NAMED_COLORS[s], 1);
  }
  if (s.startsWith('#')) {
    return hexToRgba(s);
  }
  const rgbMatch = s.match(
    /^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/
  );
  if (rgbMatch) {
    const parseCh = (v) =>
      v.endsWith('%') ? parseFloat(v) / 100 : parseFloat(v) / 255;
    const parseA = (v) =>
      v === undefined
        ? 1
        : v.endsWith('%')
          ? parseFloat(v) / 100
          : parseFloat(v);
    return normalizeColor({
      r: parseCh(rgbMatch[1]),
      g: parseCh(rgbMatch[2]),
      b: parseCh(rgbMatch[3]),
      a: parseA(rgbMatch[4]),
    });
  }
  const hslMatch = s.match(
    /^hsla?\(\s*([0-9.-]+)\s*[,\s]\s*([0-9.]+)%\s*[,\s]\s*([0-9.]+)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/
  );
  if (hslMatch) {
    const h = (((parseFloat(hslMatch[1]) % 360) + 360) % 360) / 360;
    const sat = Math.max(0, Math.min(1, parseFloat(hslMatch[2]) / 100));
    const l = Math.max(0, Math.min(1, parseFloat(hslMatch[3]) / 100));
    const a =
      hslMatch[4] === undefined
        ? 1
        : hslMatch[4].endsWith('%')
          ? parseFloat(hslMatch[4]) / 100
          : parseFloat(hslMatch[4]);
    const hue2rgb = (p, q, t) => {
      let tt = t;
      if (tt < 0) tt += 1;
      if (tt > 1) tt -= 1;
      if (tt < 1 / 6) return p + (q - p) * 6 * tt;
      if (tt < 1 / 2) return q;
      if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + sat) : l + sat - l * sat;
    const p = 2 * l - q;
    return normalizeColor({
      r: sat === 0 ? l : hue2rgb(p, q, h + 1 / 3),
      g: sat === 0 ? l : hue2rgb(p, q, h),
      b: sat === 0 ? l : hue2rgb(p, q, h - 1 / 3),
      a,
    });
  }
  return null;
}

function safeFromCodePoint(cp) {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\uFFFD';
  }
  return String.fromCodePoint(cp);
}

function decodeXmlEntities(text) {
  if (!text || !text.includes('&')) return text || '';
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      if (hex.length > 6) return '\uFFFD';
      return safeFromCodePoint(parseInt(hex, 16));
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      if (dec.length > 7) return '\uFFFD';
      return safeFromCodePoint(parseInt(dec, 10));
    })
    .replace(/&amp;/g, '&');
}

function parseXmlAttributes(attrStr) {
  const attrs = {};
  let i = 0;
  const n = attrStr.length;
  while (i < n) {
    while (i < n && /\s/.test(attrStr[i])) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(attrStr[i])) i += 1;
    const name = attrStr.slice(nameStart, i);
    while (i < n && /\s/.test(attrStr[i])) i += 1;
    if (i >= n || attrStr[i] !== '=') {
      if (name) attrs[name] = '';
      continue;
    }
    i += 1;
    while (i < n && /\s/.test(attrStr[i])) i += 1;
    let val = '';
    if (i < n && (attrStr[i] === '"' || attrStr[i] === "'")) {
      const q = attrStr[i++];
      const valStart = i;
      const qEnd = attrStr.indexOf(q, i);
      if (qEnd >= 0) {
        val = attrStr.slice(valStart, qEnd);
        i = qEnd + 1;
      } else {
        val = attrStr.slice(valStart);
        i = n;
      }
    } else {
      const valStart = i;
      while (i < n && !/[\s>]/.test(attrStr[i])) i += 1;
      val = attrStr.slice(valStart, i);
    }
    if (name) attrs[name] = decodeXmlEntities(val);
  }
  return attrs;
}

/**
 * Guaranteed O(n) single-pass XML/SVG tokenizer with zero backtracking.
 */
function parseXmlTree(xml) {
  const s = String(xml || '');
  const len = s.length;
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  let pos = 0;

  while (pos < len) {
    const lt = s.indexOf('<', pos);
    if (lt < 0) {
      stack[stack.length - 1].text += decodeXmlEntities(s.slice(pos));
      break;
    }
    if (lt > pos) {
      stack[stack.length - 1].text += decodeXmlEntities(s.slice(pos, lt));
    }

    if (s.startsWith('<!--', lt)) {
      const end = s.indexOf('-->', lt + 4);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    if (s.startsWith('<![CDATA[', lt)) {
      const end = s.indexOf(']]>', lt + 9);
      if (end < 0) {
        stack[stack.length - 1].text += s.slice(lt + 9);
        break;
      }
      stack[stack.length - 1].text += s.slice(lt + 9, end);
      pos = end + 3;
      continue;
    }
    if (s[lt + 1] === '?' || s[lt + 1] === '!') {
      const gt = s.indexOf('>', lt + 2);
      if (gt < 0) break;
      pos = gt + 1;
      continue;
    }

    // Scan closing '>' honoring quoted attribute values in O(n)
    let quote = '';
    let gt = -1;
    for (let j = lt + 1; j < len; j += 1) {
      const ch = s[j];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        gt = j;
        break;
      }
    }
    if (gt < 0) break; // unterminated tag

    let inner = s.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inner) continue;

    if (inner[0] === '/') {
      const closeName = inner.slice(1).trim().replace(/^.*:/, '').toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag.toLowerCase() === closeName) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const selfClosing = inner.endsWith('/');
    if (selfClosing) inner = inner.slice(0, -1).trim();

    let sp = 0;
    while (sp < inner.length && !/\s/.test(inner[sp])) sp += 1;
    const rawTag = inner.slice(0, sp);
    const tag = rawTag.replace(/^.*:/, '');
    if (!/^[a-zA-Z_][\w.-]*$/.test(tag)) continue;

    const attrStr = inner.slice(sp);
    const el = {
      tag,
      attrs: parseXmlAttributes(attrStr),
      children: [],
      text: '',
    };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing && stack.length < MAX_SVG_NESTING_DEPTH + 16) {
      stack.push(el);
    }
  }

  return root;
}

function mulMat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applyMat(m, x, y) {
  return {
    x: m[0] * x + m[2] * y + m[4],
    y: m[1] * x + m[3] * y + m[5],
  };
}

function parseSvgTransform(str) {
  let mat = [1, 0, 0, 1, 0, 0];
  if (!str || typeof str !== 'string') return mat;
  const fnRe = /(translate|scale|rotate|skewX|skewY|matrix)\s*\(([^)]+)\)/gi;
  let m;
  while ((m = fnRe.exec(str)) !== null) {
    const fn = m[1].toLowerCase();
    const args = m[2]
      .trim()
      .split(/[\s,]+/)
      .map(Number)
      .filter((n) => Number.isFinite(n));
    let next = null;
    if (fn === 'translate' && args.length >= 1) {
      next = [1, 0, 0, 1, args[0], args[1] ?? 0];
    } else if (fn === 'scale' && args.length >= 1) {
      next = [args[0], 0, 0, args[1] ?? args[0], 0, 0];
    } else if (fn === 'rotate' && args.length >= 1) {
      const rad = (args[0] * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      if (args.length >= 3) {
        const cx = args[1];
        const cy = args[2];
        next = mulMat(
          mulMat([1, 0, 0, 1, cx, cy], [cos, sin, -sin, cos, 0, 0]),
          [1, 0, 0, 1, -cx, -cy]
        );
      } else {
        next = [cos, sin, -sin, cos, 0, 0];
      }
    } else if (fn === 'skewx' && args.length >= 1) {
      next = [1, 0, Math.tan((args[0] * Math.PI) / 180), 1, 0, 0];
    } else if (fn === 'skewy' && args.length >= 1) {
      next = [1, Math.tan((args[0] * Math.PI) / 180), 0, 1, 0, 0];
    } else if (fn === 'matrix' && args.length >= 6) {
      next = [args[0], args[1], args[2], args[3], args[4], args[5]];
    }
    if (next) mat = mulMat(mat, next);
  }
  return mat;
}

function decomposeMat(m) {
  const [a, b, c, d, e, f] = m;
  const sx = Math.hypot(a, b);
  const det = a * d - b * c;
  const sy = (det < 0 ? -1 : 1) * Math.hypot(c, d);
  const rotation = (Math.atan2(b, a) * 180) / Math.PI;
  const isRigid =
    Math.abs(sx - 1) < 1e-5 &&
    Math.abs(sy - 1) < 1e-5 &&
    Math.abs(a * c + b * d) < 1e-5;
  return { sx, sy, rotation, tx: e, ty: f, isRigid };
}

function svgArcToCubics(x1, y1, rxIn, ryIn, phiDeg, fA, fS, x2, y2) {
  if (Math.hypot(x2 - x1, y2 - y1) < 1e-9) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < 1e-9 || ry < 1e-9) {
    return [{ c1x: x1, c1y: y1, c2x: x2, c2y: y2, x: x2, y: y2 }];
  }
  const phi = (phiDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }
  const rx2 = rx * rx;
  const ry2 = ry * ry;
  const x1p2 = x1p * x1p;
  const y1p2 = y1p * y1p;
  const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
  const den = rx2 * y1p2 + ry2 * x1p2;
  const factor = (fA === fS ? -1 : 1) * Math.sqrt(den > 0 ? num / den : 0);
  const cxp = factor * ((rx * y1p) / ry);
  const cyp = factor * (-(ry * x1p) / rx);
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

  const vecAngle = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const ratio = len > 0 ? Math.max(-1, Math.min(1, dot / len)) : 1;
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(ratio);
  };

  const vx1 = (x1p - cxp) / rx;
  const vy1 = (y1p - cyp) / ry;
  const vx2 = (-x1p - cxp) / rx;
  const vy2 = (-y1p - cyp) / ry;
  const theta1 = vecAngle(1, 0, vx1, vy1);
  let dTheta = vecAngle(vx1, vy1, vx2, vy2);
  if (!fS && dTheta > 0) dTheta -= Math.PI * 2;
  if (fS && dTheta < 0) dTheta += Math.PI * 2;

  const segs = Math.max(1, Math.ceil(Math.abs(dTheta) / (Math.PI / 2)));
  const delta = dTheta / segs;
  const t = (4 / 3) * Math.tan(delta / 4);
  const cubics = [];

  for (let i = 0; i < segs; i += 1) {
    const a1 = theta1 + i * delta;
    const a2 = a1 + delta;
    const cos1 = Math.cos(a1);
    const sin1 = Math.sin(a1);
    const cos2 = Math.cos(a2);
    const sin2 = Math.sin(a2);
    const p1x = cos1 - t * sin1;
    const p1y = sin1 + t * cos1;
    const p2x = cos2 + t * sin2;
    const p2y = sin2 - t * cos2;
    const mapPt = (px, py) => ({
      x: cx + cosPhi * rx * px - sinPhi * ry * py,
      y: cy + sinPhi * rx * px + cosPhi * ry * py,
    });
    const c1 = mapPt(p1x, p1y);
    const c2 = mapPt(p2x, p2y);
    const end = mapPt(cos2, sin2);
    cubics.push({
      c1x: c1.x,
      c1y: c1.y,
      c2x: c2.x,
      c2y: c2.y,
      x: end.x,
      y: end.y,
    });
  }
  return cubics;
}

function parseSvgPathD(dStr, matrix = null) {
  const tokens =
    String(dStr || '').match(
      /[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g
    ) || [];
  const paths = [];
  let current = null;
  let idx = 0;
  let cmd = '';
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let lastCp = null;
  let lastCmd = '';

  const isCmd = (tok) => /^[a-zA-Z]$/.test(tok);
  const nextNum = () => {
    const n = parseFloat(tokens[idx++]);
    return Number.isFinite(n) ? n : 0;
  };
  const nextFlag = () => {
    const tok = tokens[idx++];
    return tok === '1' || Number(tok) === 1;
  };

  function flushCurrent(closed = false) {
    if (current && current.points.length > 0) {
      current.closed = closed;
      paths.push(current);
    }
    current = null;
  }

  function startSubpath(x, y) {
    flushCurrent(false);
    current = {
      closed: false,
      points: [{ x, y, handleIn: null, handleOut: null }],
    };
    cx = x;
    cy = y;
    sx = x;
    sy = y;
  }

  function pushLine(x, y) {
    if (!current) startSubpath(cx, cy);
    current.points.push({ x, y, handleIn: null, handleOut: null });
    cx = x;
    cy = y;
  }

  function pushCubic(c1x, c1y, c2x, c2y, x, y) {
    if (!current) startSubpath(cx, cy);
    const prev = current.points[current.points.length - 1];
    prev.handleOut = { x: c1x - prev.x, y: c1y - prev.y };
    current.points.push({
      x,
      y,
      handleIn: { x: c2x - x, y: c2y - y },
      handleOut: null,
    });
    cx = x;
    cy = y;
  }

  while (idx < tokens.length) {
    if (isCmd(tokens[idx])) {
      cmd = tokens[idx++];
    } else if (!cmd) {
      idx += 1;
      continue;
    }

    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();

    if (C === 'M') {
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      startSubpath(x, y);
      lastCp = null;
      cmd = rel ? 'l' : 'L';
    } else if (C === 'L') {
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      pushLine(x, y);
      lastCp = null;
    } else if (C === 'H') {
      const x = nextNum() + (rel ? cx : 0);
      pushLine(x, cy);
      lastCp = null;
    } else if (C === 'V') {
      const y = nextNum() + (rel ? cy : 0);
      pushLine(cx, y);
      lastCp = null;
    } else if (C === 'C') {
      const x1 = nextNum() + (rel ? cx : 0);
      const y1 = nextNum() + (rel ? cy : 0);
      const x2 = nextNum() + (rel ? cx : 0);
      const y2 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      pushCubic(x1, y1, x2, y2, x, y);
      lastCp = { x: x2, y: y2 };
    } else if (C === 'S') {
      const x1 =
        lastCmd === 'C' || lastCmd === 'S'
          ? 2 * cx - (lastCp?.x ?? cx)
          : cx;
      const y1 =
        lastCmd === 'C' || lastCmd === 'S'
          ? 2 * cy - (lastCp?.y ?? cy)
          : cy;
      const x2 = nextNum() + (rel ? cx : 0);
      const y2 = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      pushCubic(x1, y1, x2, y2, x, y);
      lastCp = { x: x2, y: y2 };
    } else if (C === 'Q') {
      const qx = nextNum() + (rel ? cx : 0);
      const qy = nextNum() + (rel ? cy : 0);
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      pushCubic(
        cx + (2 / 3) * (qx - cx),
        cy + (2 / 3) * (qy - cy),
        x + (2 / 3) * (qx - x),
        y + (2 / 3) * (qy - y),
        x,
        y
      );
      lastCp = { x: qx, y: qy };
    } else if (C === 'T') {
      const qx =
        lastCmd === 'Q' || lastCmd === 'T'
          ? 2 * cx - (lastCp?.x ?? cx)
          : cx;
      const qy =
        lastCmd === 'Q' || lastCmd === 'T'
          ? 2 * cy - (lastCp?.y ?? cy)
          : cy;
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      pushCubic(
        cx + (2 / 3) * (qx - cx),
        cy + (2 / 3) * (qy - cy),
        x + (2 / 3) * (qx - x),
        y + (2 / 3) * (qy - y),
        x,
        y
      );
      lastCp = { x: qx, y: qy };
    } else if (C === 'A') {
      const rx = nextNum();
      const ry = nextNum();
      const rot = nextNum();
      const fA = nextFlag();
      const fS = nextFlag();
      const x = nextNum() + (rel ? cx : 0);
      const y = nextNum() + (rel ? cy : 0);
      const cubics = svgArcToCubics(cx, cy, rx, ry, rot, fA, fS, x, y);
      for (const c of cubics) {
        pushCubic(c.c1x, c.c1y, c.c2x, c.c2y, c.x, c.y);
      }
      lastCp = null;
    } else if (C === 'Z') {
      if (current && current.points.length > 1) {
        const first = current.points[0];
        const last = current.points[current.points.length - 1];
        if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-4) {
          if (last.handleIn) first.handleIn = last.handleIn;
          current.points.pop();
        }
      }
      flushCurrent(true);
      cx = sx;
      cy = sy;
      lastCp = null;
    } else {
      idx += 1;
    }
    lastCmd = C;
  }

  flushCurrent(false);

  if (matrix) {
    for (const p of paths) {
      for (const pt of p.points) {
        const base = applyMat(matrix, pt.x, pt.y);
        if (pt.handleIn) {
          const hi = applyMat(
            matrix,
            pt.x + pt.handleIn.x,
            pt.y + pt.handleIn.y
          );
          pt.handleIn = { x: hi.x - base.x, y: hi.y - base.y };
        }
        if (pt.handleOut) {
          const ho = applyMat(
            matrix,
            pt.x + pt.handleOut.x,
            pt.y + pt.handleOut.y
          );
          pt.handleOut = { x: ho.x - base.x, y: ho.y - base.y };
        }
        pt.x = base.x;
        pt.y = base.y;
      }
    }
  }

  return paths;
}

function serializeVectorPathsToD(paths) {
  const parts = [];
  for (const p of paths || []) {
    const pts = p?.points || [];
    if (pts.length === 0) continue;
    parts.push(
      `M ${Number(pts[0].x.toFixed(3))} ${Number(pts[0].y.toFixed(3))}`
    );
    const count = pts.length;
    const segs = p.closed ? count : count - 1;
    for (let i = 0; i < segs; i += 1) {
      const p0 = pts[i];
      const p1 = pts[(i + 1) % count];
      if (p0.handleOut || p1.handleIn) {
        const c1x = p0.x + (p0.handleOut?.x || 0);
        const c1y = p0.y + (p0.handleOut?.y || 0);
        const c2x = p1.x + (p1.handleIn?.x || 0);
        const c2y = p1.y + (p1.handleIn?.y || 0);
        parts.push(
          `C ${Number(c1x.toFixed(3))} ${Number(c1y.toFixed(3))} ${Number(c2x.toFixed(3))} ${Number(c2y.toFixed(3))} ${Number(p1.x.toFixed(3))} ${Number(p1.y.toFixed(3))}`
        );
      } else {
        parts.push(
          `L ${Number(p1.x.toFixed(3))} ${Number(p1.y.toFixed(3))}`
        );
      }
    }
    if (p.closed) parts.push('Z');
  }
  return parts.join(' ');
}

function normalizeVectorPathsBounds(paths) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of paths) {
    for (const pt of p.points || []) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
      if (pt.handleIn) {
        minX = Math.min(minX, pt.x + pt.handleIn.x);
        minY = Math.min(minY, pt.y + pt.handleIn.y);
        maxX = Math.max(maxX, pt.x + pt.handleIn.x);
        maxY = Math.max(maxY, pt.y + pt.handleIn.y);
      }
      if (pt.handleOut) {
        minX = Math.min(minX, pt.x + pt.handleOut.x);
        minY = Math.min(minY, pt.y + pt.handleOut.y);
        maxX = Math.max(maxX, pt.x + pt.handleOut.x);
        maxY = Math.max(maxY, pt.y + pt.handleOut.y);
      }
    }
  }
  if (!Number.isFinite(minX)) {
    return { x: 0, y: 0, width: 0, height: 0, paths };
  }
  const shifted = paths.map((p) => ({
    closed: p.closed,
    points: p.points.map((pt) => ({
      x: pt.x - minX,
      y: pt.y - minY,
      handleIn: pt.handleIn ? { ...pt.handleIn } : null,
      handleOut: pt.handleOut ? { ...pt.handleOut } : null,
    })),
  }));
  for (const p of shifted) {
    p.d = serializeVectorPathsToD([p]);
  }
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
    paths: shifted,
  };
}

function parseInlineStyle(styleStr) {
  const out = {};
  if (!styleStr || typeof styleStr !== 'string') return out;
  for (const decl of styleStr.split(';')) {
    const idx = decl.indexOf(':');
    if (idx < 0) continue;
    const key = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

function parseCssStylesheets(cssText) {
  // Strip CSS /* ... */ comments in linear O(n)
  let clean = '';
  let i = 0;
  while (i < cssText.length) {
    const start = cssText.indexOf('/*', i);
    if (start < 0) {
      clean += cssText.slice(i);
      break;
    }
    clean += cssText.slice(i, start);
    const end = cssText.indexOf('*/', start + 2);
    if (end < 0) break;
    i = end + 2;
  }

  const rules = { tags: new Map(), classes: new Map(), ids: new Map() };
  let pos = 0;
  while (pos < clean.length) {
    const open = clean.indexOf('{', pos);
    if (open < 0) break;
    const close = clean.indexOf('}', open + 1);
    if (close < 0) break;
    const selectorGroup = clean.slice(pos, open).trim();
    const decls = parseInlineStyle(clean.slice(open + 1, close));
    pos = close + 1;

    for (const rawSel of selectorGroup.split(',')) {
      const sel = rawSel.trim();
      if (!sel) continue;
      if (sel.startsWith('.') && /^[.\w-]+$/.test(sel)) {
        const cls = sel.slice(1);
        rules.classes.set(cls, { ...(rules.classes.get(cls) || {}), ...decls });
      } else if (sel.startsWith('#') && /^[#\w-]+$/.test(sel)) {
        const id = sel.slice(1);
        rules.ids.set(id, { ...(rules.ids.get(id) || {}), ...decls });
      } else if (/^[a-zA-Z][\w-]*$/.test(sel)) {
        const tag = sel.toLowerCase();
        rules.tags.set(tag, { ...(rules.tags.get(tag) || {}), ...decls });
      }
    }
  }
  return rules;
}

function parseNumericAttr(val, fallback = 0, percentBase = 100) {
  if (val === undefined || val === null || val === '') return fallback;
  const s = String(val).trim();
  if (s.endsWith('%')) {
    const n = parseFloat(s);
    return Number.isFinite(n) ? (n / 100) * percentBase : fallback;
  }
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : fallback;
}

export async function importSvgString(svgText, name = 'Imported SVG') {
  const tree = parseXmlTree(svgText);
  const svgEl =
    tree.children.find((c) => c.tag.toLowerCase() === 'svg') || tree.children[0];
  if (!svgEl) {
    throw new Error('Invalid SVG: missing <svg> root element');
  }

  const defsMap = new Map();
  let cssText = '';
  function collectDefsAndStyles(el, depth = 0) {
    if (depth > MAX_SVG_NESTING_DEPTH) return;
    const t = el.tag.toLowerCase();
    if (el.attrs?.id) {
      defsMap.set(el.attrs.id, el);
    }
    if (t === 'style') {
      cssText += (el.text || '') + '\n';
    }
    for (const c of el.children) {
      collectDefsAndStyles(c, depth + 1);
    }
  }
  collectDefsAndStyles(svgEl);
  const cssRules = parseCssStylesheets(cssText);

  const vbRaw = (svgEl.attrs.viewBox || svgEl.attrs.viewbox || '')
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const hasVb = vbRaw.length === 4 && vbRaw[2] > 0 && vbRaw[3] > 0;
  const vbX = hasVb ? vbRaw[0] : 0;
  const vbY = hasVb ? vbRaw[1] : 0;
  const vbW = hasVb ? vbRaw[2] : null;
  const vbH = hasVb ? vbRaw[3] : null;

  const widthAttr = svgEl.attrs.width
    ? parseNumericAttr(svgEl.attrs.width, 0)
    : null;
  const heightAttr = svgEl.attrs.height
    ? parseNumericAttr(svgEl.attrs.height, 0)
    : null;

  const artW = widthAttr || vbW || 400;
  const artH = heightAttr || vbH || 300;
  const scaleX = vbW ? artW / vbW : 1;
  const scaleY = vbH ? artH / vbH : 1;
  const rootMat =
    vbX !== 0 || vbY !== 0 || scaleX !== 1 || scaleY !== 1
      ? mulMat([scaleX, 0, 0, scaleY, 0, 0], [1, 0, 0, 1, -vbX, -vbY])
      : [1, 0, 0, 1, 0, 0];

  function resolveUrlId(val) {
    const m = String(val || '').match(/url\(\s*#([^)\s]+)\s*\)/i);
    return m ? m[1] : null;
  }

  function resolvePaintFromSvg(val, opacityVal, currentColorStr, shapeUserBox) {
    if (!val || val === 'none') return null;
    const op = Math.max(0, Math.min(1, parseNumericAttr(opacityVal, 1)));
    const gradId = resolveUrlId(val);
    if (gradId && defsMap.has(gradId)) {
      const gEl = defsMap.get(gradId);
      const gTag = gEl.tag.toLowerCase();
      if (gTag === 'lineargradient' || gTag === 'radialgradient') {
        const stops = gEl.children
          .filter((c) => c.tag.toLowerCase() === 'stop')
          .map((s) => {
            const st = parseInlineStyle(s.attrs.style);
            const rawOff = s.attrs.offset ?? st.offset ?? '0';
            const pos = String(rawOff).endsWith('%')
              ? parseFloat(rawOff) / 100
              : parseFloat(rawOff) || 0;
            const colStr =
              st['stop-color'] || s.attrs['stop-color'] || '#000000';
            const stopOp = parseNumericAttr(
              st['stop-opacity'] ?? s.attrs['stop-opacity'],
              1
            );
            const c = parseCssColor(colStr, currentColorStr) || {
              r: 0,
              g: 0,
              b: 0,
              a: 1,
            };
            c.a *= stopOp;
            return { position: Math.max(0, Math.min(1, pos)), color: c };
          });
        if (stops.length >= 2) {
          const isUserSpace =
            String(gEl.attrs.gradientUnits || '').toLowerCase() ===
            'userspaceonuse';
          const box = shapeUserBox || { x: 0, y: 0, width: 1, height: 1 };
          const bw = box.width || 1;
          const bh = box.height || 1;

          const resolveCoord = (raw, defObj, axis) => {
            if (isUserSpace) {
              const rawNum =
                raw === undefined
                  ? axis === 'x'
                    ? defObj * bw + box.x
                    : defObj * bh + box.y
                  : String(raw).endsWith('%')
                    ? (parseFloat(raw) / 100) * (axis === 'x' ? bw : bh) +
                      (axis === 'x' ? box.x : box.y)
                    : parseNumericAttr(raw, 0);
              return axis === 'x'
                ? (rawNum - box.x) / bw
                : (rawNum - box.y) / bh;
            }
            if (raw === undefined) return defObj;
            return String(raw).endsWith('%')
              ? parseNumericAttr(raw, defObj * 100, 100) / 100
              : parseNumericAttr(raw, defObj);
          };

          if (gTag === 'lineargradient') {
            const x1 = resolveCoord(gEl.attrs.x1, 0, 'x');
            const y1 = resolveCoord(gEl.attrs.y1, 0, 'y');
            const x2 = resolveCoord(gEl.attrs.x2, 1, 'x');
            const y2 = resolveCoord(gEl.attrs.y2, 0, 'y');
            return {
              id: generateId('paint'),
              type: 'GRADIENT_LINEAR',
              visible: true,
              opacity: op,
              blendMode: 'NORMAL',
              gradientStops: stops,
              gradientHandlePositions: [
                { x: x1, y: y1 },
                { x: x2, y: y2 },
                { x: x1, y: y1 + 1 },
              ],
            };
          }
          const cx = resolveCoord(gEl.attrs.cx, 0.5, 'x');
          const cy = resolveCoord(gEl.attrs.cy, 0.5, 'y');
          const rRaw =
            gEl.attrs.r === undefined
              ? 0.5
              : isUserSpace
                ? parseNumericAttr(gEl.attrs.r, bw * 0.5) / bw
                : String(gEl.attrs.r).endsWith('%')
                  ? parseNumericAttr(gEl.attrs.r, 50, 100) / 100
                  : parseNumericAttr(gEl.attrs.r, 0.5);
          return {
            id: generateId('paint'),
            type: 'GRADIENT_RADIAL',
            visible: true,
            opacity: op,
            blendMode: 'NORMAL',
            gradientStops: stops,
            gradientHandlePositions: [
              { x: cx, y: cy },
              { x: cx + rRaw, y: cy },
              { x: cx, y: cy + rRaw },
            ],
          };
        }
      }
    }
    const color = parseCssColor(val, currentColorStr);
    if (!color) return null;
    return {
      id: generateId('paint'),
      type: 'SOLID',
      visible: true,
      opacity: op,
      color,
      blendMode: 'NORMAL',
    };
  }

  function resolveEffectsFromSvg(filterVal) {
    const filterId = resolveUrlId(filterVal);
    if (!filterId || !defsMap.has(filterId)) return [];
    const fEl = defsMap.get(filterId);
    const out = [];
    for (const c of fEl.children) {
      const ct = c.tag.toLowerCase();
      if (ct === 'fedropshadow') {
        const col = parseCssColor(c.attrs['flood-color'] || '#000000') || {
          r: 0,
          g: 0,
          b: 0,
          a: 1,
        };
        col.a *= parseNumericAttr(c.attrs['flood-opacity'], 0.3);
        out.push({
          id: generateId('fx'),
          type: 'DROP_SHADOW',
          visible: true,
          color: col,
          offset: {
            x: parseNumericAttr(c.attrs.dx, 0),
            y: parseNumericAttr(c.attrs.dy, 4),
          },
          radius: parseNumericAttr(c.attrs.stdDeviation, 4) * 2,
          spread: 0,
        });
      } else if (ct === 'fegaussianblur') {
        out.push({
          id: generateId('fx'),
          type: 'LAYER_BLUR',
          visible: true,
          color: { r: 0, g: 0, b: 0, a: 1 },
          offset: { x: 0, y: 0 },
          radius: parseNumericAttr(c.attrs.stdDeviation, 4) * 2,
          spread: 0,
        });
      }
    }
    return out;
  }

  function getMergedPresentation(el, inherited) {
    const tagRule = cssRules.tags.get(el.tag.toLowerCase()) || {};
    const classNames = String(el.attrs.class || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const classRule = {};
    for (const cls of classNames) {
      Object.assign(classRule, cssRules.classes.get(cls) || {});
    }
    const idRule = el.attrs.id ? cssRules.ids.get(el.attrs.id) || {} : {};
    const st = parseInlineStyle(el.attrs.style);

    const pick = (k, def) =>
      st[k] ??
      el.attrs[k] ??
      idRule[k] ??
      classRule[k] ??
      tagRule[k] ??
      inherited[k] ??
      def;

    return {
      color: pick('color', '#000000'),
      fill: pick('fill', '#000000'),
      'fill-opacity': pick('fill-opacity', '1'),
      stroke: pick('stroke', 'none'),
      'stroke-width': pick('stroke-width', '1'),
      'stroke-opacity': pick('stroke-opacity', '1'),
      'stroke-dasharray': pick('stroke-dasharray', ''),
      'font-family': pick('font-family', 'Inter'),
      'font-size': pick('font-size', '16'),
      'font-weight': pick('font-weight', '400'),
      'text-anchor': pick('text-anchor', 'start'),
      'text-decoration': pick('text-decoration', 'none'),
      opacity:
        st.opacity ??
        el.attrs.opacity ??
        idRule.opacity ??
        classRule.opacity ??
        tagRule.opacity ??
        '1',
      filter:
        st.filter ??
        el.attrs.filter ??
        idRule.filter ??
        classRule.filter ??
        tagRule.filter ??
        '',
    };
  }

  function buildFillsAndStrokes(pres, strokeScale = 1, shapeUserBox = null) {
    const fillPaint = resolvePaintFromSvg(
      pres.fill,
      pres['fill-opacity'],
      pres.color,
      shapeUserBox
    );
    const fills = fillPaint ? [fillPaint] : [];

    const strokePaint = resolvePaintFromSvg(
      pres.stroke,
      pres['stroke-opacity'],
      pres.color,
      shapeUserBox
    );
    const weight = Math.max(
      0,
      parseNumericAttr(pres['stroke-width'], 1) * strokeScale
    );
    const dash =
      pres['stroke-dasharray'] && pres['stroke-dasharray'] !== 'none'
        ? pres['stroke-dasharray']
            .split(/[\s,]+/)
            .map((d) => Number(d) * strokeScale)
            .filter((n) => Number.isFinite(n) && n >= 0)
        : [];
    const strokes =
      strokePaint && weight > 0
        ? [{ ...strokePaint, weight, align: 'CENTER', dashPattern: dash }]
        : [];
    return { fills, strokes, weight, dash };
  }

  function parsePointsAttr(pointsStr) {
    const nums = (
      String(pointsStr || '').match(
        /[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g
      ) || []
    ).map(Number);
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) {
      pts.push({ x: nums[i], y: nums[i + 1], handleIn: null, handleOut: null });
    }
    return pts;
  }

  function convertElement(el, parentMat, inheritedPres, depth = 0) {
    if (depth > MAX_SVG_NESTING_DEPTH) return null;
    const tag = el.tag.toLowerCase();
    if (
      tag === 'defs' ||
      tag === 'title' ||
      tag === 'desc' ||
      tag === 'metadata' ||
      tag === 'style' ||
      tag === 'clippath' ||
      tag === 'lineargradient' ||
      tag === 'radialgradient' ||
      tag === 'filter'
    ) {
      return null;
    }

    const pres = getMergedPresentation(el, inheritedPres);
    const ownOpacity = Math.max(
      0,
      Math.min(1, parseNumericAttr(pres.opacity, 1))
    );
    const localMat = parseSvgTransform(el.attrs.transform);
    const worldMat = mulMat(parentMat, localMat);
    const dec = decomposeMat(worldMat);
    const strokeScale = Math.sqrt(Math.max(1e-6, Math.abs(dec.sx * dec.sy)));
    const effects = resolveEffectsFromSvg(pres.filter);
    const nodeName = el.attrs.id || el.attrs['data-name'] || undefined;

    if (tag === 'g') {
      const childInherited = {
        color: pres.color,
        fill: pres.fill,
        'fill-opacity': pres['fill-opacity'],
        stroke: pres.stroke,
        'stroke-width': pres['stroke-width'],
        'stroke-opacity': pres['stroke-opacity'],
        'stroke-dasharray': pres['stroke-dasharray'],
        'font-family': pres['font-family'],
        'font-size': pres['font-size'],
        'font-weight': pres['font-weight'],
        'text-anchor': pres['text-anchor'],
        'text-decoration': pres['text-decoration'],
      };

      // Single-pass recursion: rigid uses identity local child coordinates; non-rigid bakes worldMat once.
      const childMat = dec.isRigid ? [1, 0, 0, 1, 0, 0] : worldMat;
      const children = el.children
        .map((c) => convertElement(c, childMat, childInherited, depth + 1))
        .filter(Boolean);
      if (children.length === 0) return null;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const ch of children) {
        minX = Math.min(minX, ch.x);
        minY = Math.min(minY, ch.y);
        maxX = Math.max(maxX, ch.x + ch.width);
        maxY = Math.max(maxY, ch.y + ch.height);
      }
      if (!Number.isFinite(minX)) {
        minX = 0;
        minY = 0;
        maxX = 0;
        maxY = 0;
      }
      for (const ch of children) {
        ch.x -= minX;
        ch.y -= minY;
      }
      const gw = Math.max(0, maxX - minX);
      const gh = Math.max(0, maxY - minY);

      if (dec.isRigid) {
        const origin = applyMat(worldMat, minX, minY);
        const rad = (dec.rotation * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const cx = origin.x + (cos * gw) / 2 - (sin * gh) / 2;
        const cy = origin.y + (sin * gw) / 2 + (cos * gh) / 2;

        return createDefaultNode('GROUP', {
          name: nodeName || 'Group',
          x: cx - gw / 2,
          y: cy - gh / 2,
          width: gw,
          height: gh,
          rotation: Math.abs(dec.rotation) < 1e-5 ? 0 : dec.rotation,
          opacity: ownOpacity,
          effects,
          children,
        });
      }

      return createDefaultNode('GROUP', {
        name: nodeName || 'Group',
        x: minX,
        y: minY,
        width: gw,
        height: gh,
        opacity: ownOpacity,
        effects,
        children,
      });
    }

    if (tag === 'rect') {
      const rx0 = parseNumericAttr(el.attrs.x, 0);
      const ry0 = parseNumericAttr(el.attrs.y, 0);
      const rw = Math.max(0, parseNumericAttr(el.attrs.width, 0));
      const rh = Math.max(0, parseNumericAttr(el.attrs.height, 0));
      const cr = parseNumericAttr(el.attrs.rx ?? el.attrs.ry, 0);
      const { fills, strokes, weight, dash } = buildFillsAndStrokes(
        pres,
        strokeScale,
        { x: rx0, y: ry0, width: rw, height: rh }
      );
      const w = rw * Math.abs(dec.sx);
      const h = rh * Math.abs(dec.sy);
      const pCenter = applyMat(worldMat, rx0 + rw / 2, ry0 + rh / 2);
      return createDefaultNode('RECTANGLE', {
        name: nodeName || 'Rectangle',
        x: pCenter.x - w / 2,
        y: pCenter.y - h / 2,
        width: w,
        height: h,
        rotation: Math.abs(dec.rotation) < 1e-5 ? 0 : dec.rotation,
        opacity: ownOpacity,
        fills,
        strokes,
        strokeWeight: weight,
        dashPattern: dash,
        effects,
        cornerRadius: cr * Math.min(Math.abs(dec.sx), Math.abs(dec.sy)),
      });
    }

    if (tag === 'circle' || tag === 'ellipse') {
      const cx0 = parseNumericAttr(el.attrs.cx, 0);
      const cy0 = parseNumericAttr(el.attrs.cy, 0);
      const rx =
        tag === 'circle'
          ? parseNumericAttr(el.attrs.r, 0)
          : parseNumericAttr(el.attrs.rx, 0);
      const ry =
        tag === 'circle'
          ? parseNumericAttr(el.attrs.r, 0)
          : parseNumericAttr(el.attrs.ry, 0);
      const { fills, strokes, weight, dash } = buildFillsAndStrokes(
        pres,
        strokeScale,
        { x: cx0 - rx, y: cy0 - ry, width: rx * 2, height: ry * 2 }
      );
      const w = rx * 2 * Math.abs(dec.sx);
      const h = ry * 2 * Math.abs(dec.sy);
      const pCenter = applyMat(worldMat, cx0, cy0);
      return createDefaultNode('ELLIPSE', {
        name: nodeName || (tag === 'circle' ? 'Circle' : 'Ellipse'),
        x: pCenter.x - w / 2,
        y: pCenter.y - h / 2,
        width: w,
        height: h,
        rotation: Math.abs(dec.rotation) < 1e-5 ? 0 : dec.rotation,
        opacity: ownOpacity,
        fills,
        strokes,
        strokeWeight: weight,
        dashPattern: dash,
        effects,
      });
    }

    if (tag === 'line') {
      const ux1 = parseNumericAttr(el.attrs.x1, 0);
      const uy1 = parseNumericAttr(el.attrs.y1, 0);
      const ux2 = parseNumericAttr(el.attrs.x2, 0);
      const uy2 = parseNumericAttr(el.attrs.y2, 0);
      const { strokes, weight, dash } = buildFillsAndStrokes(
        pres,
        strokeScale,
        {
          x: Math.min(ux1, ux2),
          y: Math.min(uy1, uy2),
          width: Math.abs(ux2 - ux1) || 1,
          height: Math.abs(uy2 - uy1) || 1,
        }
      );
      const p1 = applyMat(worldMat, ux1, uy1);
      const p2 = applyMat(worldMat, ux2, uy2);
      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const len = Math.hypot(dx, dy);
      const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
      const midX = (p1.x + p2.x) / 2;
      const midY = (p1.y + p2.y) / 2;
      return createDefaultNode('LINE', {
        name: nodeName || 'Line',
        x: midX - len / 2,
        y: midY,
        width: len,
        height: 0,
        rotation: Math.abs(angle) < 1e-5 ? 0 : angle,
        opacity: ownOpacity,
        fills: [],
        strokes:
          strokes.length > 0
            ? strokes
            : [
                {
                  ...resolvePaintFromSvg('#000000', 1, pres.color, null),
                  weight: weight || 1,
                  align: 'CENTER',
                  dashPattern: dash,
                },
              ],
        strokeWeight: weight || 1,
        dashPattern: dash,
        effects,
      });
    }

    if (tag === 'polygon' || tag === 'polyline') {
      const rawPts = parsePointsAttr(el.attrs.points);
      if (rawPts.length === 0) return null;
      let uMinX = Infinity;
      let uMinY = Infinity;
      let uMaxX = -Infinity;
      let uMaxY = -Infinity;
      for (const pt of rawPts) {
        uMinX = Math.min(uMinX, pt.x);
        uMinY = Math.min(uMinY, pt.y);
        uMaxX = Math.max(uMaxX, pt.x);
        uMaxY = Math.max(uMaxY, pt.y);
      }
      const { fills, strokes, weight, dash } = buildFillsAndStrokes(
        pres,
        strokeScale,
        {
          x: uMinX,
          y: uMinY,
          width: uMaxX - uMinX || 1,
          height: uMaxY - uMinY || 1,
        }
      );
      const pts = rawPts.map((pt) => {
        const t = applyMat(worldMat, pt.x, pt.y);
        return { x: t.x, y: t.y, handleIn: null, handleOut: null };
      });
      const norm = normalizeVectorPathsBounds([
        { closed: tag === 'polygon', points: pts },
      ]);
      return createDefaultNode('VECTOR', {
        name: nodeName || (tag === 'polygon' ? 'Polygon' : 'Polyline'),
        x: norm.x,
        y: norm.y,
        width: norm.width,
        height: norm.height,
        opacity: ownOpacity,
        fills: tag === 'polyline' && !el.attrs.fill ? [] : fills,
        strokes,
        strokeWeight: weight,
        dashPattern: dash,
        effects,
        paths: norm.paths,
      });
    }

    if (tag === 'path') {
      const parsedUser = parseSvgPathD(el.attrs.d || '', null);
      if (parsedUser.length === 0) return null;
      const userNorm = normalizeVectorPathsBounds(parsedUser);
      const { fills, strokes, weight, dash } = buildFillsAndStrokes(
        pres,
        strokeScale,
        {
          x: userNorm.x,
          y: userNorm.y,
          width: userNorm.width || 1,
          height: userNorm.height || 1,
        }
      );
      const parsedWorld = parseSvgPathD(el.attrs.d || '', worldMat);
      const norm = normalizeVectorPathsBounds(parsedWorld);
      return createDefaultNode('VECTOR', {
        name: nodeName || 'Vector',
        x: norm.x,
        y: norm.y,
        width: norm.width,
        height: norm.height,
        opacity: ownOpacity,
        fills,
        strokes,
        strokeWeight: weight,
        dashPattern: dash,
        effects,
        paths: norm.paths,
      });
    }

    if (tag === 'text') {
      const fontSize = Math.max(
        1,
        parseNumericAttr(pres['font-size'], 16) * Math.abs(dec.sy)
      );
      const lineHeightRatio = 1.4;
      const tspans = el.children.filter(
        (c) => c.tag.toLowerCase() === 'tspan'
      );

      let lines = [];
      let rawX = el.attrs.x !== undefined ? parseNumericAttr(el.attrs.x, 0) : null;
      let rawY = el.attrs.y !== undefined ? parseNumericAttr(el.attrs.y, 0) : null;

      let inferredLineHeight = lineHeightRatio;
      if (tspans.length > 0) {
        const ownPrefix = (el.text || '').replace(/\s+/g, ' ').trim();
        if (ownPrefix) lines.push(ownPrefix);
        let prevY = rawY;
        for (let i = 0; i < tspans.length; i += 1) {
          const ts = tspans[i];
          if (i === 0) {
            if (rawX === null && ts.attrs.x !== undefined) {
              rawX = parseNumericAttr(ts.attrs.x, 0);
            }
            if (rawY === null && ts.attrs.y !== undefined) {
              rawY = parseNumericAttr(ts.attrs.y, 0);
            }
            if (ts.attrs.dy !== undefined) {
              rawY = (rawY ?? 0) + parseNumericAttr(ts.attrs.dy, 0);
            }
            prevY = rawY;
          } else if (ts.attrs.y !== undefined && prevY !== null) {
            const nextY = parseNumericAttr(ts.attrs.y, prevY);
            const delta = nextY - prevY;
            if (delta > 0 && fontSize > 0 && i === 1) {
              inferredLineHeight = Math.max(0.8, Math.min(4, delta / (fontSize / Math.abs(dec.sy || 1))));
            }
            prevY = nextY;
          } else if (ts.attrs.dy !== undefined && i === 1) {
            const delta = parseNumericAttr(ts.attrs.dy, 0);
            if (delta > 0 && fontSize > 0) {
              inferredLineHeight = Math.max(0.8, Math.min(4, delta / (fontSize / Math.abs(dec.sy || 1))));
            }
          }
          const txt = (ts.text || '').replace(/\s+/g, ' ').trim();
          lines.push(txt);
        }
      } else {
        const raw = (el.text || '').replace(/\s+/g, ' ').trim();
        if (raw) lines = [raw];
      }

      if (rawX === null) rawX = 0;
      if (rawY === null) rawY = 0;
      const characters = lines.join('\n').trim();
      const lineCount = Math.max(1, characters ? characters.split('\n').length : 1);
      const longestLineLen = Math.max(
        1,
        ...characters.split('\n').map((l) => l.length)
      );

      const pos = applyMat(worldMat, rawX, rawY);
      const anchor = String(pres['text-anchor'] || 'start').toLowerCase();
      const align =
        anchor === 'middle' ? 'CENTER' : anchor === 'end' ? 'RIGHT' : 'LEFT';

      const explicitWidth = el.attrs['data-width']
        ? parseNumericAttr(el.attrs['data-width'], 0) * Math.abs(dec.sx)
        : 0;
      const estW =
        explicitWidth > 0
          ? explicitWidth
          : Math.max(fontSize, longestLineLen * fontSize * 0.58);
      const estH = Math.ceil(lineCount * fontSize * inferredLineHeight);
      const xOffset =
        align === 'CENTER' ? -estW / 2 : align === 'RIGHT' ? -estW : 0;
      const deco = String(pres['text-decoration'] || '').toLowerCase();
      const textDecoration = deco.includes('underline')
        ? 'UNDERLINE'
        : deco.includes('line-through')
          ? 'STRIKETHROUGH'
          : 'NONE';

      const { fills, strokes } = buildFillsAndStrokes(pres, strokeScale, {
        x: rawX + xOffset,
        y: rawY - fontSize * 0.85,
        width: estW,
        height: estH,
      });

      return createDefaultNode('TEXT', {
        name: nodeName || (characters ? characters.slice(0, 28) : 'Text'),
        x: pos.x + xOffset,
        y: pos.y - fontSize * 0.85,
        width: estW,
        height: estH,
        rotation: Math.abs(dec.rotation) < 1e-5 ? 0 : dec.rotation,
        opacity: ownOpacity,
        fills,
        strokes,
        effects,
        characters,
        fontFamily: formatCssFontFamily(pres['font-family'] || 'Inter'),
        fontWeight: fontWeightFromStyle(
          pres['font-weight'],
          pres['font-weight']
        ),
        fontSize,
        lineHeight: Number(inferredLineHeight.toFixed(3)),
        textAlignHorizontal: align,
        textDecoration,
      });
    }

    if (tag === 'image') {
      const href = el.attrs.href || el.attrs['xlink:href'] || null;
      const ix = parseNumericAttr(el.attrs.x, 0);
      const iy = parseNumericAttr(el.attrs.y, 0);
      const iw = parseNumericAttr(el.attrs.width, 100) * Math.abs(dec.sx);
      const ih = parseNumericAttr(el.attrs.height, 100) * Math.abs(dec.sy);
      const pCenter = applyMat(worldMat, ix + iw / 2, iy + ih / 2);
      return createDefaultNode('IMAGE', {
        name: nodeName || 'Image',
        x: pCenter.x - iw / 2,
        y: pCenter.y - ih / 2,
        width: iw,
        height: ih,
        rotation: Math.abs(dec.rotation) < 1e-5 ? 0 : dec.rotation,
        opacity: ownOpacity,
        imageDataUrl: href,
      });
    }

    return null;
  }

  const rootInherited = {
    color: svgEl.attrs.color ?? parseInlineStyle(svgEl.attrs.style).color ?? '#000000',
    fill: svgEl.attrs.fill ?? '#000000',
    'fill-opacity': svgEl.attrs['fill-opacity'] ?? '1',
    stroke: svgEl.attrs.stroke ?? 'none',
    'stroke-width': svgEl.attrs['stroke-width'] ?? '1',
    'stroke-opacity': svgEl.attrs['stroke-opacity'] ?? '1',
    'stroke-dasharray': svgEl.attrs['stroke-dasharray'] ?? '',
    'font-family': svgEl.attrs['font-family'] ?? 'Inter',
    'font-size': svgEl.attrs['font-size'] ?? '16',
    'font-weight': svgEl.attrs['font-weight'] ?? '400',
    'text-anchor': svgEl.attrs['text-anchor'] ?? 'start',
    'text-decoration': svgEl.attrs['text-decoration'] ?? 'none',
  };

  const svgChildren = svgEl.children
    .map((c) => convertElement(c, rootMat, rootInherited, 0))
    .filter(Boolean);

  const doc = createEmptyDocument(name || 'Imported SVG');
  doc.pages[0].children = svgChildren;
  return normalizeDocument(doc);
}

// ============================================================================
// Standalone SVG Exporter (Auto Layout + Ancestor Rotation + Multi-Paint/Image)
// ============================================================================

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getPolygonSvgPoints(w, h, sides) {
  const n = Math.max(3, Math.round(sides || 3));
  const cx = w / 2;
  const cy = h / 2;
  const rx = w / 2;
  const ry = h / 2;
  const pts = [];
  for (let i = 0; i < n; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
    pts.push(
      `${(cx + Math.cos(a) * rx).toFixed(2)},${(cy + Math.sin(a) * ry).toFixed(2)}`
    );
  }
  return pts.join(' ');
}

function getStarSvgPoints(w, h, points, innerRatio) {
  const n = Math.max(3, Math.round(points || 5));
  const rRatio = Math.max(0.05, Math.min(0.95, innerRatio || 0.382));
  const cx = w / 2;
  const cy = h / 2;
  const rx = w / 2;
  const ry = h / 2;
  const pts = [];
  for (let i = 0; i < n * 2; i += 1) {
    const a = -Math.PI / 2 + (i * Math.PI) / n;
    const scale = i % 2 === 0 ? 1 : rRatio;
    pts.push(
      `${(cx + Math.cos(a) * rx * scale).toFixed(2)},${(cy + Math.sin(a) * ry * scale).toFixed(2)}`
    );
  }
  return pts.join(' ');
}

function roundedRectSvgD(x, y, w, h, radii) {
  const [tl, tr, br, bl] = radii;
  return [
    `M ${x + tl} ${y}`,
    `L ${x + w - tr} ${y}`,
    tr > 0 ? `Q ${x + w} ${y} ${x + w} ${y + tr}` : `L ${x + w} ${y}`,
    `L ${x + w} ${y + h - br}`,
    br > 0
      ? `Q ${x + w} ${y + h} ${x + w - br} ${y + h}`
      : `L ${x + w} ${y + h}`,
    `L ${x + bl} ${y + h}`,
    bl > 0 ? `Q ${x} ${y + h} ${x} ${y + h - bl}` : `L ${x} ${y + h}`,
    `L ${x} ${y + tl}`,
    tl > 0 ? `Q ${x} ${y} ${x + tl} ${y}` : `L ${x} ${y}`,
    'Z',
  ].join(' ');
}

function wrapTextLinesSvg(characters, maxWidth, fontSize, letterSpacing = 0) {
  const paragraphs = String(characters ?? '').split('\n');
  const approxCharW = Math.max(4, fontSize * 0.54 + letterSpacing);
  const maxChars =
    maxWidth > 0 ? Math.max(1, Math.floor(maxWidth / approxCharW)) : Infinity;
  if (!Number.isFinite(maxChars)) return paragraphs;

  const lines = [];
  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    const words = para.split(/(\s+)/);
    let cur = '';
    for (const part of words) {
      if ((cur + part).length <= maxChars || cur === '') {
        cur += part;
      } else {
        lines.push(cur.trimEnd());
        cur = part.trimStart();
      }
    }
    if (cur) lines.push(cur.trimEnd());
  }
  return lines.length > 0 ? lines : [''];
}

export function exportToSvg(doc, pageId, nodeIds) {
  const norm = normalizeDocument(doc);
  const page =
    norm.pages.find((p) => p.id === (pageId || norm.currentPageId)) ||
    norm.pages[0];

  let targetItems = [];
  let targetIds = [];

  if (Array.isArray(nodeIds)) {
    // Explicit nodeIds requested: deduplicate ancestor+descendant, never fall back to whole page
    const idSet = new Set(nodeIds);
    const flat = flattenVisibleNodes(page);
    const selectedSet = new Set(
      flat.filter((item) => idSet.has(item.node.id)).map((item) => item.node.id)
    );

    // Build parent lookup to drop descendants whose ancestor is also selected
    const parentOf = new Map();
    for (const item of flat) {
      parentOf.set(item.node.id, item.parent?.id || null);
    }
    const hasSelectedAncestor = (id) => {
      let cur = parentOf.get(id);
      while (cur) {
        if (selectedSet.has(cur)) return true;
        cur = parentOf.get(cur);
      }
      return false;
    };

    for (const id of selectedSet) {
      if (hasSelectedAncestor(id)) continue;
      const item = flat.find((f) => f.node.id === id);
      const wt = getNodeWorldTransform(page, id);
      if (item && wt) {
        targetIds.push(id);
        targetItems.push({
          node: { ...item.node, x: wt.x, y: wt.y, rotation: wt.rotation, flipX: wt.flipX, flipY: wt.flipY },
        });
      }
    }

    if (targetItems.length === 0) {
      return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" viewBox="0 0 1 1"></svg>\n`;
    }
  } else {
    targetItems = page.children
      .filter((n) => n.visible !== false)
      .map((n) => ({ node: n }));
    targetIds = targetItems.map((t) => t.node.id);
  }

  let bounds = targetIds.length > 0 ? getSelectionBounds(page, targetIds) : null;
  if (!bounds || (bounds.width === 0 && bounds.height === 0)) {
    bounds = { x: 0, y: 0, width: 800, height: 600 };
  }
  const vbW = Math.max(1, Math.ceil(bounds.width));
  const vbH = Math.max(1, Math.ceil(bounds.height));
  const offsetX = -bounds.x;
  const offsetY = -bounds.y;

  const defs = [];
  let defCounter = 1;

  function registerPaint(paint) {
    if (!paint || paint.visible === false) return { attr: 'none', opacity: 1 };
    const op = paint.opacity ?? 1;
    if (paint.type === 'SOLID') {
      const hex = rgbaToHex(paint.color);
      const a = (paint.color?.a ?? 1) * op;
      return { attr: hex, opacity: a };
    }
    if (paint.type === 'GRADIENT_LINEAR') {
      const id = `grad_${defCounter++}`;
      const h = paint.gradientHandlePositions || [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 },
      ];
      const p0 = h[0] || { x: 0, y: 0.5 };
      const p1 = h[1] || { x: 1, y: 0.5 };
      const stops = (paint.gradientStops || [])
        .map(
          (s) =>
            `<stop offset="${(s.position * 100).toFixed(1)}%" stop-color="${rgbaToHex(s.color)}" stop-opacity="${(s.color?.a ?? 1).toFixed(4)}"/>`
        )
        .join('');
      defs.push(
        `<linearGradient id="${id}" x1="${(p0.x * 100).toFixed(1)}%" y1="${(p0.y * 100).toFixed(1)}%" x2="${(p1.x * 100).toFixed(1)}%" y2="${(p1.y * 100).toFixed(1)}%">${stops}</linearGradient>`
      );
      return { attr: `url(#${id})`, opacity: op };
    }
    if (paint.type === 'GRADIENT_RADIAL') {
      const id = `grad_${defCounter++}`;
      const h = paint.gradientHandlePositions || [
        { x: 0.5, y: 0.5 },
        { x: 1, y: 0.5 },
      ];
      const c = h[0] || { x: 0.5, y: 0.5 };
      const edge = h[1] || { x: 1, y: 0.5 };
      const r = Math.hypot(edge.x - c.x, edge.y - c.y) || 0.5;
      const stops = (paint.gradientStops || [])
        .map(
          (s) =>
            `<stop offset="${(s.position * 100).toFixed(1)}%" stop-color="${rgbaToHex(s.color)}" stop-opacity="${(s.color?.a ?? 1).toFixed(4)}"/>`
        )
        .join('');
      defs.push(
        `<radialGradient id="${id}" cx="${(c.x * 100).toFixed(1)}%" cy="${(c.y * 100).toFixed(1)}%" r="${(r * 100).toFixed(1)}%">${stops}</radialGradient>`
      );
      return { attr: `url(#${id})`, opacity: op };
    }
    return { attr: 'none', opacity: 1 };
  }

  function registerEffectsFilter(effects) {
    const visibleFx = (effects || []).filter((e) => e.visible !== false);
    if (visibleFx.length === 0) return null;
    const id = `fx_${defCounter++}`;
    const parts = [];
    for (const fx of visibleFx) {
      if (fx.type === 'DROP_SHADOW') {
        parts.push(
          `<feDropShadow dx="${fx.offset?.x ?? 0}" dy="${fx.offset?.y ?? 4}" stdDeviation="${((fx.radius ?? 8) / 2).toFixed(2)}" flood-color="${rgbaToHex(fx.color)}" flood-opacity="${(fx.color?.a ?? 0.25).toFixed(4)}"/>`
        );
      } else if (fx.type === 'LAYER_BLUR') {
        parts.push(
          `<feGaussianBlur stdDeviation="${((fx.radius ?? 4) / 2).toFixed(2)}"/>`
        );
      }
    }
    if (parts.length === 0) return null;
    defs.push(
      `<filter id="${id}" x="-40%" y="-40%" width="180%" height="180%">${parts.join('')}</filter>`
    );
    return id;
  }

  function buildShapeGeom(node, w, h, extraAttrs = []) {
    const attrsStr = extraAttrs.length > 0 ? ` ${extraAttrs.join(' ')}` : '';
    if (
      node.type === 'RECTANGLE' ||
      node.type === 'FRAME' ||
      node.type === 'SECTION'
    ) {
      if (
        Array.isArray(node.cornerRadii) &&
        node.cornerRadii.some((r) => r > 0)
      ) {
        return `<path d="${roundedRectSvgD(0, 0, w, h, node.cornerRadii)}"${attrsStr}/>`;
      }
      const cr = node.cornerRadius || 0;
      const rxAttr = cr > 0 ? ` rx="${cr}" ry="${cr}"` : '';
      return `<rect width="${w}" height="${h}"${rxAttr}${attrsStr}/>`;
    }
    if (node.type === 'ELLIPSE') {
      return `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2}" ry="${h / 2}"${attrsStr}/>`;
    }
    if (node.type === 'POLYGON') {
      return `<polygon points="${getPolygonSvgPoints(w, h, node.pointCount)}"${attrsStr}/>`;
    }
    if (node.type === 'STAR') {
      return `<polygon points="${getStarSvgPoints(w, h, node.pointCount, node.innerRadiusRatio)}"${attrsStr}/>`;
    }
    if (node.type === 'VECTOR') {
      const d = (node.paths || [])
        .map((p) => p.d || serializeVectorPathsToD([p]))
        .filter(Boolean)
        .join(' ');
      if (d) {
        return `<path d="${escapeXml(d)}"${attrsStr}/>`;
      }
    }
    return '';
  }

  function renderNode(node, overrideX = null, overrideY = null, dx = 0, dy = 0) {
    if (!node || node.visible === false) return '';
    const nx = (overrideX !== null ? overrideX : node.x || 0) + dx;
    const ny = (overrideY !== null ? overrideY : node.y || 0) + dy;
    const w = Math.max(0, node.width || 0);
    const h = Math.max(0, node.height || 0);
    const rot = node.rotation || 0;

    const transforms = [
      `translate(${Number(nx.toFixed(3))}, ${Number(ny.toFixed(3))})`,
    ];
    if (Math.abs(rot) > 1e-5) {
      transforms.push(
        `rotate(${Number(rot.toFixed(3))}, ${Number((w / 2).toFixed(3))}, ${Number((h / 2).toFixed(3))})`
      );
    }
    if (node.flipX || node.flipY) {
      const sx = node.flipX ? -1 : 1;
      const sy = node.flipY ? -1 : 1;
      transforms.push(
        `translate(${w / 2}, ${h / 2}) scale(${sx}, ${sy}) translate(${-w / 2}, ${-h / 2})`
      );
    }

    const filterId = registerEffectsFilter(node.effects);
    const groupAttrs = [`transform="${transforms.join(' ')}"`];
    if ((node.opacity ?? 1) < 0.999) {
      groupAttrs.push(`opacity="${Number(node.opacity.toFixed(4))}"`);
    }
    if (filterId) {
      groupAttrs.push(`filter="url(#${filterId})"`);
    }
    if (node.blendMode && node.blendMode !== 'NORMAL') {
      groupAttrs.push(
        `style="mix-blend-mode:${node.blendMode.toLowerCase().replace(/_/g, '-')}"`
      );
    }

    const visibleFills = (node.fills || []).filter((f) => f.visible !== false);
    const visibleStrokes = (node.strokes || []).filter(
      (s) => s.visible !== false
    );

    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const hasBlend = Boolean(node.blendMode && node.blendMode !== 'NORMAL');
    const isLineOrArrow = node.type === 'LINE' || node.type === 'ARROW';
    const isMultiShapeLayer =
      visibleFills.length > 1 ||
      visibleStrokes.length > 1 ||
      visibleFills.some((f) => f.type === 'IMAGE');
    const isLeafElement =
      !hasChildren &&
      !filterId &&
      !hasBlend &&
      !isLineOrArrow &&
      !isMultiShapeLayer &&
      node.type !== 'GROUP';

    const leafExtra = [];
    if (isLeafElement) {
      leafExtra.push(`transform="${transforms.join(' ')}"`);
      if ((node.opacity ?? 1) < 0.999) {
        leafExtra.push(`opacity="${Number(node.opacity.toFixed(4))}"`);
      }
      if (node.name) {
        leafExtra.push(`data-name="${escapeXml(node.name)}"`);
      }
    }

    const out = [];
    if (!isLeafElement) {
      out.push(`<g ${groupAttrs.join(' ')}>`);
    }

    if (
      node.type === 'RECTANGLE' ||
      node.type === 'FRAME' ||
      node.type === 'SECTION' ||
      node.type === 'ELLIPSE' ||
      node.type === 'POLYGON' ||
      node.type === 'STAR' ||
      node.type === 'VECTOR'
    ) {
      const nonImageFills = visibleFills.filter((f) => f.type !== 'IMAGE');
      const imageFills = visibleFills.filter((f) => f.type === 'IMAGE');

      // Base geometry when there is <= 1 non-image fill and <= 1 stroke (or empty fill+stroke)
      if (!isMultiShapeLayer) {
        const primaryFill = nonImageFills[0];
        const fillInfo = registerPaint(primaryFill);
        const primaryStroke = visibleStrokes[0];
        const strokeInfo = primaryStroke ? registerPaint(primaryStroke) : null;
        const strokeWeight = primaryStroke?.weight ?? node.strokeWeight ?? 1;
        const paintAttrs = [`fill="${fillInfo.attr}"`];
        if (fillInfo.attr !== 'none' && fillInfo.opacity < 0.999) {
          paintAttrs.push(
            `fill-opacity="${Number(fillInfo.opacity.toFixed(4))}"`
          );
        }
        if (strokeInfo && strokeInfo.attr !== 'none' && strokeWeight > 0) {
          paintAttrs.push(`stroke="${strokeInfo.attr}"`);
          paintAttrs.push(`stroke-width="${strokeWeight}"`);
          if (strokeInfo.opacity < 0.999) {
            paintAttrs.push(
              `stroke-opacity="${Number(strokeInfo.opacity.toFixed(4))}"`
            );
          }
          if (
            Array.isArray(primaryStroke.dashPattern) &&
            primaryStroke.dashPattern.length > 0
          ) {
            paintAttrs.push(
              `stroke-dasharray="${primaryStroke.dashPattern.join(' ')}"`
            );
          }
        }
        const geomEl = buildShapeGeom(node, w, h, paintAttrs);
        if (geomEl) out.push(geomEl);
      } else {
        // Multi-fill / image-fill / multi-stroke rendering in exact stack order
        for (const f of visibleFills) {
          if (f.type === 'IMAGE') {
            const href = resolveImageDataUrl(norm, f);
            if (href) {
              const clipGeom = buildShapeGeom(node, w, h);
              if (clipGeom) {
                const clipId = `imgclip_${defCounter++}`;
                defs.push(`<clipPath id="${clipId}">${clipGeom}</clipPath>`);
                const opAttr =
                  (f.opacity ?? 1) < 0.999
                    ? ` opacity="${Number((f.opacity ?? 1).toFixed(4))}"`
                    : '';
                out.push(
                  `<image href="${escapeXml(href)}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clipId})"${opAttr}/>`
                );
              }
            }
          } else {
            const fi = registerPaint(f);
            const attrs = [`fill="${fi.attr}"`];
            if (fi.attr !== 'none' && fi.opacity < 0.999) {
              attrs.push(`fill-opacity="${Number(fi.opacity.toFixed(4))}"`);
            }
            const geomEl = buildShapeGeom(node, w, h, attrs);
            if (geomEl) out.push(geomEl);
          }
        }
        for (const s of visibleStrokes) {
          const si = registerPaint(s);
          const sw = s.weight ?? node.strokeWeight ?? 1;
          if (si.attr !== 'none' && sw > 0) {
            const attrs = [
              `fill="none"`,
              `stroke="${si.attr}"`,
              `stroke-width="${sw}"`,
            ];
            if (si.opacity < 0.999) {
              attrs.push(`stroke-opacity="${Number(si.opacity.toFixed(4))}"`);
            }
            if (Array.isArray(s.dashPattern) && s.dashPattern.length > 0) {
              attrs.push(`stroke-dasharray="${s.dashPattern.join(' ')}"`);
            }
            const geomEl = buildShapeGeom(node, w, h, attrs);
            if (geomEl) out.push(geomEl);
          }
        }
      }
    } else if (isLineOrArrow) {
      const x2 = w;
      const y2 = Math.abs(h) < 1e-6 ? 0 : h;
      const primaryStroke = visibleStrokes[0];
      const strokeInfo = primaryStroke ? registerPaint(primaryStroke) : null;
      const lineStroke =
        strokeInfo && strokeInfo.attr !== 'none' ? strokeInfo.attr : '#000000';
      const sw = primaryStroke?.weight ?? node.strokeWeight ?? 2;
      const lineAttrs = [
        `x1="0"`,
        `y1="0"`,
        `x2="${x2}"`,
        `y2="${y2}"`,
        `stroke="${lineStroke}"`,
        `stroke-width="${sw}"`,
        `stroke-linecap="round"`,
      ];
      if (strokeInfo && strokeInfo.opacity < 0.999) {
        lineAttrs.push(
          `stroke-opacity="${Number(strokeInfo.opacity.toFixed(4))}"`
        );
      }
      if (
        Array.isArray(primaryStroke?.dashPattern) &&
        primaryStroke.dashPattern.length > 0
      ) {
        lineAttrs.push(
          `stroke-dasharray="${primaryStroke.dashPattern.join(' ')}"`
        );
      }
      out.push(`<line ${lineAttrs.join(' ')}/>`);
      if (node.type === 'ARROW' || (node.arrowEnd && node.arrowEnd !== 'NONE')) {
        const ang = Math.atan2(y2, x2);
        const sz = Math.max(8, sw * 4);
        const ax1 = x2 - sz * Math.cos(ang - Math.PI / 6);
        const ay1 = y2 - sz * Math.sin(ang - Math.PI / 6);
        const ax2 = x2 - sz * Math.cos(ang + Math.PI / 6);
        const ay2 = y2 - sz * Math.sin(ang + Math.PI / 6);
        out.push(
          `<polygon points="${x2},${y2} ${ax1.toFixed(2)},${ay1.toFixed(2)} ${ax2.toFixed(2)},${ay2.toFixed(2)}" fill="${lineStroke}"/>`
        );
      }
    } else if (node.type === 'TEXT') {
      const fs = node.fontSize || 16;
      const lh =
        (node.lineHeight || 1.4) <= 5
          ? fs * (node.lineHeight || 1.4)
          : node.lineHeight;
      const align = node.textAlignHorizontal || 'LEFT';
      const anchor =
        align === 'CENTER' ? 'middle' : align === 'RIGHT' ? 'end' : 'start';
      const tx = align === 'CENTER' ? w / 2 : align === 'RIGHT' ? w : 0;
      const deco =
        node.textDecoration === 'UNDERLINE'
          ? ' text-decoration="underline"'
          : node.textDecoration === 'STRIKETHROUGH'
            ? ' text-decoration="line-through"'
            : '';
      const ls =
        node.letterSpacing && Math.abs(node.letterSpacing) > 1e-4
          ? ` letter-spacing="${node.letterSpacing}px"`
          : '';
      const primaryFill = visibleFills[visibleFills.length - 1];
      const fillInfo = registerPaint(primaryFill);
      const fillOpacityAttr =
        fillInfo.attr !== 'none' && fillInfo.opacity < 0.999
          ? ` fill-opacity="${Number(fillInfo.opacity.toFixed(4))}"`
          : '';
      const lines = wrapTextLinesSvg(
        node.characters ?? '',
        w,
        fs,
        node.letterSpacing || 0
      );
      const tspans = lines
        .map(
          (line, idx) =>
            `<tspan x="${tx}" y="${(fs * 0.85 + idx * lh).toFixed(2)}">${escapeXml(line)}</tspan>`
        )
        .join('');
      const formattedFamily = formatCssFontFamily(node.fontFamily || 'Inter');
      out.push(
        `<text data-width="${w}" font-family="${escapeXml(formattedFamily)}" font-weight="${node.fontWeight || 400}" font-size="${fs}" text-anchor="${anchor}"${deco}${ls} fill="${fillInfo.attr === 'none' ? '#000000' : fillInfo.attr}"${fillOpacityAttr}>${tspans}</text>`
      );
    } else if (node.type === 'IMAGE') {
      const href = resolveImageDataUrl(norm, node) || '';
      if (href) {
        out.push(
          `<image href="${escapeXml(href)}" width="${w}" height="${h}" preserveAspectRatio="xMidYMid slice"/>`
        );
      } else {
        out.push(`<rect width="${w}" height="${h}" fill="#E2E8F0"/>`);
      }
    }

    if (hasChildren) {
      const autoOffsets = computeAutoLayoutOffsets(node);
      const renderChildList = () =>
        node.children
          .map((child) => {
            const autoPos = autoOffsets.get(child.id);
            return renderNode(
              child,
              autoPos ? autoPos.x : null,
              autoPos ? autoPos.y : null
            );
          })
          .filter(Boolean);

      if (node.clipsContent) {
        const clipId = `clip_${defCounter++}`;
        const cr = node.cornerRadius || 0;
        if (
          Array.isArray(node.cornerRadii) &&
          node.cornerRadii.some((r) => r > 0)
        ) {
          defs.push(
            `<clipPath id="${clipId}"><path d="${roundedRectSvgD(0, 0, w, h, node.cornerRadii)}"/></clipPath>`
          );
        } else {
          defs.push(
            `<clipPath id="${clipId}"><rect width="${w}" height="${h}"${cr > 0 ? ` rx="${cr}" ry="${cr}"` : ''}/></clipPath>`
          );
        }
        out.push(`<g clip-path="url(#${clipId})">`);
        out.push(...renderChildList());
        out.push('</g>');
      } else {
        out.push(...renderChildList());
      }
    }

    if (!isLeafElement) {
      out.push('</g>');
    } else if (out.length === 1 && leafExtra.length > 0) {
      out[0] = out[0].replace(
        /^<([a-zA-Z]+)/,
        (_, t) => `<${t} ${leafExtra.join(' ')}`
      );
    }
    return out.join('\n');
  }

  const body = targetItems
    .map((item) => renderNode(item.node, null, null, offsetX, offsetY))
    .join('\n');
  const defsBlock =
    defs.length > 0 ? `<defs>\n${defs.join('\n')}\n</defs>\n` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${vbW}" height="${vbH}" viewBox="0 0 ${vbW} ${vbH}">\n${defsBlock}${body}\n</svg>\n`;
}

// ============================================================================
// Minimal 1x1 PNG Fallback + Public Codec API
// ============================================================================

const MINIMAL_1X1_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0x60,
  0x00, 0x00, 0x00, 0x05, 0x00, 0x01, 0xa5, 0xf6, 0x45, 0x40, 0x00, 0x00,
  0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

function readPngDimensions(pngBytes) {
  if (
    pngBytes instanceof Uint8Array &&
    pngBytes.length >= 24 &&
    pngBytes[0] === 0x89 &&
    pngBytes[1] === 0x50 &&
    pngBytes[2] === 0x4e &&
    pngBytes[3] === 0x47 &&
    pngBytes[12] === 0x49 &&
    pngBytes[13] === 0x48 &&
    pngBytes[14] === 0x44 &&
    pngBytes[15] === 0x52
  ) {
    const dv = new DataView(
      pngBytes.buffer,
      pngBytes.byteOffset,
      pngBytes.byteLength
    );
    const width = dv.getUint32(16, false);
    const height = dv.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
  }
  return { width: 1, height: 1 };
}

function deduplicateDocumentImages(doc, extraImagesMap = null) {
  if (!doc || typeof doc !== 'object') return doc;
  if (!doc.images || typeof doc.images !== 'object') doc.images = {};
  if (extraImagesMap) {
    for (const [k, v] of extraImagesMap.entries()) {
      if (!doc.images[k]) doc.images[k] = v;
    }
  }

  function registerUrl(url, preferredHash) {
    if (typeof url !== 'string' || !url) return preferredHash || null;
    if (preferredHash && doc.images[preferredHash]) return preferredHash;
    const raw = dataUrlToBytes(url);
    if (!raw) return preferredHash || null;
    const hash = bytesToHex(sha1Bytes(raw));
    if (!doc.images[hash]) doc.images[hash] = url;
    return hash;
  }

  function walk(node) {
    if (!node) return;
    if (node.type === 'IMAGE' && node.imageDataUrl) {
      const hash = registerUrl(node.imageDataUrl, node.imageHash);
      if (hash) {
        node.imageHash = hash;
        node.imageDataUrl = null;
      }
    }
    for (const f of node.fills || []) {
      if (f.type === 'IMAGE' && f.imageDataUrl) {
        const hash = registerUrl(f.imageDataUrl, f.imageHash);
        if (hash) {
          f.imageHash = hash;
          f.imageDataUrl = null;
        }
      }
    }
    for (const c of node.children || []) walk(c);
  }

  for (const p of doc.pages || []) {
    for (const c of p.children || []) walk(c);
  }
  return doc;
}

function isValidSidecarDocument(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  if (!Array.isArray(raw.pages) || raw.pages.length === 0) return false;
  return raw.pages.every((p) => p && typeof p === 'object' && Array.isArray(p.children));
}

export function exportToJson(doc) {
  const norm = normalizeDocument(doc);
  return JSON.stringify(norm, null, 2);
}

export async function exportToFigArchive(doc, thumbnailPngBytes = null) {
  const norm = deduplicateDocumentImages(normalizeDocument(doc));
  const { figKiwiBytes, extractedImages } = await encodeFigKiwiBytes(norm);
  const basePage =
    norm.pages.find((p) => p.id === norm.currentPageId) || norm.pages[0];

  const thumb =
    thumbnailPngBytes instanceof Uint8Array && thumbnailPngBytes.length > 0
      ? thumbnailPngBytes
      : MINIMAL_1X1_PNG;
  const thumbDims = readPngDimensions(thumb);

  const metaJson = {
    client_meta: {
      background_color: basePage?.backgroundColor || {
        r: 0.12,
        g: 0.12,
        b: 0.12,
        a: 1,
      },
      thumbnail_size: thumbDims,
      render_coordinates: {
        x: 0,
        y: 0,
        width: thumbDims.width,
        height: thumbDims.height,
      },
    },
    file_name: norm.name,
    developer_related_links: [],
    exported_at: new Date().toISOString(),
    generator: 'figma-clone',
  };

  const archiveFiles = [
    {
      name: 'meta.json',
      data: textEncoder.encode(JSON.stringify(metaJson, null, 2)),
    },
    {
      name: 'canvas.fig',
      data: figKiwiBytes,
      compress: false,
    },
    {
      name: 'figclone.json',
      data: textEncoder.encode(JSON.stringify(norm)),
    },
    {
      name: 'thumbnail.png',
      data: thumb,
      compress: false,
    },
  ];

  for (const [hashHex, imgBytes] of extractedImages.entries()) {
    archiveFiles.push({
      name: `images/${hashHex}`,
      data: imgBytes,
      compress: false,
    });
  }

  return buildZipArchive(archiveFiles);
}

export async function parseFigmaFile(bufferOrUint8, fileName = '') {
  let u8;
  if (typeof bufferOrUint8 === 'string') {
    u8 = textEncoder.encode(bufferOrUint8);
  } else if (bufferOrUint8 instanceof Uint8Array) {
    u8 = bufferOrUint8;
  } else if (bufferOrUint8 instanceof ArrayBuffer) {
    u8 = new Uint8Array(bufferOrUint8);
  } else if (ArrayBuffer.isView(bufferOrUint8)) {
    u8 = new Uint8Array(
      bufferOrUint8.buffer,
      bufferOrUint8.byteOffset,
      bufferOrUint8.byteLength
    );
  } else {
    throw new Error('Expected Uint8Array, Buffer, ArrayBuffer, or string');
  }

  const baseTitle = fileName
    ? fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '')
    : 'Imported Design';

  if (
    u8.length >= 4 &&
    u8[0] === 0x50 &&
    u8[1] === 0x4b &&
    (u8[2] === 0x03 || u8[2] === 0x05) &&
    (u8[3] === 0x04 || u8[3] === 0x06)
  ) {
    const { entries, warnings } = await parseZipArchive(u8);
    const imagesMap = new Map();
    let metaName = baseTitle;

    for (const [entryName, data] of entries.entries()) {
      const lower = entryName.toLowerCase();
      if (lower.startsWith('images/')) {
        const rawKey = entryName.slice('images/'.length);
        const stripped = rawKey.replace(/\.[^.]+$/, '').toLowerCase();
        const mime = detectImageMime(data, entryName);
        const dataUrl = `data:${mime};base64,${bytesToBase64(data)}`;
        if (stripped) imagesMap.set(stripped, dataUrl);
        if (rawKey && rawKey.toLowerCase() !== stripped) {
          imagesMap.set(rawKey.toLowerCase(), dataUrl);
        }
      }
    }

    const metaEntry = entries.get('meta.json');
    if (metaEntry) {
      try {
        const meta = JSON.parse(textDecoder.decode(metaEntry));
        if (typeof meta.file_name === 'string' && meta.file_name.trim()) {
          metaName = meta.file_name.trim();
        }
      } catch {
        warnings.push('meta.json in archive was not valid JSON.');
      }
    }

    const sidecarEntry = entries.get('figclone.json');
    if (sidecarEntry) {
      try {
        const parsedSidecar = JSON.parse(textDecoder.decode(sidecarEntry));
        if (isValidSidecarDocument(parsedSidecar)) {
          const doc = deduplicateDocumentImages(
            normalizeDocument(parsedSidecar),
            imagesMap
          );
          return { document: doc, format: 'fig-zip', warnings };
        }
        warnings.push(
          'figclone.json sidecar failed schema validation; falling back to canvas.fig.'
        );
      } catch {
        warnings.push(
          'figclone.json sidecar was invalid JSON; falling back to canvas.fig.'
        );
      }
    }

    let canvasEntry = entries.get('canvas.fig');
    if (!canvasEntry) {
      for (const [k, v] of entries.entries()) {
        if (k.toLowerCase().endsWith('.fig')) {
          canvasEntry = v;
          break;
        }
      }
    }

    if (!canvasEntry) {
      throw new Error(
        'Invalid .fig archive: missing canvas.fig and valid figclone.json'
      );
    }

    if (!hasFigKiwiHeader(canvasEntry)) {
      throw new Error(
        'Invalid .fig archive: canvas.fig does not have a fig-kiwi header'
      );
    }

    const { document, warnings: kiwiWarnings } = await parseFigKiwiBytes(
      canvasEntry,
      metaName,
      imagesMap
    );
    return {
      document,
      format: 'fig-zip',
      warnings: [...warnings, ...kiwiWarnings],
    };
  }

  if (hasFigKiwiHeader(u8)) {
    const { document, warnings } = await parseFigKiwiBytes(u8, baseTitle);
    return { document, format: 'fig-kiwi', warnings };
  }

  const text = textDecoder.decode(u8).trim();
  const lowerName = fileName.toLowerCase();

  if (
    lowerName.endsWith('.svg') ||
    text.startsWith('<svg') ||
    text.startsWith('<?xml') ||
    text.startsWith('<!DOCTYPE svg') ||
    /^<[^>]*\bsvg\b/i.test(text.slice(0, 256))
  ) {
    const doc = await importSvgString(text, baseTitle || 'Imported SVG');
    return { document: doc, format: 'svg', warnings: [] };
  }

  if (
    lowerName.endsWith('.json') ||
    text.startsWith('{') ||
    text.startsWith('[')
  ) {
    const raw = JSON.parse(text);
    const warnings = [];
    let doc;
    if (Array.isArray(raw.pages)) {
      doc = deduplicateDocumentImages(normalizeDocument(raw));
    } else if (raw && typeof raw === 'object' && (raw.document || raw.type)) {
      doc = parseFigmaRestApiJson(raw);
    } else {
      throw new Error('Unrecognized JSON document layout');
    }
    return { document: doc, format: 'json', warnings };
  }

  throw new Error(
    `Unsupported or unrecognized file format${fileName ? ` for "${fileName}"` : ''}`
  );
}
