import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { createEmptyDocument, normalizeDocument } from '../src/model/schema.js';
import {
  configureStorage,
  lsReadDirtyMap,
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
    assert.ok(store.size >= 0);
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
});
