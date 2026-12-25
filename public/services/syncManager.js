import {
  makeEditToken,
  lsReadIndex,
  lsReadDirtyMap,
  lsMarkDirty,
  lsClearDirty,
  lsReadDoc,
  lsSaveDoc,
  lsSaveDirtyAtomically,
  lsDeleteDoc,
  summarizeLocalDoc,
  lsListSummaries,
  isOfflineError,
  apiFetch,
} from './storage.js';

function getResponseStoreId(res) {
  return res?.headers?.get?.('x-openfig-store-id') || null;
}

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
  normalizeDocument = (d) => d,
}) {
  const docEditGen = new Map();
  const docEditTokens = new Map();
  const tabEditTokens = new Set();
  const docEpoch = new Map();
  const lastConfirmedRevision = new Map();
  const lastConfirmedLineage = new Map();
  const lastConfirmedStoreId = new Map();
  const conflictTargets = new Map();
  const lastPersistedGen = new Map();
  const lastSaveOutcomes = new Map();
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

  function registerTabToken(token) {
    if (token) tabEditTokens.add(token);
    return token;
  }

  function docsContentEqual(a, b) {
    if (!a || !b) return false;
    const na = normalizeDocument(a);
    const nb = normalizeDocument(b);
    const stripPageViewport = (pages) =>
      (Array.isArray(pages) ? pages : []).map(({ viewport: _vp, ...rest }) => rest);
    return (
      JSON.stringify({
        name: na.name,
        currentPageId: na.currentPageId,
        pages: stripPageViewport(na.pages),
        comments: na.comments,
        images: na.images,
      }) ===
      JSON.stringify({
        name: nb.name,
        currentPageId: nb.currentPageId,
        pages: stripPageViewport(nb.pages),
        comments: nb.comments,
        images: nb.images,
      })
    );
  }

  function initDoc(doc) {
    if (!doc?.id) return;
    lastConfirmedRevision.set(doc.id, Number(doc.revision) || 1);
    if (typeof doc.lineage === 'string' && doc.lineage) {
      lastConfirmedLineage.set(doc.id, doc.lineage);
    }
    if (typeof doc._storeId === 'string' && doc._storeId) {
      lastConfirmedStoreId.set(doc.id, doc._storeId);
    }
    if (!docEditGen.has(doc.id)) docEditGen.set(doc.id, 0);
    if (!lastPersistedGen.has(doc.id)) lastPersistedGen.set(doc.id, 0);
  }

  function recordServerDoc(doc, storeId = null) {
    if (!doc?.id) return;
    const rev = Number(doc.revision) || 1;
    const lineage = typeof doc.lineage === 'string' && doc.lineage ? doc.lineage : null;
    const resolvedStoreId =
      storeId || (typeof doc._storeId === 'string' && doc._storeId ? doc._storeId : null);
    const token = registerTabToken(makeEditToken());
    pendingOfflineCreations.delete(doc.id);
    replacingDocs.delete(doc.id);
    conflictTargets.delete(doc.id);
    lastConfirmedRevision.set(doc.id, rev);
    if (lineage) {
      lastConfirmedLineage.set(doc.id, lineage);
      doc.lineage = lineage;
    } else {
      lastConfirmedLineage.delete(doc.id);
    }
    if (resolvedStoreId) {
      lastConfirmedStoreId.set(doc.id, resolvedStoreId);
      doc._storeId = resolvedStoreId;
    } else {
      lastConfirmedStoreId.delete(doc.id);
    }
    docEditGen.set(doc.id, 0);
    lastPersistedGen.set(doc.id, 0);
    docEditTokens.set(doc.id, token);
    const lsRes = lsSaveDoc(doc, {
      editGen: 0,
      editToken: token,
      storeId: resolvedStoreId,
      lineage,
    });
    if (lsRes.ok) lsSavedTokens.set(doc.id, token);
    else lsSavedTokens.delete(doc.id);
    lsClearDirty(doc.id);
  }

  function recordCreatedOffline(doc) {
    if (!doc?.id) return { ok: false, error: 'Missing document' };
    const token = registerTabToken(makeEditToken());
    pendingOfflineCreations.add(doc.id);
    lastConfirmedLineage.delete(doc.id);
    lastConfirmedStoreId.delete(doc.id);
    delete doc.lineage;
    delete doc._storeId;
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

  function setConfirmedRevision(docId, rev, lineage = undefined, storeId = undefined) {
    const target = conflictTargets.get(docId);
    if (rev !== undefined && rev !== null) {
      lastConfirmedRevision.set(docId, Number(rev) || 1);
    }
    const resolvedLineage = lineage !== undefined ? lineage : target?.lineage;
    if (resolvedLineage) {
      lastConfirmedLineage.set(docId, resolvedLineage);
    }
    const resolvedStoreId = storeId !== undefined ? storeId : target?.storeId;
    if (resolvedStoreId) {
      lastConfirmedStoreId.set(docId, resolvedStoreId);
    }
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

  function enqueueDocTask(docId, epoch, fn) {
    const prev = saveQueues.get(docId) || Promise.resolve();
    const next = prev.then(
      () => {
        if (epoch !== getEpoch(docId)) return { cancelled: true };
        return fn();
      },
      () => {
        if (epoch !== getEpoch(docId)) return { cancelled: true };
        return fn();
      }
    );
    const safeTracked = next.catch(() => {});
    const tracked = safeTracked.finally(() => {
      if (saveQueues.get(docId) === tracked) {
        saveQueues.delete(docId);
      }
    });
    saveQueues.set(docId, tracked);
    return next;
  }

  function enqueueDocSave(
    docSnapshot,
    { editGen = 0, editToken = null, epoch = 0, keepalive = false } = {}
  ) {
    const docId = docSnapshot.id;
    return enqueueDocTask(docId, epoch, () =>
      executeDocSave(docSnapshot, { editGen, editToken, epoch, keepalive })
    ).catch(() => {});
  }

  async function populate409Details(postErr, docId, epoch) {
    if (postErr.data?.currentRevision !== undefined) {
      return null;
    }
    try {
      const getRes = await apiFetch(`/api/files/${encodeURIComponent(docId)}`);
      if (epoch !== getEpoch(docId)) return null;
      const existingDoc = await getRes.json();
      const getStoreId = getResponseStoreId(getRes);
      postErr.data = {
        ...(postErr.data || {}),
        currentRevision: existingDoc.revision,
        ...(existingDoc.lineage ? { currentLineage: existingDoc.lineage } : {}),
      };
      if (getStoreId && !postErr.storeId) postErr.storeId = getStoreId;
      return { existingDoc, storeId: getStoreId };
    } catch {
      return null;
    }
  }

  async function executeDocSave(
    docSnapshot,
    { editGen = 0, editToken = null, epoch = 0, keepalive = false } = {}
  ) {
    const docId = docSnapshot.id;
    if (epoch !== getEpoch(docId)) return;

    const dirtyMap = lsReadDirtyMap();
    const dirtyEntry = Object.hasOwn(dirtyMap, docId) ? dirtyMap[docId] : undefined;
    const createdOffline = Boolean(
      dirtyEntry?.createdOffline || pendingOfflineCreations.has(docId)
    );
    let usedCreate = createdOffline;
    const lsMatchesSnapshot = Boolean(editToken && lsSavedTokens.get(docId) === editToken);

    if (getActiveDocId() === docId) {
      onBadgeChange('saving');
    }

    try {
      let saved;
      let savedStoreId = null;

      if (createdOffline) {
        try {
          const res = await apiFetch('/api/files', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ document: docSnapshot }),
            keepalive,
          });
          savedStoreId = getResponseStoreId(res);
          saved = await res.json();
        } catch (postErr) {
          if (postErr.status === 409) {
            if (epoch !== getEpoch(docId)) return;
            // If POST actually succeeded earlier and response dropped (or sibling tab uploaded same doc),
            // adopt the matching server doc quietly instead of raising a bogus conflict against own write.
            let fetched = null;
            try {
              const getRes = await apiFetch(`/api/files/${encodeURIComponent(docId)}`);
              if (epoch !== getEpoch(docId)) return;
              const existingDoc = await getRes.json();
              const getStoreId = getResponseStoreId(getRes);
              if (docsContentEqual(docSnapshot, existingDoc)) {
                saved = existingDoc;
                savedStoreId = getStoreId || postErr.storeId;
              } else {
                fetched = { existingDoc, storeId: getStoreId };
              }
            } catch {
              // Fall back to conflict metadata from 409 error payload
            }
            if (!saved) {
              if (fetched) {
                postErr.data = {
                  ...(postErr.data || {}),
                  currentRevision: fetched.existingDoc.revision,
                  ...(fetched.existingDoc.lineage
                    ? { currentLineage: fetched.existingDoc.lineage }
                    : {}),
                };
                if (fetched.storeId && !postErr.storeId) postErr.storeId = fetched.storeId;
              }
              throw postErr;
            }
          } else {
            throw postErr;
          }
        }
      } else {
        const revToSend = lastConfirmedRevision.get(docId) ?? docSnapshot.revision ?? 1;
        const lineageToSend = lastConfirmedLineage.get(docId) ?? docSnapshot.lineage;
        const storeIdToSend = lastConfirmedStoreId.get(docId) ?? docSnapshot._storeId;
        const payload = {
          ...docSnapshot,
          revision: revToSend,
          ...(lineageToSend ? { expectedLineage: lineageToSend } : {}),
          ...(storeIdToSend ? { expectedStoreId: storeIdToSend } : {}),
        };
        try {
          const res = await apiFetch(`/api/files/${encodeURIComponent(docId)}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            keepalive,
          });
          savedStoreId = getResponseStoreId(res);
          saved = await res.json();
        } catch (putErr) {
          if (putErr.status === 404) {
            if (epoch !== getEpoch(docId)) return;
            const knownStoreId = lastConfirmedStoreId.get(docId) ?? docSnapshot._storeId ?? null;
            const responseStoreId = putErr.storeId || null;
            if (knownStoreId && responseStoreId && knownStoreId === responseStoreId) {
              throw putErr;
            }
            usedCreate = true;
            try {
              const postRes = await apiFetch('/api/files', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ document: docSnapshot }),
                keepalive,
              });
              savedStoreId = getResponseStoreId(postRes) || responseStoreId;
              saved = await postRes.json();
            } catch (postErr) {
              if (postErr.status === 409) {
                if (epoch !== getEpoch(docId)) return;
                await populate409Details(postErr, docId, epoch);
                if (epoch !== getEpoch(docId)) return;
              }
              throw postErr;
            }
          } else {
            throw putErr;
          }
        }
      }

      if (epoch !== getEpoch(docId)) return;

      const resolvedLineage =
        typeof saved.lineage === 'string' && saved.lineage ? saved.lineage : null;
      const resolvedStoreId = savedStoreId || docSnapshot._storeId || null;

      pendingOfflineCreations.delete(docId);
      conflictTargets.delete(docId);
      lastConfirmedRevision.set(docId, Number(saved.revision) || 1);
      if (resolvedLineage) lastConfirmedLineage.set(docId, resolvedLineage);
      else lastConfirmedLineage.delete(docId);
      if (resolvedStoreId) lastConfirmedStoreId.set(docId, resolvedStoreId);
      lastPersistedGen.set(docId, Math.max(lastPersistedGen.get(docId) || 0, editGen));

      const latestEditGen = docEditGen.get(docId) || 0;
      const isLatestInTab = editGen >= latestEditGen && !pendingSaveTimers.has(docId);

      if (lsMatchesSnapshot && editToken) {
        const currentLs = lsReadDoc(docId);
        if (currentLs && currentLs._editToken === editToken) {
          currentLs.revision = saved.revision;
          currentLs.updatedAt = saved.updatedAt;
          if (resolvedLineage) currentLs.lineage = resolvedLineage;
          if (resolvedStoreId) currentLs._storeId = resolvedStoreId;
          lsSaveDoc(currentLs, {
            editGen,
            editToken,
            storeId: resolvedStoreId,
            lineage: resolvedLineage,
          });
        }
      } else if (isLatestInTab) {
        // Current edit succeeded on server even though localStorage write had failed (e.g. quota rollback).
        // If localStorage holds an older superseded snapshot from THIS tab, replace or remove it so
        // syncDirtyDocuments() cannot later replay that stale snapshot over the server.
        const currentDirtyMap = lsReadDirtyMap();
        const currentDirty = Object.hasOwn(currentDirtyMap, docId)
          ? currentDirtyMap[docId]
          : undefined;
        if (currentDirty && tabEditTokens.has(currentDirty.editToken)) {
          const updatedToken = registerTabToken(makeEditToken());
          const updatedCache = lsSaveDoc(
            {
              ...docSnapshot,
              revision: saved.revision,
              updatedAt: saved.updatedAt,
              ...(resolvedLineage ? { lineage: resolvedLineage } : {}),
              ...(resolvedStoreId ? { _storeId: resolvedStoreId } : {}),
            },
            {
              editGen,
              editToken: updatedToken,
              storeId: resolvedStoreId,
              lineage: resolvedLineage,
            }
          );
          if (updatedCache.ok) {
            lsSavedTokens.set(docId, updatedToken);
            lsClearDirty(docId);
          } else {
            lsDeleteDoc(docId);
            lsSavedTokens.delete(docId);
          }
        }
      }

      if (isLatestInTab) {
        const currentDirtyMap = lsReadDirtyMap();
        const currentDirty = Object.hasOwn(currentDirtyMap, docId)
          ? currentDirtyMap[docId]
          : undefined;
        if (
          !currentDirty ||
          !currentDirty.editToken ||
          currentDirty.editToken === editToken ||
          tabEditTokens.has(currentDirty.editToken)
        ) {
          lsClearDirty(docId);
        }
      }

      lastSaveOutcomes.set(docId, { ok: true, offline: false, status: 200 });
      onOfflineChange(false);
      if (getActiveDocId() === docId) {
        onDocMetadataSynced(docId, saved.revision, saved.updatedAt, resolvedLineage, resolvedStoreId);
        onClearConflict();
        if (isLatestInTab) {
          onBadgeChange('saved');
        }
      }
    } catch (err) {
      if (epoch !== getEpoch(docId)) return;

      if (err.status === 409) {
        pendingOfflineCreations.delete(docId);
        onOfflineChange(false);
        const currentRevision = err.data?.currentRevision;
        const currentLineage = err.data?.currentLineage;
        const currentStoreId = err.storeId || null;
        conflictTargets.set(docId, {
          revision: currentRevision,
          lineage: currentLineage,
          storeId: currentStoreId,
        });
        if (lsMatchesSnapshot && editToken) {
          const currentLs = lsReadDoc(docId);
          if (currentLs && currentLs._editToken === editToken) {
            lsMarkDirty(docId, {
              createdOffline: false,
              updatedAt: docSnapshot.updatedAt,
              editGen,
              editToken,
              conflict: true,
              ...(currentRevision !== undefined ? { conflictRevision: currentRevision } : {}),
            });
          }
        }
        lastSaveOutcomes.set(docId, {
          ok: false,
          offline: false,
          status: 409,
          conflict: true,
          message: err.message,
        });
        if (getActiveDocId() === docId) {
          onBadgeChange('conflict');
          onConflict(docId, currentRevision, currentLineage, currentStoreId);
        }
        return;
      }

      if (!isOfflineError(err)) {
        onOfflineChange(false);
        const msg =
          err.status === 404
            ? 'Save failed: file was deleted on server'
            : `Save failed: ${err.message}`;
        lastSaveOutcomes.set(docId, {
          ok: false,
          offline: false,
          status: err.status,
          message: msg,
        });
        if (getActiveDocId() === docId) {
          onBadgeChange('error');
          onToast(msg, 'error', 5000);
        }
        return;
      }

      onOfflineChange(true);
      if (usedCreate) {
        pendingOfflineCreations.add(docId);
      }
      if (lsMatchesSnapshot && editToken) {
        const currentDirtyMap = lsReadDirtyMap();
        const currentDirty = Object.hasOwn(currentDirtyMap, docId)
          ? currentDirtyMap[docId]
          : undefined;
        let markedOk = true;
        if (!currentDirty || !currentDirty.editToken || currentDirty.editToken === editToken) {
          markedOk = lsMarkDirty(docId, {
            createdOffline: usedCreate,
            updatedAt: docSnapshot.updatedAt,
            editGen,
            editToken,
          });
        }
        if (!markedOk) {
          lsSavedTokens.delete(docId);
          if (lastPersistedGen.get(docId) === editGen) {
            lastPersistedGen.set(docId, 0);
          }
          lastSaveOutcomes.set(docId, {
            ok: false,
            offline: true,
            quotaExceeded: true,
            message: 'Save failed: server unreachable and browser storage quota exceeded',
          });
          if (getActiveDocId() === docId) {
            onBadgeChange('error');
            onToast('Save failed: server unreachable and browser storage quota exceeded', 'error', 5000);
          }
          return;
        }
        lastSaveOutcomes.set(docId, { ok: true, offline: true });
        if (getActiveDocId() === docId && editGen >= (docEditGen.get(docId) || 0)) {
          onBadgeChange('local');
        }
      } else {
        lastSaveOutcomes.set(docId, {
          ok: false,
          offline: true,
          quotaExceeded: true,
          message: 'Save failed: server unreachable and browser storage quota exceeded',
        });
        if (getActiveDocId() === docId) {
          onBadgeChange('error');
          onToast('Save failed: server unreachable and browser storage quota exceeded', 'error', 5000);
        }
      }
    }
  }

  function persistDocument(doc, immediate = false, isOffline = false) {
    if (!doc || replacingDocs.has(doc.id)) return Promise.resolve();
    const docId = doc.id;
    const nextGen = (docEditGen.get(docId) || 0) + 1;
    const editToken = registerTabToken(makeEditToken());
    const epoch = getEpoch(docId);
    const dirtyMap = lsReadDirtyMap();
    const createdOffline =
      pendingOfflineCreations.has(docId) ||
      Boolean(Object.hasOwn(dirtyMap, docId) && dirtyMap[docId]?.createdOffline);

    docEditGen.set(docId, nextGen);
    docEditTokens.set(docId, editToken);

    doc.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(doc);
    const storeId = lastConfirmedStoreId.get(docId) || doc._storeId || undefined;
    const lineage = lastConfirmedLineage.get(docId) || doc.lineage || undefined;

    const atomicRes = lsSaveDirtyAtomically(snapshot, {
      createdOffline,
      updatedAt: snapshot.updatedAt,
      editGen: nextGen,
      editToken,
      storeId,
      lineage,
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
    const initialMap = lsReadDirtyMap();
    const dirtyIds = Object.keys(initialMap);
    for (const id of dirtyIds) {
      const dirtyMapNow = lsReadDirtyMap();
      const entry = Object.hasOwn(dirtyMapNow, id) ? dirtyMapNow[id] : undefined;
      if (!entry || entry.conflict || entry.conflictRevision) continue;
      const entryGen = Number(entry.editGen) || 0;
      if (entry.editToken && tabEditTokens.has(entry.editToken) && entryGen < (docEditGen.get(id) || 0)) {
        // Superseded by a newer in-tab edit (e.g. a quota-failed save that already persisted or is pending)
        if ((lastPersistedGen.get(id) || 0) > entryGen && !pendingSaveTimers.has(id)) {
          lsClearDirty(id);
        }
        continue;
      }
      const localDoc = lsReadDoc(id);
      if (!localDoc) {
        lsClearDirty(id);
        continue;
      }
      if (entry.createdOffline) pendingOfflineCreations.add(id);
      const gen = Math.max(docEditGen.get(id) || 0, Number(entry.editGen || localDoc._editGen || 1));
      const token = entry.editToken || localDoc._editToken || makeEditToken();
      const epoch = getEpoch(id);
      docEditGen.set(id, gen);
      docEditTokens.set(id, token);
      lsSavedTokens.set(id, token);
      if (!lastConfirmedRevision.has(id) && localDoc.revision) {
        lastConfirmedRevision.set(id, Number(localDoc.revision));
      }
      if (!lastConfirmedLineage.has(id) && localDoc.lineage) {
        lastConfirmedLineage.set(id, localDoc.lineage);
      }
      if (!lastConfirmedStoreId.has(id) && localDoc._storeId) {
        lastConfirmedStoreId.set(id, localDoc._storeId);
      }
      await enqueueDocSave(localDoc, { editGen: gen, editToken: token, epoch });
    }
  }

  async function refreshFilesList() {
    try {
      await syncDirtyDocuments();
      const res = await apiFetch('/api/files');
      const serverStoreId = getResponseStoreId(res);
      const data = await res.json();
      onOfflineChange(false);
      const serverFiles = Array.isArray(data.files) ? data.files : [];
      const serverById = new Map(serverFiles.map((f) => [f.id, f]));

      const dirtyMap = lsReadDirtyMap();
      const localIds = new Set([...lsReadIndex(), ...Object.keys(dirtyMap)]);
      for (const id of localIds) {
        const s = serverById.get(id);
        const dirtyEntry = Object.hasOwn(dirtyMap, id) ? dirtyMap[id] : null;
        if (s && !dirtyEntry) {
          continue;
        }
        const localDoc = lsReadDoc(id);
        if (!localDoc) {
          if (dirtyEntry) lsClearDirty(id);
          continue;
        }
        if (s) {
          const localTs = Date.parse(localDoc.updatedAt || 0) || 0;
          const serverTs = Date.parse(s.updatedAt || 0) || 0;
          if (dirtyEntry.conflict || dirtyEntry.conflictRevision || localTs >= serverTs) {
            serverById.set(id, summarizeLocalDoc(localDoc, dirtyEntry));
          } else {
            s._dirtyLocal = true;
          }
        } else {
          const isDeletedOnSameStore = Boolean(
            !dirtyEntry &&
              localDoc._storeId &&
              serverStoreId &&
              localDoc._storeId === serverStoreId
          );
          if (isDeletedOnSameStore) {
            lsDeleteDoc(id);
            continue;
          }
          serverById.set(id, summarizeLocalDoc(localDoc, dirtyEntry, { localOnly: true }));
        }
      }

      const files = Array.from(serverById.values()).sort(
        (a, b) =>
          (Date.parse(b.updatedAt || b.createdAt || 0) || 0) -
          (Date.parse(a.updatedAt || a.createdAt || 0) || 0)
      );
      return { files, offlineMode: false };
    } catch (err) {
      const offline = isOfflineError(err);
      onOfflineChange(offline);
      return { files: lsListSummaries(), offlineMode: offline };
    }
  }

  function reconcileServerAndLocalDoc(id, serverDoc, serverStoreId, latestLocalDoc, latestDirty) {
    const localRev = Number(latestLocalDoc?.revision) || 1;
    const serverRev = Number(serverDoc.revision) || 1;
    const lineageMismatch = Boolean(
      latestLocalDoc?.lineage &&
        serverDoc.lineage &&
        latestLocalDoc.lineage !== serverDoc.lineage
    );
    const storeMismatch = Boolean(
      latestLocalDoc?._storeId && serverStoreId && latestLocalDoc._storeId !== serverStoreId
    );

    if (latestDirty && latestLocalDoc) {
      if (
        latestDirty.conflict ||
        latestDirty.conflictRevision ||
        serverRev !== localRev ||
        lineageMismatch ||
        storeMismatch
      ) {
        if (
          latestDirty.conflict ||
          latestDirty.conflictRevision ||
          !docsContentEqual(latestLocalDoc, serverDoc)
        ) {
          const targetRev = serverRev || latestDirty.conflictRevision;
          conflictTargets.set(id, {
            revision: targetRev,
            lineage: serverDoc.lineage,
            storeId: serverStoreId,
          });
          return {
            doc: latestLocalDoc,
            conflict: {
              docId: id,
              currentRevision: targetRev,
              currentLineage: serverDoc.lineage,
              currentStoreId: serverStoreId,
            },
          };
        }
        recordServerDoc(serverDoc, serverStoreId);
        return { doc: serverDoc, conflict: null };
      }
      // Same revision, lineage, and storeId while local doc has unsynced edits:
      // always preserve local edits regardless of client/server clock skew.
      if (serverDoc.lineage) lastConfirmedLineage.set(id, serverDoc.lineage);
      if (serverStoreId) lastConfirmedStoreId.set(id, serverStoreId);
      return { doc: latestLocalDoc, conflict: null };
    }

    if (
      latestLocalDoc &&
      (storeMismatch || lineageMismatch || serverRev < localRev) &&
      !docsContentEqual(latestLocalDoc, serverDoc)
    ) {
      conflictTargets.set(id, {
        revision: serverRev,
        lineage: serverDoc.lineage,
        storeId: serverStoreId,
      });
      return {
        doc: latestLocalDoc,
        conflict: {
          docId: id,
          currentRevision: serverRev,
          currentLineage: serverDoc.lineage,
          currentStoreId: serverStoreId,
        },
      };
    }

    recordServerDoc(serverDoc, serverStoreId);
    return { doc: serverDoc, conflict: null };
  }

  function adoptOpenLocalDirtyEntry(id, localDoc) {
    if (!id || !localDoc) return;
    const dirtyMapNow = lsReadDirtyMap();
    const entry = Object.hasOwn(dirtyMapNow, id) ? dirtyMapNow[id] : undefined;
    if (!entry) return;
    const nextGen = Math.max(
      docEditGen.get(id) || 0,
      Number(entry.editGen || localDoc._editGen || 1)
    );
    docEditGen.set(id, nextGen);
    lastPersistedGen.set(id, Math.max(lastPersistedGen.get(id) || 0, nextGen));
    if (entry.editGen !== nextGen) {
      lsMarkDirty(id, { editGen: nextGen, updatedAt: entry.updatedAt });
    }
    if (entry.editToken) {
      registerTabToken(entry.editToken);
      docEditTokens.set(id, entry.editToken);
      lsSavedTokens.set(id, entry.editToken);
    }
  }

  async function loadFile(id) {
    const startEpoch = getEpoch(id);
    const cancelledResult = () => ({
      doc: null,
      conflict: null,
      toast: null,
      initialSaveError: false,
      suppressGenericInitialSaveToast: false,
      cancelled: true,
    });

    await flushAll();
    if (startEpoch !== getEpoch(id)) return cancelledResult();

    const dirtyMap = lsReadDirtyMap();
    const initialLocalDoc = lsReadDoc(id);
    let doc = null;
    let initialConflict = null;
    let toast = null;
    let initialSaveError = false;
    let suppressGenericInitialSaveToast = false;

    if (
      Object.hasOwn(dirtyMap, id) &&
      dirtyMap[id] &&
      initialLocalDoc &&
      !dirtyMap[id].conflict &&
      !dirtyMap[id].conflictRevision
    ) {
      await syncDirtyDocuments();
    }

    if (startEpoch !== getEpoch(id)) return cancelledResult();

    const latestLocalDoc = lsReadDoc(id);

    try {
      const res = await apiFetch(`/api/files/${encodeURIComponent(id)}`);
      if (startEpoch !== getEpoch(id)) return cancelledResult();
      const serverStoreId = getResponseStoreId(res);
      const rawServerDoc = await res.json();
      if (startEpoch !== getEpoch(id)) return cancelledResult();
      const serverDoc = normalizeDocument(rawServerDoc);
      if (typeof rawServerDoc.lineage === 'string' && rawServerDoc.lineage) {
        serverDoc.lineage = rawServerDoc.lineage;
      }
      onOfflineChange(false);

      const dirtyMapNow = lsReadDirtyMap();
      const latestDirty = Object.hasOwn(dirtyMapNow, id) ? dirtyMapNow[id] : undefined;
      const reconciled = reconcileServerAndLocalDoc(
        id,
        serverDoc,
        serverStoreId,
        latestLocalDoc,
        latestDirty
      );
      doc = reconciled.doc;
      initialConflict = reconciled.conflict;
    } catch (err) {
      if (startEpoch !== getEpoch(id)) return cancelledResult();
      if (err.status === 404) {
        if (!latestLocalDoc) {
          onOfflineChange(false);
          return {
            doc: null,
            conflict: null,
            toast: null,
            initialSaveError: false,
            suppressGenericInitialSaveToast: false,
          };
        }

        const dirtyMapNow = lsReadDirtyMap();
        const latestDirty = Object.hasOwn(dirtyMapNow, id) ? dirtyMapNow[id] : undefined;
        const isSameStoreDelete = Boolean(
          latestLocalDoc._storeId &&
            err.storeId &&
            latestLocalDoc._storeId === err.storeId &&
            !latestDirty?.createdOffline
        );

        if (isSameStoreDelete) {
          onOfflineChange(false);
          if (!latestDirty) {
            lsDeleteDoc(id);
            return {
              doc: null,
              conflict: null,
              toast: { message: 'File was deleted on server', variant: 'error' },
              initialSaveError: false,
              suppressGenericInitialSaveToast: false,
            };
          }
          return {
            doc: latestLocalDoc,
            conflict: null,
            toast: {
              message: 'File was deleted on server. Export or save a copy before closing.',
              variant: 'error',
            },
            initialSaveError: true,
            suppressGenericInitialSaveToast: true,
          };
        }

        const restoreOutcome = await enqueueDocTask(id, startEpoch, async () => {
          try {
            const postRes = await apiFetch('/api/files', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ document: latestLocalDoc }),
            });
            if (startEpoch !== getEpoch(id)) return { cancelled: true };
            const postStoreId = getResponseStoreId(postRes) || err.storeId;
            const rawSaved = await postRes.json();
            if (startEpoch !== getEpoch(id)) return { cancelled: true };
            const restoredDoc = normalizeDocument(rawSaved);
            if (typeof rawSaved.lineage === 'string' && rawSaved.lineage) {
              restoredDoc.lineage = rawSaved.lineage;
            }
            onOfflineChange(false);
            recordServerDoc(restoredDoc, postStoreId);
            return {
              doc: restoredDoc,
              conflict: null,
              toast: { message: 'Restored file from browser storage', variant: 'info' },
            };
          } catch (postErr) {
            if (startEpoch !== getEpoch(id)) return { cancelled: true };
            if (postErr.status === 409) {
              try {
                const retryRes = await apiFetch(`/api/files/${encodeURIComponent(id)}`);
                if (startEpoch !== getEpoch(id)) return { cancelled: true };
                const retryStoreId = getResponseStoreId(retryRes);
                const rawRetryDoc = await retryRes.json();
                if (startEpoch !== getEpoch(id)) return { cancelled: true };
                const retryDoc = normalizeDocument(rawRetryDoc);
                if (typeof rawRetryDoc.lineage === 'string' && rawRetryDoc.lineage) {
                  retryDoc.lineage = rawRetryDoc.lineage;
                }
                onOfflineChange(false);
                const retryDirtyMap = lsReadDirtyMap();
                const reconciled = reconcileServerAndLocalDoc(
                  id,
                  retryDoc,
                  retryStoreId,
                  latestLocalDoc,
                  Object.hasOwn(retryDirtyMap, id) ? retryDirtyMap[id] : undefined
                );
                return {
                  doc: reconciled.doc,
                  conflict: reconciled.conflict,
                  toast: null,
                };
              } catch (retryErr) {
                if (startEpoch !== getEpoch(id)) return { cancelled: true };
                if (isOfflineError(retryErr)) {
                  onOfflineChange(true);
                  const gen = Math.max(1, Number(latestLocalDoc._editGen) || 1);
                  const token = latestLocalDoc._editToken || makeEditToken();
                  const marked = lsMarkDirty(id, {
                    createdOffline: false,
                    updatedAt: latestLocalDoc.updatedAt,
                    editGen: gen,
                    editToken: token,
                  });
                  if (!marked) {
                    return {
                      doc: latestLocalDoc,
                      initialSaveError: true,
                      suppressGenericInitialSaveToast: true,
                      toast: {
                        message:
                          'Opened local copy, but browser storage quota is full. Export a backup copy before closing.',
                        variant: 'error',
                      },
                    };
                  }
                  return {
                    doc: latestLocalDoc,
                    toast: {
                      message: 'Opened local cached copy (server unreachable)',
                      variant: 'warning',
                    },
                  };
                }
                onOfflineChange(false);
                return {
                  doc: latestLocalDoc,
                  initialSaveError: true,
                  suppressGenericInitialSaveToast: true,
                  toast: {
                    message: `Failed to restore file on server: ${retryErr.message}`,
                    variant: 'error',
                  },
                };
              }
            }
            if (isOfflineError(postErr)) {
              onOfflineChange(true);
              pendingOfflineCreations.add(id);
              const gen = Math.max(1, Number(latestLocalDoc._editGen) || 1);
              const token = latestLocalDoc._editToken || makeEditToken();
              docEditGen.set(id, Math.max(docEditGen.get(id) || 0, gen));
              docEditTokens.set(id, token);
              const marked = lsMarkDirty(id, {
                createdOffline: true,
                updatedAt: latestLocalDoc.updatedAt,
                editGen: gen,
                editToken: token,
              });
              if (!marked) {
                return {
                  doc: latestLocalDoc,
                  initialSaveError: true,
                  suppressGenericInitialSaveToast: true,
                  toast: {
                    message:
                      'Opened local copy, but server is unreachable and browser storage quota is full. Export a backup copy before closing.',
                    variant: 'error',
                  },
                };
              }
              return {
                doc: latestLocalDoc,
                toast: {
                  message: 'Opened local cached copy (server unreachable)',
                  variant: 'warning',
                },
              };
            }
            onOfflineChange(false);
            return {
              doc: latestLocalDoc,
              initialSaveError: true,
              suppressGenericInitialSaveToast: true,
              toast: {
                message: `Failed to restore file on server: ${postErr.message}`,
                variant: 'error',
              },
            };
          }
        });

        if (restoreOutcome?.cancelled || startEpoch !== getEpoch(id)) {
          return cancelledResult();
        }
        doc = restoreOutcome.doc ?? null;
        initialConflict = restoreOutcome.conflict ?? null;
        toast = restoreOutcome.toast ?? null;
        initialSaveError = Boolean(restoreOutcome.initialSaveError);
        suppressGenericInitialSaveToast = Boolean(restoreOutcome.suppressGenericInitialSaveToast);
      } else {
        doc = latestLocalDoc;
        if (doc) {
          if (isOfflineError(err)) {
            onOfflineChange(true);
            toast = {
              message: 'Opened local cached copy (server unreachable)',
              variant: 'warning',
            };
          } else {
            onOfflineChange(false);
            initialSaveError = true;
            suppressGenericInitialSaveToast = true;
            toast = {
              message: `Failed to load file from server: ${err.message}`,
              variant: 'error',
            };
          }
        } else {
          onOfflineChange(isOfflineError(err));
        }
      }
    }

    if (doc && doc === latestLocalDoc) {
      adoptOpenLocalDirtyEntry(id, latestLocalDoc);
    }

    return {
      doc,
      conflict: initialConflict,
      toast,
      initialSaveError,
      suppressGenericInitialSaveToast,
    };
  }

  async function renameFile(id, nextName) {
    const startEpoch = getEpoch(id);
    await flushAll();
    if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };

    const dirtyMap = lsReadDirtyMap();
    const dirtyEntry = Object.hasOwn(dirtyMap, id) ? dirtyMap[id] : undefined;
    const localDoc = lsReadDoc(id);

    if (dirtyEntry?.conflict || dirtyEntry?.conflictRevision) {
      return {
        ok: false,
        toast: { message: 'Resolve conflict before renaming this file', variant: 'warning' },
      };
    }

    if (dirtyEntry && localDoc) {
      localDoc.name = nextName;
      lastSaveOutcomes.delete(id);
      await persistDocument(localDoc, true);
      if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
      const outcome = lastSaveOutcomes.get(id);
      if (outcome && !outcome.ok) {
        if (outcome.conflict) {
          return {
            ok: false,
            toast: { message: 'Rename hit a conflict with server changes', variant: 'warning' },
          };
        }
        if (outcome.status === 404) {
          return {
            ok: false,
            toast: {
              message:
                'File was deleted on server. Open it to export or save a copy before closing.',
              variant: 'error',
            },
          };
        }
        return {
          ok: false,
          toast: { message: outcome.message || 'Rename failed', variant: 'error' },
        };
      }
      return { ok: true, offline: Boolean(outcome?.offline) };
    }

    return enqueueDocTask(id, startEpoch, async () => {
      let fetchedDoc = null;
      try {
        const res = await apiFetch(`/api/files/${encodeURIComponent(id)}`);
        if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
        const getStoreId = getResponseStoreId(res);
        const rawDoc = await res.json();
        if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
        const doc = normalizeDocument(rawDoc);
        const docLineage = typeof rawDoc.lineage === 'string' ? rawDoc.lineage : null;
        if (docLineage) doc.lineage = docLineage;
        if (getStoreId) doc._storeId = getStoreId;
        doc.name = nextName;
        doc.updatedAt = new Date().toISOString();
        fetchedDoc = doc;

        const putRes = await apiFetch(`/api/files/${encodeURIComponent(id)}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...doc,
            ...(docLineage ? { expectedLineage: docLineage } : {}),
            ...(getStoreId ? { expectedStoreId: getStoreId } : {}),
          }),
        });
        if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
        const putStoreId = getResponseStoreId(putRes) || getStoreId;
        const rawSaved = await putRes.json();
        if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
        const saved = normalizeDocument(rawSaved);
        if (typeof rawSaved.lineage === 'string' && rawSaved.lineage) {
          saved.lineage = rawSaved.lineage;
        }
        onOfflineChange(false);
        recordServerDoc(saved, putStoreId);
        return { ok: true };
      } catch (err) {
        if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
        const baseDoc = fetchedDoc || localDoc;
        if (err.status === 404) {
          const knownStoreId = baseDoc?._storeId || null;
          const isSameStoreDelete = Boolean(
            knownStoreId && err.storeId && knownStoreId === err.storeId
          );
          if (isSameStoreDelete) {
            lsDeleteDoc(id);
            onOfflineChange(false);
            return {
              ok: false,
              toast: { message: 'File was deleted on server', variant: 'error' },
            };
          }
          if (baseDoc) {
            baseDoc.name = nextName;
            baseDoc.updatedAt = new Date().toISOString();
            try {
              const postRes = await apiFetch('/api/files', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ document: baseDoc }),
              });
              if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
              const postStoreId = getResponseStoreId(postRes) || err.storeId;
              const rawSaved = await postRes.json();
              if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
              const saved = normalizeDocument(rawSaved);
              if (typeof rawSaved.lineage === 'string' && rawSaved.lineage) {
                saved.lineage = rawSaved.lineage;
              }
              onOfflineChange(false);
              recordServerDoc(saved, postStoreId);
              return { ok: true };
            } catch (postErr) {
              if (startEpoch !== getEpoch(id)) return { ok: false, cancelled: true };
              if (postErr.status === 409) {
                onOfflineChange(false);
                const nextGen = Math.max(docEditGen.get(id) || 0, Number(baseDoc._editGen) || 0) + 1;
                const token = registerTabToken(makeEditToken());
                const savedAtomic = lsSaveDirtyAtomically(baseDoc, {
                  createdOffline: false,
                  updatedAt: baseDoc.updatedAt,
                  editGen: nextGen,
                  editToken: token,
                  conflict: true,
                  ...(postErr.data?.currentRevision !== undefined
                    ? { conflictRevision: postErr.data.currentRevision }
                    : {}),
                });
                if (!savedAtomic.ok) {
                  return {
                    ok: false,
                    toast: {
                      message: 'Rename conflicted and browser storage quota is full',
                      variant: 'error',
                    },
                  };
                }
                docEditGen.set(id, nextGen);
                docEditTokens.set(id, token);
                lsSavedTokens.set(id, token);
                lastPersistedGen.set(id, Math.max(lastPersistedGen.get(id) || 0, nextGen));
                return {
                  ok: false,
                  toast: {
                    message: 'Rename conflicted with newer server version',
                    variant: 'warning',
                  },
                };
              }
              if (!isOfflineError(postErr)) {
                onOfflineChange(false);
                return {
                  ok: false,
                  toast: { message: `Rename failed: ${postErr.message}`, variant: 'error' },
                };
              }
            }
          }
        } else if (!isOfflineError(err)) {
          onOfflineChange(false);
          return {
            ok: false,
            toast: { message: `Rename failed: ${err.message}`, variant: 'error' },
          };
        }

        if (baseDoc) {
          onOfflineChange(true);
          baseDoc.name = nextName;
          baseDoc.updatedAt = new Date().toISOString();
          const nextGen = Math.max(docEditGen.get(id) || 0, Number(baseDoc._editGen) || 0) + 1;
          const token = registerTabToken(makeEditToken());
          const isOfflineCreate = err.status === 404;
          if (isOfflineCreate) pendingOfflineCreations.add(id);
          docEditGen.set(id, nextGen);
          docEditTokens.set(id, token);
          const atomicRes = lsSaveDirtyAtomically(baseDoc, {
            createdOffline: isOfflineCreate,
            updatedAt: baseDoc.updatedAt,
            editGen: nextGen,
            editToken: token,
          });
          if (atomicRes.ok) {
            lsSavedTokens.set(id, token);
            lastPersistedGen.set(id, Math.max(lastPersistedGen.get(id) || 0, nextGen));
            return { ok: true, offline: true };
          }
          return {
            ok: false,
            toast: { message: 'Rename failed: browser storage quota exceeded', variant: 'error' },
          };
        }

        return {
          ok: false,
          toast: { message: `Rename failed: ${err.message}`, variant: 'error' },
        };
      }
    });
  }

  async function cancelForDelete(docId) {
    pendingOfflineCreations.delete(docId);
    replacingDocs.delete(docId);
    conflictTargets.delete(docId);
    lastConfirmedLineage.delete(docId);
    lastConfirmedStoreId.delete(docId);
    lastSaveOutcomes.delete(docId);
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
    refreshFilesList,
    loadFile,
    renameFile,
    cancelForDelete,
  };
}
