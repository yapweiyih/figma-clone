import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  createEmptyDocument,
  createStarterDocument,
  normalizeDocument,
  generateId,
} from './src/model/schema.js';
import {
  parseFigmaFile,
  exportToFigArchive,
  exportToJson,
  exportToSvg,
} from './src/io/figCodec.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PUBLIC_DIR = path.resolve(__dirname, 'public');
const SRC_DIR = path.resolve(__dirname, 'src');
const DEFAULT_DATA_DIR = path.resolve(__dirname, 'data', 'files');
const MAX_BODY_BYTES = 64 * 1024 * 1024; // 64 MiB

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'",
};

const FAVICON_SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#2563EB"/><path d="M9 10H23M9 22H23M11 7V25M21 7V25" stroke="#FFFFFF" stroke-width="2.4" stroke-linecap="round"/><rect x="13" y="12" width="6" height="8" rx="1" fill="#FFFFFF" fill-opacity="0.9"/></svg>',
  'utf8'
);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, statusCode, message, extra = {}, extraHeaders = {}) {
  sendJson(res, statusCode, { error: message, ...extra }, extraHeaders);
}

function isValidFileId(id) {
  return (
    typeof id === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
    id !== '__proto__' &&
    id !== 'constructor' &&
    id !== 'prototype'
  );
}

function safeHeaderFilename(name, fallback = 'untitled') {
  const cleaned = String(name || fallback)
    .replace(/[^a-zA-Z0-9._ -]+/g, '_')
    .trim()
    .replace(/\s+/g, '_');
  return cleaned || fallback;
}

function decodeHeaderFilename(raw) {
  if (!raw) return '';
  const str = String(raw).trim();
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

const CLOUD_RUN_HOST_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:run\.app|cloud\.run)$/;

function normalizeHostname(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function parseAllowedHosts(raw) {
  if (!raw) return new Set();
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  return new Set(list.map(normalizeHostname).filter(Boolean));
}

function isLoopbackHostname(hostname) {
  const h = normalizeHostname(hostname);
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function isLocalHostname(hostname) {
  const h = normalizeHostname(hostname);
  if (isLoopbackHostname(h)) return true;
  const envHost = normalizeHostname(process.env.HOST);
  const nonWildcardEnvHost =
    envHost && envHost !== '0.0.0.0' && envHost !== '::' ? envHost : '';
  return Boolean(nonWildcardEnvHost && h === nonWildcardEnvHost);
}

function isAllowedHostname(hostname, { trustCloudRun = false, allowedHosts = new Set() } = {}) {
  const h = normalizeHostname(hostname);
  if (!h) return false;
  if (isLocalHostname(h)) return true;
  if (allowedHosts.has(h)) return true;
  if (trustCloudRun && CLOUD_RUN_HOST_RE.test(h)) return true;
  return false;
}

function checkHostAndOrigin(req, method, hostOpts = {}) {
  const hostHeader = req.headers.host;
  let parsedHost = null;
  if (hostHeader) {
    try {
      parsedHost = new URL(`http://${hostHeader}`);
      if (
        parsedHost.username ||
        parsedHost.password ||
        parsedHost.pathname !== '/' ||
        parsedHost.search ||
        parsedHost.hash
      ) {
        return { ok: false, status: 400, message: 'Malformed Host header' };
      }
      if (!isAllowedHostname(parsedHost.hostname, hostOpts)) {
        return { ok: false, status: 403, message: 'Forbidden host' };
      }
    } catch {
      return { ok: false, status: 400, message: 'Malformed Host header' };
    }
  }

  if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
    const fetchSite = String(req.headers['sec-fetch-site'] || '')
      .trim()
      .toLowerCase();
    if (fetchSite === 'cross-site') {
      return { ok: false, status: 403, message: 'Cross-site requests are forbidden' };
    }

    const originHeader = req.headers.origin;
    if (originHeader) {
      try {
        const originUrl = new URL(originHeader);
        if (!isAllowedHostname(originUrl.hostname, hostOpts)) {
          return { ok: false, status: 403, message: 'Cross-origin request forbidden' };
        }
        if (parsedHost) {
          // Local developer proxies (e.g. `gcloud run services proxy`) preserve
          // the browser's loopback HTTP Origin while rewriting Host to *.run.app.
          // Allow only when Fetch Metadata explicitly proves same-origin and Origin is canonical.
          const isCloudRunLoopbackProxy = Boolean(
            hostOpts.trustCloudRun &&
              CLOUD_RUN_HOST_RE.test(parsedHost.hostname) &&
              (parsedHost.port === '' || parsedHost.port === '443') &&
              fetchSite === 'same-origin' &&
              originUrl.protocol === 'http:' &&
              isLoopbackHostname(originUrl.hostname) &&
              originHeader.trim().toLowerCase() === originUrl.origin &&
              originUrl.port !== '0'
          );
          if (!isCloudRunLoopbackProxy) {
            const bothLocal =
              isLocalHostname(originUrl.hostname) && isLocalHostname(parsedHost.hostname);
            const sameHost =
              originUrl.hostname.toLowerCase() === parsedHost.hostname.toLowerCase();
            if (!bothLocal && !sameHost) {
              return { ok: false, status: 403, message: 'Cross-origin host mismatch' };
            }
            if (originUrl.port !== parsedHost.port) {
              return { ok: false, status: 403, message: 'Cross-origin port mismatch' };
            }
          }
        }
      } catch {
        return { ok: false, status: 403, message: 'Invalid Origin header' };
      }
    }
  }

  return { ok: true };
}

function isJsonContentType(req) {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  return ct.includes('application/json') || ct.includes('+json');
}

async function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  const declaredLen = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    const err = new Error('Payload too large');
    err.statusCode = 413;
    err.drain = true;
    throw err;
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        req.resume(); // Drain incoming stream instead of ECONNRESET
        const err = new Error('Payload too large');
        err.statusCode = 413;
        err.drain = true;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function readJsonBody(req) {
  const buf = await readRawBody(req);
  if (buf.length === 0) return {};
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('Expected JSON object body');
      err.statusCode = 400;
      throw err;
    }
    return parsed;
  } catch (err) {
    if (err.statusCode) throw err;
    const parseErr = new Error('Invalid JSON body');
    parseErr.statusCode = 400;
    throw parseErr;
  }
}

function countNodesInList(nodes) {
  if (!Array.isArray(nodes)) return 0;
  let total = 0;
  for (const node of nodes) {
    total += 1;
    if (Array.isArray(node.children) && node.children.length > 0) {
      total += countNodesInList(node.children);
    }
  }
  return total;
}

function summarizeDocument(doc) {
  const pages = Array.isArray(doc.pages) ? doc.pages : [];
  const previewPage =
    pages.find((p) => p.id === doc.currentPageId) || pages[0] || null;
  let nodeCount = 0;
  for (const p of pages) {
    nodeCount += countNodesInList(p.children);
  }
  return {
    id: doc.id,
    name: doc.name,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    revision: Number(doc.revision) || 1,
    currentPageId: doc.currentPageId,
    pageCount: pages.length,
    nodeCount,
    previewPage,
    images: doc.images || {},
  };
}

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

async function getOrCreateStoreId(dataDir) {
  const idPath = path.join(dataDir, '.openfig-store-id');
  const readNonEmpty = async () => {
    try {
      const existing = (await fs.readFile(idPath, 'utf8')).trim();
      return existing || null;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  };

  const firstRead = await readNonEmpty();
  if (firstRead) return firstRead;

  await ensureDir(dataDir);
  const generated = crypto.randomUUID();
  const tmpPath = `${idPath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, generated, 'utf8');
    await fs.link(tmpPath, idPath);
    await fs.unlink(tmpPath).catch(() => {});
    return generated;
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    if (
      err.code === 'ENOTSUP' ||
      err.code === 'EOPNOTSUPP' ||
      err.code === 'ENOSYS' ||
      err.code === 'EXDEV' ||
      err.code === 'EPERM'
    ) {
      try {
        await fs.writeFile(idPath, generated, { encoding: 'utf8', flag: 'wx' });
        return generated;
      } catch (wxErr) {
        if (wxErr.code !== 'EEXIST') throw wxErr;
      }
    } else if (err.code !== 'EEXIST') {
      throw err;
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const existing = await readNonEmpty();
      if (existing) return existing;
      await new Promise((r) => setTimeout(r, 10));
    }
    await fs.writeFile(tmpPath, generated, 'utf8');
    await fs.rename(tmpPath, idPath);
    return generated;
  }
}

function getDocPath(dataDir, id) {
  if (!isValidFileId(id)) {
    const err = new Error('Invalid file id');
    err.statusCode = 400;
    throw err;
  }
  const resolvedBase = path.resolve(dataDir);
  const target = path.resolve(resolvedBase, `${id}.json`);
  if (target !== path.join(resolvedBase, `${id}.json`)) {
    const err = new Error('Invalid file path');
    err.statusCode = 400;
    throw err;
  }
  return target;
}

async function loadDocument(dataDir, id) {
  const filePath = getDocPath(dataDir, id);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const normalized = normalizeDocument(parsed);
    normalized.revision = Math.max(1, Math.floor(Number(parsed.revision) || 1));
    if (typeof parsed.lineage === 'string' && parsed.lineage) {
      normalized.lineage = parsed.lineage;
    }
    return normalized;
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function saveDocument(dataDir, doc, revision = 1, lineage = undefined) {
  await ensureDir(dataDir);
  const normalized = normalizeDocument(doc);
  normalized.revision = Math.max(1, Math.floor(Number(revision) || 1));
  const resolvedLineage =
    typeof lineage === 'string' && lineage
      ? lineage
      : typeof doc?.lineage === 'string' && doc.lineage
      ? doc.lineage
      : crypto.randomUUID();
  normalized.lineage = resolvedLineage;
  const filePath = getDocPath(dataDir, normalized.id);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, JSON.stringify(normalized, null, 2), 'utf8');
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  return normalized;
}

async function listDocuments(dataDir) {
  try {
    const entries = await fs.readdir(dataDir, { withFileTypes: true });
    const docs = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dataDir, entry.name);
      try {
        const raw = await fs.readFile(fullPath, 'utf8');
        const parsed = JSON.parse(raw);
        const doc = normalizeDocument(parsed);
        doc.revision = Math.max(1, Math.floor(Number(parsed.revision) || 1));
        docs.push(summarizeDocument(doc));
      } catch {
        // Ignore corrupted or non-document JSON files
      }
    }
    docs.sort((a, b) => {
      const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
      const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
      return tb - ta;
    });
    return docs;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

async function serveStaticFile(res, baseDir, relPath) {
  const normalizedRel = path.posix.normalize(relPath).replace(/^\/+/, '');
  if (
    normalizedRel.includes('..') ||
    normalizedRel.includes('\0') ||
    normalizedRel.split('/').some((seg) => seg.startsWith('.'))
  ) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  const resolvedBase = await fs.realpath(baseDir).catch(() => path.resolve(baseDir));
  const candidate = path.resolve(resolvedBase, normalizedRel || 'index.html');
  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    sendError(res, 403, 'Forbidden');
    return;
  }

  try {
    const realTarget = await fs.realpath(candidate);
    if (realTarget !== resolvedBase && !realTarget.startsWith(resolvedBase + path.sep)) {
      sendError(res, 403, 'Forbidden');
      return;
    }
    const stat = await fs.stat(realTarget);
    if (!stat.isFile()) {
      sendError(res, 404, 'Not found');
      return;
    }
    const ext = path.extname(realTarget).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const data = await fs.readFile(realTarget);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') {
      sendError(res, 404, 'Not found');
      return;
    }
    sendError(res, 500, 'Failed to read static asset');
  }
}

export function createAppServer({
  dataDir = DEFAULT_DATA_DIR,
  trustCloudRun = Boolean(process.env.K_SERVICE),
  allowedHosts = process.env.ALLOWED_HOSTS,
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const hostOpts = {
    trustCloudRun: Boolean(trustCloudRun),
    allowedHosts: parseAllowedHosts(allowedHosts),
  };
  const fileLocks = new Map();
  let storeIdPromise = null;

  function resolveStoreId() {
    if (!storeIdPromise) {
      storeIdPromise = getOrCreateStoreId(resolvedDataDir).catch((err) => {
        storeIdPromise = null;
        throw err;
      });
    }
    return storeIdPromise;
  }

  function withFileLock(id, fn) {
    const key = String(id);
    const prev = fileLocks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.finally(() => {
      if (fileLocks.get(key) === tracked) {
        fileLocks.delete(key);
      }
    });
    fileLocks.set(key, tracked);
    return next;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      const originCheck = checkHostAndOrigin(req, method, hostOpts);
      if (!originCheck.ok) {
        req.resume();
        sendError(res, originCheck.status, originCheck.message);
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        sendError(res, 400, 'Malformed URL path');
        return;
      }

      if (pathname.includes('\0')) {
        sendError(res, 400, 'Invalid path');
        return;
      }

      const storeId = pathname.startsWith('/api/') ? await resolveStoreId() : null;
      const storeHeaders = storeId ? { 'X-OpenFig-Store-Id': storeId } : {};

      // REST API routes
      if (pathname === '/api/health' && method === 'GET') {
        sendJson(res, 200, { ok: true }, storeHeaders);
        return;
      }

      if (pathname === '/api/files' && method === 'GET') {
        const files = await listDocuments(resolvedDataDir);
        sendJson(res, 200, { files }, storeHeaders);
        return;
      }

      if (pathname === '/api/files' && method === 'POST') {
        if (!isJsonContentType(req)) {
          sendError(res, 415, 'Content-Type must be application/json', {}, storeHeaders);
          return;
        }
        const body = await readJsonBody(req);
        const now = new Date().toISOString();
        let doc;
        let explicitId = null;

        if (body.document !== undefined) {
          if (!body.document || typeof body.document !== 'object' || Array.isArray(body.document)) {
            sendError(res, 400, 'Invalid document payload', {}, storeHeaders);
            return;
          }
          if (body.document.id !== undefined) {
            if (!isValidFileId(body.document.id)) {
              sendError(res, 400, 'Invalid document id', {}, storeHeaders);
              return;
            }
            explicitId = body.document.id;
          }
          doc = normalizeDocument(body.document);
          if (explicitId) doc.id = explicitId;
          doc.createdAt = doc.createdAt || now;
          doc.updatedAt = now;
        } else if (body.templateId) {
          doc = createStarterDocument(body.templateId);
          if (body.name && typeof body.name === 'string') {
            doc.name = body.name.trim() || doc.name;
          }
        } else {
          const name =
            typeof body.name === 'string' && body.name.trim()
              ? body.name.trim()
              : 'Untitled';
          doc = createEmptyDocument(name);
        }

        const result = await withFileLock(doc.id, async () => {
          if (explicitId) {
            const existing = await loadDocument(resolvedDataDir, explicitId);
            if (existing) {
              return {
                conflict: true,
                currentRevision: existing.revision,
                currentLineage: existing.lineage,
              };
            }
          }
          const saved = await saveDocument(resolvedDataDir, doc, 1, crypto.randomUUID());
          return { conflict: false, saved };
        });

        if (result.conflict) {
          sendError(
            res,
            409,
            'File ID already exists',
            {
              currentRevision: result.currentRevision,
              ...(result.currentLineage ? { currentLineage: result.currentLineage } : {}),
            },
            storeHeaders
          );
          return;
        }
        sendJson(res, 201, result.saved, storeHeaders);
        return;
      }

      if (pathname === '/api/import' && method === 'POST') {
        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        let fileName = decodeHeaderFilename(
          req.headers['x-file-name'] || url.searchParams.get('fileName') || ''
        );
        let bytes;

        if (contentType.includes('application/json')) {
          const body = await readJsonBody(req);
          fileName = body.fileName || fileName || 'imported.fig';
          if (typeof body.base64 === 'string') {
            bytes = Buffer.from(body.base64, 'base64');
          } else if (typeof body.text === 'string') {
            bytes = Buffer.from(body.text, 'utf8');
          } else {
            sendError(res, 400, 'Expected base64 or text payload', {}, storeHeaders);
            return;
          }
        } else {
          bytes = await readRawBody(req);
        }

        if (!bytes || bytes.length === 0) {
          sendError(res, 400, 'Empty import payload', {}, storeHeaders);
          return;
        }

        let parsed;
        try {
          parsed = await parseFigmaFile(new Uint8Array(bytes), fileName);
        } catch (err) {
          sendError(res, 400, `Import failed: ${err.message}`, {}, storeHeaders);
          return;
        }

        const now = new Date().toISOString();
        const doc = normalizeDocument(parsed.document);
        doc.id = `doc_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
        doc.createdAt = doc.createdAt || now;
        doc.updatedAt = now;

        const saved = await withFileLock(doc.id, () =>
          saveDocument(resolvedDataDir, doc, 1, crypto.randomUUID())
        );
        sendJson(
          res,
          201,
          {
            document: saved,
            format: parsed.format,
            warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
          },
          storeHeaders
        );
        return;
      }

      const duplicateMatch = pathname.match(/^\/api\/files\/([^/]+)\/duplicate$/);
      if (duplicateMatch && method === 'POST') {
        const id = duplicateMatch[1];
        if (!isValidFileId(id)) {
          sendError(res, 400, 'Invalid file id', {}, storeHeaders);
          return;
        }
        if (req.headers['content-type'] && !isJsonContentType(req)) {
          sendError(res, 415, 'Content-Type must be application/json', {}, storeHeaders);
          return;
        }
        const orig = await loadDocument(resolvedDataDir, id);
        if (!orig) {
          sendError(res, 404, 'File not found', {}, storeHeaders);
          return;
        }
        const body = await readJsonBody(req);
        const now = new Date().toISOString();
        const cloned = normalizeDocument(structuredClone(orig));
        cloned.id = generateId('doc');
        cloned.name =
          typeof body.name === 'string' && body.name.trim()
            ? body.name.trim()
            : `${orig.name} (Copy)`;
        cloned.createdAt = now;
        cloned.updatedAt = now;

        const saved = await withFileLock(cloned.id, () =>
          saveDocument(resolvedDataDir, cloned, 1, crypto.randomUUID())
        );
        sendJson(res, 201, saved, storeHeaders);
        return;
      }

      const exportMatch = pathname.match(/^\/api\/files\/([^/]+)\/export$/);
      if (exportMatch && method === 'GET') {
        const id = exportMatch[1];
        if (!isValidFileId(id)) {
          sendError(res, 400, 'Invalid file id', {}, storeHeaders);
          return;
        }
        const doc = await loadDocument(resolvedDataDir, id);
        if (!doc) {
          sendError(res, 404, 'File not found', {}, storeHeaders);
          return;
        }
        const format = (url.searchParams.get('format') || 'fig').toLowerCase();
        const baseName = safeHeaderFilename(doc.name, 'design');

        if (format === 'fig') {
          const bytes = await exportToFigArchive(doc);
          const buf = Buffer.from(bytes);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/octet-stream',
            'Content-Length': buf.length,
            'Content-Disposition': `attachment; filename="${baseName}.fig"`,
            'Cache-Control': 'no-store',
          });
          res.end(buf);
          return;
        }

        if (format === 'json') {
          const jsonText = exportToJson(doc);
          const buf = Buffer.from(jsonText, 'utf8');
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': buf.length,
            'Content-Disposition': `attachment; filename="${baseName}.json"`,
            'Cache-Control': 'no-store',
          });
          res.end(buf);
          return;
        }

        if (format === 'svg') {
          const pageId = url.searchParams.get('pageId') || doc.currentPageId;
          const nodeIdsRaw = url.searchParams.get('nodeIds');
          const nodeIds = nodeIdsRaw
            ? nodeIdsRaw.split(',').map((s) => s.trim()).filter(Boolean)
            : undefined;
          const svgText = exportToSvg(doc, pageId, nodeIds);
          const buf = Buffer.from(svgText, 'utf8');
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Content-Length': buf.length,
            'Content-Disposition': `attachment; filename="${baseName}.svg"`,
            'Cache-Control': 'no-store',
          });
          res.end(buf);
          return;
        }

        sendError(res, 400, `Unsupported export format: ${format}`, {}, storeHeaders);
        return;
      }

      const fileMatch = pathname.match(/^\/api\/files\/([^/]+)$/);
      if (fileMatch) {
        const id = fileMatch[1];
        if (!isValidFileId(id)) {
          sendError(res, 400, 'Invalid file id', {}, storeHeaders);
          return;
        }

        if (method === 'GET') {
          const doc = await loadDocument(resolvedDataDir, id);
          if (!doc) {
            sendError(res, 404, 'File not found', {}, storeHeaders);
            return;
          }
          sendJson(res, 200, doc, storeHeaders);
          return;
        }

        if (method === 'PUT') {
          if (!isJsonContentType(req)) {
            sendError(res, 415, 'Content-Type must be application/json', {}, storeHeaders);
            return;
          }
          const body = await readJsonBody(req);
          if (!Array.isArray(body.pages) || body.pages.length === 0) {
            sendError(res, 400, 'Document must include a non-empty pages array', {}, storeHeaders);
            return;
          }

          const outcome = await withFileLock(id, async () => {
            const existing = await loadDocument(resolvedDataDir, id);
            if (!existing) {
              return { status: 404, error: 'File not found' };
            }
            if (body.expectedStoreId && body.expectedStoreId !== storeId) {
              return {
                status: 409,
                error: 'Stale storage instance',
                currentRevision: existing.revision,
                currentLineage: existing.lineage,
              };
            }
            const expectedLineage = body.expectedLineage ?? body.lineage;
            if (
              existing.lineage &&
              typeof expectedLineage === 'string' &&
              expectedLineage &&
              expectedLineage !== existing.lineage
            ) {
              return {
                status: 409,
                error: 'Stale document lineage',
                currentRevision: existing.revision,
                currentLineage: existing.lineage,
              };
            }
            const expectedRaw = body.expectedRevision ?? body.revision;
            if (
              expectedRaw !== undefined &&
              expectedRaw !== null &&
              Number(expectedRaw) !== Number(existing.revision)
            ) {
              return {
                status: 409,
                error: 'Stale document revision',
                currentRevision: existing.revision,
                currentLineage: existing.lineage,
              };
            }
            const nextRevision = (Number(existing.revision) || 1) + 1;
            const merged = normalizeDocument({
              ...body,
              id,
              createdAt: existing.createdAt || body.createdAt,
              updatedAt: new Date().toISOString(),
            });
            const saved = await saveDocument(
              resolvedDataDir,
              merged,
              nextRevision,
              existing.lineage || crypto.randomUUID()
            );
            return { status: 200, saved };
          });

          if (outcome.status !== 200) {
            sendError(
              res,
              outcome.status,
              outcome.error,
              {
                ...(outcome.currentRevision !== undefined
                  ? { currentRevision: outcome.currentRevision }
                  : {}),
                ...(outcome.currentLineage ? { currentLineage: outcome.currentLineage } : {}),
              },
              storeHeaders
            );
            return;
          }
          sendJson(res, 200, outcome.saved, storeHeaders);
          return;
        }

        if (method === 'DELETE') {
          const outcome = await withFileLock(id, async () => {
            const filePath = getDocPath(resolvedDataDir, id);
            try {
              await fs.unlink(filePath);
              return { status: 200 };
            } catch (err) {
              if (err.code === 'ENOENT') {
                return { status: 404 };
              }
              throw err;
            }
          });
          if (outcome.status === 404) {
            sendError(res, 404, 'File not found', {}, storeHeaders);
            return;
          }
          sendJson(res, 200, { ok: true, id }, storeHeaders);
          return;
        }
      }

      if (pathname.startsWith('/api/')) {
        sendError(res, 404, 'API route not found', {}, storeHeaders);
        return;
      }

      // Static routes
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 405, 'Method not allowed');
        return;
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Content-Length': FAVICON_SVG.length,
          'Cache-Control': 'public, max-age=86400',
        });
        res.end(FAVICON_SVG);
        return;
      }

      if (pathname.startsWith('/src/')) {
        const rel = pathname.slice('/src/'.length);
        await serveStaticFile(res, SRC_DIR, rel);
        return;
      }

      const publicRel = pathname === '/' ? 'index.html' : pathname.slice(1);
      await serveStaticFile(res, PUBLIC_DIR, publicRel);
    } catch (err) {
      const status = err.statusCode || 500;
      const extraHeaders = status === 413 ? { Connection: 'close' } : {};
      if (!res.headersSent) {
        sendError(res, status, err.message || 'Internal server error', {}, extraHeaders);
      }
    }
  });

  return server;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  const isCloudRun = Boolean(process.env.K_SERVICE);
  const port = Number(process.env.PORT) || (isCloudRun ? 8080 : 4173);
  const host = process.env.HOST || (isCloudRun ? '0.0.0.0' : '127.0.0.1');
  const dataDir =
    process.env.DATA_DIR || (isCloudRun ? '/tmp/openfig-data' : DEFAULT_DATA_DIR);
  const server = createAppServer({ dataDir });
  server.listen(port, host, () => {
    console.log(`OpenFig Studio running at http://${host}:${port}`);
  });
}
