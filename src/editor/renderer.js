/**
 * Figma-grade infinite canvas renderer, pure layout/snapping helpers,
 * and PNG export / thumbnail generation utilities.
 * Zero external dependencies; browser + Node safe.
 */

import {
  findNodeById,
  getAbsolutePosition,
  getNodeWorldBounds,
  getNodeWorldTransform,
  getSelectionBounds,
  flattenVisibleNodes,
  computeAutoLayoutOffsets,
  resolveImageDataUrl,
  formatCssFontFamily,
  rgbaToCss,
} from '../model/schema.js';

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 64;
export const RULER_SIZE = 20;
export const MAX_EXPORT_DIMENSION = 8192;
export const MAX_IMAGE_CACHE_SIZE = 100;

export const ACCENT_COLOR = '#2563EB';
const ACCENT_LIGHT = '#60A5FA';
const ACCENT_RGBA = (alpha) => `rgba(37, 99, 235, ${alpha})`;
const DEFAULT_DARK_BG = '#16181D';
const DEFAULT_LIGHT_BG = '#F5F5F5';
const SNAP_RED = '#FF4D6D';
const DEFAULT_FONT_FAMILY = formatCssFontFamily('Inter');

const _lruImageCache = new Map();

function lruCacheGet(url) {
  if (!_lruImageCache.has(url)) return undefined;
  const val = _lruImageCache.get(url);
  _lruImageCache.delete(url);
  _lruImageCache.set(url, val);
  return val;
}

function lruCacheSet(url, entry) {
  if (_lruImageCache.has(url)) {
    _lruImageCache.delete(url);
  }
  _lruImageCache.set(url, entry);
  while (_lruImageCache.size > MAX_IMAGE_CACHE_SIZE) {
    const oldestKey = _lruImageCache.keys().next().value;
    _lruImageCache.delete(oldestKey);
  }
}

export function clearImageCache() {
  _lruImageCache.clear();
}

export function getImageCacheSize() {
  return _lruImageCache.size;
}

/**
 * Normalize viewport object into { x, y, zoom }.
 * Supports { x, y, zoom } or { panX, panY, zoom }.
 */
export function normalizeViewport(viewport) {
  if (!viewport || typeof viewport !== 'object') {
    return { x: 0, y: 0, zoom: 1 };
  }
  const x = Number.isFinite(viewport.x)
    ? viewport.x
    : Number.isFinite(viewport.panX)
      ? viewport.panX
      : 0;
  const y = Number.isFinite(viewport.y)
    ? viewport.y
    : Number.isFinite(viewport.panY)
      ? viewport.panY
      : 0;
  const rawZoom = Number.isFinite(viewport.zoom) ? viewport.zoom : 1;
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, rawZoom));
  return { x, y, zoom };
}

export function worldToScreen(wx, wy, viewport) {
  const vp = normalizeViewport(viewport);
  return {
    x: wx * vp.zoom + vp.x,
    y: wy * vp.zoom + vp.y,
  };
}

export function screenToWorld(sx, sy, viewport) {
  const vp = normalizeViewport(viewport);
  return {
    x: (sx - vp.x) / vp.zoom,
    y: (sy - vp.y) / vp.zoom,
  };
}

/**
 * Clamp per-corner radii to fit within rectangle width & height (Figma/CSS spec).
 * Supports array [tl, tr, br, bl], object { topLeft, topRight, bottomRight, bottomLeft },
 * or fallback uniform cornerRadius.
 */
export function clampCornerRadii(width, height, cornerRadius = 0, cornerRadii = null) {
  const w = Math.max(0, Number(width) || 0);
  const h = Math.max(0, Number(height) || 0);
  if (w === 0 || h === 0) return [0, 0, 0, 0];

  const base = Math.max(0, Number(cornerRadius) || 0);
  let tl = base;
  let tr = base;
  let br = base;
  let bl = base;

  if (Array.isArray(cornerRadii) && cornerRadii.length >= 4) {
    tl = Math.max(0, Number(cornerRadii[0]) || 0);
    tr = Math.max(0, Number(cornerRadii[1]) || 0);
    br = Math.max(0, Number(cornerRadii[2]) || 0);
    bl = Math.max(0, Number(cornerRadii[3]) || 0);
  } else if (cornerRadii && typeof cornerRadii === 'object') {
    tl = Math.max(0, Number(cornerRadii.topLeft ?? base) || 0);
    tr = Math.max(0, Number(cornerRadii.topRight ?? base) || 0);
    br = Math.max(0, Number(cornerRadii.bottomRight ?? base) || 0);
    bl = Math.max(0, Number(cornerRadii.bottomLeft ?? base) || 0);
  }

  let scale = 1;
  const topSum = tl + tr;
  const bottomSum = br + bl;
  const leftSum = tl + bl;
  const rightSum = tr + br;
  if (topSum > w && topSum > 0) scale = Math.min(scale, w / topSum);
  if (bottomSum > w && bottomSum > 0) scale = Math.min(scale, w / bottomSum);
  if (leftSum > h && leftSum > 0) scale = Math.min(scale, h / leftSum);
  if (rightSum > h && rightSum > 0) scale = Math.min(scale, h / rightSum);

  return [tl * scale, tr * scale, br * scale, bl * scale];
}

export function normalizePadding(node) {
  const p = node?.padding;
  if (typeof p === 'number' && Number.isFinite(p)) {
    const v = Math.max(0, p);
    return { top: v, right: v, bottom: v, left: v };
  }
  if (p && typeof p === 'object') {
    return {
      top: Math.max(0, Number(p.top) || 0),
      right: Math.max(0, Number(p.right) || 0),
      bottom: Math.max(0, Number(p.bottom) || 0),
      left: Math.max(0, Number(p.left) || 0),
    };
  }
  return {
    top: Math.max(0, Number(node?.paddingTop) || 0),
    right: Math.max(0, Number(node?.paddingRight) || 0),
    bottom: Math.max(0, Number(node?.paddingBottom) || 0),
    left: Math.max(0, Number(node?.paddingLeft) || 0),
  };
}

/**
 * Compute Auto Layout child rects using canonical schema.js helper.
 */
export function computeAutoLayoutPositions(frameNode) {
  return computeAutoLayoutOffsets(frameNode);
}

/**
 * Pure helper computing smart alignment snapping and red guide lines.
 * Checks left, center, and right edges on X, and top, middle, and bottom on Y.
 */
export function computeSmartSnap(movingBounds, candidateBoundsList = [], thresholdWorld = 6) {
  if (!movingBounds || !Array.isArray(candidateBoundsList) || candidateBoundsList.length === 0) {
    return { dx: 0, dy: 0, snappedX: null, snappedY: null, guides: [] };
  }

  const mLeft = movingBounds.x;
  const mRight = movingBounds.x + movingBounds.width;
  const mCenterX = movingBounds.x + movingBounds.width / 2;

  const mTop = movingBounds.y;
  const mBottom = movingBounds.y + movingBounds.height;
  const mCenterY = movingBounds.y + movingBounds.height / 2;

  const xPoints = [mLeft, mCenterX, mRight];
  const yPoints = [mTop, mCenterY, mBottom];

  let bestDx = 0;
  let bestDistX = thresholdWorld + 1e-6;
  let snappedX = null;

  let bestDy = 0;
  let bestDistY = thresholdWorld + 1e-6;
  let snappedY = null;

  for (const cand of candidateBoundsList) {
    if (!cand) continue;
    const cXs = [cand.x, cand.x + cand.width / 2, cand.x + cand.width];
    const cYs = [cand.y, cand.y + cand.height / 2, cand.y + cand.height];

    for (const mx of xPoints) {
      for (const cx of cXs) {
        const diff = cx - mx;
        const abs = Math.abs(diff);
        if (abs <= thresholdWorld && abs < bestDistX) {
          bestDistX = abs;
          bestDx = diff;
          snappedX = cx;
        }
      }
    }

    for (const my of yPoints) {
      for (const cy of cYs) {
        const diff = cy - my;
        const abs = Math.abs(diff);
        if (abs <= thresholdWorld && abs < bestDistY) {
          bestDistY = abs;
          bestDy = diff;
          snappedY = cy;
        }
      }
    }
  }

  const guides = [];
  const eps = 1e-4;
  const movedTop = mTop + (snappedY !== null ? bestDy : 0);
  const movedBottom = mBottom + (snappedY !== null ? bestDy : 0);
  const movedLeft = mLeft + (snappedX !== null ? bestDx : 0);
  const movedRight = mRight + (snappedX !== null ? bestDx : 0);

  if (snappedX !== null) {
    let minY = movedTop;
    let maxY = movedBottom;
    const pts = [
      { x: snappedX, y: movedTop },
      { x: snappedX, y: movedBottom },
    ];
    for (const cand of candidateBoundsList) {
      if (!cand) continue;
      const cXs = [cand.x, cand.x + cand.width / 2, cand.x + cand.width];
      if (cXs.some((cx) => Math.abs(cx - snappedX) <= eps)) {
        minY = Math.min(minY, cand.y);
        maxY = Math.max(maxY, cand.y + cand.height);
        pts.push({ x: snappedX, y: cand.y }, { x: snappedX, y: cand.y + cand.height });
      }
    }
    guides.push({
      axis: 'x',
      value: snappedX,
      start: minY,
      end: maxY,
      points: pts,
    });
  }

  if (snappedY !== null) {
    let minX = movedLeft;
    let maxX = movedRight;
    const pts = [
      { x: movedLeft, y: snappedY },
      { x: movedRight, y: snappedY },
    ];
    for (const cand of candidateBoundsList) {
      if (!cand) continue;
      const cYs = [cand.y, cand.y + cand.height / 2, cand.y + cand.height];
      if (cYs.some((cy) => Math.abs(cy - snappedY) <= eps)) {
        minX = Math.min(minX, cand.x);
        maxX = Math.max(maxX, cand.x + cand.width);
        pts.push({ x: cand.x, y: snappedY }, { x: cand.x + cand.width, y: snappedY });
      }
    }
    guides.push({
      axis: 'y',
      value: snappedY,
      start: minX,
      end: maxX,
      points: pts,
    });
  }

  return {
    dx: snappedX !== null ? bestDx : 0,
    dy: snappedY !== null ? bestDy : 0,
    snappedX,
    snappedY,
    guides,
  };
}

export function getEffectiveSelectionBounds(page, ids) {
  return getSelectionBounds(page, ids);
}

export function getEffectiveNodeWorldBounds(page, nodeId) {
  return getNodeWorldBounds(page, nodeId);
}

/**
 * Compute world-space corners and 8 resize handle positions for bounds + rotation.
 */
export function getSelectionHandles(bounds, rotationDeg = 0) {
  const { x, y, width, height } = bounds;
  const cx = x + width / 2;
  const cy = y + height / 2;
  const rad = (rotationDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const rotatePt = (lx, ly) => ({
    x: cx + lx * cos - ly * sin,
    y: cy + lx * sin + ly * cos,
  });

  const hw = width / 2;
  const hh = height / 2;

  const corners = [
    rotatePt(-hw, -hh),
    rotatePt(hw, -hh),
    rotatePt(hw, hh),
    rotatePt(-hw, hh),
  ];

  const handles = {
    nw: rotatePt(-hw, -hh),
    n: rotatePt(0, -hh),
    ne: rotatePt(hw, -hh),
    e: rotatePt(hw, 0),
    se: rotatePt(hw, hh),
    s: rotatePt(0, hh),
    sw: rotatePt(-hw, hh),
    w: rotatePt(-hw, 0),
  };

  return { corners, handles, center: { x: cx, y: cy } };
}

/**
 * Compute world-space positions of the 4 corner-radius handles for a rectangle.
 */
export function getCornerRadiusHandlePositions(node, worldBounds, zoom = 1) {
  if (!node || !worldBounds) return [];
  const w = worldBounds.width;
  const h = worldBounds.height;
  if (w * zoom < 28 || h * zoom < 28) return [];

  const radii = clampCornerRadii(w, h, node.cornerRadius, node.cornerRadii);
  const minInset = 12 / Math.max(zoom, 0.01);
  const maxInsetX = Math.max(4 / zoom, w * 0.45);
  const maxInsetY = Math.max(4 / zoom, h * 0.45);

  const clampInset = (r) => Math.min(Math.max(r, minInset), maxInsetX, maxInsetY);
  const d0 = clampInset(radii[0]);
  const d1 = clampInset(radii[1]);
  const d2 = clampInset(radii[2]);
  const d3 = clampInset(radii[3]);

  const cx = worldBounds.x + w / 2;
  const cy = worldBounds.y + h / 2;
  const rad = ((worldBounds.rotation ?? node.rotation ?? 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = worldBounds.flipX ? -1 : 1;
  const sy = worldBounds.flipY ? -1 : 1;

  const toWorld = (lx, ly) => {
    const dx = (lx - w / 2) * sx;
    const dy = (ly - h / 2) * sy;
    return {
      x: cx + dx * cos - dy * sin,
      y: cy + dx * sin + dy * cos,
    };
  };

  return [
    { cornerIndex: 0, ...toWorld(d0, d0), radius: radii[0] },
    { cornerIndex: 1, ...toWorld(w - d1, d1), radius: radii[1] },
    { cornerIndex: 2, ...toWorld(w - d2, h - d2), radius: radii[2] },
    { cornerIndex: 3, ...toWorld(d3, h - d3), radius: radii[3] },
  ];
}

function mapBlendMode(blendMode) {
  switch (blendMode) {
    case 'MULTIPLY':
      return 'multiply';
    case 'SCREEN':
      return 'screen';
    case 'OVERLAY':
      return 'overlay';
    case 'DARKEN':
      return 'darken';
    case 'LIGHTEN':
      return 'lighten';
    case 'COLOR_DODGE':
      return 'color-dodge';
    case 'COLOR_BURN':
      return 'color-burn';
    case 'HARD_LIGHT':
      return 'hard-light';
    case 'SOFT_LIGHT':
      return 'soft-light';
    case 'DIFFERENCE':
      return 'difference';
    case 'EXCLUSION':
      return 'exclusion';
    case 'HUE':
      return 'hue';
    case 'SATURATION':
      return 'saturation';
    case 'COLOR':
      return 'color';
    case 'LUMINOSITY':
      return 'luminosity';
    default:
      return 'source-over';
  }
}

export function getPolygonPoints(width, height, pointCount = 3) {
  const n = Math.max(3, Math.round(Number(pointCount) || 3));
  const cx = width / 2;
  const cy = height / 2;
  const rx = width / 2;
  const ry = height / 2;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / n;
    pts.push({
      x: cx + rx * Math.cos(angle),
      y: cy + ry * Math.sin(angle),
    });
  }
  return pts;
}

export function getStarPoints(width, height, pointCount = 5, innerRadiusRatio = 0.382) {
  const n = Math.max(3, Math.round(Number(pointCount) || 5));
  const ratio = Math.max(0.05, Math.min(0.95, Number(innerRadiusRatio) || 0.382));
  const cx = width / 2;
  const cy = height / 2;
  const rx = width / 2;
  const ry = height / 2;
  const pts = [];
  for (let i = 0; i < n * 2; i++) {
    const angle = -Math.PI / 2 + (i * Math.PI) / n;
    const scale = i % 2 === 0 ? 1 : ratio;
    pts.push({
      x: cx + rx * scale * Math.cos(angle),
      y: cy + ry * scale * Math.sin(angle),
    });
  }
  return pts;
}

export function getLineEndpoints(node) {
  const w = Number(node.width) || 0;
  const h = Number(node.height) || 0;
  if (Array.isArray(node.points) && node.points.length >= 2) {
    return {
      x1: Number(node.points[0].x) || 0,
      y1: Number(node.points[0].y) || 0,
      x2: Number(node.points[1].x) || 0,
      y2: Number(node.points[1].y) || 0,
    };
  }
  if (Math.abs(h) < 1e-6) {
    return { x1: 0, y1: 0, x2: w, y2: 0 };
  }
  return { x1: 0, y1: 0, x2: w, y2: h };
}

function traceRoundedRect(target, x, y, w, h, radii) {
  const [tl, tr, br, bl] = clampCornerRadii(w, h, 0, radii);
  target.moveTo(x + tl, y);
  target.lineTo(x + w - tr, y);
  if (tr > 0) target.arcTo(x + w, y, x + w, y + tr, tr);
  else target.lineTo(x + w, y);
  target.lineTo(x + w, y + h - br);
  if (br > 0) target.arcTo(x + w, y + h, x + w - br, y + h, br);
  else target.lineTo(x + w, y + h);
  target.lineTo(x + bl, y + h);
  if (bl > 0) target.arcTo(x, y + h, x, y + h - bl, bl);
  else target.lineTo(x, y + h);
  target.lineTo(x, y + tl);
  if (tl > 0) target.arcTo(x, y, x + tl, y, tl);
  else target.lineTo(x, y);
  target.closePath();
}

function tracePolygonPoints(target, pts, closed = true) {
  if (!pts || pts.length === 0) return;
  target.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) {
    target.lineTo(pts[i].x, pts[i].y);
  }
  if (closed) target.closePath();
}

function traceVectorPathItem(target, pathItem) {
  if (!pathItem) return false;

  if (typeof pathItem === 'string') {
    if (typeof Path2D !== 'undefined') {
      target.addPath?.(new Path2D(pathItem));
      return true;
    }
    return false;
  }

  const pts = pathItem.points || pathItem.vertices;
  if ((!Array.isArray(pts) || pts.length === 0) && typeof pathItem.d === 'string' && pathItem.d.trim()) {
    if (typeof Path2D !== 'undefined') {
      target.addPath?.(new Path2D(pathItem.d));
      return true;
    }
  }

  if (Array.isArray(pathItem.commands) && pathItem.commands.length > 0) {
    for (const cmd of pathItem.commands) {
      const t = (cmd.type || cmd.cmd || '').toUpperCase();
      if (t === 'M') target.moveTo(cmd.x, cmd.y);
      else if (t === 'L') target.lineTo(cmd.x, cmd.y);
      else if (t === 'Q') target.quadraticCurveTo(cmd.x1 ?? cmd.cx, cmd.y1 ?? cmd.cy, cmd.x, cmd.y);
      else if (t === 'C') {
        target.bezierCurveTo(
          cmd.x1 ?? cmd.cp1x,
          cmd.y1 ?? cmd.cp1y,
          cmd.x2 ?? cmd.cp2x,
          cmd.y2 ?? cmd.cp2y,
          cmd.x,
          cmd.y
        );
      } else if (t === 'Z') {
        target.closePath();
      }
    }
    return true;
  }

  if (!Array.isArray(pts) || pts.length === 0) {
    if (typeof pathItem.d === 'string' && pathItem.d.trim() && typeof Path2D !== 'undefined') {
      target.addPath?.(new Path2D(pathItem.d));
      return true;
    }
    return false;
  }

  target.moveTo(pts[0].x, pts[0].y);
  const count = pts.length;
  const closed = Boolean(pathItem.closed);
  const segCount = closed ? count : count - 1;

  for (let i = 0; i < segCount; i++) {
    const p0 = pts[i];
    const p1 = pts[(i + 1) % count];
    const hasOut = p0.handleOut && (p0.handleOut.x !== 0 || p0.handleOut.y !== 0 || p0.handleOutAbsolute);
    const hasIn = p1.handleIn && (p1.handleIn.x !== 0 || p1.handleIn.y !== 0 || p1.handleInAbsolute);

    if (hasOut || hasIn) {
      const c1x = p0.handleOut
        ? p0.handleOutAbsolute
          ? p0.handleOut.x
          : p0.x + p0.handleOut.x
        : p0.x;
      const c1y = p0.handleOut
        ? p0.handleOutAbsolute
          ? p0.handleOut.y
          : p0.y + p0.handleOut.y
        : p0.y;
      const c2x = p1.handleIn
        ? p1.handleInAbsolute
          ? p1.handleIn.x
          : p1.x + p1.handleIn.x
        : p1.x;
      const c2y = p1.handleIn
        ? p1.handleInAbsolute
          ? p1.handleIn.y
          : p1.y + p1.handleIn.y
        : p1.y;
      target.bezierCurveTo(c1x, c1y, c2x, c2y, p1.x, p1.y);
    } else {
      target.lineTo(p1.x, p1.y);
    }
  }

  if (closed) target.closePath();
  return true;
}

function buildNodePath2D(node, inset = 0) {
  if (typeof Path2D === 'undefined') return null;
  const p = new Path2D();
  const w = Math.max(0, (Number(node.width) || 0) - inset * 2);
  const h = Math.max(0, (Number(node.height) || 0) - inset * 2);
  const ox = inset;
  const oy = inset;

  switch (node.type) {
    case 'ELLIPSE': {
      p.ellipse(ox + w / 2, oy + h / 2, Math.max(0, w / 2), Math.max(0, h / 2), 0, 0, Math.PI * 2);
      return p;
    }
    case 'POLYGON': {
      const pts = getPolygonPoints(w, h, node.pointCount ?? 3).map((pt) => ({
        x: pt.x + ox,
        y: pt.y + oy,
      }));
      tracePolygonPoints(p, pts, true);
      return p;
    }
    case 'STAR': {
      const pts = getStarPoints(w, h, node.pointCount ?? 5, node.innerRadiusRatio ?? 0.382).map(
        (pt) => ({ x: pt.x + ox, y: pt.y + oy })
      );
      tracePolygonPoints(p, pts, true);
      return p;
    }
    case 'LINE':
    case 'ARROW': {
      const { x1, y1, x2, y2 } = getLineEndpoints(node);
      p.moveTo(x1, y1);
      p.lineTo(x2, y2);
      return p;
    }
    case 'VECTOR': {
      if (Array.isArray(node.paths)) {
        for (const item of node.paths) {
          traceVectorPathItem(p, item);
        }
      }
      return p;
    }
    case 'SECTION':
    case 'FRAME':
    case 'RECTANGLE':
    case 'IMAGE':
    default: {
      const rawRadii = clampCornerRadii(
        Math.max(0, Number(node.width) || 0),
        Math.max(0, Number(node.height) || 0),
        node.cornerRadius ?? (node.type === 'SECTION' ? 4 : 0),
        node.cornerRadii
      );
      const adjRadii = rawRadii.map((r) => Math.max(0, r - inset));
      traceRoundedRect(p, ox, oy, w, h, adjRadii);
      return p;
    }
  }
}

function isVectorClosed(node) {
  if (node.type !== 'VECTOR') return node.type !== 'LINE' && node.type !== 'ARROW';
  if (!Array.isArray(node.paths) || node.paths.length === 0) return false;
  return node.paths.some((p) => Boolean(p && p.closed));
}

function resolveLineHeightPx(node, fontSize) {
  const lh = node.lineHeight;
  if (typeof lh === 'number' && Number.isFinite(lh) && lh > 0) {
    return lh <= 5 ? fontSize * lh : lh;
  }
  if (lh && typeof lh === 'object' && Number.isFinite(lh.value) && lh.value > 0) {
    if (lh.unit === 'PERCENT') return fontSize * (lh.value / 100);
    return lh.value;
  }
  return fontSize * 1.3;
}

function resolveLetterSpacingPx(node, fontSize) {
  const ls = node.letterSpacing;
  if (typeof ls === 'number' && Number.isFinite(ls)) return ls;
  if (ls && typeof ls === 'object' && Number.isFinite(ls.value)) {
    if (ls.unit === 'PERCENT') return fontSize * (ls.value / 100);
    return ls.value;
  }
  return 0;
}

function measureTextWithSpacing(ctx, text, letterSpacing) {
  if (!text) return 0;
  const base = ctx.measureText(text).width;
  if (!letterSpacing || text.length <= 1) return base;
  return base + letterSpacing * (text.length - 1);
}

function wrapTextLines(ctx, text, maxWidth, letterSpacing) {
  const paragraphs = String(text ?? '').split(/\r?\n/);
  const lines = [];
  const hasWidth = Number.isFinite(maxWidth) && maxWidth > 1;

  for (const para of paragraphs) {
    if (para === '') {
      lines.push('');
      continue;
    }
    if (!hasWidth) {
      lines.push(para);
      continue;
    }
    const words = para.split(/(\s+)/);
    let current = '';
    for (const token of words) {
      const candidate = current + token;
      if (current === '' || measureTextWithSpacing(ctx, candidate.trimEnd(), letterSpacing) <= maxWidth) {
        current = candidate;
      } else {
        lines.push(current.trimEnd());
        current = token.trimStart();
      }
    }
    if (current.length > 0 || para.length === 0) {
      lines.push(current.trimEnd());
    }
  }
  return lines;
}

function createFillStyle(ctx, fill, w, h) {
  if (!fill) return null;
  const opacity = fill.opacity ?? 1;

  if (fill.type === 'SOLID' || !fill.type) {
    const c = fill.color || { r: 0.85, g: 0.85, b: 0.85, a: 1 };
    return rgbaToCss({ ...c, a: (c.a ?? 1) * opacity });
  }

  const stops = fill.gradientStops || fill.stops || [];
  if (fill.type === 'GRADIENT_LINEAR') {
    let x0 = 0;
    let y0 = 0;
    let x1 = w;
    let y1 = 0;
    if (Array.isArray(fill.gradientHandlePositions) && fill.gradientHandlePositions.length >= 2) {
      const p0 = fill.gradientHandlePositions[0];
      const p1 = fill.gradientHandlePositions[1];
      x0 = (p0.x ?? 0) * w;
      y0 = (p0.y ?? 0) * h;
      x1 = (p1.x ?? 1) * w;
      y1 = (p1.y ?? 0) * h;
    } else if (Number.isFinite(fill.angle)) {
      const rad = ((fill.angle - 90) * Math.PI) / 180;
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.hypot(w, h) / 2;
      x0 = cx - Math.cos(rad) * r;
      y0 = cy - Math.sin(rad) * r;
      x1 = cx + Math.cos(rad) * r;
      y1 = cy + Math.sin(rad) * r;
    }
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    for (const st of stops) {
      const c = st.color || { r: 0, g: 0, b: 0, a: 1 };
      grad.addColorStop(
        Math.max(0, Math.min(1, st.position ?? 0)),
        rgbaToCss({ ...c, a: (c.a ?? 1) * opacity })
      );
    }
    return grad;
  }

  if (fill.type === 'GRADIENT_RADIAL') {
    let cx = w / 2;
    let cy = h / 2;
    let r = Math.max(1, Math.max(w, h) / 2);
    if (Array.isArray(fill.gradientHandlePositions) && fill.gradientHandlePositions.length >= 2) {
      const p0 = fill.gradientHandlePositions[0];
      const p1 = fill.gradientHandlePositions[1];
      cx = (p0.x ?? 0.5) * w;
      cy = (p0.y ?? 0.5) * h;
      r = Math.max(1, Math.hypot(((p1.x ?? 1) - (p0.x ?? 0.5)) * w, ((p1.y ?? 0.5) - (p0.y ?? 0.5)) * h));
    }
    const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
    for (const st of stops) {
      const c = st.color || { r: 0, g: 0, b: 0, a: 1 };
      grad.addColorStop(
        Math.max(0, Math.min(1, st.position ?? 0)),
        rgbaToCss({ ...c, a: (c.a ?? 1) * opacity })
      );
    }
    return grad;
  }

  return null;
}

function chooseNiceRulerStep(zoom) {
  const minScreenStep = 70;
  const targetWorld = minScreenStep / Math.max(zoom, 0.001);
  const mag = Math.pow(10, Math.floor(Math.log10(targetWorld)));
  const norm = targetWorld / mag;
  if (norm <= 1) return mag;
  if (norm <= 2) return 2 * mag;
  if (norm <= 5) return 5 * mag;
  return 10 * mag;
}

export class CanvasRenderer {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {object} [options]
   */
  constructor(canvas, options = {}) {
    this.canvas = canvas;
    this.ctx = canvas?.getContext?.('2d') || null;
    this.onImageLoad = options.onImageLoad || null;
    this._localImageMap = options.imageMap || null;
    this._lastState = null;
  }

  setOnImageLoad(cb) {
    this.onImageLoad = cb;
  }

  _getOrLoadImage(dataUrl) {
    if (!dataUrl || typeof Image === 'undefined') return null;
    if (this._localImageMap && this._localImageMap.has(dataUrl)) {
      const pinned = this._localImageMap.get(dataUrl);
      if (pinned.status === 'loaded') return pinned.img;
      if (pinned.img && pinned.img.complete && (pinned.img.naturalWidth > 0 || pinned.img.width > 0)) {
        pinned.status = 'loaded';
        return pinned.img;
      }
      return null;
    }
    const cached = lruCacheGet(dataUrl);
    if (cached) {
      if (cached.status === 'loaded') return cached.img;
      if (cached.img.complete && cached.img.naturalWidth > 0) {
        cached.status = 'loaded';
        return cached.img;
      }
      return null;
    }
    const entry = { img: new Image(), status: 'loading' };
    lruCacheSet(dataUrl, entry);
    entry.img.onload = () => {
      entry.status = 'loaded';
      if (typeof this.onImageLoad === 'function') {
        this.onImageLoad(dataUrl);
      } else if (this._lastState && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (this._lastState) this.render(this._lastState);
        });
      }
    };
    entry.img.onerror = () => {
      entry.status = 'error';
    };
    entry.img.src = dataUrl;
    if (entry.img.complete && entry.img.naturalWidth > 0) {
      entry.status = 'loaded';
      return entry.img;
    }
    return null;
  }

  /**
   * Render full Figma-compatible canvas state.
   * @param {object} state
   */
  render(state = {}) {
    const ctx = this.ctx;
    const canvas = this.canvas;
    if (!ctx || !canvas) return;
    this._lastState = state;

    const dpr = typeof window !== 'undefined' && window.devicePixelRatio ? window.devicePixelRatio : 1;
    const cssWidth = canvas.clientWidth || canvas.width / dpr || 800;
    const cssHeight = canvas.clientHeight || canvas.height / dpr || 600;
    const targetW = Math.max(1, Math.round(cssWidth * dpr));
    const targetH = Math.max(1, Math.round(cssHeight * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const page = state.previewPage || state.page;
    const viewport = normalizeViewport(state.viewport || page?.viewport);
    const theme = state.theme === 'light' ? 'light' : 'dark';
    const showRulers = Boolean(state.showRulers);
    const showGrid = Boolean(state.showGrid);
    const selectedIds = new Set(state.selectedIds || []);
    const hoveredId = state.hoveredId || null;
    const comments = state.comments || state.document?.comments || [];
    const docRef = state.document || { images: state.images || {} };

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Background
    const bg = this._resolveBackgroundColor(page, theme);
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssWidth, cssHeight);

    const rulerOffset = showRulers ? RULER_SIZE : 0;

    // Clip main viewport area inside rulers
    ctx.save();
    if (showRulers) {
      ctx.beginPath();
      ctx.rect(rulerOffset, rulerOffset, Math.max(0, cssWidth - rulerOffset), Math.max(0, cssHeight - rulerOffset));
      ctx.clip();
    }

    // 2. Grid & Pixel Grid (zoom >= 4 or showGrid)
    if (showGrid || viewport.zoom >= 4) {
      this._renderGrid(ctx, cssWidth, cssHeight, viewport, showGrid, theme, rulerOffset);
    }

    // 3. Render document nodes in world transform
    if (page && Array.isArray(page.children)) {
      ctx.save();
      ctx.translate(viewport.x, viewport.y);
      ctx.scale(viewport.zoom, viewport.zoom);
      for (const child of page.children) {
        this._renderNode(ctx, child, null, state, 0, dpr * viewport.zoom, docRef);
      }
      ctx.restore();

      // 4. Frame / Section title badges (crisp screen-space labels above top-left)
      this._renderContainerBadges(ctx, page, viewport, selectedIds, hoveredId, theme);
    }

    // 5. Hover, Selection, Handles, Corner Radii, Dimension Pill
    if (page) {
      this._renderSelectionAndHover(ctx, page, viewport, selectedIds, hoveredId, state.tool);
    }

    // 6. Marquee selection rectangle
    if (state.marqueeRect) {
      this._renderMarquee(ctx, state.marqueeRect, viewport);
    }

    // 7. Smart alignment snap guides (#FF4D6D)
    if (Array.isArray(state.snapGuides) && state.snapGuides.length > 0) {
      this._renderSnapGuides(ctx, state.snapGuides, viewport);
    }

    // 8. Pen tool anchor/bezier preview
    if (state.penDraft && Array.isArray(state.penDraft.points) && state.penDraft.points.length > 0) {
      this._renderPenDraft(ctx, state.penDraft, state.cursorWorld, viewport);
    }

    // 9. Comment pins
    if (Array.isArray(comments) && comments.length > 0) {
      this._renderComments(ctx, comments, page?.id, viewport);
    }

    ctx.restore(); // end ruler clip

    // 10. Top & Left Pixel Rulers
    if (showRulers) {
      this._renderRulers(ctx, cssWidth, cssHeight, viewport, page, selectedIds, state.cursorWorld, theme);
    }

    ctx.restore();
  }

  _resolveBackgroundColor(page, theme) {
    if (page?.backgroundColor && typeof page.backgroundColor === 'object') {
      const c = page.backgroundColor;
      const r = Math.round((c.r ?? 0) * 255);
      const g = Math.round((c.g ?? 0) * 255);
      const b = Math.round((c.b ?? 0) * 255);
      const isLegacyDark = Math.abs(r - 30) <= 2 && Math.abs(g - 30) <= 2 && Math.abs(b - 30) <= 2;
      const isOpenFigDark = Math.abs(r - 22) <= 2 && Math.abs(g - 24) <= 2 && Math.abs(b - 29) <= 2;
      const isDefaultLight =
        (Math.abs(r - 245) <= 4 && Math.abs(g - 245) <= 4 && Math.abs(b - 245) <= 4) ||
        (Math.abs(r - 229) <= 2 && Math.abs(g - 229) <= 2 && Math.abs(b - 229) <= 2);
      if (isOpenFigDark || isLegacyDark || isDefaultLight) {
        return theme === 'light' ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG;
      }
      return rgbaToCss(c);
    }
    return theme === 'light' ? DEFAULT_LIGHT_BG : DEFAULT_DARK_BG;
  }

  _renderGrid(ctx, cssWidth, cssHeight, viewport, showGrid, theme, rulerOffset) {
    const startWorld = screenToWorld(rulerOffset, rulerOffset, viewport);
    const endWorld = screenToWorld(cssWidth, cssHeight, viewport);
    const isDark = theme === 'dark';

    if (showGrid) {
      const step = viewport.zoom >= 0.6 ? 10 : viewport.zoom >= 0.2 ? 50 : 100;
      const majorStep = step * 10;

      const minX = Math.floor(startWorld.x / step) * step;
      const maxX = Math.ceil(endWorld.x / step) * step;
      const minY = Math.floor(startWorld.y / step) * step;
      const maxY = Math.ceil(endWorld.y / step) * step;

      ctx.save();
      ctx.lineWidth = 1;

      ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.05)';
      ctx.beginPath();
      for (let wx = minX; wx <= maxX; wx += step) {
        if (wx % majorStep === 0) continue;
        const sx = Math.round(wx * viewport.zoom + viewport.x) + 0.5;
        ctx.moveTo(sx, rulerOffset);
        ctx.lineTo(sx, cssHeight);
      }
      for (let wy = minY; wy <= maxY; wy += step) {
        if (wy % majorStep === 0) continue;
        const sy = Math.round(wy * viewport.zoom + viewport.y) + 0.5;
        ctx.moveTo(rulerOffset, sy);
        ctx.lineTo(cssWidth, sy);
      }
      ctx.stroke();

      ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.11)';
      ctx.beginPath();
      for (let wx = Math.floor(startWorld.x / majorStep) * majorStep; wx <= maxX; wx += majorStep) {
        const sx = Math.round(wx * viewport.zoom + viewport.x) + 0.5;
        ctx.moveTo(sx, rulerOffset);
        ctx.lineTo(sx, cssHeight);
      }
      for (let wy = Math.floor(startWorld.y / majorStep) * majorStep; wy <= maxY; wy += majorStep) {
        const sy = Math.round(wy * viewport.zoom + viewport.y) + 0.5;
        ctx.moveTo(rulerOffset, sy);
        ctx.lineTo(cssWidth, sy);
      }
      ctx.stroke();
      ctx.restore();
    }

    if (viewport.zoom >= 4) {
      const minPxX = Math.floor(startWorld.x);
      const maxPxX = Math.ceil(endWorld.x);
      const minPxY = Math.floor(startWorld.y);
      const maxPxY = Math.ceil(endWorld.y);

      ctx.save();
      ctx.lineWidth = 1;
      ctx.strokeStyle = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)';
      ctx.beginPath();
      for (let wx = minPxX; wx <= maxPxX; wx += 1) {
        const sx = Math.round(wx * viewport.zoom + viewport.x) + 0.5;
        ctx.moveTo(sx, rulerOffset);
        ctx.lineTo(sx, cssHeight);
      }
      for (let wy = minPxY; wy <= maxPxY; wy += 1) {
        const sy = Math.round(wy * viewport.zoom + viewport.y) + 0.5;
        ctx.moveTo(rulerOffset, sy);
        ctx.lineTo(cssWidth, sy);
      }
      ctx.stroke();
      ctx.restore();
    }
  }

  _renderNode(ctx, node, layoutOverride, state, depth, totalScale, docRef) {
    if (!node || node.visible === false) return;

    const x = layoutOverride ? layoutOverride.x : Number(node.x) || 0;
    const y = layoutOverride ? layoutOverride.y : Number(node.y) || 0;
    const w = layoutOverride ? layoutOverride.width : Number(node.width) || 0;
    const h = layoutOverride ? layoutOverride.height : Number(node.height) || 0;
    const rotation = Number(node.rotation) || 0;

    ctx.save();
    ctx.translate(x, y);
    if (rotation !== 0 || node.flipX || node.flipY) {
      ctx.translate(w / 2, h / 2);
      if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180);
      if (node.flipX || node.flipY) ctx.scale(node.flipX ? -1 : 1, node.flipY ? -1 : 1);
      ctx.translate(-w / 2, -h / 2);
    }

    const nodeOpacity = node.opacity ?? 1;
    ctx.globalAlpha *= Math.max(0, Math.min(1, nodeOpacity));
    if (node.blendMode && node.blendMode !== 'PASS_THROUGH' && node.blendMode !== 'NORMAL') {
      ctx.globalCompositeOperation = mapBlendMode(node.blendMode);
    }

    const effects = Array.isArray(node.effects) ? node.effects.filter((e) => e && e.visible !== false) : [];
    const layerBlur = effects.find((e) => e.type === 'LAYER_BLUR' && (e.radius ?? 0) > 0);
    const bgBlur = effects.find((e) => e.type === 'BACKGROUND_BLUR' && (e.radius ?? 0) > 0);

    const effectiveNode = layoutOverride ? { ...node, width: w, height: h } : node;

    if (node.type === 'GROUP') {
      if (layerBlur && 'filter' in ctx) {
        ctx.filter = `blur(${(layerBlur.radius || 0) * Math.max(0.25, totalScale || 1)}px)`;
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          this._renderNode(ctx, child, null, state, depth + 1, totalScale, docRef);
        }
      }
      ctx.restore();
      return;
    }

    const path = buildNodePath2D(effectiveNode, 0);
    const dropShadows = effects.filter((e) => e.type === 'DROP_SHADOW');
    const innerShadows = effects.filter((e) => e.type === 'INNER_SHADOW');
    const visibleFills = Array.isArray(node.fills) ? node.fills.filter((f) => f && f.visible !== false) : [];
    const visibleStrokes = Array.isArray(node.strokes) ? node.strokes.filter((s) => s && s.visible !== false) : [];

    // Background Blur (never blurs own fills/text/children)
    if (bgBlur && path && node.type !== 'LINE' && node.type !== 'ARROW') {
      this._renderBackgroundBlur(ctx, path, w, h, bgBlur, totalScale);
    }

    // Apply LAYER_BLUR strictly for layer's own content
    if (layerBlur && 'filter' in ctx) {
      ctx.filter = `blur(${(layerBlur.radius || 0) * Math.max(0.25, totalScale || 1)}px)`;
    }

    // Drop Shadows (outside shape only, zero opaque shape underpaint)
    if (dropShadows.length > 0 && path && node.type !== 'TEXT') {
      this._renderDropShadows(ctx, path, effectiveNode, dropShadows, totalScale, visibleStrokes);
    }

    if (node.type === 'TEXT') {
      if (node.id !== state.inlineEditNodeId) {
        this._renderTextNode(ctx, effectiveNode, visibleFills, dropShadows, totalScale);
      }
    } else if (node.type === 'IMAGE') {
      this._renderImageNode(ctx, effectiveNode, path, visibleFills, docRef);
    } else if (path && node.type !== 'LINE' && node.type !== 'ARROW') {
      for (const fill of visibleFills) {
        if (fill.type === 'IMAGE') {
          const url = resolveImageDataUrl(docRef, fill);
          const img = this._getOrLoadImage(url);
          if (img) {
            ctx.save();
            ctx.clip(path);
            this._drawCoverImage(ctx, img, 0, 0, w, h, fill.scaleMode || 'FILL');
            ctx.restore();
          }
        } else {
          const style = createFillStyle(ctx, fill, w, h);
          if (style) {
            ctx.fillStyle = style;
            ctx.fill(path);
          }
        }
      }
    }

    if (innerShadows.length > 0 && path && node.type !== 'LINE' && node.type !== 'ARROW' && node.type !== 'TEXT') {
      this._renderInnerShadows(ctx, path, w, h, innerShadows, totalScale);
    }

    if ((node.type === 'FRAME' || node.type === 'SECTION') && Array.isArray(node.children)) {
      const autoLayoutMap = node.type === 'FRAME' ? computeAutoLayoutOffsets(effectiveNode) : null;
      const shouldClip = node.type === 'FRAME' ? node.clipsContent !== false : Boolean(node.clipsContent);
      ctx.save();
      if (shouldClip && path) {
        ctx.clip(path);
      }
      for (const child of node.children) {
        const childLayout = autoLayoutMap?.get(child.id) || null;
        this._renderNode(ctx, child, childLayout, state, depth + 1, totalScale, docRef);
      }
      ctx.restore();
    }

    if (visibleStrokes.length > 0 && node.type !== 'TEXT') {
      this._renderStrokes(ctx, effectiveNode, path, visibleStrokes);
    } else if ((node.type === 'LINE' || node.type === 'ARROW') && visibleStrokes.length === 0) {
      this._renderStrokes(ctx, effectiveNode, path, [
        { type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.9, a: 1 }, weight: node.strokeWeight || 2 },
      ]);
    }

    ctx.restore();
  }

  _renderBackgroundBlur(ctx, path, w, h, bgBlur, totalScale) {
    if (!this.canvas || !this.canvas.width || !this.canvas.height || !('filter' in ctx)) return;
    if (typeof ctx.getTransform !== 'function') return;
    try {
      const m = ctx.getTransform();
      if (!m) return;
      const corners = [
        [0, 0],
        [w, 0],
        [w, h],
        [0, h],
      ];
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [cx, cy] of corners) {
        const px = m.a * cx + m.c * cy + m.e;
        const py = m.b * cx + m.d * cy + m.f;
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      const sx = Math.max(0, Math.floor(minX));
      const sy = Math.max(0, Math.floor(minY));
      const sw = Math.min(this.canvas.width - sx, Math.ceil(maxX - sx));
      const sh = Math.min(this.canvas.height - sy, Math.ceil(maxY - sy));
      if (sw > 0 && sh > 0) {
        ctx.save();
        ctx.clip(path);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.filter = `blur(${Math.max(1, (bgBlur.radius || 0) * Math.max(0.25, totalScale || 1))}px)`;
        ctx.drawImage(this.canvas, sx, sy, sw, sh, sx, sy, sw, sh);
        ctx.restore();
      }
    } catch {
      // Ignore on headless mock canvases
    }
  }

  _renderDropShadows(ctx, path, node, dropShadows, totalScale, visibleStrokes) {
    const w = Math.max(0, Number(node.width) || 0);
    const h = Math.max(0, Number(node.height) || 0);
    const isClosed = isVectorClosed(node);
    const safeScale = Math.max(0.05, totalScale || 1);

    for (const eff of dropShadows) {
      const c = eff.color || { r: 0, g: 0, b: 0, a: 0.25 };
      const ox = (eff.offset?.x ?? 0) * safeScale;
      const oy = (eff.offset?.y ?? 4) * safeScale;
      const blur = Math.max(0, (eff.radius ?? 8) * safeScale);
      const spread = Number(eff.spread) || 0;

      ctx.save();
      ctx.shadowColor = rgbaToCss(c);
      ctx.shadowOffsetX = ox;
      ctx.shadowOffsetY = oy;
      ctx.shadowBlur = blur;

      if (!isClosed) {
        const strokeW = visibleStrokes[0]?.weight ?? node.strokeWeight ?? 1;
        ctx.lineWidth = Math.max(0.5, strokeW + spread * 2);
        ctx.strokeStyle = rgbaToCss({ ...c, a: 1 });
        ctx.stroke(path);
        ctx.restore();
        continue;
      }

      if (typeof Path2D !== 'undefined' && !eff.showShadowBehindNode) {
        // Clip strictly OUTSIDE the shape so translucent/unfilled shapes never get opaque underpaint
        const extraWorld =
          (Math.abs(ox) + Math.abs(oy) + blur * 3) / safeScale + Math.abs(spread) + 400;
        const pad = Math.max(w, h, 400) + extraWorld;
        const outer = new Path2D();
        outer.rect(-pad, -pad, w + pad * 2, h + pad * 2);
        outer.addPath(path);
        ctx.clip(outer, 'evenodd');
      }

      ctx.fillStyle = '#000000';
      if (Math.abs(spread) > 1e-3 && ['RECTANGLE', 'FRAME', 'IMAGE', 'SECTION', 'ELLIPSE'].includes(node.type)) {
        const spreadPath = buildNodePath2D(node, -spread);
        ctx.fill(spreadPath || path);
      } else {
        ctx.fill(path);
        if (spread > 0) {
          ctx.lineWidth = spread * 2;
          ctx.lineJoin = 'round';
          ctx.strokeStyle = '#000000';
          ctx.stroke(path);
        }
      }

      ctx.restore();
    }
  }

  _renderInnerShadows(ctx, path, w, h, innerShadows, totalScale) {
    if (typeof Path2D === 'undefined') return;
    const pad = Math.max(w, h, 200) * 2;
    const outer = new Path2D();
    outer.rect(-pad, -pad, w + pad * 2, h + pad * 2);
    outer.addPath(path);

    for (const eff of innerShadows) {
      const c = eff.color || { r: 0, g: 0, b: 0, a: 0.25 };
      ctx.save();
      ctx.clip(path);
      ctx.shadowColor = rgbaToCss(c);
      ctx.shadowOffsetX = (eff.offset?.x ?? 0) * totalScale;
      ctx.shadowOffsetY = (eff.offset?.y ?? 2) * totalScale;
      ctx.shadowBlur = Math.max(0, (eff.radius ?? 4) * totalScale);
      ctx.fillStyle = '#000000';
      ctx.fill(outer, 'evenodd');
      ctx.restore();
    }
  }

  _renderImageNode(ctx, node, path, visibleFills, docRef) {
    const w = Math.max(0, Number(node.width) || 0);
    const h = Math.max(0, Number(node.height) || 0);
    const imageFill = visibleFills.find((f) => f.type === 'IMAGE');
    const url = resolveImageDataUrl(docRef, node) || resolveImageDataUrl(docRef, imageFill);

    const img = this._getOrLoadImage(url);
    ctx.save();
    if (path) ctx.clip(path);

    if (img) {
      this._drawCoverImage(ctx, img, 0, 0, w, h, node.scaleMode || imageFill?.scaleMode || 'FILL');
    } else {
      ctx.fillStyle = '#33363B';
      ctx.fillRect(0, 0, w, h);
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(w, h);
      ctx.moveTo(w, 0);
      ctx.lineTo(0, h);
      ctx.stroke();
    }

    for (const fill of visibleFills) {
      if (fill.type === 'IMAGE') continue;
      const style = createFillStyle(ctx, fill, w, h);
      if (style && path) {
        ctx.fillStyle = style;
        ctx.fill(path);
      }
    }
    ctx.restore();
  }

  _drawCoverImage(ctx, img, x, y, w, h, scaleMode = 'FILL') {
    if (w <= 0 || h <= 0) return;
    const iw = img.naturalWidth || img.width || 1;
    const ih = img.naturalHeight || img.height || 1;
    if (scaleMode === 'STRETCH') {
      ctx.drawImage(img, x, y, w, h);
      return;
    }
    const imgRatio = iw / ih;
    const boxRatio = w / h;
    let sx = 0;
    let sy = 0;
    let sw = iw;
    let sh = ih;
    if (scaleMode === 'FIT') {
      let dw = w;
      let dh = h;
      let dx = x;
      let dy = y;
      if (imgRatio > boxRatio) {
        dh = w / imgRatio;
        dy = y + (h - dh) / 2;
      } else {
        dw = h * imgRatio;
        dx = x + (w - dw) / 2;
      }
      ctx.drawImage(img, dx, dy, dw, dh);
      return;
    }
    if (imgRatio > boxRatio) {
      sw = ih * boxRatio;
      sx = (iw - sw) / 2;
    } else {
      sh = iw / boxRatio;
      sy = (ih - sh) / 2;
    }
    ctx.drawImage(img, sx, sy, sw, sh, x, y, w, h);
  }

  _renderTextNode(ctx, node, visibleFills, dropShadows, totalScale) {
    const w = Math.max(0, Number(node.width) || 0);
    const h = Math.max(0, Number(node.height) || 0);
    const fontSize = Math.max(1, Number(node.fontSize) || 14);
    const fontWeight = node.fontWeight || 400;
    const fontFamily = formatCssFontFamily(node.fontFamily);
    const fontStyle = node.fontStyle === 'italic' ? 'italic ' : '';

    ctx.save();
    ctx.font = `${fontStyle}${fontWeight} ${fontSize}px ${fontFamily}`;
    ctx.textBaseline = 'alphabetic';

    const letterSpacing = resolveLetterSpacingPx(node, fontSize);
    const lineHeight = resolveLineHeightPx(node, fontSize);
    const lines = wrapTextLines(ctx, node.characters ?? '', w, letterSpacing);

    const alignH = node.textAlignHorizontal || 'LEFT';
    const alignV = node.textAlignVertical || 'TOP';
    const totalTextH = lines.length * lineHeight;
    let startY = fontSize * 0.85;
    if (alignV === 'CENTER') {
      startY += Math.max(0, (h - totalTextH) / 2);
    } else if (alignV === 'BOTTOM') {
      startY += Math.max(0, h - totalTextH);
    }

    const fill = visibleFills[0] || { type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } };
    const fillStyle = createFillStyle(ctx, fill, w, h) || '#FFFFFF';
    ctx.fillStyle = fillStyle;

    if (dropShadows.length > 0) {
      const eff = dropShadows[0];
      ctx.shadowColor = rgbaToCss(eff.color || { r: 0, g: 0, b: 0, a: 0.3 });
      ctx.shadowOffsetX = (eff.offset?.x ?? 0) * totalScale;
      ctx.shadowOffsetY = (eff.offset?.y ?? 2) * totalScale;
      ctx.shadowBlur = (eff.radius ?? 4) * totalScale;
    }

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineW = measureTextWithSpacing(ctx, line, letterSpacing);
      let lx = 0;
      if (alignH === 'CENTER') lx = (w - lineW) / 2;
      else if (alignH === 'RIGHT') lx = w - lineW;
      const ly = startY + i * lineHeight;

      if (alignH === 'JUSTIFIED' && i < lines.length - 1 && line.includes(' ')) {
        const words = line.trim().split(/\s+/);
        if (words.length > 1) {
          const wordsW = words.reduce((acc, wd) => acc + measureTextWithSpacing(ctx, wd, letterSpacing), 0);
          const extraSpace = Math.max(0, w - wordsW) / (words.length - 1);
          let jx = 0;
          for (const wd of words) {
            if (Math.abs(letterSpacing) < 0.05) {
              ctx.fillText(wd, jx, ly);
            } else {
              let cx = jx;
              for (const ch of wd) {
                ctx.fillText(ch, cx, ly);
                cx += ctx.measureText(ch).width + letterSpacing;
              }
            }
            jx += measureTextWithSpacing(ctx, wd, letterSpacing) + extraSpace;
          }
          continue;
        }
      }
      if (Math.abs(letterSpacing) < 0.05) {
        ctx.fillText(line, lx, ly);
      } else {
        let cx = lx;
        for (const ch of line) {
          ctx.fillText(ch, cx, ly);
          cx += ctx.measureText(ch).width + letterSpacing;
        }
      }

      if (node.textDecoration === 'UNDERLINE' || node.textDecoration === 'STRIKETHROUGH') {
        const decY =
          node.textDecoration === 'UNDERLINE' ? ly + fontSize * 0.14 : ly - fontSize * 0.32;
        ctx.save();
        ctx.strokeStyle = fillStyle;
        ctx.lineWidth = Math.max(1, fontSize / 14);
        ctx.beginPath();
        ctx.moveTo(lx, decY);
        ctx.lineTo(lx + lineW, decY);
        ctx.stroke();
        ctx.restore();
      }
    }

    ctx.restore();
  }

  _renderStrokes(ctx, node, path, visibleStrokes) {
    const w = Math.max(0, Number(node.width) || 0);
    const h = Math.max(0, Number(node.height) || 0);
    const cap = node.strokeCap === 'ROUND' ? 'round' : node.strokeCap === 'SQUARE' ? 'square' : 'butt';
    const join = node.strokeJoin === 'ROUND' ? 'round' : node.strokeJoin === 'BEVEL' ? 'bevel' : 'miter';

    for (const stroke of visibleStrokes) {
      const weight = Math.max(0.5, Number(stroke.weight ?? node.strokeWeight ?? 1));
      const align = stroke.align ?? node.strokeAlign ?? 'CENTER';
      const dash = Array.isArray(stroke.dashPattern) && stroke.dashPattern.length > 0
        ? stroke.dashPattern
        : Array.isArray(node.strokeDash) && node.strokeDash.length > 0
          ? node.strokeDash
          : Array.isArray(node.dashPattern)
            ? node.dashPattern
            : [];
      const style = createFillStyle(ctx, stroke, w, h);
      if (!style) continue;

      ctx.save();
      ctx.strokeStyle = style;
      ctx.fillStyle = style;
      ctx.lineCap = node.type === 'LINE' || node.type === 'ARROW' ? (node.strokeCap === 'NONE' ? 'butt' : 'round') : cap;
      ctx.lineJoin = join;
      if (dash.length > 0) ctx.setLineDash(dash);

      if (node.type === 'LINE' || node.type === 'ARROW') {
        const { x1, y1, x2, y2 } = getLineEndpoints(node);
        ctx.lineWidth = weight;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.stroke();

        const endCap = node.arrowEnd && node.arrowEnd !== 'NONE'
          ? (node.arrowEnd === true ? 'ARROW' : node.arrowEnd)
          : (node.type === 'ARROW' && node.arrowEnd !== 'NONE' && node.arrowEnd !== false ? 'TRIANGLE' : 'NONE');
        const startCap = node.arrowStart && node.arrowStart !== 'NONE'
          ? (node.arrowStart === true ? 'ARROW' : node.arrowStart)
          : 'NONE';

        if (endCap !== 'NONE' || startCap !== 'NONE') {
          const angle = Math.atan2(y2 - y1, x2 - x1);
          const headLen = Math.max(8, weight * 4.0);
          ctx.setLineDash([]);
          if (endCap !== 'NONE') {
            this._drawArrowHead(ctx, x2, y2, angle, headLen, weight, endCap);
          }
          if (startCap !== 'NONE') {
            this._drawArrowHead(ctx, x1, y1, angle + Math.PI, headLen, weight, startCap);
          }
        }
        ctx.restore();
        continue;
      }

      if (!path) {
        ctx.restore();
        continue;
      }

      if (align === 'INSIDE' && isVectorClosed(node)) {
        if (node.type === 'RECTANGLE' || node.type === 'FRAME' || node.type === 'IMAGE' || node.type === 'SECTION') {
          const inset = Math.min(weight / 2, w / 2, h / 2);
          const insetPath = buildNodePath2D(node, inset);
          ctx.lineWidth = weight;
          ctx.stroke(insetPath || path);
        } else {
          ctx.clip(path);
          ctx.lineWidth = weight * 2;
          ctx.stroke(path);
        }
      } else if (align === 'OUTSIDE' && isVectorClosed(node) && typeof Path2D !== 'undefined') {
        if (node.type === 'RECTANGLE' || node.type === 'FRAME' || node.type === 'IMAGE' || node.type === 'SECTION') {
          const outsetPath = buildNodePath2D(node, -weight / 2);
          ctx.lineWidth = weight;
          ctx.stroke(outsetPath || path);
        } else {
          const pad = Math.max(w, h, 200) * 2 + weight * 4;
          const outer = new Path2D();
          outer.rect(-pad, -pad, w + pad * 2, h + pad * 2);
          outer.addPath(path);
          ctx.clip(outer, 'evenodd');
          ctx.lineWidth = weight * 2;
          ctx.stroke(path);
        }
      } else {
        ctx.lineWidth = weight;
        ctx.stroke(path);
      }

      ctx.restore();
    }
  }

  _drawArrowHead(ctx, tipX, tipY, angle, headLen, weight, capType = 'ARROW') {
    const spread = Math.PI / 6;
    ctx.lineWidth = weight;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (capType === 'CIRCLE') {
      ctx.beginPath();
      ctx.arc(tipX, tipY, Math.max(3, headLen * 0.35), 0, Math.PI * 2);
      ctx.fill();
      return;
    }
    if (capType === 'DIAMOND') {
      const r = Math.max(4, headLen * 0.45);
      ctx.beginPath();
      ctx.moveTo(tipX + r * Math.cos(angle), tipY + r * Math.sin(angle));
      ctx.lineTo(tipX + r * Math.cos(angle + Math.PI / 2), tipY + r * Math.sin(angle + Math.PI / 2));
      ctx.lineTo(tipX - r * Math.cos(angle), tipY - r * Math.sin(angle));
      ctx.lineTo(tipX + r * Math.cos(angle - Math.PI / 2), tipY + r * Math.sin(angle - Math.PI / 2));
      ctx.closePath();
      ctx.fill();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(tipX - headLen * Math.cos(angle - spread), tipY - headLen * Math.sin(angle - spread));
    ctx.lineTo(tipX, tipY);
    ctx.lineTo(tipX - headLen * Math.cos(angle + spread), tipY - headLen * Math.sin(angle + spread));
    if (capType === 'TRIANGLE') {
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.stroke();
    }
  }

  _renderContainerBadges(ctx, page, viewport, selectedIds, hoveredId, theme) {
    if (!Array.isArray(page.children)) return;
    ctx.save();
    ctx.font = `500 11px ${DEFAULT_FONT_FAMILY}`;
    ctx.textBaseline = 'bottom';

    for (const node of page.children) {
      if (!node || node.visible === false) continue;
      if (node.type !== 'FRAME' && node.type !== 'SECTION') continue;
      const scr = worldToScreen(node.x, node.y, viewport);
      const isHighlighted = selectedIds.has(node.id) || hoveredId === node.id;

      if (node.type === 'SECTION') {
        const label = node.name || 'Section';
        const metrics = ctx.measureText(label);
        const pillW = Math.min(200, metrics.width + 14);
        const pillH = 20;
        const px = scr.x;
        const py = scr.y - pillH - 4;
        ctx.fillStyle = isHighlighted ? ACCENT_COLOR : theme === 'light' ? '#E2E4E9' : '#2A2F3A';
        ctx.beginPath();
        traceRoundedRect(ctx, px, py, pillW, pillH, [4, 4, 4, 4]);
        ctx.fill();
        ctx.fillStyle = isHighlighted ? '#FFFFFF' : theme === 'light' ? '#16181D' : '#E5E7EB';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, px + 7, py + pillH / 2, pillW - 14);
        ctx.textBaseline = 'bottom';
      } else {
        const label = node.name || 'Frame';
        const maxW = Math.max(40, (node.width || 100) * viewport.zoom);
        ctx.fillStyle = isHighlighted
          ? theme === 'light'
            ? ACCENT_COLOR
            : ACCENT_LIGHT
          : theme === 'light'
            ? '#6B7280'
            : '#8E95A5';
        ctx.fillText(label, scr.x, scr.y - 5, maxW);
      }
    }

    ctx.restore();
  }

  _renderSelectionAndHover(ctx, page, viewport, selectedIds, hoveredId, tool) {
    if (hoveredId && !selectedIds.has(hoveredId)) {
      const hBounds = getNodeWorldBounds(page, hoveredId);
      if (hBounds) {
        this._drawOrientedBox(ctx, hBounds, viewport, ACCENT_COLOR, 1.5);
      }
    }

    const selArray = Array.from(selectedIds).filter((id) => findNodeById(page, id));
    if (selArray.length === 0) return;

    if (selArray.length > 1) {
      for (const id of selArray) {
        const b = getNodeWorldBounds(page, id);
        if (b) {
          this._drawOrientedBox(ctx, b, viewport, ACCENT_RGBA(0.55), 1);
        }
      }
    }

    let boxBounds;
    let rotation = 0;
    let singleNode = null;

    if (selArray.length === 1) {
      const found = findNodeById(page, selArray[0]);
      singleNode = found?.node || null;
      boxBounds = getNodeWorldBounds(page, selArray[0]);
      rotation = boxBounds?.rotation ?? singleNode?.rotation ?? 0;
    } else {
      boxBounds = getSelectionBounds(page, selArray);
    }

    if (!boxBounds) return;

    this._drawOrientedBox(ctx, boxBounds, viewport, ACCENT_COLOR, 1.25);

    const { corners, handles } = getSelectionHandles(boxBounds, rotation);
    const handleSize = 8;
    ctx.save();
    const handleKeys =
      singleNode && (singleNode.type === 'LINE' || singleNode.type === 'ARROW') && Math.abs(boxBounds.height) < 1e-3
        ? ['w', 'e']
        : ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    for (const key of handleKeys) {
      const pt = worldToScreen(handles[key].x, handles[key].y, viewport);
      ctx.save();
      ctx.translate(pt.x, pt.y);
      if (rotation !== 0) ctx.rotate((rotation * Math.PI) / 180);
      ctx.fillStyle = '#FFFFFF';
      ctx.strokeStyle = ACCENT_COLOR;
      ctx.lineWidth = 1.5;
      ctx.fillRect(-handleSize / 2, -handleSize / 2, handleSize, handleSize);
      ctx.strokeRect(-handleSize / 2, -handleSize / 2, handleSize, handleSize);
      ctx.restore();
    }

    if (singleNode && singleNode.type === 'RECTANGLE' && tool !== 'SCALE') {
      const crHandles = getCornerRadiusHandlePositions(singleNode, boxBounds, viewport.zoom);
      for (const ch of crHandles) {
        const sp = worldToScreen(ch.x, ch.y, viewport);
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = '#FFFFFF';
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = ACCENT_COLOR;
        ctx.stroke();
      }
    }

    let maxScreenY = -Infinity;
    let sumScreenX = 0;
    for (const c of corners) {
      const sc = worldToScreen(c.x, c.y, viewport);
      sumScreenX += sc.x;
      if (sc.y > maxScreenY) maxScreenY = sc.y;
    }
    const pillText = `${Math.round(boxBounds.width)} × ${Math.round(boxBounds.height)}`;
    ctx.font = `600 10.5px ${DEFAULT_FONT_FAMILY}`;
    const textW = ctx.measureText(pillText).width;
    const pillW = textW + 12;
    const pillH = 18;
    const pillX = sumScreenX / corners.length - pillW / 2;
    const pillY = maxScreenY + 10;

    ctx.fillStyle = ACCENT_COLOR;
    ctx.beginPath();
    traceRoundedRect(ctx, pillX, pillY, pillW, pillH, [3, 3, 3, 3]);
    ctx.fill();

    ctx.fillStyle = '#FFFFFF';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(pillText, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
    ctx.restore();
  }

  _drawOrientedBox(ctx, bounds, viewport, color, lineWidth) {
    const { corners } = getSelectionHandles(bounds, bounds.rotation || 0);
    const sc = corners.map((c) => worldToScreen(c.x, c.y, viewport));
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    ctx.moveTo(sc[0].x, sc[0].y);
    ctx.lineTo(sc[1].x, sc[1].y);
    ctx.lineTo(sc[2].x, sc[2].y);
    ctx.lineTo(sc[3].x, sc[3].y);
    ctx.closePath();
    ctx.stroke();
    ctx.restore();
  }

  _renderMarquee(ctx, rect, viewport) {
    const p1 = worldToScreen(rect.x, rect.y, viewport);
    const p2 = worldToScreen(rect.x + rect.width, rect.y + rect.height, viewport);
    const x = Math.min(p1.x, p2.x);
    const y = Math.min(p1.y, p2.y);
    const w = Math.abs(p2.x - p1.x);
    const h = Math.abs(p2.y - p1.y);
    ctx.save();
    ctx.fillStyle = ACCENT_RGBA(0.12);
    ctx.strokeStyle = ACCENT_COLOR;
    ctx.lineWidth = 1;
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w), Math.round(h));
    ctx.restore();
  }

  _renderSnapGuides(ctx, guides, viewport) {
    ctx.save();
    ctx.strokeStyle = SNAP_RED;
    ctx.fillStyle = SNAP_RED;
    ctx.lineWidth = 1;

    for (const g of guides) {
      if (g.axis === 'x') {
        const s1 = worldToScreen(g.value, g.start, viewport);
        const s2 = worldToScreen(g.value, g.end, viewport);
        const sx = Math.round(s1.x) + 0.5;
        ctx.beginPath();
        ctx.moveTo(sx, s1.y);
        ctx.lineTo(sx, s2.y);
        ctx.stroke();
      } else {
        const s1 = worldToScreen(g.start, g.value, viewport);
        const s2 = worldToScreen(g.end, g.value, viewport);
        const sy = Math.round(s1.y) + 0.5;
        ctx.beginPath();
        ctx.moveTo(s1.x, sy);
        ctx.lineTo(s2.x, sy);
        ctx.stroke();
      }

      if (Array.isArray(g.points)) {
        for (const pt of g.points) {
          const sp = worldToScreen(pt.x, pt.y, viewport);
          ctx.beginPath();
          ctx.moveTo(sp.x - 3, sp.y - 3);
          ctx.lineTo(sp.x + 3, sp.y + 3);
          ctx.moveTo(sp.x + 3, sp.y - 3);
          ctx.lineTo(sp.x - 3, sp.y + 3);
          ctx.stroke();
        }
      }

      if (Number.isFinite(g.distance) && g.distance > 0) {
        const midWorld =
          g.axis === 'x'
            ? { x: g.value + 16 / viewport.zoom, y: (g.start + g.end) / 2 }
            : { x: (g.start + g.end) / 2, y: g.value - 12 / viewport.zoom };
        const mp = worldToScreen(midWorld.x, midWorld.y, viewport);
        const label = `${Math.round(g.distance)}`;
        ctx.font = `600 10px ${DEFAULT_FONT_FAMILY}`;
        const tw = ctx.measureText(label).width + 8;
        ctx.fillStyle = SNAP_RED;
        ctx.beginPath();
        traceRoundedRect(ctx, mp.x - tw / 2, mp.y - 8, tw, 16, [3, 3, 3, 3]);
        ctx.fill();
        ctx.fillStyle = '#FFFFFF';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, mp.x, mp.y);
      }
    }

    ctx.restore();
  }

  _renderPenDraft(ctx, penDraft, cursorWorld, viewport) {
    const pts = penDraft.points;
    if (!pts || pts.length === 0) return;

    ctx.save();
    ctx.strokeStyle = ACCENT_COLOR;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    const s0 = worldToScreen(pts[0].x, pts[0].y, viewport);
    ctx.moveTo(s0.x, s0.y);
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const c1 = worldToScreen(
        a.x + (a.handleOut?.x || 0),
        a.y + (a.handleOut?.y || 0),
        viewport
      );
      const c2 = worldToScreen(
        b.x + (b.handleIn?.x || 0),
        b.y + (b.handleIn?.y || 0),
        viewport
      );
      const sb = worldToScreen(b.x, b.y, viewport);
      if (a.handleOut || b.handleIn) {
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, sb.x, sb.y);
      } else {
        ctx.lineTo(sb.x, sb.y);
      }
    }
    ctx.stroke();

    if (cursorWorld && !penDraft.isDraggingHandle) {
      const last = pts[pts.length - 1];
      const sc = worldToScreen(cursorWorld.x, cursorWorld.y, viewport);
      const sl = worldToScreen(last.x, last.y, viewport);
      ctx.save();
      ctx.strokeStyle = ACCENT_RGBA(0.7);
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(sl.x, sl.y);
      if (last.handleOut) {
        const c1 = worldToScreen(last.x + last.handleOut.x, last.y + last.handleOut.y, viewport);
        ctx.quadraticCurveTo(c1.x, c1.y, sc.x, sc.y);
      } else {
        ctx.lineTo(sc.x, sc.y);
      }
      ctx.stroke();
      ctx.restore();
    }

    for (let i = 0; i < pts.length; i++) {
      const pt = pts[i];
      const sp = worldToScreen(pt.x, pt.y, viewport);

      if (pt.handleIn) {
        const hi = worldToScreen(pt.x + pt.handleIn.x, pt.y + pt.handleIn.y, viewport);
        ctx.strokeStyle = ACCENT_RGBA(0.75);
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y);
        ctx.lineTo(hi.x, hi.y);
        ctx.stroke();
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(hi.x, hi.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      if (pt.handleOut) {
        const ho = worldToScreen(pt.x + pt.handleOut.x, pt.y + pt.handleOut.y, viewport);
        ctx.strokeStyle = ACCENT_RGBA(0.75);
        ctx.beginPath();
        ctx.moveTo(sp.x, sp.y);
        ctx.lineTo(ho.x, ho.y);
        ctx.stroke();
        ctx.fillStyle = '#FFFFFF';
        ctx.beginPath();
        ctx.arc(ho.x, ho.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }

      const isCloseHover =
        i === 0 &&
        pts.length >= 2 &&
        cursorWorld &&
        Math.hypot(
          sp.x - worldToScreen(cursorWorld.x, cursorWorld.y, viewport).x,
          sp.y - worldToScreen(cursorWorld.x, cursorWorld.y, viewport).y
        ) < 10;

      ctx.fillStyle = i === 0 && isCloseHover ? ACCENT_COLOR : '#FFFFFF';
      ctx.strokeStyle = ACCENT_COLOR;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, isCloseHover ? 5.5 : 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    ctx.restore();
  }

  _renderComments(ctx, comments, pageId, viewport) {
    ctx.save();
    for (let i = 0; i < comments.length; i++) {
      const c = comments[i];
      if (!c) continue;
      if (c.pageId && pageId && c.pageId !== pageId) continue;

      const sp = worldToScreen(Number(c.x) || 0, Number(c.y) || 0, viewport);
      const r = 13;
      const isResolved = Boolean(c.resolved);

      ctx.save();
      ctx.translate(sp.x, sp.y);
      ctx.globalAlpha = isResolved ? 0.5 : 1;

      ctx.shadowColor = 'rgba(0,0,0,0.35)';
      ctx.shadowBlur = 6;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = isResolved ? '#6B7280' : '#FFFFFF';
      ctx.strokeStyle = isResolved ? '#4B5563' : ACCENT_COLOR;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(r, -r, r, Math.PI, Math.PI * 2.5, false);
      ctx.lineTo(0, 0);
      ctx.closePath();
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.stroke();

      const label = (c.author || String(i + 1)).slice(0, 1).toUpperCase();
      ctx.fillStyle = isResolved ? '#FFFFFF' : '#16181D';
      ctx.font = `700 11px ${DEFAULT_FONT_FAMILY}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, r, -r + 0.5);

      ctx.restore();
    }
    ctx.restore();
  }

  _renderRulers(ctx, cssWidth, cssHeight, viewport, page, selectedIds, cursorWorld, theme) {
    const isDark = theme === 'dark';
    const bg = isDark ? '#1F222A' : '#FFFFFF';
    const border = isDark ? '#2E3440' : '#E2E4E9';
    const tickColor = isDark ? '#4B5563' : '#B5B8C0';
    const textColor = isDark ? '#8E95A5' : '#6B7280';

    ctx.save();
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, cssWidth, RULER_SIZE);
    ctx.fillRect(0, RULER_SIZE, RULER_SIZE, cssHeight - RULER_SIZE);

    const selBounds = page && selectedIds.size > 0 ? getSelectionBounds(page, Array.from(selectedIds)) : null;
    if (selBounds) {
      const sMin = worldToScreen(selBounds.x, selBounds.y, viewport);
      const sMax = worldToScreen(selBounds.x + selBounds.width, selBounds.y + selBounds.height, viewport);

      ctx.fillStyle = ACCENT_RGBA(0.22);
      const rx = Math.max(RULER_SIZE, sMin.x);
      const rxEnd = Math.min(cssWidth, sMax.x);
      if (rxEnd > rx) ctx.fillRect(rx, 0, rxEnd - rx, RULER_SIZE);

      const ry = Math.max(RULER_SIZE, sMin.y);
      const ryEnd = Math.min(cssHeight, sMax.y);
      if (ryEnd > ry) ctx.fillRect(0, ry, RULER_SIZE, ryEnd - ry);
    }

    const step = chooseNiceRulerStep(viewport.zoom);
    const subStep = step / 5;
    const startWorld = screenToWorld(RULER_SIZE, RULER_SIZE, viewport);
    const endWorld = screenToWorld(cssWidth, cssHeight, viewport);

    ctx.font = `500 9px ${DEFAULT_FONT_FAMILY}`;
    ctx.fillStyle = textColor;
    ctx.strokeStyle = tickColor;
    ctx.lineWidth = 1;

    const minTickX = Math.floor(startWorld.x / subStep) * subStep;
    const maxTickX = Math.ceil(endWorld.x / subStep) * subStep;
    ctx.beginPath();
    for (let wx = minTickX; wx <= maxTickX; wx += subStep) {
      const sx = Math.round(wx * viewport.zoom + viewport.x) + 0.5;
      if (sx < RULER_SIZE) continue;
      const isMajor = Math.abs(Math.round(wx / step) * step - wx) < 1e-4;
      ctx.moveTo(sx, isMajor ? 0 : RULER_SIZE - 5);
      ctx.lineTo(sx, RULER_SIZE);
      if (isMajor) {
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(String(Math.round(wx)), sx + 3, 2);
      }
    }

    const minTickY = Math.floor(startWorld.y / subStep) * subStep;
    const maxTickY = Math.ceil(endWorld.y / subStep) * subStep;
    for (let wy = minTickY; wy <= maxTickY; wy += subStep) {
      const sy = Math.round(wy * viewport.zoom + viewport.y) + 0.5;
      if (sy < RULER_SIZE) continue;
      const isMajor = Math.abs(Math.round(wy / step) * step - wy) < 1e-4;
      ctx.moveTo(isMajor ? 0 : RULER_SIZE - 5, sy);
      ctx.lineTo(RULER_SIZE, sy);
      if (isMajor) {
        ctx.save();
        ctx.translate(10, sy + 3);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = 'right';
        ctx.textBaseline = 'bottom';
        ctx.fillText(String(Math.round(wy)), 0, 0);
        ctx.restore();
      }
    }
    ctx.stroke();

    if (cursorWorld) {
      const cs = worldToScreen(cursorWorld.x, cursorWorld.y, viewport);
      ctx.strokeStyle = ACCENT_COLOR;
      ctx.beginPath();
      if (cs.x >= RULER_SIZE) {
        ctx.moveTo(cs.x, 0);
        ctx.lineTo(cs.x, RULER_SIZE);
      }
      if (cs.y >= RULER_SIZE) {
        ctx.moveTo(0, cs.y);
        ctx.lineTo(RULER_SIZE, cs.y);
      }
      ctx.stroke();
    }

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, RULER_SIZE, RULER_SIZE);
    ctx.strokeStyle = border;
    ctx.beginPath();
    ctx.moveTo(0, RULER_SIZE + 0.5);
    ctx.lineTo(cssWidth, RULER_SIZE + 0.5);
    ctx.moveTo(RULER_SIZE + 0.5, 0);
    ctx.lineTo(RULER_SIZE + 0.5, cssHeight);
    ctx.stroke();

    ctx.restore();
  }
}

function createExportCanvas(pixelW, pixelH, options = {}) {
  if (typeof options.createCanvas === 'function') {
    return options.createCanvas(pixelW, pixelH);
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const c = document.createElement('canvas');
    c.width = pixelW;
    c.height = pixelH;
    return c;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    return new OffscreenCanvas(pixelW, pixelH);
  }
  return null;
}

/**
 * Compute export bounding box including strokes, arrowheads, and drop shadows.
 * Handles flat 0-height or 0-width lines safely (never returning 0 width/height).
 */
export function computeExportBounds(page, targetIds) {
  if (!page || !Array.isArray(targetIds) || targetIds.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;

  const includeSubtree = (node, clippedByAncestor) => {
    if (!node || node.visible === false) return;
    const t = getNodeWorldTransform(page, node.id);
    if (!t) return;

    let left = t.aabb.x;
    let top = t.aabb.y;
    let right = t.aabb.x + t.aabb.width;
    let bottom = t.aabb.y + t.aabb.height;

    const strokes = Array.isArray(node.strokes) ? node.strokes.filter((s) => s && s.visible !== false) : [];
    const fallbackStrokeW = node.type === 'LINE' || node.type === 'ARROW' ? Math.max(1, node.strokeWeight || 2) : 0;
    let pad = 0;

    if (strokes.length > 0) {
      for (const s of strokes) {
        const w = Math.max(0.5, Number(s.weight ?? node.strokeWeight ?? 1));
        const align = s.align ?? node.strokeAlign ?? 'CENTER';
        const bleed = align === 'OUTSIDE' ? w : align === 'INSIDE' ? 0 : w / 2;
        if (bleed > pad) pad = bleed;
        if (node.type === 'LINE' || node.type === 'ARROW') {
          const hasCap =
            (node.arrowEnd && node.arrowEnd !== 'NONE') ||
            (node.arrowStart && node.arrowStart !== 'NONE') ||
            node.type === 'ARROW';
          if (hasCap) pad = Math.max(pad, Math.max(8, w * 4.2));
        }
      }
    } else if (fallbackStrokeW > 0) {
      pad = Math.max(pad, fallbackStrokeW / 2);
      if (node.type === 'ARROW') pad = Math.max(pad, Math.max(8, fallbackStrokeW * 4.2));
    }

    left -= pad;
    top -= pad;
    right += pad;
    bottom += pad;

    const effects = Array.isArray(node.effects) ? node.effects.filter((e) => e && e.visible !== false) : [];
    let sLeft = left;
    let sTop = top;
    let sRight = right;
    let sBottom = bottom;

    for (const eff of effects) {
      if (eff.type !== 'DROP_SHADOW') continue;
      const ox = Number(eff.offset?.x) || 0;
      const oy = Number(eff.offset?.y ?? 4);
      const r = Math.max(0, Number(eff.radius) || 0) * 2 + Math.max(0, Number(eff.spread) || 0);
      sLeft = Math.min(sLeft, left + ox - r);
      sTop = Math.min(sTop, top + oy - r);
      sRight = Math.max(sRight, right + ox + r);
      sBottom = Math.max(sBottom, bottom + oy + r);
    }

    if (!clippedByAncestor) {
      minX = Math.min(minX, sLeft);
      minY = Math.min(minY, sTop);
      maxX = Math.max(maxX, sRight);
      maxY = Math.max(maxY, sBottom);
    }
    count += 1;

    const clips = node.type === 'FRAME' ? node.clipsContent !== false : Boolean(node.clipsContent);
    if (!clips && Array.isArray(node.children)) {
      for (const child of node.children) {
        includeSubtree(child, clippedByAncestor);
      }
    }
  };

  for (const id of targetIds) {
    const found = findNodeById(page, id);
    if (found?.node) {
      includeSubtree(found.node, false);
    }
  }

  if (count === 0 || !Number.isFinite(minX)) return null;
  if (maxX - minX < 1) {
    const midX = (minX + maxX) / 2;
    minX = midX - 0.5;
    maxX = midX + 0.5;
  }
  if (maxY - minY < 1) {
    const midY = (minY + maxY) / 2;
    minY = midY - 0.5;
    maxY = midY + 0.5;
  }

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
  };
}

function collectImageUrlsForTargets(page, targetSet, docRef, urls) {
  const walk = (node, insideTarget) => {
    if (!node || node.visible === false) return;
    const isTarget = insideTarget || !targetSet || targetSet.has(node.id);
    if (isTarget) {
      const nodeUrl = resolveImageDataUrl(docRef, node);
      if (nodeUrl) urls.add(nodeUrl);
      if (Array.isArray(node.fills)) {
        for (const f of node.fills) {
          if (f && f.type === 'IMAGE' && f.visible !== false) {
            const fu = resolveImageDataUrl(docRef, f);
            if (fu) urls.add(fu);
          }
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const c of node.children) walk(c, isTarget);
    }
  };
  for (const c of page?.children || []) walk(c, false);
}

function preloadImageUrl(url, targetMap = null, timeoutMs = 3000) {
  if (!url || typeof Image === 'undefined') return Promise.resolve();
  const cached = targetMap?.get(url) || lruCacheGet(url);
  if (cached && (cached.status === 'loaded' || cached.status === 'error')) {
    if (targetMap && !targetMap.has(url)) targetMap.set(url, cached);
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    const timer = setTimeout(done, timeoutMs);
    const entry = cached || { img: new Image(), status: 'loading' };
    if (targetMap) {
      targetMap.set(url, entry);
    } else if (!cached) {
      lruCacheSet(url, entry);
    }

    const prevOnLoad = entry.img.onload;
    const prevOnError = entry.img.onerror;
    entry.img.onload = () => {
      clearTimeout(timer);
      entry.status = 'loaded';
      if (typeof prevOnLoad === 'function') prevOnLoad();
      done();
    };
    entry.img.onerror = () => {
      clearTimeout(timer);
      entry.status = 'error';
      if (typeof prevOnError === 'function') prevOnError();
      done();
    };
    if (!entry.img.src) {
      entry.img.src = url;
    }
    if (entry.img.complete) {
      clearTimeout(timer);
      entry.status = (entry.img.naturalWidth > 0 || entry.img.width > 0) ? 'loaded' : 'error';
      done();
    } else if (typeof entry.img.decode === 'function') {
      entry.img.decode().then(() => {
        clearTimeout(timer);
        entry.status = 'loaded';
        done();
      }).catch(() => {});
    }
  });
}

/**
 * Export specified nodeIds (or entire page if empty) to a PNG Data URL at given scale.
 * Automatically rescales proportionally if dimensions would exceed MAX_EXPORT_DIMENSION (8192px).
 */
export function exportNodesToPngDataUrl(page, nodeIds = [], scale = 2, options = {}) {
  if (!page || !Array.isArray(page.children)) return null;
  const targetIds = Array.isArray(nodeIds) && nodeIds.length > 0
    ? nodeIds
    : page.children.filter((n) => n && n.visible !== false).map((n) => n.id);
  if (targetIds.length === 0) return null;

  const bounds = computeExportBounds(page, targetIds);
  if (!bounds || bounds.width <= 0 || bounds.height <= 0) return null;

  const requestedScale = Math.max(0.25, Math.min(8, Number(scale) || 2));
  const maxBoundSide = Math.max(bounds.width, bounds.height, 1);
  const effectiveScale = Math.min(requestedScale, MAX_EXPORT_DIMENSION / maxBoundSide);
  const pixelW = Math.max(1, Math.ceil(bounds.width * effectiveScale));
  const pixelH = Math.max(1, Math.ceil(bounds.height * effectiveScale));

  const canvas = createExportCanvas(pixelW, pixelH, options);
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const renderer = new CanvasRenderer(canvas, { imageMap: options.imageMap || null });
  const selectedSet = new Set(targetIds);
  const docRef = options.document || { images: options.images || {} };

  ctx.save();
  ctx.scale(effectiveScale, effectiveScale);
  ctx.translate(-bounds.x, -bounds.y);

  const renderTargetSubtree = (node, layoutOverride) => {
    if (!node || node.visible === false) return;
    if (selectedSet.has(node.id)) {
      renderer._renderNode(ctx, node, layoutOverride, { page, document: docRef }, 0, effectiveScale, docRef);
      return;
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      const x = layoutOverride ? layoutOverride.x : Number(node.x) || 0;
      const y = layoutOverride ? layoutOverride.y : Number(node.y) || 0;
      const w = layoutOverride ? layoutOverride.width : Number(node.width) || 0;
      const h = layoutOverride ? layoutOverride.height : Number(node.height) || 0;
      const rot = Number(node.rotation) || 0;
      const autoMap = node.type === 'FRAME' ? computeAutoLayoutOffsets(node) : null;

      ctx.save();
      ctx.translate(x, y);
      if (rot !== 0 || node.flipX || node.flipY) {
        ctx.translate(w / 2, h / 2);
        if (rot !== 0) ctx.rotate((rot * Math.PI) / 180);
        if (node.flipX || node.flipY) ctx.scale(node.flipX ? -1 : 1, node.flipY ? -1 : 1);
        ctx.translate(-w / 2, -h / 2);
      }
      for (const child of node.children) {
        renderTargetSubtree(child, autoMap?.get(child.id) || null);
      }
      ctx.restore();
    }
  };

  for (const child of page.children) {
    renderTargetSubtree(child, null);
  }
  ctx.restore();

  if (typeof canvas.toDataURL === 'function') {
    return canvas.toDataURL('image/png');
  }
  return null;
}

/**
 * Async PNG export that awaits decoding of all referenced images before rendering.
 */
export async function exportNodesToPngDataUrlAsync(page, nodeIds = [], scale = 2, options = {}) {
  if (!page || !Array.isArray(page.children)) return null;
  const targetIds = Array.isArray(nodeIds) && nodeIds.length > 0
    ? nodeIds
    : page.children.filter((n) => n && n.visible !== false).map((n) => n.id);
  if (targetIds.length === 0) return null;

  const docRef = options.document || { images: options.images || {} };
  const urls = new Set();
  collectImageUrlsForTargets(page, new Set(targetIds), docRef, urls);
  const exportImageMap = new Map();
  if (urls.size > 0) {
    await Promise.all(Array.from(urls, (u) => preloadImageUrl(u, exportImageMap)));
  }

  return exportNodesToPngDataUrl(page, targetIds, scale, {
    ...options,
    imageMap: exportImageMap,
  });
}

/**
 * Async thumbnail renderer that awaits decoding of all referenced images before snapshotting.
 */
export async function renderThumbnailDataUrlAsync(page, width = 320, height = 200, options = {}) {
  if (!page) return null;
  const docRef = options.document || { images: options.images || {} };
  const urls = new Set();
  collectImageUrlsForTargets(page, null, docRef, urls);
  const exportImageMap = new Map();
  if (urls.size > 0) {
    await Promise.all(Array.from(urls, (u) => preloadImageUrl(u, exportImageMap)));
  }
  return renderThumbnailDataUrl(page, width, height, {
    ...options,
    imageMap: exportImageMap,
  });
}

/**
 * Render a clean fitted thumbnail PNG Data URL for Workspace Home file cards.
 */
export function renderThumbnailDataUrl(page, width = 320, height = 200, options = {}) {
  if (!page) return null;
  const w = Math.max(32, Math.round(Number(width) || 320));
  const h = Math.max(32, Math.round(Number(height) || 200));

  const canvas = createExportCanvas(w, h, options);
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const renderer = new CanvasRenderer(canvas, { imageMap: options.imageMap || null });
  const theme = options.theme === 'light' ? 'light' : 'dark';
  const docRef = options.document || { images: options.images || {} };
  ctx.fillStyle = renderer._resolveBackgroundColor(page, theme);
  ctx.fillRect(0, 0, w, h);

  const visibleTop = (page.children || []).filter((n) => n && n.visible !== false).map((n) => n.id);
  if (visibleTop.length > 0) {
    const bounds = computeExportBounds(page, visibleTop);
    if (bounds && bounds.width > 0 && bounds.height > 0) {
      const padX = 20;
      const padTop = 22;
      const padBottom = 18;
      const availW = Math.max(8, w - padX * 2);
      const availH = Math.max(8, h - padTop - padBottom);
      const scale = Math.min(availW / bounds.width, availH / bounds.height);
      const tx = w / 2 - (bounds.x + bounds.width / 2) * scale;
      const ty = padTop + availH / 2 - (bounds.y + bounds.height / 2) * scale;

      ctx.save();
      ctx.translate(tx, ty);
      ctx.scale(scale, scale);
      for (const child of page.children) {
        renderer._renderNode(ctx, child, null, { page, document: docRef }, 0, scale, docRef);
      }
      ctx.restore();
    }
  }

  if (typeof canvas.toDataURL === 'function') {
    return canvas.toDataURL('image/png');
  }
  return null;
}
