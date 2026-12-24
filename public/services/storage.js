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

export function lsReadDirtyMap() {
  try {
    const raw = localStorage.getItem(LS_DIRTY_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function lsWriteDirtyMap(map) {
  try {
    localStorage.setItem(LS_DIRTY_KEY, JSON.stringify(map));
    return true;
  } catch {
    return false;
  }
}

export function lsMarkDirty(
  id,
  { createdOffline = false, updatedAt, editGen, editToken, conflictRevision } = {}
) {
  const map = lsReadDirtyMap();
  const prev = map[id] || {};
  const next = {
    createdOffline: Boolean(prev.createdOffline || createdOffline),
    updatedAt: updatedAt || new Date().toISOString(),
    editGen: editGen ?? prev.editGen ?? 0,
    editToken: editToken ?? prev.editToken ?? null,
  };
  if (conflictRevision !== undefined) {
    if (conflictRevision === null) {
      delete next.conflictRevision;
    } else {
      next.conflictRevision = conflictRevision;
    }
  } else if (prev.conflictRevision !== undefined) {
    next.conflictRevision = prev.conflictRevision;
  }
  map[id] = next;
  return lsWriteDirtyMap(map);
}

export function lsClearDirty(id) {
  const map = lsReadDirtyMap();
  if (map[id]) {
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
    return norm;
  } catch {
    return null;
  }
}

export function lsSaveDoc(doc, { editGen, editToken } = {}) {
  const norm = normalizeDocFn(doc);
  if (doc.revision) norm.revision = Number(doc.revision) || 1;
  if (editGen !== undefined) norm._editGen = Number(editGen) || 0;
  else if (doc._editGen !== undefined) norm._editGen = Number(doc._editGen) || 0;
  if (editToken !== undefined) norm._editToken = editToken;
  else if (typeof doc._editToken === 'string') norm._editToken = doc._editToken;
  try {
    localStorage.setItem(LS_DOC_PREFIX + norm.id, JSON.stringify(norm));
    const idx = lsReadIndex();
    if (!idx.includes(norm.id)) idx.push(norm.id);
    if (!lsWriteIndex(idx)) {
      localStorage.removeItem(LS_DOC_PREFIX + norm.id);
      return { ok: false, doc: norm, error: 'Local storage quota exceeded' };
    }
    return { ok: true, doc: norm };
  } catch (err) {
    try {
      localStorage.removeItem(LS_DOC_PREFIX + norm.id);
    } catch {
      // ignore
    }
    return { ok: false, doc: norm, error: err?.message || 'Local storage failed' };
  }
}

/**
 * Atomically persist document body, index, and dirty marker in localStorage.
 * If writing the dirty marker fails (e.g. quota), rolls back the cached doc so
 * an unmarked or stale body cannot survive in shared storage.
 */
export function lsSaveDirtyAtomically(doc, dirtyOpts = {}) {
  const saveRes = lsSaveDoc(doc, {
    editGen: dirtyOpts.editGen,
    editToken: dirtyOpts.editToken,
  });
  if (!saveRes.ok) {
    lsClearDirty(doc.id);
    return { ok: false, doc: saveRes.doc, error: saveRes.error };
  }
  const dirtyOk = lsMarkDirty(doc.id, {
    ...dirtyOpts,
    updatedAt: dirtyOpts.updatedAt || saveRes.doc.updatedAt,
  });
  if (!dirtyOk) {
    lsDeleteDoc(doc.id);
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

export function summarizeLocalDoc(d, dirtyEntry = null) {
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
  };
}

export function lsListSummaries() {
  const dirtyMap = lsReadDirtyMap();
  const docs = [];
  for (const id of lsReadIndex()) {
    const d = lsReadDoc(id);
    if (!d) continue;
    docs.push(summarizeLocalDoc(d, dirtyMap[id]));
  }
  docs.sort((a, b) => (Date.parse(b.updatedAt || 0) || 0) - (Date.parse(a.updatedAt || 0) || 0));
  return docs;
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
    throw err;
  }
  return res;
}
