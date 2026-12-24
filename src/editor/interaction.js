/**
 * Figma-grade mouse, trackpad, and keyboard interaction engine + pure
 * hit-testing, resize, rotation, grouping, reparenting, and z-order helpers.
 * Zero external dependencies; runnable in browser and Node tests.
 */

import {
  createDefaultNode,
  cloneNodeWithNewIds,
  findNodeById,
  removeNodeById,
  getAbsolutePosition,
  getNodeWorldBounds,
  getNodeWorldTransform,
  getSelectionBounds,
  worldToLocalTransform,
  flattenVisibleNodes,
  computeAutoLayoutOffsets,
  makeStroke,
} from '../model/schema.js';

import {
  MIN_ZOOM,
  MAX_ZOOM,
  RULER_SIZE,
  normalizeViewport,
  worldToScreen,
  screenToWorld,
  clampCornerRadii,
  computeSmartSnap,
  computeExportBounds,
  getSelectionHandles,
  getCornerRadiusHandlePositions,
  getPolygonPoints,
  getStarPoints,
  getLineEndpoints,
} from './renderer.js';

function cloneData(val) {
  if (typeof structuredClone === 'function') {
    return structuredClone(val);
  }
  return JSON.parse(JSON.stringify(val));
}

function updateNodeCOW(page, targetId, updater) {
  function walk(container) {
    const list = container.children;
    if (!Array.isArray(list)) return null;
    for (let i = 0; i < list.length; i++) {
      const child = list[i];
      if (!child) continue;
      if (child.id === targetId) {
        const updated = updater({ ...child }, container);
        if (!updated) return null;
        const nextChildren = list.slice();
        nextChildren[i] = updated;
        return { ...container, children: nextChildren };
      }
      if (Array.isArray(child.children) && child.children.length > 0) {
        const nextChild = walk(child);
        if (nextChild) {
          const nextChildren = list.slice();
          nextChildren[i] = nextChild;
          return { ...container, children: nextChildren };
        }
      }
    }
    return null;
  }
  return walk(page) || page;
}

function removeNodeCOW(page, targetId) {
  let removed = null;
  function walk(container) {
    const list = container.children;
    if (!Array.isArray(list)) return null;
    for (let i = 0; i < list.length; i++) {
      const child = list[i];
      if (!child) continue;
      if (child.id === targetId) {
        removed = child;
        const nextChildren = list.slice();
        nextChildren.splice(i, 1);
        return { ...container, children: nextChildren };
      }
      if (Array.isArray(child.children) && child.children.length > 0) {
        const nextChild = walk(child);
        if (nextChild) {
          const nextChildren = list.slice();
          nextChildren[i] = nextChild;
          return { ...container, children: nextChildren };
        }
      }
    }
    return null;
  }
  const nextPage = walk(page) || page;
  return { page: nextPage, removed };
}

function appendNodeCOW(page, parentId, node) {
  if (!parentId || parentId === page.id) {
    return { ...page, children: [...page.children, node] };
  }
  return updateNodeCOW(page, parentId, (parent) => ({
    ...parent,
    children: [...(parent.children || []), node],
  }));
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function pointInPolygon(px, py, pts) {
  if (!pts || pts.length < 3) return false;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x;
    const yi = pts[i].y;
    const xj = pts[j].x;
    const yj = pts[j].y;
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function sampleVectorPathPoints(pathItem, stepsPerCurve = 12) {
  const pts = pathItem?.points || pathItem?.vertices;
  if (!Array.isArray(pts) || pts.length === 0) return [];
  const sampled = [];
  const count = pts.length;
  const closed = Boolean(pathItem.closed);
  const segCount = closed ? count : count - 1;

  for (let i = 0; i < segCount; i++) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % count];
    if (i === 0) sampled.push({ x: p0.x, y: p0.y });
    if (p0.handleOut || p1.handleIn) {
      const c1x = p0.x + (p0.handleOut?.x || 0);
      const c1y = p0.y + (p0.handleOut?.y || 0);
      const c2x = p1.x + (p1.handleIn?.x || 0);
      const c2y = p1.y + (p1.handleIn?.y || 0);
      for (let s = 1; s <= stepsPerCurve; s++) {
        const t = s / stepsPerCurve;
        const mt = 1 - t;
        const x =
          mt * mt * mt * p0.x +
          3 * mt * mt * t * c1x +
          3 * mt * t * t * c2x +
          t * t * t * p1.x;
        const y =
          mt * mt * mt * p0.y +
          3 * mt * mt * t * c1y +
          3 * mt * t * t * c2y +
          t * t * t * p1.y;
        sampled.push({ x, y });
      }
    } else {
      sampled.push({ x: p1.x, y: p1.y });
    }
  }
  return sampled;
}

function intoNodeLocalPoint(px, py, nx, ny, nw, nh, rotation = 0, flipX = false, flipY = false) {
  const cx = nx + nw / 2;
  const cy = ny + nh / 2;
  const rad = -((Number(rotation) || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  return {
    x: (flipX ? -rx : rx) + nw / 2,
    y: (flipY ? -ry : ry) + nh / 2,
  };
}

function worldToLocalPoint(wx, wy, nodeBounds) {
  return intoNodeLocalPoint(
    wx,
    wy,
    nodeBounds.x,
    nodeBounds.y,
    nodeBounds.width,
    nodeBounds.height,
    nodeBounds.rotation || 0,
    Boolean(nodeBounds.flipX),
    Boolean(nodeBounds.flipY)
  );
}

function worldDeltaToParentDelta(pBounds, dx, dy) {
  if (!pBounds) return { dx, dy };
  const rot = Number(pBounds.rotation) || 0;
  let rx = dx;
  let ry = dy;
  if (Math.abs(rot) > 1e-6) {
    const rad = (-rot * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    rx = dx * cos - dy * sin;
    ry = dx * sin + dy * cos;
  }
  return {
    dx: pBounds.flipX ? -rx : rx,
    dy: pBounds.flipY ? -ry : ry,
  };
}

/**
 * Convert a desired world transform { x, y, width, height, rotation, flipX?, flipY? } into local
 * { x, y, rotation, flipX, flipY } coordinates inside parentNode (handling rotated & flipped parents).
 */
export function worldToParentLocal(page, parentNode, worldTransform) {
  const {
    x = 0,
    y = 0,
    width = 0,
    height = 0,
    rotation = 0,
    flipX = false,
    flipY = false,
  } = worldTransform || {};
  const parentId = parentNode && parentNode.id !== page?.id ? parentNode.id : null;
  return worldToLocalTransform(page, parentId, x, y, rotation, width, height, flipX, flipY);
}

function hitTestSingleNodeGeometry(node, lx, ly, w, h, zoom = 1, isTopLevel = false) {
  const tol = 4 / Math.max(zoom, 0.05);

  if (isTopLevel && (node.type === 'FRAME' || node.type === 'SECTION')) {
    const badgeW = Math.min(Math.max(w, 80 / zoom), 180 / zoom);
    if (lx >= 0 && lx <= badgeW && ly >= -22 / zoom && ly <= 0) {
      return true;
    }
  }

  switch (node.type) {
    case 'ELLIPSE': {
      const rx = Math.max(0.5, w / 2) + tol;
      const ry = Math.max(0.5, h / 2) + tol;
      const nx = (lx - w / 2) / rx;
      const ny = (ly - h / 2) / ry;
      return nx * nx + ny * ny <= 1;
    }
    case 'LINE':
    case 'ARROW': {
      const { x1, y1, x2, y2 } = getLineEndpoints(node);
      const sw = node.strokes?.[0]?.weight ?? node.strokeWeight ?? 2;
      return distToSegment(lx, ly, x1, y1, x2, y2) <= Math.max(6 / zoom, sw / 2 + tol);
    }
    case 'POLYGON': {
      const pts = getPolygonPoints(w, h, node.pointCount ?? 3);
      return pointInPolygon(lx, ly, pts);
    }
    case 'STAR': {
      const pts = getStarPoints(w, h, node.pointCount ?? 5, node.innerRadiusRatio ?? 0.382);
      return pointInPolygon(lx, ly, pts);
    }
    case 'VECTOR': {
      const sw = node.strokes?.[0]?.weight ?? node.strokeWeight ?? 2;
      const hitTol = Math.max(6 / zoom, sw / 2 + tol);
      if (Array.isArray(node.paths)) {
        for (const pItem of node.paths) {
          const pts = sampleVectorPathPoints(pItem);
          if (pItem?.closed && pointInPolygon(lx, ly, pts)) {
            return true;
          }
          for (let i = 0; i < pts.length - 1; i++) {
            if (distToSegment(lx, ly, pts[i].x, pts[i].y, pts[i + 1].x, pts[i + 1].y) <= hitTol) {
              return true;
            }
          }
        }
      }
      return lx >= -tol && lx <= w + tol && ly >= -tol && ly <= h + tol && (!node.paths || node.paths.length === 0);
    }
    case 'FRAME': {
      const inside = lx >= -tol && lx <= w + tol && ly >= -tol && ly <= h + tol;
      if (!inside) return false;
      const hasVisibleFill = Array.isArray(node.fills) && node.fills.some((f) => f && f.visible !== false);
      const hasVisibleStroke =
        Array.isArray(node.strokes) && node.strokes.some((s) => s && s.visible !== false);
      if (hasVisibleFill) return true;
      const nearBorder =
        lx <= tol * 2 || lx >= w - tol * 2 || ly <= tol * 2 || ly >= h - tol * 2;
      return nearBorder || hasVisibleStroke;
    }
    case 'GROUP':
      return false;
    default:
      return lx >= -tol && lx <= w + tol && ly >= -tol && ly <= h + tol;
  }
}

/**
 * Hit-test the page at (worldX, worldY), respecting nested Frames, Groups,
 * clipsContent, Auto Layout, locked/visible flags, deepSelect, selectedIds priority, and scopeId.
 */
export function hitTestPage(page, worldX, worldY, options = {}) {
  if (!page || !Array.isArray(page.children)) return null;
  const {
    scopeId = null,
    deepSelect = false,
    zoom = 1,
    includeLocked = false,
    selectedIds = null,
  } = options;

  const findDeepestHit = (container, px, py, autoLayoutMap, ancestors) => {
    const list = container.children;
    if (!Array.isArray(list) || list.length === 0) return null;

    for (let i = list.length - 1; i >= 0; i--) {
      const node = list[i];
      if (!node || node.visible === false) continue;
      if (!includeLocked && node.locked) continue;

      const layout = autoLayoutMap?.get(node.id) || null;
      const nx = layout ? layout.x : Number(node.x) || 0;
      const ny = layout ? layout.y : Number(node.y) || 0;
      const nw = layout ? layout.width : Number(node.width) || 0;
      const nh = layout ? layout.height : Number(node.height) || 0;
      const nRot = Number(node.rotation) || 0;

      const local = intoNodeLocalPoint(
        px,
        py,
        nx,
        ny,
        nw,
        nh,
        nRot,
        Boolean(node.flipX),
        Boolean(node.flipY)
      );
      const isTopLevel = ancestors.length === 0;
      const path = [...ancestors, node];

      const isContainer =
        node.type === 'FRAME' || node.type === 'GROUP' || node.type === 'SECTION';
      const clips = node.type === 'FRAME' ? node.clipsContent !== false : Boolean(node.clipsContent);
      const insideBox = local.x >= 0 && local.x <= nw && local.y >= 0 && local.y <= nh;

      if (isContainer && Array.isArray(node.children) && node.children.length > 0) {
        if (!clips || insideBox) {
          const childAutoMap = node.type === 'FRAME' ? computeAutoLayoutOffsets(node) : null;
          const childHit = findDeepestHit(node, local.x, local.y, childAutoMap, path);
          if (childHit) return childHit;
        }
      }

      if (hitTestSingleNodeGeometry(node, local.x, local.y, nw, nh, zoom, isTopLevel)) {
        return {
          node,
          parent: container,
          path,
          bounds: getNodeWorldBounds(page, node.id),
        };
      }
    }

    return null;
  };

  const deepHit = findDeepestHit(page, worldX, worldY, null, []);
  if (!deepHit) return null;

  if (deepSelect) {
    return deepHit;
  }

  // Respect already-selected nodes along hit path (so Layers-selected children drag directly)
  if (Array.isArray(selectedIds) && selectedIds.length > 0) {
    const selSet = new Set(selectedIds);
    for (let i = deepHit.path.length - 1; i >= 0; i--) {
      if (selSet.has(deepHit.path[i].id)) {
        const target = deepHit.path[i];
        const parent = i > 0 ? deepHit.path[i - 1] : page;
        return {
          node: target,
          parent,
          path: deepHit.path.slice(0, i + 1),
          bounds: getNodeWorldBounds(page, target.id),
        };
      }
    }
  }

  // Respect scopeId when user entered a container via double-click
  if (scopeId) {
    const scopeIdx = deepHit.path.findIndex((n) => n.id === scopeId);
    if (scopeIdx >= 0 && scopeIdx + 1 < deepHit.path.length) {
      const target = deepHit.path[scopeIdx + 1];
      const scopeNode = deepHit.path[scopeIdx];
      return {
        node: target,
        parent: scopeNode,
        path: deepHit.path.slice(0, scopeIdx + 2),
        bounds: getNodeWorldBounds(page, target.id),
      };
    }
    if (scopeIdx >= 0) {
      const scopeNode = deepHit.path[scopeIdx];
      return {
        node: scopeNode,
        parent: scopeIdx > 0 ? deepHit.path[scopeIdx - 1] : page,
        path: deepHit.path.slice(0, scopeIdx + 1),
        bounds: getNodeWorldBounds(page, scopeNode.id),
      };
    }
  }

  // Default root scope: select top-level node on page
  const topNode = deepHit.path[0];
  return {
    node: topNode,
    parent: page,
    path: [topNode],
    bounds: getNodeWorldBounds(page, topNode.id),
  };
}

/**
 * Hit-test selection resize handles, corner radius handles, and rotation zones.
 */
export function hitTestSelectionControls(page, selectedIds, worldX, worldY, viewport, tool = 'SELECT') {
  if (!page || !Array.isArray(selectedIds) || selectedIds.length === 0) return null;
  const vp = normalizeViewport(viewport);
  const validIds = selectedIds.filter((id) => findNodeById(page, id));
  if (validIds.length === 0) return null;

  let bounds;
  let rotation = 0;
  let singleNode = null;
  if (validIds.length === 1) {
    singleNode = findNodeById(page, validIds[0])?.node || null;
    bounds = getNodeWorldBounds(page, validIds[0]);
    rotation = bounds?.rotation ?? singleNode?.rotation ?? 0;
  } else {
    bounds = getSelectionBounds(page, validIds);
  }
  if (!bounds) return null;

  const cursorScreen = worldToScreen(worldX, worldY, vp);

  // 1. Corner radius handles (single RECTANGLE only, non-SCALE)
  if (singleNode && singleNode.type === 'RECTANGLE' && tool !== 'SCALE') {
    const crHandles = getCornerRadiusHandlePositions(singleNode, bounds, vp.zoom);
    for (const ch of crHandles) {
      const sp = worldToScreen(ch.x, ch.y, vp);
      if (Math.hypot(cursorScreen.x - sp.x, cursorScreen.y - sp.y) <= 7) {
        return { kind: 'corner-radius', cornerIndex: ch.cornerIndex, bounds };
      }
    }
  }

  // 2. 8 resize handles (or 2 endpoints for 0-height LINE/ARROW)
  const { corners, handles } = getSelectionHandles(bounds, rotation);
  const handleKeys =
    singleNode &&
    (singleNode.type === 'LINE' || singleNode.type === 'ARROW') &&
    Math.abs(bounds.height) < 1e-3
      ? ['w', 'e']
      : ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

  for (const key of handleKeys) {
    const sp = worldToScreen(handles[key].x, handles[key].y, vp);
    if (Math.abs(cursorScreen.x - sp.x) <= 7 && Math.abs(cursorScreen.y - sp.y) <= 7) {
      return { kind: 'resize', handle: key, bounds, rotation };
    }
  }

  // 3. Rotation corner hit-zones (outside the 4 corners)
  if (tool !== 'SCALE') {
    const cornerNames = ['nw', 'ne', 'se', 'sw'];
    for (let i = 0; i < corners.length; i++) {
      const sp = worldToScreen(corners[i].x, corners[i].y, vp);
      const dist = Math.hypot(cursorScreen.x - sp.x, cursorScreen.y - sp.y);
      if (dist > 7 && dist <= 22) {
        const local = worldToLocalPoint(worldX, worldY, bounds);
        const inside = local.x >= 0 && local.x <= bounds.width && local.y >= 0 && local.y <= bounds.height;
        if (!inside) {
          return {
            kind: 'rotate',
            corner: cornerNames[i],
            bounds,
            rotation,
            center: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
          };
        }
      }
    }
  }

  return null;
}

/**
 * Pure resize math preserving the opposite anchor (or center when fromCenter=true)
 * in world space, even when rotated and with aspect-ratio lock.
 */
export function computeResizedBounds({
  origBounds,
  handle,
  dx,
  dy,
  rotation = 0,
  keepAspect = false,
  fromCenter = false,
  minSize = 1,
}) {
  const w0 = Math.max(0, Number(origBounds.width) || 0);
  const h0 = Math.max(0, Number(origBounds.height) || 0);
  const x0 = Number(origBounds.x) || 0;
  const y0 = Number(origBounds.y) || 0;
  const rad = ((Number(rotation) || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const ldx = dx * cos + dy * sin;
  const ldy = -dx * sin + dy * cos;

  const hasLeft = handle.includes('w');
  const hasRight = handle.includes('e');
  const hasTop = handle.includes('n');
  const hasBottom = handle.includes('s');

  const mult = fromCenter ? 2 : 1;
  let w1 = w0;
  let h1 = h0;

  if (hasRight) w1 = w0 + ldx * mult;
  else if (hasLeft) w1 = w0 - ldx * mult;

  if (hasBottom) h1 = h0 + ldy * mult;
  else if (hasTop) h1 = h0 - ldy * mult;

  const safeMinW = w0 === 0 && !hasLeft && !hasRight ? 0 : minSize;
  const safeMinH = h0 === 0 && !hasTop && !hasBottom ? 0 : minSize;
  w1 = Math.max(safeMinW, w1);
  h1 = Math.max(safeMinH, h1);

  if (keepAspect && w0 > 0 && h0 > 0) {
    const aspect = w0 / h0;
    const isCorner = (hasLeft || hasRight) && (hasTop || hasBottom);
    if (isCorner) {
      const rw = w1 / w0;
      const rh = h1 / h0;
      if (Math.abs(rw - 1) >= Math.abs(rh - 1)) {
        h1 = Math.max(safeMinH, w1 / aspect);
      } else {
        w1 = Math.max(safeMinW, h1 * aspect);
      }
    } else if (hasLeft || hasRight) {
      h1 = Math.max(safeMinH, w1 / aspect);
    } else if (hasTop || hasBottom) {
      w1 = Math.max(safeMinW, h1 * aspect);
    }
  }

  let axFactor = 0;
  let ayFactor = 0;
  if (!fromCenter) {
    if (hasRight && !hasLeft) axFactor = -0.5;
    else if (hasLeft && !hasRight) axFactor = 0.5;
    if (hasBottom && !hasTop) ayFactor = -0.5;
    else if (hasTop && !hasBottom) ayFactor = 0.5;
  }

  const c0x = x0 + w0 / 2;
  const c0y = y0 + h0 / 2;

  const ax0 = axFactor * w0;
  const ay0 = ayFactor * h0;
  const anchorWorldX = c0x + ax0 * cos - ay0 * sin;
  const anchorWorldY = c0y + ax0 * sin + ay0 * cos;

  const ax1 = axFactor * w1;
  const ay1 = ayFactor * h1;
  const c1x = anchorWorldX - (ax1 * cos - ay1 * sin);
  const c1y = anchorWorldY - (ax1 * sin + ay1 * cos);

  return {
    x: c1x - w1 / 2,
    y: c1y - h1 / 2,
    width: w1,
    height: h1,
    rotation: Number(rotation) || 0,
  };
}

/**
 * Pure rotation angle calculation with optional 15-degree snapping.
 */
export function computeRotationAngle({
  centerWorld,
  startPointerWorld,
  currentPointerWorld,
  startRotation = 0,
  snap15 = false,
}) {
  const a0 = Math.atan2(startPointerWorld.y - centerWorld.y, startPointerWorld.x - centerWorld.x);
  const a1 = Math.atan2(currentPointerWorld.y - centerWorld.y, currentPointerWorld.x - centerWorld.x);
  let deltaDeg = ((a1 - a0) * 180) / Math.PI;
  if (deltaDeg > 180) deltaDeg -= 360;
  if (deltaDeg < -180) deltaDeg += 360;
  let next = (Number(startRotation) || 0) + deltaDeg;
  next = ((((next + 180) % 360) + 360) % 360) - 180;
  if (snap15) {
    next = Math.round(next / 15) * 15;
    if (next === -180) next = 180;
  }
  return Math.round(next * 100) / 100;
}

function rectsIntersect(a, b) {
  return (
    a.x <= b.x + b.width &&
    a.x + a.width >= b.x &&
    a.y <= b.y + b.height &&
    a.y + a.height >= b.y
  );
}

/**
 * Find all selectable nodes inside marqueeRect (respecting current scopeId & Auto Layout bounds).
 */
export function findNodesInMarquee(page, marqueeRect, scopeId = null) {
  if (!page || !marqueeRect) return [];
  const norm = {
    x: marqueeRect.width < 0 ? marqueeRect.x + marqueeRect.width : marqueeRect.x,
    y: marqueeRect.height < 0 ? marqueeRect.y + marqueeRect.height : marqueeRect.y,
    width: Math.abs(marqueeRect.width),
    height: Math.abs(marqueeRect.height),
  };

  let container = page;
  if (scopeId) {
    const found = findNodeById(page, scopeId);
    if (found?.node && Array.isArray(found.node.children)) {
      container = found.node;
    }
  }

  const hits = [];
  for (const child of container.children || []) {
    if (!child || child.visible === false || child.locked) continue;
    const t = getNodeWorldTransform(page, child.id);
    if (!t) continue;
    if (rectsIntersect(norm, t.aabb)) {
      hits.push(child.id);
    }
  }
  return hits;
}

function filterTopmostSelectedIds(page, ids) {
  const idSet = new Set(ids);
  return ids.filter((id) => {
    const found = findNodeById(page, id);
    if (!found) return false;
    let curParent = found.parent;
    while (curParent && curParent.id !== page.id) {
      if (idSet.has(curParent.id)) return false;
      const pFound = findNodeById(page, curParent.id);
      curParent = pFound ? pFound.parent : null;
    }
    return true;
  });
}

/**
 * Group selected nodes into a GROUP node on a cloned Page,
 * preserving world transforms even inside rotated frames.
 */
export function groupNodes(page, nodeIds) {
  if (!page || !Array.isArray(nodeIds) || nodeIds.length === 0) return null;
  const nextPage = cloneData(page);
  const uniqueIds = filterTopmostSelectedIds(nextPage, Array.from(new Set(nodeIds)));

  const targets = [];
  for (const id of uniqueIds) {
    const found = findNodeById(nextPage, id);
    if (found && found.parent && found.index >= 0) {
      targets.push(found);
    }
  }
  if (targets.length === 0) return null;

  const firstParent = targets[0].parent;
  const sameParent = targets.every((t) => t.parent.id === firstParent.id);
  const targetParent = sameParent ? firstParent : nextPage;
  const isPageRoot = targetParent === nextPage;
  const parentWorldRot = isPageRoot ? 0 : getNodeWorldBounds(nextPage, targetParent.id)?.rotation || 0;

  let insertIndex = targetParent.children.length;
  if (sameParent) {
    insertIndex = Math.max(...targets.map((t) => t.index)) - targets.length + 1;
  }

  let localMinX = Infinity;
  let localMinY = Infinity;
  let localMaxX = -Infinity;
  let localMaxY = -Infinity;

  const extracted = [];
  for (const t of targets) {
    const wt = getNodeWorldBounds(nextPage, t.node.id);
    if (!wt) continue;
    const localInParent = worldToParentLocal(nextPage, targetParent, wt);
    const { corners } = getSelectionHandles(
      { x: localInParent.x, y: localInParent.y, width: wt.width, height: wt.height },
      localInParent.rotation
    );
    for (const c of corners) {
      localMinX = Math.min(localMinX, c.x);
      localMinY = Math.min(localMinY, c.y);
      localMaxX = Math.max(localMaxX, c.x);
      localMaxY = Math.max(localMaxY, c.y);
    }
    const removed = removeNodeById(nextPage, t.node.id);
    if (removed) {
      extracted.push({ node: removed, localInParent, order: t.index });
    }
  }

  if (extracted.length === 0 || !Number.isFinite(localMinX)) return null;
  if (sameParent) {
    extracted.sort((a, b) => a.order - b.order);
  }

  for (const item of extracted) {
    item.node.x = item.localInParent.x - localMinX;
    item.node.y = item.localInParent.y - localMinY;
    item.node.rotation = item.localInParent.rotation;
    item.node.flipX = Boolean(item.localInParent.flipX);
    item.node.flipY = Boolean(item.localInParent.flipY);
  }

  const groupNode = createDefaultNode('GROUP', {
    name: 'Group',
    x: localMinX,
    y: localMinY,
    width: Math.max(1, localMaxX - localMinX),
    height: Math.max(1, localMaxY - localMinY),
    rotation: 0,
    children: extracted.map((e) => e.node),
  });
  // Ensure parent world rotation math didn't get double counted
  void parentWorldRot;

  const safeIdx = clamp(insertIndex, 0, targetParent.children.length);
  targetParent.children.splice(safeIdx, 0, groupNode);

  return { page: nextPage, groupNode };
}

/**
 * Ungroup any selected GROUP nodes into their parents on a cloned Page.
 */
export function ungroupNodes(page, nodeIds) {
  if (!page || !Array.isArray(nodeIds) || nodeIds.length === 0) return null;
  const nextPage = cloneData(page);
  const ungroupedIds = [];
  let changed = false;

  for (const id of nodeIds) {
    const found = findNodeById(nextPage, id);
    if (!found || !found.parent || found.node.type !== 'GROUP') continue;
    const { node: group, parent, index } = found;
    const children = Array.isArray(group.children) ? group.children : [];

    const promoted = children.map((child) => {
      const c = cloneData(child);
      const wt = getNodeWorldBounds(nextPage, child.id);
      if (wt) {
        const local = worldToParentLocal(nextPage, parent, wt);
        c.x = local.x;
        c.y = local.y;
        c.rotation = local.rotation;
        c.flipX = Boolean(local.flipX);
        c.flipY = Boolean(local.flipY);
      }
      ungroupedIds.push(c.id);
      return c;
    });

    parent.children.splice(index, 1, ...promoted);
    changed = true;
  }

  return changed ? { page: nextPage, ungroupedIds } : null;
}

/**
 * Reorder selected nodes in z-order ('front' | 'back' | 'forward' | 'backward').
 */
export function reorderNodes(page, nodeIds, direction) {
  if (!page || !Array.isArray(nodeIds) || nodeIds.length === 0) return null;
  const nextPage = cloneData(page);
  const selectedSet = new Set(nodeIds);
  let moved = false;

  const reorderList = (children) => {
    if (!Array.isArray(children) || children.length < 2) return;
    const hasSelected = children.some((c) => selectedSet.has(c.id));
    if (hasSelected) {
      if (direction === 'front') {
        const rest = children.filter((c) => !selectedSet.has(c.id));
        const sel = children.filter((c) => selectedSet.has(c.id));
        const changed = rest.length > 0 && children.slice(-sel.length).some((c) => !selectedSet.has(c.id));
        if (changed) {
          children.splice(0, children.length, ...rest, ...sel);
          moved = true;
        }
      } else if (direction === 'back') {
        const sel = children.filter((c) => selectedSet.has(c.id));
        const rest = children.filter((c) => !selectedSet.has(c.id));
        const changed = rest.length > 0 && children.slice(0, sel.length).some((c) => !selectedSet.has(c.id));
        if (changed) {
          children.splice(0, children.length, ...sel, ...rest);
          moved = true;
        }
      } else if (direction === 'forward') {
        for (let i = children.length - 2; i >= 0; i--) {
          if (selectedSet.has(children[i].id) && !selectedSet.has(children[i + 1].id)) {
            const tmp = children[i];
            children[i] = children[i + 1];
            children[i + 1] = tmp;
            moved = true;
          }
        }
      } else if (direction === 'backward') {
        for (let i = 1; i < children.length; i++) {
          if (selectedSet.has(children[i].id) && !selectedSet.has(children[i - 1].id)) {
            const tmp = children[i];
            children[i] = children[i - 1];
            children[i - 1] = tmp;
            moved = true;
          }
        }
      }
    }
    for (const c of children) {
      if (Array.isArray(c.children) && c.children.length > 0) {
        reorderList(c.children);
      }
    }
  };

  reorderList(nextPage.children);
  return moved ? { page: nextPage, moved } : null;
}

/**
 * Normalize a vector pen draft into a VECTOR node positioned at tight bounds.
 */
export function buildVectorNodeFromPenPoints(points, closed = false, options = {}) {
  if (!Array.isArray(points) || points.length < 2) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const pt of points) {
    minX = Math.min(minX, pt.x);
    minY = Math.min(minY, pt.y);
    maxX = Math.max(maxX, pt.x);
    maxY = Math.max(maxY, pt.y);
  }

  const width = Math.max(1, maxX - minX);
  const height = Math.max(1, maxY - minY);
  const normPts = points.map((pt) => ({
    x: pt.x - minX,
    y: pt.y - minY,
    handleIn: pt.handleIn ? { x: pt.handleIn.x, y: pt.handleIn.y } : null,
    handleOut: pt.handleOut ? { x: pt.handleOut.x, y: pt.handleOut.y } : null,
  }));

  const strokeColor = options.strokeColor || '#F5F5F5';

  return createDefaultNode('VECTOR', {
    name: 'Vector',
    x: minX,
    y: minY,
    width,
    height,
    fills: closed ? [{ type: 'SOLID', color: { r: 0.85, g: 0.85, b: 0.85, a: 1 }, opacity: 1 }] : [],
    strokes: [makeStroke(strokeColor, 2, 'CENTER')],
    paths: [{ closed: Boolean(closed), points: normPts }],
  });
}

function applyFrameChildConstraints(child, origChild, origW, origH, newW, newH) {
  const c = child.constraints || { horizontal: 'MIN', vertical: 'MIN' };
  const ox = Number(origChild.x) || 0;
  const oy = Number(origChild.y) || 0;
  const ow = Number(origChild.width) || 0;
  const oh = Number(origChild.height) || 0;

  if (c.horizontal === 'MAX') {
    const rightMargin = origW - (ox + ow);
    child.x = newW - rightMargin - ow;
  } else if (c.horizontal === 'CENTER') {
    child.x = ox + (newW - origW) / 2;
  } else if (c.horizontal === 'STRETCH') {
    const rightMargin = origW - (ox + ow);
    child.x = ox;
    child.width = Math.max(1, newW - ox - rightMargin);
  } else if (c.horizontal === 'SCALE' && origW > 0) {
    const rx = newW / origW;
    child.x = ox * rx;
    child.width = Math.max(1, ow * rx);
  }

  if (c.vertical === 'MAX') {
    const bottomMargin = origH - (oy + oh);
    child.y = newH - bottomMargin - oh;
  } else if (c.vertical === 'CENTER') {
    child.y = oy + (newH - origH) / 2;
  } else if (c.vertical === 'STRETCH') {
    const bottomMargin = origH - (oy + oh);
    child.y = oy;
    child.height = Math.max(1, newH - oy - bottomMargin);
  } else if (c.vertical === 'SCALE' && origH > 0) {
    const ry = newH / origH;
    child.y = oy * ry;
    child.height = Math.max(1, oh * ry);
  }
}

/**
 * Scale vector paths, group children, frame constraints, and Scale-tool typography/strokes.
 */
export function scaleNodeGeometry(node, origSnapshot, sx, sy, isScaleTool = false) {
  if (!node || !origSnapshot) return;
  const uniformScale = Math.abs(sx) >= Math.abs(sy) ? sx : sy;

  if (node.type === 'VECTOR' && Array.isArray(origSnapshot.paths)) {
    node.paths = origSnapshot.paths.map((p) => {
      const scaledPts = Array.isArray(p.points)
        ? p.points.map((pt) => ({
            x: (Number(pt.x) || 0) * sx,
            y: (Number(pt.y) || 0) * sy,
            handleIn: pt.handleIn
              ? { x: (Number(pt.handleIn.x) || 0) * sx, y: (Number(pt.handleIn.y) || 0) * sy }
              : null,
            handleOut: pt.handleOut
              ? { x: (Number(pt.handleOut.x) || 0) * sx, y: (Number(pt.handleOut.y) || 0) * sy }
              : null,
          }))
        : [];
      return { closed: Boolean(p.closed), points: scaledPts };
    });
  }

  if (isScaleTool) {
    if (node.type === 'TEXT') {
      node.fontSize = Math.max(1, Math.round((origSnapshot.fontSize || 14) * uniformScale * 10) / 10);
    }
    if (Array.isArray(origSnapshot.strokes) && Array.isArray(node.strokes)) {
      node.strokes.forEach((s, i) => {
        const origW = origSnapshot.strokes[i]?.weight ?? origSnapshot.strokeWeight ?? 1;
        s.weight = Math.max(0.25, origW * uniformScale);
      });
      node.strokeWeight = Math.max(0.25, (origSnapshot.strokeWeight || 1) * uniformScale);
    }
    if (origSnapshot.cornerRadius) {
      node.cornerRadius = origSnapshot.cornerRadius * uniformScale;
    }
    if (Array.isArray(origSnapshot.cornerRadii)) {
      node.cornerRadii = origSnapshot.cornerRadii.map((r) => r * uniformScale);
    }
    if (node.type === 'FRAME' && node.layoutMode && node.layoutMode !== 'NONE') {
      node.itemSpacing = (origSnapshot.itemSpacing || 0) * uniformScale;
      if (origSnapshot.padding) {
        node.padding = {
          top: (origSnapshot.padding.top || 0) * uniformScale,
          right: (origSnapshot.padding.right || 0) * uniformScale,
          bottom: (origSnapshot.padding.bottom || 0) * uniformScale,
          left: (origSnapshot.padding.left || 0) * uniformScale,
        };
      }
    }
  }

  if (Array.isArray(node.children) && Array.isArray(origSnapshot.children)) {
    const shouldScaleChildren = node.type === 'GROUP' || isScaleTool;
    if (shouldScaleChildren) {
      for (let i = 0; i < node.children.length; i++) {
        const c = node.children[i];
        const oc = origSnapshot.children[i];
        if (!c || !oc) continue;
        c.x = (oc.x || 0) * sx;
        c.y = (oc.y || 0) * sy;
        c.width = (oc.width || 0) * sx;
        c.height = (oc.height || 0) * sy;
        scaleNodeGeometry(c, oc, sx, sy, isScaleTool);
      }
    } else if (node.type === 'FRAME' && (!node.layoutMode || node.layoutMode === 'NONE')) {
      const origW = Number(origSnapshot.width) || 0;
      const origH = Number(origSnapshot.height) || 0;
      const newW = Number(node.width) || 0;
      const newH = Number(node.height) || 0;
      for (let i = 0; i < node.children.length; i++) {
        const c = node.children[i];
        const oc = origSnapshot.children[i];
        if (!c || !oc) continue;
        applyFrameChildConstraints(c, oc, origW, origH, newW, newH);
      }
    }
  }
}

function collectReferencedImages(doc, nodes) {
  const images = {};
  const docImages = doc?.images;
  if (!docImages || typeof docImages !== 'object' || !Array.isArray(nodes)) {
    return images;
  }
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.imageHash === 'string' && node.imageHash && typeof docImages[node.imageHash] === 'string') {
      images[node.imageHash] = docImages[node.imageHash];
    }
    if (Array.isArray(node.fills)) {
      for (const f of node.fills) {
        if (f && typeof f.imageHash === 'string' && f.imageHash && typeof docImages[f.imageHash] === 'string') {
          images[f.imageHash] = docImages[f.imageHash];
        }
      }
    }
    if (Array.isArray(node.strokes)) {
      for (const s of node.strokes) {
        if (s && typeof s.imageHash === 'string' && s.imageHash && typeof docImages[s.imageHash] === 'string') {
          images[s.imageHash] = docImages[s.imageHash];
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) visit(child);
    }
  };
  for (const n of nodes) visit(n);
  return images;
}

function isEditableElement(target) {
  if (!target) return false;
  const tag = (target.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === 'function') {
    if (target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      return true;
    }
  }
  return false;
}

const CREATION_TOOLS = new Set([
  'FRAME',
  'SECTION',
  'RECTANGLE',
  'ELLIPSE',
  'LINE',
  'ARROW',
  'POLYGON',
  'STAR',
  'TEXT',
]);

export class InteractionController {
  /**
   * @param {object} options
   */
  constructor(options = {}) {
    this.canvas = options.canvas;
    this.getState = options.getState || (() => ({}));
    this.onMutate = options.onMutate || (() => {});
    this.onSelect = options.onSelect || (() => {});
    this.onToolChange = options.onToolChange || (() => {});
    this.onViewportChange = options.onViewportChange || (() => {});
    this.onRequestTextEdit = options.onRequestTextEdit || (() => {});
    this.onRequestPlaceComment = options.onRequestPlaceComment || (() => {});
    this.onCursorMove = options.onCursorMove || (() => {});
    this.onPreviewState = options.onPreviewState || (() => {});
    this.onUndo = options.onUndo || null;
    this.onRedo = options.onRedo || null;
    this.onOpenShortcuts = options.onOpenShortcuts || null;
    this.isActive = options.isActive || (() => true);

    this._spaceDown = false;
    this._scopeId = null;
    this._lastPageId = null;
    this._clipboard = { items: [], images: {} };
    this._pasteCount = 0;
    this._drag = null;
    this._penDraft = null;
    this._lastCursorWorld = { x: 0, y: 0 };

    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onDoubleClick = this._handleDoubleClick.bind(this);
    this._onWheel = this._handleWheel.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onKeyUp = this._handleKeyUp.bind(this);
    this._onBlur = this._handleBlur.bind(this);
    this._onContextMenu = this._handleContextMenu.bind(this);

    if (this.canvas && typeof this.canvas.addEventListener === 'function') {
      this.canvas.addEventListener('pointerdown', this._onPointerDown);
      this.canvas.addEventListener('dblclick', this._onDoubleClick);
      this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
      this.canvas.addEventListener('contextmenu', this._onContextMenu);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pointermove', this._onPointerMove);
      window.addEventListener('pointerup', this._onPointerUp);
      window.addEventListener('pointercancel', this._onPointerUp);
      window.addEventListener('keydown', this._onKeyDown);
      window.addEventListener('keyup', this._onKeyUp);
      window.addEventListener('blur', this._onBlur);
    }
  }

  /**
   * Reset all transient interaction state (e.g. when navigating Home or switching pages/files).
   */
  resetTransientState() {
    this._spaceDown = false;
    this._scopeId = null;
    this._drag = null;
    this._penDraft = null;
    if (this.canvas?.style) this.canvas.style.cursor = 'default';
    this.onPreviewState({
      hoveredId: null,
      marqueeRect: null,
      snapGuides: [],
      penDraft: null,
      previewPage: null,
    });
  }

  destroy() {
    if (this.canvas && typeof this.canvas.removeEventListener === 'function') {
      this.canvas.removeEventListener('pointerdown', this._onPointerDown);
      this.canvas.removeEventListener('dblclick', this._onDoubleClick);
      this.canvas.removeEventListener('wheel', this._onWheel);
      this.canvas.removeEventListener('contextmenu', this._onContextMenu);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointermove', this._onPointerMove);
      window.removeEventListener('pointerup', this._onPointerUp);
      window.removeEventListener('pointercancel', this._onPointerUp);
      window.removeEventListener('keydown', this._onKeyDown);
      window.removeEventListener('keyup', this._onKeyUp);
      window.removeEventListener('blur', this._onBlur);
    }
  }

  _isEngineActive() {
    return typeof this.isActive === 'function' ? Boolean(this.isActive()) : true;
  }

  _syncPageContext(page) {
    const pid = page?.id || null;
    if (pid !== this._lastPageId) {
      this._lastPageId = pid;
      this._scopeId = null;
      this._penDraft = null;
      this._drag = null;
    }
  }

  _getCanvasMetrics() {
    const rect = this.canvas?.getBoundingClientRect?.() || {
      left: 0,
      top: 0,
      width: this.canvas?.clientWidth || 800,
      height: this.canvas?.clientHeight || 600,
    };
    return rect;
  }

  _eventToScreen(e) {
    const rect = this._getCanvasMetrics();
    return {
      x: (e.clientX ?? 0) - rect.left,
      y: (e.clientY ?? 0) - rect.top,
    };
  }

  _getTool(state) {
    const t = String(state?.tool || 'SELECT').toUpperCase();
    return t === 'MOVE' ? 'SELECT' : t;
  }

  _getViewport(state) {
    return normalizeViewport(state?.viewport || state?.page?.viewport);
  }

  _handleContextMenu(e) {
    if (this._drag?.kind === 'pan') {
      e.preventDefault();
    }
  }

  _handleBlur() {
    this._spaceDown = false;
    if (this.canvas?.style) this.canvas.style.cursor = 'default';
  }

  _handleWheel(e) {
    if (!this._isEngineActive()) return;
    e.preventDefault();
    const state = this.getState();
    this._syncPageContext(state.page);
    const vp = this._getViewport(state);
    const screen = this._eventToScreen(e);

    if (e.ctrlKey || e.metaKey) {
      let dy = e.deltaY || 0;
      if (e.deltaMode === 1) dy *= 16;
      else if (e.deltaMode === 2) dy *= 240;

      const factor = Math.exp(-dy * 0.004);
      const nextZoom = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
      const worldX = (screen.x - vp.x) / vp.zoom;
      const worldY = (screen.y - vp.y) / vp.zoom;
      this.onViewportChange({
        x: screen.x - worldX * nextZoom,
        y: screen.y - worldY * nextZoom,
        zoom: nextZoom,
      });
      return;
    }

    let dx = e.deltaX || 0;
    let dy = e.deltaY || 0;
    if (e.deltaMode === 1) {
      dx *= 16;
      dy *= 16;
    }
    if (e.shiftKey && Math.abs(dx) < 1e-3) {
      dx = dy;
      dy = 0;
    }
    this.onViewportChange({
      x: vp.x - dx,
      y: vp.y - dy,
      zoom: vp.zoom,
    });
  }

  _handlePointerDown(e) {
    if (!this.canvas || !this._isEngineActive()) return;
    const state = this.getState();
    const page = state.page;
    this._syncPageContext(page);
    const vp = this._getViewport(state);
    const tool = this._getTool(state);
    const screen = this._eventToScreen(e);
    const world = screenToWorld(screen.x, screen.y, vp);
    this._lastCursorWorld = world;

    if (
      typeof this.canvas.focus === 'function' &&
      (typeof document === 'undefined' || document.activeElement !== this.canvas)
    ) {
      if (!isEditableElement(e.target)) {
        try {
          this.canvas.focus({ preventScroll: true });
        } catch {
          this.canvas.focus();
        }
      }
    }

    if (e.button === 1 || this._spaceDown || tool === 'HAND') {
      e.preventDefault();
      this._drag = {
        kind: 'pan',
        startScreen: screen,
        startViewport: { ...vp },
      };
      if (this.canvas.style) this.canvas.style.cursor = 'grabbing';
      return;
    }

    if (e.button !== 0 || !page) return;

    if (tool === 'COMMENT') {
      this.onRequestPlaceComment(world.x, world.y);
      return;
    }

    if (tool === 'PEN') {
      this._handlePenPointerDown(e, world, vp, page);
      return;
    }

    if (CREATION_TOOLS.has(tool)) {
      const parentContainer = this._findEnclosingFrame(page, world.x, world.y);
      this._drag = {
        kind: 'create',
        tool,
        startWorld: world,
        startScreen: screen,
        parentId: parentContainer?.id || null,
        basePage: cloneData(page),
        moved: false,
      };
      return;
    }

    const selectedIds = Array.isArray(state.selectedIds) ? state.selectedIds : [];

    // Check selection handles first (resize / rotate / corner-radius)
    const ctrlHit = hitTestSelectionControls(page, selectedIds, world.x, world.y, vp, tool);
    if (ctrlHit) {
      if (ctrlHit.kind === 'corner-radius') {
        const nodeId = selectedIds[0];
        const found = findNodeById(page, nodeId);
        if (found?.node && !found.node.locked) {
          this._drag = {
            kind: 'corner-radius',
            nodeId,
            cornerIndex: ctrlHit.cornerIndex,
            bounds: ctrlHit.bounds,
            startWorld: world,
            startScreen: screen,
            startRadius: found.node.cornerRadius || 0,
            startRadii: clampCornerRadii(
              found.node.width,
              found.node.height,
              found.node.cornerRadius,
              found.node.cornerRadii
            ),
            basePage: cloneData(page),
            moved: false,
          };
          return;
        }
      }

      if (ctrlHit.kind === 'rotate') {
        const basePage = cloneData(page);
        const startSnapshots = selectedIds
          .map((id) => {
            const f = findNodeById(basePage, id);
            const b = getNodeWorldBounds(basePage, id);
            return f && b && !f.node.locked
              ? {
                  id,
                  origRotation: f.node.rotation || 0,
                  origBounds: b,
                  parentId: f.parent?.id || null,
                }
              : null;
          })
          .filter(Boolean);
        if (startSnapshots.length === 0) return;
        this._drag = {
          kind: 'rotate',
          centerWorld: ctrlHit.center,
          startWorld: world,
          startScreen: screen,
          startRotation: selectedIds.length === 1 ? ctrlHit.rotation || 0 : 0,
          basePage,
          startSnapshots,
          moved: false,
        };
        return;
      }

      if (ctrlHit.kind === 'resize') {
        const basePage = cloneData(page);
        const startSnapshots = selectedIds
          .map((id) => {
            const f = findNodeById(basePage, id);
            const b = getNodeWorldBounds(basePage, id);
            return f && b && !f.node.locked ? { id, node: cloneData(f.node), bounds: b } : null;
          })
          .filter(Boolean);
        if (startSnapshots.length === 0) return;
        this._drag = {
          kind: 'resize',
          tool,
          handle: ctrlHit.handle,
          origBounds: ctrlHit.bounds,
          rotation: ctrlHit.rotation || 0,
          startWorld: world,
          startScreen: screen,
          basePage,
          startSnapshots,
          moved: false,
        };
        return;
      }
    }

    // Hit test page nodes, prioritizing already-selected nodes
    const deepSelect = Boolean(e.ctrlKey || e.metaKey);
    const hit = hitTestPage(page, world.x, world.y, {
      scopeId: this._scopeId,
      deepSelect,
      zoom: vp.zoom,
      selectedIds: e.shiftKey ? null : selectedIds,
    });

    if (!hit) {
      if (!e.shiftKey) {
        this._scopeId = null;
        this.onSelect([]);
      }
      this._drag = {
        kind: 'marquee',
        startWorld: world,
        startScreen: screen,
        initialSelectedIds: e.shiftKey ? [...selectedIds] : [],
        shiftKey: e.shiftKey,
        moved: false,
      };
      return;
    }

    // Sync _scopeId cleanly to hit node's parent container
    this._scopeId = hit.parent && hit.parent.id !== page.id ? hit.parent.id : null;

    let nextSelectedIds;
    if (e.shiftKey) {
      if (selectedIds.includes(hit.node.id)) {
        nextSelectedIds = selectedIds.filter((id) => id !== hit.node.id);
      } else {
        nextSelectedIds = [...selectedIds, hit.node.id];
      }
      this.onSelect(nextSelectedIds);
      if (!nextSelectedIds.includes(hit.node.id)) return;
    } else if (!selectedIds.includes(hit.node.id)) {
      nextSelectedIds = [hit.node.id];
      this.onSelect(nextSelectedIds);
    } else {
      nextSelectedIds = [...selectedIds];
    }

    const basePage = cloneData(page);
    const movingIds = filterTopmostSelectedIds(basePage, nextSelectedIds);
    const initialMovingBounds = getSelectionBounds(basePage, movingIds);

    // Precompute snap candidate AABBs ONCE at drag start using O(N) flattenVisibleNodes
    const movingSet = new Set(movingIds);
    const snapCandidates = this._buildSnapCandidatesFast(basePage, movingSet);

    this._drag = {
      kind: 'move',
      startWorld: world,
      startScreen: screen,
      basePage,
      movingIds,
      selectedIds: nextSelectedIds,
      initialMovingBounds,
      snapCandidates,
      altDuplicated: false,
      moved: false,
    };
  }

  _buildSnapCandidatesFast(page, excludeRootIds) {
    const out = [];
    const flat = flattenVisibleNodes(page);
    const excludedTreeIds = new Set();

    // Mark descendants of excluded nodes so they aren't snap candidates against themselves
    const markExcluded = (node) => {
      if (!node) return;
      excludedTreeIds.add(node.id);
      if (Array.isArray(node.children)) {
        for (const c of node.children) markExcluded(c);
      }
    };
    for (const id of excludeRootIds) {
      const f = findNodeById(page, id);
      if (f?.node) markExcluded(f.node);
    }

    for (const item of flat) {
      if (excludedTreeIds.has(item.node.id)) continue;
      out.push({
        id: item.node.id,
        x: item.worldX,
        y: item.worldY,
        width: Number(item.node.width) || 0,
        height: Number(item.node.height) || 0,
      });
    }
    return out;
  }

  _findEnclosingFrame(page, wx, wy, excludeIds = null) {
    if (!page || !Array.isArray(page.children)) return null;
    for (let i = page.children.length - 1; i >= 0; i--) {
      const node = page.children[i];
      if (!node || node.visible === false || node.locked) continue;
      if (excludeIds && excludeIds.has(node.id)) continue;
      if (node.type !== 'FRAME' && node.type !== 'SECTION') continue;
      const b = getNodeWorldBounds(page, node.id);
      if (!b) continue;
      const local = worldToLocalPoint(wx, wy, b);
      if (local.x >= 0 && local.x <= b.width && local.y >= 0 && local.y <= b.height) {
        return node;
      }
    }
    return null;
  }

  _handlePenPointerDown(e, world, vp, page) {
    if (!this._penDraft) {
      this._penDraft = {
        points: [{ x: world.x, y: world.y, handleIn: null, handleOut: null }],
        parentId: this._findEnclosingFrame(page, world.x, world.y)?.id || null,
      };
    } else {
      const pts = this._penDraft.points;
      if (pts.length >= 2) {
        const firstScreen = worldToScreen(pts[0].x, pts[0].y, vp);
        const curScreen = worldToScreen(world.x, world.y, vp);
        if (Math.hypot(curScreen.x - firstScreen.x, curScreen.y - firstScreen.y) < 10) {
          this._commitPenDraft(true);
          return;
        }
      }
      pts.push({ x: world.x, y: world.y, handleIn: null, handleOut: null });
    }

    this._penDraft.isDraggingHandle = true;
    this._drag = {
      kind: 'pen-handle',
      pointIndex: this._penDraft.points.length - 1,
      startWorld: world,
    };
    this.onPreviewState({ penDraft: cloneData(this._penDraft) });
  }

  _commitPenDraft(closed = false) {
    const draft = this._penDraft;
    this._penDraft = null;
    this.onPreviewState({ penDraft: null });
    if (!draft || !Array.isArray(draft.points) || draft.points.length < 2) {
      return;
    }

    const state = this.getState();
    const page = state.page;
    if (!page) return;
    const nextPage = cloneData(page);
    const strokeColor = state.theme === 'light' ? '#111827' : '#F5F5F5';
    const vectorNode = buildVectorNodeFromPenPoints(draft.points, closed, { strokeColor });
    if (!vectorNode) return;

    let targetContainer = nextPage;
    if (draft.parentId) {
      const parentFound = findNodeById(nextPage, draft.parentId);
      if (parentFound?.node && Array.isArray(parentFound.node.children)) {
        const local = worldToParentLocal(nextPage, parentFound.node, {
          x: vectorNode.x,
          y: vectorNode.y,
          width: vectorNode.width,
          height: vectorNode.height,
          rotation: 0,
        });
        vectorNode.x = local.x;
        vectorNode.y = local.y;
        vectorNode.rotation = local.rotation;
        vectorNode.flipX = Boolean(local.flipX);
        vectorNode.flipY = Boolean(local.flipY);
        targetContainer = parentFound.node;
      }
    }

    targetContainer.children.push(vectorNode);
    this.onMutate(nextPage, 'Draw vector path', { selectedIds: [vectorNode.id] });
    this.onSelect([vectorNode.id]);
    this.onToolChange('SELECT');
  }

  _handlePointerMove(e) {
    if (!this._drag && !this._isEngineActive()) return;

    const state = this.getState();
    const vp = this._getViewport(state);
    const screen = this._eventToScreen(e);
    const world = screenToWorld(screen.x, screen.y, vp);
    this._lastCursorWorld = world;
    this.onCursorMove({ x: world.x, y: world.y });

    if (!this._drag) {
      const tool = this._getTool(state);
      if (tool === 'PEN' && this._penDraft) {
        this.onPreviewState({ penDraft: cloneData(this._penDraft) });
        return;
      }

      if (this._spaceDown || tool === 'HAND') {
        if (this.canvas?.style) this.canvas.style.cursor = 'grab';
        return;
      }

      if (state.page && (tool === 'SELECT' || tool === 'SCALE')) {
        const ctrlHit = hitTestSelectionControls(
          state.page,
          state.selectedIds || [],
          world.x,
          world.y,
          vp,
          tool
        );
        if (ctrlHit) {
          this._updateCursorForControl(ctrlHit);
          return;
        }
        const hit = hitTestPage(state.page, world.x, world.y, {
          scopeId: this._scopeId,
          deepSelect: Boolean(e.ctrlKey || e.metaKey),
          zoom: vp.zoom,
          selectedIds: state.selectedIds || [],
        });
        const nextHover = hit ? hit.node.id : null;
        if (nextHover !== state.hoveredId) {
          this.onPreviewState({ hoveredId: nextHover });
        }
        if (this.canvas?.style) this.canvas.style.cursor = 'default';
      } else if (this.canvas?.style) {
        this.canvas.style.cursor = CREATION_TOOLS.has(tool) || tool === 'PEN' ? 'crosshair' : 'default';
      }
      return;
    }

    const drag = this._drag;

    if (drag.kind === 'pan') {
      const dx = screen.x - drag.startScreen.x;
      const dy = screen.y - drag.startScreen.y;
      this.onViewportChange({
        x: drag.startViewport.x + dx,
        y: drag.startViewport.y + dy,
        zoom: drag.startViewport.zoom,
      });
      return;
    }

    if (drag.kind === 'pen-handle') {
      const pt = this._penDraft?.points?.[drag.pointIndex];
      if (!pt) return;
      const dx = world.x - pt.x;
      const dy = world.y - pt.y;
      if (Math.hypot(dx, dy) * vp.zoom > 3) {
        pt.handleOut = { x: dx, y: dy };
        if (!e.altKey) {
          pt.handleIn = { x: -dx, y: -dy };
        }
        this.onPreviewState({ penDraft: cloneData(this._penDraft) });
      }
      return;
    }

    if (drag.kind === 'marquee') {
      if (!drag.moved && Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y) < 3) {
        return;
      }
      drag.moved = true;
      const marqueeRect = {
        x: Math.min(drag.startWorld.x, world.x),
        y: Math.min(drag.startWorld.y, world.y),
        width: Math.abs(world.x - drag.startWorld.x),
        height: Math.abs(world.y - drag.startWorld.y),
      };
      drag.lastMarqueeRect = marqueeRect;
      const hits = findNodesInMarquee(state.page, marqueeRect, this._scopeId);
      let nextSel;
      if (drag.shiftKey) {
        const set = new Set(drag.initialSelectedIds);
        for (const id of hits) set.add(id);
        nextSel = Array.from(set);
      } else {
        nextSel = hits;
      }
      this.onSelect(nextSel);
      this.onPreviewState({ marqueeRect });
      return;
    }

    if (drag.kind === 'move') {
      const distScreen = Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y);
      if (!drag.moved && distScreen < 3) return;
      drag.moved = true;

      let dx = world.x - drag.startWorld.x;
      let dy = world.y - drag.startWorld.y;
      if (e.shiftKey) {
        if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
        else dx = 0;
      }

      let activePreviewPage;
      let activeMovingIds;
      let activeSelectedIds;
      let candidates;

      if (e.altKey) {
        if (!drag.altCache) {
          const altBasePage = cloneData(drag.basePage);
          const newMovingIds = [];
          const newSelectedIds = [];
          for (const id of drag.movingIds) {
            const found = findNodeById(altBasePage, id);
            if (!found || !found.parent) continue;
            const dup = cloneNodeWithNewIds(found.node);
            found.parent.children.splice(found.index + 1, 0, dup);
            newMovingIds.push(dup.id);
            newSelectedIds.push(dup.id);
          }
          const altCandidates = this._buildSnapCandidatesFast(altBasePage, new Set(newMovingIds));
          drag.altCache = {
            altBasePage,
            movingIds: newMovingIds,
            selectedIds: newSelectedIds,
            initialMovingBounds: getSelectionBounds(altBasePage, newMovingIds),
            snapCandidates: altCandidates,
          };
        }
        activePreviewPage = drag.altCache.altBasePage;
        activeMovingIds = drag.altCache.movingIds;
        activeSelectedIds = drag.altCache.selectedIds;
        candidates = drag.altCache.snapCandidates;
        drag.lastAltDuplicate = true;
      } else {
        activePreviewPage = drag.basePage;
        activeMovingIds = drag.movingIds;
        activeSelectedIds = drag.selectedIds;
        candidates = drag.snapCandidates;
        drag.lastAltDuplicate = false;
      }

      const initialBounds = e.altKey && drag.altCache ? drag.altCache.initialMovingBounds : drag.initialMovingBounds;
      let snapGuides = [];
      if (initialBounds) {
        const shiftedBounds = {
          x: initialBounds.x + dx,
          y: initialBounds.y + dy,
          width: initialBounds.width,
          height: initialBounds.height,
        };
        const snap = computeSmartSnap(shiftedBounds, candidates, 6 / vp.zoom);
        if (!e.shiftKey || Math.abs(dx) >= Math.abs(dy)) {
          dx += snap.dx;
        }
        if (!e.shiftKey || Math.abs(dy) > Math.abs(dx)) {
          dy += snap.dy;
        }
        snapGuides = snap.guides;
      }

      for (const id of activeMovingIds) {
        const found = findNodeById(activePreviewPage, id);
        if (found?.node && !found.node.locked) {
          let localDx = dx;
          let localDy = dy;
          if (found.parent && found.parent.id !== activePreviewPage.id) {
            const pBounds = getNodeWorldBounds(activePreviewPage, found.parent.id);
            const d = worldDeltaToParentDelta(pBounds, dx, dy);
            localDx = d.dx;
            localDy = d.dy;
          }
          activePreviewPage = updateNodeCOW(activePreviewPage, id, (n) => {
            n.x = (Number(n.x) || 0) + localDx;
            n.y = (Number(n.y) || 0) + localDy;
            return n;
          });
        }
      }

      // Reparent cleanly when dragged out of or into a Frame
      activePreviewPage = this._reparentMovedNodesCOW(activePreviewPage, activeMovingIds);

      drag.lastPreviewPage = activePreviewPage;
      drag.lastSelectedIds = activeSelectedIds;
      this.onPreviewState({
        previewPage: activePreviewPage,
        snapGuides,
      });
      if (e.altKey) {
        this.onSelect(activeSelectedIds);
      }
      return;
    }

    if (drag.kind === 'resize') {
      if (!drag.moved && Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y) < 3) {
        return;
      }
      drag.moved = true;
      const dx = world.x - drag.startWorld.x;
      const dy = world.y - drag.startWorld.y;
      let previewPage = drag.basePage;

      const isSingleLine =
        drag.startSnapshots.length === 1 &&
        (drag.startSnapshots[0].node.type === 'LINE' || drag.startSnapshots[0].node.type === 'ARROW') &&
        Math.abs(drag.origBounds.height) < 1e-3 &&
        (drag.handle === 'w' || drag.handle === 'e');

      if (isSingleLine) {
        const snap = drag.startSnapshots[0];
        const found = findNodeById(previewPage, snap.id);
        if (found?.node) {
          const pFound = found.parent;
          const b = snap.bounds;
          const rad = ((b.rotation || 0) * Math.PI) / 180;
          const cx = b.x + b.width / 2;
          const cy = b.y + b.height / 2;
          const half = b.width / 2;
          let p1 = { x: cx - half * Math.cos(rad), y: cy - half * Math.sin(rad) };
          let p2 = { x: cx + half * Math.cos(rad), y: cy + half * Math.sin(rad) };

          if (drag.handle === 'e') {
            p2 = { x: world.x, y: world.y };
            if (e.shiftKey) p2 = this._snapAngle45(p1, p2);
          } else {
            p1 = { x: world.x, y: world.y };
            if (e.shiftKey) p1 = this._snapAngle45(p2, p1);
          }
          const newLen = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
          const newRot = (Math.atan2(p2.y - p1.y, p2.x - p1.x) * 180) / Math.PI;
          const newCx = (p1.x + p2.x) / 2;
          const newCy = (p1.y + p2.y) / 2;
          const local = worldToParentLocal(previewPage, found.parent, {
            x: newCx - newLen / 2,
            y: newCy,
            width: newLen,
            height: 0,
            rotation: newRot,
          });
          previewPage = updateNodeCOW(previewPage, snap.id, (n) => {
            n.x = local.x;
            n.y = local.y;
            n.width = newLen;
            n.height = 0;
            n.rotation = local.rotation;
            return n;
          });
        }
      } else {
        const isScaleTool = drag.tool === 'SCALE';
        const nextBox = computeResizedBounds({
          origBounds: drag.origBounds,
          handle: drag.handle,
          dx,
          dy,
          rotation: drag.startSnapshots.length === 1 ? drag.rotation : 0,
          keepAspect: e.shiftKey || isScaleTool,
          fromCenter: e.altKey,
          minSize: 1,
        });

        if (drag.startSnapshots.length === 1) {
          const snap = drag.startSnapshots[0];
          const found = findNodeById(previewPage, snap.id);
          if (found?.node) {
            const sx = snap.bounds.width > 0 ? nextBox.width / snap.bounds.width : 1;
            const sy = snap.bounds.height > 0 ? nextBox.height / snap.bounds.height : 1;
            const local = worldToParentLocal(previewPage, found.parent, {
              x: nextBox.x,
              y: nextBox.y,
              width: nextBox.width,
              height: nextBox.height,
              rotation: snap.bounds.rotation || 0,
              flipX: Boolean(snap.bounds.flipX),
              flipY: Boolean(snap.bounds.flipY),
            });
            previewPage = updateNodeCOW(previewPage, snap.id, (n) => {
              const cloned = cloneData(n);
              cloned.x = local.x;
              cloned.y = local.y;
              cloned.rotation = local.rotation;
              cloned.flipX = Boolean(local.flipX);
              cloned.flipY = Boolean(local.flipY);
              cloned.width = nextBox.width;
              cloned.height = nextBox.height;
              scaleNodeGeometry(cloned, snap.node, sx, sy, isScaleTool);
              return cloned;
            });
          }
        } else {
          const sx = drag.origBounds.width > 0 ? nextBox.width / drag.origBounds.width : 1;
          const sy = drag.origBounds.height > 0 ? nextBox.height / drag.origBounds.height : 1;
          for (const snap of drag.startSnapshots) {
            const found = findNodeById(previewPage, snap.id);
            if (!found?.node) continue;
            const relX = snap.bounds.x - drag.origBounds.x;
            const relY = snap.bounds.y - drag.origBounds.y;
            const newW = Math.max(1, snap.bounds.width * sx);
            const newH = Math.max(0, snap.bounds.height * sy);
            const local = worldToParentLocal(previewPage, found.parent, {
              x: nextBox.x + relX * sx,
              y: nextBox.y + relY * sy,
              width: newW,
              height: newH,
              rotation: snap.bounds.rotation || 0,
              flipX: Boolean(snap.bounds.flipX),
              flipY: Boolean(snap.bounds.flipY),
            });
            previewPage = updateNodeCOW(previewPage, snap.id, (n) => {
              const cloned = cloneData(n);
              cloned.x = local.x;
              cloned.y = local.y;
              cloned.rotation = local.rotation;
              cloned.flipX = Boolean(local.flipX);
              cloned.flipY = Boolean(local.flipY);
              cloned.width = newW;
              cloned.height = newH;
              scaleNodeGeometry(cloned, snap.node, sx, sy, isScaleTool);
              return cloned;
            });
          }
        }
      }

      drag.lastPreviewPage = previewPage;
      this.onPreviewState({ previewPage });
      return;
    }

    if (drag.kind === 'rotate') {
      if (!drag.moved && Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y) < 3) {
        return;
      }
      drag.moved = true;
      const previewPage = cloneData(drag.basePage);
      const nextAngle = computeRotationAngle({
        centerWorld: drag.centerWorld,
        startPointerWorld: drag.startWorld,
        currentPointerWorld: world,
        startRotation: drag.startRotation,
        snap15: e.shiftKey,
      });

      if (drag.startSnapshots.length === 1) {
        const snap = drag.startSnapshots[0];
        const found = findNodeById(previewPage, snap.id);
        if (found?.node) {
          const pWorld =
            found.parent && found.parent.id !== previewPage.id
              ? getNodeWorldBounds(previewPage, found.parent.id)
              : null;
          const local = worldToParentLocal(previewPage, found.parent, {
            x: snap.origBounds.x,
            y: snap.origBounds.y,
            width: snap.origBounds.width,
            height: snap.origBounds.height,
            rotation: nextAngle,
            flipX: Boolean(snap.origBounds.flipX),
            flipY: Boolean(snap.origBounds.flipY),
          });
          void pWorld;
          found.node.rotation = local.rotation;
          found.node.flipX = Boolean(local.flipX);
          found.node.flipY = Boolean(local.flipY);
        }
      } else {
        const deltaDeg = nextAngle - drag.startRotation;
        const rad = (deltaDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        for (const snap of drag.startSnapshots) {
          const found = findNodeById(previewPage, snap.id);
          if (!found?.node) continue;
          const ncx = snap.origBounds.x + snap.origBounds.width / 2;
          const ncy = snap.origBounds.y + snap.origBounds.height / 2;
          const dx = ncx - drag.centerWorld.x;
          const dy = ncy - drag.centerWorld.y;
          const rotCx = drag.centerWorld.x + dx * cos - dy * sin;
          const rotCy = drag.centerWorld.y + dx * sin + dy * cos;
          const local = worldToParentLocal(previewPage, found.parent, {
            x: rotCx - snap.origBounds.width / 2,
            y: rotCy - snap.origBounds.height / 2,
            width: snap.origBounds.width,
            height: snap.origBounds.height,
            rotation: (snap.origBounds.rotation || 0) + deltaDeg,
            flipX: Boolean(snap.origBounds.flipX),
            flipY: Boolean(snap.origBounds.flipY),
          });
          found.node.x = local.x;
          found.node.y = local.y;
          found.node.rotation = local.rotation;
          found.node.flipX = Boolean(local.flipX);
          found.node.flipY = Boolean(local.flipY);
        }
      }

      drag.lastPreviewPage = previewPage;
      this.onPreviewState({ previewPage });
      return;
    }

    if (drag.kind === 'corner-radius') {
      if (!drag.moved && Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y) < 3) {
        return;
      }
      drag.moved = true;
      const previewPage = cloneData(drag.basePage);
      const found = findNodeById(previewPage, drag.nodeId);
      if (!found?.node) return;
      const b = drag.bounds;
      const local = worldToLocalPoint(world.x, world.y, b);

      let distFromCorner = 0;
      if (drag.cornerIndex === 0) distFromCorner = Math.min(local.x, local.y);
      else if (drag.cornerIndex === 1) distFromCorner = Math.min(b.width - local.x, local.y);
      else if (drag.cornerIndex === 2) distFromCorner = Math.min(b.width - local.x, b.height - local.y);
      else if (drag.cornerIndex === 3) distFromCorner = Math.min(local.x, b.height - local.y);

      const maxR = Math.min(b.width, b.height) / 2;
      const nextR = Math.round(clamp(distFromCorner, 0, maxR));

      if (e.altKey) {
        const nextRadii = [...drag.startRadii];
        nextRadii[drag.cornerIndex] = nextR;
        found.node.cornerRadii = nextRadii;
        found.node.cornerRadius = nextRadii[0];
      } else {
        found.node.cornerRadius = nextR;
        found.node.cornerRadii = null;
      }

      drag.lastPreviewPage = previewPage;
      this.onPreviewState({ previewPage });
      return;
    }

    if (drag.kind === 'create') {
      if (!drag.moved && Math.hypot(screen.x - drag.startScreen.x, screen.y - drag.startScreen.y) < 3) {
        return;
      }
      drag.moved = true;

      const previewPage = cloneData(drag.basePage);
      const created = this._buildCreatedNodeFromDrag(drag, world, e.shiftKey, e.altKey);
      this._insertNodeIntoPage(previewPage, created, drag.parentId);

      drag.lastPreviewPage = previewPage;
      drag.lastCreatedNode = created;
      this.onPreviewState({ previewPage });
    }
  }

  _reparentMovedNodesCOW(page, movingIds) {
    let nextPage = page;
    for (const id of movingIds) {
      const found = findNodeById(nextPage, id);
      if (!found || !found.parent) continue;
      const { node, parent } = found;
      if (parent.type === 'GROUP') continue;
      if (node.type === 'SECTION') continue;

      const wt = getNodeWorldBounds(nextPage, node.id);
      if (!wt) continue;
      const cx = wt.x + wt.width / 2;
      const cy = wt.y + wt.height / 2;

      if (parent.id !== nextPage.id) {
        const pb = getNodeWorldBounds(nextPage, parent.id);
        if (pb) {
          const localCenter = worldToLocalPoint(cx, cy, pb);
          const insideCurrent =
            localCenter.x >= 0 &&
            localCenter.x <= pb.width &&
            localCenter.y >= 0 &&
            localCenter.y <= pb.height;
          if (insideCurrent) continue;
        }
      }

      const excluded = new Set([node.id]);
      const markSubtree = (n) => {
        excluded.add(n.id);
        for (const c of n.children || []) markSubtree(c);
      };
      markSubtree(node);

      const enclosing = this._findEnclosingFrame(nextPage, cx, cy, excluded);
      const destParent = enclosing || nextPage;
      if (destParent.id === parent.id) continue;

      const local = worldToParentLocal(nextPage, destParent, wt);
      const res = removeNodeCOW(nextPage, node.id);
      if (!res.removed) continue;
      const reparented = {
        ...res.removed,
        x: local.x,
        y: local.y,
        rotation: local.rotation,
        flipX: Boolean(local.flipX),
        flipY: Boolean(local.flipY),
      };
      nextPage = appendNodeCOW(res.page, destParent.id, reparented);
    }
    return nextPage;
  }

  _snapAngle45(origin, target) {
    const dx = target.x - origin.x;
    const dy = target.y - origin.y;
    const len = Math.hypot(dx, dy);
    const angle = Math.atan2(dy, dx);
    const snapped = Math.round(angle / (Math.PI / 4)) * (Math.PI / 4);
    return {
      x: origin.x + len * Math.cos(snapped),
      y: origin.y + len * Math.sin(snapped),
    };
  }

  _buildCreatedNodeFromDrag(drag, endWorld, shiftKey, altKey) {
    const start = drag.startWorld;
    if (drag.tool === 'LINE' || drag.tool === 'ARROW') {
      const p2 = shiftKey ? this._snapAngle45(start, endWorld) : endWorld;
      const len = Math.max(2, Math.hypot(p2.x - start.x, p2.y - start.y));
      const rot = (Math.atan2(p2.y - start.y, p2.x - start.x) * 180) / Math.PI;
      const cx = (start.x + p2.x) / 2;
      const cy = (start.y + p2.y) / 2;
      return createDefaultNode(drag.tool, {
        x: cx - len / 2,
        y: cy,
        width: len,
        height: 0,
        rotation: rot,
      });
    }

    let x1 = start.x;
    let y1 = start.y;
    let x2 = endWorld.x;
    let y2 = endWorld.y;
    let dx = x2 - x1;
    let dy = y2 - y1;

    if (shiftKey) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = (dx >= 0 ? 1 : -1) * side;
      dy = (dy >= 0 ? 1 : -1) * side;
      x2 = x1 + dx;
      y2 = y1 + dy;
    }

    let rx, ry, rw, rh;
    if (altKey) {
      rw = Math.abs(dx) * 2;
      rh = Math.abs(dy) * 2;
      rx = x1 - rw / 2;
      ry = y1 - rh / 2;
    } else {
      rx = Math.min(x1, x2);
      ry = Math.min(y1, y2);
      rw = Math.abs(dx);
      rh = Math.abs(dy);
    }

    return createDefaultNode(drag.tool, {
      x: rx,
      y: ry,
      width: Math.max(4, rw),
      height: Math.max(4, rh),
    });
  }

  _insertNodeIntoPage(page, node, parentId) {
    let target = page;
    if (parentId) {
      const found = findNodeById(page, parentId);
      if (found?.node && Array.isArray(found.node.children)) {
        const local = worldToParentLocal(page, found.node, {
          x: node.x,
          y: node.y,
          width: node.width,
          height: node.height,
          rotation: node.rotation || 0,
        });
        node.x = local.x;
        node.y = local.y;
        node.rotation = local.rotation;
        node.flipX = Boolean(local.flipX);
        node.flipY = Boolean(local.flipY);
        target = found.node;
      }
    }
    target.children.push(node);
  }

  _handlePointerUp(e) {
    if (!this._drag) return;
    const drag = this._drag;
    this._drag = null;

    if (this.canvas?.style) {
      this.canvas.style.cursor = this._spaceDown ? 'grab' : 'default';
    }

    if (drag.kind === 'pen-handle') {
      if (this._penDraft) {
        this._penDraft.isDraggingHandle = false;
        this.onPreviewState({ penDraft: cloneData(this._penDraft) });
      }
      return;
    }

    if (drag.kind === 'pan') {
      return;
    }

    if (drag.kind === 'marquee') {
      this.onPreviewState({ marqueeRect: null });
      return;
    }

    if (drag.kind === 'move') {
      this.onPreviewState({ previewPage: null, snapGuides: [] });
      if (drag.moved && drag.lastPreviewPage) {
        const label = drag.lastAltDuplicate ? 'Duplicate layer' : 'Move layer';
        // Update _scopeId if node reparented
        if (drag.lastSelectedIds?.length === 1) {
          const f = findNodeById(drag.lastPreviewPage, drag.lastSelectedIds[0]);
          this._scopeId = f?.parent && f.parent.id !== drag.lastPreviewPage.id ? f.parent.id : null;
        }
        this.onMutate(cloneData(drag.lastPreviewPage), label, { selectedIds: drag.lastSelectedIds });
        this.onSelect(drag.lastSelectedIds);
      }
      return;
    }

    if (drag.kind === 'resize') {
      this.onPreviewState({ previewPage: null });
      if (drag.moved && drag.lastPreviewPage) {
        this.onMutate(cloneData(drag.lastPreviewPage), drag.tool === 'SCALE' ? 'Scale layer' : 'Resize layer');
      }
      return;
    }

    if (drag.kind === 'rotate') {
      this.onPreviewState({ previewPage: null });
      if (drag.moved && drag.lastPreviewPage) {
        this.onMutate(cloneData(drag.lastPreviewPage), 'Rotate layer');
      }
      return;
    }

    if (drag.kind === 'corner-radius') {
      this.onPreviewState({ previewPage: null });
      if (drag.moved && drag.lastPreviewPage) {
        this.onMutate(cloneData(drag.lastPreviewPage), 'Update corner radius');
      }
      return;
    }

    if (drag.kind === 'create') {
      this.onPreviewState({ previewPage: null });
      const state = this.getState();
      const page = state.page;
      if (!page) return;

      let nextPage;
      let createdNode;
      if (drag.moved && drag.lastPreviewPage && drag.lastCreatedNode) {
        nextPage = drag.lastPreviewPage;
        createdNode = drag.lastCreatedNode;
      } else {
        nextPage = cloneData(drag.basePage);
        createdNode = createDefaultNode(drag.tool, {
          x: drag.startWorld.x,
          y: drag.startWorld.y,
        });
        if (drag.tool !== 'LINE' && drag.tool !== 'ARROW' && drag.tool !== 'TEXT') {
          createdNode.x -= createdNode.width / 2;
          createdNode.y -= createdNode.height / 2;
        }
        this._insertNodeIntoPage(nextPage, createdNode, drag.parentId);
      }

      this._scopeId = drag.parentId || null;
      this.onMutate(nextPage, `Create ${createdNode.name || drag.tool}`, {
        selectedIds: [createdNode.id],
      });
      this.onSelect([createdNode.id]);
      this.onToolChange('SELECT');

      if (drag.tool === 'TEXT') {
        this.onRequestTextEdit(createdNode);
      }
    }
  }

  _handleDoubleClick(e) {
    if (!this._isEngineActive()) return;
    const state = this.getState();
    const page = state.page;
    if (!page) return;
    this._syncPageContext(page);
    const tool = this._getTool(state);
    if (tool !== 'SELECT' && tool !== 'TEXT') return;

    const vp = this._getViewport(state);
    const screen = this._eventToScreen(e);
    const world = screenToWorld(screen.x, screen.y, vp);

    const deepHit = hitTestPage(page, world.x, world.y, {
      deepSelect: true,
      zoom: vp.zoom,
    });
    if (!deepHit) return;

    if (deepHit.node.type === 'TEXT') {
      this._scopeId =
        deepHit.parent && deepHit.parent.id !== page.id ? deepHit.parent.id : null;
      this.onSelect([deepHit.node.id]);
      this.onRequestTextEdit(deepHit.node);
      return;
    }

    const currentHit = hitTestPage(page, world.x, world.y, {
      scopeId: this._scopeId,
      deepSelect: false,
      zoom: vp.zoom,
    });
    if (!currentHit) return;

    const node = currentHit.node;
    if (
      (node.type === 'FRAME' || node.type === 'GROUP' || node.type === 'SECTION') &&
      Array.isArray(node.children) &&
      node.children.length > 0
    ) {
      this._scopeId = node.id;
      const nextHit = hitTestPage(page, world.x, world.y, {
        scopeId: this._scopeId,
        deepSelect: false,
        zoom: vp.zoom,
      });
      if (nextHit) {
        this.onSelect([nextHit.node.id]);
        if (nextHit.node.type === 'TEXT') {
          this.onRequestTextEdit(nextHit.node);
        }
      }
    }
  }

  _updateCursorForControl(ctrlHit) {
    if (!this.canvas?.style) return;
    if (ctrlHit.kind === 'corner-radius') {
      this.canvas.style.cursor = 'pointer';
      return;
    }
    if (ctrlHit.kind === 'rotate') {
      this.canvas.style.cursor = 'grab';
      return;
    }
    if (ctrlHit.kind === 'resize') {
      const map = {
        n: 'ns-resize',
        s: 'ns-resize',
        e: 'ew-resize',
        w: 'ew-resize',
        nw: 'nwse-resize',
        se: 'nwse-resize',
        ne: 'nesw-resize',
        sw: 'nesw-resize',
      };
      this.canvas.style.cursor = map[ctrlHit.handle] || 'default';
    }
  }

  _zoomByFactor(factor, state) {
    const vp = this._getViewport(state);
    const rect = this._getCanvasMetrics();
    const cx = rect.width / 2;
    const cy = rect.height / 2;
    const nextZoom = clamp(vp.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    const wx = (cx - vp.x) / vp.zoom;
    const wy = (cy - vp.y) / vp.zoom;
    this.onViewportChange({
      x: cx - wx * nextZoom,
      y: cy - wy * nextZoom,
      zoom: nextZoom,
    });
  }

  _zoomToBounds(bounds, state) {
    const rect = this._getCanvasMetrics();
    const rulerPad = state?.showRulers ? RULER_SIZE : 0;
    const availW = Math.max(80, rect.width - rulerPad - 80);
    const availH = Math.max(80, rect.height - rulerPad - 80);
    if (!bounds) {
      this.onViewportChange({
        x: (rect.width + rulerPad) / 2,
        y: (rect.height + rulerPad) / 2,
        zoom: 1,
      });
      return;
    }
    const bw = Math.max(1, bounds.width);
    const bh = Math.max(1, bounds.height);
    const zoom = clamp(Math.min(availW / bw, availH / bh, 2), MIN_ZOOM, MAX_ZOOM);
    const cx = (rect.width + rulerPad) / 2;
    const cy = (rect.height + rulerPad) / 2;
    this.onViewportChange({
      x: cx - (bounds.x + bounds.width / 2) * zoom,
      y: cy - (bounds.y + bounds.height / 2) * zoom,
      zoom,
    });
  }

  _handleKeyDown(e) {
    if (!this._isEngineActive()) return;
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
    if (isEditableElement(e.target) || isEditableElement(activeEl)) {
      return;
    }

    const state = this.getState();
    const page = state.page;
    this._syncPageContext(page);
    const selectedIds = Array.isArray(state.selectedIds) ? state.selectedIds : [];
    const cmdOrCtrl = Boolean(e.metaKey || e.ctrlKey);
    const key = e.key;
    const lower = key.toLowerCase();

    if (key === ' ' && !cmdOrCtrl) {
      e.preventDefault();
      if (!this._spaceDown) {
        this._spaceDown = true;
        if (this.canvas?.style) this.canvas.style.cursor = 'grab';
      }
      return;
    }

    if (key === 'Enter' && this._penDraft) {
      e.preventDefault();
      this._commitPenDraft(false);
      return;
    }

    // Enter on single selected TEXT node triggers inline text edit
    if (key === 'Enter' && !cmdOrCtrl && !this._penDraft && page && selectedIds.length === 1) {
      const found = findNodeById(page, selectedIds[0]);
      if (found?.node?.type === 'TEXT' && !found.node.locked) {
        e.preventDefault();
        this.onRequestTextEdit(found.node);
        return;
      }
    }

    if (key === 'Escape') {
      if (this._penDraft) {
        e.preventDefault();
        this._commitPenDraft(false);
        return;
      }
      if (this._drag) {
        this._drag = null;
        this.onPreviewState({ previewPage: null, marqueeRect: null, snapGuides: [] });
        return;
      }
      if (this._getTool(state) !== 'SELECT') {
        this.onToolChange('SELECT');
        return;
      }
      if (selectedIds.length > 0) {
        this.onSelect([]);
      }
      this._scopeId = null;
      return;
    }

    // Undo / Redo
    if (cmdOrCtrl && lower === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.onRedo?.();
      else this.onUndo?.();
      return;
    }
    if (cmdOrCtrl && lower === 'y') {
      e.preventDefault();
      this.onRedo?.();
      return;
    }

    // Zoom shortcuts
    if (cmdOrCtrl && (key === '=' || key === '+' || e.code === 'Equal')) {
      e.preventDefault();
      this._zoomByFactor(1.5, state);
      return;
    }
    if (cmdOrCtrl && (key === '-' || key === '_' || e.code === 'Minus')) {
      e.preventDefault();
      this._zoomByFactor(1 / 1.5, state);
      return;
    }
    if (
      (e.shiftKey && !cmdOrCtrl && (key === '0' || key === ')' || e.code === 'Digit0')) ||
      (cmdOrCtrl && (key === '0' || e.code === 'Digit0'))
    ) {
      e.preventDefault();
      const vp = this._getViewport(state);
      const rect = this._getCanvasMetrics();
      const cx = rect.width / 2;
      const cy = rect.height / 2;
      const wx = (cx - vp.x) / vp.zoom;
      const wy = (cy - vp.y) / vp.zoom;
      this.onViewportChange({ x: cx - wx, y: cy - wy, zoom: 1 });
      return;
    }
    if (e.shiftKey && !cmdOrCtrl && (key === '1' || key === '!' || e.code === 'Digit1')) {
      e.preventDefault();
      if (page?.children?.length) {
        const allIds = page.children.filter((n) => n && n.visible !== false).map((n) => n.id);
        this._zoomToBounds(computeExportBounds(page, allIds) || getSelectionBounds(page, allIds), state);
      }
      return;
    }
    if (e.shiftKey && !cmdOrCtrl && (key === '2' || key === '@' || e.code === 'Digit2')) {
      e.preventDefault();
      if (page && selectedIds.length > 0) {
        this._zoomToBounds(computeExportBounds(page, selectedIds) || getSelectionBounds(page, selectedIds), state);
      } else if (page?.children?.length) {
        const allIds = page.children.filter((n) => n && n.visible !== false).map((n) => n.id);
        this._zoomToBounds(computeExportBounds(page, allIds) || getSelectionBounds(page, allIds), state);
      }
      return;
    }

    // Clipboard & Selection
    if (cmdOrCtrl && lower === 'a' && page) {
      e.preventDefault();
      const scopeNode = this._scopeId ? findNodeById(page, this._scopeId)?.node : page;
      const list = (scopeNode?.children || []).filter((n) => n && n.visible !== false && !n.locked);
      this.onSelect(list.map((n) => n.id));
      return;
    }

    if (cmdOrCtrl && lower === 'c' && page && selectedIds.length > 0) {
      e.preventDefault();
      const topIds = filterTopmostSelectedIds(page, selectedIds);
      const items = topIds
        .map((id) => {
          const found = findNodeById(page, id);
          const wt = getNodeWorldBounds(page, id);
          return found && wt
            ? {
                node: cloneData(found.node),
                worldTransform: wt,
                sourceParentId: found.parent && found.parent.id !== page.id ? found.parent.id : null,
              }
            : null;
        })
        .filter(Boolean);
      const images = collectReferencedImages(state.document, items.map((i) => i.node));
      this._clipboard = { items, images };
      this._pasteCount = 0;
      return;
    }

    if (cmdOrCtrl && lower === 'x' && page && selectedIds.length > 0) {
      e.preventDefault();
      const topIds = filterTopmostSelectedIds(page, selectedIds).filter((id) => {
        const f = findNodeById(page, id);
        return f?.node && !f.node.locked;
      });
      if (topIds.length === 0) return;
      const items = topIds
        .map((id) => {
          const found = findNodeById(page, id);
          const wt = getNodeWorldBounds(page, id);
          return found && wt
            ? {
                node: cloneData(found.node),
                worldTransform: wt,
                sourceParentId: found.parent && found.parent.id !== page.id ? found.parent.id : null,
              }
            : null;
        })
        .filter(Boolean);
      const images = collectReferencedImages(state.document, items.map((i) => i.node));
      this._clipboard = { items, images };
      this._pasteCount = 0;
      const nextPage = cloneData(page);
      for (const id of topIds) removeNodeById(nextPage, id);
      const remaining = selectedIds.filter((id) => Boolean(findNodeById(nextPage, id)));
      this.onMutate(nextPage, 'Cut layer', { selectedIds: remaining });
      this.onSelect(remaining);
      return;
    }

    if (cmdOrCtrl && lower === 'v' && page && this._clipboard.items.length > 0) {
      e.preventDefault();
      this._pasteCount += 1;
      const offset = 16 * this._pasteCount;
      const nextPage = cloneData(page);
      const pastedIds = [];

      let activeScope = this._scopeId;
      if (activeScope && !findNodeById(nextPage, activeScope)) {
        activeScope = null;
      }

      for (const item of this._clipboard.items) {
        const cloned = cloneNodeWithNewIds(item.node);
        let targetContainer = nextPage;
        const preferredParentId = activeScope || item.sourceParentId;
        if (preferredParentId) {
          const pf = findNodeById(nextPage, preferredParentId);
          if (pf?.node && Array.isArray(pf.node.children)) {
            targetContainer = pf.node;
          }
        }
        const wt = item.worldTransform;
        const local = worldToParentLocal(nextPage, targetContainer, {
          x: wt.x + offset,
          y: wt.y + offset,
          width: wt.width,
          height: wt.height,
          rotation: wt.rotation || 0,
          flipX: Boolean(wt.flipX),
          flipY: Boolean(wt.flipY),
        });
        cloned.x = local.x;
        cloned.y = local.y;
        cloned.rotation = local.rotation;
        cloned.flipX = Boolean(local.flipX);
        cloned.flipY = Boolean(local.flipY);
        targetContainer.children.push(cloned);
        pastedIds.push(cloned.id);
      }
      const meta = { selectedIds: pastedIds };
      if (this._clipboard.images && Object.keys(this._clipboard.images).length > 0) {
        meta.images = cloneData(this._clipboard.images);
      }
      this.onMutate(nextPage, 'Paste layer', meta);
      this.onSelect(pastedIds);
      return;
    }

    if (cmdOrCtrl && lower === 'd' && page && selectedIds.length > 0) {
      e.preventDefault();
      const nextPage = cloneData(page);
      const dupIds = [];
      for (const id of filterTopmostSelectedIds(nextPage, selectedIds)) {
        const found = findNodeById(nextPage, id);
        if (!found || !found.parent) continue;
        const dup = cloneNodeWithNewIds(found.node);
        dup.x = (Number(dup.x) || 0) + 16;
        dup.y = (Number(dup.y) || 0) + 16;
        found.parent.children.splice(found.index + 1, 0, dup);
        dupIds.push(dup.id);
      }
      if (dupIds.length > 0) {
        this.onMutate(nextPage, 'Duplicate layer', { selectedIds: dupIds });
        this.onSelect(dupIds);
      }
      return;
    }

    // Group / Ungroup
    if (cmdOrCtrl && lower === 'g' && page && selectedIds.length > 0) {
      e.preventDefault();
      if (e.shiftKey) {
        const res = ungroupNodes(page, selectedIds);
        if (res) {
          this.onMutate(res.page, 'Ungroup layers', { selectedIds: res.ungroupedIds });
          this.onSelect(res.ungroupedIds);
        }
      } else {
        const res = groupNodes(page, selectedIds);
        if (res) {
          this.onMutate(res.page, 'Group layers', { selectedIds: [res.groupNode.id] });
          this.onSelect([res.groupNode.id]);
        }
      }
      return;
    }

    // Delete
    if ((key === 'Backspace' || key === 'Delete') && page && selectedIds.length > 0) {
      e.preventDefault();
      const nextPage = cloneData(page);
      let removedAny = false;
      for (const id of selectedIds) {
        const found = findNodeById(nextPage, id);
        if (found?.node?.locked) continue;
        if (removeNodeById(nextPage, id)) removedAny = true;
      }
      if (removedAny) {
        const remaining = selectedIds.filter((id) => Boolean(findNodeById(nextPage, id)));
        this.onMutate(nextPage, 'Delete layer', { selectedIds: remaining });
        this.onSelect(remaining);
      }
      return;
    }

    // Z-order ] / [
    if ((key === ']' || key === '}' || e.code === 'BracketRight') && page && selectedIds.length > 0) {
      e.preventDefault();
      const dir = e.shiftKey || e.altKey ? 'front' : 'forward';
      const res = reorderNodes(page, selectedIds, dir);
      if (res) this.onMutate(res.page, dir === 'front' ? 'Bring to front' : 'Bring forward');
      return;
    }
    if ((key === '[' || key === '{' || e.code === 'BracketLeft') && page && selectedIds.length > 0) {
      e.preventDefault();
      const dir = e.shiftKey || e.altKey ? 'back' : 'backward';
      const res = reorderNodes(page, selectedIds, dir);
      if (res) this.onMutate(res.page, dir === 'back' ? 'Send to back' : 'Send backward');
      return;
    }

    // Arrow key nudge (coalesced via coalesceKey)
    if (
      (key === 'ArrowLeft' || key === 'ArrowRight' || key === 'ArrowUp' || key === 'ArrowDown') &&
      page &&
      selectedIds.length > 0
    ) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = key === 'ArrowLeft' ? -step : key === 'ArrowRight' ? step : 0;
      const dy = key === 'ArrowUp' ? -step : key === 'ArrowDown' ? step : 0;
      const nextPage = cloneData(page);
      const topIds = filterTopmostSelectedIds(nextPage, selectedIds);
      let movedAny = false;
      for (const id of topIds) {
        const found = findNodeById(nextPage, id);
        if (found?.node && !found.node.locked) {
          let ldx = dx;
          let ldy = dy;
          if (found.parent && found.parent.id !== nextPage.id) {
            const pBounds = getNodeWorldBounds(nextPage, found.parent.id);
            const d = worldDeltaToParentDelta(pBounds, dx, dy);
            ldx = d.dx;
            ldy = d.dy;
          }
          found.node.x = (Number(found.node.x) || 0) + ldx;
          found.node.y = (Number(found.node.y) || 0) + ldy;
          movedAny = true;
        }
      }
      if (movedAny) {
        this.onMutate(nextPage, 'Nudge layer', {
          coalesceKey: `nudge:${topIds.join(',')}`,
        });
      }
      return;
    }

    // Single-key tool shortcuts (skip when Cmd/Ctrl/Alt held, and guard Shift so Shift+R doesn't pick Rectangle!)
    if (!cmdOrCtrl && !e.altKey) {
      if (key === '?') {
        this.onOpenShortcuts?.();
        return;
      }
      if (lower === 'l' && e.shiftKey) {
        e.preventDefault();
        this.onToolChange('ARROW');
        return;
      }
      if (e.shiftKey) {
        return;
      }
      const toolMap = {
        v: 'SELECT',
        k: 'SCALE',
        f: 'FRAME',
        r: 'RECTANGLE',
        o: 'ELLIPSE',
        l: 'LINE',
        p: 'PEN',
        t: 'TEXT',
        h: 'HAND',
        c: 'COMMENT',
      };
      if (toolMap[lower]) {
        e.preventDefault();
        if (this._penDraft && toolMap[lower] !== 'PEN') {
          this._penDraft = null;
          this.onPreviewState({ penDraft: null });
        }
        this.onToolChange(toolMap[lower]);
      }
    }
  }

  _handleKeyUp(e) {
    if (e.key === ' ') {
      this._spaceDown = false;
      if (this.canvas?.style && !this._drag) {
        const tool = this._getTool(this.getState());
        this.canvas.style.cursor = tool === 'HAND' ? 'grab' : 'default';
      }
    }
  }
}
