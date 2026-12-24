import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  generateId,
  rgbaToHex,
  hexToRgba,
  rgbaToCss,
  createEmptyDocument,
  createStarterDocument,
  createDefaultNode,
  cloneNodeWithNewIds,
  findNodeById,
  removeNodeById,
  getAbsolutePosition,
  getNodeWorldBounds,
  getNodeWorldTransform,
  worldToLocalTransform,
  getSelectionBounds,
  flattenVisibleNodes,
  normalizeDocument,
  computeAutoLayoutOffsets,
  resolveImageDataUrl,
  formatCssFontFamily,
  makeSolidPaint,
  makeGradientPaint,
  makeStroke,
  makeDropShadow,
} from '../src/model/schema.js';

import {
  parseFigmaFile,
  exportToFigArchive,
  exportToJson,
  exportToSvg,
  importSvgString,
  crc32,
  parseZipArchive,
  buildZipArchive,
  KiwiByteBuffer,
  decodeKiwiSchema,
  encodeKiwiSchema,
  decodeKiwiMessage,
  encodeKiwiMessage,
  FIGMA_KIWI_SCHEMA,
} from '../src/io/figCodec.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('Browser compatibility: zero static node:* imports in schema.js and figCodec.js', async () => {
  const schemaSrc = await fs.readFile(path.join(ROOT_DIR, 'src/model/schema.js'), 'utf8');
  const codecSrc = await fs.readFile(path.join(ROOT_DIR, 'src/io/figCodec.js'), 'utf8');

  assert.doesNotMatch(schemaSrc, /from\s+['"]node:/);
  assert.doesNotMatch(codecSrc, /^\s*import\s+.*from\s+['"]node:/m);
  assert.match(codecSrc, /await\s+import\(['"]node:zlib['"]\)/);
  assert.match(codecSrc, /CompressionStream/);
  assert.match(codecSrc, /DecompressionStream/);
});

test('schema.js: color conversion, font formatting, and image resolution helpers', () => {
  assert.equal(rgbaToHex({ r: 1, g: 0, b: 0, a: 1 }), '#FF0000');
  assert.equal(rgbaToHex({ r: 1, g: 0, b: 0, a: 0.5 }, true), '#FF000080');

  const parsed6 = hexToRgba('#0d99ff', 0.75);
  assert.ok(Math.abs(parsed6.r - 13 / 255) < 1e-4);
  assert.ok(Math.abs(parsed6.g - 153 / 255) < 1e-4);
  assert.ok(Math.abs(parsed6.b - 1) < 1e-4);
  assert.equal(parsed6.a, 0.75);

  const parsed3 = hexToRgba('#f0a');
  assert.equal(parsed3.r, 1);
  assert.equal(parsed3.g, 0);
  assert.ok(Math.abs(parsed3.b - 170 / 255) < 1e-4);
  assert.equal(parsed3.a, 1);

  const parsed8 = hexToRgba('#00FF0080');
  assert.equal(parsed8.g, 1);
  assert.ok(Math.abs(parsed8.a - 128 / 255) < 1e-4);

  assert.equal(rgbaToCss({ r: 0, g: 0.5, b: 1, a: 0.5 }), 'rgba(0, 128, 255, 0.5)');

  assert.equal(
    formatCssFontFamily('Inter'),
    'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  );
  assert.equal(
    formatCssFontFamily('Source Sans 3'),
    '"Source Sans 3", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
  );
  assert.match(formatCssFontFamily('JetBrains Mono'), /^"JetBrains Mono", .*monospace$/);
  assert.match(formatCssFontFamily('Playfair Display'), /^"Playfair Display", .*serif$/);

  const doc = createEmptyDocument('Images');
  doc.images.abc123 = 'data:image/png;base64,AAAA';
  assert.equal(resolveImageDataUrl(doc, { imageHash: 'abc123' }), 'data:image/png;base64,AAAA');
  assert.equal(
    resolveImageDataUrl(doc, { fills: [{ type: 'IMAGE', visible: true, imageHash: 'abc123' }] }),
    'data:image/png;base64,AAAA'
  );
});

test('schema.js: IDs, createDefaultNode (incl. layoutPositioning, flip, BACKGROUND_BLUR), and starter templates', () => {
  const ids = new Set();
  for (let i = 0; i < 50; i += 1) {
    const id = generateId('frm');
    assert.match(id, /^frm_[a-zA-Z0-9_-]+$/);
    assert.ok(!ids.has(id));
    ids.add(id);
  }

  const allTypes = [
    'FRAME',
    'GROUP',
    'RECTANGLE',
    'ELLIPSE',
    'LINE',
    'ARROW',
    'POLYGON',
    'STAR',
    'VECTOR',
    'TEXT',
    'IMAGE',
    'SECTION',
  ];
  for (const t of allTypes) {
    const n = createDefaultNode(t);
    assert.equal(n.type, t);
    assert.equal(n.layoutPositioning, 'AUTO');
    assert.equal(n.flipX, false);
    assert.equal(n.flipY, false);
  }

  const bgBlurNode = createDefaultNode('FRAME', {
    layoutMode: 'HORIZONTAL',
    itemSpacing: -6,
    flipX: true,
    effects: [{ type: 'BACKGROUND_BLUR', radius: 16, visible: true }],
    children: [createDefaultNode('RECTANGLE', { layoutPositioning: 'ABSOLUTE', x: 5, y: 5 })],
  });
  assert.equal(bgBlurNode.itemSpacing, -6);
  assert.equal(bgBlurNode.flipX, true);
  assert.equal(bgBlurNode.effects[0].type, 'BACKGROUND_BLUR');
  assert.equal(bgBlurNode.children[0].layoutPositioning, 'ABSOLUTE');

  for (const tpl of ['mobile-app', 'dashboard', 'design-system']) {
    const doc = createStarterDocument(tpl);
    assert.ok(doc.pages.length >= 1);
    assert.equal(rgbaToHex(doc.pages[0].backgroundColor), '#16181D');
    const flat = flattenVisibleNodes(doc.pages[0]);
    assert.ok(flat.length > 15);
  }
});

test('schema.js: Auto Layout offsets, rotated ancestor world transforms, and normalizeDocument', () => {
  const doc = createEmptyDocument('Layout & Rotation');
  const page = doc.pages[0];

  const c1 = createDefaultNode('RECTANGLE', { width: 40, height: 20 });
  const c2 = createDefaultNode('RECTANGLE', { width: 60, height: 20 });
  const cAbs = createDefaultNode('RECTANGLE', {
    x: 150,
    y: 70,
    width: 12,
    height: 12,
    layoutPositioning: 'ABSOLUTE',
  });
  const frame = createDefaultNode('FRAME', {
    x: 100,
    y: 50,
    width: 240,
    height: 100,
    rotation: 90,
    layoutMode: 'HORIZONTAL',
    primaryAxisAlignItems: 'SPACE_BETWEEN',
    counterAxisAlignItems: 'CENTER',
    padding: { top: 10, right: 20, bottom: 10, left: 20 },
    children: [c1, c2, cAbs],
  });
  page.children.push(frame);

  const offsets = computeAutoLayoutOffsets(frame);
  assert.equal(offsets.size, 2);
  assert.deepEqual(offsets.get(c1.id), { x: 20, y: 40, width: 40, height: 20 });
  assert.deepEqual(offsets.get(c2.id), { x: 160, y: 40, width: 60, height: 20 });

  const wt = getNodeWorldTransform(page, c2.id);
  assert.equal(wt.rotation, 90);
  assert.ok(wt.aabb.width > 0 && wt.aabb.height > 0);

  const flat = flattenVisibleNodes(page);
  const flatC2 = flat.find((f) => f.node.id === c2.id);
  assert.equal(flatC2.worldRotation, 90);
  assert.ok(Math.abs(flatC2.worldX - wt.x) < 1e-4);

  const norm = normalizeDocument({
    name: '',
    revision: 7,
    currentPageId: 'missing',
    pages: [{ name: 'P1', children: [{ type: 'STAR', x: 'bad', pointCount: 2 }] }],
  });
  assert.equal(norm.name, 'Untitled');
  assert.equal(norm.revision, 7);
  assert.equal(norm.currentPageId, norm.pages[0].id);
  assert.equal(norm.pages[0].children[0].x, 0);
  assert.equal(norm.pages[0].children[0].pointCount, 3);
});

test('figCodec.js: ZIP CRC32 verification and ZIP bomb safety caps', async () => {
  const vec = new TextEncoder().encode('123456789');
  assert.equal(crc32(vec), 0xcbf43926);

  const payload = new TextEncoder().encode('Hello Figma ZIP! '.repeat(40));
  const small = new Uint8Array([1, 2, 3, 4]);
  const zipBytes = await buildZipArchive([
    { name: 'hello/world.txt', data: payload, compress: true },
    { name: 'raw.bin', data: small, compress: false },
  ]);

  const { entries, warnings } = await parseZipArchive(zipBytes);
  assert.equal(warnings.length, 0);
  assert.deepEqual(entries.get('hello/world.txt'), payload);
  assert.deepEqual(entries.get('raw.bin'), small);

  // Corrupt a byte inside raw.bin and ensure CRC mismatch warning is emitted
  const corrupted = zipBytes.slice();
  const rawIdx = Buffer.from(corrupted).indexOf(small);
  corrupted[rawIdx] ^= 0xff;
  const { warnings: crcWarnings } = await parseZipArchive(corrupted);
  assert.ok(crcWarnings.some((w) => /CRC32/i.test(w)));

  // Lying ZIP bomb (header claims 100 bytes, DEFLATE stream inflates to > 64 MiB)
  const zlib = await import('node:zlib');
  const huge = Buffer.alloc(70 * 1024 * 1024);
  const compHuge = zlib.deflateRawSync(huge, { level: 9 });
  const nameBuf = Buffer.from('bomb.bin');
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(compHuge.length, 18);
  lfh.writeUInt32LE(100, 22); // lying header!
  lfh.writeUInt16LE(nameBuf.length, 26);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(compHuge.length, 20);
  cdh.writeUInt32LE(100, 24);
  cdh.writeUInt16LE(nameBuf.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(46 + nameBuf.length, 12);
  eocd.writeUInt32LE(30 + nameBuf.length + compHuge.length, 16);

  const bombZip = new Uint8Array(Buffer.concat([lfh, nameBuf, compHuge, cdh, nameBuf, eocd]));
  const bombRes = await parseZipArchive(bombZip);
  assert.equal(bombRes.entries.has('bomb.bin'), false);
  assert.ok(bombRes.warnings.some((w) => /DEFLATE|larger|limit/i.test(w)));
});

test('figCodec.js: Kiwi 9-byte 64-bit varints, float32, OOM rejection, and message round-trip', () => {
  const bb = new KiwiByteBuffer();
  bb.writeVarUint(0);
  bb.writeVarUint(300);
  bb.writeVarInt(-1);
  bb.writeVarInt(-123456);
  bb.writeVarUint64(0xffffffffffffffffn); // max uint64 = 9 bytes
  bb.writeVarInt64(-9223372036854775808n); // min int64 = 9 bytes
  bb.writeVarInt64(-1n);
  bb.writeByte(0x00); // trailing terminator must remain untouched!
  bb.writeVarFloat(0);
  bb.writeVarFloat(1.0);
  bb.writeVarFloat(-123.456);
  bb.writeString('NodeChange');

  const rawBytes = bb.toUint8Array();
  const reader = new KiwiByteBuffer(rawBytes);
  assert.equal(reader.readVarUint(), 0);
  assert.equal(reader.readVarUint(), 300);
  assert.equal(reader.readVarInt(), -1);
  assert.equal(reader.readVarInt(), -123456);
  assert.equal(reader.readVarUint64(), '18446744073709551615');
  assert.equal(reader.readVarInt64(), '-9223372036854775808');
  assert.equal(reader.readVarInt64(), -1);
  assert.equal(reader.readByte(), 0x00); // terminator intact!
  assert.equal(reader.readVarFloat(), 0);
  assert.equal(reader.readVarFloat(), 1.0);
  assert.ok(Math.abs(reader.readVarFloat() + 123.456) < 1e-4);
  assert.equal(reader.readString(), 'NodeChange');

  const encodedSchema = encodeKiwiSchema(FIGMA_KIWI_SCHEMA);
  const decodedSchema = decodeKiwiSchema(encodedSchema);
  assert.equal(decodedSchema.length, FIGMA_KIWI_SCHEMA.length);

  // OOM array-count rejection
  const bomb = new KiwiByteBuffer();
  bomb.writeVarUint(4); // nodeChanges
  bomb.writeVarUint(0x7fffffff);
  assert.throws(
    () => decodeKiwiMessage(FIGMA_KIWI_SCHEMA, 'Message', bomb.toUint8Array()),
    /exceeds remaining/
  );
});

test('figCodec.js: real Figma Kiwi semantics (gradients, blur, weights, flip, symbols, reversed vnet, image dedup)', async () => {
  const zlib = await import('node:zlib');
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
    0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x60, 0x60, 0x60, 0x60,
    0x00, 0x00, 0x00, 0x05, 0x00, 0x01, 0xa5, 0xf6, 0x45, 0x40, 0x00, 0x00,
    0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  const pngDataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`;

  // Test our own export -> pure Kiwi round-trip (with image dedup, flipped box, BACKGROUND_BLUR, path-string-only vector, hidden 20% image fill)
  const doc = createEmptyDocument('Fidelity Doc');
  const frame = createDefaultNode('FRAME', {
    name: 'Master Frame',
    x: 40,
    y: 50,
    width: 400,
    height: 300,
    flipX: true,
    layoutMode: 'VERTICAL',
    itemSpacing: -4,
    effects: [{ type: 'BACKGROUND_BLUR', radius: 16, visible: true }],
    fills: [
      makeGradientPaint(
        'GRADIENT_LINEAR',
        [
          { position: 0, color: '#0D99FF' },
          { position: 1, color: '#6366F1' },
        ],
        [
          { x: 0.5, y: 0 },
          { x: 0.5, y: 1 },
          { x: 0, y: 0 },
        ]
      ),
    ],
    children: [
      createDefaultNode('TEXT', {
        name: 'Sub',
        x: 10,
        y: 10,
        width: 200,
        height: 30,
        characters: 'Semi Bold Test',
        fontFamily: 'Source Sans 3',
        fontWeight: 600,
      }),
      createDefaultNode('VECTOR', {
        name: 'DOnly',
        x: 20,
        y: 60,
        width: 50,
        height: 50,
        paths: [{ closed: true, points: [], d: 'M 0 0 L 50 0 L 50 50 Z' }],
      }),
      createDefaultNode('RECTANGLE', {
        name: 'HiddenImgFill',
        x: 90,
        y: 60,
        width: 60,
        height: 60,
        fills: [{ type: 'IMAGE', visible: false, opacity: 0.2, imageDataUrl: pngDataUrl }],
      }),
      createDefaultNode('IMAGE', {
        name: 'HeroImg',
        x: 160,
        y: 60,
        width: 80,
        height: 80,
        imageDataUrl: pngDataUrl,
      }),
    ],
  });
  doc.pages[0].children.push(frame);

  const figZip = await exportToFigArchive(doc);
  const { entries } = await parseZipArchive(figZip);

  // Verify meta.json thumbnail size matches 1x1 fallback PNG
  const meta = JSON.parse(new TextDecoder().decode(entries.get('meta.json')));
  assert.deepEqual(meta.client_meta.thumbnail_size, { width: 1, height: 1 });

  // Strip figclone.json to force pure Kiwi binary decoding
  const stripped = [];
  for (const [k, v] of entries.entries()) {
    if (k !== 'figclone.json') stripped.push({ name: k, data: v });
  }
  const pureZip = await buildZipArchive(stripped);
  const parsed = await parseFigmaFile(pureZip, 'pure.fig');
  assert.equal(parsed.format, 'fig-zip');
  assert.equal(parsed.warnings.length, 0);

  const pf = parsed.document.pages[0].children[0];
  assert.equal(pf.flipX, true);
  assert.equal(pf.rotation, 0);
  assert.equal(pf.itemSpacing, -4);
  assert.equal(pf.effects[0].type, 'BACKGROUND_BLUR');
  assert.ok(Math.abs(pf.fills[0].gradientHandlePositions[0].x - 0.5) < 1e-4);
  assert.ok(Math.abs(pf.fills[0].gradientHandlePositions[0].y - 0) < 1e-4);
  assert.ok(Math.abs(pf.fills[0].gradientHandlePositions[1].x - 0.5) < 1e-4);
  assert.ok(Math.abs(pf.fills[0].gradientHandlePositions[1].y - 1) < 1e-4);

  const pText = pf.children[0];
  assert.equal(pText.fontWeight, 600);
  assert.match(pText.fontFamily, /^"Source Sans 3", /);

  const pVec = pf.children[1];
  assert.equal(pVec.paths.length, 1);
  assert.equal(pVec.paths[0].closed, true);
  assert.equal(pVec.paths[0].points.length, 3);

  const pHiddenImg = pf.children[2];
  assert.equal(pHiddenImg.type, 'RECTANGLE');
  assert.equal(pHiddenImg.fills[0].visible, false);
  assert.ok(Math.abs(pHiddenImg.fills[0].opacity - 0.2) < 1e-4);
  assert.equal(pHiddenImg.fills[0].imageDataUrl, null);
  assert.ok(pHiddenImg.fills[0].imageHash);

  const pHeroImg = pf.children[3];
  assert.equal(pHeroImg.type, 'IMAGE');
  assert.equal(pHeroImg.imageDataUrl, null);
  assert.ok(pHeroImg.imageHash);
  assert.equal(resolveImageDataUrl(parsed.document, pHeroImg), pngDataUrl);

  // Also test external Kiwi with SYMBOL + INSTANCE + symbolOverrides + Internal Only Canvas + reversed VectorNetwork
  const G = (s, l) => ({ sessionID: s, localID: l });
  const vnetBuf = Buffer.alloc(12 + 4 * 12 + 4 * 28);
  vnetBuf.writeUInt32LE(4, 0);
  vnetBuf.writeUInt32LE(4, 4);
  const verts = [
    [0, 0],
    [100, 0],
    [100, 100],
    [0, 100],
  ];
  verts.forEach(([x, y], idx) => {
    vnetBuf.writeFloatLE(x, 12 + idx * 12 + 4);
    vnetBuf.writeFloatLE(y, 12 + idx * 12 + 8);
  });
  const segs = [
    [0, 1],
    [2, 1], // reversed!
    [2, 3],
    [3, 0],
  ];
  segs.forEach(([sv, ev], idx) => {
    vnetBuf.writeUInt32LE(sv, 12 + 48 + idx * 28 + 4);
    vnetBuf.writeUInt32LE(ev, 12 + 48 + idx * 28 + 16);
  });

  const extMsg = {
    type: 'NODE_CHANGES',
    sessionID: 1,
    ackID: 0,
    blobs: [{ bytes: new Uint8Array(vnetBuf) }],
    nodeChanges: [
      { guid: G(0, 0), type: 'DOCUMENT', name: 'Ext', phase: 'CREATED' },
      {
        guid: G(0, 1),
        type: 'CANVAS',
        name: 'Page 1',
        phase: 'CREATED',
        parentIndex: { guid: G(0, 0), position: '!' },
      },
      {
        guid: G(0, 2),
        type: 'CANVAS',
        name: 'Internal Only Canvas',
        internalOnly: true,
        phase: 'CREATED',
        parentIndex: { guid: G(0, 0), position: '~' },
      },
      {
        guid: G(1, 10),
        type: 'SYMBOL',
        name: 'BtnSym',
        phase: 'CREATED',
        parentIndex: { guid: G(0, 2), position: '01' },
        size: { x: 100, y: 40 },
        transform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 },
      },
      {
        guid: G(1, 11),
        type: 'TEXT',
        name: 'BtnLabel',
        phase: 'CREATED',
        parentIndex: { guid: G(1, 10), position: '01' },
        size: { x: 80, y: 20 },
        transform: { m00: 1, m01: 0, m02: 10, m10: 0, m11: 1, m12: 10 },
        textData: { characters: 'Default' },
      },
      {
        guid: G(1, 12),
        type: 'INSTANCE',
        name: 'BtnInst',
        phase: 'CREATED',
        parentIndex: { guid: G(0, 1), position: '01' },
        size: { x: 100, y: 40 },
        transform: { m00: 1, m01: 0, m02: 20, m10: 0, m11: 1, m12: 20 },
        symbolData: {
          symbolID: G(1, 10),
          symbolOverrides: [
            {
              guidPath: { guids: [G(1, 11)] },
              textData: { characters: 'Buy Now' },
            },
          ],
        },
      },
      {
        guid: G(1, 13),
        type: 'VECTOR',
        name: 'RevSquare',
        phase: 'CREATED',
        parentIndex: { guid: G(0, 1), position: '02' },
        size: { x: 100, y: 100 },
        transform: { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 80 },
        vectorData: { vectorNetworkBlob: 0, normalizedSize: { x: 100, y: 100 } },
      },
    ],
  };

  const sBytes = zlib.deflateRawSync(encodeKiwiSchema(FIGMA_KIWI_SCHEMA));
  const mBytes = zlib.deflateRawSync(encodeKiwiMessage(FIGMA_KIWI_SCHEMA, 'Message', extMsg));
  const rawKiwi = new Uint8Array(12 + 4 + sBytes.length + 4 + mBytes.length);
  rawKiwi.set(new TextEncoder().encode('fig-kiwi'), 0);
  const rdv = new DataView(rawKiwi.buffer);
  rdv.setUint32(8, 15, true);
  rdv.setUint32(12, sBytes.length, true);
  rawKiwi.set(sBytes, 16);
  rdv.setUint32(16 + sBytes.length, mBytes.length, true);
  rawKiwi.set(mBytes, 20 + sBytes.length);

  const extParsed = await parseFigmaFile(rawKiwi, 'ext.fig');
  assert.equal(extParsed.document.pages.length, 1);
  assert.equal(extParsed.document.pages[0].name, 'Page 1');
  const inst = extParsed.document.pages[0].children[0];
  assert.equal(inst.children.length, 1);
  assert.equal(inst.children[0].characters, 'Buy Now');
  const revVec = extParsed.document.pages[0].children[1];
  assert.equal(revVec.paths.length, 1);
  assert.equal(revVec.paths[0].closed, true);
  assert.equal(revVec.paths[0].points.length, 4);
});

test('figCodec.js: rejects invalid zstd/corrupt .fig and invalid sidecar falls back to canvas.fig', async () => {
  // Invalid zstd bytes must throw an informative Error (not return empty document)
  const badZstd = new Uint8Array(12 + 8 + 16);
  badZstd.set(new TextEncoder().encode('fig-kiwi'), 0);
  const dv = new DataView(badZstd.buffer);
  dv.setUint32(8, 25, true);
  dv.setUint32(12, 8, true);
  badZstd.set([0x28, 0xb5, 0x2f, 0xfd, 0xde, 0xad, 0xbe, 0xef], 16);
  dv.setUint32(24, 8, true);
  badZstd.set([0x28, 0xb5, 0x2f, 0xfd, 0xca, 0xfe, 0xba, 0xbe], 28);

  await assert.rejects(() => parseFigmaFile(badZstd, 'broken-zstd.fig'), /zstd|Zstandard/i);

  // Invalid figclone.json sidecar falls back cleanly to valid canvas.fig
  const doc = createEmptyDocument('Fallback Target');
  doc.pages[0].children.push(createDefaultNode('RECTANGLE', { name: 'RealCanvasNode' }));
  const validZip = await exportToFigArchive(doc);
  const { entries } = await parseZipArchive(validZip);
  const modified = [];
  for (const [k, v] of entries.entries()) {
    if (k === 'figclone.json') {
      modified.push({ name: k, data: new TextEncoder().encode('{"notPages":true}') });
    } else {
      modified.push({ name: k, data: v });
    }
  }
  const zipWithBadSidecar = await buildZipArchive(modified);
  const parsed = await parseFigmaFile(zipWithBadSidecar, 'bad-sidecar.fig');
  assert.ok(parsed.warnings.some((w) => /sidecar/i.test(w)));
  assert.equal(parsed.document.pages[0].children[0].name, 'RealCanvasNode');
});

test('figCodec.js: JSON and Figma REST API import (align, constraints, positioning, image dedup)', async () => {
  const doc = createStarterDocument('design-system');
  const parsedNative = await parseFigmaFile(exportToJson(doc), 'ds.json');
  assert.equal(parsedNative.format, 'json');
  assert.equal(parsedNative.document.name, 'Design System');

  const restApiPayload = {
    name: 'REST File',
    images: { img_abc: 'data:image/png;base64,iVBORw0KGgo=' },
    document: {
      id: '0:0',
      type: 'DOCUMENT',
      children: [
        {
          id: '0:1',
          name: 'Landing',
          type: 'CANVAS',
          children: [
            {
              id: '1:2',
              name: 'AutoFrame',
              type: 'FRAME',
              size: { x: 300, y: 120 },
              relativeTransform: [
                [1, 0, 50],
                [0, 1, 60],
              ],
              layoutMode: 'HORIZONTAL',
              itemSpacing: -8,
              primaryAxisAlignItems: 'SPACE_BETWEEN',
              counterAxisAlignItems: 'CENTER',
              constraints: { horizontal: 'RIGHT', vertical: 'TOP_BOTTOM' },
              children: [
                {
                  id: '1:3',
                  name: 'Badge',
                  type: 'RECTANGLE',
                  layoutPositioning: 'ABSOLUTE',
                  size: { x: 40, y: 40 },
                  relativeTransform: [
                    [1, 0, 10],
                    [0, 1, 10],
                  ],
                  fills: [{ type: 'IMAGE', imageRef: 'img_abc' }],
                },
              ],
            },
          ],
        },
      ],
    },
  };

  const parsedRest = await parseFigmaFile(JSON.stringify(restApiPayload), 'rest.json');
  const af = parsedRest.document.pages[0].children[0];
  assert.equal(af.itemSpacing, -8);
  assert.equal(af.primaryAxisAlignItems, 'SPACE_BETWEEN');
  assert.equal(af.counterAxisAlignItems, 'CENTER');
  assert.deepEqual(af.constraints, { horizontal: 'MAX', vertical: 'STRETCH' });
  assert.equal(af.children[0].layoutPositioning, 'ABSOLUTE');
  assert.equal(af.children[0].fills[0].imageDataUrl, null);
  assert.equal(
    resolveImageDataUrl(parsedRest.document, af.children[0].fills[0]),
    'data:image/png;base64,iVBORw0KGgo='
  );
});

test('figCodec.js: SVG import/export fidelity (lines, currentColor, CSS, userSpaceOnUse, tspans, DoS caps)', async () => {
  const svgInput = `
    <svg xmlns="http://www.w3.org/2000/svg" width="240" height="240" viewBox="0 0 24 24" color="#0D99FF">
      <style>.cls-red { fill: #EF4444; }</style>
      <defs>
        <linearGradient id="uGrad" x1="0" y1="0" x2="20" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#0D99FF"/>
          <stop offset="100%" stop-color="#6366F1"/>
        </linearGradient>
      </defs>
      <rect class="cls-red" x="2" y="2" width="10" height="10" stroke="currentColor" stroke-width="2"/>
      <rect x="0" y="0" width="20" height="10" fill="url(#uGrad)"/>
      <line x1="10" y1="0" x2="10" y2="10" stroke="#000" stroke-width="1"/>
      <text x="2" y="18" font-size="4" fill="#111">&#x110000; Hi</text>
    </svg>
  `;

  const parsed = await parseFigmaFile(svgInput, 'icon.svg');
  const nodes = parsed.document.pages[0].children;
  const r1 = nodes[0];
  assert.equal(rgbaToHex(r1.fills[0].color), '#EF4444');
  assert.equal(rgbaToHex(r1.strokes[0].color), '#0D99FF');
  assert.equal(r1.strokes[0].weight, 20); // scaled 10x from viewBox 24 -> 240!

  const r2 = nodes[1];
  assert.equal(r2.fills[0].type, 'GRADIENT_LINEAR');
  assert.deepEqual(
    r2.fills[0].gradientHandlePositions.slice(0, 2),
    [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ]
  );

  // Vertical line (10,0)->(10,10) scaled 10x -> (100,0)->(100,100)
  const vLine = nodes[2];
  const lb = getSelectionBounds(parsed.document.pages[0], [vLine.id]);
  assert.ok(Math.abs(lb.x - 100) < 1e-4);
  assert.ok(Math.abs(lb.y - 0) < 1e-4);
  assert.ok(lb.width < 1e-4);
  assert.ok(Math.abs(lb.height - 100) < 1e-4);

  // Out-of-range entity replaced safely instead of throwing
  assert.ok(nodes[3].characters.includes('\uFFFD'));

  // DoS safety: nested <g> and huge malformed comments finish in < 50ms
  const t0 = performance.now();
  await importSvgString('<svg>' + '<g transform="scale(1.01)">'.repeat(25) + '<rect width="1" height="1"/>' + '</g>'.repeat(25) + '</svg>');
  await importSvgString('<svg>' + '<!--'.repeat(10000));
  assert.ok(performance.now() - t0 < 200);

  // Export SVG: Auto Layout, wrapped text opacity, image fills, deduplicated nodeIds, empty on missing nodeIds
  const docExp = createEmptyDocument('SVG Export');
  docExp.images.h1 = 'data:image/png;base64,AAAA';
  const f = createDefaultNode('FRAME', {
    x: 0,
    y: 0,
    width: 300,
    height: 100,
    layoutMode: 'HORIZONTAL',
    itemSpacing: 15,
    children: [
      createDefaultNode('RECTANGLE', { width: 30, height: 30 }),
      createDefaultNode('RECTANGLE', { width: 40, height: 30 }),
    ],
  });
  const txt = createDefaultNode('TEXT', {
    x: 0,
    y: 120,
    width: 80,
    height: 60,
    characters: 'alpha beta gamma delta epsilon',
    fontSize: 16,
    fills: [makeSolidPaint('#000000', 0.4)],
  });
  const imgBox = createDefaultNode('RECTANGLE', {
    x: 100,
    y: 120,
    width: 50,
    height: 50,
    fills: [{ type: 'IMAGE', visible: true, opacity: 1, imageHash: 'h1' }],
  });
  docExp.pages[0].children.push(f, txt, imgBox);

  const svgOut = exportToSvg(docExp);
  assert.match(svgOut, /translate\(45, 0\)/); // 30 + 15 spacing
  assert.match(svgOut, /<tspan[^>]*>alpha/);
  assert.match(svgOut, /<text[^>]*fill-opacity="0\.4"/);
  assert.match(svgOut, /<image href="data:image\/png;base64,AAAA"/);

  // Selecting both ancestor and child must not duplicate child; nonexistent IDs return empty 1x1 SVG
  const dedupSvg = exportToSvg(docExp, docExp.currentPageId, [f.id, f.children[0].id]);
  assert.equal((dedupSvg.match(/translate\(45, 0\)/g) || []).length, 1);

  const missingSvg = exportToSvg(docExp, docExp.currentPageId, ['does_not_exist']);
  assert.match(missingSvg, /width="1" height="1"/);
  assert.doesNotMatch(missingSvg, /alpha/);
});

test('figCodec.js: Web Streams CompressionStream/DecompressionStream compatibility', async () => {
  assert.equal(typeof CompressionStream, 'function');
  assert.equal(typeof DecompressionStream, 'function');

  const input = new TextEncoder().encode('Web stream deflate-raw compatibility check '.repeat(10));
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  await writer.write(input);
  await writer.close();
  const compressed = new Uint8Array(await new Response(cs.readable).arrayBuffer());

  const ds = new DecompressionStream('deflate-raw');
  const dWriter = ds.writable.getWriter();
  await dWriter.write(compressed);
  await dWriter.close();
  const decompressed = new Uint8Array(await new Response(ds.readable).arrayBuffer());
  assert.deepEqual(decompressed, input);
});

test('figCodec.js: decodes valid zstd-compressed fig-kiwi chunks in Node 24 and starter pure Kiwi round-trips', async () => {
  const zlib = await import('node:zlib');
  const doc = createEmptyDocument('Zstd Valid');
  doc.pages[0].children.push(
    createDefaultNode('RECTANGLE', {
      name: 'ZstdRect',
      x: 15,
      y: 25,
      width: 140,
      height: 90,
      fills: [makeSolidPaint('#10B981')],
    })
  );

  const figZip = await exportToFigArchive(doc);
  const { entries } = await parseZipArchive(figZip);
  const origCanvas = entries.get('canvas.fig');
  const dv = new DataView(origCanvas.buffer, origCanvas.byteOffset, origCanvas.byteLength);
  const len0 = dv.getUint32(12, true);
  const chunk0Raw = zlib.inflateRawSync(origCanvas.subarray(16, 16 + len0));
  const len1 = dv.getUint32(16 + len0, true);
  const chunk1Raw = zlib.inflateRawSync(origCanvas.subarray(20 + len0, 20 + len0 + len1));

  const zstd0 = new Uint8Array(zlib.zstdCompressSync(chunk0Raw));
  const zstd1 = new Uint8Array(zlib.zstdCompressSync(chunk1Raw));

  const zstdFig = new Uint8Array(12 + 4 + zstd0.length + 4 + zstd1.length);
  zstdFig.set(new TextEncoder().encode('fig-kiwi'), 0);
  const zdv = new DataView(zstdFig.buffer);
  zdv.setUint32(8, 78, true);
  zdv.setUint32(12, zstd0.length, true);
  zstdFig.set(zstd0, 16);
  zdv.setUint32(16 + zstd0.length, zstd1.length, true);
  zstdFig.set(zstd1, 20 + zstd0.length);

  const parsed = await parseFigmaFile(zstdFig, 'zstd-valid.fig');
  assert.equal(parsed.format, 'fig-kiwi');
  assert.deepEqual(parsed.warnings, []);
  assert.equal(parsed.document.pages[0].children[0].name, 'ZstdRect');
  assert.equal(parsed.document.pages[0].children[0].x, 15);

  for (const tpl of ['mobile-app', 'dashboard', 'design-system']) {
    const sdoc = createStarterDocument(tpl);
    const szip = await exportToFigArchive(sdoc);
    const { entries: se } = await parseZipArchive(szip);
    const noSidecar = [];
    for (const [k, v] of se.entries()) {
      if (k !== 'figclone.json') noSidecar.push({ name: k, data: v });
    }
    const spure = await parseFigmaFile(await buildZipArchive(noSidecar), `${tpl}.fig`);
    assert.deepEqual(spure.warnings, []);
    assert.equal(
      flattenVisibleNodes(spure.document.pages[0]).length,
      flattenVisibleNodes(sdoc.pages[0]).length
    );
  }
});

test('schema.js + figCodec.js: composed parent flipX/flipY transforms, worldToLocalTransform, and flipped SVG export', () => {
  const doc = createEmptyDocument('Flip Test');
  const page = doc.pages[0];

  const child = createDefaultNode('RECTANGLE', {
    name: 'ChildBox',
    x: 0,
    y: 0,
    width: 20,
    height: 20,
  });
  const frame = createDefaultNode('FRAME', {
    name: 'FlippedFrame',
    x: 100,
    y: 0,
    width: 300,
    height: 100,
    flipX: true,
    children: [child],
  });
  page.children.push(frame);

  // 20px child at local x=0 inside a horizontally flipped 300px frame at x=100 -> world x=380
  const wb = getNodeWorldBounds(page, child.id);
  assert.equal(wb.x, 380);
  assert.equal(wb.y, 0);
  assert.equal(wb.flipX, true);
  assert.equal(wb.flipY, false);

  const wt = getNodeWorldTransform(page, child.id);
  assert.equal(wt.aabb.x, 380);
  assert.equal(wt.aabb.y, 0);

  const sb = getSelectionBounds(page, [child.id]);
  assert.deepEqual(sb, { x: 380, y: 0, width: 20, height: 20 });

  const flat = flattenVisibleNodes(page);
  const flatChild = flat.find((f) => f.node.id === child.id);
  assert.equal(flatChild.worldX, 380);
  assert.equal(flatChild.worldFlipX, true);

  // Inverse transform round-trips world back to local (0, 0, flipX=false) and maps hit-test point (390, 10) -> (10, 10)
  const localBack = worldToLocalTransform(page, frame.id, 380, 0, 0, 20, 20, true, false);
  assert.ok(Math.abs(localBack.x) < 1e-6);
  assert.ok(Math.abs(localBack.y) < 1e-6);
  assert.equal(localBack.flipX, false);

  const hitPt = worldToLocalTransform(page, frame.id, 390, 10);
  assert.ok(Math.abs(hitPt.x - 10) < 1e-6);
  assert.ok(Math.abs(hitPt.y - 10) < 1e-6);

  // Also test combined rotation (90deg) + flipY on parent
  const rotFlipFrame = createDefaultNode('FRAME', {
    x: 50,
    y: 50,
    width: 200,
    height: 100,
    rotation: 90,
    flipY: true,
    children: [createDefaultNode('RECTANGLE', { x: 10, y: 20, width: 40, height: 20 })],
  });
  page.children.push(rotFlipFrame);
  const rc = rotFlipFrame.children[0];
  const rcWt = getNodeWorldTransform(page, rc.id);
  const rcLocal = worldToLocalTransform(
    page,
    rotFlipFrame.id,
    rcWt.x,
    rcWt.y,
    rcWt.rotation,
    rc.width,
    rc.height,
    rcWt.flipX,
    rcWt.flipY
  );
  assert.ok(Math.abs(rcLocal.x - 10) < 1e-5);
  assert.ok(Math.abs(rcLocal.y - 20) < 1e-5);
  assert.ok(Math.abs(rcLocal.rotation) < 1e-4);

  const svgSel = exportToSvg(doc, page.id, [child.id]);
  assert.match(svgSel, /scale\(-1, 1\)/);
});

test('figCodec.js: rejects exponential nested component instance bombs cleanly', async () => {
  const zlib = await import('node:zlib');
  const G = (s, l) => ({ sessionID: s, localID: l });
  const levels = 6;
  const nodeChanges = [
    { guid: G(0, 0), type: 'DOCUMENT', phase: 'CREATED' },
    {
      guid: G(0, 1),
      type: 'CANVAS',
      name: 'P',
      phase: 'CREATED',
      parentIndex: { guid: G(0, 0), position: '!' },
    },
  ];
  let id = 100;
  for (let i = 0; i < levels; i += 1) {
    nodeChanges.push({
      guid: G(2, i),
      type: 'SYMBOL',
      name: 's' + i,
      phase: 'CREATED',
      parentIndex: { guid: G(0, 1), position: String(i) },
      size: { x: 10, y: 10 },
    });
    for (let k = 0; k < 10; k += 1) {
      nodeChanges.push(
        i + 1 < levels
          ? {
              guid: G(3, id++),
              type: 'INSTANCE',
              phase: 'CREATED',
              parentIndex: { guid: G(2, i), position: String(k) },
              size: { x: 10, y: 10 },
              symbolData: { symbolID: G(2, i + 1) },
            }
          : {
              guid: G(3, id++),
              type: 'RECTANGLE',
              phase: 'CREATED',
              parentIndex: { guid: G(2, i), position: String(k) },
              size: { x: 10, y: 10 },
            }
      );
    }
  }

  const s = zlib.deflateRawSync(encodeKiwiSchema(FIGMA_KIWI_SCHEMA));
  const m = zlib.deflateRawSync(
    encodeKiwiMessage(FIGMA_KIWI_SCHEMA, 'Message', {
      type: 'NODE_CHANGES',
      nodeChanges,
    })
  );
  const h = Buffer.alloc(12);
  h.write('fig-kiwi', 0, 'latin1');
  const l = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const bombBytes = new Uint8Array(Buffer.concat([h, l(s.length), s, l(m.length), m]));

  await assert.rejects(
    () => parseFigmaFile(bombBytes, 'inst-bomb.fig'),
    /maximum expanded node limit/i
  );
});
