/* ═══════════════════════════════════════════════════
   Brush Crop Image Tool — shape-engine.js
   Second crop tool: pick a preset shape, drag it into place,
   resize/rotate it with sliders, then stamp it into the SAME
   mask BrushEngine owns — so Brush and Shape can be combined,
   and both share one undo/redo history.

   Every shape is drawn in a local -50..50 box (centered on its
   own origin); placing it is just translate → rotate → scale,
   so one generic stamp() function handles all of them.
═══════════════════════════════════════════════════ */

const ShapeEngine = (() => {

  /* ══════════════════════════════════════
     SHAPE LIBRARY
     Each fn draws a closed path in a -50..50 box, assuming the
     context is already translated/rotated/scaled into place.
     Approximate, stylized versions — not pixel-traced from any
     reference — but clean, closed, fillable crop shapes.
  ══════════════════════════════════════ */
  function _regularPolygon(ctx, sides, r, rotateOffset) {
    ctx.beginPath();
    for (let i = 0; i < sides; i++) {
      const a = rotateOffset + (i / sides) * Math.PI * 2;
      const x = Math.cos(a) * r, y = Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }

  function _polyPoints(ctx, pts) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y)));
    ctx.closePath();
  }

  const SHAPES = {
    circle: (ctx) => { ctx.beginPath(); ctx.arc(0, 0, 48, 0, Math.PI * 2); ctx.closePath(); },

    square: (ctx) => _polyPoints(ctx, [[-45, -45], [45, -45], [45, 45], [-45, 45]]),

    triangle: (ctx) => _polyPoints(ctx, [[0, -48], [43, 34], [-43, 34]]),

    ellipse: (ctx) => { ctx.beginPath(); ctx.ellipse(0, 0, 48, 34, 0, 0, Math.PI * 2); ctx.closePath(); },

    cross: (ctx) => {
      const a = 18; // arm half-width
      _polyPoints(ctx, [
        [-a, -48], [a, -48], [a, -a], [48, -a], [48, a], [a, a],
        [a, 48], [-a, 48], [-a, a], [-48, a], [-48, -a], [-a, -a]
      ]);
    },

    rectangle: (ctx) => _polyPoints(ctx, [[-34, -48], [34, -48], [34, 48], [-34, 48]]),

    pentagon: (ctx) => _regularPolygon(ctx, 5, 48, -Math.PI / 2),

    diamond: (ctx) => _polyPoints(ctx, [[0, -48], [48, 0], [0, 48], [-48, 0]]),

    heptagon: (ctx) => _regularPolygon(ctx, 7, 46, -Math.PI / 2),

    crescent: (ctx) => {
      ctx.beginPath();
      ctx.arc(-6, 0, 45, Math.PI * 0.5, Math.PI * 1.5, false);
      ctx.arc(14, 0, 45, Math.PI * 1.5, Math.PI * 0.5, true);
      ctx.closePath();
    },

    hexagon: (ctx) => _regularPolygon(ctx, 6, 46, 0),

    trapezium: (ctx) => _polyPoints(ctx, [[-22, -46], [22, -46], [46, 46], [-46, 46]]),

    star: (ctx) => {
      const outer = 48, inner = 19;
      const pts = [];
      for (let i = 0; i < 10; i++) {
        const r = i % 2 === 0 ? outer : inner;
        const a = -Math.PI / 2 + i * (Math.PI / 5);
        pts.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
      _polyPoints(ctx, pts);
    },

    heart: (ctx) => {
      const pts = [];
      const N = 48;
      for (let i = 0; i <= N; i++) {
        const t = (i / N) * Math.PI * 2;
        const x = 16 * Math.pow(Math.sin(t), 3);
        const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
        pts.push([x * 2.55, -y * 2.55]);
      }
      _polyPoints(ctx, pts);
    },

    arrow: (ctx) => _polyPoints(ctx, [
      [-46, -14], [8, -14], [8, -38], [46, 0], [8, 38], [8, 14], [-46, 14]
    ]),

    parallelogram: (ctx) => _polyPoints(ctx, [[-16, -46], [46, -46], [16, 46], [-46, 46]]),

    octagon: (ctx) => _regularPolygon(ctx, 8, 46, Math.PI / 8),

    quatrefoil: (ctx) => {
      const offset = 22, r = 27;
      const centers = [[0, -offset], [offset, 0], [0, offset], [-offset, 0]];
      ctx.beginPath();
      centers.forEach(([ox, oy]) => {
        ctx.moveTo(ox + r, oy);
        ctx.arc(ox, oy, r, 0, Math.PI * 2);
      });
      ctx.closePath();
    },

    'curvilinear-triangle': (ctx) => {
      const A = { x: 0, y: -46 }, B = { x: 40, y: 28 }, C = { x: -40, y: 28 };
      const cx = (A.x + B.x + C.x) / 3, cy = (A.y + B.y + C.y) / 3;
      const ctrl = (P, Q) => {
        const mx = (P.x + Q.x) / 2, my = (P.y + Q.y) / 2;
        return { x: cx + (mx - cx) * 1.55, y: cy + (my - cy) * 1.55 };
      };
      const cAB = ctrl(A, B), cBC = ctrl(B, C), cCA = ctrl(C, A);
      ctx.beginPath();
      ctx.moveTo(A.x, A.y);
      ctx.quadraticCurveTo(cAB.x, cAB.y, B.x, B.y);
      ctx.quadraticCurveTo(cBC.x, cBC.y, C.x, C.y);
      ctx.quadraticCurveTo(cCA.x, cCA.y, A.x, A.y);
      ctx.closePath();
    }
  };

  /* ══════════════════════════════════════
     STATE
  ══════════════════════════════════════ */
  let overlay, octx, canvasEngine, brushEngine;
  let dpr = 1;

  const state = {
    enabled: false,
    shapeKey: null,
    cx: 0, cy: 0,          // center, in mask/indicator pixel space
    sizePct: 55,             // 10..100 slider — % of the shorter stage dimension
    rotationDeg: 0,
    dragging: false,
    resizing: false,
    rotating: false,
    dragOffset: { x: 0, y: 0 }
  };

  // Local-space anchors (in the same -50..50 box every shape draws
  // in) that the two draggable handles sit on.
  const HANDLE_LOCAL = { x: 40, y: 40 };            // resize
  const HANDLE_LOCAL_DIST = Math.hypot(HANDLE_LOCAL.x, HANDLE_LOCAL.y);
  const ROTATE_LOCAL = { x: 0, y: -68 };             // rotate, straight "up" at 0°

  let changeCb = null;
  function onChange(cb) { changeCb = cb; }
  function _fireChange() { if (typeof changeCb === 'function') changeCb(); }

  /* ══════════════════════════════════════
     INIT
  ══════════════════════════════════════ */
  function init(overlayCanvas, cEngine, bEngine) {
    overlay = overlayCanvas;
    canvasEngine = cEngine;
    brushEngine = bEngine;
    octx = overlay.getContext('2d');
    dpr = canvasEngine.getDpr();

    overlay.addEventListener('pointerdown', _onPointerDown);
    overlay.addEventListener('pointermove', _onPointerMove);
    window.addEventListener('pointerup', _onPointerUp);
    window.addEventListener('pointercancel', _onPointerUp);
  }

  function setEnabled(on) {
    state.enabled = !!on;
    if (state.enabled && !state.shapeKey) {
      // Default to the stage center the first time the Shape tool opens.
      state.cx = overlay.width / 2;
      state.cy = overlay.height / 2;
    }
    _render();
  }

  function selectShape(key) {
    state.shapeKey = key;
    if (!state.cx && !state.cy) {
      state.cx = overlay.width / 2;
      state.cy = overlay.height / 2;
    }
    _render();
  }

  function setSizePct(pct) { state.sizePct = pct; _render(); }
  function setRotationDeg(deg) { state.rotationDeg = deg; _render(); }
  function getSizePct() { return state.sizePct; }
  function getRotationDeg() { return state.rotationDeg; }
  function hasActiveShape() { return !!state.shapeKey; }

  function deselect() {
    state.shapeKey = null;
    state.dragging = false;
    state.resizing = false;
    state.rotating = false;
    _render();
  }

  function _scale() {
    const shortSide = Math.min(overlay.width, overlay.height);
    return (state.sizePct / 100) * (shortSide / 100);
  }

  // Transform a point from the shape's local -50..50 box into
  // current overlay pixel space (same math the shape itself uses).
  function _transformLocalPoint(local) {
    const scale = _scale();
    const rad = (state.rotationDeg * Math.PI) / 180;
    const sx = local.x * scale, sy = local.y * scale;
    const rx = sx * Math.cos(rad) - sy * Math.sin(rad);
    const ry = sx * Math.sin(rad) + sy * Math.cos(rad);
    return { x: state.cx + rx, y: state.cy + ry };
  }

  function _resizeHandlePos() { return _transformLocalPoint(HANDLE_LOCAL); }
  function _rotateHandlePos() { return _transformLocalPoint(ROTATE_LOCAL); }

  /* ══════════════════════════════════════
     DRAG TO POSITION
  ══════════════════════════════════════ */
  function _stagePoint(e) {
    const rect = overlay.getBoundingClientRect();
    const scaleX = overlay.width / rect.width;
    const scaleY = overlay.height / rect.height;
    return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
  }

  function _onPointerDown(e) {
    if (!state.enabled || !state.shapeKey || !canvasEngine.hasImage()) return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);
    const p = _stagePoint(e);
    const hitRadius = 22 * dpr;

    const rp = _rotateHandlePos();
    if (Math.hypot(p.x - rp.x, p.y - rp.y) <= hitRadius) {
      state.rotating = true;
      return;
    }

    const hp = _resizeHandlePos();
    if (Math.hypot(p.x - hp.x, p.y - hp.y) <= hitRadius) {
      state.resizing = true;
      return;
    }

    state.dragging = true;
    state.dragOffset = { x: p.x - state.cx, y: p.y - state.cy };
  }

  function _onPointerMove(e) {
    if (!state.resizing && !state.dragging && !state.rotating) return;
    e.preventDefault();
    const p = _stagePoint(e);

    if (state.rotating) {
      const dx = p.x - state.cx, dy = p.y - state.cy;
      let deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
      deg = ((deg % 360) + 360) % 360;
      state.rotationDeg = Math.round(deg);
      _render();
      _fireChange();
      return;
    }

    if (state.resizing) {
      const dist = Math.hypot(p.x - state.cx, p.y - state.cy);
      const shortSide = Math.min(overlay.width, overlay.height);
      const unitScale = shortSide / 100;
      let pct = (dist / (unitScale * HANDLE_LOCAL_DIST)) * 100;
      pct = Math.max(10, Math.min(100, Math.round(pct)));
      state.sizePct = pct;
      _render();
      _fireChange();
      return;
    }

    state.cx = p.x - state.dragOffset.x;
    state.cy = p.y - state.dragOffset.y;
    _render();
  }

  function _onPointerUp() {
    state.dragging = false;
    state.resizing = false;
    state.rotating = false;
  }

  /* ══════════════════════════════════════
     LIVE PREVIEW — dashed outline + translucent fill, drawn on
     top of BrushEngine's indicator (this canvas is layered above
     it) so the placement is obvious before committing.
  ══════════════════════════════════════ */
  function _render() {
    if (!octx || !state.enabled) return;
    // Repaint the current committed mask first (brush strokes and
    // any already-stamped shapes), then layer this shape's live
    // preview on top — so switching to Shape never hides prior work.
    brushEngine.renderIndicator();
    if (!state.shapeKey) return;

    const drawFn = SHAPES[state.shapeKey];
    if (!drawFn) return;

    const shortSide = Math.min(overlay.width, overlay.height);
    const scale = (state.sizePct / 100) * (shortSide / 100);

    octx.save();
    octx.translate(state.cx, state.cy);
    octx.rotate((state.rotationDeg * Math.PI) / 180);
    octx.scale(scale, scale);
    drawFn(octx);                              // builds the path (already transformed)

    // Fill + stroke while still inside the same transform so both
    // read the exact path drawFn just built.
    octx.fillStyle = 'rgba(66, 181, 164, 0.30)';
    octx.fill();
    octx.lineWidth = 2 / scale;                 // keep stroke visually ~2px regardless of shape scale
    octx.setLineDash([6 / scale, 5 / scale]);
    octx.strokeStyle = '#2E8577';
    octx.stroke();
    octx.restore();

    // Handles — drawn in plain overlay space (not the shape's own
    // rotated/scaled transform) so each renders as a clean circle
    // regardless of the shape's current rotation.
    const hp = _resizeHandlePos();
    const rp = _rotateHandlePos();

    // Thin guide line from center to the rotate handle, so it's
    // obviously "grab and swing" rather than a stray dot.
    octx.beginPath();
    octx.moveTo(state.cx, state.cy);
    octx.lineTo(rp.x, rp.y);
    octx.strokeStyle = 'rgba(46, 133, 119, 0.55)';
    octx.lineWidth = 1.5 * dpr;
    octx.setLineDash([]);
    octx.stroke();

    _drawHandleDot(hp, '#2E8577');
    _drawHandleDot(rp, '#c9762f');
  }

  function _drawHandleDot(pos, ringColor) {
    octx.beginPath();
    octx.arc(pos.x, pos.y, 9 * dpr, 0, Math.PI * 2);
    octx.fillStyle = '#ffffff';
    octx.fill();
    octx.lineWidth = 2.5 * dpr;
    octx.strokeStyle = ringColor;
    octx.setLineDash([]);
    octx.stroke();
  }

  /* ══════════════════════════════════════
     STAMP — commit the current placement into BrushEngine's mask
  ══════════════════════════════════════ */
  function addToCrop() {
    if (!state.shapeKey || !canvasEngine.hasImage()) return false;

    const mctx = brushEngine.getMaskCtx();
    const drawFn = SHAPES[state.shapeKey];
    const shortSide = Math.min(overlay.width, overlay.height);
    const scale = (state.sizePct / 100) * (shortSide / 100);

    brushEngine.pushSnapshot();

    mctx.save();
    mctx.globalCompositeOperation = 'source-over';
    mctx.fillStyle = '#ffffff';
    mctx.translate(state.cx, state.cy);
    mctx.rotate((state.rotationDeg * Math.PI) / 180);
    mctx.scale(scale, scale);
    drawFn(mctx);
    mctx.fill();
    mctx.restore();

    brushEngine.refreshAfterExternalEdit();
    _render();
    _fireChange();
    return true;
  }

  /* ══════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════ */
  return {
    init,
    onChange,
    setEnabled,
    selectShape,
    setSizePct,
    setRotationDeg,
    getSizePct,
    getRotationDeg,
    hasActiveShape,
    deselect,
    addToCrop,
    render: _render,
    SHAPE_KEYS: Object.keys(SHAPES)
  };

})();
