const LS_INDEX_KEY = 'figma_clone_file_index_v1';
const LS_DOC_PREFIX = 'figma_clone_doc_v1_';
const LS_DIRTY_KEY = 'figma_clone_dirty_v1';

let normalizeDocFn = (d) => d;

export function configureStorage({ normalizeDocument } = {}) {
  if (typeof normalizeDocument === 'function') {
    normalizeDocFn = normalizeDocument;
  }
}

export function makeEditToken() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

export function lsReadIndex() {
  try {
    const raw = localStorage.getItem(LS_INDEX_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function lsWriteIndex(ids) {
  try {
    localStorage.setItem(LS_INDEX_KEY, JSON.stringify([...new Set(ids)]));
    return true;
  } catch {
    return false;
  }
}

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function lsReadDirtyMap() {
  const safeMap = {};
  try {
    const raw = localStorage.getItem(LS_DIRTY_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [k, v] of Object.entries(parsed)) {
        if (!RESERVED_KEYS.has(k) && v && typeof v === 'object') {
          safeMap[k] = v;
        }
      }
    }
  } catch {
    // ignore
  }
  return safeMap;
}

export function lsWriteDirtyMap(map) {
  try {
    const serializable = {};
    for (const key of Object.keys(map || {})) {
      if (!RESERVED_KEYS.has(key)) {
        serializable[key] = map[key];
      }
    }
    localStorage.setItem(LS_DIRTY_KEY, JSON.stringify(serializable));
    return true;
  } catch {
    return false;
  }
}

export function lsMarkDirty(
  id,
  { createdOffline, updatedAt, editGen, editToken, conflict, conflictRevision } = {}
) {
  if (!id || RESERVED_KEYS.has(id)) return false;
  const map = lsReadDirtyMap();
  const prev = Object.hasOwn(map, id) ? map[id] : {};
  const next = {
    createdOffline:
      createdOffline !== undefined ? Boolean(createdOffline) : Boolean(prev.createdOffline),
    updatedAt: updatedAt || new Date().toISOString(),
    editGen: editGen ?? prev.editGen ?? 0,
    editToken: editToken ?? prev.editToken ?? null,
  };
  if (conflict !== undefined) {
    if (conflict) next.conflict = true;
  } else if (prev.conflict) {
    next.conflict = true;
  }
  if (conflictRevision !== undefined) {
    if (conflictRevision === null) {
      delete next.conflictRevision;
      if (conflict === undefined) delete next.conflict;
    } else {
      next.conflictRevision = conflictRevision;
      next.conflict = true;
    }
  } else if (prev.conflictRevision !== undefined) {
    next.conflictRevision = prev.conflictRevision;
    next.conflict = true;
  }
  map[id] = next;
  return lsWriteDirtyMap(map);
}

export function lsClearDirty(id) {
  if (!id || RESERVED_KEYS.has(id)) return true;
  const map = lsReadDirtyMap();
  if (Object.hasOwn(map, id)) {
    delete map[id];
    return lsWriteDirtyMap(map);
  }
  return true;
}

export function lsReadDoc(id) {
  try {
    const raw = localStorage.getItem(LS_DOC_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const norm = normalizeDocFn(parsed);
    if (parsed.revision) norm.revision = Number(parsed.revision) || 1;
    if (parsed._editGen !== undefined) norm._editGen = Number(parsed._editGen) || 0;
    if (typeof parsed._editToken === 'string') norm._editToken = parsed._editToken;
    if (typeof parsed._storeId === 'string' && parsed._storeId) norm._storeId = parsed._storeId;
    if (typeof parsed.lineage === 'string' && parsed.lineage) norm.lineage = parsed.lineage;
    return norm;
  } catch {
    return null;
  }
}

export function lsSaveDoc(doc, { editGen, editToken, storeId, lineage } = {}) {
  const norm = normalizeDocFn(doc);
  if (doc.revision) norm.revision = Number(doc.revision) || 1;
  if (editGen !== undefined) norm._editGen = Number(editGen) || 0;
  else if (doc._editGen !== undefined) norm._editGen = Number(doc._editGen) || 0;
  if (editToken !== undefined) norm._editToken = editToken;
  else if (typeof doc._editToken === 'string') norm._editToken = doc._editToken;
  if (storeId !== undefined) {
    if (storeId) norm._storeId = storeId;
  } else if (typeof doc._storeId === 'string' && doc._storeId) {
    norm._storeId = doc._storeId;
  }
  if (lineage !== undefined) {
    if (lineage) norm.lineage = lineage;
  } else if (typeof doc.lineage === 'string' && doc.lineage) {
    norm.lineage = doc.lineage;
  }
  const prevRaw = (() => {
    try {
      return localStorage.getItem(LS_DOC_PREFIX + norm.id);
    } catch {
      return null;
    }
  })();
  try {
    localStorage.setItem(LS_DOC_PREFIX + norm.id, JSON.stringify(norm));
    const idx = lsReadIndex();
    if (!idx.includes(norm.id)) {
      idx.push(norm.id);
      if (!lsWriteIndex(idx)) {
        if (prevRaw !== null) localStorage.setItem(LS_DOC_PREFIX + norm.id, prevRaw);
        else localStorage.removeItem(LS_DOC_PREFIX + norm.id);
        return { ok: false, doc: norm, error: 'Local storage quota exceeded' };
      }
    }
    return { ok: true, doc: norm };
  } catch (err) {
    try {
      if (prevRaw !== null) localStorage.setItem(LS_DOC_PREFIX + norm.id, prevRaw);
      else localStorage.removeItem(LS_DOC_PREFIX + norm.id);
    } catch {
      // ignore
    }
    return { ok: false, doc: norm, error: err?.message || 'Local storage failed' };
  }
}

/**
 * Atomically persist document body, index, and dirty marker in localStorage.
 * If writing the dirty marker fails (e.g. quota), restores any prior cached body
 * (or removes the newly written one) so a half-written state cannot survive.
 */
export function lsSaveDirtyAtomically(doc, dirtyOpts = {}) {
  let prevRaw = null;
  let prevIndexRaw = null;
  try {
    prevRaw = localStorage.getItem(LS_DOC_PREFIX + doc.id);
    prevIndexRaw = localStorage.getItem(LS_INDEX_KEY);
  } catch {
    // ignore
  }
  const saveRes = lsSaveDoc(doc, {
    editGen: dirtyOpts.editGen,
    editToken: dirtyOpts.editToken,
    storeId: dirtyOpts.storeId,
    lineage: dirtyOpts.lineage,
  });
  if (!saveRes.ok) {
    if (prevRaw === null) lsClearDirty(doc.id);
    return { ok: false, doc: saveRes.doc, error: saveRes.error };
  }
  const dirtyOk = lsMarkDirty(doc.id, {
    ...dirtyOpts,
    updatedAt: dirtyOpts.updatedAt || saveRes.doc.updatedAt,
  });
  if (!dirtyOk) {
    if (prevRaw !== null) {
      try {
        localStorage.setItem(LS_DOC_PREFIX + doc.id, prevRaw);
        if (prevIndexRaw !== null) localStorage.setItem(LS_INDEX_KEY, prevIndexRaw);
      } catch {
        // ignore
      }
    } else {
      lsDeleteDoc(doc.id);
    }
    return { ok: false, doc: saveRes.doc, error: 'Local storage quota exceeded' };
  }
  return { ok: true, doc: saveRes.doc };
}

export function lsDeleteDoc(id) {
  try {
    localStorage.removeItem(LS_DOC_PREFIX + id);
    lsWriteIndex(lsReadIndex().filter((x) => x !== id));
    lsClearDirty(id);
  } catch {
    // Ignore
  }
}

export function summarizeLocalDoc(d, dirtyEntry = null, { localOnly = false } = {}) {
  const previewPage = d.pages.find((p) => p.id === d.currentPageId) || d.pages[0] || null;
  return {
    id: d.id,
    name: d.name,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    revision: d.revision || 1,
    currentPageId: d.currentPageId,
    pageCount: d.pages.length,
    previewPage,
    images: d.images || {},
    _dirtyLocal: Boolean(dirtyEntry),
    _localOnly: Boolean(localOnly),
  };
}

export function lsListSummaries() {
  const dirtyMap = lsReadDirtyMap();
  const ids = new Set([...lsReadIndex(), ...Object.keys(dirtyMap)]);
  const docs = [];
  for (const id of ids) {
    const d = lsReadDoc(id);
    if (!d) continue;
    const dirtyEntry = Object.hasOwn(dirtyMap, id) ? dirtyMap[id] : null;
    docs.push(summarizeLocalDoc(d, dirtyEntry));
  }
  docs.sort(
    (a, b) =>
      (Date.parse(b.updatedAt || b.createdAt || 0) || 0) -
      (Date.parse(a.updatedAt || a.createdAt || 0) || 0)
  );
  return docs;
}

export function isOfflineError(err) {
  return !err?.status || err.status >= 500 || err.status === 408 || err.status === 429;
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let data = null;
    try {
      data = await res.json();
      if (data?.error) msg = data.error;
    } catch {
      // ignore
    }
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    err.storeId = res.headers?.get?.('x-openfig-store-id') || null;
    throw err;
  }
  return res;
}
