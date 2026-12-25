import {
  createEmptyDocument,
  createEmptyPage,
  createStarterDocument,
  createDefaultNode,
  findNodeById,
  removeNodeById,
  getNodeWorldBounds,
  getNodeWorldTransform,
  worldToLocalTransform,
  getSelectionBounds,
  normalizeDocument,
  rgbaToCss,
  generateId,
  formatCssFontFamily,
} from '/src/model/schema.js';
import {
  parseFigmaFile,
  exportToFigArchive,
  exportToJson,
  exportToSvg,
} from '/src/io/figCodec.js';
import { HistoryManager } from '/src/editor/history.js';
import {
  CanvasRenderer,
  exportNodesToPngDataUrlAsync,
  MIN_ZOOM,
  MAX_ZOOM,
} from '/src/editor/renderer.js';
import { InteractionController } from '/src/editor/interaction.js';
import { HomeView } from './components/homeView.js';
import { LayersPanel } from './components/layersPanel.js';
import { InspectorPanel } from './components/inspector.js';
import { closeColorPicker } from './components/colorPicker.js';
import { CommentsPopover } from './components/commentsPopover.js';
import {
  configureStorage,
  lsReadDirtyMap,
  lsReadDoc,
  lsDeleteDoc,
  isOfflineError,
  apiFetch,
} from './services/storage.js';
import { createSyncManager } from './services/syncManager.js';

configureStorage({ normalizeDocument });

const LS_THEME_KEY = 'figma_clone_theme_v1';

const TOOL_HINTS = {
  SELECT: 'V: Move · Alt+Drag: Duplicate · Ctrl+Click: Deep select · Space+Drag: Pan',
  SCALE: 'K: Scale selection · Drag handles to resize',
  FRAME: 'F: Drag or click to create Frame',
  RECTANGLE: 'R: Drag or click to create Rectangle · Shift: Square',
  ELLIPSE: 'O: Drag or click to create Ellipse · Shift: Circle',
  LINE: 'L: Drag to draw Line · Shift: 45° snap',
  ARROW: 'Shift+L: Drag to draw Arrow · Shift: 45° snap',
  POLYGON: 'Drag or click to create Polygon',
  STAR: 'Drag or click to create Star',
  PEN: 'P: Click points, drag handles, click start or press Enter to finish',
  TEXT: 'T: Click or drag to create Text · Enter to edit · Esc to commit',
  HAND: 'H: Drag canvas to pan · Ctrl+Wheel to zoom',
  COMMENT: 'C: Click anywhere on canvas to place or open a comment',
};

function computeFastHashHex(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

// ============================================================
// App State & Bootstrap
// ============================================================

const state = {
  view: 'home', // 'home' | 'editor'
  theme: localStorage.getItem(LS_THEME_KEY) === 'light' ? 'light' : 'dark',
  offlineMode: false,
  saveStatus: 'saved',
  conflict: null,
  isReplacingDoc: false,
  files: [],
  document: null,
  selectedIds: [],
  hoveredId: null,
  tool: 'SELECT',
  showGrid: false,
  showRulers: true,
  inlineEditNodeId: null,
  marqueeRect: null,
  snapGuides: [],
  penDraft: null,
  previewPage: null,
  cursorWorld: { x: 0, y: 0 },
  presentFrames: [],
  presentIndex: 0,
};

const history = new HistoryManager(100);
let renderer = null;
let interaction = null;
let renderScheduled = false;
let pendingPlaceImageDrop = null;

// DOM Elements
const homeViewEl = document.getElementById('home-view');
const editorViewEl = document.getElementById('editor-view');
const fileImportInput = document.getElementById('file-import-input');
const imageUploadInput = document.getElementById('image-upload-input');
const docTitleInput = document.getElementById('doc-title-input');
const saveBadge = document.getElementById('save-badge');
const zoomLabel = document.getElementById('zoom-label');
const statusCoords = document.getElementById('status-coords');
const statusSelection = document.getElementById('status-selection');
const statusHint = document.getElementById('status-hint');
const canvasContainer = document.getElementById('canvas-container');
const editorCanvas = document.getElementById('editor-canvas');
const textEditOverlay = document.getElementById('text-edit-overlay');
const commentPopover = document.getElementById('comment-popover');
const conflictBanner = document.getElementById('conflict-banner');
const conflictBannerMsg = document.getElementById('conflict-banner-msg');
const shortcutsModal = document.getElementById('shortcuts-modal');
const presentModal = document.getElementById('present-modal');
const toastStack = document.getElementById('toast-stack');

function showToast(message, variant = 'info', durationMs = 3200) {
  const el = document.createElement('div');
  el.className = `toast-item ${variant}`;
  el.textContent = message;
  toastStack.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, durationMs);
}

function setSaveBadge(status) {
  state.saveStatus = status;
  saveBadge.classList.remove('error', 'offline');
  if (status === 'saving') {
    saveBadge.textContent = 'Saving...';
  } else if (status === 'local') {
    saveBadge.textContent = 'Local';
    saveBadge.classList.add('offline');
  } else if (status === 'conflict') {
    saveBadge.textContent = 'Conflict';
    saveBadge.classList.add('error');
  } else if (status === 'error') {
    saveBadge.textContent = 'Save failed';
    saveBadge.classList.add('error');
  } else {
    saveBadge.textContent = 'Saved';
  }
}

function showConflictBanner(docId, currentRevision, currentLineage, currentStoreId) {
  state.conflict = { docId, currentRevision, currentLineage, currentStoreId };
  if (conflictBannerMsg) {
    conflictBannerMsg.textContent = `This file was updated elsewhere (server rev ${currentRevision ?? '?'}). "Keep mine" overwrites the remote copy:`;
  }
  conflictBanner?.classList.remove('hidden');
}

function hideConflictBanner() {
  state.conflict = null;
  conflictBanner?.classList.add('hidden');
}

function applyTheme(nextTheme) {
  state.theme = nextTheme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  localStorage.setItem(LS_THEME_KEY, state.theme);
  homeView.setState({ theme: state.theme });
  scheduleRender();
}

function isAnyModalOpen() {
  return (
    !shortcutsModal.classList.contains('hidden') ||
    !presentModal.classList.contains('hidden') ||
    !commentPopover.classList.contains('hidden') ||
    Boolean(document.querySelector('.color-picker-popover'))
  );
}

function getCurrentPage() {
  if (!state.document || !Array.isArray(state.document.pages)) return null;
  return (
    state.document.pages.find((p) => p.id === state.document.currentPageId) ||
    state.document.pages[0] ||
    null
  );
}

function getViewport() {
  const page = getCurrentPage();
  return page?.viewport || { x: 120, y: 90, zoom: 1 };
}

function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    if (state.view !== 'editor' || !renderer || !state.document) return;
    const page = getCurrentPage();
    renderer.render({
      document: state.document,
      page,
      previewPage: state.previewPage,
      viewport: getViewport(),
      selectedIds: state.selectedIds,
      hoveredId: state.hoveredId,
      tool: state.tool,
      marqueeRect: state.marqueeRect,
      snapGuides: state.snapGuides,
      penDraft: state.penDraft,
      inlineEditNodeId: state.inlineEditNodeId,
      showGrid: state.showGrid,
      showRulers: state.showRulers,
      theme: state.theme,
      comments: state.document.comments || [],
      cursorWorld: state.cursorWorld,
    });
  });
}

// ============================================================
// API + Serialized Per-Doc Persistence & Offline Sync
// ============================================================

const syncManager = createSyncManager({
  getActiveDocId: () => state.document?.id || null,
  getConflictDocId: () => state.conflict?.docId || null,
  getConflictRevision: () => state.conflict?.currentRevision,
  onBadgeChange: setSaveBadge,
  onToast: showToast,
  onConflict: showConflictBanner,
  onClearConflict: hideConflictBanner,
  onOfflineChange: (offline) => {
    state.offlineMode = offline;
  },
  onDocMetadataSynced: (docId, revision, updatedAt, lineage, storeId) => {
    if (state.document?.id === docId) {
      state.document.revision = revision;
      state.document.updatedAt = updatedAt;
      if (lineage) state.document.lineage = lineage;
      if (storeId) state.document._storeId = storeId;
    }
  },
  normalizeDocument,
});

function persistCurrentDocument(immediate = false) {
  return syncManager.persistDocument(state.document, immediate, state.offlineMode);
}

function flushAllPendingSaves(opts) {
  return syncManager.flushAll(opts);
}

async function ensureActiveDocSafeToLeave() {
  if (state.view !== 'editor' || !state.document) return true;
  closeColorPicker();
  closeTextEdit(true);
  closeCommentPopover();
  const docId = state.document.id;
  await flushAllPendingSaves();
  if (syncManager.hasUnpersistedEdits(docId)) {
    showToast(
      'Cannot leave current file: latest edits failed to save to both server and browser storage. Export a backup copy first.',
      'error',
      5500
    );
    return false;
  }
  return true;
}

async function refreshFilesList() {
  const { files, offlineMode } = await syncManager.refreshFilesList();
  state.files = files;
  state.offlineMode = offlineMode;
  homeView.setState({
    files: state.files,
    offlineMode: state.offlineMode,
    theme: state.theme,
  });
}

let openRequestSeq = 0;

async function createAndOpenFile({
  name,
  templateId,
  document: rawDoc,
  skipLeaveGuard = false,
} = {}) {
  const reqSeq = ++openRequestSeq;
  if (!skipLeaveGuard && !(await ensureActiveDocSafeToLeave())) {
    return false;
  }
  await flushAllPendingSaves();
  if (reqSeq !== openRequestSeq) return false;
  let doc;
  let initialSaveError = false;
  try {
    const res = await apiFetch('/api/files', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, templateId, document: rawDoc }),
    });
    if (reqSeq !== openRequestSeq) return false;
    const storeId = res.headers?.get?.('x-openfig-store-id') || null;
    const rawSaved = await res.json();
    doc = normalizeDocument(rawSaved);
    if (typeof rawSaved.lineage === 'string' && rawSaved.lineage) {
      doc.lineage = rawSaved.lineage;
    }
    state.offlineMode = false;
    syncManager.recordServerDoc(doc, storeId);
  } catch {
    state.offlineMode = true;
    doc = rawDoc
      ? normalizeDocument(rawDoc)
      : templateId
      ? createStarterDocument(templateId)
      : createEmptyDocument(name || 'Untitled');
    doc.revision = 1;
    const offlineSave = syncManager.recordCreatedOffline(doc);
    initialSaveError = !offlineSave.ok;
  }
  openDocument(doc, { initialSaveError });
  return true;
}

async function loadAndOpenFile(id) {
  const reqSeq = ++openRequestSeq;
  if (state.document && state.document.id !== id) {
    if (!(await ensureActiveDocSafeToLeave())) {
      return false;
    }
  }
  if (reqSeq !== openRequestSeq) return false;
  const { doc, conflict, toast, initialSaveError, suppressGenericInitialSaveToast, cancelled } =
    await syncManager.loadFile(id);
  if (reqSeq !== openRequestSeq || cancelled) return false;
  if (toast) {
    showToast(toast.message, toast.variant);
  }
  if (!doc) {
    if (!toast) showToast('File not found', 'error');
    return false;
  }
  openDocument(doc, { conflict, initialSaveError, suppressGenericInitialSaveToast });
  return true;
}

async function handleImportFile(file) {
  if (!file) return false;
  const reqSeq = ++openRequestSeq;
  if (!(await ensureActiveDocSafeToLeave())) {
    return false;
  }
  await flushAllPendingSaves();
  if (reqSeq !== openRequestSeq) return false;
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let doc = null;
  let format = 'unknown';
  let warnings = [];
  let initialSaveError = false;

  try {
    const res = await apiFetch('/api/import', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(file.name),
      },
      body: bytes,
    });
    if (reqSeq !== openRequestSeq) return false;
    const storeId = res.headers?.get?.('x-openfig-store-id') || null;
    const data = await res.json();
    doc = normalizeDocument(data.document);
    if (typeof data.document?.lineage === 'string' && data.document.lineage) {
      doc.lineage = data.document.lineage;
    }
    format = data.format || 'fig';
    warnings = data.warnings || [];
    state.offlineMode = false;
    syncManager.recordServerDoc(doc, storeId);
  } catch (apiErr) {
    if (apiErr.status && apiErr.status >= 400 && apiErr.status < 500) {
      showToast(`Import failed: ${apiErr.message}`, 'error', 5000);
      return false;
    }
    try {
      const parsed = await parseFigmaFile(bytes, file.name);
      doc = normalizeDocument(parsed.document);
      doc.id = generateId('doc');
      doc.revision = 1;
      format = parsed.format;
      warnings = parsed.warnings || [];
      state.offlineMode = true;
      const offlineSave = syncManager.recordCreatedOffline(doc);
      initialSaveError = !offlineSave.ok;
    } catch (parseErr) {
      showToast(`Import failed: ${parseErr.message || apiErr.message}`, 'error', 5000);
      return false;
    }
  }

  if (warnings.length > 0) {
    showToast(
      `Imported (${format}) with ${warnings.length} warning(s): ${warnings[0]}`,
      'warning',
      5000
    );
  } else {
    showToast(`Imported "${doc.name}" (${format})`);
  }
  openDocument(doc, { initialSaveError });
  return true;
}

function triggerDownloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerDownloadDataUrl(dataUrl, filename) {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function exportDocument(doc, format, { scale = 2, selectionOnly = false } = {}) {
  if (!doc) return;
  const page = doc.pages.find((p) => p.id === doc.currentPageId) || doc.pages[0];
  const baseName = (doc.name || 'design').replace(/[^a-zA-Z0-9._-]+/g, '_') || 'design';

  if (format === 'png') {
    const nodeIds = selectionOnly && state.selectedIds.length > 0 ? state.selectedIds : [];
    const dataUrl = await exportNodesToPngDataUrlAsync(page, nodeIds, scale, {
      document: doc,
      images: doc.images || {},
    });
    if (!dataUrl) {
      showToast('Nothing visible to export as PNG', 'warning');
      return;
    }
    triggerDownloadDataUrl(dataUrl, `${baseName}@${scale}x.png`);
    showToast(`Exported ${baseName}@${scale}x.png`);
    return;
  }

  if (format === 'fig') {
    const thumbUrl = await exportNodesToPngDataUrlAsync(page, [], 1, {
      document: doc,
      images: doc.images || {},
    });
    let thumbBytes = null;
    if (thumbUrl && thumbUrl.startsWith('data:image/png;base64,')) {
      const b64 = thumbUrl.split(',')[1];
      const bin = atob(b64);
      thumbBytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) thumbBytes[i] = bin.charCodeAt(i);
    }
    const bytes = await exportToFigArchive(doc, thumbBytes);
    triggerDownloadBlob(new Blob([bytes], { type: 'application/octet-stream' }), `${baseName}.fig`);
    showToast(`Exported ${baseName}.fig`);
  } else if (format === 'json') {
    const json = exportToJson(doc);
    triggerDownloadBlob(new Blob([json], { type: 'application/json' }), `${baseName}.json`);
    showToast(`Exported ${baseName}.json`);
  } else if (format === 'svg') {
    const nodeIds = selectionOnly && state.selectedIds.length > 0 ? state.selectedIds : undefined;
    const svg = exportToSvg(doc, page?.id, nodeIds);
    triggerDownloadBlob(new Blob([svg], { type: 'image/svg+xml' }), `${baseName}.svg`);
    showToast(`Exported ${baseName}.svg`);
  }
}

// ============================================================
// Editor Lifecycle & UI Sync
// ============================================================

function openDocument(
  doc,
  { conflict = null, initialSaveError = false, suppressGenericInitialSaveToast = false } = {}
) {
  closeColorPicker();
  closeTextEdit(false);
  closeCommentPopover();
  interaction?.resetTransientState?.();

  state.document = normalizeDocument(doc);
  state.document.revision = Number(doc.revision) || 1;
  if (typeof doc.lineage === 'string' && doc.lineage) state.document.lineage = doc.lineage;
  if (typeof doc._storeId === 'string' && doc._storeId) state.document._storeId = doc._storeId;
  syncManager.initDoc(state.document);

  state.selectedIds = [];
  state.hoveredId = null;
  state.tool = 'SELECT';
  state.inlineEditNodeId = null;
  state.marqueeRect = null;
  state.snapGuides = [];
  state.penDraft = null;
  state.previewPage = null;
  state.view = 'editor';

  history.clear();
  const targetHash = `#file=${encodeURIComponent(state.document.id)}`;
  if (window.location.hash !== targetHash) {
    window.location.hash = targetHash;
  }

  homeViewEl.classList.add('hidden');
  editorViewEl.classList.remove('hidden');

  if (!renderer) {
    renderer = new CanvasRenderer(editorCanvas);
  }
  if (!interaction) {
    interaction = new InteractionController({
      canvas: editorCanvas,
      isActive: () => state.view === 'editor' && !state.isReplacingDoc && !isAnyModalOpen(),
      getState: () => ({
        document: state.document,
        page: getCurrentPage(),
        viewport: getViewport(),
        selectedIds: state.selectedIds,
        hoveredId: state.hoveredId,
        tool: state.tool,
        showGrid: state.showGrid,
        showRulers: state.showRulers,
        theme: state.theme,
        inlineEditNodeId: state.inlineEditNodeId,
        comments: state.document?.comments || [],
        marqueeRect: state.marqueeRect,
        snapGuides: state.snapGuides,
        penDraft: state.penDraft,
        previewPage: state.previewPage,
      }),
      onMutate: handleCanvasMutation,
      onPreviewState: handlePreviewState,
      onSelect: handleSelect,
      onToolChange: setTool,
      onViewportChange: handleViewportChange,
      onRequestTextEdit: openTextEdit,
      onRequestPlaceComment: handleCommentCanvasClick,
      onCursorMove: ({ x, y }) => {
        state.cursorWorld = { x, y };
        statusCoords.textContent = `X: ${Math.round(x)}  Y: ${Math.round(y)}`;
      },
      onUndo: performUndo,
      onRedo: performRedo,
      onOpenShortcuts: () => shortcutsModal.classList.toggle('hidden'),
    });
  }

  const page = getCurrentPage();
  if (page && page.children.length > 0 && page.viewport.x === 120 && page.viewport.y === 90 && page.viewport.zoom === 1) {
    requestAnimationFrame(() => zoomToFit());
  }

  if (conflict) {
    showConflictBanner(
      state.document.id,
      conflict.currentRevision,
      conflict.currentLineage,
      conflict.currentStoreId
    );
    setSaveBadge('conflict');
  } else if (initialSaveError) {
    hideConflictBanner();
    setSaveBadge('error');
    if (!suppressGenericInitialSaveToast) {
      showToast(
        'Created in memory only: server unreachable and browser storage quota exceeded. Export a backup copy before closing.',
        'error',
        5500
      );
    }
  } else {
    hideConflictBanner();
    const dirtyMap = lsReadDirtyMap();
    const isLocalDirty =
      Object.hasOwn(dirtyMap, state.document.id) && Boolean(dirtyMap[state.document.id]);
    setSaveBadge(state.offlineMode || isLocalDirty ? 'local' : 'saved');
  }
  syncEditorUI();
  scheduleRender();
}

async function returnToHome({ updateHash = true } = {}) {
  ++openRequestSeq;
  presentModal.classList.add('hidden');
  shortcutsModal.classList.add('hidden');

  if (!(await ensureActiveDocSafeToLeave())) {
    return false;
  }

  hideConflictBanner();
  interaction?.resetTransientState?.();
  state.document = null;
  state.selectedIds = [];
  state.hoveredId = null;
  state.previewPage = null;
  state.marqueeRect = null;
  state.snapGuides = [];
  state.penDraft = null;
  state.view = 'home';

  if (updateHash && window.location.hash !== '#home') {
    window.location.hash = 'home';
  }
  editorViewEl.classList.add('hidden');
  homeViewEl.classList.remove('hidden');
  await refreshFilesList();
  return true;
}

function syncEditorUI() {
  if (!state.document) return;
  const page = getCurrentPage();

  if (document.activeElement !== docTitleInput) {
    docTitleInput.value = state.document.name || 'Untitled';
  }

  // Toolbar active tool
  document.querySelectorAll('#toolbar-tools [data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === state.tool);
  });
  const shapeTools = new Set(['RECTANGLE', 'LINE', 'ARROW', 'ELLIPSE', 'POLYGON', 'STAR']);
  const shapeBtn = document.getElementById('btn-shape-tool');
  if (shapeTools.has(state.tool)) {
    shapeBtn.dataset.tool = state.tool;
    shapeBtn.classList.add('active');
  }

  // Undo / Redo buttons
  document.getElementById('btn-undo').disabled = !history.canUndo();
  document.getElementById('btn-redo').disabled = !history.canRedo();

  // Zoom label
  const vp = getViewport();
  zoomLabel.textContent = `${Math.round(vp.zoom * 100)}%`;

  // Status bar
  if (state.selectedIds.length === 0) {
    statusSelection.textContent = 'No selection';
  } else if (state.selectedIds.length === 1 && page) {
    const found = findNodeById(page, state.selectedIds[0]);
    const b = getNodeWorldBounds(page, state.selectedIds[0]);
    statusSelection.textContent = found
      ? `${found.node.name} (${Math.round(b?.width || 0)} × ${Math.round(b?.height || 0)})`
      : '1 layer';
  } else {
    statusSelection.textContent = `${state.selectedIds.length} layers selected`;
  }
  statusHint.textContent = TOOL_HINTS[state.tool] || TOOL_HINTS.SELECT;

  // Panels
  layersPanel.setState({
    document: state.document,
    page,
    selectedIds: state.selectedIds,
  });
  inspectorPanel.setState({
    document: state.document,
    page,
    selectedIds: state.selectedIds,
  });
}

function replaceActivePage(nextPage) {
  if (!state.document) return;
  const idx = state.document.pages.findIndex((p) => p.id === state.document.currentPageId);
  if (idx >= 0) {
    state.document.pages[idx] = nextPage;
  } else {
    state.document.pages[0] = nextPage;
  }
}

function handleCanvasMutation(nextPage, label = 'Edit', meta = {}) {
  if (!state.document || state.isReplacingDoc) return;
  history.push(state.document, label, { coalesceKey: meta?.coalesceKey || null });
  if (meta?.images && typeof meta.images === 'object') {
    if (!state.document.images || typeof state.document.images !== 'object') {
      state.document.images = {};
    }
    Object.assign(state.document.images, meta.images);
  }
  replaceActivePage(nextPage);
  if (Array.isArray(meta.selectedIds)) {
    state.selectedIds = meta.selectedIds;
  }
  state.previewPage = null;
  state.marqueeRect = null;
  state.snapGuides = [];
  syncEditorUI();
  scheduleRender();
  persistCurrentDocument(false);
}

function handlePreviewState(patch) {
  if (!patch || typeof patch !== 'object') return;
  Object.assign(state, patch);
  scheduleRender();
}

function handleSelect(ids) {
  state.selectedIds = Array.isArray(ids) ? ids : [];
  if (state.tool !== 'COMMENT') {
    closeCommentPopover();
  }
  syncEditorUI();
  scheduleRender();
}

function setTool(nextTool) {
  state.tool = nextTool || 'SELECT';
  if (state.tool !== 'COMMENT') {
    closeCommentPopover();
  }
  syncEditorUI();
  scheduleRender();
}

function handleViewportChange(vp) {
  const page = getCurrentPage();
  if (!page) return;
  page.viewport = {
    x: vp.x,
    y: vp.y,
    zoom: Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, vp.zoom)),
  };
  zoomLabel.textContent = `${Math.round(page.viewport.zoom * 100)}%`;
  if (state.inlineEditNodeId) {
    positionTextOverlay();
  }
  if (commentsPopover.isOpen()) {
    positionCommentPopover();
  }
  scheduleRender();
}

function performUndo() {
  if (!state.document || state.isReplacingDoc || !history.canUndo()) return;
  closeTextEdit(false);
  const prevRev = state.document.revision;
  const prevLineage = state.document.lineage;
  const prevStoreId = state.document._storeId;
  const restored = history.undo(state.document);
  if (!restored) return;
  state.document = normalizeDocument(restored);
  if (prevRev) state.document.revision = prevRev;
  if (prevLineage) state.document.lineage = prevLineage;
  if (prevStoreId) state.document._storeId = prevStoreId;
  const page = getCurrentPage();
  state.selectedIds = state.selectedIds.filter((id) => Boolean(findNodeById(page, id)));
  state.previewPage = null;
  if (commentsPopover.isOpen()) {
    renderCommentPopover();
  }
  syncEditorUI();
  scheduleRender();
  persistCurrentDocument(false);
}

function performRedo() {
  if (!state.document || state.isReplacingDoc || !history.canRedo()) return;
  closeTextEdit(false);
  const prevRev = state.document.revision;
  const prevLineage = state.document.lineage;
  const prevStoreId = state.document._storeId;
  const restored = history.redo(state.document);
  if (!restored) return;
  state.document = normalizeDocument(restored);
  if (prevRev) state.document.revision = prevRev;
  if (prevLineage) state.document.lineage = prevLineage;
  if (prevStoreId) state.document._storeId = prevStoreId;
  const page = getCurrentPage();
  state.selectedIds = state.selectedIds.filter((id) => Boolean(findNodeById(page, id)));
  state.previewPage = null;
  if (commentsPopover.isOpen()) {
    renderCommentPopover();
  }
  syncEditorUI();
  scheduleRender();
  persistCurrentDocument(false);
}

// ============================================================
// Zoom Helpers
// ============================================================

function zoomBy(factor) {
  const vp = getViewport();
  const rect = editorCanvas.getBoundingClientRect();
  const cx = rect.width / 2;
  const cy = rect.height / 2;
  const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, vp.zoom * factor));
  const wx = (cx - vp.x) / vp.zoom;
  const wy = (cy - vp.y) / vp.zoom;
  handleViewportChange({
    x: cx - wx * nextZoom,
    y: cy - wy * nextZoom,
    zoom: nextZoom,
  });
}

function zoomToBounds(bounds, pad = 64) {
  const rect = editorCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  if (!bounds || (bounds.width <= 0 && bounds.height <= 0)) {
    handleViewportChange({ x: rect.width / 2, y: rect.height / 2, zoom: 1 });
    return;
  }
  const safeW = Math.max(1, bounds.width);
  const safeH = Math.max(1, bounds.height);
  const availW = Math.max(80, rect.width - pad * 2);
  const availH = Math.max(80, rect.height - pad * 2);
  const nextZoom = Math.max(MIN_ZOOM, Math.min(2, Math.min(availW / safeW, availH / safeH)));
  const cx = bounds.x + bounds.width / 2;
  const cy = bounds.y + bounds.height / 2;
  handleViewportChange({
    x: rect.width / 2 - cx * nextZoom,
    y: rect.height / 2 - cy * nextZoom,
    zoom: nextZoom,
  });
}

function zoomToFit() {
  const page = getCurrentPage();
  if (!page) return;
  const ids = (page.children || []).filter((n) => n.visible !== false).map((n) => n.id);
  const bounds = getSelectionBounds(page, ids);
  zoomToBounds(bounds, 72);
}

function zoomToSelection() {
  const page = getCurrentPage();
  if (!page || state.selectedIds.length === 0) {
    zoomToFit();
    return;
  }
  const bounds = getSelectionBounds(page, state.selectedIds);
  zoomToBounds(bounds, 96);
}

// ============================================================
// Inline Text Editor Overlay
// ============================================================

let textEditPreDoc = null;
let textEditInitialChars = '';

function positionTextOverlay() {
  const page = getCurrentPage();
  if (!page || !state.inlineEditNodeId) return;
  const found = findNodeById(page, state.inlineEditNodeId);
  if (!found) return;
  const node = found.node;
  const wt = getNodeWorldTransform(page, node.id);
  if (!wt) return;

  const vp = getViewport();
  const w = Math.max(40, wt.width);
  const h = Math.max(20, wt.height);
  const worldCx = wt.x + wt.width / 2;
  const worldCy = wt.y + wt.height / 2;
  const scx = worldCx * vp.zoom + vp.x;
  const scy = worldCy * vp.zoom + vp.y;

  const fontSize = Math.max(1, Number(node.fontSize) || 16);
  const lineHeight = Number(node.lineHeight) || 1.4;
  const fill = (node.fills || []).find((f) => f.visible !== false);
  const colorCss = fill?.color
    ? rgbaToCss({ ...fill.color, a: (fill.color.a ?? 1) * (fill.opacity ?? 1) })
    : '#FFFFFF';

  textEditOverlay.style.width = `${w}px`;
  textEditOverlay.style.minHeight = `${h}px`;
  textEditOverlay.style.fontFamily = formatCssFontFamily(node.fontFamily);
  textEditOverlay.style.fontWeight = String(node.fontWeight || 400);
  textEditOverlay.style.fontSize = `${fontSize}px`;
  textEditOverlay.style.lineHeight = String(lineHeight > 5 ? `${lineHeight}px` : lineHeight);
  textEditOverlay.style.letterSpacing = `${node.letterSpacing || 0}px`;
  textEditOverlay.style.textAlign = (node.textAlignHorizontal || 'LEFT').toLowerCase();
  textEditOverlay.style.color = colorCss;
  textEditOverlay.style.height = 'auto';
  const measuredH = Math.max(h, textEditOverlay.scrollHeight);
  textEditOverlay.style.height = `${measuredH}px`;

  textEditOverlay.style.left = `${scx - w / 2}px`;
  textEditOverlay.style.top = `${scy - measuredH / 2}px`;
  textEditOverlay.style.transform = `rotate(${wt.rotation || 0}deg) scale(${vp.zoom})`;
}

function openTextEdit(node) {
  if (!node || node.type !== 'TEXT') return;
  closeCommentPopover();
  textEditPreDoc = structuredClone(state.document);
  textEditInitialChars = node.characters ?? '';
  state.inlineEditNodeId = node.id;
  state.selectedIds = [node.id];

  textEditOverlay.value = textEditInitialChars;
  textEditOverlay.classList.remove('hidden');
  positionTextOverlay();
  scheduleRender();

  setTimeout(() => {
    textEditOverlay.focus();
    textEditOverlay.select();
  }, 0);
}

function closeTextEdit(commit = true) {
  if (!state.inlineEditNodeId) return;
  const nodeId = state.inlineEditNodeId;

  // Measure scrollHeight BEFORE hiding textarea so display:none doesn't report 0
  textEditOverlay.style.height = 'auto';
  const measuredHeight = Math.max(20, textEditOverlay.scrollHeight);

  state.inlineEditNodeId = null;
  textEditOverlay.classList.add('hidden');

  const page = getCurrentPage();
  const found = page ? findNodeById(page, nodeId) : null;
  if (commit && found) {
    const nextText = textEditOverlay.value;
    if (textEditPreDoc && nextText !== textEditInitialChars) {
      history.push(textEditPreDoc, 'Edit text');
      found.node.characters = nextText;
      found.node.height = Math.max(found.node.height, measuredHeight);
      persistCurrentDocument(false);
    }
  } else if (!commit && found && textEditPreDoc) {
    found.node.characters = textEditInitialChars;
  }
  textEditPreDoc = null;
  textEditInitialChars = '';
  syncEditorUI();
  scheduleRender();
}

textEditOverlay.addEventListener('input', () => {
  const page = getCurrentPage();
  const found = page && state.inlineEditNodeId ? findNodeById(page, state.inlineEditNodeId) : null;
  if (found) {
    found.node.characters = textEditOverlay.value;
    positionTextOverlay();
  }
});

textEditOverlay.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape' || ((e.metaKey || e.ctrlKey) && e.key === 'Enter')) {
    e.preventDefault();
    closeTextEdit(true);
  }
});

textEditOverlay.addEventListener('blur', () => {
  closeTextEdit(true);
});

// ============================================================
// Comments Popover
// ============================================================

const commentsPopover = new CommentsPopover({
  popoverEl: commentPopover,
  containerEl: canvasContainer,
  getState: () => ({
    document: state.document,
    page: getCurrentPage(),
    viewport: getViewport(),
  }),
  onCommitMutation: (label, mutator) => {
    if (!state.document) return;
    history.push(state.document, label);
    mutator(state.document);
    syncEditorUI();
    persistCurrentDocument(false);
    scheduleRender();
  },
});

function handleCommentCanvasClick(worldX, worldY) {
  commentsPopover.handleCanvasClick(worldX, worldY);
}

function positionCommentPopover() {
  commentsPopover.position();
}

function closeCommentPopover() {
  commentsPopover.close();
}

function renderCommentPopover() {
  commentsPopover.render();
}

// ============================================================
// Image Placement (deduplicated into doc.images[hash])
// ============================================================

function placeImageFileOnCanvas(file, worldPos = null) {
  if (!file || !state.document) return;
  const page = getCurrentPage();
  if (!page) return;
  const reader = new FileReader();
  reader.onload = () => {
    const dataUrl = String(reader.result || '');
    if (!dataUrl || !state.document) return;
    const probe = new Image();
    probe.onload = () => {
      const maxDim = 560;
      let w = probe.naturalWidth || 240;
      let h = probe.naturalHeight || 180;
      if (w > maxDim || h > maxDim) {
        const s = maxDim / Math.max(w, h);
        w = Math.round(w * s);
        h = Math.round(h * s);
      }
      const vp = getViewport();
      const rect = editorCanvas.getBoundingClientRect();
      const cx = worldPos ? worldPos.x : (rect.width / 2 - vp.x) / vp.zoom;
      const cy = worldPos ? worldPos.y : (rect.height / 2 - vp.y) / vp.zoom;

      const hash = computeFastHashHex(dataUrl);
      if (!state.document.images || typeof state.document.images !== 'object') {
        state.document.images = {};
      }
      state.document.images[hash] = dataUrl;

      const node = createDefaultNode('IMAGE', {
        name: file.name.replace(/\.[^.]+$/, '') || 'Image',
        x: Math.round(cx - w / 2),
        y: Math.round(cy - h / 2),
        width: w,
        height: h,
        imageHash: hash,
        imageDataUrl: null,
        scaleMode: 'FILL',
      });

      history.push(state.document, 'Place image');
      page.children.push(node);
      state.selectedIds = [node.id];
      setTool('SELECT');
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
      showToast(`Placed ${node.name}`);
    };
    probe.src = dataUrl;
  };
  reader.readAsDataURL(file);
}

// ============================================================
// Align & Distribute
// ============================================================

function alignSelected(mode) {
  const page = getCurrentPage();
  if (!page || state.selectedIds.length === 0) return;

  const items = [];
  for (const id of state.selectedIds) {
    const found = findNodeById(page, id);
    const bounds = getNodeWorldBounds(page, id);
    if (found && bounds) {
      items.push({ found, bounds });
    }
  }
  if (items.length === 0) return;

  // Target reference box: parent frame if 1 item inside frame, else selection bounding box
  let refBounds;
  if (items.length === 1) {
    const parent = items[0].found.parent;
    if (parent && parent !== page) {
      refBounds = getNodeWorldBounds(page, parent.id);
    } else {
      return; // Nothing to align single top-level item against
    }
  } else {
    refBounds = getSelectionBounds(page, state.selectedIds);
  }
  if (!refBounds) return;

  history.push(state.document, `Align ${mode}`);

  if (mode === 'distH' && items.length >= 3) {
    items.sort((a, b) => a.bounds.x - b.bounds.x);
    const totalW = items.reduce((s, it) => s + it.bounds.width, 0);
    const minX = items[0].bounds.x;
    const maxX = items[items.length - 1].bounds.x + items[items.length - 1].bounds.width;
    const gap = (maxX - minX - totalW) / (items.length - 1);
    let cursor = minX;
    for (const it of items) {
      const dx = cursor - it.bounds.x;
      it.found.node.x += dx;
      cursor += it.bounds.width + gap;
    }
  } else if (mode === 'distV' && items.length >= 3) {
    items.sort((a, b) => a.bounds.y - b.bounds.y);
    const totalH = items.reduce((s, it) => s + it.bounds.height, 0);
    const minY = items[0].bounds.y;
    const maxY = items[items.length - 1].bounds.y + items[items.length - 1].bounds.height;
    const gap = (maxY - minY - totalH) / (items.length - 1);
    let cursor = minY;
    for (const it of items) {
      const dy = cursor - it.bounds.y;
      it.found.node.y += dy;
      cursor += it.bounds.height + gap;
    }
  } else {
    for (const it of items) {
      let dx = 0;
      let dy = 0;
      if (mode === 'left') dx = refBounds.x - it.bounds.x;
      else if (mode === 'centerH')
        dx = refBounds.x + refBounds.width / 2 - (it.bounds.x + it.bounds.width / 2);
      else if (mode === 'right')
        dx = refBounds.x + refBounds.width - (it.bounds.x + it.bounds.width);
      else if (mode === 'top') dy = refBounds.y - it.bounds.y;
      else if (mode === 'centerV')
        dy = refBounds.y + refBounds.height / 2 - (it.bounds.y + it.bounds.height / 2);
      else if (mode === 'bottom')
        dy = refBounds.y + refBounds.height - (it.bounds.y + it.bounds.height);
      it.found.node.x += dx;
      it.found.node.y += dy;
    }
  }

  syncEditorUI();
  scheduleRender();
  persistCurrentDocument(false);
}

// ============================================================
// Panels Initialization
// ============================================================

const homeView = new HomeView(homeViewEl, {
  onCreateBlank: () => createAndOpenFile({ name: 'Untitled' }),
  onCreateTemplate: (templateId) => createAndOpenFile({ templateId }),
  onTriggerImport: () => fileImportInput.click(),
  onImportFile: handleImportFile,
  onOpenFile: loadAndOpenFile,
  onToggleTheme: () => applyTheme(state.theme === 'dark' ? 'light' : 'dark'),
  onRenameFile: async (id, nextName) => {
    const res = await syncManager.renameFile(id, nextName);
    if (res?.toast) {
      showToast(res.toast.message, res.toast.variant);
    }
    await refreshFilesList();
  },
  onDuplicateFile: async (id) => {
    await flushAllPendingSaves();
    try {
      const res = await apiFetch(`/api/files/${encodeURIComponent(id)}/duplicate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const storeId = res.headers?.get?.('x-openfig-store-id') || null;
      const rawDup = await res.json();
      const dup = normalizeDocument(rawDup);
      if (typeof rawDup.lineage === 'string' && rawDup.lineage) dup.lineage = rawDup.lineage;
      syncManager.recordServerDoc(dup, storeId);
    } catch (err) {
      const orig = lsReadDoc(id);
      const dirtyMap = lsReadDirtyMap();
      const hasDirty = Object.hasOwn(dirtyMap, id) && Boolean(dirtyMap[id]);
      if (
        err.status === 404 &&
        orig?._storeId &&
        err.storeId &&
        orig._storeId === err.storeId &&
        !hasDirty
      ) {
        lsDeleteDoc(id);
        showToast('File was deleted on server', 'error');
        await refreshFilesList();
        return;
      }
      if (!isOfflineError(err) && err.status !== 404) {
        showToast(`Duplicate failed: ${err.message}`, 'error');
        return;
      }
      if (orig) {
        const dup = normalizeDocument(structuredClone(orig));
        dup.id = generateId('doc');
        dup.revision = 1;
        dup.name = `${orig.name} (Copy)`;
        dup.createdAt = new Date().toISOString();
        dup.updatedAt = dup.createdAt;
        const offlineRes = syncManager.recordCreatedOffline(dup);
        if (!offlineRes.ok) {
          showToast('Duplicate failed: browser storage quota exceeded', 'error');
        }
      }
    }
    await refreshFilesList();
  },
  onExportFile: async (id, format) => {
    await flushAllPendingSaves();
    let doc = null;
    try {
      const res = await apiFetch(`/api/files/${encodeURIComponent(id)}`);
      doc = normalizeDocument(await res.json());
    } catch {
      doc = lsReadDoc(id);
    }
    if (doc) await exportDocument(doc, format);
  },
  onDeleteFile: async (id) => {
    ++openRequestSeq;
    await syncManager.cancelForDelete(id);

    try {
      await apiFetch(`/api/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (err) {
      if (err.status && err.status !== 404) {
        showToast(`Delete failed: ${err.message}`, 'error');
        return;
      }
    }
    lsDeleteDoc(id);
    await refreshFilesList();
    showToast('File deleted');
  },
});

const layersPanel = new LayersPanel({
  pagesEl: document.getElementById('pages-list'),
  layersEl: document.getElementById('layers-tree'),
  addPageBtn: document.getElementById('btn-add-page'),
  callbacks: {
    onAddPage: () => {
      if (!state.document) return;
      history.push(state.document, 'Add page');
      const idx = state.document.pages.length + 1;
      const newPage = createEmptyPage(`Page ${idx}`);
      state.document.pages.push(newPage);
      state.document.currentPageId = newPage.id;
      state.selectedIds = [];
      interaction?.resetTransientState?.();
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onSelectPage: (pageId) => {
      if (!state.document) return;
      state.document.currentPageId = pageId;
      state.selectedIds = [];
      closeTextEdit(true);
      closeCommentPopover();
      interaction?.resetTransientState?.();
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onRenamePage: (pageId, nextName) => {
      if (!state.document) return;
      const page = state.document.pages.find((p) => p.id === pageId);
      if (!page) return;
      history.push(state.document, 'Rename page');
      page.name = nextName;
      syncEditorUI();
      persistCurrentDocument(false);
    },
    onDeletePage: (pageId) => {
      if (!state.document || state.document.pages.length <= 1) return;
      history.push(state.document, 'Delete page');
      state.document.pages = state.document.pages.filter((p) => p.id !== pageId);
      if (state.document.currentPageId === pageId) {
        state.document.currentPageId = state.document.pages[0].id;
      }
      state.selectedIds = [];
      interaction?.resetTransientState?.();
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onSelectNode: (nodeId, additive) => {
      if (additive) {
        if (state.selectedIds.includes(nodeId)) {
          state.selectedIds = state.selectedIds.filter((id) => id !== nodeId);
        } else {
          state.selectedIds = [...state.selectedIds, nodeId];
        }
      } else {
        state.selectedIds = [nodeId];
      }
      syncEditorUI();
      scheduleRender();
    },
    onRenameNode: (nodeId, nextName) => {
      const page = getCurrentPage();
      const found = page ? findNodeById(page, nodeId) : null;
      if (!found) return;
      history.push(state.document, 'Rename layer');
      found.node.name = nextName;
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onToggleVisible: (nodeId) => {
      const page = getCurrentPage();
      const found = page ? findNodeById(page, nodeId) : null;
      if (!found) return;
      history.push(state.document, 'Toggle visibility');
      found.node.visible = found.node.visible === false;
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onToggleLock: (nodeId) => {
      const page = getCurrentPage();
      const found = page ? findNodeById(page, nodeId) : null;
      if (!found) return;
      history.push(state.document, 'Toggle lock');
      found.node.locked = !found.node.locked;
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onReorderStep: (nodeId, delta) => {
      const page = getCurrentPage();
      const found = page ? findNodeById(page, nodeId) : null;
      if (!found || !found.parent || !Array.isArray(found.parent.children)) return;
      const arr = found.parent.children;
      const targetIdx = found.index + delta;
      if (targetIdx < 0 || targetIdx >= arr.length) return;
      history.push(state.document, 'Reorder layer');
      const [item] = arr.splice(found.index, 1);
      arr.splice(targetIdx, 0, item);
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
    onDropReorder: (sourceId, targetId, position) => {
      const page = getCurrentPage();
      if (!page || sourceId === targetId) return;
      const src = findNodeById(page, sourceId);
      const tgt = findNodeById(page, targetId);
      if (!src || !tgt || !tgt.parent) return;
      if (findNodeById(src.node, targetId)) return;

      const srcWorld = getNodeWorldTransform(page, sourceId);
      history.push(state.document, 'Move layer in tree');
      const removed = removeNodeById(page, sourceId);
      if (!removed) return;

      const updatedTarget = findNodeById(page, targetId);
      if (!updatedTarget || !updatedTarget.parent) return;

      const destParent = position === 'inside' ? updatedTarget.node : updatedTarget.parent;
      if (src.parent?.id !== destParent?.id && srcWorld) {
        const local = worldToLocalTransform(
          page,
          destParent === page ? null : destParent.id,
          srcWorld.x,
          srcWorld.y,
          srcWorld.rotation,
          srcWorld.width,
          srcWorld.height,
          srcWorld.flipX,
          srcWorld.flipY
        );
        removed.x = local.x;
        removed.y = local.y;
        removed.rotation = local.rotation;
        removed.flipX = local.flipX;
        removed.flipY = local.flipY;
      }

      if (position === 'inside') {
        if (!Array.isArray(destParent.children)) destParent.children = [];
        destParent.children.push(removed);
      } else {
        const insertIdx = position === 'after' ? updatedTarget.index + 1 : updatedTarget.index;
        destParent.children.splice(insertIdx, 0, removed);
      }

      state.selectedIds = [removed.id];
      syncEditorUI();
      scheduleRender();
      persistCurrentDocument(false);
    },
  },
});

const inspectorPanel = new InspectorPanel({
  bodyEl: document.getElementById('inspector-body'),
  tabButtons: Array.from(document.querySelectorAll('[data-inspector-tab]')),
  callbacks: {
    getSnapshot: () => (state.document ? structuredClone(state.document) : null),
    onToast: (msg) => showToast(msg),
    onAlign: alignSelected,
    onUpdatePage: (patch, { commit = true, snapshot = null, label = 'Edit page' } = {}) => {
      if (state.isReplacingDoc) return;
      const page = getCurrentPage();
      if (!page) return;
      if (commit) {
        history.push(snapshot || state.document, label);
      }
      Object.assign(page, patch);
      scheduleRender();
      if (commit) {
        syncEditorUI();
        persistCurrentDocument(false);
      }
    },
    onUpdateSelectedNodes: (
      mutator,
      { commit = true, snapshot = null, label = 'Edit layer', targetIds = null } = {}
    ) => {
      if (state.isReplacingDoc) return;
      const page = getCurrentPage();
      const idsToUpdate = Array.isArray(targetIds) ? targetIds : state.selectedIds;
      if (!page || idsToUpdate.length === 0) return;
      if (commit) {
        history.push(snapshot || state.document, label);
      }
      for (const id of idsToUpdate) {
        const found = findNodeById(page, id);
        if (found) mutator(found.node);
      }
      scheduleRender();
      if (commit) {
        syncEditorUI();
        persistCurrentDocument(false);
      }
    },
    onExport: ({ format, scale, selectionOnly }) => {
      exportDocument(state.document, format, { scale, selectionOnly });
    },
  },
});

// ============================================================
// Toolbar, Dropdowns, Modals & Global Listeners
// ============================================================

// Blur active inspector input BEFORE canvas pointerdown changes selection
editorCanvas.addEventListener(
  'pointerdown',
  () => {
    const active = document.activeElement;
    const inspBody = document.getElementById('inspector-body');
    if (active && inspBody && inspBody.contains(active) && typeof active.blur === 'function') {
      active.blur();
    }
  },
  { capture: true }
);

function closeAllMenus() {
  document.querySelectorAll('.dropdown-menu').forEach((m) => m.classList.add('hidden'));
}

function toggleMenu(menuId) {
  const menu = document.getElementById(menuId);
  const wasHidden = menu.classList.contains('hidden');
  closeAllMenus();
  if (wasHidden) menu.classList.remove('hidden');
}

document.addEventListener('click', (e) => {
  if (!e.target.closest('.menu-anchor')) {
    closeAllMenus();
  }
});

document.getElementById('btn-home').addEventListener('click', () => returnToHome());
document.getElementById('btn-file-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleMenu('file-menu');
});
document.getElementById('btn-shape-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleMenu('shape-menu');
});
document.getElementById('btn-zoom-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  toggleMenu('zoom-menu');
});

document.querySelectorAll('#toolbar-tools [data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => {
    setTool(btn.dataset.tool);
  });
});

document.querySelectorAll('#shape-menu [data-shape-tool]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const toolName = btn.dataset.shapeTool;
    closeAllMenus();
    if (toolName === 'IMAGE') {
      pendingPlaceImageDrop = null;
      imageUploadInput.click();
      return;
    }
    setTool(toolName);
  });
});

document.querySelectorAll('#file-menu [data-file-action]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const act = btn.dataset.fileAction;
    closeAllMenus();
    if (act === 'new') await createAndOpenFile({ name: 'Untitled' });
    else if (act === 'import') fileImportInput.click();
    else if (act === 'export-fig') await exportDocument(state.document, 'fig');
    else if (act === 'export-svg') await exportDocument(state.document, 'svg');
    else if (act === 'export-png') await exportDocument(state.document, 'png', { scale: 2 });
    else if (act === 'export-json') await exportDocument(state.document, 'json');
    else if (act === 'toggle-grid') {
      state.showGrid = !state.showGrid;
      scheduleRender();
    } else if (act === 'toggle-rulers') {
      state.showRulers = !state.showRulers;
      scheduleRender();
    } else if (act === 'toggle-theme') {
      applyTheme(state.theme === 'dark' ? 'light' : 'dark');
    } else if (act === 'shortcuts') {
      document.getElementById('shortcuts-modal').classList.remove('hidden');
    }
  });
});

document.querySelectorAll('#zoom-menu [data-zoom-action]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const act = btn.dataset.zoomAction;
    closeAllMenus();
    if (act === 'in') zoomBy(1.25);
    else if (act === 'out') zoomBy(0.8);
    else if (act === '100') {
      const vp = getViewport();
      const rect = editorCanvas.getBoundingClientRect();
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const wx = (cx - vp.x) / vp.zoom;
      const wy = (cy - vp.y) / vp.zoom;
      handleViewportChange({ x: cx - wx, y: cy - wy, zoom: 1 });
    } else if (act === 'fit') zoomToFit();
    else if (act === 'selection') zoomToSelection();
    else if (act === 'grid') {
      state.showGrid = !state.showGrid;
      scheduleRender();
    } else if (act === 'rulers') {
      state.showRulers = !state.showRulers;
      scheduleRender();
    }
  });
});

document.getElementById('btn-undo').addEventListener('click', performUndo);
document.getElementById('btn-redo').addEventListener('click', performRedo);
document.getElementById('btn-theme-toggle').addEventListener('click', () => {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
});

docTitleInput.addEventListener('change', () => {
  if (!state.document) return;
  const next = docTitleInput.value.trim() || 'Untitled';
  if (next !== state.document.name) {
    history.push(state.document, 'Rename document');
    state.document.name = next;
    syncEditorUI();
    persistCurrentDocument(false);
  }
});
docTitleInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') docTitleInput.blur();
});

// Hidden file inputs
fileImportInput.addEventListener('change', () => {
  const file = fileImportInput.files?.[0];
  fileImportInput.value = '';
  if (file) handleImportFile(file);
});

imageUploadInput.addEventListener('change', () => {
  const file = imageUploadInput.files?.[0];
  imageUploadInput.value = '';
  if (file) {
    placeImageFileOnCanvas(file, pendingPlaceImageDrop);
    pendingPlaceImageDrop = null;
  }
});

// Drag and drop files onto Editor Canvas
canvasContainer.addEventListener('dragover', (e) => {
  e.preventDefault();
});
canvasContainer.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (file.type.startsWith('image/') && !file.name.toLowerCase().endsWith('.svg')) {
    const rect = editorCanvas.getBoundingClientRect();
    const vp = getViewport();
    const wx = (e.clientX - rect.left - vp.x) / vp.zoom;
    const wy = (e.clientY - rect.top - vp.y) / vp.zoom;
    placeImageFileOnCanvas(file, { x: wx, y: wy });
  } else {
    handleImportFile(file);
  }
});

// Shortcuts modal
document.getElementById('btn-shortcuts').addEventListener('click', () => {
  shortcutsModal.classList.remove('hidden');
});
document.getElementById('btn-status-shortcuts').addEventListener('click', () => {
  shortcutsModal.classList.remove('hidden');
});
document.getElementById('btn-close-shortcuts').addEventListener('click', () => {
  shortcutsModal.classList.add('hidden');
});
shortcutsModal.addEventListener('click', (e) => {
  if (e.target === shortcutsModal) shortcutsModal.classList.add('hidden');
});

// Present / Preview modal
const presentStage = document.getElementById('present-stage');
const presentTitle = document.getElementById('present-title');
const presentFrameLabel = document.getElementById('present-frame-label');

async function renderPresentSlide() {
  if (!state.document) return;
  const page = getCurrentPage();
  if (!page) return;
  presentStage.innerHTML = '';
  const frames = state.presentFrames;
  let targetIds = [];
  if (frames.length > 0) {
    const f = frames[state.presentIndex];
    targetIds = [f.id];
    presentFrameLabel.textContent = `${f.name} (${state.presentIndex + 1} / ${frames.length})`;
  } else {
    presentFrameLabel.textContent = page.name;
  }

  const dataUrl = await exportNodesToPngDataUrlAsync(page, targetIds, 2, {
    document: state.document,
    images: state.document.images || {},
  });
  if (dataUrl) {
    const img = document.createElement('img');
    img.src = dataUrl;
    img.alt = 'Design preview';
    presentStage.appendChild(img);
  } else {
    presentStage.innerHTML = '<div style="color:#888;">Empty canvas</div>';
  }
  document.getElementById('present-prev').disabled = frames.length <= 1;
  document.getElementById('present-next').disabled = frames.length <= 1;
}

document.getElementById('btn-present').addEventListener('click', () => {
  if (!state.document) return;
  const page = getCurrentPage();
  state.presentFrames = (page?.children || []).filter(
    (n) => n.visible !== false && n.type === 'FRAME'
  );
  state.presentIndex = 0;
  presentTitle.textContent = state.document.name || 'Preview';
  presentModal.classList.remove('hidden');
  renderPresentSlide();
});

document.getElementById('present-prev').addEventListener('click', () => {
  if (state.presentFrames.length <= 1) return;
  state.presentIndex =
    (state.presentIndex - 1 + state.presentFrames.length) % state.presentFrames.length;
  renderPresentSlide();
});

document.getElementById('present-next').addEventListener('click', () => {
  if (state.presentFrames.length <= 1) return;
  state.presentIndex = (state.presentIndex + 1) % state.presentFrames.length;
  renderPresentSlide();
});

document.getElementById('present-close').addEventListener('click', () => {
  presentModal.classList.add('hidden');
});

// Global shortcuts for Grid, Rulers, Modals
window.addEventListener('keydown', (e) => {
  const activeTag = document.activeElement?.tagName;
  const isTyping =
    activeTag === 'INPUT' ||
    activeTag === 'TEXTAREA' ||
    activeTag === 'SELECT' ||
    document.activeElement?.isContentEditable;

  if (e.key === 'Escape') {
    if (!presentModal.classList.contains('hidden')) {
      presentModal.classList.add('hidden');
      return;
    }
    if (!shortcutsModal.classList.contains('hidden')) {
      shortcutsModal.classList.add('hidden');
      return;
    }
    if (!commentPopover.classList.contains('hidden')) {
      closeCommentPopover();
      return;
    }
  }

  if (isTyping || state.view !== 'editor' || isAnyModalOpen()) return;

  if ((e.metaKey || e.ctrlKey) && e.key === "'") {
    e.preventDefault();
    state.showGrid = !state.showGrid;
    scheduleRender();
  } else if (e.shiftKey && !e.metaKey && !e.ctrlKey && e.key.toUpperCase() === 'R') {
    e.preventDefault();
    state.showRulers = !state.showRulers;
    scheduleRender();
  }
});

// Conflict banner resolution actions
document.getElementById('btn-conflict-keep').addEventListener('click', async () => {
  if (!state.document || !state.conflict) return;
  const docId = state.document.id;
  let targetRev = state.conflict.currentRevision;
  let targetLineage = state.conflict.currentLineage;
  let targetStoreId = state.conflict.currentStoreId;
  if (targetRev == null || !targetLineage) {
    try {
      const res = await apiFetch(`/api/files/${encodeURIComponent(docId)}`);
      const latest = await res.json();
      if (state.document?.id !== docId) return;
      targetRev = Number(latest.revision) || targetRev || 1;
      targetLineage = latest.lineage || targetLineage;
      targetStoreId = res.headers?.get?.('x-openfig-store-id') || targetStoreId;
    } catch {
      targetRev = Number(targetRev) || 1;
    }
  }
  syncManager.setConfirmedRevision(docId, targetRev, targetLineage, targetStoreId);
  state.document.revision = Number(targetRev) || 1;
  if (targetLineage) state.document.lineage = targetLineage;
  if (targetStoreId) state.document._storeId = targetStoreId;
  hideConflictBanner();
  await persistCurrentDocument(true);
});

document.getElementById('btn-conflict-load').addEventListener('click', async () => {
  if (!state.document || state.isReplacingDoc) return;
  const docId = state.document.id;
  state.isReplacingDoc = true;
  if (document.activeElement && document.activeElement !== document.body && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
  closeColorPicker();
  closeTextEdit(false);
  closeCommentPopover();

  const keepBtn = document.getElementById('btn-conflict-keep');
  const loadBtn = document.getElementById('btn-conflict-load');
  const copyBtn = document.getElementById('btn-conflict-copy');
  if (keepBtn) keepBtn.disabled = true;
  if (loadBtn) loadBtn.disabled = true;
  if (copyBtn) copyBtn.disabled = true;

  try {
    const startGen = await syncManager.beginReplace(docId);
    const res = await apiFetch(`/api/files/${encodeURIComponent(docId)}`);
    const storeId = res.headers?.get?.('x-openfig-store-id') || null;
    const rawLatest = await res.json();
    const latest = normalizeDocument(rawLatest);
    if (typeof rawLatest.lineage === 'string' && rawLatest.lineage) {
      latest.lineage = rawLatest.lineage;
    }
    if (state.document?.id !== docId || syncManager.getEditGen(docId) !== startGen) {
      return;
    }
    await syncManager.cancelPendingSaves(docId);
    hideConflictBanner();
    syncManager.recordServerDoc(latest, storeId);
    openDocument(latest);
    showToast('Loaded latest version from server');
  } catch (err) {
    showToast(`Failed to load latest: ${err.message}`, 'error');
  } finally {
    syncManager.endReplace(docId);
    state.isReplacingDoc = false;
    if (keepBtn) keepBtn.disabled = false;
    if (loadBtn) loadBtn.disabled = false;
    if (copyBtn) copyBtn.disabled = false;
  }
});

document.getElementById('btn-conflict-copy').addEventListener('click', async () => {
  if (!state.document) return;
  const oldId = state.document.id;
  const copy = normalizeDocument(structuredClone(state.document));
  copy.id = generateId('doc');
  copy.name = `${copy.name || 'Untitled'} (Copy)`;
  copy.createdAt = new Date().toISOString();
  copy.updatedAt = copy.createdAt;
  copy.revision = 1;
  await syncManager.cancelPendingSaves(oldId);
  hideConflictBanner();
  await createAndOpenFile({ document: copy, skipLeaveGuard: true });
  showToast('Saved your edits as a new copy');
});

function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Browser Back/Forward navigation
window.addEventListener('hashchange', async () => {
  const hash = window.location.hash || '';
  const match = hash.match(/^#file=([^&]+)$/);
  if (match) {
    const fileId = safeDecodeURIComponent(match[1]);
    if (state.view !== 'editor' || state.document?.id !== fileId) {
      const opened = await loadAndOpenFile(fileId);
      if (opened === false && state.document) {
        window.location.hash = `#file=${encodeURIComponent(state.document.id)}`;
      }
    }
  } else if (state.view === 'editor') {
    const left = await returnToHome({ updateHash: false });
    if (left === false && state.document) {
      window.location.hash = `#file=${encodeURIComponent(state.document.id)}`;
    }
  }
});

// Flush pending saves on unload
window.addEventListener('pagehide', () => {
  flushAllPendingSaves({ keepalive: true });
});
window.addEventListener('beforeunload', () => {
  flushAllPendingSaves({ keepalive: true });
});

const resizeObserver = new ResizeObserver(() => {
  scheduleRender();
});
resizeObserver.observe(canvasContainer);

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ============================================================
// Startup
// ============================================================

async function init() {
  applyTheme(state.theme);
  await refreshFilesList();

  const hash = window.location.hash || '';
  const match = hash.match(/^#file=([^&]+)$/);
  if (match) {
    const fileId = safeDecodeURIComponent(match[1]);
    await loadAndOpenFile(fileId);
  }
}

init();
