import {
  makeEditToken,
  lsReadDirtyMap,
  lsMarkDirty,
  lsClearDirty,
  lsReadDoc,
  lsSaveDoc,
  lsSaveDirtyAtomically,
  lsDeleteDoc,
  apiFetch,
} from './storage.js';

export function createSyncManager({
  getActiveDocId,
  getConflictDocId,
  getConflictRevision,
  onBadgeChange,
  onToast,
  onConflict,
  onClearConflict,
  onOfflineChange,
  onDocMetadataSynced,
}) {
  const docEditGen = new Map();
  const docEditTokens = new Map();
  const docEpoch = new Map();
  const lastConfirmedRevision = new Map();
  const lastPersistedGen = new Map();
  const lsSavedTokens = new Map();
  const pendingSaveTimers = new Map();
  const saveQueues = new Map();
  const pendingOfflineCreations = new Set();
  const replacingDocs = new Set();

  function getEpoch(docId) {
    return docEpoch.get(docId) || 0;
  }

  function getEditGen(docId) {
    return docEditGen.get(docId) || 0;
  }

  function initDoc(doc) {
    if (!doc?.id) return;
    lastConfirmedRevision.set(doc.id, Number(doc.revision) || 1);
    if (!docEditGen.has(doc.id)) docEditGen.set(doc.id, 0);
    if (!lastPersistedGen.has(doc.id)) lastPersistedGen.set(doc.id, 0);
  }

  function recordServerDoc(doc) {
    if (!doc?.id) return;
    const rev = Number(doc.revision) || 1;
    const token = makeEditToken();
    pendingOfflineCreations.delete(doc.id);
    replacingDocs.delete(doc.id);
    lastConfirmedRevision.set(doc.id, rev);
    docEditGen.set(doc.id, 0);
    lastPersistedGen.set(doc.id, 0);
    docEditTokens.set(doc.id, token);
    const lsRes = lsSaveDoc(doc, { editGen: 0, editToken: token });
    if (lsRes.ok) lsSavedTokens.set(doc.id, token);
    else lsSavedTokens.delete(doc.id);
    lsClearDirty(doc.id);
  }

  function recordCreatedOffline(doc) {
    if (!doc?.id) return { ok: false, error: 'Missing document' };
    const token = makeEditToken();
    pendingOfflineCreations.add(doc.id);
    docEditGen.set(doc.id, 1);
    docEditTokens.set(doc.id, token);
    const atomicRes = lsSaveDirtyAtomically(doc, {
      createdOffline: true,
      updatedAt: doc.updatedAt,
      editGen: 1,
      editToken: token,
    });
    if (atomicRes.ok) {
      lsSavedTokens.set(doc.id, token);
      lastPersistedGen.set(doc.id, 1);
      return { ok: true };
    }
    lsSavedTokens.delete(doc.id);
    lastPersistedGen.set(doc.id, 0);
    return { ok: false, error: atomicRes.error };
  }

  function setConfirmedRevision(docId, rev) {
    lastConfirmedRevision.set(docId, Number(rev) || 1);
  }

  function hasUnpersistedEdits(docId) {
    if (!docId) return false;
    return (docEditGen.get(docId) || 0) > (lastPersistedGen.get(docId) || 0);
  }

  /**
   * Cancel any pending debounce timer and invalidate all queued / in-flight
   * saves for docId (e.g. before Load latest or Delete).
   */
  async function cancelPendingSaves(docId) {
    if (!docId) return;
    docEpoch.set(docId, getEpoch(docId) + 1);
    const pending = pendingSaveTimers.get(docId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingSaveTimers.delete(docId);
    }
    const q = saveQueues.get(docId);
    if (q) {
      await q.catch(() => {});
    }
  }

  async function beginReplace(docId) {
    if (!docId) return 0;
    replacingDocs.add(docId);
    await cancelPendingSaves(docId);
    return getEditGen(docId);
  }

  function endReplace(docId) {
    if (!docId) return;
    replacingDocs.delete(docId);
  }

  function enqueueDocSave(
    docSnapshot,
    { editGen = 0, editToken = null, epoch = 0, keepalive = false } = {}
  ) {
    const docId = docSnapshot.id;
    const prev = saveQueues.get(docId) || Promise.resolve();
    const next = prev
      .then(() => {
        if (epoch !== getEpoch(docId)) return;
        return executeDocSave(docSnapshot, { editGen, editToken, epoch, keepalive });
      })
      .catch(() => {});
    const tracked = next.finally(() => {
      if (saveQueues.get(docId) === tracked) {
        saveQueues.delete(docId);
      }
    });
    saveQueues.set(docId, tracked);
    return tracked;
  }

  async function executeDocSave(
    docSnapshot,
    { editGen = 0, editToken = null, epoch = 0, keepalive = false } = {}
  ) {
    const docId = docSnapshot.id;
    if (epoch !== getEpoch(docId)) return;

    const dirtyMap = lsReadDirtyMap();
    const dirtyEntry = dirtyMap[docId];
    const createdOffline = Boolean(
      dirtyEntry?.createdOffline || pendingOfflineCreations.has(docId)
    );
    const lsMatchesSnapshot = Boolean(editToken && lsSavedTokens.get(docId) === editToken);

    if (getActiveDocId() === docId) {
      onBadgeChange('saving');
    }

    try {
      let saved;
      if (createdOffline) {
        try {
          const res = await apiFetch('/api/files', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ document: docSnapshot }),
            keepalive,
          });
          saved = await res.json();
        } catch (postErr) {
          if (postErr.status === 409) {
            if (epoch !== getEpoch(docId)) return;
            const revToSend = lastConfirmedRevision.get(docId) ?? docSnapshot.revision ?? 1;
            const putRes = await apiFetch(`/api/files/${encodeURIComponent(docId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...docSnapshot, revision: revToSend }),
              keepalive,
            });
            saved = await putRes.json();
          } else {
            throw postErr;
          }
        }
      } else {
        const revToSend = lastConfirmedRevision.get(docId) ?? docSnapshot.revision ?? 1;
        const payload = { ...docSnapshot, revision: revToSend };
        const res = await apiFetch(`/api/files/${encodeURIComponent(docId)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          keepalive,
        });
        saved = await res.json();
      }

      if (epoch !== getEpoch(docId)) return;

      pendingOfflineCreations.delete(docId);
      lastConfirmedRevision.set(docId, Number(saved.revision) || 1);
      lastPersistedGen.set(docId, Math.max(lastPersistedGen.get(docId) || 0, editGen));

      if (lsMatchesSnapshot && editToken) {
        const currentLs = lsReadDoc(docId);
        if (currentLs && currentLs._editToken === editToken) {
          currentLs.revision = saved.revision;
          currentLs.updatedAt = saved.updatedAt;
          lsSaveDoc(currentLs, { editGen, editToken });
        }
      }

      const latestEditGen = docEditGen.get(docId) || 0;
      const isLatestInTab = editGen >= latestEditGen && !pendingSaveTimers.has(docId);
      if (isLatestInTab) {
        const currentDirty = lsReadDirtyMap()[docId];
        if (!currentDirty || !currentDirty.editToken || currentDirty.editToken === editToken) {
          lsClearDirty(docId);
        }
      }

      onOfflineChange(false);
      if (getActiveDocId() === docId) {
        onDocMetadataSynced(docId, saved.revision, saved.updatedAt);
        onClearConflict();
        if (isLatestInTab) {
          onBadgeChange('saved');
        }
      }
    } catch (err) {
      if (epoch !== getEpoch(docId)) return;

      if (err.status === 409) {
        pendingOfflineCreations.delete(docId);
        const currentRevision = err.data?.currentRevision;
        if (lsMatchesSnapshot && editToken) {
          const currentLs = lsReadDoc(docId);
          if (currentLs && currentLs._editToken === editToken) {
            lsMarkDirty(docId, {
              createdOffline: false,
              updatedAt: docSnapshot.updatedAt,
              editGen,
              editToken,
              conflictRevision: currentRevision,
            });
          }
        }
        if (getActiveDocId() === docId) {
          onBadgeChange('conflict');
          onConflict(docId, currentRevision);
        }
        return;
      }

      if (err.status === 404 || err.status === 400 || err.status === 413) {
        if (getActiveDocId() === docId) {
          onBadgeChange('error');
          onToast(
            err.status === 404
              ? 'Save failed: file was deleted on server'
              : `Save failed: ${err.message}`,
            'error',
            5000
          );
        }
        return;
      }

      onOfflineChange(true);
      if (createdOffline) {
        pendingOfflineCreations.add(docId);
      }
      if (lsMatchesSnapshot && editToken) {
        const currentDirty = lsReadDirtyMap()[docId];
        let markedOk = true;
        if (!currentDirty || !currentDirty.editToken || currentDirty.editToken === editToken) {
          markedOk = lsMarkDirty(docId, {
            createdOffline,
            updatedAt: docSnapshot.updatedAt,
            editGen,
            editToken,
          });
        }
        if (!markedOk) {
          lsDeleteDoc(docId);
          lsSavedTokens.delete(docId);
          if (lastPersistedGen.get(docId) === editGen) {
            lastPersistedGen.set(docId, 0);
          }
          if (getActiveDocId() === docId) {
            onBadgeChange('error');
            onToast('Save failed: server unreachable and browser storage quota exceeded', 'error', 5000);
          }
          return;
        }
        if (getActiveDocId() === docId && editGen >= (docEditGen.get(docId) || 0)) {
          onBadgeChange('local');
        }
      } else if (getActiveDocId() === docId) {
        onBadgeChange('error');
        onToast('Save failed: server unreachable and browser storage quota exceeded', 'error', 5000);
      }
    }
  }

  function persistDocument(doc, immediate = false, isOffline = false) {
    if (!doc || replacingDocs.has(doc.id)) return Promise.resolve();
    const docId = doc.id;
    const nextGen = (docEditGen.get(docId) || 0) + 1;
    const editToken = makeEditToken();
    const epoch = getEpoch(docId);
    const createdOffline = pendingOfflineCreations.has(docId) || Boolean(lsReadDirtyMap()[docId]?.createdOffline);

    docEditGen.set(docId, nextGen);
    docEditTokens.set(docId, editToken);

    doc.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(doc);

    const atomicRes = lsSaveDirtyAtomically(snapshot, {
      createdOffline,
      updatedAt: snapshot.updatedAt,
      editGen: nextGen,
      editToken,
      conflictRevision: getConflictDocId() === docId ? getConflictRevision() : undefined,
    });

    if (atomicRes.ok) {
      lsSavedTokens.set(docId, editToken);
      lastPersistedGen.set(docId, Math.max(lastPersistedGen.get(docId) || 0, nextGen));
      onBadgeChange('saving');
    } else {
      lsSavedTokens.delete(docId);
      onBadgeChange(isOffline ? 'error' : 'saving');
    }

    const prevPending = pendingSaveTimers.get(docId);
    if (prevPending) {
      clearTimeout(prevPending.timer);
      pendingSaveTimers.delete(docId);
    }

    if (immediate) {
      return enqueueDocSave(snapshot, { editGen: nextGen, editToken, epoch });
    }

    const timer = setTimeout(() => {
      const entry = pendingSaveTimers.get(docId);
      if (!entry) return;
      pendingSaveTimers.delete(docId);
      enqueueDocSave(entry.snapshot, {
        editGen: entry.editGen,
        editToken: entry.editToken,
        epoch: entry.epoch,
      });
    }, 280);

    pendingSaveTimers.set(docId, { timer, snapshot, editGen: nextGen, editToken, epoch });
    return Promise.resolve();
  }

  async function flushAll({ keepalive = false } = {}) {
    const flushes = [];
    for (const [docId, entry] of pendingSaveTimers.entries()) {
      clearTimeout(entry.timer);
      pendingSaveTimers.delete(docId);
      flushes.push(
        enqueueDocSave(entry.snapshot, {
          editGen: entry.editGen,
          editToken: entry.editToken,
          epoch: entry.epoch,
          keepalive,
        })
      );
    }
    for (const p of saveQueues.values()) {
      flushes.push(p);
    }
    if (flushes.length > 0) {
      await Promise.allSettled(flushes);
    }
  }

  async function syncDirtyDocuments() {
    const dirtyMap = lsReadDirtyMap();
    const dirtyIds = Object.keys(dirtyMap);
    for (const id of dirtyIds) {
      const entry = dirtyMap[id];
      if (entry?.conflictRevision) continue;
      const localDoc = lsReadDoc(id);
      if (!localDoc) {
        lsClearDirty(id);
        continue;
      }
      if (entry?.createdOffline) pendingOfflineCreations.add(id);
      const gen = Number(entry?.editGen || localDoc._editGen || 1);
      const token = entry?.editToken || localDoc._editToken || makeEditToken();
      const epoch = getEpoch(id);
      docEditGen.set(id, Math.max(docEditGen.get(id) || 0, gen));
      docEditTokens.set(id, token);
      lsSavedTokens.set(id, token);
      if (!lastConfirmedRevision.has(id) && localDoc.revision) {
        lastConfirmedRevision.set(id, Number(localDoc.revision));
      }
      await enqueueDocSave(localDoc, { editGen: gen, editToken: token, epoch });
    }
  }

  async function cancelForDelete(docId) {
    pendingOfflineCreations.delete(docId);
    replacingDocs.delete(docId);
    return cancelPendingSaves(docId);
  }

  return {
    initDoc,
    getEditGen,
    beginReplace,
    endReplace,
    recordServerDoc,
    recordCreatedOffline,
    setConfirmedRevision,
    hasUnpersistedEdits,
    cancelPendingSaves,
    persistDocument,
    flushAll,
    syncDirtyDocuments,
    cancelForDelete,
  };
}
