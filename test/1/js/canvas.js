/* ═══════════════════════════════════════════════════
   Circle Crop Image Tool — canvas.js
   Core engine: state, image decode (EXIF-safe), transform
   math, render loop, and a DEFENSIVE stage-fit routine that
   fixes the "canvas blank after switching steps" class of bug —
   a hidden (display:none) stage reports width 0 until it is
   actually painted, so refit() retries across animation frames
   instead of trusting a single measurement.
═══════════════════════════════════════════════════ */

const CanvasEngine = (() => {

  /* ── Private state ── */
  const state = {
    image: null,          // ImageBitmap | HTMLImageElement
    imgW: 0,
    imgH: 0,

    zoom: 1,               // 1 = 100% (cover-fit) .. up to maxZoom
    minZoom: 1,             // recalculated per-image on load — see loadImage()
    maxZoom: 4,

    offsetX: 0,             // pan offset, canvas display px, from center
    offsetY: 0,

    bgMode: 'transparent',   // 'transparent' | 'color'
    bgColor: '#42B5A4',

    stageSize: 0             // current square canvas display size (CSS px)
  };

  let canvas, ctx, stageEl;
  const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));

  /* ══════════════════════════════════════
     INIT
  ══════════════════════════════════════ */
  function init(canvasEl, stageContainer) {
    canvas = canvasEl;
    stageEl = stageContainer;
    ctx = canvas.getContext('2d', { alpha: true });

    // Passive resize watcher for genuine viewport/orientation changes
    // (drag/zoom while visible). Step-transition resizing is handled by
    // the more defensive refit() below, called explicitly by main.js.
    const ro = new ResizeObserver(() => {
      const w = _measureStageSize();
      if (w > 0 && Math.abs(w - state.stageSize) > 1) {
        state.stageSize = w;
        clampOffsets();
        render();
      }
    });
    ro.observe(stageEl);

    window.addEventListener('orientationchange', () => {
      setTimeout(refit, 250);
    });
  }

  /* ══════════════════════════════════════
     IMAGE DECODE (EXIF-safe)
  ══════════════════════════════════════ */
  async function loadImage(file) {
    const bitmap = await _decodeImageFile(file);

    state.image = bitmap;
    state.imgW = bitmap.width;
    state.imgH = bitmap.height;

    // zoom=1 is always "cover" (frame fully filled). For a tall reel or wide
    // thumbnail, "cover" already crops most of the image away with no way
    // back — so minZoom is first lowered to the "contain" ratio (whole
    // original frame visible), then given extra headroom below that so the
    // person can shrink the image further and let the chosen background
    // show through as a deliberate border/frame — otherwise the Background
    // control has nothing to show for square images, which land at
    // contain === cover and could never zoom out at all.
    const containRatio = Math.min(bitmap.width, bitmap.height) / Math.max(bitmap.width, bitmap.height);
    state.minZoom = Math.max(0.05, +(containRatio * 0.5).toFixed(4));

    state.zoom = 1;
    state.offsetX = 0;
    state.offsetY = 0;
  }

  async function _decodeImageFile(file) {
    if (window.createImageBitmap) {
      try {
        // 'from-image' applies EXIF orientation automatically —
        // correct rotation without hand-rolled EXIF parsing.
        return await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch (e) {
        /* fall through to <img> fallback */
      }
    }
    return _decodeViaImageElement(file);
  }

  function _decodeViaImageElement(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  /* ══════════════════════════════════════
     DEFENSIVE STAGE FIT
     Call this whenever the stage becomes visible (step change).
     Retries across animation frames because a just-unhidden
     element can report width 0 for one or more frames depending
     on the browser's layout/paint scheduling.
  ══════════════════════════════════════ */
  function refit(maxAttempts = 12) {
    return new Promise((resolve) => {
      let attempts = 0;

      function attempt() {
        const w = _measureStageSize();
        attempts++;

        if (w > 0) {
          state.stageSize = w;
          clampOffsets();
          render();
          resolve(true);
          return;
        }

        if (attempts >= maxAttempts) {
          // Last-resort fallback: derive a sane size from the viewport
          // rather than leaving the canvas permanently blank.
          const fallback = Math.min(420, Math.max(260, window.innerWidth - 48));
          state.stageSize = fallback;
          clampOffsets();
          render();
          resolve(false);
          return;
        }

        requestAnimationFrame(attempt);
      }

      requestAnimationFrame(attempt);
    });
  }

  function _measureStageSize() {
    if (!stageEl) return 0;
    const rect = stageEl.getBoundingClientRect();
    return rect.width || stageEl.offsetWidth || stageEl.clientWidth || 0;
  }

  /* ══════════════════════════════════════
     ZOOM / BACKGROUND
  ══════════════════════════════════════ */
  function setZoom(nextZoom, anchorCanvasX, anchorCanvasY) {
    const prevZoom = state.zoom;
    const clamped = _clamp(nextZoom, state.minZoom, state.maxZoom);
    if (Math.abs(clamped - prevZoom) < 0.0001) return;

    if (anchorCanvasX !== undefined && state.image) {
      const before = _screenToImage(anchorCanvasX, anchorCanvasY, prevZoom);
      state.zoom = clamped;
      const after = _imageToScreen(before.ix, before.iy, clamped);
      state.offsetX += anchorCanvasX - after.sx;
      state.offsetY += anchorCanvasY - after.sy;
    } else {
      state.zoom = clamped;
    }

    clampOffsets();
    render();
  }

  function setBackground(mode, color) {
    state.bgMode = mode;
    if (color) state.bgColor = color;
  }

  function panBy(dx, dy) {
    state.offsetX += dx;
    state.offsetY += dy;
    clampOffsets();
    render();
  }

  function setPan(x, y) {
    state.offsetX = x;
    state.offsetY = y;
    clampOffsets();
    render();
  }

  /* ══════════════════════════════════════
     TRANSFORM MATH (shared with export.js)
  ══════════════════════════════════════ */
  function getRenderTransform(outputSize) {
    const size = outputSize || state.stageSize;
    if (!state.imgW || !state.imgH || !state.stageSize) {
      return { dx: 0, dy: 0, drawW: 0, drawH: 0, scale: 0, size };
    }
    const scaleFactor = size / state.stageSize;

    const baseScale = Math.max(size / state.imgW, size / state.imgH);
    const scale = baseScale * state.zoom;

    const drawW = state.imgW * scale;
    const drawH = state.imgH * scale;

    const dx = (size - drawW) / 2 + state.offsetX * scaleFactor;
    const dy = (size - drawH) / 2 + state.offsetY * scaleFactor;

    return { dx, dy, drawW, drawH, scale, size };
  }

  function _screenToImage(sx, sy, zoomOverride) {
    const zoom = zoomOverride !== undefined ? zoomOverride : state.zoom;
    const baseScale = Math.max(state.stageSize / state.imgW, state.stageSize / state.imgH);
    const scale = baseScale * zoom;
    const dx = (state.stageSize - state.imgW * scale) / 2 + state.offsetX;
    const dy = (state.stageSize - state.imgH * scale) / 2 + state.offsetY;
    return { ix: (sx - dx) / scale, iy: (sy - dy) / scale };
  }

  function _imageToScreen(ix, iy, zoomOverride) {
    const zoom = zoomOverride !== undefined ? zoomOverride : state.zoom;
    const baseScale = Math.max(state.stageSize / state.imgW, state.stageSize / state.imgH);
    const scale = baseScale * zoom;
    const dx = (state.stageSize - state.imgW * scale) / 2 + state.offsetX;
    const dy = (state.stageSize - state.imgH * scale) / 2 + state.offsetY;
    return { sx: ix * scale + dx, sy: iy * scale + dy };
  }

  function clampOffsets() {
    if (!state.image || !state.stageSize) return;

    const baseScale = Math.max(state.stageSize / state.imgW, state.stageSize / state.imgH);
    const scale = baseScale * state.zoom;
    const drawW = state.imgW * scale;
    const drawH = state.imgH * scale;

    const maxOffsetX = Math.max(0, (drawW - state.stageSize) / 2);
    const maxOffsetY = Math.max(0, (drawH - state.stageSize) / 2);

    state.offsetX = _clamp(state.offsetX, -maxOffsetX, maxOffsetX);
    state.offsetY = _clamp(state.offsetY, -maxOffsetY, maxOffsetY);
  }

  function _clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

  /* ══════════════════════════════════════
     RENDER — interactive preview canvas
  ══════════════════════════════════════ */
  function render() {
    if (!ctx || !state.image || !state.stageSize) return;

    const size = state.stageSize;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    // When zoomed below cover-fit, the image no longer fills the whole
    // square — fill the gap with the chosen background so the live preview
    // matches what export.js will actually produce.
    if (state.bgMode === 'color') {
      ctx.fillStyle = state.bgColor;
      ctx.fillRect(0, 0, size, size);
    }

    const t = getRenderTransform(size);
    if (t.drawW > 0 && t.drawH > 0) {
      ctx.drawImage(state.image, t.dx, t.dy, t.drawW, t.drawH);
    }
  }

  /* ══════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════ */
  return {
    init,
    loadImage,
    refit,
    render,
    setZoom,
    setBackground,
    panBy,
    setPan,
    getRenderTransform,
    getCanvas: () => canvas,
    getStageEl: () => stageEl,
    getStageSize: () => state.stageSize,
    getState: () => state,
    hasImage: () => !!state.image
  };

})();
