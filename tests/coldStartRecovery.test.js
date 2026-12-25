import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createAppServer } from '../server.mjs';
import { createDefaultNode, normalizeDocument } from '../src/model/schema.js';
import {
  configureStorage,
  lsReadIndex,
  lsReadDirtyMap,
  lsReadDoc,
  lsSaveDirtyAtomically,
  lsDeleteDoc,
} from '../public/services/storage.js';
import { createSyncManager } from '../public/services/syncManager.js';

configureStorage({ normalizeDocument });

function installMockLocalStorage({ failOnKey = null } = {}) {
  const store = new Map();
  globalThis.localStorage = {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      if (typeof failOnKey === 'function' ? failOnKey(k, v) : failOnKey && k === failOnKey) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(String(k), String(v));
    },
    removeItem(k) {
      store.delete(String(k));
    },
  };
  return store;
}

describe('Cloud Run Cold-Start Recovery (Server + Storage + SyncManager Integration)', () => {
  let server = null;
  let dataDir = null;
  let baseUrl = '';
  let serverReachable = true;
  const realFetch = globalThis.fetch;

  async function startFreshServer() {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'openfig-cold-start-'));
    server = createAppServer({ dataDir });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  function installServerFetch() {
    globalThis.fetch = (url, opts) => {
      if (!serverReachable) {
        return Promise.reject(new Error('Network unreachable'));
      }
      const target = typeof url === 'string' && url.startsWith('/') ? `${baseUrl}${url}` : url;
      return realFetch(target, opts);
    };
  }

  function makeSyncManager(state = {}) {
    const badges = [];
    const toasts = [];
    const conflicts = [];
    return {
      badges,
      toasts,
      conflicts,
      sm: createSyncManager({
        getActiveDocId: () => state.activeDoc?.id || null,
        getConflictDocId: () => state.conflictDocId || null,
        getConflictRevision: () => state.conflictRevision,
        onBadgeChange: (b) => {
          state.badge = b;
          badges.push(b);
        },
        onToast: (msg, variant) => toasts.push({ msg, variant }),
        onConflict: (docId, rev, lineage, storeId) =>
          conflicts.push({ docId, rev, lineage, storeId }),
        onClearConflict: () => {
          state.conflictDocId = null;
          state.conflictRevision = undefined;
        },
        onOfflineChange: (offline) => {
          state.offlineMode = offline;
        },
        onDocMetadataSynced: (docId, rev, updatedAt, lineage, storeId) => {
          if (state.activeDoc?.id === docId) {
            state.activeDoc.revision = rev;
            state.activeDoc.updatedAt = updatedAt;
            if (lineage) state.activeDoc.lineage = lineage;
            if (storeId) state.activeDoc._storeId = storeId;
          }
        },
        normalizeDocument,
      }),
    };
  }

  function parseDocWithMeta(raw) {
    const doc = normalizeDocument(raw);
    if (typeof raw.lineage === 'string' && raw.lineage) {
      doc.lineage = raw.lineage;
    }
    return doc;
  }

  beforeEach(async () => {
    installMockLocalStorage();
    serverReachable = true;
    await startFreshServer();
    installServerFetch();
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    if (dataDir) {
      await fs.rm(dataDir, { recursive: true, force: true });
      dataDir = null;
    }
  });

  it('recovers clean localStorage docs on Home and restores #file=<id> on open & edit after /tmp cold start', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm } = makeSyncManager(appState);

    // 1. Create two docs on server #1 and edit Doc Alpha so revision > 1 & localStorage is clean
    const resA = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Doc Alpha' }),
    });
    const docAlpha = normalizeDocument(await resA.json());
    sm.recordServerDoc(docAlpha);
    appState.activeDoc = docAlpha;
    docAlpha.pages[0].children.push(createDefaultNode('RECTANGLE', { name: 'Hero Box' }));
    await sm.persistDocument(docAlpha, true);
    docAlpha.name = 'Doc Alpha v2';
    await sm.persistDocument(docAlpha, true);
    assert.equal(docAlpha.revision, 3);

    const resB = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Doc Beta' }),
    });
    const docBeta = normalizeDocument(await resB.json());
    sm.recordServerDoc(docBeta);

    // Create and intentionally delete Doc Deleted locally + on server
    const resDel = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Doc Deleted' }),
    });
    const docDeleted = normalizeDocument(await resDel.json());
    sm.recordServerDoc(docDeleted);
    await globalThis.fetch(`/api/files/${docDeleted.id}`, { method: 'DELETE' });
    lsDeleteDoc(docDeleted.id);

    assert.deepEqual(lsReadDirtyMap(), {});
    assert.equal(lsReadIndex().length, 2);

    // 2. Simulate Cloud Run /tmp cold start (new ephemeral container with empty DATA_DIR)
    await startFreshServer();
    const rawList = await (await globalThis.fetch('/api/files')).json();
    assert.deepEqual(rawList, { files: [] });

    // 3. Bug A check: refreshFilesList() must surface clean localStorage docs on Home (not empty)
    appState.activeDoc = null;
    const refreshed = await sm.refreshFilesList();
    assert.equal(refreshed.offlineMode, false);
    assert.equal(refreshed.files.length, 2);
    assert.ok(refreshed.files.every((f) => f._localOnly === true));
    const listedIds = refreshed.files.map((f) => f.id);
    assert.ok(listedIds.includes(docAlpha.id));
    assert.ok(listedIds.includes(docBeta.id));
    assert.ok(!listedIds.includes(docDeleted.id));

    // 4. Bug B check: loadFile() for #file=<id> must restore onto fresh server via POST
    const loaded = await sm.loadFile(docAlpha.id);
    assert.ok(loaded.doc);
    assert.equal(loaded.conflict, null);
    assert.equal(appState.offlineMode, false);
    assert.equal(loaded.doc.id, docAlpha.id);
    assert.equal(loaded.doc.name, 'Doc Alpha v2');
    assert.equal(loaded.doc.pages[0].children.length, 1);
    assert.equal(loaded.doc.revision, 1);
    assert.equal(loaded.toast?.message, 'Restored file from browser storage');

    // Confirm server #2 actually persisted the restored document
    const serverCheck = await globalThis.fetch(`/api/files/${docAlpha.id}`);
    assert.equal(serverCheck.status, 200);

    // 5. Subsequent edits in editor must PUT cleanly and advance revision to 2
    appState.activeDoc = loaded.doc;
    sm.initDoc(loaded.doc);
    loaded.doc.name = 'Doc Alpha v3';
    await sm.persistDocument(loaded.doc, true);
    assert.equal(appState.badge, 'saved');
    assert.equal(loaded.doc.revision, 2);
    assert.deepEqual(lsReadDirtyMap(), {});

    const serverAfterEdit = await (await globalThis.fetch(`/api/files/${docAlpha.id}`)).json();
    assert.equal(serverAfterEdit.name, 'Doc Alpha v3');
    assert.equal(serverAfterEdit.revision, 2);
  });

  it('recovers an already-open editor session when /tmp resets mid-session without losing edits', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm, toasts } = makeSyncManager(appState);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Open Session Doc' }),
    });
    const doc = normalizeDocument(await createRes.json());
    sm.recordServerDoc(doc);
    appState.activeDoc = doc;
    sm.initDoc(doc);

    doc.name = 'Before Cold Start';
    await sm.persistDocument(doc, true);
    assert.equal(doc.revision, 2);

    // Wipe /tmp while editor stays open on the same tab
    await startFreshServer();

    // User makes a new edit -> PUT returns 404 -> SyncManager recovers via POST /api/files
    doc.name = 'Edited After Cold Start';
    await sm.persistDocument(doc, true);
    assert.equal(appState.badge, 'saved');
    assert.equal(appState.offlineMode, false);
    assert.equal(doc.revision, 1);
    assert.equal(toasts.filter((t) => t.variant === 'error').length, 0);

    // Next edit must PUT cleanly against revision 1 -> revision 2
    doc.name = 'Second Edit After Recovery';
    await sm.persistDocument(doc, true);
    assert.equal(appState.badge, 'saved');
    assert.equal(doc.revision, 2);

    const persisted = await (await globalThis.fetch(`/api/files/${doc.id}`)).json();
    assert.equal(persisted.name, 'Second Edit After Recovery');
    assert.equal(persisted.revision, 2);
  });

  it('recovers dirty offline edits via POST when server restarts with empty /tmp', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm } = makeSyncManager(appState);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Offline Sync Doc' }),
    });
    const doc = normalizeDocument(await createRes.json());
    sm.recordServerDoc(doc);
    appState.activeDoc = doc;
    sm.initDoc(doc);

    // Go offline and edit (createdOffline is false because doc existed on server)
    serverReachable = false;
    doc.name = 'Edited While Offline';
    await sm.persistDocument(doc, true, false);
    assert.equal(appState.badge, 'local');
    assert.equal(appState.offlineMode, true);
    assert.ok(lsReadDirtyMap()[doc.id]);

    // Server comes back online after cold start (empty /tmp)
    await startFreshServer();
    serverReachable = true;

    const refreshed = await sm.refreshFilesList();
    assert.equal(refreshed.offlineMode, false);
    assert.equal(refreshed.files.length, 1);
    assert.equal(refreshed.files[0].name, 'Edited While Offline');
    assert.deepEqual(lsReadDirtyMap(), {});

    const serverDoc = await (await globalThis.fetch(`/api/files/${doc.id}`)).json();
    assert.equal(serverDoc.name, 'Edited While Offline');
    assert.equal(serverDoc.revision, 1);
  });

  it('supports renaming and deleting cold-started localStorage docs cleanly', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm } = makeSyncManager(appState);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Original Name' }),
    });
    const doc = normalizeDocument(await createRes.json());
    sm.recordServerDoc(doc);

    // Cold start empties /tmp
    await startFreshServer();

    // Rename on Home restores file to fresh server with the new name
    await sm.renameFile(doc.id, 'Renamed After Reset');
    const getRes = await globalThis.fetch(`/api/files/${doc.id}`);
    assert.equal(getRes.status, 200);
    assert.equal((await getRes.json()).name, 'Renamed After Reset');
    assert.equal(lsReadDoc(doc.id).name, 'Renamed After Reset');

    // Deleting removes from server & localStorage and stays deleted
    await sm.cancelForDelete(doc.id);
    await globalThis.fetch(`/api/files/${doc.id}`, { method: 'DELETE' });
    lsDeleteDoc(doc.id);

    // Deleting an unrestored cold-start doc handles DELETE -> 404 cleanly and removes from Home
    const unrestoredRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Unrestored Before Delete' }),
    });
    const unrestoredStore = unrestoredRes.headers.get('x-openfig-store-id');
    const unrestoredDoc = parseDocWithMeta(await unrestoredRes.json());
    sm.recordServerDoc(unrestoredDoc, unrestoredStore);
    await startFreshServer();
    await sm.cancelForDelete(unrestoredDoc.id);
    const unrestoredDel = await globalThis.fetch(`/api/files/${unrestoredDoc.id}`, { method: 'DELETE' });
    assert.equal(unrestoredDel.status, 404);
    lsDeleteDoc(unrestoredDoc.id);

    const afterDelete = await sm.refreshFilesList();
    assert.equal(afterDelete.files.length, 0);
  });

  it('prefers newer server summary over clean localStorage cache when server has the document', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm } = makeSyncManager(appState);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Shared v1' }),
    });
    const doc = normalizeDocument(await createRes.json());
    // Cache clean local copy with artificially newer updatedAt
    const cached = structuredClone(doc);
    cached.updatedAt = new Date(Date.now() + 60_000).toISOString();
    sm.recordServerDoc(cached);

    // Another browser updates the doc on server
    const putRes = await globalThis.fetch(`/api/files/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...doc, name: 'Shared v2 From Other Browser' }),
    });
    assert.equal(putRes.status, 200);

    const refreshed = await sm.refreshFilesList();
    assert.equal(refreshed.files.length, 1);
    assert.equal(refreshed.files[0].name, 'Shared v2 From Other Browser');
    assert.equal(refreshed.files[0].revision, 2);
  });

  it('does not resurrect deleted files across devices or open tabs on durable storage', async () => {
    // Device A creates a file and syncs it
    const storeA = installMockLocalStorage();
    const stateA = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm: smA } = makeSyncManager(stateA);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Shared Design' }),
    });
    const storeId = createRes.headers.get('x-openfig-store-id');
    const docA = parseDocWithMeta(await createRes.json());
    smA.recordServerDoc(docA, storeId);

    // Device B (separate localStorage) opens the file and caches it
    const storeB = installMockLocalStorage();
    const stateB = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm: smB, toasts: toastsB } = makeSyncManager(stateB);
    const loadedB = await smB.loadFile(docA.id);
    assert.ok(loadedB.doc);
    stateB.activeDoc = loadedB.doc;
    smB.initDoc(loadedB.doc);

    // Device A deletes the file on the same durable store
    globalThis.localStorage = {
      getItem: (k) => (storeA.has(k) ? storeA.get(k) : null),
      setItem: (k, v) => storeA.set(String(k), String(v)),
      removeItem: (k) => storeA.delete(String(k)),
    };
    await smA.cancelForDelete(docA.id);
    const delRes = await globalThis.fetch(`/api/files/${docA.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    lsDeleteDoc(docA.id);

    // Switch back to Device B (tab still open) -> edit must NOT resurrect the file!
    globalThis.localStorage = {
      getItem: (k) => (storeB.has(k) ? storeB.get(k) : null),
      setItem: (k, v) => storeB.set(String(k), String(v)),
      removeItem: (k) => storeB.delete(String(k)),
    };
    loadedB.doc.name = 'Tab B Edit After Delete';
    await smB.persistDocument(loadedB.doc, true);
    assert.equal(stateB.badge, 'error');
    assert.match(toastsB.at(-1)?.msg || '', /deleted on server/i);
    assert.equal((await globalThis.fetch(`/api/files/${docA.id}`)).status, 404);

    // Clean cache on Device B's Home must also evict the deleted file instead of listing it
    lsDeleteDoc(docA.id); // clear dirty edit, then simulate clean cache from before delete
    smB.recordServerDoc(docA, storeId);
    const homeB = await smB.refreshFilesList();
    assert.equal(homeB.files.length, 0);
    assert.equal(lsReadDoc(docA.id), null);

    // Opening #file=<id> for a deleted clean cache must return null and not resurrect
    smB.recordServerDoc(docA, storeId);
    const openB = await smB.loadFile(docA.id);
    assert.equal(openB.doc, null);
    assert.match(openB.toast?.message || '', /deleted on server/i);
    assert.equal((await globalThis.fetch(`/api/files/${docA.id}`)).status, 404);
  });

  it('prevents stale-tab silent overwrite and stale-restore data loss via lineage + Keep mine', async () => {
    // Device A & Device B both load doc at rev 2 (same storeId1)
    const storeA = installMockLocalStorage();
    const stateA = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm: smA } = makeSyncManager(stateA);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Lineage Doc' }),
    });
    const store1 = createRes.headers.get('x-openfig-store-id');
    const doc = parseDocWithMeta(await createRes.json());
    smA.recordServerDoc(doc, store1);
    stateA.activeDoc = doc;
    smA.initDoc(doc);
    doc.pages[0].children.push(createDefaultNode('RECTANGLE', { name: 'Shape 1' }));
    await smA.persistDocument(doc, true);
    assert.equal(doc.revision, 2);

    // Device B caches rev 2, plus edits once more to rev 3 on store1
    const storeB = installMockLocalStorage();
    const stateB = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm: smB } = makeSyncManager(stateB);
    const loadedB = await smB.loadFile(doc.id);
    stateB.activeDoc = loadedB.doc;
    smB.initDoc(loadedB.doc);
    loadedB.doc.pages[0].children.push(createDefaultNode('ELLIPSE', { name: 'Shape 2 (Newer B)' }));
    await smB.persistDocument(loadedB.doc, true);
    assert.equal(loadedB.doc.revision, 3);

    // Cold start wipes /tmp -> store2
    await startFreshServer();

    // Device A (stale rev 2, 1 shape) opens first and restores onto store2 (rev 1, lineage2), then edits to rev 2
    globalThis.localStorage = {
      getItem: (k) => (storeA.has(k) ? storeA.get(k) : null),
      setItem: (k, v) => storeA.set(String(k), String(v)),
      removeItem: (k) => storeA.delete(String(k)),
    };
    const restoredA = await smA.loadFile(doc.id);
    assert.equal(restoredA.doc.revision, 1);
    stateA.activeDoc = restoredA.doc;
    smA.initDoc(restoredA.doc);
    restoredA.doc.pages[0].children.push(createDefaultNode('RECTANGLE', { name: 'A Post-Restore Shape' }));
    await smA.persistDocument(restoredA.doc, true);
    assert.equal(restoredA.doc.revision, 2);

    // Scenario 1: Device B has clean cache at rev 3 (with Shape 2) and opens via loadFile ->
    // must detect lineage/store mismatch + differing content and surface conflict instead of losing Shape 2!
    globalThis.localStorage = {
      getItem: (k) => (storeB.has(k) ? storeB.get(k) : null),
      setItem: (k, v) => storeB.set(String(k), String(v)),
      removeItem: (k) => storeB.delete(String(k)),
    };
    const openB = await smB.loadFile(doc.id);
    assert.ok(openB.conflict, 'Expected conflict when clean local cache differs from stale server restore');
    assert.equal(openB.conflict.currentRevision, 2);
    assert.equal(openB.doc.pages[0].children.some((c) => c.name === 'Shape 2 (Newer B)'), true);

    // Scenario 2: Even if Device B edits directly (without loadFile) with stale lineage/store
    // AND matching integer revision (2 === 2), server lineage/store checks MUST return 409!
    const conflictsB = [];
    const smBEdit = createSyncManager({
      getActiveDocId: () => loadedB.doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: (b) => { stateB.badge = b; },
      onToast: () => {},
      onConflict: (id, rev, lineage, storeId) => conflictsB.push({ id, rev, lineage, storeId }),
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
      normalizeDocument,
    });
    loadedB.doc.revision = 2; // Force integer match with server rev 2 BEFORE initDoc!
    smBEdit.initDoc(loadedB.doc);
    loadedB.doc.name = 'B Stale Tab Edit';
    await smBEdit.persistDocument(loadedB.doc, true);
    assert.equal(stateB.badge, 'conflict');
    assert.equal(conflictsB.length, 1);
    assert.equal(conflictsB[0].rev, 2);

    // Server copy from Device A must still be intact
    const intact = await (await globalThis.fetch(`/api/files/${doc.id}`)).json();
    assert.equal(intact.pages[0].children.some((c) => c.name === 'A Post-Restore Shape'), true);

    // Clicking "Keep mine" (setConfirmedRevision with conflict target) resolves cleanly
    smBEdit.setConfirmedRevision(loadedB.doc.id, conflictsB[0].rev);
    loadedB.doc.revision = conflictsB[0].rev;
    await smBEdit.persistDocument(loadedB.doc, true);
    assert.equal(stateB.badge, 'saved');
    const finalDoc = await (await globalThis.fetch(`/api/files/${doc.id}`)).json();
    assert.equal(finalDoc.name, 'B Stale Tab Edit');
    assert.equal(finalDoc.revision, 3);
  });

  it('covers loadFile 409 conflict preservation, quota safety, 4xx restore errors, and dirty rename', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm } = makeSyncManager(appState);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Edge Doc' }),
    });
    const store1 = createRes.headers.get('x-openfig-store-id');
    const doc = parseDocWithMeta(await createRes.json());
    sm.recordServerDoc(doc, store1);

    // 1. Conflicted dirty doc cannot be silently clobbered by Home renameFile()
    doc.pages[0].children.push(createDefaultNode('RECTANGLE', { name: 'Unsynced Shape' }));
    sm.persistDocument(doc, false);
    await sm.flushAll();
    // Force a conflict marker on the dirty doc
    lsSaveDirtyAtomically(doc, {
      createdOffline: false,
      editGen: 2,
      editToken: 'tok-conflict',
      conflictRevision: 1,
    });
    const blockedRename = await sm.renameFile(doc.id, 'Clobber Attempt');
    assert.equal(blockedRename.ok, false);
    assert.match(blockedRename.toast?.message || '', /Resolve conflict/i);
    assert.equal(lsReadDoc(doc.id).pages[0].children.length, 1);

    // 2. loadFile GET 404 -> POST 409 -> retry GET must preserve dirty/conflicted local edits
    const open409 = await sm.loadFile(doc.id);
    assert.ok(open409.conflict);
    assert.equal(open409.doc.pages[0].children[0].name, 'Unsynced Shape');

    // Simulate GET 404 followed by POST 409 (e.g. concurrent creator between GET and POST)
    await startFreshServer();
    let getCount = 0;
    const realLocalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (url === `/api/files/${doc.id}` && method === 'GET') {
        getCount += 1;
        if (getCount === 1) {
          return { ok: false, status: 404, headers: new Headers(), async json() { return { error: 'Not found' }; } };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-openfig-store-id': 'store-race-2' }),
          async json() { return { ...doc, name: 'Other Client Restored', pages: [doc.pages[0]], revision: 1, lineage: 'lin-other' }; },
        };
      }
      if (url === '/api/files' && method === 'POST') {
        return {
          ok: false,
          status: 409,
          headers: new Headers({ 'x-openfig-store-id': 'store-race-2' }),
          async json() { return { error: 'File ID already exists', currentRevision: 1 }; },
        };
      }
      return realLocalFetch(url, opts);
    };
    const race409 = await sm.loadFile(doc.id);
    assert.ok(race409.conflict);
    assert.equal(race409.doc.pages[0].children[0].name, 'Unsynced Shape');

    // 3. loadFile GET 404 -> POST offline + dirty-key quota failure must NOT delete last surviving localStorage body
    const preStore = installMockLocalStorage();
    sm.recordServerDoc(doc, 'old-store');
    globalThis.localStorage = {
      getItem: (k) => (preStore.has(k) ? preStore.get(k) : null),
      setItem: (k, v) => {
        if (k === 'figma_clone_dirty_v1') {
          const e = new Error('QuotaExceededError');
          e.name = 'QuotaExceededError';
          throw e;
        }
        preStore.set(String(k), String(v));
      },
      removeItem: (k) => preStore.delete(String(k)),
    };
    globalThis.fetch = async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') {
        return { ok: false, status: 404, headers: new Headers({ 'x-openfig-store-id': 'new-store' }), async json() { return { error: 'Not found' }; } };
      }
      throw new Error('Offline during POST');
    };
    const quotaLoad = await sm.loadFile(doc.id);
    assert.ok(quotaLoad.doc);
    assert.equal(quotaLoad.initialSaveError, true);
    assert.equal(quotaLoad.suppressGenericInitialSaveToast, true);
    assert.ok(lsReadDoc(doc.id), 'Last surviving localStorage copy must not be deleted on quota error');

    // 4. loadFile GET 404 -> POST 403 -> non-offline error, specific toast, suppressGenericInitialSaveToast
    globalThis.fetch = async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') {
        return { ok: false, status: 404, headers: new Headers({ 'x-openfig-store-id': 'new-store' }), async json() { return { error: 'Not found' }; } };
      }
      return { ok: false, status: 403, headers: new Headers({ 'x-openfig-store-id': 'new-store' }), async json() { return { error: 'Forbidden' }; } };
    };
    const forbiddenLoad = await sm.loadFile(doc.id);
    assert.equal(forbiddenLoad.initialSaveError, true);
    assert.equal(forbiddenLoad.suppressGenericInitialSaveToast, true);
    assert.equal(appState.offlineMode, false);
    assert.match(forbiddenLoad.toast?.message || '', /Failed to restore file on server: Forbidden/);
  });

  it('preserves dirty edits under clock skew, blocks cancelForDelete race, uses fresh conflict rev, and handles dirty/deleted rename', async () => {
    const appState = { activeDoc: null, offlineMode: false, badge: 'saved' };
    const { sm } = makeSyncManager(appState);

    const createRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Rename & Skew Doc' }),
    });
    const store1 = createRes.headers.get('x-openfig-store-id');
    const doc = parseDocWithMeta(await createRes.json());
    sm.recordServerDoc(doc, store1);

    // 1. Non-conflicted dirty doc renamed via Home renameFile() preserves edits on server
    sm.persistDocument(doc, false);
    await sm.flushAll();
    // Simulate offline edit that did not sync yet (push shape AFTER flushAll)
    doc.pages[0].children.push(createDefaultNode('RECTANGLE', { name: 'Dirty Shape Kept' }));
    lsSaveDirtyAtomically(doc, {
      createdOffline: false,
      editGen: 2,
      editToken: 'tok-dirty-rename',
      storeId: store1,
      updatedAt: doc.updatedAt,
    });
    const renameRes = await sm.renameFile(doc.id, 'Renamed With Shape');
    assert.equal(renameRes.ok, true);
    const afterRename = await (await globalThis.fetch(`/api/files/${doc.id}`)).json();
    assert.equal(afterRename.name, 'Renamed With Shape');
    assert.equal(afterRename.pages[0].children[0].name, 'Dirty Shape Kept');

    // 2. Clock skew on dirty doc with matching rev/lineage/store must NOT discard local edit
    const skewDoc = parseDocWithMeta(structuredClone(afterRename));
    skewDoc._storeId = store1;
    skewDoc.name = 'Unsynced Clock Skew Edit';
    skewDoc.updatedAt = new Date(Date.now() - 3_600_000).toISOString(); // 1 hour behind server!
    lsSaveDirtyAtomically(skewDoc, {
      createdOffline: false,
      editGen: 3,
      editToken: 'tok-skew',
      storeId: store1,
      updatedAt: skewDoc.updatedAt,
    });
    // Temporarily fail syncDirtyDocuments' PUT so loadFile hits GET 200 directly with dirty local doc
    const realLocalFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if ((opts.method || 'GET') === 'PUT') {
        throw new Error('Transient PUT blip');
      }
      return realLocalFetch(url, opts);
    };
    const skewLoaded = await sm.loadFile(doc.id);
    globalThis.fetch = realLocalFetch;
    assert.equal(skewLoaded.conflict, null);
    assert.equal(skewLoaded.doc.name, 'Unsynced Clock Skew Edit');

    // 3. Stale conflictRevision in dirtyMap must yield to fresher serverRev from GET
    lsSaveDirtyAtomically(skewDoc, {
      createdOffline: false,
      editGen: 4,
      editToken: 'tok-stale-conflict',
      storeId: store1,
      conflictRevision: 2,
    });
    // Bump server from rev 3 to rev 4
    const bumpRes = await globalThis.fetch(`/api/files/${doc.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...afterRename, name: 'Server Rev 4', expectedLineage: afterRename.lineage }),
    });
    const bumpedDoc = await bumpRes.json();
    const staleConflictOpen = await sm.loadFile(doc.id);
    assert.equal(staleConflictOpen.conflict?.currentRevision, bumpedDoc.revision);
    assert.ok(bumpedDoc.revision > 2);

    // 4. Same-store delete during dirty loadFile returns initialSaveError without resurrecting,
    //    and same-store delete during dirty renameFile returns error instead of { ok: true }.
    const delRes = await globalThis.fetch(`/api/files/${doc.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const dirtyDeletedOpen = await sm.loadFile(doc.id);
    assert.equal(dirtyDeletedOpen.initialSaveError, true);
    assert.equal(dirtyDeletedOpen.suppressGenericInitialSaveToast, true);
    assert.equal((await globalThis.fetch(`/api/files/${doc.id}`)).status, 404);

    lsSaveDirtyAtomically(skewDoc, {
      createdOffline: false,
      editGen: 5,
      editToken: 'tok-del-rename',
      storeId: store1,
      conflict: false,
      conflictRevision: null,
    });
    const deletedRename = await sm.renameFile(doc.id, 'Should Not Resurrect');
    assert.equal(deletedRename.ok, false);
    assert.match(deletedRename.toast?.message || '', /deleted on server/i);
    assert.ok(lsReadDoc(doc.id), 'Unsynced local edits must NOT be wiped when rename hits same-store 404');
    assert.equal((await globalThis.fetch(`/api/files/${doc.id}`)).status, 404);

    // 5. cancelForDelete mid-loadFile POST aborts cold-start restore cleanly
    const raceCreate = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Race Delete Doc' }),
    });
    const raceStore = raceCreate.headers.get('x-openfig-store-id');
    const raceDoc = parseDocWithMeta(await raceCreate.json());
    sm.recordServerDoc(raceDoc, raceStore);
    await startFreshServer();

    let signalPostStarted;
    const postStarted = new Promise((r) => {
      signalPostStarted = r;
    });
    let releasePost;
    const realFetch2 = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      if (url === '/api/files' && (opts.method || 'GET') === 'POST') {
        signalPostStarted();
        await new Promise((r) => {
          releasePost = r;
        });
      }
      return realFetch2(url, opts);
    };
    const loadPromise = sm.loadFile(raceDoc.id);
    await postStarted;
    const cancelPromise = sm.cancelForDelete(raceDoc.id);
    releasePost();
    const loadResult = (await Promise.all([loadPromise, cancelPromise]))[0];
    globalThis.fetch = realFetch2;
    assert.equal(loadResult.cancelled, true);

    // 6. Viewport-only pan/zoom difference across cold start must NOT raise a false conflict
    const vpRes = await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Viewport Same Content' }),
    });
    const vpStore1 = vpRes.headers.get('x-openfig-store-id');
    const vpDoc = parseDocWithMeta(await vpRes.json());
    sm.recordServerDoc(vpDoc, vpStore1);
    await startFreshServer();

    // Another client restores identical content (default viewport), while local client panned viewport
    const vpCopy = structuredClone(vpDoc);
    vpCopy.pages[0].viewport = { x: 420, y: -180, zoom: 1.5 };
    await globalThis.fetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ document: vpDoc }),
    });
    sm.recordServerDoc(vpCopy, vpStore1);
    const vpLoaded = await sm.loadFile(vpDoc.id);
    assert.equal(vpLoaded.conflict, null);
  });
});
