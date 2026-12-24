/**
 * Undo/Redo history manager using deep cloning with:
 * - Zero-duplication interning for large image blobs / data URLs
 * - Viewport stripping/preservation so Undo/Redo never resets pan/zoom
 * - Optional edit coalescing (e.g. arrow-key nudge bursts)
 */

const LARGE_STRING_THRESHOLD = 1024;

export class HistoryManager {
  /**
   * @param {number} [maxEntries=100]
   */
  constructor(maxEntries = 100) {
    this.maxEntries = Number.isFinite(maxEntries)
      ? Math.max(0, Math.floor(maxEntries))
      : 100;
    /** @type {Array<{ snapshot: any, label: string, timestamp: number, coalesceKey: string|null }>} */
    this._undoStack = [];
    /** @type {Array<{ snapshot: any, label: string, timestamp: number, coalesceKey: string|null }>} */
    this._redoStack = [];
    /** @type {Map<string, string>} */
    this._blobById = new Map();
    /** @type {Map<string, string>} */
    this._blobByValue = new Map();
    this._blobSeq = 0;
  }

  _internBlob(str) {
    let id = this._blobByValue.get(str);
    if (!id) {
      this._blobSeq += 1;
      id = `hb_${this._blobSeq}`;
      this._blobByValue.set(str, id);
      this._blobById.set(id, str);
    }
    return { __histBlobId: id };
  }

  _cloneAndDetach(value, options = {}) {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') {
      if (value.length >= LARGE_STRING_THRESHOLD) {
        return this._internBlob(value);
      }
      return value;
    }
    if (typeof value !== 'object') return value;

    if (value instanceof Uint8Array) {
      return new Uint8Array(value);
    }
    if (Array.isArray(value)) {
      if (options.isPagesArray) {
        return value.map((p) => this._cloneAndDetach(p, { isPageObject: true }));
      }
      return value.map((item) => this._cloneAndDetach(item));
    }

    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function' || v === undefined) continue;
      if (options.isPageObject && k === 'viewport') {
        continue;
      }
      if (options.isRoot && k === 'pages' && Array.isArray(v)) {
        out[k] = this._cloneAndDetach(v, { isPagesArray: true });
      } else if (options.isRoot && k === 'images' && v && typeof v === 'object') {
        const imgOut = {};
        for (const [imgKey, imgVal] of Object.entries(v)) {
          if (typeof imgVal === 'string') {
            imgOut[imgKey] = this._internBlob(imgVal);
          }
        }
        out[k] = imgOut;
      } else {
        out[k] = this._cloneAndDetach(v);
      }
    }
    return out;
  }

  _cloneAndRehydrate(value) {
    if (value === null || value === undefined) return value;
    if (typeof value !== 'object') return value;
    if (value instanceof Uint8Array) return new Uint8Array(value);

    if (typeof value.__histBlobId === 'string' && Object.keys(value).length === 1) {
      return this._blobById.get(value.__histBlobId) ?? '';
    }
    if (Array.isArray(value)) {
      return value.map((item) => this._cloneAndRehydrate(item));
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function' || v === undefined) continue;
      out[k] = this._cloneAndRehydrate(v);
    }
    return out;
  }

  _preserveCurrentViewports(restoredDoc, currentDoc) {
    if (!restoredDoc || !Array.isArray(restoredDoc.pages)) return restoredDoc;
    if (!currentDoc || !Array.isArray(currentDoc.pages)) return restoredDoc;

    const vpById = new Map();
    for (const p of currentDoc.pages) {
      if (p && p.id && p.viewport && typeof p.viewport === 'object') {
        vpById.set(p.id, {
          x: Number(p.viewport.x) || 0,
          y: Number(p.viewport.y) || 0,
          zoom: Number(p.viewport.zoom) || 1,
        });
      }
    }
    const activeCurrentPage =
      currentDoc.pages.find((p) => p && p.id === currentDoc.currentPageId) ||
      currentDoc.pages[0];
    const fallbackVp =
      activeCurrentPage?.viewport && typeof activeCurrentPage.viewport === 'object'
        ? {
            x: Number(activeCurrentPage.viewport.x) || 0,
            y: Number(activeCurrentPage.viewport.y) || 0,
            zoom: Number(activeCurrentPage.viewport.zoom) || 1,
          }
        : null;

    restoredDoc.pages.forEach((p, idx) => {
      if (!p || typeof p !== 'object') return;
      const matched =
        vpById.get(p.id) ||
        (currentDoc.pages[idx]?.viewport
          ? {
              x: Number(currentDoc.pages[idx].viewport.x) || 0,
              y: Number(currentDoc.pages[idx].viewport.y) || 0,
              zoom: Number(currentDoc.pages[idx].viewport.zoom) || 1,
            }
          : fallbackVp);
      if (matched) {
        p.viewport = { ...matched };
      }
    });
    return restoredDoc;
  }

  _collectBlobRefs(value, usedIds) {
    if (!value || typeof value !== 'object') return;
    if (typeof value.__histBlobId === 'string') {
      usedIds.add(value.__histBlobId);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) this._collectBlobRefs(item, usedIds);
      return;
    }
    for (const v of Object.values(value)) {
      this._collectBlobRefs(v, usedIds);
    }
  }

  _pruneUnusedBlobs() {
    if (this._blobById.size === 0) return;
    const used = new Set();
    for (const e of this._undoStack) this._collectBlobRefs(e.snapshot, used);
    for (const e of this._redoStack) this._collectBlobRefs(e.snapshot, used);
    for (const [id, str] of this._blobById.entries()) {
      if (!used.has(id)) {
        this._blobById.delete(id);
        this._blobByValue.delete(str);
      }
    }
  }

  /**
   * Save a document snapshot prior to applying a mutation.
   * Clears the redo stack.
   * @param {object} docSnapshot
   * @param {string} [label='Edit']
   * @param {object} [options]
   * @param {string|null} [options.coalesceKey=null]
   * @param {number} [options.windowMs=400]
   */
  push(docSnapshot, label = 'Edit', options = {}) {
    if (docSnapshot === null || docSnapshot === undefined) return;
    if (this.maxEntries === 0) {
      this._redoStack.length = 0;
      return;
    }

    const now = Date.now();
    const coalesceKey = options?.coalesceKey || null;
    const windowMs = Number.isFinite(options?.windowMs) ? Math.max(0, options.windowMs) : 400;

    if (coalesceKey && this._undoStack.length > 0) {
      const top = this._undoStack[this._undoStack.length - 1];
      if (top.coalesceKey === coalesceKey && now - top.timestamp <= windowMs) {
        top.timestamp = now;
        top.label = String(label || top.label || 'Edit');
        this._redoStack.length = 0;
        this._pruneUnusedBlobs();
        return;
      }
    }

    const detached = this._cloneAndDetach(docSnapshot, { isRoot: true });
    this._undoStack.push({
      snapshot: detached,
      label: String(label || 'Edit'),
      timestamp: now,
      coalesceKey,
    });
    if (this._undoStack.length > this.maxEntries) {
      this._undoStack.splice(0, this._undoStack.length - this.maxEntries);
    }
    this._redoStack.length = 0;
    this._pruneUnusedBlobs();
  }

  /**
   * Restore the previous document snapshot, pushing currentDoc onto the redo stack.
   * Preserves currentDoc's pan/zoom viewports.
   * @param {object} currentDoc
   * @returns {object|null}
   */
  undo(currentDoc) {
    if (!this.canUndo()) return null;
    const entry = this._undoStack.pop();
    if (currentDoc !== undefined && currentDoc !== null && this.maxEntries > 0) {
      this._redoStack.push({
        snapshot: this._cloneAndDetach(currentDoc, { isRoot: true }),
        label: entry.label,
        timestamp: Date.now(),
        coalesceKey: null,
      });
      if (this._redoStack.length > this.maxEntries) {
        this._redoStack.splice(0, this._redoStack.length - this.maxEntries);
      }
    }
    const restored = this._cloneAndRehydrate(entry.snapshot);
    return this._preserveCurrentViewports(restored, currentDoc);
  }

  /**
   * Re-apply an undone document snapshot, pushing currentDoc onto the undo stack.
   * Preserves currentDoc's pan/zoom viewports.
   * @param {object} currentDoc
   * @returns {object|null}
   */
  redo(currentDoc) {
    if (!this.canRedo()) return null;
    const entry = this._redoStack.pop();
    if (currentDoc !== undefined && currentDoc !== null && this.maxEntries > 0) {
      this._undoStack.push({
        snapshot: this._cloneAndDetach(currentDoc, { isRoot: true }),
        label: entry.label,
        timestamp: Date.now(),
        coalesceKey: null,
      });
      if (this._undoStack.length > this.maxEntries) {
        this._undoStack.splice(0, this._undoStack.length - this.maxEntries);
      }
    }
    const restored = this._cloneAndRehydrate(entry.snapshot);
    return this._preserveCurrentViewports(restored, currentDoc);
  }

  /** @returns {boolean} */
  canUndo() {
    return this._undoStack.length > 0;
  }

  /** @returns {boolean} */
  canRedo() {
    return this._redoStack.length > 0;
  }

  /** Clear both undo and redo stacks and image blob cache. */
  clear() {
    this._undoStack.length = 0;
    this._redoStack.length = 0;
    this._blobById.clear();
    this._blobByValue.clear();
    this._blobSeq = 0;
  }

  /** @returns {string|null} */
  peekUndoLabel() {
    return this._undoStack.length > 0
      ? this._undoStack[this._undoStack.length - 1].label
      : null;
  }

  /** @returns {string|null} */
  peekRedoLabel() {
    return this._redoStack.length > 0
      ? this._redoStack[this._redoStack.length - 1].label
      : null;
  }

  /** @returns {number} */
  get undoCount() {
    return this._undoStack.length;
  }

  /** @returns {number} */
  get redoCount() {
    return this._redoStack.length;
  }
}
