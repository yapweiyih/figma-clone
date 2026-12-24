import { rgbaToHex, hexToRgba, rgbaToCss } from '/src/model/schema.js';

const PRESET_HEXES = [
  '#FFFFFF',
  '#E6E6E6',
  '#B3B3B3',
  '#757575',
  '#2A2F3A',
  '#16181D',
  '#000000',
  '#2563EB',
  '#60A5FA',
  '#14AE5C',
  '#FFCD29',
  '#FFA629',
  '#F24822',
  '#9747FF',
  '#FF4D6D',
  '#36CFC9',
];

const CLOSE_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2.5 2.5L9.5 9.5M9.5 2.5L2.5 9.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function isValidHexInput(str) {
  if (typeof str !== 'string') return false;
  const clean = str.trim().replace(/^#/, '');
  return /^([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(clean);
}

export function rgbToHsv({ r = 0, g = 0, b = 0 }) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  const s = max === 0 ? 0 : d / max;
  const v = max;

  if (d !== 0) {
    if (max === r) {
      h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    } else if (max === g) {
      h = ((b - r) / d + 2) / 6;
    } else {
      h = ((r - g) / d + 4) / 6;
    }
  }
  return { h: h * 360, s, v };
}

export function hsvToRgb(h, s, v) {
  const hh = (((h % 360) + 360) % 360) / 60;
  const c = v * s;
  const x = c * (1 - Math.abs((hh % 2) - 1));
  const m = v - c;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;

  if (hh >= 0 && hh < 1) {
    r1 = c; g1 = x; b1 = 0;
  } else if (hh < 2) {
    r1 = x; g1 = c; b1 = 0;
  } else if (hh < 3) {
    r1 = 0; g1 = c; b1 = x;
  } else if (hh < 4) {
    r1 = 0; g1 = x; b1 = c;
  } else if (hh < 5) {
    r1 = x; g1 = 0; b1 = c;
  } else {
    r1 = c; g1 = 0; b1 = x;
  }

  return { r: r1 + m, g: g1 + m, b: b1 + m };
}

export function paintToCssBackground(paint) {
  if (!paint) return 'transparent';
  const paintOpacity = paint.opacity ?? 1;
  if (paint.type === 'SOLID' || !paint.type) {
    const c = paint.color || { r: 0.85, g: 0.85, b: 0.85, a: 1 };
    return rgbaToCss({ ...c, a: (c.a ?? 1) * paintOpacity });
  }
  if (paint.type === 'GRADIENT_LINEAR' || paint.type === 'GRADIENT_RADIAL') {
    const stops = (paint.gradientStops || [])
      .slice()
      .sort((a, b) => a.position - b.position)
      .map((s) => {
        const c = s.color || { r: 0, g: 0, b: 0, a: 1 };
        return `${rgbaToCss({ ...c, a: (c.a ?? 1) * paintOpacity })} ${Math.round(s.position * 100)}%`;
      })
      .join(', ');
    if (!stops) return 'transparent';
    if (paint.type === 'GRADIENT_RADIAL') {
      return `radial-gradient(circle, ${stops})`;
    }
    const angle = getLinearGradientAngle(paint);
    return `linear-gradient(${Math.round(angle)}deg, ${stops})`;
  }
  return 'transparent';
}

function getLinearGradientAngle(paint) {
  if (typeof paint.angle === 'number' && Number.isFinite(paint.angle)) {
    return paint.angle;
  }
  const handles = paint.gradientHandlePositions;
  if (Array.isArray(handles) && handles.length >= 2) {
    const dx = handles[1].x - handles[0].x;
    const dy = handles[1].y - handles[0].y;
    return ((Math.atan2(dy, dx) * 180) / Math.PI + 90 + 360) % 360;
  }
  return 90;
}

function angleToHandles(angleDeg) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  const cx = Math.cos(rad) * 0.5;
  const cy = Math.sin(rad) * 0.5;
  const x0 = Number((0.5 - cx).toFixed(4));
  const y0 = Number((0.5 - cy).toFixed(4));
  const x1 = Number((0.5 + cx).toFixed(4));
  const y1 = Number((0.5 + cy).toFixed(4));
  // 3rd handle orthogonal to primary axis
  const x2 = Number((0.5 - cy).toFixed(4));
  const y2 = Number((0.5 + cx).toFixed(4));
  return [
    { x: x0, y: y0 },
    { x: x1, y: y1 },
    { x: x2, y: y2 },
  ];
}

let activePopover = null;
let cleanupDocListener = null;

export function closeColorPicker() {
  if (cleanupDocListener) {
    cleanupDocListener();
    cleanupDocListener = null;
  }
  if (activePopover) {
    activePopover.remove();
    activePopover = null;
  }
}

/**
 * Opens an interactive HSV / Hex / Alpha / Gradient color picker popover.
 * @param {object} opts
 * @param {HTMLElement} opts.anchorEl
 * @param {'paint'|'color'} [opts.mode='color']
 * @param {object} opts.value - Paint object (mode='paint') or RGBA {r,g,b,a} (mode='color')
 * @param {function(object, { commit: boolean, gestureStart?: boolean }): void} opts.onChange
 */
export function openColorPicker({ anchorEl, mode = 'color', value, onChange }) {
  closeColorPicker();

  let stateValue = structuredClone(
    value ||
      (mode === 'paint'
        ? { type: 'SOLID', visible: true, opacity: 1, color: { r: 0.85, g: 0.85, b: 0.85, a: 1 } }
        : { r: 0.85, g: 0.85, b: 0.85, a: 1 })
  );

  let activeStopIndex = 0;

  function getActiveColor() {
    if (mode === 'color') {
      return stateValue;
    }
    if (stateValue.type === 'GRADIENT_LINEAR' || stateValue.type === 'GRADIENT_RADIAL') {
      const stops = stateValue.gradientStops || [];
      if (stops.length === 0) {
        return { r: 0.5, g: 0.5, b: 0.5, a: 1 };
      }
      activeStopIndex = clamp(activeStopIndex, 0, stops.length - 1);
      return stops[activeStopIndex].color;
    }
    const c = stateValue.color || { r: 0.85, g: 0.85, b: 0.85, a: 1 };
    const effectiveAlpha = (c.a ?? 1) * (stateValue.opacity ?? 1);
    return { r: c.r, g: c.g, b: c.b, a: effectiveAlpha };
  }

  function setActiveColor(nextRgba) {
    const clean = {
      r: clamp(nextRgba.r ?? 0, 0, 1),
      g: clamp(nextRgba.g ?? 0, 0, 1),
      b: clamp(nextRgba.b ?? 0, 0, 1),
      a: clamp(nextRgba.a ?? 1, 0, 1),
    };
    if (mode === 'color') {
      stateValue = clean;
    } else if (stateValue.type === 'GRADIENT_LINEAR' || stateValue.type === 'GRADIENT_RADIAL') {
      stateValue.gradientStops[activeStopIndex].color = clean;
    } else {
      // Fold solid alpha cleanly into color.a and normalize paint.opacity = 1
      stateValue.color = clean;
      stateValue.opacity = 1;
    }
  }

  let hsv = rgbToHsv(getActiveColor());

  const pop = document.createElement('div');
  pop.className = 'color-picker-popover';
  activePopover = pop;

  const rect = anchorEl.getBoundingClientRect();
  const popWidth = 248;
  const popEstHeight = mode === 'paint' ? 390 : 320;
  let left = rect.left - popWidth - 12;
  if (left < 12) left = rect.right + 12;
  if (left + popWidth > window.innerWidth - 12) {
    left = Math.max(12, window.innerWidth - popWidth - 12);
  }
  let top = rect.top;
  if (top + popEstHeight > window.innerHeight - 12) {
    top = Math.max(12, window.innerHeight - popEstHeight - 12);
  }
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  // Header
  const header = document.createElement('div');
  header.className = 'cp-header';

  if (mode === 'paint') {
    const typeSeg = document.createElement('div');
    typeSeg.className = 'segmented';
    typeSeg.style.flex = '1';
    const types = [
      { id: 'SOLID', label: 'Solid' },
      { id: 'GRADIENT_LINEAR', label: 'Linear' },
      { id: 'GRADIENT_RADIAL', label: 'Radial' },
    ];
    for (const t of types) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `seg-btn ${(stateValue.type || 'SOLID') === t.id ? 'active' : ''}`;
      btn.textContent = t.label;
      btn.addEventListener('click', () => {
        switchPaintType(t.id);
      });
      typeSeg.appendChild(btn);
    }
    header.appendChild(typeSeg);
  } else {
    const title = document.createElement('span');
    title.style.fontWeight = '600';
    title.textContent = 'Color';
    header.appendChild(title);
  }

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'icon-btn';
  closeBtn.setAttribute('aria-label', 'Close color picker');
  closeBtn.innerHTML = CLOSE_SVG;
  closeBtn.addEventListener('click', closeColorPicker);
  header.appendChild(closeBtn);
  pop.appendChild(header);

  // Gradient bar & angle
  const gradientWrap = document.createElement('div');
  gradientWrap.style.display = 'none';
  gradientWrap.style.flexDirection = 'column';
  gradientWrap.style.gap = '6px';

  const gradBar = document.createElement('div');
  gradBar.className = 'cp-gradient-bar';

  const gradControls = document.createElement('div');
  gradControls.style.display = 'flex';
  gradControls.style.alignItems = 'center';
  gradControls.style.justifyContent = 'space-between';
  gradControls.style.gap = '6px';

  const angleField = document.createElement('div');
  angleField.className = 'num-field';
  angleField.style.width = '88px';
  const angleLabel = document.createElement('span');
  angleLabel.className = 'num-label';
  angleLabel.textContent = '°';
  const angleInput = document.createElement('input');
  angleInput.type = 'number';
  angleInput.className = 'num-input';
  angleInput.addEventListener('change', () => {
    const deg = Number(angleInput.value) || 0;
    stateValue.angle = deg;
    stateValue.gradientHandlePositions = angleToHandles(deg);
    emit(true, true);
    syncUI();
  });
  angleField.append(angleLabel, angleInput);

  const removeStopBtn = document.createElement('button');
  removeStopBtn.type = 'button';
  removeStopBtn.className = 'btn btn-secondary';
  removeStopBtn.style.height = '24px';
  removeStopBtn.style.padding = '0 8px';
  removeStopBtn.textContent = 'Remove stop';
  removeStopBtn.addEventListener('click', () => {
    const stops = stateValue.gradientStops || [];
    if (stops.length <= 2) return;
    stops.splice(activeStopIndex, 1);
    activeStopIndex = Math.max(0, activeStopIndex - 1);
    hsv = rgbToHsv(getActiveColor());
    emit(true, true);
    syncUI();
  });

  gradControls.append(angleField, removeStopBtn);
  gradientWrap.append(gradBar, gradControls);
  pop.appendChild(gradientWrap);

  gradBar.addEventListener('pointerdown', (e) => {
    if (e.target !== gradBar) return;
    const barRect = gradBar.getBoundingClientRect();
    const pos = clamp((e.clientX - barRect.left) / barRect.width, 0, 1);
    const col = structuredClone(getActiveColor());
    stateValue.gradientStops.push({ position: Number(pos.toFixed(3)), color: col });
    activeStopIndex = stateValue.gradientStops.length - 1;
    hsv = rgbToHsv(getActiveColor());
    emit(true, true);
    syncUI();
  });

  // SV Box
  const svBox = document.createElement('div');
  svBox.className = 'cp-sv-box';
  const svWhite = document.createElement('div');
  svWhite.className = 'cp-sv-white';
  const svBlack = document.createElement('div');
  svBlack.className = 'cp-sv-black';
  const svThumb = document.createElement('div');
  svThumb.className = 'cp-sv-thumb';
  svBox.append(svWhite, svBlack, svThumb);
  pop.appendChild(svBox);

  // Hue Slider
  const hueSlider = document.createElement('div');
  hueSlider.className = 'cp-slider cp-hue-slider';
  const hueThumb = document.createElement('div');
  hueThumb.className = 'cp-slider-thumb';
  hueSlider.appendChild(hueThumb);
  pop.appendChild(hueSlider);

  // Alpha Slider
  const alphaSlider = document.createElement('div');
  alphaSlider.className = 'cp-slider cp-alpha-slider';
  const alphaGrad = document.createElement('div');
  alphaGrad.className = 'cp-alpha-gradient';
  const alphaThumb = document.createElement('div');
  alphaThumb.className = 'cp-slider-thumb';
  alphaSlider.append(alphaGrad, alphaThumb);
  pop.appendChild(alphaSlider);

  // Hex + RGBA Inputs
  const inputsGrid = document.createElement('div');
  inputsGrid.style.display = 'grid';
  inputsGrid.style.gridTemplateColumns = '1.3fr 1fr';
  inputsGrid.style.gap = '6px';

  const hexField = document.createElement('div');
  hexField.className = 'num-field';
  const hexLabel = document.createElement('span');
  hexLabel.className = 'num-label';
  hexLabel.textContent = '#';
  const hexInput = document.createElement('input');
  hexInput.type = 'text';
  hexInput.className = 'num-input';
  hexInput.style.fontFamily = 'var(--font-mono)';
  hexInput.addEventListener('change', () => {
    const raw = hexInput.value.trim();
    if (!isValidHexInput(raw)) {
      // Revert invalid hex without corrupting color
      syncUI();
      return;
    }
    const current = getActiveColor();
    const clean = raw.replace(/^#/, '');
    const parsed =
      clean.length === 4 || clean.length === 8
        ? hexToRgba(raw)
        : hexToRgba(raw, current.a);
    setActiveColor(parsed);
    hsv = rgbToHsv(parsed);
    emit(true, true);
    syncUI();
  });
  hexField.append(hexLabel, hexInput);

  const alphaField = document.createElement('div');
  alphaField.className = 'num-field';
  const alphaLabel = document.createElement('span');
  alphaLabel.className = 'num-label';
  alphaLabel.textContent = 'A';
  const alphaInput = document.createElement('input');
  alphaInput.type = 'number';
  alphaInput.min = '0';
  alphaInput.max = '100';
  alphaInput.className = 'num-input';
  alphaInput.addEventListener('change', () => {
    const rawVal = Number(alphaInput.value);
    if (!Number.isFinite(rawVal)) {
      syncUI();
      return;
    }
    const pct = clamp(rawVal, 0, 100);
    const cur = getActiveColor();
    setActiveColor({ ...cur, a: pct / 100 });
    emit(true, true);
    syncUI();
  });
  alphaField.append(alphaLabel, alphaInput);

  inputsGrid.append(hexField, alphaField);
  pop.appendChild(inputsGrid);

  // R/G/B inputs
  const rgbGrid = document.createElement('div');
  rgbGrid.className = 'prop-grid-4';
  rgbGrid.style.gridTemplateColumns = 'repeat(3, 1fr)';

  function makeChannelInput(label, channelKey) {
    const wrap = document.createElement('div');
    wrap.className = 'num-field';
    const lbl = document.createElement('span');
    lbl.className = 'num-label';
    lbl.textContent = label;
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = '0';
    inp.max = '255';
    inp.className = 'num-input';
    inp.addEventListener('change', () => {
      const rawVal = Number(inp.value);
      if (!Number.isFinite(rawVal)) {
        syncUI();
        return;
      }
      const v = clamp(Math.round(rawVal), 0, 255) / 255;
      const cur = getActiveColor();
      const next = { ...cur, [channelKey]: v };
      setActiveColor(next);
      hsv = rgbToHsv(next);
      emit(true, true);
      syncUI();
    });
    wrap.append(lbl, inp);
    return { wrap, inp };
  }

  const rChannel = makeChannelInput('R', 'r');
  const gChannel = makeChannelInput('G', 'g');
  const bChannel = makeChannelInput('B', 'b');
  rgbGrid.append(rChannel.wrap, gChannel.wrap, bChannel.wrap);
  pop.appendChild(rgbGrid);

  // Preset swatches
  const presets = document.createElement('div');
  presets.className = 'cp-presets';
  for (const hex of PRESET_HEXES) {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = 'cp-preset-dot';
    dot.style.background = hex;
    dot.title = hex;
    dot.addEventListener('click', () => {
      const cur = getActiveColor();
      const parsed = hexToRgba(hex, cur.a);
      setActiveColor(parsed);
      hsv = rgbToHsv(parsed);
      emit(true, true);
      syncUI();
    });
    presets.appendChild(dot);
  }
  pop.appendChild(presets);

  document.body.appendChild(pop);

  function emit(commit, gestureStart = false) {
    onChange(structuredClone(stateValue), { commit, gestureStart });
  }

  function switchPaintType(nextType) {
    const curColor = structuredClone(getActiveColor());
    if (nextType === 'SOLID') {
      stateValue = {
        type: 'SOLID',
        visible: stateValue.visible ?? true,
        opacity: 1,
        color: curColor,
      };
    } else {
      const existingStops =
        Array.isArray(stateValue.gradientStops) && stateValue.gradientStops.length >= 2
          ? stateValue.gradientStops
          : [
              { position: 0, color: curColor },
              {
                position: 1,
                color: {
                  r: clamp(curColor.r * 0.4, 0, 1),
                  g: clamp(curColor.g * 0.4, 0, 1),
                  b: clamp(curColor.b * 0.8 + 0.2, 0, 1),
                  a: curColor.a,
                },
              },
            ];
      if (nextType === 'GRADIENT_RADIAL') {
        stateValue = {
          type: 'GRADIENT_RADIAL',
          visible: stateValue.visible ?? true,
          opacity: stateValue.opacity ?? 1,
          gradientStops: existingStops,
          gradientHandlePositions: [
            { x: 0.5, y: 0.5 },
            { x: 1, y: 0.5 },
            { x: 0.5, y: 1 },
          ],
        };
      } else {
        const angle = getLinearGradientAngle(stateValue);
        stateValue = {
          type: 'GRADIENT_LINEAR',
          visible: stateValue.visible ?? true,
          opacity: stateValue.opacity ?? 1,
          gradientStops: existingStops,
          gradientHandlePositions: angleToHandles(angle),
          angle,
        };
      }
      activeStopIndex = 0;
    }
    hsv = rgbToHsv(getActiveColor());
    emit(true, true);
    if (mode === 'paint') {
      const btns = header.querySelectorAll('.seg-btn');
      btns.forEach((b, idx) => {
        const ids = ['SOLID', 'GRADIENT_LINEAR', 'GRADIENT_RADIAL'];
        b.classList.toggle('active', ids[idx] === (stateValue.type || 'SOLID'));
      });
    }
    syncUI();
  }

  function attachDrag(el, onMove) {
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      onMove(e, false, true);

      const moveHandler = (ev) => onMove(ev, false, false);
      const upHandler = (ev) => {
        onMove(ev, true, false);
        el.removeEventListener('pointermove', moveHandler);
        el.removeEventListener('pointerup', upHandler);
        el.removeEventListener('pointercancel', upHandler);
      };
      el.addEventListener('pointermove', moveHandler);
      el.addEventListener('pointerup', upHandler);
      el.addEventListener('pointercancel', upHandler);
    });
  }

  attachDrag(svBox, (e, isEnd, isStart) => {
    const r = svBox.getBoundingClientRect();
    hsv.s = clamp((e.clientX - r.left) / r.width, 0, 1);
    hsv.v = clamp(1 - (e.clientY - r.top) / r.height, 0, 1);
    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    const cur = getActiveColor();
    setActiveColor({ ...rgb, a: cur.a });
    emit(isEnd, isStart);
    syncUI();
  });

  attachDrag(hueSlider, (e, isEnd, isStart) => {
    const r = hueSlider.getBoundingClientRect();
    hsv.h = clamp((e.clientX - r.left) / r.width, 0, 1) * 360;
    const rgb = hsvToRgb(hsv.h, hsv.s, hsv.v);
    const cur = getActiveColor();
    setActiveColor({ ...rgb, a: cur.a });
    emit(isEnd, isStart);
    syncUI();
  });

  attachDrag(alphaSlider, (e, isEnd, isStart) => {
    const r = alphaSlider.getBoundingClientRect();
    const a = clamp((e.clientX - r.left) / r.width, 0, 1);
    const cur = getActiveColor();
    setActiveColor({ ...cur, a });
    emit(isEnd, isStart);
    syncUI();
  });

  function renderGradientStops() {
    const isGrad =
      mode === 'paint' &&
      (stateValue.type === 'GRADIENT_LINEAR' || stateValue.type === 'GRADIENT_RADIAL');
    gradientWrap.style.display = isGrad ? 'flex' : 'none';
    if (!isGrad) return;

    const stops = (stateValue.gradientStops || [])
      .slice()
      .sort((a, b) => a.position - b.position);
    const cssStops = stops
      .map((s) => `${rgbaToCss(s.color)} ${Math.round(s.position * 100)}%`)
      .join(', ');
    gradBar.style.background = `linear-gradient(to right, ${cssStops})`;
    gradBar.innerHTML = '';

    stateValue.gradientStops.forEach((stop, idx) => {
      const handle = document.createElement('div');
      handle.className = `cp-stop-handle ${idx === activeStopIndex ? 'active' : ''}`;
      handle.style.left = `${clamp(stop.position, 0, 1) * 100}%`;
      handle.style.background = rgbaToCss(stop.color);

      handle.addEventListener('pointerdown', (e) => {
        e.stopPropagation();
        e.preventDefault();
        activeStopIndex = idx;
        hsv = rgbToHsv(getActiveColor());
        emit(false, true);
        syncUI();

        const barRect = gradBar.getBoundingClientRect();
        const move = (ev) => {
          stop.position = Number(clamp((ev.clientX - barRect.left) / barRect.width, 0, 1).toFixed(3));
          emit(false, false);
          syncUI();
        };
        const up = (ev) => {
          stop.position = Number(clamp((ev.clientX - barRect.left) / barRect.width, 0, 1).toFixed(3));
          emit(true, false);
          syncUI();
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });

      gradBar.appendChild(handle);
    });

    angleField.style.display = stateValue.type === 'GRADIENT_LINEAR' ? 'flex' : 'none';
    angleInput.value = String(Math.round(getLinearGradientAngle(stateValue)));
    removeStopBtn.disabled = stateValue.gradientStops.length <= 2;
  }

  function syncUI() {
    renderGradientStops();
    const cur = getActiveColor();
    const pureHue = hsvToRgb(hsv.h, 1, 1);
    svBox.style.background = `rgb(${Math.round(pureHue.r * 255)}, ${Math.round(pureHue.g * 255)}, ${Math.round(pureHue.b * 255)})`;
    svThumb.style.left = `${clamp(hsv.s, 0, 1) * 100}%`;
    svThumb.style.top = `${(1 - clamp(hsv.v, 0, 1)) * 100}%`;
    hueThumb.style.left = `${(clamp(hsv.h, 0, 360) / 360) * 100}%`;

    const rgbCss = `rgb(${Math.round(cur.r * 255)}, ${Math.round(cur.g * 255)}, ${Math.round(cur.b * 255)})`;
    alphaGrad.style.background = `linear-gradient(to right, transparent, ${rgbCss})`;
    alphaThumb.style.left = `${clamp(cur.a ?? 1, 0, 1) * 100}%`;

    hexInput.value = rgbaToHex(cur).replace(/^#/, '').slice(0, 6).toUpperCase();
    if (document.activeElement !== alphaInput) {
      alphaInput.value = String(Math.round((cur.a ?? 1) * 100));
    }
    if (document.activeElement !== rChannel.inp) {
      rChannel.inp.value = String(Math.round((cur.r ?? 0) * 255));
    }
    if (document.activeElement !== gChannel.inp) {
      gChannel.inp.value = String(Math.round((cur.g ?? 0) * 255));
    }
    if (document.activeElement !== bChannel.inp) {
      bChannel.inp.value = String(Math.round((cur.b ?? 0) * 255));
    }
  }

  syncUI();

  const onDocDown = (e) => {
    if (!pop.contains(e.target) && !anchorEl.contains(e.target)) {
      closeColorPicker();
    }
  };
  const onDocKey = (e) => {
    if (e.key === 'Escape') {
      closeColorPicker();
    }
  };

  setTimeout(() => {
    document.addEventListener('pointerdown', onDocDown);
    document.addEventListener('keydown', onDocKey);
  }, 0);

  cleanupDocListener = () => {
    document.removeEventListener('pointerdown', onDocDown);
    document.removeEventListener('keydown', onDocKey);
  };
}
