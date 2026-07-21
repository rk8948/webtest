/* ═══════════════════════════════════════════════════
   Brush Crop Image Tool — brush-engine.js
   Paints a KEEP-mask that Shape (shape-engine.js) also draws
   into, and Export (export.js) reads from.

   Two-canvas design:
   ── mask canvas (hidden, offscreen)  — the source of truth.
      Solid, full-alpha stamps/paths. Nothing about it is ever
      shown directly; it exists purely for accurate crop math.
   ── indicator canvas (visible, bc-draw-canvas in the DOM) —
      re-rendered from the mask on every change: mask shape,
      recolored to a translucent tint, so the photo stays
      visible underneath while painting. Tint color reflects
      Invert state — teal means "this stays", amber means
      "this goes" — so the person always knows what they'll get
      before they crop.

   Single brush (the old Freehand/Smart-Snap split is gone —
   smoothing + edge cleanup now run by default on every stroke,
   so there's one professional brush instead of two half-options)
   plus Eraser. Invert is a display/export flag only — it never
   touches the mask data, so toggling it back and forth never
   costs any drawn work.

   Undo/redo snapshots the hidden mask canvas (not the tinted
   indicator) — simple, robust, and shared with shape-engine.js
   so Brush and Shape strokes sit in one combined history.
═══════════════════════════════════════════════════ */

const BrushEngine = (() => {

  const MAX_HISTORY = 24;
  const SMOOTH_WINDOW = 4;       // points averaged — removes hand-shake
  const CLEAN_BLUR_PX = 2.5;     // post-stroke edge cleanup blur radius
  const ALPHA_THRESHOLD = 128;   // re-threshold cutoff after blur

  const DIM_COLOR = 'rgba(10, 12, 16, 0.55)';   // darkens whatever will NOT be kept

  let overlay, octx;          // visible indicator canvas (DOM)
  let mask, mctx;             // hidden logic mask canvas (offscreen)
  let canvasEngine;
  let dpr = 1;

  const state = {
    mode: 'brush',            // 'brush' | 'eraser'
    brushSize: 28,             // CSS px, as chosen on the slider
    invert: false,
    enabled: true,             // false while the Shape tab owns the canvas
    drawing: false,
    hasMask: false,
    rawPoints: [],
    lastStampPt: null
  };

  const undoStack = [];
  const redoStack = [];
  let changeCb = null;

  /* ══════════════════════════════════════
     INIT
  ══════════════════════════════════════ */
  function init(overlayCanvas, engine) {
    overlay = overlayCanvas;
    canvasEngine = engine;
    octx = overlay.getContext('2d', { willReadFrequently: true });
    dpr = canvasEngine.getDpr();

    mask = document.createElement('canvas');
    mctx = mask.getContext('2d', { willReadFrequently: true });

    _attachPointerEvents();
  }

  function onChange(cb) { changeCb = cb; }
  function _fireChange() { if (typeof changeCb === 'function') changeCb(); }

  /* ══════════════════════════════════════
     SIZING — keep mask + indicator pixel-matched to the stage.
     Called by main.js right after CanvasEngine.refit()/render().
  ══════════════════════════════════════ */
  function syncSize() {
    const size = canvasEngine.getStageSize();
    if (!size) return;

    const newW = Math.round(size * dpr);
    const newH = Math.round(size * dpr);
    if (mask.width === newW && mask.height === newH) return;

    // Preserve existing mask content by stretching it into the new size.
    let prevMask = null;
    if (mask.width > 0 && mask.height > 0 && state.hasMask) {
      prevMask = document.createElement('canvas');
      prevMask.width = mask.width;
      prevMask.height = mask.height;
      prevMask.getContext('2d').drawImage(mask, 0, 0);
    }

    mask.width = newW;
    mask.height = newH;
    overlay.width = newW;
    overlay.height = newH;

    if (prevMask) {
      mctx.clearRect(0, 0, mask.width, mask.height);
      mctx.drawImage(prevMask, 0, 0, prevMask.width, prevMask.height, 0, 0, mask.width, mask.height);
    }

    _renderIndicator();
  }

  /* ══════════════════════════════════════
     CONTROLS
  ══════════════════════════════════════ */
  function setMode(mode) { state.mode = mode; }
  function setBrushSize(px) { state.brushSize = px; }

  function setInvert(on) {
    state.invert = !!on;
    _renderIndicator();
    _fireChange();
  }
  function getInvert() { return state.invert; }

  /* ══════════════════════════════════════
     POINTER EVENTS
  ══════════════════════════════════════ */
  function _attachPointerEvents() {
    overlay.addEventListener('pointerdown', _onPointerDown);
    overlay.addEventListener('pointermove', _onPointerMove);
    window.addEventListener('pointerup', _onPointerUp);
    window.addEventListener('pointercancel', _onPointerUp);
  }

  function _stagePoint(e) {
    const rect = overlay.getBoundingClientRect();
    const scaleX = mask.width / rect.width;
    const scaleY = mask.height / rect.height;
    return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
  }

  function _onPointerDown(e) {
    if (!state.enabled || !canvasEngine.hasImage()) return;
    e.preventDefault();
    overlay.setPointerCapture(e.pointerId);

    pushSnapshot();

    state.drawing = true;
    state.rawPoints = [];
    state.lastStampPt = null;

    _feedPoint(_stagePoint(e));
  }

  function _onPointerMove(e) {
    if (!state.drawing) return;
    e.preventDefault();
    _feedPoint(_stagePoint(e));
  }

  function _onPointerUp() {
    if (!state.drawing) return;
    state.drawing = false;

    if (state.mode === 'brush') _cleanEdges();

    state.hasMask = _computeHasMask();
    redoStack.length = 0;
    _renderIndicator();
    _fireChange();
  }

  /* ══════════════════════════════════════
     STROKE PAINTING (onto the hidden mask)
  ══════════════════════════════════════ */
  function _feedPoint(p) {
    state.rawPoints.push(p);

    // Moving-average smoothing runs for both modes — a professional
    // brush shouldn't wobble with the hand, and a precise eraser
    // benefits from the same steady line.
    const win = state.rawPoints.slice(-SMOOTH_WINDOW);
    const avg = win.reduce((a, pt) => ({ x: a.x + pt.x, y: a.y + pt.y }), { x: 0, y: 0 });
    const stampPt = { x: avg.x / win.length, y: avg.y / win.length };

    if (!state.lastStampPt) {
      _stampDab(stampPt.x, stampPt.y);
    } else {
      _stampLine(state.lastStampPt, stampPt);
    }
    state.lastStampPt = stampPt;

    _renderIndicator();
  }

  function _stampDab(x, y) {
    const r = (state.brushSize / 2) * dpr;
    mctx.save();
    mctx.globalCompositeOperation = (state.mode === 'eraser') ? 'destination-out' : 'source-over';
    mctx.fillStyle = '#ffffff';
    mctx.beginPath();
    mctx.arc(x, y, r, 0, Math.PI * 2);
    mctx.fill();
    mctx.restore();
  }

  // Overlapping dabs along the segment so fast pointer motion still
  // leaves a continuous, gap-free stroke.
  function _stampLine(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.hypot(dx, dy);
    const step = Math.max(1, (state.brushSize * dpr) / 4);
    const steps = Math.max(1, Math.ceil(dist / step));

    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      _stampDab(from.x + dx * t, from.y + dy * t);
    }
  }

  /* ══════════════════════════════════════
     POST-STROKE EDGE CLEANUP (brush strokes only)
     Blur the mask's alpha channel then re-threshold it back to
     hard 0/255. Blurring rounds off jagged, hand-shake edges;
     re-thresholding keeps the crop edge crisp instead of soft, so
     it still reads as a clean, professional shape.
  ══════════════════════════════════════ */
  function _cleanEdges() {
    const w = mask.width, h = mask.height;
    if (!w || !h) return;

    const snapshot = document.createElement('canvas');
    snapshot.width = w;
    snapshot.height = h;
    snapshot.getContext('2d').drawImage(mask, 0, 0);

    mctx.clearRect(0, 0, w, h);
    mctx.filter = `blur(${CLEAN_BLUR_PX * dpr}px)`;
    mctx.drawImage(snapshot, 0, 0);
    mctx.filter = 'none';

    const imgData = mctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    for (let i = 3; i < d.length; i += 4) {
      d[i] = d[i] >= ALPHA_THRESHOLD ? 255 : 0;
    }
    mctx.putImageData(imgData, 0, 0);
  }

  function _computeHasMask() {
    const d = mctx.getImageData(0, 0, mask.width, mask.height).data;
    for (let i = 3; i < d.length; i += 4) {
      if (d[i] > 0) return true;
    }
    return false;
  }

  /* ══════════════════════════════════════
     INDICATOR — dims whatever will be REMOVED, leaves the KEPT
     region completely clear so the real photo shows through.
     Invert flips which side is dimmed:
     ── Invert off: kept = mask       → dim = everywhere EXCEPT the mask
     ── Invert on : kept = ¬mask      → dim = the mask itself
     This is what makes toggling Invert visibly change the
     highlighted area immediately, instead of only at export.
  ══════════════════════════════════════ */
  function _renderIndicator() {
    if (!octx || !overlay.width || !overlay.height) return;
    octx.clearRect(0, 0, overlay.width, overlay.height);

    octx.fillStyle = DIM_COLOR;
    octx.fillRect(0, 0, overlay.width, overlay.height);

    octx.globalCompositeOperation = state.invert ? 'destination-in' : 'destination-out';
    octx.drawImage(mask, 0, 0);
    octx.globalCompositeOperation = 'source-over';
  }

  /* ══════════════════════════════════════
     UNDO / REDO — full mask snapshots, capped history.
     Exposed so shape-engine.js can push a snapshot before it
     stamps a shape, keeping Brush + Shape in one shared history.
  ══════════════════════════════════════ */
  function pushSnapshot() {
    const snap = document.createElement('canvas');
    snap.width = mask.width;
    snap.height = mask.height;
    snap.getContext('2d').drawImage(mask, 0, 0);
    undoStack.push(snap);
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
  }

  function _restoreSnapshot(snap) {
    mctx.clearRect(0, 0, mask.width, mask.height);
    if (snap) mctx.drawImage(snap, 0, 0);
  }

  function undo() {
    if (!undoStack.length) return;
    const current = document.createElement('canvas');
    current.width = mask.width;
    current.height = mask.height;
    current.getContext('2d').drawImage(mask, 0, 0);
    redoStack.push(current);

    _restoreSnapshot(undoStack.pop());
    state.hasMask = _computeHasMask();
    _renderIndicator();
    _fireChange();
  }

  function redo() {
    if (!redoStack.length) return;
    pushSnapshot();
    _restoreSnapshot(redoStack.pop());
    state.hasMask = _computeHasMask();
    _renderIndicator();
    _fireChange();
  }

  function clear() {
    if (!state.hasMask) return;
    pushSnapshot();
    redoStack.length = 0;
    mctx.clearRect(0, 0, mask.width, mask.height);
    state.hasMask = false;
    _renderIndicator();
    _fireChange();
  }

  /* ══════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════ */
  return {
    init,
    onChange,
    syncSize,
    setMode,
    setBrushSize,
    setInvert,
    getInvert,
    setEnabled: (on) => { state.enabled = !!on; },
    undo,
    redo,
    clear,
    pushSnapshot,          // used by shape-engine.js before it stamps
    refreshAfterExternalEdit: () => {   // used by shape-engine.js after it stamps into the mask
      state.hasMask = _computeHasMask();
      redoStack.length = 0;
      _renderIndicator();
      _fireChange();
    },
    canUndo: () => undoStack.length > 0,
    canRedo: () => redoStack.length > 0,
    hasMask: () => state.hasMask,
    getMaskCanvas: () => mask,
    getMaskCtx: () => mctx,
    getDpr: () => dpr,
    renderIndicator: _renderIndicator
  };

})();
