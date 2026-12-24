/**
 * Canonical Figma-compatible Document, Page, and Node schema + geometry helpers.
 * Zero external dependencies; works identically in Node.js and browser ES modules.
 */

export const NODE_TYPES = Object.freeze([
  'FRAME',
  'GROUP',
  'RECTANGLE',
  'ELLIPSE',
  'LINE',
  'ARROW',
  'POLYGON',
  'STAR',
  'VECTOR',
  'TEXT',
  'IMAGE',
  'SECTION',
]);

export const BLEND_MODES = Object.freeze([
  'NORMAL',
  'MULTIPLY',
  'SCREEN',
  'OVERLAY',
  'DARKEN',
  'LIGHTEN',
  'COLOR_DODGE',
  'COLOR_BURN',
  'SOFT_LIGHT',
  'HARD_LIGHT',
  'DIFFERENCE',
  'EXCLUSION',
]);

let idCounter = 0;

/**
 * Generates a URL-safe, filename-safe ID matching /^[a-zA-Z0-9_-]{1,128}$/.
 */
export function generateId(prefix = 'node') {
  const safePrefix =
    String(prefix || 'node')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 32) || 'node';
  idCounter = (idCounter + 1) % 1000000;
  let rand = '';
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    rand = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  } else {
    rand =
      Math.random().toString(36).slice(2, 8) +
      Date.now().toString(36).slice(-4);
  }
  return `${safePrefix}_${rand}${idCounter.toString(36)}`;
}

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function finiteNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toHexByte(unitFloat) {
  return Math.round(clamp01(unitFloat) * 255)
    .toString(16)
    .padStart(2, '0')
    .toUpperCase();
}

/**
 * Converts {r, g, b, a} (0..1) to '#RRGGBB' (or '#RRGGBBAA' when includeAlpha is true and a < 1).
 */
export function rgbaToHex(c, includeAlpha = false) {
  if (!c || typeof c !== 'object') return '#000000';
  const r = toHexByte(c.r ?? 0);
  const g = toHexByte(c.g ?? 0);
  const b = toHexByte(c.b ?? 0);
  if (includeAlpha && c.a !== undefined && clamp01(c.a) < 0.9999) {
    return `#${r}${g}${b}${toHexByte(c.a)}`;
  }
  return `#${r}${g}${b}`;
}

/**
 * Parses '#RGB', '#RGBA', '#RRGGBB', or '#RRGGBBAA' into { r, g, b, a } in 0..1.
 */
export function hexToRgba(hex, a) {
  const explicitAlpha = a !== undefined && a !== null;
  const fallbackAlpha = explicitAlpha ? clamp01(a) : 1;
  if (typeof hex !== 'string') {
    return { r: 0, g: 0, b: 0, a: fallbackAlpha };
  }
  const clean = hex.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    const r = parseInt(clean[0] + clean[0], 16) / 255;
    const g = parseInt(clean[1] + clean[1], 16) / 255;
    const b = parseInt(clean[2] + clean[2], 16) / 255;
    return { r, g, b, a: fallbackAlpha };
  }
  if (/^[0-9a-fA-F]{4}$/.test(clean)) {
    const r = parseInt(clean[0] + clean[0], 16) / 255;
    const g = parseInt(clean[1] + clean[1], 16) / 255;
    const b = parseInt(clean[2] + clean[2], 16) / 255;
    const hexA = parseInt(clean[3] + clean[3], 16) / 255;
    return { r, g, b, a: explicitAlpha ? fallbackAlpha : hexA };
  }
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    return { r, g, b, a: fallbackAlpha };
  }
  if (/^[0-9a-fA-F]{8}$/.test(clean)) {
    const r = parseInt(clean.slice(0, 2), 16) / 255;
    const g = parseInt(clean.slice(2, 4), 16) / 255;
    const b = parseInt(clean.slice(4, 6), 16) / 255;
    const hexA = parseInt(clean.slice(6, 8), 16) / 255;
    return { r, g, b, a: explicitAlpha ? fallbackAlpha : hexA };
  }
  return { r: 0, g: 0, b: 0, a: fallbackAlpha };
}

/**
 * Converts {r, g, b, a} (0..1) into a CSS rgba(...) string.
 */
export function rgbaToCss(c) {
  if (!c || typeof c !== 'object') return 'rgba(0, 0, 0, 1)';
  const r = Math.round(clamp01(c.r ?? 0) * 255);
  const g = Math.round(clamp01(c.g ?? 0) * 255);
  const b = Math.round(clamp01(c.b ?? 0) * 255);
  const a = c.a === undefined ? 1 : Number(clamp01(c.a).toFixed(4));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function normalizeColor(c, fallback = { r: 0, g: 0, b: 0, a: 1 }) {
  if (typeof c === 'string') return hexToRgba(c);
  if (!c || typeof c !== 'object') return { ...fallback };
  return {
    r: clamp01(c.r ?? fallback.r),
    g: clamp01(c.g ?? fallback.g),
    b: clamp01(c.b ?? fallback.b),
    a: c.a === undefined ? fallback.a : clamp01(c.a),
  };
}

export function makeSolidPaint(hexOrColor, opacity = 1) {
  const color =
    typeof hexOrColor === 'string'
      ? hexToRgba(hexOrColor, 1)
      : normalizeColor(hexOrColor);
  return {
    id: generateId('paint'),
    type: 'SOLID',
    visible: true,
    opacity: clamp01(opacity),
    color,
    blendMode: 'NORMAL',
  };
}

export function makeGradientPaint(type, stops, handles) {
  const kind = type === 'GRADIENT_RADIAL' ? 'GRADIENT_RADIAL' : 'GRADIENT_LINEAR';
  const defaultHandles =
    kind === 'GRADIENT_RADIAL'
      ? [
          { x: 0.5, y: 0.5 },
          { x: 1, y: 0.5 },
          { x: 0.5, y: 1 },
        ]
      : [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
          { x: 0, y: 1 },
        ];
  return {
    id: generateId('paint'),
    type: kind,
    visible: true,
    opacity: 1,
    blendMode: 'NORMAL',
    gradientStops: (stops || []).map((s) => ({
      position: clamp01(s.position ?? 0),
      color:
        typeof s.color === 'string'
          ? hexToRgba(s.color, 1)
          : normalizeColor(s.color),
    })),
    gradientHandlePositions:
      Array.isArray(handles) && handles.length >= 2
        ? handles.map((h) => ({ x: finiteNum(h.x, 0), y: finiteNum(h.y, 0) }))
        : defaultHandles,
  };
}

export function makeStroke(hexOrColor, weight = 1, align = 'CENTER', dashPattern = []) {
  const color =
    typeof hexOrColor === 'string'
      ? hexToRgba(hexOrColor, 1)
      : normalizeColor(hexOrColor);
  return {
    id: generateId('stroke'),
    type: 'SOLID',
    visible: true,
    opacity: 1,
    color,
    weight: Math.max(0, finiteNum(weight, 1)),
    align: align === 'INSIDE' || align === 'OUTSIDE' ? align : 'CENTER',
    dashPattern: Array.isArray(dashPattern)
      ? dashPattern.map((n) => Math.max(0, finiteNum(n, 0)))
      : [],
    blendMode: 'NORMAL',
  };
}

export function makeDropShadow(
  hexOrColor = '#000000',
  alpha = 0.16,
  offsetX = 0,
  offsetY = 8,
  radius = 24,
  spread = 0
) {
  const color =
    typeof hexOrColor === 'string'
      ? hexToRgba(hexOrColor, alpha)
      : normalizeColor(hexOrColor);
  return {
    id: generateId('fx'),
    type: 'DROP_SHADOW',
    visible: true,
    color,
    offset: { x: finiteNum(offsetX, 0), y: finiteNum(offsetY, 8) },
    radius: Math.max(0, finiteNum(radius, 16)),
    spread: finiteNum(spread, 0),
  };
}

function normalizePaint(raw) {
  if (!raw || typeof raw !== 'object') return makeSolidPaint('#D9D9D9');
  const type =
    raw.type === 'GRADIENT_LINEAR' ||
    raw.type === 'GRADIENT_RADIAL' ||
    raw.type === 'IMAGE'
      ? raw.type
      : 'SOLID';
  const base = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : generateId('paint'),
    type,
    visible: raw.visible !== false,
    opacity: raw.opacity === undefined ? 1 : clamp01(raw.opacity),
    blendMode: BLEND_MODES.includes(raw.blendMode) ? raw.blendMode : 'NORMAL',
  };
  if (type === 'SOLID') {
    base.color = normalizeColor(raw.color, { r: 0.85, g: 0.85, b: 0.85, a: 1 });
  } else if (type === 'GRADIENT_LINEAR' || type === 'GRADIENT_RADIAL') {
    const rawStops =
      Array.isArray(raw.gradientStops) && raw.gradientStops.length >= 2
        ? raw.gradientStops
        : [
            { position: 0, color: { r: 0.145, g: 0.388, b: 0.922, a: 1 } },
            { position: 1, color: { r: 0.25, g: 0.35, b: 0.95, a: 1 } },
          ];
    base.gradientStops = rawStops.map((s) => ({
      position: clamp01(s?.position ?? 0),
      color: normalizeColor(s?.color),
    }));
    const rawHandles = Array.isArray(raw.gradientHandlePositions)
      ? raw.gradientHandlePositions
      : type === 'GRADIENT_RADIAL'
        ? [
            { x: 0.5, y: 0.5 },
            { x: 1, y: 0.5 },
            { x: 0.5, y: 1 },
          ]
        : [
            { x: 0, y: 0.5 },
            { x: 1, y: 0.5 },
            { x: 0, y: 1 },
          ];
    base.gradientHandlePositions = rawHandles.map((h) => ({
      x: finiteNum(h?.x, 0),
      y: finiteNum(h?.y, 0),
    }));
  } else if (type === 'IMAGE') {
    base.scaleMode = ['FILL', 'FIT', 'CROP', 'TILE'].includes(raw.scaleMode)
      ? raw.scaleMode
      : 'FILL';
    base.imageHash = typeof raw.imageHash === 'string' ? raw.imageHash : null;
    base.imageDataUrl =
      typeof raw.imageDataUrl === 'string' ? raw.imageDataUrl : null;
  }
  return base;
}

function normalizeStroke(
  raw,
  nodeFallbackWeight = 1,
  nodeFallbackAlign = 'CENTER',
  nodeFallbackDash = []
) {
  if (!raw || typeof raw !== 'object') {
    return makeStroke(
      '#000000',
      nodeFallbackWeight,
      nodeFallbackAlign,
      nodeFallbackDash
    );
  }
  const paint = normalizePaint(raw);
  const weight = Math.max(
    0,
    finiteNum(raw.weight ?? raw.strokeWeight ?? nodeFallbackWeight, 1)
  );
  const rawAlign = raw.align ?? raw.strokeAlign ?? nodeFallbackAlign;
  const align =
    rawAlign === 'INSIDE' || rawAlign === 'OUTSIDE' ? rawAlign : 'CENTER';
  const rawDash = Array.isArray(raw.dashPattern)
    ? raw.dashPattern
    : Array.isArray(nodeFallbackDash)
      ? nodeFallbackDash
      : [];
  return {
    ...paint,
    weight,
    align,
    dashPattern: rawDash.map((n) => Math.max(0, finiteNum(n, 0))),
  };
}

function normalizeEffect(raw) {
  if (!raw || typeof raw !== 'object') {
    return makeDropShadow();
  }
  let type = 'DROP_SHADOW';
  if (raw.type === 'INNER_SHADOW') type = 'INNER_SHADOW';
  else if (raw.type === 'LAYER_BLUR' || raw.type === 'FOREGROUND_BLUR') type = 'LAYER_BLUR';
  else if (raw.type === 'BACKGROUND_BLUR') type = 'BACKGROUND_BLUR';
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : generateId('fx'),
    type,
    visible: raw.visible !== false,
    color: normalizeColor(raw.color, { r: 0, g: 0, b: 0, a: 0.25 }),
    offset: {
      x: finiteNum(raw.offset?.x ?? raw.offsetX, 0),
      y: finiteNum(raw.offset?.y ?? raw.offsetY, type === 'LAYER_BLUR' || type === 'BACKGROUND_BLUR' ? 0 : 4),
    },
    radius: Math.max(0, finiteNum(raw.radius, 8)),
    spread: finiteNum(raw.spread, 0),
  };
}

function normalizeCornerRadii(rawRadii, uniformRadius) {
  if (Array.isArray(rawRadii) && rawRadii.length === 4) {
    return rawRadii.map((v) => Math.max(0, finiteNum(v, uniformRadius)));
  }
  if (rawRadii && typeof rawRadii === 'object' && !Array.isArray(rawRadii)) {
    return [
      Math.max(0, finiteNum(rawRadii.topLeft, uniformRadius)),
      Math.max(0, finiteNum(rawRadii.topRight, uniformRadius)),
      Math.max(0, finiteNum(rawRadii.bottomRight, uniformRadius)),
      Math.max(0, finiteNum(rawRadii.bottomLeft, uniformRadius)),
    ];
  }
  return null;
}

function normalizePadding(rawPadding) {
  if (typeof rawPadding === 'number') {
    const p = Math.max(0, finiteNum(rawPadding, 0));
    return { top: p, right: p, bottom: p, left: p };
  }
  if (!rawPadding || typeof rawPadding !== 'object') {
    return { top: 0, right: 0, bottom: 0, left: 0 };
  }
  return {
    top: Math.max(0, finiteNum(rawPadding.top, 0)),
    right: Math.max(0, finiteNum(rawPadding.right, 0)),
    bottom: Math.max(0, finiteNum(rawPadding.bottom, 0)),
    left: Math.max(0, finiteNum(rawPadding.left, 0)),
  };
}

function normalizeConstraints(raw) {
  const valid = ['MIN', 'CENTER', 'MAX', 'STRETCH', 'SCALE'];
  return {
    horizontal: valid.includes(raw?.horizontal) ? raw.horizontal : 'MIN',
    vertical: valid.includes(raw?.vertical) ? raw.vertical : 'MIN',
  };
}

function normalizeVectorPaths(rawPaths) {
  if (!Array.isArray(rawPaths)) return [];
  return rawPaths.map((p) => {
    const pts = Array.isArray(p?.points)
      ? p.points.map((pt) => ({
          x: finiteNum(pt?.x, 0),
          y: finiteNum(pt?.y, 0),
          handleIn:
            pt?.handleIn && typeof pt.handleIn === 'object'
              ? {
                  x: finiteNum(pt.handleIn.x, 0),
                  y: finiteNum(pt.handleIn.y, 0),
                }
              : null,
          handleOut:
            pt?.handleOut && typeof pt.handleOut === 'object'
              ? {
                  x: finiteNum(pt.handleOut.x, 0),
                  y: finiteNum(pt.handleOut.y, 0),
                }
              : null,
        }))
      : [];
    const out = {
      closed: Boolean(p?.closed),
      points: pts,
    };
    if (typeof p?.d === 'string' && p.d) {
      out.d = p.d;
    }
    return out;
  });
}

const TYPE_DEFAULTS = {
  FRAME: { name: 'Frame', width: 360, height: 280, clipsContent: true, fillHex: '#FFFFFF' },
  SECTION: { name: 'Section', width: 640, height: 420, clipsContent: false, fillHex: null },
  GROUP: { name: 'Group', width: 100, height: 100, clipsContent: false, fillHex: null },
  RECTANGLE: { name: 'Rectangle', width: 160, height: 120, clipsContent: false, fillHex: '#D9D9D9' },
  ELLIPSE: { name: 'Ellipse', width: 120, height: 120, clipsContent: false, fillHex: '#D9D9D9' },
  LINE: { name: 'Line', width: 160, height: 0, clipsContent: false, fillHex: null },
  ARROW: { name: 'Arrow', width: 160, height: 0, clipsContent: false, fillHex: null },
  POLYGON: { name: 'Polygon', width: 120, height: 120, clipsContent: false, fillHex: '#D9D9D9' },
  STAR: { name: 'Star', width: 120, height: 120, clipsContent: false, fillHex: '#D9D9D9' },
  VECTOR: { name: 'Vector', width: 120, height: 120, clipsContent: false, fillHex: null },
  TEXT: { name: 'Text', width: 200, height: 32, clipsContent: false, fillHex: '#111827' },
  IMAGE: { name: 'Image', width: 240, height: 180, clipsContent: false, fillHex: null },
};

function resolveCanonicalNodeType(rawType) {
  const t = String(rawType || 'RECTANGLE').toUpperCase();
  if (t === 'ROUNDED_RECTANGLE') return 'RECTANGLE';
  if (t === 'REGULAR_POLYGON') return 'POLYGON';
  if (t === 'BOOLEAN_OPERATION') return 'GROUP';
  if (NODE_TYPES.includes(t)) return t;
  return 'RECTANGLE';
}

/**
 * Creates a canonical Node of the requested type with optional overrides.
 */
export function createDefaultNode(type = 'RECTANGLE', overrides = {}) {
  const canonType = resolveCanonicalNodeType(type);
  const spec = TYPE_DEFAULTS[canonType] || TYPE_DEFAULTS.RECTANGLE;
  const ov = overrides && typeof overrides === 'object' ? overrides : {};

  let defaultFills = [];
  if (ov.fills !== undefined) {
    defaultFills = Array.isArray(ov.fills) ? ov.fills.map(normalizePaint) : [];
  } else if (canonType === 'SECTION') {
    defaultFills = [makeSolidPaint('#334155', 0.14)];
  } else if (spec.fillHex) {
    defaultFills = [makeSolidPaint(spec.fillHex, 1)];
  }

  const fallbackStrokeWeight = finiteNum(
    ov.strokeWeight,
    canonType === 'LINE' || canonType === 'ARROW' || canonType === 'VECTOR' ? 2 : 1
  );
  const fallbackStrokeAlign =
    ov.strokeAlign === 'INSIDE' || ov.strokeAlign === 'OUTSIDE'
      ? ov.strokeAlign
      : canonType === 'SECTION'
        ? 'INSIDE'
        : 'CENTER';
  const fallbackDash = Array.isArray(ov.dashPattern) ? ov.dashPattern : [];

  let defaultStrokes = [];
  if (ov.strokes !== undefined) {
    defaultStrokes = Array.isArray(ov.strokes)
      ? ov.strokes.map((s) =>
          normalizeStroke(s, fallbackStrokeWeight, fallbackStrokeAlign, fallbackDash)
        )
      : [];
  } else if (canonType === 'LINE' || canonType === 'ARROW' || canonType === 'VECTOR') {
    defaultStrokes = [makeStroke('#111827', fallbackStrokeWeight, 'CENTER')];
  } else if (canonType === 'SECTION') {
    defaultStrokes = [makeStroke('#64748B', 1, 'INSIDE')];
  }

  const primaryStroke = defaultStrokes[0];
  const cornerRadius = Math.max(0, finiteNum(ov.cornerRadius, 0));
  const cornerRadii = normalizeCornerRadii(ov.cornerRadii, cornerRadius);

  const node = {
    id: typeof ov.id === 'string' && ov.id ? ov.id : generateId(canonType.toLowerCase()),
    type: canonType,
    name: typeof ov.name === 'string' && ov.name.trim() ? ov.name : spec.name,
    visible: ov.visible !== false,
    locked: Boolean(ov.locked),
    x: finiteNum(ov.x, 0),
    y: finiteNum(ov.y, 0),
    width: Math.max(0, finiteNum(ov.width, spec.width)),
    height: Math.max(0, finiteNum(ov.height, spec.height)),
    rotation: finiteNum(ov.rotation, 0),
    opacity: ov.opacity === undefined ? 1 : clamp01(ov.opacity),
    blendMode: BLEND_MODES.includes(ov.blendMode) ? ov.blendMode : 'NORMAL',
    fills: defaultFills,
    strokes: defaultStrokes,
    strokeWeight: primaryStroke ? primaryStroke.weight : fallbackStrokeWeight,
    strokeAlign: primaryStroke ? primaryStroke.align : fallbackStrokeAlign,
    dashPattern: primaryStroke ? [...primaryStroke.dashPattern] : [...fallbackDash],
    effects: Array.isArray(ov.effects) ? ov.effects.map(normalizeEffect) : [],
    cornerRadius,
    cornerRadii,
    clipsContent:
      ov.clipsContent !== undefined ? Boolean(ov.clipsContent) : spec.clipsContent,
    layoutMode:
      ov.layoutMode === 'HORIZONTAL' || ov.layoutMode === 'VERTICAL'
        ? ov.layoutMode
        : 'NONE',
    layoutPositioning: ov.layoutPositioning === 'ABSOLUTE' ? 'ABSOLUTE' : 'AUTO',
    itemSpacing: finiteNum(ov.itemSpacing, 0),
    padding: normalizePadding(ov.padding),
    flipX: Boolean(ov.flipX),
    flipY: Boolean(ov.flipY),
    primaryAxisAlignItems: ['MIN', 'CENTER', 'MAX', 'SPACE_BETWEEN'].includes(
      ov.primaryAxisAlignItems
    )
      ? ov.primaryAxisAlignItems
      : 'MIN',
    counterAxisAlignItems: ['MIN', 'CENTER', 'MAX'].includes(ov.counterAxisAlignItems)
      ? ov.counterAxisAlignItems
      : 'MIN',
    constraints: normalizeConstraints(ov.constraints),
    children: Array.isArray(ov.children) ? ov.children.map(normalizeNode) : [],
  };

  if (canonType === 'TEXT') {
    let rawLineHeight = ov.lineHeight;
    if (rawLineHeight && typeof rawLineHeight === 'object') {
      rawLineHeight =
        rawLineHeight.unit === 'PERCENT' && Number.isFinite(rawLineHeight.value)
          ? rawLineHeight.value / 100
          : finiteNum(rawLineHeight.value, 1.4);
    }
    node.characters =
      typeof ov.characters === 'string' ? ov.characters : 'Type something';
    node.fontFamily =
      typeof ov.fontFamily === 'string' && ov.fontFamily
        ? ov.fontFamily
        : 'Inter, system-ui, sans-serif';
    node.fontWeight = Math.max(100, Math.min(900, finiteNum(ov.fontWeight, 400)));
    node.fontSize = Math.max(1, finiteNum(ov.fontSize, 16));
    node.lineHeight = Math.max(0.5, finiteNum(rawLineHeight, 1.4));
    node.letterSpacing = finiteNum(ov.letterSpacing, 0);
    node.textAlignHorizontal = ['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED'].includes(
      ov.textAlignHorizontal
    )
      ? ov.textAlignHorizontal
      : 'LEFT';
    node.textDecoration = ['NONE', 'UNDERLINE', 'STRIKETHROUGH'].includes(
      ov.textDecoration
    )
      ? ov.textDecoration
      : 'NONE';
  }

  if (canonType === 'POLYGON') {
    node.pointCount = Math.max(3, Math.round(finiteNum(ov.pointCount, 3)));
    node.innerRadiusRatio = clamp01(ov.innerRadiusRatio ?? 1);
  }

  if (canonType === 'STAR') {
    node.pointCount = Math.max(3, Math.round(finiteNum(ov.pointCount, 5)));
    node.innerRadiusRatio = Math.max(
      0.05,
      Math.min(0.95, finiteNum(ov.innerRadiusRatio, 0.382))
    );
  }

  if (canonType === 'VECTOR') {
    node.paths = normalizeVectorPaths(ov.paths);
  }

  if (canonType === 'LINE' || canonType === 'ARROW') {
    const validEnd = ['NONE', 'ARROW', 'TRIANGLE', 'CIRCLE', 'DIAMOND'];
    node.arrowStart = validEnd.includes(ov.arrowStart) ? ov.arrowStart : 'NONE';
    node.arrowEnd = validEnd.includes(ov.arrowEnd)
      ? ov.arrowEnd
      : canonType === 'ARROW'
        ? 'TRIANGLE'
        : 'NONE';
  }

  if (canonType === 'IMAGE') {
    node.imageDataUrl = typeof ov.imageDataUrl === 'string' ? ov.imageDataUrl : null;
    node.imageHash = typeof ov.imageHash === 'string' ? ov.imageHash : null;
    node.scaleMode = ['FILL', 'FIT', 'CROP', 'TILE'].includes(ov.scaleMode)
      ? ov.scaleMode
      : 'FILL';
  }

  return node;
}

export function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') {
    return createDefaultNode('RECTANGLE');
  }
  return createDefaultNode(raw.type || 'RECTANGLE', raw);
}

/**
 * Deep-clones a node tree and assigns fresh unique IDs to every node, fill, stroke, and effect.
 */
export function cloneNodeWithNewIds(node) {
  if (!node || typeof node !== 'object') return null;
  const copy =
    typeof structuredClone === 'function'
      ? structuredClone(node)
      : JSON.parse(JSON.stringify(node));

  function assignIds(n) {
    const prefix = String(n.type || 'node').toLowerCase();
    n.id = generateId(prefix);
    if (Array.isArray(n.fills)) {
      for (const f of n.fills) {
        if (f && typeof f === 'object') f.id = generateId('paint');
      }
    }
    if (Array.isArray(n.strokes)) {
      for (const s of n.strokes) {
        if (s && typeof s === 'object') s.id = generateId('stroke');
      }
    }
    if (Array.isArray(n.effects)) {
      for (const e of n.effects) {
        if (e && typeof e === 'object') e.id = generateId('fx');
      }
    }
    if (Array.isArray(n.children)) {
      for (const child of n.children) {
        assignIds(child);
      }
    } else {
      n.children = [];
    }
    return n;
  }

  return assignIds(copy);
}

/**
 * Finds a node by ID inside a Document, Page, or Node subtree.
 * Returns { node, parent, index } or null.
 */
export function findNodeById(rootOrPage, id) {
  if (!rootOrPage || !id) return null;

  if (Array.isArray(rootOrPage.pages)) {
    for (const page of rootOrPage.pages) {
      const hit = findNodeById(page, id);
      if (hit) return hit;
    }
    return null;
  }

  if (rootOrPage.id === id) {
    return { node: rootOrPage, parent: null, index: -1 };
  }

  const children = rootOrPage.children;
  if (!Array.isArray(children)) return null;

  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (!child) continue;
    if (child.id === id) {
      return { node: child, parent: rootOrPage, index: i };
    }
    if (Array.isArray(child.children) && child.children.length > 0) {
      const nested = findNodeById(child, id);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Removes a node by ID from a Page (or Node subtree) and returns the removed Node or null.
 */
export function removeNodeById(page, id) {
  const hit = findNodeById(page, id);
  if (!hit || !hit.parent || hit.index < 0 || !Array.isArray(hit.parent.children)) {
    return null;
  }
  const [removed] = hit.parent.children.splice(hit.index, 1);
  return removed || null;
}

/**
 * Computes Auto Layout child offsets for HORIZONTAL / VERTICAL containers.
 * Returns Map<childId, { x, y, width, height }>.
 */
export function computeAutoLayoutOffsets(parent) {
  const offsets = new Map();
  if (!parent || !Array.isArray(parent.children)) return offsets;
  const mode = parent.layoutMode;
  if (mode !== 'HORIZONTAL' && mode !== 'VERTICAL') return offsets;

  const pad = normalizePadding(parent.padding ?? {
    top: parent.paddingTop,
    right: parent.paddingRight,
    bottom: parent.paddingBottom,
    left: parent.paddingLeft,
  });
  const spacing = finiteNum(parent.itemSpacing, 0);
  const frameW = Math.max(0, finiteNum(parent.width, 0));
  const frameH = Math.max(0, finiteNum(parent.height, 0));
  const primaryAlign = parent.primaryAxisAlignItems || 'MIN';
  const counterAlign = parent.counterAxisAlignItems || 'MIN';

  const flowChildren = parent.children.filter(
    (c) => c && c.visible !== false && c.layoutPositioning !== 'ABSOLUTE'
  );
  if (flowChildren.length === 0) return offsets;

  const isHoriz = mode === 'HORIZONTAL';
  const innerPrimary = isHoriz
    ? Math.max(0, frameW - pad.left - pad.right)
    : Math.max(0, frameH - pad.top - pad.bottom);
  const innerCounter = isHoriz
    ? Math.max(0, frameH - pad.top - pad.bottom)
    : Math.max(0, frameW - pad.left - pad.right);

  const totalItemsMain = flowChildren.reduce(
    (sum, c) => sum + Math.max(0, finiteNum(isHoriz ? c.width : c.height, 0)),
    0
  );
  const totalGaps = spacing * Math.max(0, flowChildren.length - 1);
  const freeSpace = innerPrimary - totalItemsMain - totalGaps;

  let cursor = isHoriz ? pad.left : pad.top;
  let effectiveGap = spacing;

  if (primaryAlign === 'CENTER') {
    cursor += freeSpace / 2;
  } else if (primaryAlign === 'MAX') {
    cursor += freeSpace;
  } else if (primaryAlign === 'SPACE_BETWEEN' && flowChildren.length > 1) {
    effectiveGap = (innerPrimary - totalItemsMain) / (flowChildren.length - 1);
  }

  for (const child of flowChildren) {
    const cw = Math.max(0, finiteNum(child.width, 0));
    const ch = Math.max(0, finiteNum(child.height, 0));
    const childCross = isHoriz ? ch : cw;
    let crossPos = isHoriz ? pad.top : pad.left;

    if (counterAlign === 'CENTER') {
      crossPos += (innerCounter - childCross) / 2;
    } else if (counterAlign === 'MAX') {
      crossPos += innerCounter - childCross;
    }

    if (isHoriz) {
      offsets.set(child.id, { x: cursor, y: crossPos, width: cw, height: ch });
      cursor += cw + effectiveGap;
    } else {
      offsets.set(child.id, { x: crossPos, y: cursor, width: cw, height: ch });
      cursor += ch + effectiveGap;
    }
  }

  return offsets;
}

function findAncestorChain(root, targetId, chain = []) {
  const children = root?.children;
  if (!Array.isArray(children)) return null;
  for (const child of children) {
    if (!child) continue;
    if (child.id === targetId) {
      return [...chain, child];
    }
    if (Array.isArray(child.children) && child.children.length > 0) {
      const res = findAncestorChain(child, targetId, [...chain, child]);
      if (res) return res;
    }
  }
  return null;
}

function makeLocalLinearMatrix(rotationDeg, flipX, flipY) {
  const rad = ((Number(rotationDeg) || 0) * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const sx = flipX ? -1 : 1;
  const sy = flipY ? -1 : 1;
  return [cos * sx, sin * sx, -sin * sy, cos * sy]; // [a, b, c, d] col-major: col0=(a,b), col1=(c,d)
}

function mul2x2(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
  ];
}

function inv2x2(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!Number.isFinite(det) || Math.abs(det) < 1e-8) return [1, 0, 0, 1];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det];
}

function decomposeLinearMatrix(m) {
  const [a, b, c, d] = m;
  const det = a * d - b * c;
  let flipX = false;
  let flipY = false;
  let rotation;

  if (det < 0) {
    const rotIfFlipX = (Math.atan2(-b, -a) * 180) / Math.PI;
    const rotIfFlipY = (Math.atan2(b, a) * 180) / Math.PI;
    if (Math.abs(rotIfFlipY) < Math.abs(rotIfFlipX)) {
      flipY = true;
      rotation = rotIfFlipY;
    } else {
      flipX = true;
      rotation = rotIfFlipX;
    }
  } else {
    rotation = (Math.atan2(b, a) * 180) / Math.PI;
  }

  if (Math.abs(rotation) < 1e-5) rotation = 0;
  return { rotation, flipX, flipY };
}

function computeChainWorldTransform(chain) {
  let worldCx = 0;
  let worldCy = 0;
  let worldMat = [1, 0, 0, 1];

  for (let i = 0; i < chain.length; i += 1) {
    const n = chain[i];
    const parent = i > 0 ? chain[i - 1] : null;
    const autoMap = parent ? computeAutoLayoutOffsets(parent) : null;
    const autoPos = autoMap ? autoMap.get(n.id) : null;
    const nx = autoPos ? autoPos.x : finiteNum(n.x, 0);
    const ny = autoPos ? autoPos.y : finiteNum(n.y, 0);
    const nw = finiteNum(n.width, 0);
    const nh = finiteNum(n.height, 0);
    const localMat = makeLocalLinearMatrix(n.rotation, n.flipX, n.flipY);

    if (i === 0) {
      worldCx = nx + nw / 2;
      worldCy = ny + nh / 2;
      worldMat = localMat;
    } else {
      const pw = finiteNum(parent.width, 0);
      const ph = finiteNum(parent.height, 0);
      const localDx = nx + nw / 2 - pw / 2;
      const localDy = ny + nh / 2 - ph / 2;
      worldCx += worldMat[0] * localDx + worldMat[2] * localDy;
      worldCy += worldMat[1] * localDx + worldMat[3] * localDy;
      worldMat = mul2x2(worldMat, localMat);
    }
  }

  const target = chain[chain.length - 1];
  const tw = finiteNum(target.width, 0);
  const th = finiteNum(target.height, 0);
  const dec = decomposeLinearMatrix(worldMat);

  return {
    x: worldCx - tw / 2,
    y: worldCy - th / 2,
    width: tw,
    height: th,
    rotation: dec.rotation,
    flipX: dec.flipX,
    flipY: dec.flipY,
    _cx: worldCx,
    _cy: worldCy,
    _mat: worldMat,
  };
}

function getRotatedAabb(bounds) {
  const { x, y, width, height, rotation, flipX, flipY } = bounds;
  if ((!rotation || Math.abs(rotation) < 1e-6) && !flipX && !flipY) {
    return { minX: x, minY: y, maxX: x + width, maxY: y + height };
  }
  const cx = x + width / 2;
  const cy = y + height / 2;
  const mat = bounds._mat || makeLocalLinearMatrix(rotation, flipX, flipY);
  const hw = width / 2;
  const hh = height / 2;
  const corners = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [dx, dy] of corners) {
    const px = cx + mat[0] * dx + mat[2] * dy;
    const py = cy + mat[1] * dx + mat[3] * dy;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Computes the world-space transform and AABB of a node on a page:
 * { x, y, width, height, rotation, flipX, flipY, aabb: { x, y, width, height } } | null.
 */
export function getNodeWorldTransform(page, id) {
  if (!page || !id) return null;
  const chain = findAncestorChain(page, id);
  if (!chain || chain.length === 0) return null;
  const t = computeChainWorldTransform(chain);
  const box = getRotatedAabb(t);
  return {
    x: t.x,
    y: t.y,
    width: t.width,
    height: t.height,
    rotation: t.rotation,
    flipX: t.flipX,
    flipY: t.flipY,
    aabb: {
      x: box.minX,
      y: box.minY,
      width: Math.max(0, box.maxX - box.minX),
      height: Math.max(0, box.maxY - box.minY),
    },
  };
}

/**
 * Converts world-space coordinates/rotation/flip into local coordinates inside parentId
 * (or page root when parentId is null). Also works for hit-testing points when width=0, height=0.
 * Returns { x, y, rotation, flipX, flipY }.
 */
export function worldToLocalTransform(
  page,
  parentId,
  worldX,
  worldY,
  worldRotation = 0,
  width = 0,
  height = 0,
  worldFlipX = false,
  worldFlipY = false
) {
  const wx = finiteNum(worldX, 0);
  const wy = finiteNum(worldY, 0);
  const w = finiteNum(width, 0);
  const h = finiteNum(height, 0);
  const wRot = finiteNum(worldRotation, 0);
  const wFx = Boolean(worldFlipX);
  const wFy = Boolean(worldFlipY);

  if (!page || !parentId || parentId === page.id) {
    return { x: wx, y: wy, rotation: wRot, flipX: wFx, flipY: wFy };
  }
  const chain = findAncestorChain(page, parentId);
  if (!chain || chain.length === 0) {
    return { x: wx, y: wy, rotation: wRot, flipX: wFx, flipY: wFy };
  }

  const parentWorld = computeChainWorldTransform(chain);
  const invParent = inv2x2(parentWorld._mat);
  const worldCx = wx + w / 2;
  const worldCy = wy + h / 2;
  const dx = worldCx - parentWorld._cx;
  const dy = worldCy - parentWorld._cy;

  const localCx = parentWorld.width / 2 + invParent[0] * dx + invParent[2] * dy;
  const localCy = parentWorld.height / 2 + invParent[1] * dx + invParent[3] * dy;
  const worldMat = makeLocalLinearMatrix(wRot, wFx, wFy);
  const localMat = mul2x2(invParent, worldMat);
  const dec = decomposeLinearMatrix(localMat);

  return {
    x: localCx - w / 2,
    y: localCy - h / 2,
    rotation: dec.rotation,
    flipX: dec.flipX,
    flipY: dec.flipY,
  };
}

/**
 * Computes the world-space bounds { x, y, width, height, rotation, flipX, flipY } of a node on a page.
 */
export function getNodeWorldBounds(page, id) {
  if (!page || !id) return null;
  const chain = findAncestorChain(page, id);
  if (!chain || chain.length === 0) return null;
  const t = computeChainWorldTransform(chain);
  return {
    x: t.x,
    y: t.y,
    width: t.width,
    height: t.height,
    rotation: t.rotation,
    flipX: t.flipX,
    flipY: t.flipY,
  };
}

/**
 * Returns the world-space top-left position { x, y } of a node on a page.
 */
export function getAbsolutePosition(page, id) {
  const bounds = getNodeWorldBounds(page, id);
  if (!bounds) return { x: 0, y: 0 };
  return { x: bounds.x, y: bounds.y };
}

/**
 * Computes the axis-aligned bounding box { x, y, width, height } enclosing all given node IDs.
 */
export function getSelectionBounds(page, ids) {
  if (!page || !Array.isArray(ids) || ids.length === 0) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let count = 0;

  for (const id of ids) {
    const chain = findAncestorChain(page, id);
    if (!chain || chain.length === 0) continue;
    const bounds = computeChainWorldTransform(chain);
    const box = getRotatedAabb(bounds);
    if (box.minX < minX) minX = box.minX;
    if (box.minY < minY) minY = box.minY;
    if (box.maxX > maxX) maxX = box.maxX;
    if (box.maxY > maxY) maxY = box.maxY;
    count += 1;
  }

  if (count === 0) return null;
  return {
    x: minX,
    y: minY,
    width: Math.max(0, maxX - minX),
    height: Math.max(0, maxY - minY),
  };
}

/**
 * Pre-order painter's traversal of all visible nodes on a page.
 * Returns Array<{ node, parent, worldX, worldY, worldRotation, worldFlipX, worldFlipY, depth }>.
 */
export function flattenVisibleNodes(page) {
  const result = [];
  if (!page || !Array.isArray(page.children)) return result;

  function walk(parent, parentWorld, depth) {
    const list = parent.children;
    if (!Array.isArray(list) || list.length === 0) return;
    const autoOffsets = computeAutoLayoutOffsets(parent);

    for (const node of list) {
      if (!node || node.visible === false) continue;
      const autoPos = autoOffsets.get(node.id);
      const nx = autoPos ? autoPos.x : finiteNum(node.x, 0);
      const ny = autoPos ? autoPos.y : finiteNum(node.y, 0);
      const nw = finiteNum(node.width, 0);
      const nh = finiteNum(node.height, 0);
      const localMat = makeLocalLinearMatrix(node.rotation, node.flipX, node.flipY);

      let worldCx;
      let worldCy;
      let worldMat;
      if (!parentWorld) {
        worldCx = nx + nw / 2;
        worldCy = ny + nh / 2;
        worldMat = localMat;
      } else {
        const localDx = nx + nw / 2 - parentWorld.width / 2;
        const localDy = ny + nh / 2 - parentWorld.height / 2;
        worldCx =
          parentWorld.cx +
          parentWorld.mat[0] * localDx +
          parentWorld.mat[2] * localDy;
        worldCy =
          parentWorld.cy +
          parentWorld.mat[1] * localDx +
          parentWorld.mat[3] * localDy;
        worldMat = mul2x2(parentWorld.mat, localMat);
      }

      const dec = decomposeLinearMatrix(worldMat);
      const worldX = worldCx - nw / 2;
      const worldY = worldCy - nh / 2;

      result.push({
        node,
        parent,
        worldX,
        worldY,
        worldRotation: dec.rotation,
        worldFlipX: dec.flipX,
        worldFlipY: dec.flipY,
        depth,
      });

      if (Array.isArray(node.children) && node.children.length > 0) {
        walk(
          node,
          { cx: worldCx, cy: worldCy, width: nw, height: nh, mat: worldMat },
          depth + 1
        );
      }
    }
  }

  walk(page, null, 0);
  return result;
}

export function resolveImageDataUrl(doc, paintOrNode) {
  if (!paintOrNode || typeof paintOrNode !== 'object') return null;
  if (typeof paintOrNode.imageDataUrl === 'string' && paintOrNode.imageDataUrl) {
    return paintOrNode.imageDataUrl;
  }
  if (typeof paintOrNode.imageHash === 'string' && paintOrNode.imageHash) {
    const fromDoc = doc?.images?.[paintOrNode.imageHash];
    if (typeof fromDoc === 'string' && fromDoc) return fromDoc;
  }
  if (Array.isArray(paintOrNode.fills)) {
    for (const f of paintOrNode.fills) {
      if (f && f.type === 'IMAGE' && f.visible !== false) {
        const resolved = resolveImageDataUrl(doc, f);
        if (resolved) return resolved;
      }
    }
  }
  return null;
}

const GENERIC_FONT_FAMILIES = new Set([
  'sans-serif',
  'serif',
  'monospace',
  'cursive',
  'fantasy',
  'system-ui',
  'ui-sans-serif',
  'ui-serif',
  'ui-monospace',
  '-apple-system',
  'blinkmacsystemfont',
]);

/**
 * Formats a font family string for CSS / Canvas2D: quotes multi-word family names
 * and appends appropriate system sans-serif, serif, or monospace fallbacks.
 */
export function formatCssFontFamily(family) {
  const raw = typeof family === 'string' ? family.trim() : '';
  if (!raw) {
    return 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  }
  const tokens = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    return 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  }

  let hasGenericFallback = false;
  const formatted = tokens.map((tok) => {
    const unquoted = tok.replace(/^["']|["']$/g, '').trim();
    const lower = unquoted.toLowerCase();
    if (GENERIC_FONT_FAMILIES.has(lower)) {
      if (
        lower === 'sans-serif' ||
        lower === 'serif' ||
        lower === 'monospace' ||
        lower === 'cursive' ||
        lower === 'fantasy'
      ) {
        hasGenericFallback = true;
      }
      return unquoted;
    }
    if (/[\s\d:/().]/.test(unquoted) && !/^[a-zA-Z_-]+$/.test(unquoted)) {
      return '"' + unquoted.replace(/"/g, '\\"') + '"';
    }
    return unquoted;
  });

  if (!hasGenericFallback) {
    const firstLower = tokens[0].replace(/^["']|["']$/g, '').toLowerCase();
    if (/(mono|code|courier|consolas|menlo|jetbrains)/i.test(firstLower)) {
      formatted.push('ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'monospace');
    } else if (
      /(serif|georgia|times|garamond|playfair|merriweather|baskerville)/i.test(firstLower) &&
      !/sans/i.test(firstLower)
    ) {
      formatted.push('Georgia', '"Times New Roman"', 'serif');
    } else {
      formatted.push('-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', 'sans-serif');
    }
  }

  const seen = new Set();
  const deduped = [];
  for (const item of formatted) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(item);
    }
  }
  return deduped.join(', ');
}

export function createEmptyPage(name = 'Page 1', overrides = {}) {
  return {
    id:
      typeof overrides.id === 'string' && overrides.id
        ? overrides.id
        : generateId('page'),
    name: typeof name === 'string' && name.trim() ? name : 'Page 1',
    backgroundColor: overrides.backgroundColor
      ? normalizeColor(overrides.backgroundColor)
      : hexToRgba('#16181D', 1),
    viewport: {
      x: finiteNum(overrides.viewport?.x, 120),
      y: finiteNum(overrides.viewport?.y, 90),
      zoom: Math.max(0.02, Math.min(64, finiteNum(overrides.viewport?.zoom, 1))),
    },
    children: Array.isArray(overrides.children)
      ? overrides.children.map(normalizeNode)
      : [],
  };
}

/**
 * Creates a fresh empty Figma-compatible document.
 */
export function createEmptyDocument(name = 'Untitled') {
  const now = new Date().toISOString();
  const page = createEmptyPage('Page 1');
  return {
    id: generateId('doc'),
    name: typeof name === 'string' && name.trim() ? name.trim() : 'Untitled',
    createdAt: now,
    updatedAt: now,
    currentPageId: page.id,
    pages: [page],
    comments: [],
    images: {},
  };
}

function normalizeComment(raw, fallbackPageId) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : generateId('cmt'),
    pageId: typeof raw.pageId === 'string' && raw.pageId ? raw.pageId : fallbackPageId,
    x: finiteNum(raw.x, 0),
    y: finiteNum(raw.y, 0),
    author: typeof raw.author === 'string' && raw.author ? raw.author : 'Designer',
    text: typeof raw.text === 'string' ? raw.text : '',
    resolved: Boolean(raw.resolved),
    createdAt:
      typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
    replies: Array.isArray(raw.replies)
      ? raw.replies.map((r) => ({
          id: typeof r?.id === 'string' && r.id ? r.id : generateId('reply'),
          author: typeof r?.author === 'string' && r.author ? r.author : 'Designer',
          text: typeof r?.text === 'string' ? r.text : '',
          createdAt:
            typeof r?.createdAt === 'string'
              ? r.createdAt
              : new Date().toISOString(),
        }))
      : [],
  };
}

/**
 * Normalizes any raw or partial document object into a canonical Document.
 */
export function normalizeDocument(rawDoc) {
  const now = new Date().toISOString();
  if (!rawDoc || typeof rawDoc !== 'object') {
    return createEmptyDocument('Untitled');
  }

  const rawPages =
    Array.isArray(rawDoc.pages) && rawDoc.pages.length > 0
      ? rawDoc.pages
      : [createEmptyPage('Page 1')];

  const pages = rawPages.map((p, idx) =>
    createEmptyPage(p?.name || `Page ${idx + 1}`, {
      id: p?.id,
      backgroundColor: p?.backgroundColor,
      viewport: p?.viewport,
      children: p?.children,
    })
  );

  const currentPageId = pages.some((p) => p.id === rawDoc.currentPageId)
    ? rawDoc.currentPageId
    : pages[0].id;

  const images = {};
  if (
    rawDoc.images &&
    typeof rawDoc.images === 'object' &&
    !Array.isArray(rawDoc.images)
  ) {
    for (const [k, v] of Object.entries(rawDoc.images)) {
      if (typeof v === 'string') {
        images[k] = v;
      }
    }
  }

  const comments = Array.isArray(rawDoc.comments)
    ? rawDoc.comments.map((c) => normalizeComment(c, currentPageId)).filter(Boolean)
    : [];

  return {
    id: typeof rawDoc.id === 'string' && rawDoc.id ? rawDoc.id : generateId('doc'),
    name:
      typeof rawDoc.name === 'string' && rawDoc.name.trim()
        ? rawDoc.name.trim()
        : 'Untitled',
    createdAt: typeof rawDoc.createdAt === 'string' ? rawDoc.createdAt : now,
    updatedAt: typeof rawDoc.updatedAt === 'string' ? rawDoc.updatedAt : now,
    currentPageId,
    pages,
    comments,
    images,
    ...(Number.isFinite(Number(rawDoc.revision))
      ? { revision: Math.max(0, Math.floor(Number(rawDoc.revision))) }
      : {}),
  };
}

// ---------- Starter Document Templates ----------

function buildMobileAppTemplate() {
  const now = new Date().toISOString();
  const homeFrame = createDefaultNode('FRAME', {
    name: 'iPhone 15 — Home',
    x: 0,
    y: 0,
    width: 390,
    height: 844,
    cornerRadius: 40,
    clipsContent: true,
    fills: [makeSolidPaint('#F8FAFC')],
    effects: [makeDropShadow('#000000', 0.24, 0, 20, 48, 0)],
    children: [
      createDefaultNode('TEXT', {
        name: 'Time',
        x: 28,
        y: 18,
        width: 56,
        height: 20,
        characters: '9:41',
        fontWeight: 600,
        fontSize: 15,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('RECTANGLE', {
        name: 'Dynamic Island',
        x: 135,
        y: 12,
        width: 120,
        height: 30,
        cornerRadius: 15,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('RECTANGLE', {
        name: 'Battery',
        x: 334,
        y: 21,
        width: 26,
        height: 12,
        cornerRadius: 4,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('TEXT', {
        name: 'Greeting',
        x: 24,
        y: 74,
        width: 200,
        height: 20,
        characters: 'Good morning, Maya',
        fontWeight: 500,
        fontSize: 14,
        fills: [makeSolidPaint('#64748B')],
      }),
      createDefaultNode('TEXT', {
        name: 'Screen Title',
        x: 24,
        y: 98,
        width: 260,
        height: 36,
        characters: 'Design Pulse',
        fontWeight: 700,
        fontSize: 28,
        letterSpacing: -0.5,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('ELLIPSE', {
        name: 'Profile Avatar',
        x: 322,
        y: 78,
        width: 44,
        height: 44,
        fills: [
          makeGradientPaint('GRADIENT_LINEAR', [
            { position: 0, color: '#2563EB' },
            { position: 1, color: '#6366F1' },
          ]),
        ],
        strokes: [makeStroke('#FFFFFF', 2, 'OUTSIDE')],
        effects: [makeDropShadow('#2563EB', 0.25, 0, 6, 14, 0)],
      }),
      createDefaultNode('FRAME', {
        name: 'Hero Balance Card',
        x: 24,
        y: 154,
        width: 342,
        height: 184,
        cornerRadius: 24,
        clipsContent: true,
        fills: [
          makeGradientPaint(
            'GRADIENT_LINEAR',
            [
              { position: 0, color: '#3B82F6' },
              { position: 0.55, color: '#2563EB' },
              { position: 1, color: '#1E3A8A' },
            ],
            [
              { x: 0, y: 0 },
              { x: 1, y: 1 },
              { x: 0, y: 1 },
            ]
          ),
        ],
        effects: [makeDropShadow('#1D4ED8', 0.28, 0, 14, 28, 0)],
        children: [
          createDefaultNode('ELLIPSE', {
            name: 'Card Glow',
            x: 220,
            y: -40,
            width: 180,
            height: 180,
            fills: [makeSolidPaint('#FFFFFF', 0.14)],
          }),
          createDefaultNode('TEXT', {
            name: 'Card Label',
            x: 24,
            y: 24,
            width: 180,
            height: 20,
            characters: 'AVAILABLE BALANCE',
            fontWeight: 600,
            fontSize: 11,
            letterSpacing: 0.8,
            fills: [makeSolidPaint('#DBEAFE')],
          }),
          createDefaultNode('TEXT', {
            name: 'Card Value',
            x: 24,
            y: 52,
            width: 240,
            height: 44,
            characters: '$24,860.00',
            fontWeight: 700,
            fontSize: 34,
            letterSpacing: -0.8,
            fills: [makeSolidPaint('#FFFFFF')],
          }),
          createDefaultNode('FRAME', {
            name: 'Transfer CTA',
            x: 24,
            y: 120,
            width: 132,
            height: 40,
            cornerRadius: 12,
            layoutMode: 'HORIZONTAL',
            padding: { top: 10, right: 16, bottom: 10, left: 16 },
            fills: [makeSolidPaint('#FFFFFF')],
            children: [
              createDefaultNode('TEXT', {
                name: 'CTA Label',
                x: 16,
                y: 10,
                width: 100,
                height: 20,
                characters: 'Send Money',
                fontWeight: 600,
                fontSize: 13,
                textAlignHorizontal: 'CENTER',
                fills: [makeSolidPaint('#1D4ED8')],
              }),
            ],
          }),
          createDefaultNode('FRAME', {
            name: 'Delta Pill',
            x: 252,
            y: 124,
            width: 66,
            height: 30,
            cornerRadius: 15,
            fills: [makeSolidPaint('#FFFFFF', 0.2)],
            children: [
              createDefaultNode('TEXT', {
                name: 'Delta',
                x: 8,
                y: 7,
                width: 50,
                height: 16,
                characters: '+12.4%',
                fontWeight: 600,
                fontSize: 12,
                textAlignHorizontal: 'CENTER',
                fills: [makeSolidPaint('#FFFFFF')],
              }),
            ],
          }),
        ],
      }),
      createDefaultNode('TEXT', {
        name: 'Section Actions',
        x: 24,
        y: 364,
        width: 160,
        height: 22,
        characters: 'Quick Actions',
        fontWeight: 600,
        fontSize: 16,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('FRAME', {
        name: 'Action Card 1',
        x: 24,
        y: 398,
        width: 106,
        height: 98,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        effects: [makeDropShadow('#0F172A', 0.06, 0, 4, 12, 0)],
        children: [
          createDefaultNode('ELLIPSE', {
            name: 'Icon Bg',
            x: 33,
            y: 16,
            width: 40,
            height: 40,
            fills: [makeSolidPaint('#EFF6FF')],
          }),
          createDefaultNode('STAR', {
            name: 'Star Icon',
            x: 43,
            y: 26,
            width: 20,
            height: 20,
            pointCount: 5,
            innerRadiusRatio: 0.42,
            fills: [makeSolidPaint('#2563EB')],
          }),
          createDefaultNode('TEXT', {
            name: 'Label',
            x: 10,
            y: 68,
            width: 86,
            height: 18,
            characters: 'Rewards',
            fontWeight: 600,
            fontSize: 12,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#334155')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Action Card 2',
        x: 142,
        y: 398,
        width: 106,
        height: 98,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        effects: [makeDropShadow('#0F172A', 0.06, 0, 4, 12, 0)],
        children: [
          createDefaultNode('ELLIPSE', {
            name: 'Icon Bg',
            x: 33,
            y: 16,
            width: 40,
            height: 40,
            fills: [makeSolidPaint('#ECFDF5')],
          }),
          createDefaultNode('ARROW', {
            name: 'Arrow Icon',
            x: 43,
            y: 36,
            width: 20,
            height: 0,
            strokes: [makeStroke('#10B981', 2.5, 'CENTER')],
            arrowEnd: 'TRIANGLE',
          }),
          createDefaultNode('TEXT', {
            name: 'Label',
            x: 10,
            y: 68,
            width: 86,
            height: 18,
            characters: 'Transfer',
            fontWeight: 600,
            fontSize: 12,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#334155')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Action Card 3',
        x: 260,
        y: 398,
        width: 106,
        height: 98,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        effects: [makeDropShadow('#0F172A', 0.06, 0, 4, 12, 0)],
        children: [
          createDefaultNode('ELLIPSE', {
            name: 'Icon Bg',
            x: 33,
            y: 16,
            width: 40,
            height: 40,
            fills: [makeSolidPaint('#FEF3C7')],
          }),
          createDefaultNode('POLYGON', {
            name: 'Hex Icon',
            x: 43,
            y: 26,
            width: 20,
            height: 20,
            pointCount: 6,
            fills: [makeSolidPaint('#F59E0B')],
          }),
          createDefaultNode('TEXT', {
            name: 'Label',
            x: 10,
            y: 68,
            width: 86,
            height: 18,
            characters: 'Insights',
            fontWeight: 600,
            fontSize: 12,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#334155')],
          }),
        ],
      }),
      createDefaultNode('TEXT', {
        name: 'Section Activity',
        x: 24,
        y: 522,
        width: 180,
        height: 22,
        characters: 'Recent Activity',
        fontWeight: 600,
        fontSize: 16,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('FRAME', {
        name: 'Transaction Row 1',
        x: 24,
        y: 556,
        width: 342,
        height: 68,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        children: [
          createDefaultNode('RECTANGLE', {
            name: 'Merchant Icon',
            x: 14,
            y: 14,
            width: 40,
            height: 40,
            cornerRadius: 12,
            fills: [makeSolidPaint('#EEF2FF')],
          }),
          createDefaultNode('TEXT', {
            name: 'Title',
            x: 68,
            y: 15,
            width: 160,
            height: 20,
            characters: 'Cloud Hosting',
            fontWeight: 600,
            fontSize: 14,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('TEXT', {
            name: 'Subtitle',
            x: 68,
            y: 36,
            width: 160,
            height: 18,
            characters: 'Today, 10:24 AM',
            fontWeight: 400,
            fontSize: 12,
            fills: [makeSolidPaint('#64748B')],
          }),
          createDefaultNode('TEXT', {
            name: 'Amount',
            x: 240,
            y: 23,
            width: 86,
            height: 22,
            characters: '-$84.00',
            fontWeight: 600,
            fontSize: 14,
            textAlignHorizontal: 'RIGHT',
            fills: [makeSolidPaint('#0F172A')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Transaction Row 2',
        x: 24,
        y: 636,
        width: 342,
        height: 68,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        children: [
          createDefaultNode('RECTANGLE', {
            name: 'Merchant Icon',
            x: 14,
            y: 14,
            width: 40,
            height: 40,
            cornerRadius: 12,
            fills: [makeSolidPaint('#ECFDF5')],
          }),
          createDefaultNode('TEXT', {
            name: 'Title',
            x: 68,
            y: 15,
            width: 160,
            height: 20,
            characters: 'Client Retainer',
            fontWeight: 600,
            fontSize: 14,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('TEXT', {
            name: 'Subtitle',
            x: 68,
            y: 36,
            width: 160,
            height: 18,
            characters: 'Yesterday',
            fontWeight: 400,
            fontSize: 12,
            fills: [makeSolidPaint('#64748B')],
          }),
          createDefaultNode('TEXT', {
            name: 'Amount',
            x: 240,
            y: 23,
            width: 86,
            height: 22,
            characters: '+$3,200.00',
            fontWeight: 600,
            fontSize: 14,
            textAlignHorizontal: 'RIGHT',
            fills: [makeSolidPaint('#059669')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Tab Bar',
        x: 24,
        y: 744,
        width: 342,
        height: 64,
        cornerRadius: 24,
        fills: [makeSolidPaint('#0F172A')],
        effects: [makeDropShadow('#0F172A', 0.25, 0, 12, 24, 0)],
        children: [
          createDefaultNode('RECTANGLE', {
            name: 'Home Active Pill',
            x: 14,
            y: 14,
            width: 92,
            height: 36,
            cornerRadius: 18,
            fills: [makeSolidPaint('#2563EB')],
          }),
          createDefaultNode('TEXT', {
            name: 'Tab Home',
            x: 14,
            y: 23,
            width: 92,
            height: 18,
            characters: 'Home',
            fontWeight: 600,
            fontSize: 12,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#FFFFFF')],
          }),
          createDefaultNode('TEXT', {
            name: 'Tab Stats',
            x: 125,
            y: 23,
            width: 92,
            height: 18,
            characters: 'Stats',
            fontWeight: 500,
            fontSize: 12,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#94A3B8')],
          }),
          createDefaultNode('TEXT', {
            name: 'Tab Wallet',
            x: 236,
            y: 23,
            width: 92,
            height: 18,
            characters: 'Cards',
            fontWeight: 500,
            fontSize: 12,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#94A3B8')],
          }),
        ],
      }),
    ],
  });

  const analyticsFrame = createDefaultNode('FRAME', {
    name: 'iPhone 15 — Analytics',
    x: 454,
    y: 0,
    width: 390,
    height: 844,
    cornerRadius: 40,
    clipsContent: true,
    fills: [makeSolidPaint('#0F172A')],
    effects: [makeDropShadow('#000000', 0.28, 0, 20, 48, 0)],
    children: [
      createDefaultNode('TEXT', {
        name: 'Header',
        x: 24,
        y: 66,
        width: 240,
        height: 34,
        characters: 'Monthly Spend',
        fontWeight: 700,
        fontSize: 26,
        fills: [makeSolidPaint('#FFFFFF')],
      }),
      createDefaultNode('TEXT', {
        name: 'Big Metric',
        x: 24,
        y: 112,
        width: 220,
        height: 44,
        characters: '$4,820',
        fontWeight: 700,
        fontSize: 38,
        fills: [makeSolidPaint('#FFFFFF')],
      }),
      createDefaultNode('FRAME', {
        name: 'Chart Surface',
        x: 24,
        y: 186,
        width: 342,
        height: 280,
        cornerRadius: 24,
        fills: [makeSolidPaint('#1E293B')],
        strokes: [makeStroke('#334155', 1, 'INSIDE')],
        children: [
          createDefaultNode('RECTANGLE', {
            name: 'Bar Jan',
            x: 28,
            y: 130,
            width: 32,
            height: 110,
            cornerRadius: 8,
            fills: [makeSolidPaint('#334155')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Bar Feb',
            x: 78,
            y: 96,
            width: 32,
            height: 144,
            cornerRadius: 8,
            fills: [makeSolidPaint('#334155')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Bar Mar',
            x: 128,
            y: 118,
            width: 32,
            height: 122,
            cornerRadius: 8,
            fills: [makeSolidPaint('#334155')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Bar Apr',
            x: 178,
            y: 52,
            width: 32,
            height: 188,
            cornerRadius: 8,
            fills: [
              makeGradientPaint('GRADIENT_LINEAR', [
                { position: 0, color: '#38BDF8' },
                { position: 1, color: '#2563EB' },
              ]),
            ],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Bar May',
            x: 228,
            y: 86,
            width: 32,
            height: 154,
            cornerRadius: 8,
            fills: [makeSolidPaint('#334155')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Bar Jun',
            x: 278,
            y: 72,
            width: 32,
            height: 168,
            cornerRadius: 8,
            fills: [makeSolidPaint('#334155')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Primary Button',
        x: 24,
        y: 736,
        width: 342,
        height: 54,
        cornerRadius: 16,
        fills: [
          makeGradientPaint('GRADIENT_LINEAR', [
            { position: 0, color: '#3B82F6' },
            { position: 1, color: '#2563EB' },
          ]),
        ],
        effects: [makeDropShadow('#2563EB', 0.35, 0, 10, 24, 0)],
        children: [
          createDefaultNode('TEXT', {
            name: 'Button Text',
            x: 24,
            y: 17,
            width: 294,
            height: 20,
            characters: 'Export Monthly Report',
            fontWeight: 600,
            fontSize: 15,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#FFFFFF')],
          }),
        ],
      }),
    ],
  });

  const mainPage = createEmptyPage('Mobile Screens', {
    children: [homeFrame, analyticsFrame],
    viewport: { x: 80, y: 40, zoom: 0.72 },
  });

  const componentsPage = createEmptyPage('Components', {
    children: [
      createDefaultNode('FRAME', {
        name: 'Button Variants',
        x: 0,
        y: 0,
        width: 420,
        height: 180,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        children: [
          createDefaultNode('RECTANGLE', {
            name: 'Primary Pill',
            x: 24,
            y: 24,
            width: 160,
            height: 44,
            cornerRadius: 12,
            fills: [makeSolidPaint('#2563EB')],
          }),
          createDefaultNode('TEXT', {
            name: 'Primary Label',
            x: 24,
            y: 37,
            width: 160,
            height: 20,
            characters: 'Continue',
            fontWeight: 600,
            fontSize: 14,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#FFFFFF')],
          }),
        ],
      }),
    ],
  });

  return {
    id: generateId('doc'),
    name: 'Mobile App UI',
    createdAt: now,
    updatedAt: now,
    currentPageId: mainPage.id,
    pages: [mainPage, componentsPage],
    comments: [],
    images: {},
  };
}

function buildDashboardTemplate() {
  const now = new Date().toISOString();

  const kpis = [
    { label: 'Monthly Revenue', value: '$128,450', delta: '+18.2%', accent: '#2563EB' },
    { label: 'Active Workspaces', value: '8,412', delta: '+9.4%', accent: '#10B981' },
    { label: 'Trial Conversion', value: '24.6%', delta: '+3.1%', accent: '#6366F1' },
    { label: 'P95 API Latency', value: '42 ms', delta: '-6.8%', accent: '#F59E0B' },
  ];

  const kpiNodes = kpis.map((item, idx) =>
    createDefaultNode('FRAME', {
      name: `KPI Card — ${item.label}`,
      x: 272 + idx * 286,
      y: 96,
      width: 266,
      height: 128,
      cornerRadius: 16,
      fills: [makeSolidPaint('#FFFFFF')],
      strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
      effects: [makeDropShadow('#0F172A', 0.05, 0, 4, 16, 0)],
      children: [
        createDefaultNode('RECTANGLE', {
          name: 'Accent Strip',
          x: 20,
          y: 20,
          width: 4,
          height: 22,
          cornerRadius: 2,
          fills: [makeSolidPaint(item.accent)],
        }),
        createDefaultNode('TEXT', {
          name: 'Metric Label',
          x: 34,
          y: 22,
          width: 180,
          height: 18,
          characters: item.label,
          fontWeight: 500,
          fontSize: 13,
          fills: [makeSolidPaint('#64748B')],
        }),
        createDefaultNode('TEXT', {
          name: 'Metric Value',
          x: 20,
          y: 54,
          width: 180,
          height: 36,
          characters: item.value,
          fontWeight: 700,
          fontSize: 28,
          fills: [makeSolidPaint('#0F172A')],
        }),
        createDefaultNode('TEXT', {
          name: 'Delta',
          x: 20,
          y: 94,
          width: 160,
          height: 18,
          characters: `${item.delta} vs last mo`,
          fontWeight: 600,
          fontSize: 12,
          fills: [makeSolidPaint(item.accent)],
        }),
      ],
    })
  );

  const dashboardFrame = createDefaultNode('FRAME', {
    name: 'Analytics Dashboard 1440',
    x: 0,
    y: 0,
    width: 1440,
    height: 900,
    cornerRadius: 12,
    clipsContent: true,
    fills: [makeSolidPaint('#F8FAFC')],
    effects: [makeDropShadow('#000000', 0.2, 0, 16, 40, 0)],
    children: [
      createDefaultNode('FRAME', {
        name: 'Sidebar',
        x: 0,
        y: 0,
        width: 240,
        height: 900,
        fills: [makeSolidPaint('#0F172A')],
        children: [
          createDefaultNode('POLYGON', {
            name: 'Brand Mark',
            x: 24,
            y: 24,
            width: 28,
            height: 28,
            pointCount: 6,
            fills: [makeSolidPaint('#2563EB')],
          }),
          createDefaultNode('TEXT', {
            name: 'Brand Title',
            x: 64,
            y: 28,
            width: 140,
            height: 22,
            characters: 'TelemetryOS',
            fontWeight: 700,
            fontSize: 16,
            fills: [makeSolidPaint('#FFFFFF')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Active Nav Pill',
            x: 16,
            y: 84,
            width: 208,
            height: 40,
            cornerRadius: 10,
            fills: [makeSolidPaint('#1E293B')],
          }),
          createDefaultNode('TEXT', {
            name: 'Nav Overview',
            x: 32,
            y: 95,
            width: 160,
            height: 18,
            characters: 'Overview',
            fontWeight: 600,
            fontSize: 14,
            fills: [makeSolidPaint('#FFFFFF')],
          }),
          createDefaultNode('TEXT', {
            name: 'Nav Revenue',
            x: 32,
            y: 142,
            width: 160,
            height: 18,
            characters: 'Revenue & Billing',
            fontWeight: 500,
            fontSize: 14,
            fills: [makeSolidPaint('#94A3B8')],
          }),
          createDefaultNode('TEXT', {
            name: 'Nav Funnels',
            x: 32,
            y: 182,
            width: 160,
            height: 18,
            characters: 'Acquisition Funnels',
            fontWeight: 500,
            fontSize: 14,
            fills: [makeSolidPaint('#94A3B8')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Top Header',
        x: 240,
        y: 0,
        width: 1200,
        height: 68,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        children: [
          createDefaultNode('TEXT', {
            name: 'Page Heading',
            x: 32,
            y: 21,
            width: 260,
            height: 26,
            characters: 'Executive Overview',
            fontWeight: 700,
            fontSize: 20,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Date Filter Pill',
            x: 940,
            y: 16,
            width: 136,
            height: 36,
            cornerRadius: 8,
            fills: [makeSolidPaint('#F1F5F9')],
            strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
          }),
          createDefaultNode('TEXT', {
            name: 'Date Text',
            x: 952,
            y: 25,
            width: 112,
            height: 18,
            characters: 'Last 30 days',
            fontWeight: 500,
            fontSize: 13,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#334155')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Export CTA',
            x: 1090,
            y: 16,
            width: 82,
            height: 36,
            cornerRadius: 8,
            fills: [makeSolidPaint('#2563EB')],
          }),
          createDefaultNode('TEXT', {
            name: 'Export Text',
            x: 1090,
            y: 25,
            width: 82,
            height: 18,
            characters: 'Share',
            fontWeight: 600,
            fontSize: 13,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#FFFFFF')],
          }),
        ],
      }),
      ...kpiNodes,
      createDefaultNode('FRAME', {
        name: 'Revenue Trend Card',
        x: 272,
        y: 252,
        width: 740,
        height: 356,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        effects: [makeDropShadow('#0F172A', 0.05, 0, 4, 16, 0)],
        children: [
          createDefaultNode('TEXT', {
            name: 'Chart Title',
            x: 24,
            y: 22,
            width: 240,
            height: 22,
            characters: 'Net Recurring Revenue',
            fontWeight: 600,
            fontSize: 16,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('LINE', {
            name: 'Gridline 1',
            x: 24,
            y: 110,
            width: 692,
            height: 0,
            strokes: [makeStroke('#E2E8F0', 1, 'CENTER', [4, 4])],
          }),
          createDefaultNode('LINE', {
            name: 'Gridline 2',
            x: 24,
            y: 190,
            width: 692,
            height: 0,
            strokes: [makeStroke('#E2E8F0', 1, 'CENTER', [4, 4])],
          }),
          createDefaultNode('LINE', {
            name: 'Gridline 3',
            x: 24,
            y: 270,
            width: 692,
            height: 0,
            strokes: [makeStroke('#CBD5E1', 1, 'CENTER')],
          }),
          createDefaultNode('VECTOR', {
            name: 'Revenue Curve',
            x: 36,
            y: 96,
            width: 660,
            height: 160,
            fills: [],
            strokes: [makeStroke('#2563EB', 3, 'CENTER')],
            paths: [
              {
                closed: false,
                points: [
                  { x: 0, y: 140, handleIn: null, handleOut: { x: 70, y: -10 } },
                  { x: 160, y: 98, handleIn: { x: -50, y: 18 }, handleOut: { x: 60, y: -22 } },
                  { x: 330, y: 74, handleIn: { x: -60, y: 20 }, handleOut: { x: 60, y: 10 } },
                  { x: 495, y: 42, handleIn: { x: -60, y: 20 }, handleOut: { x: 60, y: -15 } },
                  { x: 660, y: 12, handleIn: { x: -55, y: 15 }, handleOut: null },
                ],
              },
            ],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Channel Mix Card',
        x: 1036,
        y: 252,
        width: 368,
        height: 356,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        effects: [makeDropShadow('#0F172A', 0.05, 0, 4, 16, 0)],
        children: [
          createDefaultNode('TEXT', {
            name: 'Mix Title',
            x: 24,
            y: 22,
            width: 240,
            height: 22,
            characters: 'Plan Breakdown',
            fontWeight: 600,
            fontSize: 16,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('ELLIPSE', {
            name: 'Ring Outer',
            x: 94,
            y: 74,
            width: 180,
            height: 180,
            fills: [
              makeGradientPaint('GRADIENT_RADIAL', [
                { position: 0, color: '#38BDF8' },
                { position: 1, color: '#2563EB' },
              ]),
            ],
          }),
          createDefaultNode('ELLIPSE', {
            name: 'Ring Inner',
            x: 134,
            y: 114,
            width: 100,
            height: 100,
            fills: [makeSolidPaint('#FFFFFF')],
          }),
          createDefaultNode('TEXT', {
            name: 'Center Share',
            x: 134,
            y: 152,
            width: 100,
            height: 26,
            characters: '68% Pro',
            fontWeight: 700,
            fontSize: 16,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('TEXT', {
            name: 'Legend',
            x: 24,
            y: 286,
            width: 320,
            height: 20,
            characters: 'Pro 68%   •   Enterprise 22%   •   Starter 10%',
            fontWeight: 500,
            fontSize: 13,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#475569')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Recent Upgrades Table',
        x: 272,
        y: 632,
        width: 1132,
        height: 236,
        cornerRadius: 16,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        effects: [makeDropShadow('#0F172A', 0.05, 0, 4, 16, 0)],
        children: [
          createDefaultNode('TEXT', {
            name: 'Table Heading',
            x: 24,
            y: 20,
            width: 240,
            height: 22,
            characters: 'Recent Account Upgrades',
            fontWeight: 600,
            fontSize: 16,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('RECTANGLE', {
            name: 'Header Bar',
            x: 24,
            y: 56,
            width: 1084,
            height: 36,
            cornerRadius: 8,
            fills: [makeSolidPaint('#F8FAFC')],
          }),
          createDefaultNode('TEXT', {
            name: 'Row 1 Text',
            x: 36,
            y: 110,
            width: 800,
            height: 20,
            characters: 'Northwind Labs   —   Enterprise Annual   —   $18,000/yr',
            fontWeight: 500,
            fontSize: 14,
            fills: [makeSolidPaint('#1E293B')],
          }),
          createDefaultNode('TEXT', {
            name: 'Row 2 Text',
            x: 36,
            y: 152,
            width: 800,
            height: 20,
            characters: 'Studio Forma     —   Pro Team (24 seats) —   $4,320/yr',
            fontWeight: 500,
            fontSize: 14,
            fills: [makeSolidPaint('#1E293B')],
          }),
        ],
      }),
    ],
  });

  const page = createEmptyPage('SaaS Dashboard', {
    children: [dashboardFrame],
    viewport: { x: 40, y: 40, zoom: 0.56 },
  });

  return {
    id: generateId('doc'),
    name: 'Analytics Dashboard',
    createdAt: now,
    updatedAt: now,
    currentPageId: page.id,
    pages: [page],
    comments: [],
    images: {},
  };
}

function buildDesignSystemTemplate() {
  const now = new Date().toISOString();

  const swatches = [
    { name: 'Primary / 500', hex: '#2563EB' },
    { name: 'Primary / 600', hex: '#1D4ED8' },
    { name: 'Indigo / 500', hex: '#6366F1' },
    { name: 'Success / 500', hex: '#10B981' },
    { name: 'Warning / 500', hex: '#F59E0B' },
    { name: 'Danger / 500', hex: '#EF4444' },
    { name: 'Neutral / 900', hex: '#0F172A' },
    { name: 'Neutral / 500', hex: '#64748B' },
    { name: 'Neutral / 100', hex: '#F1F5F9' },
  ];

  const swatchNodes = swatches.map((sw, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    const x = 32 + col * 144;
    const y = 84 + row * 136;
    return createDefaultNode('FRAME', {
      name: `Swatch ${sw.name}`,
      x,
      y,
      width: 128,
      height: 118,
      cornerRadius: 12,
      fills: [makeSolidPaint('#FFFFFF')],
      strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
      children: [
        createDefaultNode('RECTANGLE', {
          name: 'Color Chip',
          x: 8,
          y: 8,
          width: 112,
          height: 68,
          cornerRadius: 8,
          fills: [makeSolidPaint(sw.hex)],
        }),
        createDefaultNode('TEXT', {
          name: 'Token Name',
          x: 10,
          y: 82,
          width: 108,
          height: 16,
          characters: sw.name,
          fontWeight: 600,
          fontSize: 11,
          fills: [makeSolidPaint('#0F172A')],
        }),
        createDefaultNode('TEXT', {
          name: 'Hex Code',
          x: 10,
          y: 98,
          width: 108,
          height: 14,
          characters: sw.hex,
          fontWeight: 400,
          fontSize: 11,
          fills: [makeSolidPaint('#64748B')],
        }),
      ],
    });
  });

  const colorsFrame = createDefaultNode('FRAME', {
    name: '01 · Color Tokens',
    x: 0,
    y: 0,
    width: 480,
    height: 520,
    cornerRadius: 20,
    fills: [makeSolidPaint('#FFFFFF')],
    effects: [makeDropShadow('#000000', 0.16, 0, 12, 32, 0)],
    children: [
      createDefaultNode('TEXT', {
        name: 'Board Title',
        x: 32,
        y: 28,
        width: 300,
        height: 28,
        characters: 'Color Palette',
        fontWeight: 700,
        fontSize: 22,
        fills: [makeSolidPaint('#0F172A')],
      }),
      ...swatchNodes,
    ],
  });

  const typeFrame = createDefaultNode('FRAME', {
    name: '02 · Typography Scale',
    x: 520,
    y: 0,
    width: 500,
    height: 520,
    cornerRadius: 20,
    fills: [makeSolidPaint('#FFFFFF')],
    effects: [makeDropShadow('#000000', 0.16, 0, 12, 32, 0)],
    children: [
      createDefaultNode('TEXT', {
        name: 'Board Title',
        x: 32,
        y: 28,
        width: 300,
        height: 28,
        characters: 'Typography Scale',
        fontWeight: 700,
        fontSize: 22,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('TEXT', {
        name: 'Display XL',
        x: 32,
        y: 88,
        width: 436,
        height: 48,
        characters: 'Display 36 / Bold',
        fontWeight: 700,
        fontSize: 36,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('TEXT', {
        name: 'Heading H1',
        x: 32,
        y: 162,
        width: 436,
        height: 36,
        characters: 'Heading H1 26 / SemiBold',
        fontWeight: 600,
        fontSize: 26,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('TEXT', {
        name: 'Heading H2',
        x: 32,
        y: 222,
        width: 436,
        height: 28,
        characters: 'Heading H2 20 / SemiBold',
        fontWeight: 600,
        fontSize: 20,
        fills: [makeSolidPaint('#1E293B')],
      }),
      createDefaultNode('TEXT', {
        name: 'Body Regular',
        x: 32,
        y: 278,
        width: 436,
        height: 48,
        characters:
          'Body 15 / Regular — Crisp, readable hierarchy for product interfaces and inspectors.',
        fontWeight: 400,
        fontSize: 15,
        lineHeight: 1.5,
        fills: [makeSolidPaint('#475569')],
      }),
      createDefaultNode('TEXT', {
        name: 'Caption Mono',
        x: 32,
        y: 356,
        width: 436,
        height: 20,
        characters: 'CAPTION 12 / MEDIUM · LETTER SPACING +0.4',
        fontWeight: 500,
        fontSize: 12,
        letterSpacing: 0.4,
        fills: [makeSolidPaint('#64748B')],
      }),
    ],
  });

  const componentsFrame = createDefaultNode('FRAME', {
    name: '03 · UI Components',
    x: 1060,
    y: 0,
    width: 520,
    height: 520,
    cornerRadius: 20,
    fills: [makeSolidPaint('#FFFFFF')],
    effects: [makeDropShadow('#000000', 0.16, 0, 12, 32, 0)],
    children: [
      createDefaultNode('TEXT', {
        name: 'Board Title',
        x: 32,
        y: 28,
        width: 300,
        height: 28,
        characters: 'Core Components',
        fontWeight: 700,
        fontSize: 22,
        fills: [makeSolidPaint('#0F172A')],
      }),
      createDefaultNode('FRAME', {
        name: 'Button / Primary',
        x: 32,
        y: 88,
        width: 148,
        height: 42,
        cornerRadius: 10,
        fills: [
          makeGradientPaint('GRADIENT_LINEAR', [
            { position: 0, color: '#2563EB' },
            { position: 1, color: '#1D4ED8' },
          ]),
        ],
        effects: [makeDropShadow('#2563EB', 0.25, 0, 6, 16, 0)],
        children: [
          createDefaultNode('TEXT', {
            name: 'Label',
            x: 16,
            y: 12,
            width: 116,
            height: 18,
            characters: 'Primary Action',
            fontWeight: 600,
            fontSize: 13,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#FFFFFF')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Button / Secondary',
        x: 196,
        y: 88,
        width: 148,
        height: 42,
        cornerRadius: 10,
        fills: [makeSolidPaint('#F1F5F9')],
        strokes: [makeStroke('#CBD5E1', 1, 'INSIDE')],
        children: [
          createDefaultNode('TEXT', {
            name: 'Label',
            x: 16,
            y: 12,
            width: 116,
            height: 18,
            characters: 'Secondary',
            fontWeight: 600,
            fontSize: 13,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#0F172A')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Input / Focused',
        x: 32,
        y: 162,
        width: 320,
        height: 44,
        cornerRadius: 10,
        fills: [makeSolidPaint('#FFFFFF')],
        strokes: [makeStroke('#2563EB', 2, 'INSIDE')],
        effects: [makeDropShadow('#2563EB', 0.16, 0, 0, 0, 3)],
        children: [
          createDefaultNode('TEXT', {
            name: 'Value',
            x: 14,
            y: 13,
            width: 280,
            height: 18,
            characters: 'design-system@acme.io',
            fontWeight: 400,
            fontSize: 14,
            fills: [makeSolidPaint('#0F172A')],
          }),
        ],
      }),
      createDefaultNode('FRAME', {
        name: 'Feature Card',
        x: 32,
        y: 238,
        width: 456,
        height: 220,
        cornerRadius: 16,
        fills: [makeSolidPaint('#F8FAFC')],
        strokes: [makeStroke('#E2E8F0', 1, 'INSIDE')],
        children: [
          createDefaultNode('RECTANGLE', {
            name: 'Badge',
            x: 24,
            y: 24,
            width: 72,
            height: 24,
            cornerRadius: 12,
            fills: [makeSolidPaint('#DBEAFE')],
          }),
          createDefaultNode('TEXT', {
            name: 'Badge Label',
            x: 24,
            y: 28,
            width: 72,
            height: 16,
            characters: 'v2.4',
            fontWeight: 600,
            fontSize: 11,
            textAlignHorizontal: 'CENTER',
            fills: [makeSolidPaint('#1D4ED8')],
          }),
          createDefaultNode('TEXT', {
            name: 'Card Title',
            x: 24,
            y: 66,
            width: 380,
            height: 26,
            characters: 'Composable Surface Primitives',
            fontWeight: 700,
            fontSize: 18,
            fills: [makeSolidPaint('#0F172A')],
          }),
          createDefaultNode('TEXT', {
            name: 'Card Copy',
            x: 24,
            y: 102,
            width: 400,
            height: 44,
            characters:
              'Built with semantic color tokens, consistent elevation shadows, and accessible contrast ratios.',
            fontWeight: 400,
            fontSize: 14,
            lineHeight: 1.5,
            fills: [makeSolidPaint('#475569')],
          }),
        ],
      }),
    ],
  });

  const page = createEmptyPage('Foundations & UI Kit', {
    children: [colorsFrame, typeFrame, componentsFrame],
    viewport: { x: 60, y: 120, zoom: 0.56 },
  });

  return {
    id: generateId('doc'),
    name: 'Design System',
    createdAt: now,
    updatedAt: now,
    currentPageId: page.id,
    pages: [page],
    comments: [],
    images: {},
  };
}

/**
 * Creates a rich multi-frame, multi-layer starter Figma document for:
 * 'mobile-app' | 'dashboard' | 'design-system'
 */
export function createStarterDocument(templateId = 'mobile-app') {
  const key = String(templateId || '').toLowerCase().trim();
  if (key === 'dashboard') return buildDashboardTemplate();
  if (key === 'design-system') return buildDesignSystemTemplate();
  if (key === 'mobile-app') return buildMobileAppTemplate();
  return buildMobileAppTemplate();
}
