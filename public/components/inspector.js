import {
  rgbaToHex,
  rgbaToCss,
  findNodeById,
  BLEND_MODES,
  formatCssFontFamily,
} from '/src/model/schema.js';
import { openColorPicker, paintToCssBackground } from './colorPicker.js';

const FONT_FAMILIES = [
  'Inter',
  'system-ui',
  'Arial',
  'Helvetica Neue',
  'Georgia',
  'Times New Roman',
  'JetBrains Mono',
  'Courier New',
];

const FONT_WEIGHTS = [
  { value: 300, label: 'Light (300)' },
  { value: 400, label: 'Regular (400)' },
  { value: 500, label: 'Medium (500)' },
  { value: 600, label: 'SemiBold (600)' },
  { value: 700, label: 'Bold (700)' },
  { value: 800, label: 'ExtraBold (800)' },
];

const CONSTRAINTS_H = [
  { value: 'MIN', label: 'Left' },
  { value: 'CENTER', label: 'Center' },
  { value: 'MAX', label: 'Right' },
  { value: 'STRETCH', label: 'Left & Right' },
  { value: 'SCALE', label: 'Scale' },
];

const CONSTRAINTS_V = [
  { value: 'MIN', label: 'Top' },
  { value: 'CENTER', label: 'Center' },
  { value: 'MAX', label: 'Bottom' },
  { value: 'STRETCH', label: 'Top & Bottom' },
  { value: 'SCALE', label: 'Scale' },
];

const EYE_OPEN_SVG =
  '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M1.5 7C2.8 4.6 4.7 3.5 7 3.5C9.3 3.5 11.2 4.6 12.5 7C11.2 9.4 9.3 10.5 7 10.5C4.7 10.5 2.8 9.4 1.5 7Z" stroke="currentColor" stroke-width="1.2"/><circle cx="7" cy="7" r="1.5" stroke="currentColor" stroke-width="1.2"/></svg>';
const EYE_CLOSED_SVG =
  '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M2 2L12 12M4.5 4.2C5.3 3.7 6.1 3.5 7 3.5C9.3 3.5 11.2 4.6 12.5 7C12 7.9 11.4 8.7 10.6 9.3M8.8 10.2C8.2 10.4 7.6 10.5 7 10.5C4.7 10.5 2.8 9.4 1.5 7C2.1 5.9 2.9 5.1 3.8 4.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
const PLUS_SVG =
  '<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M6 2.2V9.8M2.2 6H9.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const MINUS_SVG =
  '<svg width="11" height="11" viewBox="0 0 12 12" fill="none"><path d="M2.2 6H9.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
const CORNERS_SVG =
  '<svg width="12" height="12" viewBox="0 0 14 14" fill="none"><path d="M2.5 5.5V3.5C2.5 2.95 2.95 2.5 3.5 2.5H5.5M8.5 2.5H10.5C11.05 2.5 11.5 2.95 11.5 3.5V5.5M11.5 8.5V10.5C11.5 11.05 11.05 11.5 10.5 11.5H8.5M5.5 11.5H3.5C2.95 11.5 2.5 11.05 2.5 10.5V8.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';

function roundNum(val, decimals = 1) {
  const n = Number(val) || 0;
  const f = Math.pow(10, decimals);
  return Math.round(n * f) / f;
}

function getPaddingObj(padding) {
  if (typeof padding === 'number') {
    return { top: padding, right: padding, bottom: padding, left: padding };
  }
  if (Array.isArray(padding)) {
    return {
      top: padding[0] ?? 0,
      right: padding[1] ?? padding[0] ?? 0,
      bottom: padding[2] ?? padding[0] ?? 0,
      left: padding[3] ?? padding[1] ?? padding[0] ?? 0,
    };
  }
  if (padding && typeof padding === 'object') {
    return {
      top: padding.top ?? 0,
      right: padding.right ?? 0,
      bottom: padding.bottom ?? 0,
      left: padding.left ?? 0,
    };
  }
  return { top: 0, right: 0, bottom: 0, left: 0 };
}

export function generateCssForNode(node) {
  if (!node) return '/* Select a layer to inspect CSS */';
  const lines = [];
  lines.push(`/* ${node.name || node.type} */`);

  if (node.type === 'TEXT') {
    lines.push(`width: ${Math.round(node.width || 0)}px;`);
    lines.push(`min-height: ${Math.round(node.height || 0)}px;`);
  } else {
    lines.push(`width: ${Math.round(node.width || 0)}px;`);
    lines.push(`height: ${Math.round(node.height || 0)}px;`);
  }

  if (node.rotation) {
    lines.push(`transform: rotate(${roundNum(node.rotation, 1)}deg);`);
  }

  if (typeof node.opacity === 'number' && node.opacity < 1) {
    lines.push(`opacity: ${roundNum(node.opacity, 2)};`);
  }

  if (node.blendMode && node.blendMode !== 'NORMAL') {
    lines.push(`mix-blend-mode: ${node.blendMode.toLowerCase().replace(/_/g, '-')};`);
  }

  // Border radius
  if (node.type !== 'TEXT' && node.type !== 'LINE' && node.type !== 'ARROW') {
    if (Array.isArray(node.cornerRadii) && node.cornerRadii.some((r) => r > 0)) {
      const [tl, tr, br, bl] = node.cornerRadii.map((r) => `${Math.round(r || 0)}px`);
      lines.push(`border-radius: ${tl} ${tr} ${br} ${bl};`);
    } else if (node.cornerRadius > 0) {
      lines.push(`border-radius: ${Math.round(node.cornerRadius)}px;`);
    } else if (node.type === 'ELLIPSE') {
      lines.push(`border-radius: 9999px;`);
    }
  }

  // Auto layout
  if (node.type === 'FRAME' && node.layoutMode && node.layoutMode !== 'NONE') {
    lines.push(`display: flex;`);
    lines.push(`flex-direction: ${node.layoutMode === 'HORIZONTAL' ? 'row' : 'column'};`);
    const jcMap = {
      MIN: 'flex-start',
      CENTER: 'center',
      MAX: 'flex-end',
      SPACE_BETWEEN: 'space-between',
    };
    const aiMap = {
      MIN: 'flex-start',
      CENTER: 'center',
      MAX: 'flex-end',
    };
    if (node.primaryAxisAlignItems && node.primaryAxisAlignItems !== 'MIN') {
      lines.push(`justify-content: ${jcMap[node.primaryAxisAlignItems] || 'flex-start'};`);
    }
    if (node.counterAxisAlignItems && node.counterAxisAlignItems !== 'MIN') {
      lines.push(`align-items: ${aiMap[node.counterAxisAlignItems] || 'flex-start'};`);
    }
    if (node.itemSpacing) {
      lines.push(`gap: ${Math.round(node.itemSpacing)}px;`);
    }
    const pad = getPaddingObj(node.padding);
    if (pad.top || pad.right || pad.bottom || pad.left) {
      lines.push(`padding: ${pad.top}px ${pad.right}px ${pad.bottom}px ${pad.left}px;`);
    }
  }

  if (node.type === 'FRAME' && node.clipsContent) {
    lines.push(`overflow: hidden;`);
  }

  // Fills
  const visibleFills = (node.fills || []).filter((f) => f.visible !== false);
  if (visibleFills.length > 0) {
    if (node.type === 'TEXT') {
      const topFill = visibleFills[visibleFills.length - 1];
      if (topFill.type === 'SOLID' || !topFill.type) {
        const c = topFill.color || { r: 0, g: 0, b: 0, a: 1 };
        lines.push(`color: ${rgbaToCss({ ...c, a: (c.a ?? 1) * (topFill.opacity ?? 1) })};`);
      } else {
        lines.push(`background: ${paintToCssBackground(topFill)};`);
        lines.push(`-webkit-background-clip: text;`);
        lines.push(`color: transparent;`);
      }
    } else {
      const bgLayers = visibleFills
        .slice()
        .reverse()
        .map((f) => paintToCssBackground(f));
      if (bgLayers.length === 1 && (visibleFills[0].type === 'SOLID' || !visibleFills[0].type)) {
        lines.push(`background-color: ${bgLayers[0]};`);
      } else {
        lines.push(`background: ${bgLayers.join(', ')};`);
      }
    }
  }

  // Strokes
  const visibleStrokes = (node.strokes || []).filter((s) => s.visible !== false);
  if (visibleStrokes.length > 0) {
    const s = visibleStrokes[0];
    const weight = s.weight ?? s.strokeWeight ?? node.strokeWeight ?? 1;
    const style = Array.isArray(s.dashPattern) && s.dashPattern.length > 0 ? 'dashed' : 'solid';
    const c = s.color || { r: 0, g: 0, b: 0, a: 1 };
    lines.push(
      `border: ${weight}px ${style} ${rgbaToCss({ ...c, a: (c.a ?? 1) * (s.opacity ?? 1) })};`
    );
  }

  // Effects
  const visibleEffects = (node.effects || []).filter((e) => e.visible !== false);
  const shadows = visibleEffects.filter(
    (e) => e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW'
  );
  if (shadows.length > 0) {
    const parts = shadows.map((e) => {
      const inset = e.type === 'INNER_SHADOW' ? 'inset ' : '';
      const ox = e.offset?.x ?? 0;
      const oy = e.offset?.y ?? 4;
      const blur = e.radius ?? 8;
      const spread = e.spread ?? 0;
      const col = rgbaToCss(e.color || { r: 0, g: 0, b: 0, a: 0.25 });
      return `${inset}${ox}px ${oy}px ${blur}px ${spread}px ${col}`;
    });
    lines.push(`box-shadow: ${parts.join(', ')};`);
  }
  const blurEff = visibleEffects.find((e) => e.type === 'LAYER_BLUR');
  if (blurEff) {
    lines.push(`filter: blur(${blurEff.radius ?? 4}px);`);
  }
  const bgBlurEff = visibleEffects.find((e) => e.type === 'BACKGROUND_BLUR');
  if (bgBlurEff) {
    lines.push(`backdrop-filter: blur(${bgBlurEff.radius ?? 8}px);`);
  }

  // Typography
  if (node.type === 'TEXT') {
    lines.push(`font-family: ${formatCssFontFamily(node.fontFamily)};`);
    lines.push(`font-weight: ${node.fontWeight || 400};`);
    lines.push(`font-size: ${node.fontSize || 16}px;`);
    if (node.lineHeight) {
      lines.push(
        `line-height: ${node.lineHeight > 5 ? `${node.lineHeight}px` : roundNum(node.lineHeight, 2)};`
      );
    }
    if (node.letterSpacing) {
      lines.push(`letter-spacing: ${node.letterSpacing}px;`);
    }
    if (node.textAlignHorizontal && node.textAlignHorizontal !== 'LEFT') {
      lines.push(`text-align: ${node.textAlignHorizontal.toLowerCase()};`);
    }
    if (node.textDecoration && node.textDecoration !== 'NONE') {
      lines.push(
        `text-decoration: ${node.textDecoration === 'STRIKETHROUGH' ? 'line-through' : 'underline'};`
      );
    }
  }

  return lines.join('\n');
}

export class InspectorPanel {
  constructor({ bodyEl, tabButtons, callbacks }) {
    this.bodyEl = bodyEl;
    this.tabButtons = tabButtons;
    this.callbacks = callbacks;
    this.activeTab = 'design';
    this.document = null;
    this.page = null;
    this.selectedIds = [];
    this.independentCorners = false;
    this.exportFormat = 'PNG';
    this.exportScale = 2;

    this.tabButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.inspectorTab;
        this.tabButtons.forEach((b) =>
          b.classList.toggle('active', b.dataset.inspectorTab === this.activeTab)
        );
        this.render();
      });
    });
  }

  setState({ document: doc, page, selectedIds }) {
    const nextIds = Array.isArray(selectedIds) ? [...selectedIds] : [];
    const prevKey = this.selectedIds.join(',');
    const nextKey = nextIds.join(',');
    const selectionChanged = prevKey !== nextKey;

    if (
      selectionChanged &&
      this.bodyEl &&
      this.bodyEl.contains(document.activeElement) &&
      typeof document.activeElement.blur === 'function'
    ) {
      // Flush pending edit to previous targetIds before rebinding selection
      document.activeElement.blur();
    }

    this.document = doc;
    this.page = page;
    this.selectedIds = nextIds;

    // Skip re-render only while typing/editing inside an input for the SAME selection
    if (
      !selectionChanged &&
      this.bodyEl &&
      this.bodyEl.contains(document.activeElement) &&
      document.activeElement.tagName === 'INPUT'
    ) {
      return;
    }

    this.render();
  }

  getSelectedNodes() {
    if (!this.page) return [];
    const nodes = [];
    for (const id of this.selectedIds) {
      const found = findNodeById(this.page, id);
      if (found) nodes.push(found.node);
    }
    return nodes;
  }

  makeScrubField({ label, value, min, max, step = 1, decimals = 1, title, onCommit, onLive }) {
    const field = document.createElement('div');
    field.className = 'num-field';
    if (title) field.title = title;

    const lbl = document.createElement('span');
    lbl.className = 'num-label';
    lbl.textContent = label;

    const inp = document.createElement('input');
    inp.type = 'number';
    inp.className = 'num-input';
    inp.step = String(step);
    if (min !== undefined) inp.min = String(min);
    if (max !== undefined) inp.max = String(max);
    inp.value = String(roundNum(value, decimals));

    let preScrubDoc = null;
    let hasDragged = false;

    lbl.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      lbl.setPointerCapture(e.pointerId);
      const startX = e.clientX;
      const startVal = Number(inp.value) || 0;
      preScrubDoc = null;
      hasDragged = false;

      const move = (ev) => {
        const dx = ev.clientX - startX;
        if (!hasDragged && Math.abs(dx) <= 2) return;
        if (!hasDragged) {
          hasDragged = true;
          preScrubDoc = this.callbacks.getSnapshot();
        }
        const mult = ev.shiftKey ? 10 * step : step;
        let next = startVal + Math.round(dx / 2) * mult;
        if (min !== undefined) next = Math.max(min, next);
        if (max !== undefined) next = Math.min(max, next);
        next = roundNum(next, decimals);
        inp.value = String(next);
        if (onLive) onLive(next);
      };

      const up = (ev) => {
        lbl.removeEventListener('pointermove', move);
        lbl.removeEventListener('pointerup', up);
        lbl.removeEventListener('pointercancel', up);
        if (!hasDragged) {
          inp.focus();
          inp.select();
          return;
        }
        const dx = ev.clientX - startX;
        const mult = ev.shiftKey ? 10 * step : step;
        let next = startVal + Math.round(dx / 2) * mult;
        if (min !== undefined) next = Math.max(min, next);
        if (max !== undefined) next = Math.min(max, next);
        next = roundNum(next, decimals);
        inp.value = String(next);
        onCommit(next, preScrubDoc);
      };

      lbl.addEventListener('pointermove', move);
      lbl.addEventListener('pointerup', up);
      lbl.addEventListener('pointercancel', up);
    });

    inp.addEventListener('change', () => {
      let next = Number(inp.value);
      if (Number.isNaN(next)) next = value;
      if (min !== undefined) next = Math.max(min, next);
      if (max !== undefined) next = Math.min(max, next);
      next = roundNum(next, decimals);
      inp.value = String(next);
      onCommit(next);
    });

    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        inp.blur();
      }
    });

    field.append(lbl, inp);
    return field;
  }

  render() {
    if (!this.bodyEl || !this.page) return;
    this.bodyEl.innerHTML = '';

    const nodes = this.getSelectedNodes();

    if (this.activeTab === 'inspect') {
      this.renderInspectTab(nodes);
      return;
    }

    if (nodes.length === 0) {
      this.renderPageProperties();
      return;
    }

    this.renderDesignTab(nodes);
  }

  renderInspectTab(nodes) {
    const sec = document.createElement('div');
    sec.className = 'insp-section';

    const hdr = document.createElement('div');
    hdr.className = 'insp-section-header';
    hdr.innerHTML = `<span>CSS</span>`;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-secondary';
    copyBtn.style.height = '24px';
    copyBtn.style.padding = '0 8px';
    copyBtn.textContent = 'Copy CSS';

    const cssText =
      nodes.length > 0 ? generateCssForNode(nodes[0]) : '/* Select a layer to inspect CSS */';

    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(cssText);
        copyBtn.textContent = 'Copied!';
        setTimeout(() => {
          copyBtn.textContent = 'Copy CSS';
        }, 1200);
      } catch {
        this.callbacks.onToast('Unable to access clipboard');
      }
    });

    hdr.appendChild(copyBtn);
    sec.appendChild(hdr);

    const code = document.createElement('pre');
    code.className = 'css-code-box';
    code.textContent = cssText;
    sec.appendChild(code);

    this.bodyEl.appendChild(sec);
  }

  renderPageProperties() {
    const bg = this.page.backgroundColor || { r: 0.12, g: 0.12, b: 0.12, a: 1 };
    const sec = document.createElement('div');
    sec.className = 'insp-section';
    sec.innerHTML = `<div class="insp-section-header"><span>Page</span></div>`;

    const row = document.createElement('div');
    row.className = 'paint-row-main';

    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'swatch-btn';
    const fill = document.createElement('div');
    fill.className = 'swatch-fill';
    fill.style.background = rgbaToCss(bg);
    swatch.appendChild(fill);

    const summary = document.createElement('div');
    summary.className = 'paint-summary';
    summary.innerHTML = `<span>${rgbaToHex(bg).slice(0, 7).toUpperCase()}</span><span>${Math.round((bg.a ?? 1) * 100)}%</span>`;

    const openBgPicker = (anchor) => {
      let snap = null;
      openColorPicker({
        anchorEl: anchor,
        mode: 'color',
        value: bg,
        onChange: (nextColor, { commit, gestureStart }) => {
          if (gestureStart || !snap) snap = this.callbacks.getSnapshot();
          this.callbacks.onUpdatePage({ backgroundColor: nextColor }, {
            commit,
            snapshot: snap,
            label: 'Change page background',
          });
          if (commit) snap = null;
        },
      });
    };

    swatch.addEventListener('click', () => openBgPicker(swatch));
    summary.addEventListener('click', () => openBgPicker(swatch));

    row.append(swatch, summary);
    sec.appendChild(row);
    this.bodyEl.appendChild(sec);

    this.renderExportSection(false);
  }

  renderDesignTab(nodes) {
    const primary = nodes[0];
    // Bind exact target IDs at render time so delayed blur/change never mutates a newly clicked layer
    const targetIds = [...this.selectedIds];

    // 1. Align & Distribute
    const alignSec = document.createElement('div');
    alignSec.className = 'insp-section';
    const alignBar = document.createElement('div');
    alignBar.className = 'align-toolbar';

    const alignActions = [
      { id: 'left', title: 'Align left', icon: 'M2.5 2V12M4.5 4H11.5V6.5H4.5V4ZM4.5 8H9V10.5H4.5V8Z' },
      { id: 'centerH', title: 'Align horizontal centers', icon: 'M7 1.5V12.5M3 4H11V6.5H3V4ZM4.5 8H9.5V10.5H4.5V8Z' },
      { id: 'right', title: 'Align right', icon: 'M11.5 2V12M2.5 4H9.5V6.5H2.5V4ZM5 8H9.5V10.5H5V8Z' },
      { id: 'top', title: 'Align top', icon: 'M2 2.5H12M4 4.5H6.5V11.5H4V4.5ZM8 4.5H10.5V9H8V4.5Z' },
      { id: 'centerV', title: 'Align vertical centers', icon: 'M1.5 7H12.5M4 3H6.5V11H4V3ZM8 4.5H10.5V9.5H8V4.5Z' },
      { id: 'bottom', title: 'Align bottom', icon: 'M2 11.5H12M4 2.5H6.5V9.5H4V2.5ZM8 5H10.5V9.5H8V5Z' },
      { id: 'distH', title: 'Distribute horizontal spacing', icon: 'M2.5 2V12M11.5 2V12M5.5 4H8.5V10H5.5V4Z', minNodes: 3 },
      { id: 'distV', title: 'Distribute vertical spacing', icon: 'M2 2.5H12M2 11.5H12M4 5.5H10V8.5H4V5.5Z', minNodes: 3 },
    ];

    for (const act of alignActions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'align-btn';
      btn.title = act.title;
      btn.disabled = act.minNodes ? nodes.length < act.minNodes : nodes.length < 1;
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 14 14" fill="none"><path d="${act.icon}" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
      btn.addEventListener('click', () => this.callbacks.onAlign(act.id));
      alignBar.appendChild(btn);
    }
    alignSec.appendChild(alignBar);
    this.bodyEl.appendChild(alignSec);

    // 2. Position & Dimensions
    const geomSec = document.createElement('div');
    geomSec.className = 'insp-section';

    const updateNumField = (key, val, commit = true, snap = null) => {
      this.callbacks.onUpdateSelectedNodes(
        (node) => {
          node[key] = val;
        },
        { commit, snapshot: snap, label: `Edit ${key}`, targetIds }
      );
    };

    const xyGrid = document.createElement('div');
    xyGrid.className = 'prop-grid-2';
    xyGrid.append(
      this.makeScrubField({
        label: 'X',
        value: primary.x ?? 0,
        title: 'X position',
        onLive: (v) => updateNumField('x', v, false, this.callbacks.getSnapshot()),
        onCommit: (v, snap) => updateNumField('x', v, true, snap),
      }),
      this.makeScrubField({
        label: 'Y',
        value: primary.y ?? 0,
        title: 'Y position',
        onLive: (v) => updateNumField('y', v, false, this.callbacks.getSnapshot()),
        onCommit: (v, snap) => updateNumField('y', v, true, snap),
      })
    );

    const whGrid = document.createElement('div');
    whGrid.className = 'prop-grid-2';
    whGrid.append(
      this.makeScrubField({
        label: 'W',
        value: primary.width ?? 0,
        min: 1,
        title: 'Width',
        onLive: (v) => updateNumField('width', Math.max(1, v), false, this.callbacks.getSnapshot()),
        onCommit: (v, snap) => updateNumField('width', Math.max(1, v), true, snap),
      }),
      this.makeScrubField({
        label: 'H',
        value: primary.height ?? 0,
        min: 0,
        title: 'Height',
        onLive: (v) => updateNumField('height', Math.max(0, v), false, this.callbacks.getSnapshot()),
        onCommit: (v, snap) => updateNumField('height', Math.max(0, v), true, snap),
      })
    );

    const supportsCornerRadius =
      primary.type !== 'TEXT' && primary.type !== 'LINE' && primary.type !== 'ARROW';

    const rotCornerGrid = document.createElement('div');
    rotCornerGrid.className = supportsCornerRadius ? 'prop-grid-2' : '';
    rotCornerGrid.append(
      this.makeScrubField({
        label: '∠',
        value: primary.rotation ?? 0,
        title: 'Rotation (degrees)',
        onLive: (v) => updateNumField('rotation', v, false, this.callbacks.getSnapshot()),
        onCommit: (v, snap) => updateNumField('rotation', v, true, snap),
      })
    );

    if (supportsCornerRadius) {
      const radiusWrap = document.createElement('div');
      radiusWrap.style.display = 'flex';
      radiusWrap.style.gap = '4px';
      radiusWrap.appendChild(
        this.makeScrubField({
          label: '╭',
          value: primary.cornerRadius ?? 0,
          min: 0,
          title: 'Corner radius',
          onLive: (v) => {
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                n.cornerRadius = Math.max(0, v);
                n.cornerRadii = null;
              },
              {
                commit: false,
                snapshot: this.callbacks.getSnapshot(),
                label: 'Edit corner radius',
                targetIds,
              }
            );
          },
          onCommit: (v, snap) => {
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                n.cornerRadius = Math.max(0, v);
                n.cornerRadii = null;
              },
              { commit: true, snapshot: snap, label: 'Edit corner radius', targetIds }
            );
          },
        })
      );

      const cornerToggle = document.createElement('button');
      cornerToggle.type = 'button';
      cornerToggle.className = `icon-btn ${this.independentCorners || Array.isArray(primary.cornerRadii) ? 'active' : ''}`;
      cornerToggle.style.width = '26px';
      cornerToggle.style.height = '26px';
      cornerToggle.title = 'Independent corners';
      cornerToggle.innerHTML = CORNERS_SVG;
      cornerToggle.addEventListener('click', () => {
        this.independentCorners = !this.independentCorners;
        this.render();
      });
      radiusWrap.appendChild(cornerToggle);
      rotCornerGrid.appendChild(radiusWrap);
    }

    geomSec.append(xyGrid, whGrid, rotCornerGrid);

    if (supportsCornerRadius && (this.independentCorners || Array.isArray(primary.cornerRadii))) {
      const radii = Array.isArray(primary.cornerRadii)
        ? primary.cornerRadii
        : [
            primary.cornerRadius || 0,
            primary.cornerRadius || 0,
            primary.cornerRadius || 0,
            primary.cornerRadius || 0,
          ];
      const cornersGrid = document.createElement('div');
      cornersGrid.className = 'prop-grid-4';
      const labels = ['TL', 'TR', 'BR', 'BL'];
      labels.forEach((lbl, idx) => {
        cornersGrid.appendChild(
          this.makeScrubField({
            label: lbl,
            value: radii[idx] ?? 0,
            min: 0,
            onCommit: (v, snap) => {
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  const base = Array.isArray(n.cornerRadii)
                    ? [...n.cornerRadii]
                    : [
                        n.cornerRadius || 0,
                        n.cornerRadius || 0,
                        n.cornerRadius || 0,
                        n.cornerRadius || 0,
                      ];
                  base[idx] = Math.max(0, v);
                  n.cornerRadii = base;
                },
                { commit: true, snapshot: snap, label: 'Edit corner radii', targetIds }
              );
            },
          })
        );
      });
      geomSec.appendChild(cornersGrid);
    }

    if (primary.type === 'POLYGON' || primary.type === 'STAR') {
      const polyGrid = document.createElement('div');
      polyGrid.className = 'prop-grid-2';
      polyGrid.appendChild(
        this.makeScrubField({
          label: 'Pts',
          value: primary.pointCount ?? (primary.type === 'STAR' ? 5 : 3),
          min: 3,
          max: 60,
          decimals: 0,
          onCommit: (v, snap) =>
            updateNumField('pointCount', Math.max(3, Math.round(v)), true, snap),
        })
      );
      if (primary.type === 'STAR') {
        polyGrid.appendChild(
          this.makeScrubField({
            label: 'In%',
            value: Math.round((primary.innerRadiusRatio ?? 0.4) * 100),
            min: 10,
            max: 95,
            decimals: 0,
            onCommit: (v, snap) =>
              updateNumField(
                'innerRadiusRatio',
                Math.max(0.1, Math.min(0.95, v / 100)),
                true,
                snap
              ),
          })
        );
      }
      geomSec.appendChild(polyGrid);
    }

    this.bodyEl.appendChild(geomSec);

    // 3. Constraints
    const consSec = document.createElement('div');
    consSec.className = 'insp-section';
    consSec.innerHTML = `<div class="insp-section-header"><span>Constraints</span></div>`;
    const consGrid = document.createElement('div');
    consGrid.className = 'prop-grid-2';

    const curCons = primary.constraints || { horizontal: 'MIN', vertical: 'MIN' };
    const hSelect = document.createElement('select');
    hSelect.className = 'select-field';
    for (const c of CONSTRAINTS_H) {
      const opt = document.createElement('option');
      opt.value = c.value;
      opt.textContent = `H: ${c.label}`;
      opt.selected = (curCons.horizontal || 'MIN') === c.value;
      hSelect.appendChild(opt);
    }
    hSelect.addEventListener('change', () => {
      this.callbacks.onUpdateSelectedNodes(
        (n) => {
          n.constraints = { ...(n.constraints || { vertical: 'MIN' }), horizontal: hSelect.value };
        },
        { commit: true, label: 'Change horizontal constraint', targetIds }
      );
    });

    const vSelect = document.createElement('select');
    vSelect.className = 'select-field';
    for (const c of CONSTRAINTS_V) {
      const opt = document.createElement('option');
      opt.value = c.value;
      opt.textContent = `V: ${c.label}`;
      opt.selected = (curCons.vertical || 'MIN') === c.value;
      vSelect.appendChild(opt);
    }
    vSelect.addEventListener('change', () => {
      this.callbacks.onUpdateSelectedNodes(
        (n) => {
          n.constraints = { ...(n.constraints || { horizontal: 'MIN' }), vertical: vSelect.value };
        },
        { commit: true, label: 'Change vertical constraint', targetIds }
      );
    });

    consGrid.append(hSelect, vSelect);
    consSec.appendChild(consGrid);
    this.bodyEl.appendChild(consSec);

    // 4. Frame Auto Layout & Clip Content
    if (primary.type === 'FRAME') {
      const frameSec = document.createElement('div');
      frameSec.className = 'insp-section';
      frameSec.innerHTML = `<div class="insp-section-header"><span>Auto layout</span></div>`;

      const modeSeg = document.createElement('div');
      modeSeg.className = 'segmented';
      for (const m of [
        { id: 'NONE', label: 'None' },
        { id: 'HORIZONTAL', label: 'Horiz →' },
        { id: 'VERTICAL', label: 'Vert ↓' },
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `seg-btn ${(primary.layoutMode || 'NONE') === m.id ? 'active' : ''}`;
        b.textContent = m.label;
        b.addEventListener('click', () => {
          this.callbacks.onUpdateSelectedNodes(
            (n) => {
              if (n.type === 'FRAME') n.layoutMode = m.id;
            },
            { commit: true, label: 'Change Auto Layout', targetIds }
          );
        });
        modeSeg.appendChild(b);
      }
      frameSec.appendChild(modeSeg);

      if (primary.layoutMode && primary.layoutMode !== 'NONE') {
        const pad = getPaddingObj(primary.padding);
        const gapRow = document.createElement('div');
        gapRow.className = 'prop-grid-2';
        gapRow.append(
          this.makeScrubField({
            label: 'Gap',
            value: primary.itemSpacing ?? 0,
            decimals: 0,
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  n.itemSpacing = v;
                },
                { commit: true, snapshot: snap, label: 'Edit item spacing', targetIds }
              ),
          }),
          this.makeScrubField({
            label: 'Pad',
            value: pad.top,
            min: 0,
            decimals: 0,
            title: 'Uniform padding',
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  const p = Math.max(0, v);
                  n.padding = { top: p, right: p, bottom: p, left: p };
                },
                { commit: true, snapshot: snap, label: 'Edit padding', targetIds }
              ),
          })
        );
        frameSec.appendChild(gapRow);

        const alignGrid = document.createElement('div');
        alignGrid.className = 'prop-grid-2';

        const pAlign = document.createElement('select');
        pAlign.className = 'select-field';
        pAlign.title = 'Primary axis alignment';
        for (const optDef of [
          { value: 'MIN', label: 'Start' },
          { value: 'CENTER', label: 'Center' },
          { value: 'MAX', label: 'End' },
          { value: 'SPACE_BETWEEN', label: 'Space btw' },
        ]) {
          const opt = document.createElement('option');
          opt.value = optDef.value;
          opt.textContent = optDef.label;
          opt.selected = (primary.primaryAxisAlignItems || 'MIN') === optDef.value;
          pAlign.appendChild(opt);
        }
        pAlign.addEventListener('change', () => {
          this.callbacks.onUpdateSelectedNodes(
            (n) => {
              if (n.type === 'FRAME') n.primaryAxisAlignItems = pAlign.value;
            },
            { commit: true, label: 'Change primary alignment', targetIds }
          );
        });

        const cAlign = document.createElement('select');
        cAlign.className = 'select-field';
        cAlign.title = 'Cross axis alignment';
        for (const optDef of [
          { value: 'MIN', label: 'Cross: Start' },
          { value: 'CENTER', label: 'Cross: Center' },
          { value: 'MAX', label: 'Cross: End' },
        ]) {
          const opt = document.createElement('option');
          opt.value = optDef.value;
          opt.textContent = optDef.label;
          opt.selected = (primary.counterAxisAlignItems || 'MIN') === optDef.value;
          cAlign.appendChild(opt);
        }
        cAlign.addEventListener('change', () => {
          this.callbacks.onUpdateSelectedNodes(
            (n) => {
              if (n.type === 'FRAME') n.counterAxisAlignItems = cAlign.value;
            },
            { commit: true, label: 'Change cross alignment', targetIds }
          );
        });

        alignGrid.append(pAlign, cAlign);
        frameSec.appendChild(alignGrid);
      }

      const clipLabel = document.createElement('label');
      clipLabel.className = 'checkbox-row';
      const clipChk = document.createElement('input');
      clipChk.type = 'checkbox';
      clipChk.checked = Boolean(primary.clipsContent);
      clipChk.addEventListener('change', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.type === 'FRAME') n.clipsContent = clipChk.checked;
          },
          { commit: true, label: 'Toggle clip content', targetIds }
        );
      });
      clipLabel.append(clipChk, document.createTextNode('Clip content'));
      frameSec.appendChild(clipLabel);

      this.bodyEl.appendChild(frameSec);
    }

    // 5. Layer (Opacity + Blend Mode)
    const layerSec = document.createElement('div');
    layerSec.className = 'insp-section';
    layerSec.innerHTML = `<div class="insp-section-header"><span>Layer</span></div>`;

    const layerRow = document.createElement('div');
    layerRow.className = 'prop-grid-2';

    const opacityPct = Math.round((primary.opacity ?? 1) * 100);
    const opField = this.makeScrubField({
      label: '%',
      value: opacityPct,
      min: 0,
      max: 100,
      decimals: 0,
      title: 'Layer opacity',
      onLive: (v) =>
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            n.opacity = Math.max(0, Math.min(1, v / 100));
          },
          { commit: false, snapshot: this.callbacks.getSnapshot(), label: 'Edit opacity', targetIds }
        ),
      onCommit: (v, snap) =>
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            n.opacity = Math.max(0, Math.min(1, v / 100));
          },
          { commit: true, snapshot: snap, label: 'Edit opacity', targetIds }
        ),
    });

    const blendSel = document.createElement('select');
    blendSel.className = 'select-field';
    for (const bm of BLEND_MODES) {
      const opt = document.createElement('option');
      opt.value = bm;
      opt.textContent = bm
        .replace(/_/g, ' ')
        .toLowerCase()
        .replace(/\b\w/g, (c) => c.toUpperCase());
      opt.selected = (primary.blendMode || 'NORMAL') === bm;
      blendSel.appendChild(opt);
    }
    blendSel.addEventListener('change', () => {
      this.callbacks.onUpdateSelectedNodes(
        (n) => {
          n.blendMode = blendSel.value;
        },
        { commit: true, label: 'Change blend mode', targetIds }
      );
    });

    layerRow.append(opField, blendSel);
    layerSec.appendChild(layerRow);
    this.bodyEl.appendChild(layerSec);

    // 6. Typography (when TEXT selected)
    if (primary.type === 'TEXT') {
      const textSec = document.createElement('div');
      textSec.className = 'insp-section';
      textSec.innerHTML = `<div class="insp-section-header"><span>Typography</span></div>`;

      const famSel = document.createElement('select');
      famSel.className = 'select-field';
      const currentFam = String(primary.fontFamily || 'Inter').split(',')[0].trim();
      const families = FONT_FAMILIES.includes(currentFam)
        ? FONT_FAMILIES
        : [currentFam, ...FONT_FAMILIES].filter(Boolean);
      for (const ff of families) {
        const opt = document.createElement('option');
        opt.value = ff;
        opt.textContent = ff;
        opt.selected = currentFam === ff;
        famSel.appendChild(opt);
      }
      famSel.addEventListener('change', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.type === 'TEXT') n.fontFamily = famSel.value;
          },
          { commit: true, label: 'Change font family', targetIds }
        );
      });

      const weightSizeGrid = document.createElement('div');
      weightSizeGrid.className = 'prop-grid-2';

      const wtSel = document.createElement('select');
      wtSel.className = 'select-field';
      for (const fw of FONT_WEIGHTS) {
        const opt = document.createElement('option');
        opt.value = String(fw.value);
        opt.textContent = fw.label;
        opt.selected = Number(primary.fontWeight || 400) === fw.value;
        wtSel.appendChild(opt);
      }
      wtSel.addEventListener('change', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.type === 'TEXT') n.fontWeight = Number(wtSel.value);
          },
          { commit: true, label: 'Change font weight', targetIds }
        );
      });

      const sizeField = this.makeScrubField({
        label: 'Sz',
        value: primary.fontSize || 16,
        min: 6,
        max: 400,
        decimals: 0,
        onCommit: (v, snap) =>
          this.callbacks.onUpdateSelectedNodes(
            (n) => {
              if (n.type === 'TEXT') n.fontSize = Math.max(6, v);
            },
            { commit: true, snapshot: snap, label: 'Change font size', targetIds }
          ),
      });
      weightSizeGrid.append(wtSel, sizeField);

      const lineLetterGrid = document.createElement('div');
      lineLetterGrid.className = 'prop-grid-2';
      lineLetterGrid.append(
        this.makeScrubField({
          label: 'LH',
          value: primary.lineHeight ?? 1.4,
          min: 0.5,
          step: 0.1,
          decimals: 2,
          title: 'Line height multiplier (e.g. 1.4)',
          onCommit: (v, snap) =>
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                if (n.type === 'TEXT') n.lineHeight = Math.max(0.5, v);
              },
              { commit: true, snapshot: snap, label: 'Change line height', targetIds }
            ),
        }),
        this.makeScrubField({
          label: 'LS',
          value: primary.letterSpacing || 0,
          min: -20,
          max: 100,
          decimals: 1,
          title: 'Letter spacing (px)',
          onCommit: (v, snap) =>
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                if (n.type === 'TEXT') n.letterSpacing = v;
              },
              { commit: true, snapshot: snap, label: 'Change letter spacing', targetIds }
            ),
        })
      );

      const alignDecGrid = document.createElement('div');
      alignDecGrid.className = 'prop-grid-2';

      const tAlignSeg = document.createElement('div');
      tAlignSeg.className = 'segmented';
      for (const al of [
        { id: 'LEFT', label: 'L' },
        { id: 'CENTER', label: 'C' },
        { id: 'RIGHT', label: 'R' },
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `seg-btn ${(primary.textAlignHorizontal || 'LEFT') === al.id ? 'active' : ''}`;
        b.textContent = al.label;
        b.addEventListener('click', () => {
          this.callbacks.onUpdateSelectedNodes(
            (n) => {
              if (n.type === 'TEXT') n.textAlignHorizontal = al.id;
            },
            { commit: true, label: 'Change text alignment', targetIds }
          );
        });
        tAlignSeg.appendChild(b);
      }

      const tDecSeg = document.createElement('div');
      tDecSeg.className = 'segmented';
      for (const dec of [
        { id: 'NONE', label: 'Aa' },
        { id: 'UNDERLINE', label: 'U' },
        { id: 'STRIKETHROUGH', label: 'S' },
      ]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `seg-btn ${(primary.textDecoration || 'NONE') === dec.id ? 'active' : ''}`;
        b.textContent = dec.label;
        if (dec.id === 'UNDERLINE') b.style.textDecoration = 'underline';
        if (dec.id === 'STRIKETHROUGH') b.style.textDecoration = 'line-through';
        b.addEventListener('click', () => {
          this.callbacks.onUpdateSelectedNodes(
            (n) => {
              if (n.type === 'TEXT') n.textDecoration = dec.id;
            },
            { commit: true, label: 'Change text decoration', targetIds }
          );
        });
        tDecSeg.appendChild(b);
      }

      alignDecGrid.append(tAlignSeg, tDecSeg);
      textSec.append(famSel, weightSizeGrid, lineLetterGrid, alignDecGrid);
      this.bodyEl.appendChild(textSec);
    }

    // 7. Fills
    this.renderFillsSection(primary, targetIds);

    // 8. Strokes
    this.renderStrokesSection(primary, targetIds);

    // 9. Effects
    this.renderEffectsSection(primary, targetIds);

    // 10. Export
    this.renderExportSection(true);
  }

  renderFillsSection(primary, targetIds) {
    const sec = document.createElement('div');
    sec.className = 'insp-section';

    const hdr = document.createElement('div');
    hdr.className = 'insp-section-header';
    hdr.innerHTML = `<span>Fills</span>`;
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'icon-btn';
    addBtn.title = 'Add fill';
    addBtn.innerHTML = PLUS_SVG;
    addBtn.addEventListener('click', () => {
      this.callbacks.onUpdateSelectedNodes(
        (n) => {
          n.fills = Array.isArray(n.fills) ? [...n.fills] : [];
          n.fills.push({
            type: 'SOLID',
            visible: true,
            opacity: 1,
            color: { r: 0.85, g: 0.85, b: 0.85, a: 1 },
          });
        },
        { commit: true, label: 'Add fill', targetIds }
      );
    });
    hdr.appendChild(addBtn);
    sec.appendChild(hdr);

    const fills = Array.isArray(primary.fills) ? primary.fills : [];
    fills.forEach((fill, idx) => {
      const row = document.createElement('div');
      row.className = 'paint-row-main';

      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'swatch-btn';
      const swatchFill = document.createElement('div');
      swatchFill.className = 'swatch-fill';
      swatchFill.style.background = paintToCssBackground(fill);
      swatch.appendChild(swatchFill);

      const isSolid = fill.type === 'SOLID' || !fill.type;
      const effectiveAlpha = isSolid
        ? (fill.color?.a ?? 1) * (fill.opacity ?? 1)
        : fill.opacity ?? 1;
      const alphaPct = Math.round(effectiveAlpha * 100);

      const summary = document.createElement('div');
      summary.className = 'paint-summary';
      const label =
        fill.type === 'GRADIENT_LINEAR'
          ? 'Linear'
          : fill.type === 'GRADIENT_RADIAL'
          ? 'Radial'
          : fill.type === 'IMAGE'
          ? 'Image'
          : rgbaToHex(fill.color || { r: 0.85, g: 0.85, b: 0.85, a: 1 })
              .slice(0, 7)
              .toUpperCase();
      summary.innerHTML = `<span>${label}</span>`;

      // Inline editable opacity %
      const opWrap = document.createElement('div');
      opWrap.className = 'paint-op-wrap';
      opWrap.title = 'Fill opacity (%)';
      const opInp = document.createElement('input');
      opInp.type = 'number';
      opInp.min = '0';
      opInp.max = '100';
      opInp.className = 'paint-op-input';
      opInp.value = String(alphaPct);
      opInp.addEventListener('change', () => {
        const raw = Number(opInp.value);
        const pct = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : alphaPct;
        opInp.value = String(Math.round(pct));
        const a = pct / 100;
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            const f = n.fills?.[idx];
            if (!f) return;
            if (f.type === 'SOLID' || !f.type) {
              f.color = { ...(f.color || { r: 0.85, g: 0.85, b: 0.85 }), a };
              f.opacity = 1;
            } else {
              f.opacity = a;
            }
          },
          { commit: true, label: 'Edit fill opacity', targetIds }
        );
      });
      opInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') opInp.blur();
      });
      const opPctSpan = document.createElement('span');
      opPctSpan.className = 'paint-op-pct';
      opPctSpan.textContent = '%';
      opWrap.append(opInp, opPctSpan);

      const openPicker = () => {
        let gestureSnapshot = null;
        openColorPicker({
          anchorEl: swatch,
          mode: 'paint',
          value: fill,
          onChange: (nextPaint, { commit, gestureStart }) => {
            if (gestureStart || !gestureSnapshot) {
              gestureSnapshot = this.callbacks.getSnapshot();
            }
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                if (!Array.isArray(n.fills)) n.fills = [];
                n.fills[idx] = structuredClone(nextPaint);
              },
              { commit, snapshot: gestureSnapshot, label: 'Edit fill', targetIds }
            );
            if (commit) {
              gestureSnapshot = null;
            }
          },
        });
      };
      swatch.addEventListener('click', openPicker);
      summary.addEventListener('click', openPicker);

      const visBtn = document.createElement('button');
      visBtn.type = 'button';
      visBtn.className = 'icon-btn';
      visBtn.title = fill.visible !== false ? 'Hide fill' : 'Show fill';
      visBtn.innerHTML = fill.visible !== false ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
      visBtn.addEventListener('click', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.fills?.[idx]) {
              n.fills[idx].visible = n.fills[idx].visible === false;
            }
          },
          { commit: true, label: 'Toggle fill visibility', targetIds }
        );
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'icon-btn';
      rmBtn.title = 'Remove fill';
      rmBtn.innerHTML = MINUS_SVG;
      rmBtn.addEventListener('click', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (Array.isArray(n.fills)) n.fills.splice(idx, 1);
          },
          { commit: true, label: 'Remove fill', targetIds }
        );
      });

      row.append(swatch, summary, opWrap, visBtn, rmBtn);
      sec.appendChild(row);
    });

    this.bodyEl.appendChild(sec);
  }

  renderStrokesSection(primary, targetIds) {
    const sec = document.createElement('div');
    sec.className = 'insp-section';

    const hdr = document.createElement('div');
    hdr.className = 'insp-section-header';
    hdr.innerHTML = `<span>Strokes</span>`;
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'icon-btn';
    addBtn.title = 'Add stroke';
    addBtn.innerHTML = PLUS_SVG;
    addBtn.addEventListener('click', () => {
      this.callbacks.onUpdateSelectedNodes(
        (n) => {
          n.strokes = Array.isArray(n.strokes) ? [...n.strokes] : [];
          n.strokes.push({
            type: 'SOLID',
            visible: true,
            opacity: 1,
            color: { r: 0, g: 0, b: 0, a: 1 },
            weight: 1,
            align: 'CENTER',
            dashPattern: [],
          });
          if (!n.strokeWeight) n.strokeWeight = 1;
        },
        { commit: true, label: 'Add stroke', targetIds }
      );
    });
    hdr.appendChild(addBtn);
    sec.appendChild(hdr);

    const strokes = Array.isArray(primary.strokes) ? primary.strokes : [];
    strokes.forEach((stroke, idx) => {
      const wrap = document.createElement('div');
      wrap.className = 'paint-row';

      const mainRow = document.createElement('div');
      mainRow.className = 'paint-row-main';

      const swatch = document.createElement('button');
      swatch.type = 'button';
      swatch.className = 'swatch-btn';
      const swatchFill = document.createElement('div');
      swatchFill.className = 'swatch-fill';
      const sCol = stroke.color || { r: 0, g: 0, b: 0, a: 1 };
      const sEffAlpha = (sCol.a ?? 1) * (stroke.opacity ?? 1);
      swatchFill.style.background = rgbaToCss({ ...sCol, a: sEffAlpha });
      swatch.appendChild(swatchFill);

      const summary = document.createElement('div');
      summary.className = 'paint-summary';
      summary.innerHTML = `<span>${rgbaToHex(sCol).slice(0, 7).toUpperCase()}</span>`;

      const opWrap = document.createElement('div');
      opWrap.className = 'paint-op-wrap';
      opWrap.title = 'Stroke opacity (%)';
      const opInp = document.createElement('input');
      opInp.type = 'number';
      opInp.min = '0';
      opInp.max = '100';
      opInp.className = 'paint-op-input';
      opInp.value = String(Math.round(sEffAlpha * 100));
      opInp.addEventListener('change', () => {
        const raw = Number(opInp.value);
        const pct = Number.isFinite(raw)
          ? Math.max(0, Math.min(100, raw))
          : Math.round(sEffAlpha * 100);
        opInp.value = String(Math.round(pct));
        const a = pct / 100;
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            const s = n.strokes?.[idx];
            if (!s) return;
            s.color = { ...(s.color || { r: 0, g: 0, b: 0 }), a };
            s.opacity = 1;
          },
          { commit: true, label: 'Edit stroke opacity', targetIds }
        );
      });
      opInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') opInp.blur();
      });
      const opPctSpan = document.createElement('span');
      opPctSpan.className = 'paint-op-pct';
      opPctSpan.textContent = '%';
      opWrap.append(opInp, opPctSpan);

      const openStrokePicker = () => {
        let gestureSnapshot = null;
        openColorPicker({
          anchorEl: swatch,
          mode: 'color',
          value: { ...sCol, a: sEffAlpha },
          onChange: (nextColor, { commit, gestureStart }) => {
            if (gestureStart || !gestureSnapshot) {
              gestureSnapshot = this.callbacks.getSnapshot();
            }
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                if (n.strokes?.[idx]) {
                  n.strokes[idx].color = nextColor;
                  n.strokes[idx].opacity = 1;
                }
              },
              { commit, snapshot: gestureSnapshot, label: 'Edit stroke color', targetIds }
            );
            if (commit) {
              gestureSnapshot = null;
            }
          },
        });
      };
      swatch.addEventListener('click', openStrokePicker);
      summary.addEventListener('click', openStrokePicker);

      const visBtn = document.createElement('button');
      visBtn.type = 'button';
      visBtn.className = 'icon-btn';
      visBtn.innerHTML = stroke.visible !== false ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
      visBtn.addEventListener('click', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.strokes?.[idx]) n.strokes[idx].visible = n.strokes[idx].visible === false;
          },
          { commit: true, label: 'Toggle stroke visibility', targetIds }
        );
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'icon-btn';
      rmBtn.innerHTML = MINUS_SVG;
      rmBtn.addEventListener('click', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (Array.isArray(n.strokes)) n.strokes.splice(idx, 1);
          },
          { commit: true, label: 'Remove stroke', targetIds }
        );
      });

      mainRow.append(swatch, summary, opWrap, visBtn, rmBtn);
      wrap.appendChild(mainRow);

      const optsGrid = document.createElement('div');
      optsGrid.style.display = 'grid';
      optsGrid.style.gridTemplateColumns = '0.8fr 1.1fr 1fr';
      optsGrid.style.gap = '4px';

      optsGrid.appendChild(
        this.makeScrubField({
          label: 'W',
          value: stroke.weight ?? stroke.strokeWeight ?? primary.strokeWeight ?? 1,
          min: 0,
          max: 100,
          decimals: 1,
          onCommit: (v, snap) => {
            this.callbacks.onUpdateSelectedNodes(
              (n) => {
                if (n.strokes?.[idx]) {
                  n.strokes[idx].weight = Math.max(0, v);
                  n.strokes[idx].strokeWeight = Math.max(0, v);
                }
                if (idx === 0) n.strokeWeight = Math.max(0, v);
              },
              { commit: true, snapshot: snap, label: 'Edit stroke weight', targetIds }
            );
          },
        })
      );

      const alignSel = document.createElement('select');
      alignSel.className = 'select-field';
      for (const al of ['CENTER', 'INSIDE', 'OUTSIDE']) {
        const opt = document.createElement('option');
        opt.value = al;
        opt.textContent = al[0] + al.slice(1).toLowerCase();
        opt.selected = (stroke.align || primary.strokeAlign || 'CENTER') === al;
        alignSel.appendChild(opt);
      }
      alignSel.addEventListener('change', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.strokes?.[idx]) n.strokes[idx].align = alignSel.value;
            if (idx === 0) n.strokeAlign = alignSel.value;
          },
          { commit: true, label: 'Change stroke alignment', targetIds }
        );
      });

      const dashField = document.createElement('div');
      dashField.className = 'num-field';
      dashField.title = 'Dash pattern (e.g. 4, 4)';
      const dashLbl = document.createElement('span');
      dashLbl.className = 'num-label';
      dashLbl.textContent = '--';
      const dashInp = document.createElement('input');
      dashInp.type = 'text';
      dashInp.className = 'num-input';
      dashInp.placeholder = '0';
      dashInp.value = Array.isArray(stroke.dashPattern) ? stroke.dashPattern.join(',') : '';
      dashInp.addEventListener('change', () => {
        const parts = dashInp.value
          .split(/[,\s]+/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n > 0);
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.strokes?.[idx]) n.strokes[idx].dashPattern = parts;
            if (idx === 0) n.dashPattern = parts;
          },
          { commit: true, label: 'Edit stroke dash', targetIds }
        );
      });
      dashField.append(dashLbl, dashInp);

      optsGrid.append(alignSel, dashField);
      wrap.appendChild(optsGrid);
      sec.appendChild(wrap);
    });

    this.bodyEl.appendChild(sec);
  }

  renderEffectsSection(primary, targetIds) {
    const sec = document.createElement('div');
    sec.className = 'insp-section';

    const hdr = document.createElement('div');
    hdr.className = 'insp-section-header';
    hdr.innerHTML = `<span>Effects</span>`;
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'icon-btn';
    addBtn.title = 'Add effect';
    addBtn.innerHTML = PLUS_SVG;
    addBtn.addEventListener('click', () => {
      this.callbacks.onUpdateSelectedNodes(
        (n) => {
          n.effects = Array.isArray(n.effects) ? [...n.effects] : [];
          n.effects.push({
            type: 'DROP_SHADOW',
            visible: true,
            color: { r: 0, g: 0, b: 0, a: 0.25 },
            offset: { x: 0, y: 4 },
            radius: 12,
            spread: 0,
          });
        },
        { commit: true, label: 'Add effect', targetIds }
      );
    });
    hdr.appendChild(addBtn);
    sec.appendChild(hdr);

    const effects = Array.isArray(primary.effects) ? primary.effects : [];
    effects.forEach((eff, idx) => {
      const wrap = document.createElement('div');
      wrap.className = 'effect-row';

      // Row 1: Type select + optional swatch + visibility + remove
      const topRow = document.createElement('div');
      topRow.className = 'paint-row-main';

      const typeSel = document.createElement('select');
      typeSel.className = 'select-field';
      typeSel.style.flex = '1';
      for (const et of [
        { id: 'DROP_SHADOW', label: 'Drop shadow' },
        { id: 'INNER_SHADOW', label: 'Inner shadow' },
        { id: 'LAYER_BLUR', label: 'Layer blur' },
        { id: 'BACKGROUND_BLUR', label: 'Background blur' },
      ]) {
        const opt = document.createElement('option');
        opt.value = et.id;
        opt.textContent = et.label;
        opt.selected = (eff.type || 'DROP_SHADOW') === et.id;
        typeSel.appendChild(opt);
      }
      typeSel.addEventListener('change', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.effects?.[idx]) n.effects[idx].type = typeSel.value;
          },
          { commit: true, label: 'Change effect type', targetIds }
        );
      });

      const isBlur = eff.type === 'LAYER_BLUR' || eff.type === 'BACKGROUND_BLUR';

      if (!isBlur) {
        const swatch = document.createElement('button');
        swatch.type = 'button';
        swatch.className = 'swatch-btn';
        swatch.title = 'Shadow color';
        const swatchFill = document.createElement('div');
        swatchFill.className = 'swatch-fill';
        const eCol = eff.color || { r: 0, g: 0, b: 0, a: 0.25 };
        swatchFill.style.background = rgbaToCss(eCol);
        swatch.appendChild(swatchFill);
        swatch.addEventListener('click', () => {
          let gestureSnapshot = null;
          openColorPicker({
            anchorEl: swatch,
            mode: 'color',
            value: eCol,
            onChange: (nextColor, { commit, gestureStart }) => {
              if (gestureStart || !gestureSnapshot) {
                gestureSnapshot = this.callbacks.getSnapshot();
              }
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  if (n.effects?.[idx]) n.effects[idx].color = nextColor;
                },
                { commit, snapshot: gestureSnapshot, label: 'Edit shadow color', targetIds }
              );
              if (commit) gestureSnapshot = null;
            },
          });
        });
        topRow.append(typeSel, swatch);
      } else {
        topRow.append(typeSel);
      }

      const visBtn = document.createElement('button');
      visBtn.type = 'button';
      visBtn.className = 'icon-btn';
      visBtn.innerHTML = eff.visible !== false ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
      visBtn.addEventListener('click', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (n.effects?.[idx]) n.effects[idx].visible = n.effects[idx].visible === false;
          },
          { commit: true, label: 'Toggle effect', targetIds }
        );
      });

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'icon-btn';
      rmBtn.innerHTML = MINUS_SVG;
      rmBtn.addEventListener('click', () => {
        this.callbacks.onUpdateSelectedNodes(
          (n) => {
            if (Array.isArray(n.effects)) n.effects.splice(idx, 1);
          },
          { commit: true, label: 'Remove effect', targetIds }
        );
      });

      topRow.append(visBtn, rmBtn);
      wrap.appendChild(topRow);

      // Row 2: Unclipped 4-column X/Y/B/S or Blur field
      if (isBlur) {
        wrap.appendChild(
          this.makeScrubField({
            label: 'Blur',
            value: eff.radius ?? 4,
            min: 0,
            max: 100,
            decimals: 1,
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  if (n.effects?.[idx]) n.effects[idx].radius = Math.max(0, v);
                },
                { commit: true, snapshot: snap, label: 'Edit blur', targetIds }
              ),
          })
        );
      } else {
        const paramsGrid = document.createElement('div');
        paramsGrid.className = 'prop-grid-4';

        paramsGrid.append(
          this.makeScrubField({
            label: 'X',
            value: eff.offset?.x ?? 0,
            decimals: 0,
            title: 'Shadow offset X',
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  if (n.effects?.[idx]) {
                    n.effects[idx].offset = { ...(n.effects[idx].offset || { y: 4 }), x: v };
                  }
                },
                { commit: true, snapshot: snap, label: 'Edit shadow X', targetIds }
              ),
          }),
          this.makeScrubField({
            label: 'Y',
            value: eff.offset?.y ?? 4,
            decimals: 0,
            title: 'Shadow offset Y',
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  if (n.effects?.[idx]) {
                    n.effects[idx].offset = { ...(n.effects[idx].offset || { x: 0 }), y: v };
                  }
                },
                { commit: true, snapshot: snap, label: 'Edit shadow Y', targetIds }
              ),
          }),
          this.makeScrubField({
            label: 'B',
            value: eff.radius ?? 8,
            min: 0,
            decimals: 0,
            title: 'Blur radius',
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  if (n.effects?.[idx]) n.effects[idx].radius = Math.max(0, v);
                },
                { commit: true, snapshot: snap, label: 'Edit shadow blur', targetIds }
              ),
          }),
          this.makeScrubField({
            label: 'S',
            value: eff.spread ?? 0,
            decimals: 0,
            title: 'Spread',
            onCommit: (v, snap) =>
              this.callbacks.onUpdateSelectedNodes(
                (n) => {
                  if (n.effects?.[idx]) n.effects[idx].spread = v;
                },
                { commit: true, snapshot: snap, label: 'Edit shadow spread', targetIds }
              ),
          })
        );
        wrap.appendChild(paramsGrid);
      }

      sec.appendChild(wrap);
    });

    this.bodyEl.appendChild(sec);
  }

  renderExportSection(hasSelection) {
    const sec = document.createElement('div');
    sec.className = 'insp-section';
    sec.innerHTML = `<div class="insp-section-header"><span>Export</span></div>`;

    const row = document.createElement('div');
    row.className = 'prop-grid-2';

    const fmtSel = document.createElement('select');
    fmtSel.className = 'select-field';
    for (const fmt of ['PNG', 'SVG', 'JSON', 'FIG']) {
      const opt = document.createElement('option');
      opt.value = fmt;
      opt.textContent = fmt === 'FIG' ? '.fig Archive' : fmt;
      opt.selected = this.exportFormat === fmt;
      fmtSel.appendChild(opt);
    }

    const scaleSel = document.createElement('select');
    scaleSel.className = 'select-field';
    for (const sc of [1, 2, 3]) {
      const opt = document.createElement('option');
      opt.value = String(sc);
      opt.textContent = `${sc}x`;
      opt.selected = this.exportScale === sc;
      scaleSel.appendChild(opt);
    }
    scaleSel.disabled = this.exportFormat !== 'PNG';

    const getExportButtonLabel = () => {
      if (this.exportFormat === 'FIG' || this.exportFormat === 'JSON') {
        return `Export File (${this.exportFormat === 'FIG' ? '.fig' : 'JSON'})`;
      }
      return hasSelection
        ? `Export Selection (${this.exportFormat})`
        : `Export Page (${this.exportFormat})`;
    };

    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.className = 'btn btn-secondary';
    exportBtn.style.width = '100%';
    exportBtn.textContent = getExportButtonLabel();

    fmtSel.addEventListener('change', () => {
      this.exportFormat = fmtSel.value;
      scaleSel.disabled = this.exportFormat !== 'PNG';
      exportBtn.textContent = getExportButtonLabel();
    });
    scaleSel.addEventListener('change', () => {
      this.exportScale = Number(scaleSel.value);
    });

    row.append(fmtSel, scaleSel);

    exportBtn.addEventListener('click', () => {
      this.callbacks.onExport({
        format: this.exportFormat.toLowerCase(),
        scale: this.exportScale,
        selectionOnly: hasSelection,
      });
    });

    sec.append(row, exportBtn);
    this.bodyEl.appendChild(sec);
  }
}
