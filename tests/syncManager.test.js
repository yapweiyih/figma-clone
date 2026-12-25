import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyDocument, normalizeDocument } from '../src/model/schema.js';
import {
  configureStorage,
  lsReadDirtyMap,
  lsMarkDirty,
  lsReadDoc,
  lsSaveDirtyAtomically,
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

describe('SyncManager & Atomic Storage', () => {
  beforeEach(() => {
    installMockLocalStorage();
  });

  it('invalidates queued and in-flight saves when cancelPendingSaves runs (Load latest race)', async () => {
    const doc = createEmptyDocument('RaceDoc');
    doc.revision = 1;
    let activeId = doc.id;
    let badge = 'saved';
    const putBodies = [];
    let releaseFirstPut;
    let signalFirstPutStarted;
    const firstPutStarted = new Promise((r) => {
      signalFirstPutStarted = r;
    });

    globalThis.fetch = async (url, opts = {}) => {
      if (opts.method === 'PUT') {
        const body = JSON.parse(opts.body);
        putBodies.push(body);
        if (putBodies.length === 1) {
          signalFirstPutStarted();
          await new Promise((r) => {
            releaseFirstPut = r;
          });
        }
        return {
          ok: true,
          status: 200,
          async json() {
            return { ...body, revision: Number(body.revision) + 1, updatedAt: new Date().toISOString() };
          },
        };
      }
      return { ok: true, status: 200, async json() { return doc; } };
    };

    const sm = createSyncManager({
      getActiveDocId: () => activeId,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: (b) => { badge = b; },
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: (id, rev) => {
        if (doc.id === id) doc.revision = rev;
      },
    });
    sm.initDoc(doc);

    // Trigger in-flight save + queued debounced edit
    doc.name = 'Edit 1 (in flight)';
    const p1 = sm.persistDocument(doc, true);
    await firstPutStarted;
    doc.name = 'Edit 2 (debounced)';
    sm.persistDocument(doc, false);

    // Cancel pending saves BEFORE debounce fires and while p1 is still in flight
    const cancelPromise = sm.cancelPendingSaves(doc.id);
    releaseFirstPut();
    await Promise.all([p1, cancelPromise]);

    // Adopt server revision 5 after Load latest
    const latestFromServer = { ...doc, name: 'Server Version', revision: 5 };
    sm.recordServerDoc(latestFromServer);

    // Wait past the 280ms debounce window to prove Edit 2 never fires!
    await new Promise((r) => setTimeout(r, 340));
    assert.equal(putBodies.length, 1);
    assert.equal(latestFromServer.revision, 5);
    assert.equal(lsReadDoc(doc.id).name, 'Server Version');
    assert.equal(badge, 'saving'); // never stamped stale Saved from invalidated Edit 1
  });

  it('rolls back local body/index if dirty-marker write throws QuotaExceededError', () => {
    installMockLocalStorage({ failOnKey: 'figma_clone_dirty_v1' });
    const doc = createEmptyDocument('QuotaDoc');
    doc.revision = 1;

    const res = lsSaveDirtyAtomically(doc, { editGen: 1, editToken: 'tok-1' });
    assert.equal(res.ok, false);
    assert.equal(lsReadDoc(doc.id), null);
    assert.deepEqual(lsReadDirtyMap(), {});

    globalThis.fetch = async () => {
      throw new Error('Network offline');
    };
    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: () => {},
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
    });
    sm.initDoc(doc);
    sm.persistDocument(doc, true, true);
    assert.equal(sm.hasUnpersistedEdits(doc.id), true);
  });

  it('prevents Tab A from clobbering Tab B cached body or dirty marker via unique editToken', async () => {
    const store = installMockLocalStorage();
    const docA = createEmptyDocument('SharedDoc');
    docA.id = 'doc_shared_two_tab';
    docA.revision = 1;
    const docB = structuredClone(docA);

    let releaseTabA;
    let signalTabAStarted;
    const tabAStarted = new Promise((r) => {
      signalTabAStarted = r;
    });
    globalThis.fetch = async (url, opts = {}) => {
      const body = JSON.parse(opts.body);
      if (body.name === 'Tab A Edit') {
        signalTabAStarted();
        await new Promise((r) => {
          releaseTabA = r;
        });
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { ...body, revision: 2, updatedAt: new Date().toISOString() };
        },
      };
    };

    const makeMgr = (d) =>
      createSyncManager({
        getActiveDocId: () => d.id,
        getConflictDocId: () => null,
        getConflictRevision: () => undefined,
        onBadgeChange: () => {},
        onToast: () => {},
        onConflict: () => {},
        onClearConflict: () => {},
        onOfflineChange: () => {},
        onDocMetadataSynced: () => {},
      });

    const mgrA = makeMgr(docA);
    const mgrB = makeMgr(docB);
    mgrA.initDoc(docA);
    mgrB.initDoc(docB);

    docA.name = 'Tab A Edit';
    const saveA = mgrA.persistDocument(docA, true);
    await tabAStarted;

    // Tab B edits while Tab A's PUT is in flight (both are local editGen 1!)
    docB.name = 'Tab B Pending Edit';
    docB.revision = 1;
    const saveB = mgrB.persistDocument(docB, false);

    // Now Tab A finishes — must NOT overwrite Tab B's body or clear Tab B's dirty marker!
    releaseTabA();
    await saveA;

    const cached = lsReadDoc('doc_shared_two_tab');
    const dirty = lsReadDirtyMap()['doc_shared_two_tab'];
    assert.equal(cached.name, 'Tab B Pending Edit');
    assert.equal(cached.revision, 1);
    assert.ok(dirty, 'Tab B dirty marker must remain intact');

    // Clean up debounced timer in test
    await mgrB.cancelPendingSaves(docB.id);
    await saveB;
    assert.equal(lsReadDoc('doc_shared_two_tab').name, 'Tab B Pending Edit');
  });

  it('rejects edits queued after Load latest GET starts so server copy cannot be overwritten', async () => {
    const doc = createEmptyDocument('LoadLatestDuringGet');
    doc.revision = 1;
    const putCalls = [];
    let releaseGet;

    globalThis.fetch = async (url, opts = {}) => {
      if (!opts.method || opts.method === 'GET') {
        await new Promise((r) => {
          releaseGet = r;
        });
        return {
          ok: true,
          status: 200,
          async json() {
            return { ...doc, name: 'Fresh From Server', revision: 2 };
          },
        };
      }
      if (opts.method === 'PUT') {
        putCalls.push(JSON.parse(opts.body));
        return {
          ok: true,
          status: 200,
          async json() {
            return { ...JSON.parse(opts.body), revision: 3 };
          },
        };
      }
      return { ok: true, status: 200, async json() { return doc; } };
    };

    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: () => {},
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
    });
    sm.initDoc(doc);

    const startGen = await sm.beginReplace(doc.id);
    const getPromise = globalThis.fetch(`/api/files/${doc.id}`).then((r) => r.json());

    // Attempted edit while GET is in flight must be ignored & never queued
    doc.name = 'Stale Edit During GET';
    await sm.persistDocument(doc, false);
    assert.equal(sm.getEditGen(doc.id), startGen);

    releaseGet();
    const serverLatest = await getPromise;
    sm.recordServerDoc(serverLatest);
    sm.endReplace(doc.id);

    await new Promise((r) => setTimeout(r, 340));
    assert.equal(putCalls.length, 0);
    assert.equal(lsReadDoc(doc.id).name, 'Fresh From Server');
    assert.equal(lsReadDoc(doc.id).revision, 2);
  });

  it('retains pendingOfflineCreations in memory after quota failure so recovery sends POST instead of 404 PUT', async () => {
    let quotaBlocked = true;
    installMockLocalStorage({
      failOnKey: () => quotaBlocked,
    });

    const doc = createEmptyDocument('OfflineQuotaCreate');
    doc.id = 'doc_offline_quota_post';
    doc.revision = 1;

    const requests = [];
    let networkOnline = false;
    globalThis.fetch = async (url, opts = {}) => {
      if (!networkOnline) {
        throw new Error('Offline');
      }
      requests.push({ url, method: opts.method || 'GET', body: JSON.parse(opts.body) });
      return {
        ok: true,
        status: opts.method === 'POST' ? 201 : 200,
        async json() {
          return { ...JSON.parse(opts.body), revision: 1, updatedAt: new Date().toISOString() };
        },
      };
    };

    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: () => {},
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
    });

    // Offline creation while storage quota is exhausted
    const offlineInit = sm.recordCreatedOffline(doc);
    assert.equal(offlineInit.ok, false);

    // Restore both network and storage quota, then edit
    quotaBlocked = false;
    networkOnline = true;
    doc.name = 'Recovered Offline Create';
    await sm.persistDocument(doc, true);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/api/files');
    assert.equal(requests[0].body.document.name, 'Recovered Offline Create');
    assert.equal(lsReadDirtyMap()[doc.id], undefined);
  });

  it('promotes PUT 404 to createdOffline when fallback POST fails offline, then recovers on reconnect', async () => {
    const doc = createEmptyDocument('Put404ThenOffline');
    doc.id = 'doc_put404_offline';
    doc.revision = 3;

    const calls = [];
    let phase = 'put404_postOffline';
    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push({ url, method });
      if (phase === 'put404_postOffline') {
        if (method === 'PUT') {
          return {
            ok: false,
            status: 404,
            async json() {
              return { error: 'File not found' };
            },
          };
        }
        throw new Error('Network dropped during POST');
      }
      return {
        ok: true,
        status: method === 'POST' ? 201 : 200,
        async json() {
          return { ...JSON.parse(opts.body).document, revision: 1, updatedAt: new Date().toISOString() };
        },
      };
    };

    let badge = 'saved';
    let offline = false;
    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: (b) => { badge = b; },
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: (o) => { offline = o; },
      onDocMetadataSynced: (id, rev) => { if (doc.id === id) doc.revision = rev; },
      normalizeDocument,
    });
    sm.recordServerDoc(doc);

    doc.name = 'Edit During Cold Start + Drop';
    await sm.persistDocument(doc, true);

    assert.equal(offline, true);
    assert.equal(badge, 'local');
    assert.equal(lsReadDirtyMap()[doc.id]?.createdOffline, true);
    assert.deepEqual(
      calls.map((c) => c.method),
      ['PUT', 'POST']
    );

    // Next save when online should go straight to POST (no wasted 404 PUT)
    calls.length = 0;
    phase = 'online';
    doc.name = 'Edit After Reconnect';
    await sm.persistDocument(doc, true);

    assert.equal(offline, false);
    assert.equal(badge, 'saved');
    assert.equal(doc.revision, 1);
    assert.equal(lsReadDirtyMap()[doc.id], undefined);
    assert.deepEqual(
      calls.map((c) => c.method),
      ['POST']
    );
  });

  it('surfaces conflict banner when PUT 404 fallback POST hits 409 from concurrent creator', async () => {
    const doc = createEmptyDocument('ConcurrentRecreate');
    doc.id = 'doc_put404_post409';
    doc.revision = 2;

    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (method === 'PUT') {
        return { ok: false, status: 404, async json() { return { error: 'File not found' }; } };
      }
      if (method === 'POST') {
        return { ok: false, status: 409, async json() { return { error: 'File ID already exists' }; } };
      }
      return { ok: true, status: 200, async json() { return { ...doc, revision: 4 }; } };
    };

    let badge = 'saved';
    const conflicts = [];
    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: (b) => { badge = b; },
      onToast: () => {},
      onConflict: (id, rev) => conflicts.push({ id, rev }),
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
      normalizeDocument,
    });
    sm.recordServerDoc(doc);

    doc.name = 'Competing Local Edit';
    await sm.persistDocument(doc, true);

    assert.equal(badge, 'conflict');
    assert.deepEqual(conflicts, [{ id: doc.id, rev: 4 }]);
    assert.equal(lsReadDirtyMap()[doc.id]?.conflictRevision, 4);
  });

  it('persists createdOffline across SyncManager reload and clears it on POST 409', async () => {
    const doc = createEmptyDocument('ReloadOfflineRecover');
    doc.id = 'doc_reload_offline_recover';
    doc.revision = 2;

    let phase = 'put404_postOffline';
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push({ url, method });
      if (phase === 'put404_postOffline') {
        if (method === 'PUT') {
          return { ok: false, status: 404, async json() { return { error: 'File not found' }; } };
        }
        throw new Error('Network unreachable');
      }
      if (method === 'POST') {
        return {
          ok: false,
          status: 409,
          async json() {
            return { error: 'File ID already exists', currentRevision: 5, currentLineage: 'lin-5' };
          },
        };
      }
      return { ok: true, status: 200, async json() { return { ...doc, name: 'Server Concurrent Edit', revision: 5 }; } };
    };

    const makeMgr = (conflicts = []) =>
      createSyncManager({
        getActiveDocId: () => doc.id,
        getConflictDocId: () => null,
        getConflictRevision: () => undefined,
        onBadgeChange: () => {},
        onToast: () => {},
        onConflict: (id, rev) => conflicts.push({ id, rev }),
        onClearConflict: () => {},
        onOfflineChange: () => {},
        onDocMetadataSynced: () => {},
        normalizeDocument,
      });

    const sm1 = makeMgr();
    sm1.recordServerDoc(doc);
    doc.name = 'Offline Edit';
    await sm1.persistDocument(doc, true);
    assert.equal(lsReadDirtyMap()[doc.id]?.createdOffline, true);

    // Simulate page reload with a brand-new SyncManager instance
    calls.length = 0;
    phase = 'reconnect_409';
    const conflicts = [];
    const sm2 = makeMgr(conflicts);
    await sm2.syncDirtyDocuments();

    assert.deepEqual(
      calls.map((c) => c.method),
      ['POST', 'GET']
    );
    assert.deepEqual(conflicts, [{ id: doc.id, rev: 5 }]);
    assert.equal(lsReadDirtyMap()[doc.id]?.createdOffline, false);
    assert.equal(lsReadDirtyMap()[doc.id]?.conflictRevision, 5);
  });

  it('does not leak pendingOfflineCreations on cancelPendingSaves or classify 403 as offline', async () => {
    const doc = createEmptyDocument('CancelAnd403');
    doc.id = 'doc_cancel_403';
    doc.revision = 1;

    let releasePost;
    let signalPostStarted;
    const postStarted = new Promise((r) => {
      signalPostStarted = r;
    });
    let mode = 'hang_post';
    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      calls.push({ url, method });
      if (mode === 'hang_post') {
        if (method === 'PUT') {
          return { ok: false, status: 404, async json() { return { error: 'File not found' }; } };
        }
        signalPostStarted();
        await new Promise((r) => {
          releasePost = r;
        });
        return { ok: true, status: 201, async json() { return { ...doc, revision: 1 }; } };
      }
      return { ok: false, status: 403, async json() { return { error: 'Forbidden' }; } };
    };

    let badge = 'saved';
    let offline = false;
    const toasts = [];
    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: (b) => { badge = b; },
      onToast: (msg, variant) => toasts.push({ msg, variant }),
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: (o) => { offline = o; },
      onDocMetadataSynced: () => {},
      normalizeDocument,
    });
    sm.recordServerDoc(doc);

    doc.name = 'Edit 1';
    const p1 = sm.persistDocument(doc, true);
    await postStarted;

    const cancelP = sm.cancelPendingSaves(doc.id);
    releasePost();
    await Promise.all([p1, cancelP]);

    // Subsequent save must send PUT (pendingOfflineCreations must not have leaked),
    // and 403 must surface error badge without entering offline mode or setting createdOffline.
    calls.length = 0;
    mode = 'forbid';
    doc.name = 'Edit After Cancel';
    await sm.persistDocument(doc, true);

    assert.deepEqual(
      calls.map((c) => c.method),
      ['PUT']
    );
    assert.equal(offline, false);
    assert.equal(badge, 'error');
    assert.equal(Boolean(lsReadDirtyMap()[doc.id]?.createdOffline), false);
    assert.match(toasts.at(-1)?.msg || '', /Forbidden/);
  });

  it('guards dirtyMap against prototype keys and allows clearing sticky createdOffline', () => {
    const map = lsReadDirtyMap();
    assert.equal(Object.hasOwn(map, 'toString'), false);
    assert.equal(lsMarkDirty('__proto__', { createdOffline: true }), false);
    assert.equal(lsMarkDirty('toString', { createdOffline: true }), true);
    assert.equal(lsReadDirtyMap().toString?.createdOffline, true);
    assert.equal(lsMarkDirty('toString', { createdOffline: false }), true);
    assert.equal(lsReadDirtyMap().toString?.createdOffline, false);
  });

  it('does not let quota rollback replay a stale cached snapshot over a newer server save', async () => {
    let quotaBlocked = false;
    const store = installMockLocalStorage({
      failOnKey: (k, v) =>
        quotaBlocked && (k.startsWith('figma_clone_doc_v1_') || (k === 'figma_clone_dirty_v1' && v.length >= (store.get(k)?.length || 0))),
    });

    const doc = createEmptyDocument('QuotaStaleReplay');
    doc.id = 'doc_quota_stale_replay';
    doc.revision = 1;

    let serverDoc = { ...structuredClone(doc), revision: 1, lineage: 'lin-1' };
    let online = false;
    globalThis.fetch = async (url, opts = {}) => {
      if (!online) throw new Error('Offline');
      const method = opts.method || 'GET';
      if (method === 'GET' && url === '/api/files') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
          async json() { return { files: [serverDoc] }; },
        };
      }
      if (method === 'PUT') {
        const body = JSON.parse(opts.body);
        serverDoc = { ...body, revision: serverDoc.revision + 1, updatedAt: new Date().toISOString() };
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
          async json() { return serverDoc; },
        };
      }
      return { ok: true, status: 200, async json() { return serverDoc; } };
    };

    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: () => {},
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: (id, rev) => { if (doc.id === id) doc.revision = rev; },
      normalizeDocument,
    });
    sm.recordServerDoc(serverDoc, 'store-1');

    // Edit 1 while offline succeeds in writing 1-shape dirty snapshot to localStorage
    doc.name = 'Edit 1 Old Snapshot';
    await sm.persistDocument(doc, true);
    assert.equal(lsReadDoc(doc.id).name, 'Edit 1 Old Snapshot');

    // Edit 2 hits localStorage quota (rollback preserves Edit 1 snapshot), then network comes back and Edit 2 succeeds on server
    quotaBlocked = true;
    online = true;
    doc.name = 'Edit 2 Newer Server State';
    await sm.persistDocument(doc, true);
    assert.equal(serverDoc.name, 'Edit 2 Newer Server State');
    assert.equal(serverDoc.revision, 2);

    // Refreshing Home (syncDirtyDocuments) must NOT replay Edit 1 over Edit 2!
    const refreshed = await sm.refreshFilesList();
    assert.equal(serverDoc.name, 'Edit 2 Newer Server State');
    assert.equal(serverDoc.revision, 2);
    assert.equal(refreshed.files[0].name, 'Edit 2 Newer Server State');
    assert.deepEqual(lsReadDirtyMap(), {});
  });

  it('restores prior localStorage body on lsSaveDirtyAtomically quota failure and adopts own-write POST 409', async () => {
    let failDirty = false;
    installMockLocalStorage({
      failOnKey: (k) => failDirty && k === 'figma_clone_dirty_v1',
    });
    const prevDoc = createEmptyDocument('Prior Safe Copy');
    prevDoc.id = 'doc_atomic_restore';
    assert.equal(lsSaveDirtyAtomically(prevDoc, { editGen: 1, editToken: 'tok-prev' }).ok, true);

    failDirty = true;
    const nextDoc = structuredClone(prevDoc);
    nextDoc.name = 'Failing Newer Copy';
    const failed = lsSaveDirtyAtomically(nextDoc, { editGen: 2, editToken: 'tok-next' });
    assert.equal(failed.ok, false);
    assert.equal(lsReadDoc(prevDoc.id).name, 'Prior Safe Copy');

    // Own-write POST 409 with identical content adopts server doc quietly without conflict
    installMockLocalStorage();
    const offlineDoc = createEmptyDocument('Own Write Offline');
    offlineDoc.id = 'doc_own_write_409';
    offlineDoc.revision = 1;
    let badge = 'local';
    const conflicts = [];
    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (method === 'POST') {
        return { ok: false, status: 409, headers: new Headers(), async json() { return { error: 'File ID already exists', currentRevision: 1 }; } };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
        async json() { return { ...offlineDoc, revision: 1, lineage: 'lin-own' }; },
      };
    };
    const sm = createSyncManager({
      getActiveDocId: () => offlineDoc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: (b) => { badge = b; },
      onToast: () => {},
      onConflict: (id, rev) => conflicts.push({ id, rev }),
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
      normalizeDocument,
    });
    sm.recordCreatedOffline(offlineDoc);
    await sm.persistDocument(offlineDoc, true);
    assert.equal(badge, 'saved');
    assert.deepEqual(conflicts, []);
    assert.deepEqual(lsReadDirtyMap(), {});
  });

  it('does not clear another tab dirty entry read during syncDirtyDocuments when this tab has higher editGen', async () => {
    installMockLocalStorage();
    const doc = createEmptyDocument('CrossTabSyncToken');
    doc.id = 'doc_cross_tab_sync_tok';
    doc.revision = 1;

    let failPut = false;
    const putNames = [];
    globalThis.fetch = async (url, opts = {}) => {
      const method = opts.method || 'GET';
      if (method === 'PUT') {
        const body = JSON.parse(opts.body);
        if (failPut) {
          return { ok: false, status: 400, headers: new Headers(), async json() { return { error: 'Bad request' }; } };
        }
        putNames.push(body.name);
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
          async json() { return { ...body, revision: 2, lineage: 'lin-1' }; },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
        async json() { return { ...JSON.parse(opts.body), revision: 2, lineage: 'lin-1' }; },
      };
    };

    const smA = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: () => {},
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: () => {},
      normalizeDocument,
    });
    smA.recordServerDoc(doc, 'store-1');
    // Advance Tab A's docEditGen to 2
    doc.name = 'Tab A Edit 1';
    await smA.persistDocument(doc, true);
    doc.name = 'Tab A Edit 2';
    await smA.persistDocument(doc, true);

    // Tab B writes a dirty edit (editGen: 1, foreign editToken) and closes before syncing
    lsSaveDirtyAtomically({ ...doc, name: 'Tab B Unsynced Edit', revision: 2 }, {
      createdOffline: false,
      editGen: 1,
      editToken: 'foreign-tab-b-token',
      storeId: 'store-1',
    });

    // Tab A tries syncDirtyDocuments when PUT transiently fails 400, then retries:
    // Tab B's dirty marker must NOT be cleared without uploading, and second sync must PUT Tab B's edit!
    failPut = true;
    await smA.syncDirtyDocuments();
    assert.ok(lsReadDirtyMap()[doc.id], 'Foreign tab dirty entry must survive failed sync');
    assert.equal(lsReadDirtyMap()[doc.id].editToken, 'foreign-tab-b-token');

    failPut = false;
    await smA.syncDirtyDocuments();
    assert.equal(putNames.at(-1), 'Tab B Unsynced Edit');
    assert.deepEqual(lsReadDirtyMap(), {});
  });

  it('does not replay opened prior-session dirty snapshot after quota-failed edit succeeds', async () => {
    let quotaBlocked = false;
    const store = installMockLocalStorage({
      failOnKey: (k, v) =>
        quotaBlocked && (k.startsWith('figma_clone_doc_v1_') || (k === 'figma_clone_dirty_v1' && v.length >= (store.get(k)?.length || 0))),
    });
    const doc = createEmptyDocument('OpenedUnsyncedQuota');
    doc.id = 'doc_opened_unsynced_quota';
    doc.revision = 1;
    let serverDoc = { ...structuredClone(doc), revision: 1, lineage: 'lin-1' };
    let online = false;

    globalThis.fetch = async (url, opts = {}) => {
      if (!online) throw new Error('Offline');
      const method = opts.method || 'GET';
      if (method === 'GET' && url === '/api/files') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
          async json() { return { files: [serverDoc] }; },
        };
      }
      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
          async json() { return serverDoc; },
        };
      }
      const body = JSON.parse(opts.body);
      serverDoc = { ...body, revision: serverDoc.revision + 1, lineage: 'lin-1' };
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'x-openfig-store-id': 'store-1' }),
        async json() { return serverDoc; },
      };
    };

    // Prior session left an unsynced dirty edit in localStorage
    lsSaveDirtyAtomically({ ...doc, name: 'Prior Unsynced 1-Shape' }, {
      createdOffline: false,
      editGen: 1,
      editToken: 'prior-tab-token',
      storeId: 'store-1',
    });

    const sm = createSyncManager({
      getActiveDocId: () => doc.id,
      getConflictDocId: () => null,
      getConflictRevision: () => undefined,
      onBadgeChange: () => {},
      onToast: () => {},
      onConflict: () => {},
      onClearConflict: () => {},
      onOfflineChange: () => {},
      onDocMetadataSynced: (id, rev) => { if (doc.id === id) doc.revision = rev; },
      normalizeDocument,
    });

    // Open while offline -> must not mark unpersisted edits
    const opened = await sm.loadFile(doc.id);
    assert.equal(opened.doc.name, 'Prior Unsynced 1-Shape');
    assert.equal(sm.hasUnpersistedEdits(doc.id), false);

    // Go online, make a 2-shape edit that fails localStorage quota, and succeed on server
    online = true;
    quotaBlocked = true;
    opened.doc.name = 'Newer 2-Shape Server State';
    await sm.persistDocument(opened.doc, true);
    assert.equal(serverDoc.name, 'Newer 2-Shape Server State');

    // Home refresh must NOT replay 'Prior Unsynced 1-Shape'
    const refreshed = await sm.refreshFilesList();
    assert.equal(serverDoc.name, 'Newer 2-Shape Server State');
    assert.equal(refreshed.files[0].name, 'Newer 2-Shape Server State');
    assert.deepEqual(lsReadDirtyMap(), {});
  });
});
