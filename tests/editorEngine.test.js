import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createEmptyDocument,
  createStarterDocument,
  createDefaultNode,
  findNodeById,
  getAbsolutePosition,
  getNodeWorldBounds,
  makeSolidPaint,
} from '../src/model/schema.js';
import { HistoryManager } from '../src/editor/history.js';
import {
  CanvasRenderer,
  computeSmartSnap,
  clampCornerRadii,
  computeAutoLayoutPositions,
  normalizeViewport,
  worldToScreen,
  screenToWorld,
  getSelectionHandles,
  exportNodesToPngDataUrl,
  exportNodesToPngDataUrlAsync,
  renderThumbnailDataUrl,
  renderThumbnailDataUrlAsync,
  clearImageCache,
  getImageCacheSize,
  MAX_IMAGE_CACHE_SIZE,
  ACCENT_COLOR,
  MIN_ZOOM,
  MAX_ZOOM,
} from '../src/editor/renderer.js';
import {
  InteractionController,
  hitTestPage,
  hitTestSelectionControls,
  computeResizedBounds,
  computeRotationAngle,
  findNodesInMarquee,
  groupNodes,
  ungroupNodes,
  reorderNodes,
  buildVectorNodeFromPenPoints,
  scaleNodeGeometry,
  worldToParentLocal,
} from '../src/editor/interaction.js';

function approx(actual, expected, eps = 1e-4, msg) {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    msg || `Expected ${actual} to be within ${eps} of ${expected}`
  );
}

// ---------- HistoryManager Tests ----------

test('HistoryManager: push, undo, redo, deep-clone immutability, clear, maxEntries', () => {
  const history = new HistoryManager(3);
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
  assert.equal(history.undo({}), null);
  assert.equal(history.redo({}), null);

  const doc0 = createEmptyDocument('Doc 0');
  const rect = createDefaultNode('RECTANGLE', { id: 'r1', x: 10, y: 20 });
  doc0.pages[0].children.push(rect);

  history.push(doc0, 'Move rect');
  assert.equal(history.canUndo(), true);
  assert.equal(history.canRedo(), false);
  assert.equal(history.peekUndoLabel(), 'Move rect');

  // Mutating original doc0 after push must NOT corrupt history snapshot
  doc0.pages[0].children[0].x = 999;
  doc0.name = 'Mutated';

  const doc1 = createEmptyDocument('Doc 1');
  doc1.pages[0].children.push(createDefaultNode('RECTANGLE', { id: 'r1', x: 50, y: 20 }));

  const restored = history.undo(doc1);
  assert.ok(restored);
  assert.equal(restored.name, 'Doc 0');
  assert.equal(restored.pages[0].children[0].x, 10);
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), true);
  assert.equal(history.peekRedoLabel(), 'Move rect');

  // Mutating restored must NOT affect future redo/undo
  restored.pages[0].children[0].x = -500;
  const redone = history.redo(restored);
  assert.ok(redone);
  assert.equal(redone.name, 'Doc 1');
  assert.equal(redone.pages[0].children[0].x, 50);

  // Pushing clears redo stack
  history.undo(redone);
  assert.equal(history.canRedo(), true);
  history.push(createEmptyDocument('Branch'), 'Branch edit');
  assert.equal(history.canRedo(), false);

  // maxEntries = 3 eviction
  history.clear();
  for (let i = 1; i <= 5; i++) {
    history.push(createEmptyDocument(`Step ${i}`), `Step ${i}`);
  }
  assert.equal(history.undoCount, 3);
  const s5 = history.undo(createEmptyDocument('Current'));
  const s4 = history.undo(s5);
  const s3 = history.undo(s4);
  assert.equal(s5.name, 'Step 5');
  assert.equal(s4.name, 'Step 4');
  assert.equal(s3.name, 'Step 3');
  assert.equal(history.canUndo(), false);

  history.clear();
  assert.equal(history.canUndo(), false);
  assert.equal(history.canRedo(), false);
});

// ---------- Viewport, Corner Radius & Auto Layout Tests ----------

test('Viewport transforms and corner radius clamping', () => {
  const vp = normalizeViewport({ panX: 100, panY: 50, zoom: 2 });
  assert.deepEqual(vp, { x: 100, y: 50, zoom: 2 });

  const clamped = normalizeViewport({ x: 0, y: 0, zoom: 999 });
  assert.equal(clamped.zoom, MAX_ZOOM);
  const clampedLow = normalizeViewport({ x: 0, y: 0, zoom: 0.0001 });
  assert.equal(clampedLow.zoom, MIN_ZOOM);

  const scr = worldToScreen(30, 40, vp);
  assert.deepEqual(scr, { x: 160, y: 130 });
  const wld = screenToWorld(scr.x, scr.y, vp);
  assert.deepEqual(wld, { x: 30, y: 40 });

  // Uniform corner clamping
  assert.deepEqual(clampCornerRadii(100, 40, 30), [20, 20, 20, 20]);
  // Per-corner proportional clamping when topSum > width (60 + 60 = 120 > 60 -> scale 0.5)
  assert.deepEqual(clampCornerRadii(60, 100, 0, [60, 60, 20, 20]), [30, 30, 10, 10]);
});

test('Auto Layout calculates HORIZONTAL and VERTICAL child positions', () => {
  const hFrame = createDefaultNode('FRAME', {
    width: 300,
    height: 100,
    layoutMode: 'HORIZONTAL',
    itemSpacing: 12,
    padding: { top: 10, right: 10, bottom: 10, left: 16 },
    counterAxisAlignItems: 'CENTER',
    children: [
      createDefaultNode('RECTANGLE', { id: 'a', width: 40, height: 20 }),
      createDefaultNode('RECTANGLE', { id: 'b', width: 50, height: 40 }),
      createDefaultNode('RECTANGLE', { id: 'hidden', width: 50, height: 40, visible: false }),
    ],
  });

  const hPos = computeAutoLayoutPositions(hFrame);
  assert.equal(hPos.size, 2);
  assert.deepEqual(hPos.get('a'), { x: 16, y: 40, width: 40, height: 20 });
  assert.deepEqual(hPos.get('b'), { x: 68, y: 30, width: 50, height: 40 });

  const vFrame = createDefaultNode('FRAME', {
    width: 200,
    height: 300,
    layoutMode: 'VERTICAL',
    itemSpacing: 8,
    padding: 12,
    counterAxisAlignItems: 'MAX',
    children: [
      createDefaultNode('RECTANGLE', { id: 'c1', width: 60, height: 30 }),
      createDefaultNode('RECTANGLE', { id: 'c2', width: 80, height: 40 }),
    ],
  });
  const vPos = computeAutoLayoutPositions(vFrame);
  assert.deepEqual(vPos.get('c1'), { x: 128, y: 12, width: 60, height: 30 });
  assert.deepEqual(vPos.get('c2'), { x: 108, y: 50, width: 80, height: 40 });
});

// ---------- Smart Snapping Tests ----------

test('computeSmartSnap aligns edges and centers within threshold and generates guides', () => {
  const candidates = [
    { id: 'c1', x: 100, y: 100, width: 200, height: 100 }, // center=(200, 150), right=300, bottom=200
  ];

  // Moving box centerX = 147 + 50 = 197 (within 6px of candidate centerX 200)
  // Moving box top = 204 (within 6px of candidate bottom 200)
  const snap = computeSmartSnap({ x: 147, y: 204, width: 100, height: 40 }, candidates, 6);
  approx(snap.dx, 3);
  approx(snap.dy, -4);
  assert.equal(snap.snappedX, 200);
  assert.equal(snap.snappedY, 200);
  assert.equal(snap.guides.length, 2);
  assert.equal(snap.guides[0].axis, 'x');
  assert.equal(snap.guides[0].value, 200);
  assert.equal(snap.guides[1].axis, 'y');
  assert.equal(snap.guides[1].value, 200);

  // Outside threshold -> no snap
  const noSnap = computeSmartSnap({ x: 400, y: 400, width: 50, height: 50 }, candidates, 6);
  assert.equal(noSnap.dx, 0);
  assert.equal(noSnap.dy, 0);
  assert.equal(noSnap.guides.length, 0);
});

// ---------- Hit-Testing & Selection Controls Tests ----------

test('hitTestPage respects nested Frames/Groups, clipsContent, deepSelect, and geometry', () => {
  const doc = createEmptyDocument('Hit Test');
  const page = doc.pages[0];

  const rect = createDefaultNode('RECTANGLE', {
    id: 'rect1',
    x: 20,
    y: 20,
    width: 60,
    height: 40,
  });
  const clippedOut = createDefaultNode('RECTANGLE', {
    id: 'clipped',
    x: 350,
    y: 20,
    width: 80,
    height: 40,
  });
  const group = createDefaultNode('GROUP', {
    id: 'grp1',
    x: 40,
    y: 40,
    width: 100,
    height: 80,
    children: [rect],
  });
  const frame = createDefaultNode('FRAME', {
    id: 'frm1',
    x: 100,
    y: 100,
    width: 200,
    height: 200,
    clipsContent: true,
    children: [group, clippedOut],
  });
  const ellipse = createDefaultNode('ELLIPSE', {
    id: 'ell1',
    x: 500,
    y: 100,
    width: 100,
    height: 100,
  });
  const line = createDefaultNode('LINE', {
    id: 'line1',
    x: 500,
    y: 300,
    width: 100,
    height: 0,
    rotation: 45,
  });

  page.children.push(frame, ellipse, line);

  // World pos of rect1: (100+40+20, 100+40+20) = (160, 160), size 60x40
  const rootHit = hitTestPage(page, 180, 175, { scopeId: null, deepSelect: false });
  assert.equal(rootHit?.node.id, 'frm1');

  const frameScopeHit = hitTestPage(page, 180, 175, { scopeId: 'frm1', deepSelect: false });
  assert.equal(frameScopeHit?.node.id, 'grp1');

  const groupScopeHit = hitTestPage(page, 180, 175, { scopeId: 'grp1', deepSelect: false });
  assert.equal(groupScopeHit?.node.id, 'rect1');

  const deepHit = hitTestPage(page, 180, 175, { scopeId: null, deepSelect: true });
  assert.equal(deepHit?.node.id, 'rect1');

  // Clipped child outside frm1 bounds (x=100+350=450) should NOT be hit
  const clippedHit = hitTestPage(page, 470, 130, { deepSelect: true });
  assert.equal(clippedHit, null);

  // Ellipse corner (502, 102) misses; center (550, 150) hits
  assert.equal(hitTestPage(page, 502, 102), null);
  assert.equal(hitTestPage(page, 550, 150)?.node.id, 'ell1');

  // Rotated 45-deg line centered at (550, 300) passes right through (550, 300) and (550+25, 300+25)
  assert.equal(hitTestPage(page, 575, 325)?.node.id, 'line1');
  assert.equal(hitTestPage(page, 500, 350), null);
});

test('hitTestSelectionControls detects resize handles, corner-radius handles, and rotate zones', () => {
  const doc = createEmptyDocument('Handles');
  const page = doc.pages[0];
  const rect = createDefaultNode('RECTANGLE', {
    id: 'r1',
    x: 100,
    y: 100,
    width: 120,
    height: 80,
    cornerRadius: 16,
  });
  page.children.push(rect);
  const vp = { x: 0, y: 0, zoom: 1 };

  const se = hitTestSelectionControls(page, ['r1'], 220, 180, vp);
  assert.equal(se?.kind, 'resize');
  assert.equal(se?.handle, 'se');

  const cr = hitTestSelectionControls(page, ['r1'], 116, 116, vp);
  assert.equal(cr?.kind, 'corner-radius');
  assert.equal(cr?.cornerIndex, 0);

  const rot = hitTestSelectionControls(page, ['r1'], 232, 88, vp);
  assert.equal(rot?.kind, 'rotate');
  assert.equal(rot?.corner, 'ne');
});

test('findNodesInMarquee selects intersecting unlocked visible nodes', () => {
  const doc = createEmptyDocument('Marquee');
  const page = doc.pages[0];
  page.children.push(
    createDefaultNode('RECTANGLE', { id: 'a', x: 10, y: 10, width: 40, height: 40 }),
    createDefaultNode('RECTANGLE', { id: 'b', x: 100, y: 100, width: 40, height: 40 }),
    createDefaultNode('RECTANGLE', { id: 'locked', x: 20, y: 20, width: 30, height: 30, locked: true }),
    createDefaultNode('RECTANGLE', { id: 'hidden', x: 20, y: 20, width: 30, height: 30, visible: false })
  );
  const hits = findNodesInMarquee(page, { x: 0, y: 0, width: 60, height: 60 });
  assert.deepEqual(hits, ['a']);
});

// ---------- Resize & Rotate Math Tests ----------

test('computeResizedBounds supports handles, aspect lock, center resize, and rotated anchor pinning', () => {
  const orig = { x: 100, y: 100, width: 200, height: 100 };

  // SE drag
  const se = computeResizedBounds({ origBounds: orig, handle: 'se', dx: 40, dy: 20 });
  assert.deepEqual(se, { x: 100, y: 100, width: 240, height: 120, rotation: 0 });

  // NW drag keeps SE corner at (300, 200)
  const nw = computeResizedBounds({ origBounds: orig, handle: 'nw', dx: 20, dy: 10 });
  assert.deepEqual(nw, { x: 120, y: 110, width: 180, height: 90, rotation: 0 });

  // Aspect-locked SE drag
  const asp = computeResizedBounds({
    origBounds: orig,
    handle: 'se',
    dx: 100,
    dy: 10,
    keepAspect: true,
  });
  approx(asp.width / asp.height, 2);
  assert.equal(asp.width, 300);
  assert.equal(asp.height, 150);

  // Center resize keeps center at (200, 150)
  const ctr = computeResizedBounds({
    origBounds: orig,
    handle: 'e',
    dx: 25,
    dy: 0,
    fromCenter: true,
  });
  approx(ctr.x + ctr.width / 2, 200);
  approx(ctr.y + ctr.height / 2, 150);
  assert.equal(ctr.width, 250);

  // Rotated 90 deg SE drag: NW corner in world must remain stationary!
  const rotOrig = { x: 100, y: 100, width: 200, height: 100 };
  const nwBefore = getSelectionHandles(rotOrig, 90).handles.nw;
  const rotNext = computeResizedBounds({
    origBounds: rotOrig,
    handle: 'se',
    dx: -30,
    dy: 40,
    rotation: 90,
  });
  const nwAfter = getSelectionHandles(rotNext, 90).handles.nw;
  approx(nwAfter.x, nwBefore.x, 1e-6, 'Rotated resize NW anchor X drifted');
  approx(nwAfter.y, nwBefore.y, 1e-6, 'Rotated resize NW anchor Y drifted');
});

test('computeRotationAngle computes delta and snaps to 15deg with Shift', () => {
  const angle = computeRotationAngle({
    centerWorld: { x: 100, y: 100 },
    startPointerWorld: { x: 200, y: 100 }, // 0 deg
    currentPointerWorld: { x: 100, y: 200 }, // 90 deg
    startRotation: 15,
    snap15: false,
  });
  approx(angle, 105);

  const snapped = computeRotationAngle({
    centerWorld: { x: 100, y: 100 },
    startPointerWorld: { x: 200, y: 100 },
    currentPointerWorld: { x: 180, y: 138 },
    startRotation: 0,
    snap15: true,
  });
  assert.equal(snapped % 15, 0);
});

// ---------- Grouping, Ungrouping, Z-Order, Pen Vector Tests ----------

test('groupNodes, ungroupNodes, and reorderNodes preserve world positions and z-order', () => {
  const doc = createEmptyDocument('Group & Z');
  const page = doc.pages[0];
  page.children.push(
    createDefaultNode('RECTANGLE', { id: 'n1', x: 50, y: 60, width: 40, height: 40 }),
    createDefaultNode('RECTANGLE', { id: 'n2', x: 120, y: 80, width: 60, height: 50 }),
    createDefaultNode('RECTANGLE', { id: 'n3', x: 300, y: 300, width: 20, height: 20 })
  );

  // Reorder n1 forward, front, back
  const fwd = reorderNodes(page, ['n1'], 'forward');
  assert.deepEqual(
    fwd.page.children.map((n) => n.id),
    ['n2', 'n1', 'n3']
  );
  const front = reorderNodes(fwd.page, ['n2'], 'front');
  assert.deepEqual(
    front.page.children.map((n) => n.id),
    ['n1', 'n3', 'n2']
  );
  const back = reorderNodes(front.page, ['n2'], 'back');
  assert.deepEqual(
    back.page.children.map((n) => n.id),
    ['n2', 'n1', 'n3']
  );

  // Group n1 and n2
  const grouped = groupNodes(page, ['n1', 'n2']);
  assert.ok(grouped);
  assert.equal(grouped.groupNode.type, 'GROUP');
  assert.equal(grouped.groupNode.x, 50);
  assert.equal(grouped.groupNode.y, 60);
  assert.equal(grouped.groupNode.width, 130);
  assert.equal(grouped.groupNode.height, 70);

  // World pos of n2 inside group must match original (120, 80)
  const n2Pos = getAbsolutePosition(grouped.page, 'n2');
  assert.deepEqual(n2Pos, { x: 120, y: 80 });

  // Ungroup back
  const ungrouped = ungroupNodes(grouped.page, [grouped.groupNode.id]);
  assert.ok(ungrouped);
  assert.deepEqual(ungrouped.ungroupedIds, ['n1', 'n2']);
  assert.deepEqual(getAbsolutePosition(ungrouped.page, 'n2'), { x: 120, y: 80 });
});

test('buildVectorNodeFromPenPoints normalizes points to local bounds', () => {
  const vec = buildVectorNodeFromPenPoints(
    [
      { x: 100, y: 200, handleIn: null, handleOut: { x: 20, y: 0 } },
      { x: 250, y: 280, handleIn: { x: -20, y: 0 }, handleOut: null },
    ],
    true
  );
  assert.equal(vec.type, 'VECTOR');
  assert.equal(vec.x, 100);
  assert.equal(vec.y, 200);
  assert.equal(vec.width, 150);
  assert.equal(vec.height, 80);
  assert.equal(vec.paths[0].closed, true);
  assert.deepEqual(vec.paths[0].points[0], {
    x: 0,
    y: 0,
    handleIn: null,
    handleOut: { x: 20, y: 0 },
  });
  assert.deepEqual(vec.paths[0].points[1], {
    x: 150,
    y: 80,
    handleIn: { x: -20, y: 0 },
    handleOut: null,
  });
});

// ---------- InteractionController Integration & Mock DOM Tests ----------

test('InteractionController handles wheel zoom-to-cursor, shortcuts, input guard, pen tool, and destroy()', () => {
  function createEmitter() {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, evt) {
        for (const fn of listeners.get(type) || []) fn(evt);
      },
    };
  }

  const winEmitter = createEmitter();
  const prevWindow = globalThis.window;
  globalThis.window = winEmitter;

  try {
    const canvas = Object.assign(createEmitter(), {
      clientWidth: 1000,
      clientHeight: 800,
      style: { cursor: 'default' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
    });

    const doc = createEmptyDocument('Controller Test');
    let state = {
      document: doc,
      page: doc.pages[0],
      viewport: { x: 0, y: 0, zoom: 1 },
      selectedIds: [],
      hoveredId: null,
      tool: 'SELECT',
      showGrid: false,
      showRulers: true,
    };

    let undoCalls = 0;
    let redoCalls = 0;
    const mutations = [];
    const previewPatches = [];

    const ctrl = new InteractionController({
      canvas,
      getState: () => state,
      onMutate: (nextPage, label, meta) => {
        state.page = nextPage;
        mutations.push({ label, meta });
      },
      onSelect: (ids) => {
        state.selectedIds = ids;
      },
      onToolChange: (t) => {
        state.tool = t;
      },
      onViewportChange: (vp) => {
        state.viewport = vp;
      },
      onPreviewState: (patch) => {
        previewPatches.push(patch);
      },
      onUndo: () => {
        undoCalls += 1;
      },
      onRedo: () => {
        redoCalls += 1;
      },
    });

    // 1. Ctrl+Wheel zoom-to-cursor preserves world coordinate (300, 200) under cursor (300, 200)
    canvas.emit('wheel', {
      ctrlKey: true,
      deltaY: -120,
      deltaMode: 0,
      clientX: 300,
      clientY: 200,
      preventDefault() {},
    });
    assert.ok(state.viewport.zoom > 1);
    const afterWorld = screenToWorld(300, 200, state.viewport);
    approx(afterWorld.x, 300, 1e-6);
    approx(afterWorld.y, 200, 1e-6);

    // 2. Single-key shortcuts ignored when target is <input> / <textarea>
    winEmitter.emit('keydown', {
      key: 'r',
      target: { tagName: 'INPUT' },
      preventDefault() {},
    });
    assert.equal(state.tool, 'SELECT');

    // 3. Single-key 'P' activates PEN tool; two clicks + Enter creates a VECTOR node
    winEmitter.emit('keydown', {
      key: 'p',
      target: { tagName: 'CANVAS' },
      preventDefault() {},
    });
    assert.equal(state.tool, 'PEN');

    canvas.emit('pointerdown', { button: 0, clientX: 100, clientY: 100, preventDefault() {} });
    winEmitter.emit('pointerup', { button: 0, clientX: 100, clientY: 100 });
    canvas.emit('pointerdown', { button: 0, clientX: 250, clientY: 180, preventDefault() {} });
    winEmitter.emit('pointerup', { button: 0, clientX: 250, clientY: 180 });
    winEmitter.emit('keydown', {
      key: 'Enter',
      target: { tagName: 'CANVAS' },
      preventDefault() {},
    });
    assert.equal(mutations.length, 1);
    assert.equal(state.page.children.length, 1);
    assert.equal(state.page.children[0].type, 'VECTOR');
    assert.equal(state.tool, 'SELECT');

    // 4. Undo / Redo shortcuts
    winEmitter.emit('keydown', {
      key: 'z',
      metaKey: true,
      target: { tagName: 'CANVAS' },
      preventDefault() {},
    });
    winEmitter.emit('keydown', {
      key: 'z',
      metaKey: true,
      shiftKey: true,
      target: { tagName: 'CANVAS' },
      preventDefault() {},
    });
    assert.equal(undoCalls, 1);
    assert.equal(redoCalls, 1);

    // 5. destroy() removes all listeners cleanly
    ctrl.destroy();
    for (const set of canvas.listeners.values()) {
      assert.equal(set.size, 0);
    }
    for (const set of winEmitter.listeners.values()) {
      assert.equal(set.size, 0);
    }
  } finally {
    globalThis.window = prevWindow;
  }
});

// ---------- Renderer & Export / Thumbnail Smoke Tests ----------

test('CanvasRenderer, exportNodesToPngDataUrl, and renderThumbnailDataUrl render starter docs cleanly with mock 2D context', () => {
  function createMockCtx() {
    const noop = () => {};
    return {
      save: noop,
      restore: noop,
      setTransform: noop,
      translate: noop,
      scale: noop,
      rotate: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: noop,
      ellipse: noop,
      bezierCurveTo: noop,
      quadraticCurveTo: noop,
      rect: noop,
      clip: noop,
      fill: noop,
      stroke: noop,
      fillRect: noop,
      strokeRect: noop,
      fillText: noop,
      setLineDash: noop,
      measureText: (txt) => ({ width: String(txt || '').length * 7 }),
      createLinearGradient: () => ({ addColorStop: noop }),
      createRadialGradient: () => ({ addColorStop: noop }),
      drawImage: noop,
      fillStyle: '#000',
      strokeStyle: '#000',
      lineWidth: 1,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
    };
  }

  for (const templateId of ['mobile-app', 'dashboard', 'design-system']) {
    const doc = createStarterDocument(templateId);
    const page = doc.pages[0];

    const mockCanvas = {
      clientWidth: 1200,
      clientHeight: 800,
      width: 1200,
      height: 800,
      getContext: () => createMockCtx(),
    };

    const renderer = new CanvasRenderer(mockCanvas);
    renderer.render({
      document: doc,
      page,
      selectedIds: page.children[0] ? [page.children[0].id] : [],
      hoveredId: null,
      tool: 'SELECT',
      showGrid: true,
      showRulers: true,
      theme: 'dark',
      comments: doc.comments,
      cursorWorld: { x: 100, y: 120 },
    });

    const createCanvas = (w, h) => ({
      width: w,
      height: h,
      getContext: () => createMockCtx(),
      toDataURL: () => `data:image/png;base64,MOCK_${w}x${h}`,
    });

    const thumb = renderThumbnailDataUrl(page, 320, 200, { createCanvas });
    assert.equal(thumb, 'data:image/png;base64,MOCK_320x200');

    const png = exportNodesToPngDataUrl(page, [], 2, { createCanvas });
    assert.ok(png && png.startsWith('data:image/png;base64,MOCK_'));
  }

  // Headless Node without DOM returns null gracefully
  const emptyDoc = createEmptyDocument();
  assert.equal(renderThumbnailDataUrl(emptyDoc.pages[0]), null);
  assert.equal(exportNodesToPngDataUrl(emptyDoc.pages[0], []), null);
});

test('InteractionController: move drag with smart snap, Alt-duplicate, Shift-axis lock, Space+pan, and keyboard edit shortcuts', () => {
  function createEmitter() {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, evt) {
        for (const fn of listeners.get(type) || []) fn(evt);
      },
    };
  }

  const winEmitter = createEmitter();
  const prevWindow = globalThis.window;
  globalThis.window = winEmitter;

  try {
    const canvas = Object.assign(createEmitter(), {
      clientWidth: 1000,
      clientHeight: 800,
      style: { cursor: 'default' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
    });

    const doc = createEmptyDocument('Drag & Shortcuts');
    const page = doc.pages[0];
    const r1 = createDefaultNode('RECTANGLE', { id: 'r1', x: 100, y: 100, width: 100, height: 80 });
    const r2 = createDefaultNode('RECTANGLE', { id: 'r2', x: 300, y: 100, width: 100, height: 80 });
    const txt = createDefaultNode('TEXT', { id: 't1', x: 100, y: 300, width: 120, height: 30, characters: 'Hello' });
    page.children.push(r1, r2, txt);

    let state = {
      document: doc,
      page,
      viewport: { x: 0, y: 0, zoom: 1 },
      selectedIds: [],
      hoveredId: null,
      tool: 'SELECT',
      showGrid: false,
      showRulers: true,
    };

    const textEdits = [];
    const commentPlacements = [];
    const previews = [];

    const ctrl = new InteractionController({
      canvas,
      getState: () => state,
      onMutate: (nextPage, _label, meta) => {
        state.page = nextPage;
        if (meta?.selectedIds) state.selectedIds = meta.selectedIds;
      },
      onSelect: (ids) => {
        state.selectedIds = ids;
      },
      onToolChange: (t) => {
        state.tool = t;
      },
      onViewportChange: (vp) => {
        state.viewport = vp;
      },
      onRequestTextEdit: (node) => textEdits.push(node.id),
      onRequestPlaceComment: (x, y) => commentPlacements.push({ x, y }),
      onPreviewState: (patch) => previews.push(patch),
    });

    // Space + drag pans viewport
    winEmitter.emit('keydown', { key: ' ', target: { tagName: 'CANVAS' }, preventDefault() {} });
    canvas.emit('pointerdown', { button: 0, clientX: 500, clientY: 500, preventDefault() {} });
    winEmitter.emit('pointermove', { clientX: 540, clientY: 480 });
    winEmitter.emit('pointerup', { button: 0, clientX: 540, clientY: 480 });
    winEmitter.emit('keyup', { key: ' ' });
    assert.deepEqual(state.viewport, { x: 40, y: -20, zoom: 1 });
    state.viewport = { x: 0, y: 0, zoom: 1 };

    // Move drag r1 near r2 (within 6px of r2.x=300 -> snaps!) + Shift locks axis
    canvas.emit('pointerdown', { button: 0, clientX: 120, clientY: 120, preventDefault() {} });
    winEmitter.emit('pointermove', { clientX: 317, clientY: 122, shiftKey: true });
    const lastPreview = previews.at(-1);
    assert.ok(lastPreview.snapGuides.length > 0);
    winEmitter.emit('pointerup', { button: 0, clientX: 317, clientY: 122, shiftKey: true });
    const movedR1 = findNodeById(state.page, 'r1').node;
    assert.equal(movedR1.x, 300);
    assert.equal(movedR1.y, 100);

    // Alt-drag duplicates node leaving original intact
    const countBeforeAlt = state.page.children.length;
    canvas.emit('pointerdown', { button: 0, clientX: 320, clientY: 120, preventDefault() {} });
    winEmitter.emit('pointermove', { clientX: 380, clientY: 160, altKey: true });
    winEmitter.emit('pointerup', { button: 0, clientX: 380, clientY: 160, altKey: true });
    assert.equal(state.page.children.length, countBeforeAlt + 1);

    // Arrow nudge 1px and Shift+Arrow 10px
    state.selectedIds = ['r1'];
    winEmitter.emit('keydown', { key: 'ArrowRight', target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(findNodeById(state.page, 'r1').node.x, 301);
    winEmitter.emit('keydown', { key: 'ArrowDown', shiftKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(findNodeById(state.page, 'r1').node.y, 110);

    // Copy / Paste / Group / Ungroup / Delete shortcuts
    state.selectedIds = ['r1', 'r2'];
    winEmitter.emit('keydown', { key: 'g', ctrlKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.selectedIds.length, 1);
    assert.equal(findNodeById(state.page, state.selectedIds[0]).node.type, 'GROUP');
    winEmitter.emit('keydown', { key: 'g', ctrlKey: true, shiftKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.selectedIds.length, 2);

    winEmitter.emit('keydown', { key: 'c', metaKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    const countBeforePaste = state.page.children.length;
    winEmitter.emit('keydown', { key: 'v', metaKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.page.children.length, countBeforePaste + 2);

    winEmitter.emit('keydown', { key: 'Backspace', target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.page.children.length, countBeforePaste);

    // Double click TEXT node triggers onRequestTextEdit
    canvas.emit('dblclick', { clientX: 120, clientY: 310 });
    assert.deepEqual(textEdits, ['t1']);

    // Comment tool C triggers onRequestPlaceComment
    winEmitter.emit('keydown', { key: 'c', target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.tool, 'COMMENT');
    canvas.emit('pointerdown', { button: 0, clientX: 250, clientY: 260, preventDefault() {} });
    assert.deepEqual(commentPlacements, [{ x: 250, y: 260 }]);

    // Shift+L activates ARROW tool, drag creates ARROW
    winEmitter.emit('keydown', { key: 'L', shiftKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.tool, 'ARROW');
    canvas.emit('pointerdown', { button: 0, clientX: 50, clientY: 50, preventDefault() {} });
    winEmitter.emit('pointermove', { clientX: 150, clientY: 50 });
    winEmitter.emit('pointerup', { button: 0, clientX: 150, clientY: 50 });
    assert.equal(state.page.children.at(-1).type, 'ARROW');
    assert.equal(state.tool, 'SELECT');

    ctrl.destroy();
  } finally {
    globalThis.window = prevWindow;
  }
});

test('CanvasRenderer exercises Path2D, effects, strokes (INSIDE/OUTSIDE/CENTER), text decoration, and comments', () => {
  const prevPath2D = globalThis.Path2D;
  class MockPath2D {
    constructor() {}
    moveTo() {}
    lineTo() {}
    arcTo() {}
    bezierCurveTo() {}
    quadraticCurveTo() {}
    ellipse() {}
    rect() {}
    closePath() {}
    addPath() {}
  }
  globalThis.Path2D = MockPath2D;

  try {
    const noop = () => {};
    const calls = { fill: 0, stroke: 0, fillText: 0 };
    const ctx = {
      save: noop,
      restore: noop,
      setTransform: noop,
      translate: noop,
      scale: noop,
      rotate: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: noop,
      ellipse: noop,
      bezierCurveTo: noop,
      quadraticCurveTo: noop,
      rect: noop,
      clip: noop,
      fill: () => { calls.fill += 1; },
      stroke: () => { calls.stroke += 1; },
      fillRect: noop,
      strokeRect: noop,
      fillText: () => { calls.fillText += 1; },
      setLineDash: noop,
      measureText: (txt) => ({ width: String(txt || '').length * 7 }),
      createLinearGradient: () => ({ addColorStop: noop }),
      createRadialGradient: () => ({ addColorStop: noop }),
      drawImage: noop,
      filter: 'none',
    };

    const doc = createEmptyDocument('Render All');
    const page = doc.pages[0];
    page.children.push(
      createDefaultNode('FRAME', {
        id: 'f1',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        cornerRadius: 12,
        effects: [
          { type: 'DROP_SHADOW', visible: true, color: { r: 0, g: 0, b: 0, a: 0.3 }, offset: { x: 0, y: 4 }, radius: 12 },
          { type: 'INNER_SHADOW', visible: true, color: { r: 0, g: 0, b: 0, a: 0.2 }, offset: { x: 0, y: 2 }, radius: 4 },
        ],
        children: [
          createDefaultNode('RECTANGLE', {
            id: 'rectInside',
            x: 20,
            y: 20,
            width: 100,
            height: 60,
            cornerRadii: [8, 12, 4, 16],
            strokes: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, weight: 2, align: 'INSIDE', dashPattern: [4, 2] }],
          }),
          createDefaultNode('POLYGON', {
            id: 'polyOutside',
            x: 150,
            y: 20,
            width: 80,
            height: 80,
            pointCount: 6,
            strokes: [{ type: 'SOLID', color: { r: 0, g: 1, b: 0, a: 1 }, weight: 2, align: 'OUTSIDE' }],
          }),
          createDefaultNode('TEXT', {
            id: 'txtDec',
            x: 20,
            y: 120,
            width: 200,
            height: 60,
            characters: 'Hello wrapped underline text',
            textDecoration: 'UNDERLINE',
            textAlignHorizontal: 'JUSTIFIED',
            letterSpacing: 1,
          }),
        ],
      }),
      createDefaultNode('SECTION', { id: 'sec1', x: 450, y: 0, width: 200, height: 200 }),
      createDefaultNode('ARROW', { id: 'arr1', x: 20, y: 350, width: 140, height: 0, arrowStart: 'CIRCLE', arrowEnd: 'DIAMOND' })
    );

    const canvas = {
      clientWidth: 1000,
      clientHeight: 700,
      width: 1000,
      height: 700,
      getContext: () => ctx,
    };

    const renderer = new CanvasRenderer(canvas);
    renderer.render({
      document: doc,
      page,
      viewport: { x: 20, y: 20, zoom: 4 },
      selectedIds: ['rectInside'],
      hoveredId: 'polyOutside',
      marqueeRect: { x: 0, y: 0, width: 100, height: 100 },
      snapGuides: [{ axis: 'x', value: 20, start: 0, end: 200, points: [{ x: 20, y: 20 }], distance: 16 }],
      penDraft: { points: [{ x: 10, y: 10, handleOut: { x: 10, y: 0 } }, { x: 60, y: 40, handleIn: { x: -10, y: 0 } }] },
      showGrid: true,
      showRulers: true,
      theme: 'light',
      comments: [{ id: 'c1', pageId: page.id, x: 50, y: 50, author: 'Maya', text: 'Check padding', resolved: false }],
      cursorWorld: { x: 60, y: 40 },
    });

    assert.ok(calls.fill > 0);
    assert.ok(calls.stroke > 0);
    assert.ok(calls.fillText > 0);
  } finally {
    globalThis.Path2D = prevPath2D;
  }
});

// ---------- P0/P1/P2 Regression Tests ----------

test('HistoryManager: viewport preservation on undo/redo, blob interning, and edit coalescing', () => {
  const history = new HistoryManager(10);

  // 1. Viewport preservation
  const doc0 = createEmptyDocument('VP Test');
  doc0.pages[0].viewport = { x: 0, y: 0, zoom: 1 };
  doc0.pages[0].children.push(createDefaultNode('RECTANGLE', { id: 'r1', x: 10, y: 10 }));

  history.push(doc0, 'Move');
  const doc1 = structuredClone(doc0);
  doc1.pages[0].children[0].x = 100;
  doc1.pages[0].viewport = { x: -240, y: -120, zoom: 2.23 };

  const undone = history.undo(doc1);
  assert.equal(undone.pages[0].children[0].x, 10);
  assert.deepEqual(undone.pages[0].viewport, { x: -240, y: -120, zoom: 2.23 });

  const redone = history.redo(undone);
  assert.equal(redone.pages[0].children[0].x, 100);
  assert.deepEqual(redone.pages[0].viewport, { x: -240, y: -120, zoom: 2.23 });

  // 2. Coalesced rapid nudges merge into 1 undo entry restoring pre-burst position
  history.clear();
  for (let i = 0; i < 50; i++) {
    const snap = createEmptyDocument('Nudge');
    snap.pages[0].children.push(createDefaultNode('RECTANGLE', { id: 'r1', x: 10 + i, y: 10 }));
    history.push(snap, 'Nudge layer', { coalesceKey: 'nudge:r1', windowMs: 400 });
  }
  assert.equal(history.undoCount, 1);
  const preBurst = history.undo(createEmptyDocument('After burst'));
  assert.equal(preBurst.pages[0].children[0].x, 10);

  // 3. Large image blobs intern without duplicating
  history.clear();
  const bigImg = 'data:image/png;base64,' + 'B'.repeat(50000);
  const imgDoc = createEmptyDocument('Img');
  imgDoc.images = { h1: bigImg };
  imgDoc.pages[0].children.push(createDefaultNode('IMAGE', { id: 'i1', imageHash: 'h1', imageDataUrl: bigImg }));
  for (let i = 0; i < 5; i++) history.push(imgDoc, `Step ${i}`);
  assert.equal(history._blobById.size, 1);
  const restoredImg = history.undo(imgDoc);
  assert.equal(restoredImg.images.h1.length, bigImg.length);
  assert.equal(restoredImg.pages[0].children[0].imageDataUrl.length, bigImg.length);
  history.clear();
  assert.equal(history._blobById.size, 0);
});

test('Renderer: font formatting, BACKGROUND_BLUR isolation, DROP_SHADOW evenodd clip, flat line & 8192px PNG export', async () => {
  const prevPath2D = globalThis.Path2D;
  class MockPath2D {
    moveTo() {}
    lineTo() {}
    arcTo() {}
    bezierCurveTo() {}
    quadraticCurveTo() {}
    ellipse() {}
    rect() {}
    closePath() {}
    addPath() {}
  }
  globalThis.Path2D = MockPath2D;

  try {
    const fontsUsed = [];
    const clipModes = [];
    const filtersDuringFillText = [];
    const noop = () => {};
    let currentFilter = 'none';

    const ctx = {
      save: noop,
      restore: () => { currentFilter = 'none'; },
      setTransform: noop,
      translate: noop,
      scale: noop,
      rotate: noop,
      beginPath: noop,
      closePath: noop,
      moveTo: noop,
      lineTo: noop,
      arc: noop,
      arcTo: noop,
      ellipse: noop,
      bezierCurveTo: noop,
      quadraticCurveTo: noop,
      rect: noop,
      clip: (_p, mode) => { if (mode) clipModes.push(mode); },
      fill: noop,
      stroke: noop,
      fillRect: noop,
      strokeRect: noop,
      fillText: () => { filtersDuringFillText.push(currentFilter); },
      setLineDash: noop,
      measureText: (txt) => ({ width: String(txt || '').length * 7 }),
      createLinearGradient: () => ({ addColorStop: noop }),
      createRadialGradient: () => ({ addColorStop: noop }),
      drawImage: noop,
      set font(v) { fontsUsed.push(v); },
      get font() { return fontsUsed.at(-1) || ''; },
      set filter(v) { currentFilter = v; },
      get filter() { return currentFilter; },
    };

    const doc = createEmptyDocument('Effects & Fonts');
    const page = doc.pages[0];
    page.children.push(
      createDefaultNode('TEXT', {
        id: 't1',
        x: 10,
        y: 10,
        width: 200,
        height: 40,
        fontFamily: 'Source Sans 3',
        characters: 'Quoted Font',
        effects: [{ type: 'BACKGROUND_BLUR', visible: true, radius: 10 }],
      }),
      createDefaultNode('RECTANGLE', {
        id: 'r1',
        x: 10,
        y: 80,
        width: 100,
        height: 60,
        fills: [makeSolidPaint('#FFFFFF', 0.2)],
        effects: [{ type: 'DROP_SHADOW', visible: true, color: { r: 0, g: 0, b: 0, a: 0.4 }, offset: { x: 0, y: 4 }, radius: 12, spread: 2 }],
      })
    );

    const canvas = { clientWidth: 800, clientHeight: 600, width: 800, height: 600, getContext: () => ctx };
    const renderer = new CanvasRenderer(canvas);
    renderer.render({ document: doc, page, viewport: { x: 0, y: 0, zoom: 1 } });

    assert.ok(fontsUsed.some((f) => f.includes('"Source Sans 3"') && f.includes('sans-serif')));
    assert.ok(clipModes.includes('evenodd'), 'Drop shadow must clip outside shape with evenodd');
    assert.ok(filtersDuringFillText.every((f) => f === 'none'), 'BACKGROUND_BLUR must not blur text');

    // Flat 0-height line PNG export must succeed (never null)
    const linePage = createEmptyDocument('Line').pages[0];
    linePage.children.push(createDefaultNode('ARROW', { id: 'arr', x: 10, y: 50, width: 120, height: 0 }));
    let lineDims = null;
    const linePng = await exportNodesToPngDataUrlAsync(linePage, ['arr'], 2, {
      createCanvas: (w, h) => {
        lineDims = [w, h];
        return { width: w, height: h, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,LINE' };
      },
    });
    assert.equal(linePng, 'data:image/png;base64,LINE');
    assert.ok(lineDims[0] > 240 && lineDims[1] > 10);

    // 10,000px wide export @2x downscales cleanly to max 8192 without cropping
    const widePage = createEmptyDocument('Wide').pages[0];
    widePage.children.push(
      createDefaultNode('RECTANGLE', { x: 0, y: 0, width: 100, height: 100 }),
      createDefaultNode('RECTANGLE', { x: 9900, y: 0, width: 100, height: 100 })
    );
    let wideDims = null;
    let appliedScale = null;
    const scaleCtx = {
      ...ctx,
      scale: (sx) => { appliedScale ??= sx; },
    };
    exportNodesToPngDataUrl(widePage, [], 2, {
      createCanvas: (w, h) => {
        wideDims = [w, h];
        return { width: w, height: h, getContext: () => scaleCtx, toDataURL: () => 'data:image/png;base64,WIDE' };
      },
    });
    assert.equal(wideDims[0], 8192);
    approx(wideDims[0] / appliedScale, 10000, 1);
  } finally {
    globalThis.Path2D = prevPath2D;
  }
});

test('InteractionController regressions: Layers-selected child drag, isActive gate, Shift+R, Enter text edit, reparent, scale/constraints', () => {
  function createEmitter() {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        listeners.get(type)?.delete(fn);
      },
      emit(type, evt) {
        for (const fn of listeners.get(type) || []) fn(evt);
      },
    };
  }

  const winEmitter = createEmitter();
  const prevWindow = globalThis.window;
  globalThis.window = winEmitter;

  try {
    const canvas = Object.assign(createEmitter(), {
      clientWidth: 1000,
      clientHeight: 800,
      style: { cursor: 'default' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
    });

    const doc = createEmptyDocument('Regressions');
    const page = doc.pages[0];
    const frame = createDefaultNode('FRAME', {
      id: 'frm',
      x: 0,
      y: 0,
      width: 200,
      height: 200,
      clipsContent: true,
      children: [
        createDefaultNode('RECTANGLE', { id: 'child1', x: 20, y: 20, width: 50, height: 40 }),
        createDefaultNode('TEXT', { id: 'txt1', x: 20, y: 100, width: 100, height: 24, characters: 'Hi' }),
      ],
    });
    const vec = createDefaultNode('VECTOR', {
      id: 'vec1',
      x: 300,
      y: 100,
      width: 100,
      height: 100,
      paths: [{ closed: true, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }] }],
    });
    const locked = createDefaultNode('RECTANGLE', { id: 'lock1', x: 500, y: 100, width: 40, height: 40, locked: true });
    page.children.push(frame, vec, locked);

    let active = true;
    let state = {
      document: doc,
      page,
      viewport: { x: 0, y: 0, zoom: 1 },
      selectedIds: ['child1'], // Simulate Layers panel selecting child1 while _scopeId is null!
      hoveredId: null,
      tool: 'SELECT',
      theme: 'dark',
    };

    const textEditCalls = [];
    const mutateMeta = [];

    const ctrl = new InteractionController({
      canvas,
      isActive: () => active,
      getState: () => state,
      onMutate: (nextPage, _lbl, meta) => {
        state.page = nextPage;
        if (meta?.selectedIds) state.selectedIds = meta.selectedIds;
        mutateMeta.push(meta);
      },
      onSelect: (ids) => { state.selectedIds = ids; },
      onToolChange: (t) => { state.tool = t; },
      onViewportChange: (vp) => { state.viewport = vp; },
      onRequestTextEdit: (n) => textEditCalls.push(n.id),
      onPreviewState: () => {},
    });

    // 1. QA Bug #1: Dragging Layers-selected child1 moves child1 (and reparents out of clipped frame at x=600)
    canvas.emit('pointerdown', { button: 0, clientX: 40, clientY: 40, preventDefault() {} });
    winEmitter.emit('pointermove', { clientX: 640, clientY: 440 });
    winEmitter.emit('pointerup', { button: 0, clientX: 640, clientY: 440 });
    assert.deepEqual(state.selectedIds, ['child1']);
    assert.equal(findNodeById(state.page, 'child1').parent.id, state.page.id);

    // 2. Shift+R does NOT switch to RECTANGLE
    state.tool = 'SELECT';
    winEmitter.emit('keydown', { key: 'R', shiftKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.equal(state.tool, 'SELECT');

    // 3. Enter on selected TEXT node requests text edit
    state.selectedIds = ['txt1'];
    winEmitter.emit('keydown', { key: 'Enter', target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.deepEqual(textEditCalls, ['txt1']);

    // 4. Cut skips locked node
    state.selectedIds = ['lock1'];
    winEmitter.emit('keydown', { key: 'x', ctrlKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.ok(findNodeById(state.page, 'lock1'));

    // 5. Vector resize scales paths proportionally
    state.selectedIds = ['vec1'];
    canvas.emit('pointerdown', { button: 0, clientX: 400, clientY: 200, preventDefault() {} });
    winEmitter.emit('pointermove', { clientX: 500, clientY: 300 });
    winEmitter.emit('pointerup', { button: 0, clientX: 500, clientY: 300 });
    const resizedVec = findNodeById(state.page, 'vec1').node;
    assert.equal(resizedVec.width, 200);
    assert.equal(Math.max(...resizedVec.paths[0].points.map((p) => p.x)), 200);

    // 6. Nudge passes coalesceKey
    winEmitter.emit('keydown', { key: 'ArrowRight', target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.ok(mutateMeta.at(-1)?.coalesceKey?.startsWith('nudge:'));

    // 7. isActive() === false ignores shortcuts
    active = false;
    winEmitter.emit('keydown', { key: 'Backspace', target: { tagName: 'CANVAS' }, preventDefault() {} });
    assert.ok(findNodeById(state.page, 'vec1'), 'Locked/inactive controller must not delete');

    ctrl.resetTransientState();
    ctrl.destroy();
  } finally {
    globalThis.window = prevWindow;
  }
});

test('Frame constraints (MIN/MAX/CENTER/STRETCH/SCALE) & Scale tool (K) recursive scaling', () => {
  const frmOrig = createDefaultNode('FRAME', {
    id: 'frm',
    x: 0,
    y: 0,
    width: 200,
    height: 100,
    children: [
      createDefaultNode('RECTANGLE', { id: 'cMax', x: 140, y: 10, width: 40, height: 20, constraints: { horizontal: 'MAX', vertical: 'MIN' } }),
      createDefaultNode('RECTANGLE', { id: 'cCtr', x: 80, y: 40, width: 40, height: 20, constraints: { horizontal: 'CENTER', vertical: 'CENTER' } }),
      createDefaultNode('RECTANGLE', { id: 'cStr', x: 20, y: 10, width: 160, height: 80, constraints: { horizontal: 'STRETCH', vertical: 'STRETCH' } }),
      createDefaultNode('TEXT', { id: 'cTxt', x: 10, y: 10, width: 80, height: 20, fontSize: 16, constraints: { horizontal: 'SCALE', vertical: 'MIN' } }),
    ],
  });

  // Normal resize 200x100 -> 300x160
  const frmResized = structuredClone(frmOrig);
  frmResized.width = 300;
  frmResized.height = 160;
  scaleNodeGeometry(frmResized, frmOrig, 1.5, 1.6, false);

  const byId = (id) => frmResized.children.find((c) => c.id === id);
  assert.equal(byId('cMax').x, 240); // keeps 20px right margin
  assert.equal(byId('cCtr').x, 130); // shifted by +50
  assert.equal(byId('cCtr').y, 70);  // shifted by +30
  assert.equal(byId('cStr').width, 260); // stretches with 20px margins
  assert.equal(byId('cStr').height, 140);
  assert.equal(byId('cTxt').x, 15);
  assert.equal(byId('cTxt').width, 120);
  assert.equal(byId('cTxt').fontSize, 16); // normal resize keeps fontSize

  // Scale tool (K): 2x scale changes children, fontSize, cornerRadius, and strokeWeight
  const frmScaled = structuredClone(frmOrig);
  frmScaled.width = 400;
  frmScaled.height = 200;
  scaleNodeGeometry(frmScaled, frmOrig, 2, 2, true);
  assert.equal(frmScaled.children.find((c) => c.id === 'cTxt').fontSize, 32);
  assert.equal(frmScaled.children.find((c) => c.id === 'cMax').width, 80);
});

test('CanvasRenderer LRU image cache caps at MAX_IMAGE_CACHE_SIZE (100)', () => {
  const prevImage = globalThis.Image;
  globalThis.Image = class MockImage {
    constructor() { this.complete = true; this.naturalWidth = 10; }
    set src(_v) {}
  };
  try {
    clearImageCache();
    const renderer = new CanvasRenderer({ width: 100, height: 100, getContext: () => ({}) });
    for (let i = 0; i < 120; i++) {
      renderer._getOrLoadImage(`data:image/png;base64,IMG_${i}`);
    }
    assert.equal(getImageCacheSize(), MAX_IMAGE_CACHE_SIZE);
    clearImageCache();
  } finally {
    globalThis.Image = prevImage;
  }
});

test('Flipped parent transforms: hitTestPage, worldToParentLocal, move drag, group/ungroup, and PNG bounds', () => {
  const doc = createEmptyDocument('Flip Test');
  const page = doc.pages[0];
  const frame = createDefaultNode('FRAME', {
    id: 'frmFlip',
    x: 100,
    y: 0,
    width: 300,
    height: 100,
    flipX: true,
    children: [
      createDefaultNode('RECTANGLE', { id: 'childFlip', x: 0, y: 10, width: 20, height: 20 }),
    ],
  });
  page.children.push(frame);

  // Child at local x=0 inside 300px horizontally flipped frame at x=100 must be at world x=380
  const wb = getNodeWorldBounds(page, 'childFlip');
  approx(wb.x, 380);
  approx(wb.y, 10);

  // Hit-testing at world (390, 20) hits childFlip (deepSelect); unflipped (110, 20) misses childFlip
  const hitReal = hitTestPage(page, 390, 20, { deepSelect: true });
  assert.equal(hitReal?.node.id, 'childFlip');
  const hitGhost = hitTestPage(page, 110, 20, { deepSelect: true });
  assert.equal(hitGhost?.node.id, 'frmFlip');

  // worldToParentLocal round-trip inside flipped + rotated frame
  const comboFrame = createDefaultNode('FRAME', {
    id: 'combo',
    x: 200,
    y: 100,
    width: 200,
    height: 120,
    rotation: 30,
    flipX: true,
    children: [createDefaultNode('RECTANGLE', { id: 'sub', x: 25, y: 15, width: 40, height: 30, rotation: 15 })],
  });
  page.children.push(comboFrame);
  const subWorld = getNodeWorldBounds(page, 'sub');
  const backLocal = worldToParentLocal(page, comboFrame, subWorld);
  approx(backLocal.x, 25, 1e-3);
  approx(backLocal.y, 15, 1e-3);
  approx(backLocal.rotation, 15, 1e-3);
  assert.equal(backLocal.flipX, false);

  // Group & ungroup inside flipped frame preserves world coordinates
  const grouped = groupNodes(page, ['childFlip']);
  assert.ok(grouped);
  approx(getNodeWorldBounds(grouped.page, 'childFlip').x, 380);
  const ungrouped = ungroupNodes(grouped.page, [grouped.groupNode.id]);
  assert.ok(ungrouped);
  approx(getNodeWorldBounds(ungrouped.page, 'childFlip').x, 380);

  // Export PNG crops at x=380, NOT x=100
  let translated = null;
  const noop = () => {};
  const ctx = {
    save: noop, restore: noop, scale: noop, rotate: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, arcTo: noop, rect: noop, clip: noop, fill: noop, stroke: noop,
    translate: (tx, ty) => { if (translated === null) translated = [tx, ty]; },
  };
  exportNodesToPngDataUrl(page, ['childFlip'], 1, {
    createCanvas: (w, h) => ({ width: w, height: h, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,OK' }),
  });
  approx(translated[0], -380);
  approx(translated[1], -10);
});

test('exportNodesToPngDataUrlAsync & renderThumbnailDataUrlAsync pin >100 unique async images without LRU eviction', async () => {
  const prevImage = globalThis.Image;
  const prevPath2D = globalThis.Path2D;
  let imageCreations = 0;
  let drawCalls = 0;

  globalThis.Path2D = class {
    moveTo() {} lineTo() {} arcTo() {} rect() {} closePath() {} addPath() {}
  };
  globalThis.Image = class AsyncStubImage {
    constructor() {
      imageCreations += 1;
      this.complete = false;
      this.naturalWidth = 0;
      this.width = 0;
      this.height = 0;
    }
    set src(val) {
      this._src = val;
      setTimeout(() => {
        this.complete = true;
        this.naturalWidth = 20;
        this.width = 20;
        this.height = 20;
        this.onload?.();
      }, 2);
    }
    get src() { return this._src; }
  };

  try {
    clearImageCache();
    const doc = createEmptyDocument('101 Images');
    const page = doc.pages[0];
    for (let i = 0; i < 101; i++) {
      const hash = `img_${i}`;
      doc.images[hash] = `data:image/png;base64,IMG_${i}`;
      page.children.push(createDefaultNode('IMAGE', {
        id: `n_${i}`,
        x: i * 25,
        y: 0,
        width: 20,
        height: 20,
        imageHash: hash,
      }));
    }

    const noop = () => {};
    const ctx = {
      save: noop, restore: noop, setTransform: noop, translate: noop, scale: noop, rotate: noop,
      beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arcTo: noop, rect: noop,
      clip: noop, fill: noop, stroke: noop, fillRect: noop, strokeRect: noop,
      drawImage: () => { drawCalls += 1; },
    };

    const png = await exportNodesToPngDataUrlAsync(page, [], 1, {
      document: doc,
      createCanvas: (w, h) => ({ width: w, height: h, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,ALL101' }),
    });
    assert.equal(png, 'data:image/png;base64,ALL101');
    assert.equal(imageCreations, 101);
    assert.equal(drawCalls, 101);

    drawCalls = 0;
    const thumb = await renderThumbnailDataUrlAsync(page, 320, 200, {
      document: doc,
      createCanvas: (w, h) => ({ width: w, height: h, getContext: () => ctx, toDataURL: () => 'data:image/png;base64,THUMB101' }),
    });
    assert.equal(thumb, 'data:image/png;base64,THUMB101');
    assert.equal(drawCalls, 101);
  } finally {
    globalThis.Image = prevImage;
    globalThis.Path2D = prevPath2D;
    clearImageCache();
  }
});

test('InteractionController: cross-file image copy/paste carries referenced doc.images hashes in meta', () => {
  function createEmitter() {
    const listeners = new Map();
    return {
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(type, evt) { for (const fn of listeners.get(type) || []) fn(evt); },
    };
  }
  const winEmitter = createEmitter();
  const prevWindow = globalThis.window;
  globalThis.window = winEmitter;

  try {
    const canvas = Object.assign(createEmitter(), {
      clientWidth: 800, clientHeight: 600, style: { cursor: 'default' },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    });

    const docA = createEmptyDocument('Doc A');
    docA.images = {
      hash_direct: 'data:image/png;base64,DIRECT_DATA',
      hash_fill: 'data:image/png;base64,FILL_DATA',
      hash_unused: 'data:image/png;base64,UNUSED',
    };
    const frm = createDefaultNode('FRAME', {
      id: 'frmImg',
      x: 10,
      y: 10,
      width: 200,
      height: 200,
      children: [
        createDefaultNode('IMAGE', { id: 'img1', x: 10, y: 10, width: 50, height: 50, imageHash: 'hash_direct' }),
        createDefaultNode('RECTANGLE', {
          id: 'rectFill',
          x: 70,
          y: 10,
          width: 50,
          height: 50,
          fills: [{ type: 'IMAGE', imageHash: 'hash_fill', visible: true, opacity: 1 }],
        }),
      ],
    });
    docA.pages[0].children.push(frm);

    const docB = createEmptyDocument('Doc B');
    let state = {
      document: docA,
      page: docA.pages[0],
      viewport: { x: 0, y: 0, zoom: 1 },
      selectedIds: ['frmImg'],
      tool: 'SELECT',
    };

    const ctrl = new InteractionController({
      canvas,
      getState: () => state,
      onMutate: (nextPage, _lbl, meta) => {
        const idx = state.document.pages.findIndex((p) => p.id === state.document.currentPageId);
        state.document.pages[idx] = nextPage;
        state.page = nextPage;
        if (meta?.images) Object.assign(state.document.images, meta.images);
        if (meta?.selectedIds) state.selectedIds = meta.selectedIds;
      },
      onSelect: (ids) => { state.selectedIds = ids; },
    });

    // Copy frmImg from Doc A
    winEmitter.emit('keydown', { key: 'c', ctrlKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });

    // Switch to Doc B and resetTransientState (as app.js does via Home)
    ctrl.resetTransientState();
    state = {
      document: docB,
      page: docB.pages[0],
      viewport: { x: 0, y: 0, zoom: 1 },
      selectedIds: [],
      tool: 'SELECT',
    };

    // Paste into Doc B
    winEmitter.emit('keydown', { key: 'v', ctrlKey: true, target: { tagName: 'CANVAS' }, preventDefault() {} });

    assert.equal(state.page.children.length, 1);
    assert.equal(docB.images.hash_direct, 'data:image/png;base64,DIRECT_DATA');
    assert.equal(docB.images.hash_fill, 'data:image/png;base64,FILL_DATA');
    assert.equal(docB.images.hash_unused, undefined);

    ctrl.destroy();
  } finally {
    globalThis.window = prevWindow;
  }
});

test('CanvasRenderer uses OpenFig cobalt ACCENT_COLOR and adapts #16181D / #1E1E1E default backgrounds', () => {
  assert.equal(ACCENT_COLOR, '#2563EB');
  const renderer = new CanvasRenderer({ width: 100, height: 100, getContext: () => ({}) });
  assert.equal(renderer._resolveBackgroundColor({ backgroundColor: { r: 22 / 255, g: 24 / 255, b: 29 / 255, a: 1 } }, 'dark'), '#16181D');
  assert.equal(renderer._resolveBackgroundColor({ backgroundColor: { r: 22 / 255, g: 24 / 255, b: 29 / 255, a: 1 } }, 'light'), '#F5F5F5');
  assert.equal(renderer._resolveBackgroundColor({ backgroundColor: { r: 30 / 255, g: 30 / 255, b: 30 / 255, a: 1 } }, 'dark'), '#16181D');
  assert.equal(renderer._resolveBackgroundColor({ backgroundColor: { r: 30 / 255, g: 30 / 255, b: 30 / 255, a: 1 } }, 'light'), '#F5F5F5');
  assert.equal(renderer._resolveBackgroundColor({ backgroundColor: { r: 1, g: 0, b: 0, a: 1 } }, 'dark'), 'rgba(255, 0, 0, 1)');
});
