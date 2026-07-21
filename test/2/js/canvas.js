/* ═══════════════════════════════════════════════════
   Brush Crop Image Tool — canvas.js
   Core engine: state, image decode (EXIF-safe), contain-fit
   transform math, render loop, and a DEFENSIVE stage-fit
   routine (same pattern as circle-crop's canvas.js) that fixes
   the "canvas blank after switching steps" bug.

   Deliberately no pan/zoom here — brush cropping needs the
   WHOLE image visible at all times so the person can draw
   around any part of it, so the image is simply contain-fit
   and centered in the stage. Keeps this engine small.
═══════════════════════════════════════════════════ */

const CanvasEngine = (() => {

  /* ── Private state ── */
  const state = {
    image: null,          // ImageBitmap | HTMLImageElement
    imgW: 0,
    imgH: 0,

    bgMode: 'transparent',   // 'transparent' | 'color'
    bgColor: '#42B5A4',

    stageSize: 0              // current square canvas display size (CSS px)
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

    const ro = new ResizeObserver(() => {
      const w = _measureStageSize();
      if (w > 0 && Math.abs(w - state.stageSize) > 1) {
        state.stageSize = w;
        render();
        if (typeof onResizeCb === 'function') onResizeCb();
      }
    });
    ro.observe(stageEl);

    window.addEventListener('orientationchange', () => {
      setTimeout(refit, 250);
    });
  }

  let onResizeCb = null;
  function onResize(cb) { onResizeCb = cb; }

  /* ══════════════════════════════════════
     IMAGE DECODE (EXIF-safe)
  ══════════════════════════════════════ */
  async function loadImage(file) {
    const bitmap = await _decodeImageFile(file);

    state.image = bitmap;
    state.imgW = bitmap.width;
    state.imgH = bitmap.height;
  }

  async function _decodeImageFile(file) {
    if (window.createImageBitmap) {
      try {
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
     Call whenever the stage becomes visible (step change).
     Retries across animation frames — a just-unhidden element
     can report width 0 for a frame or more depending on the
     browser's layout/paint scheduling.
  ══════════════════════════════════════ */
  function refit(maxAttempts = 12) {
    return new Promise((resolve) => {
      let attempts = 0;

      function attempt() {
        const w = _measureStageSize();
        attempts++;

        if (w > 0) {
          state.stageSize = w;
          render();
          if (typeof onResizeCb === 'function') onResizeCb();
          resolve(true);
          return;
        }

        if (attempts >= maxAttempts) {
          const fallback = Math.min(460, Math.max(260, window.innerWidth - 48));
          state.stageSize = fallback;
          render();
          if (typeof onResizeCb === 'function') onResizeCb();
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
     BACKGROUND
  ══════════════════════════════════════ */
  function setBackground(mode, color) {
    state.bgMode = mode;
    if (color) state.bgColor = color;
  }

  /* ══════════════════════════════════════
     TRANSFORM MATH (contain-fit, centered)
     Shared with brush-engine.js (stroke → image coords) and
     export.js (final crop math).
  ══════════════════════════════════════ */
  function getRenderTransform(outputSize) {
    const size = outputSize || state.stageSize;
    if (!state.imgW || !state.imgH || !state.stageSize) {
      return { dx: 0, dy: 0, drawW: 0, drawH: 0, scale: 0, size };
    }
    const scaleFactor = size / state.stageSize;
    const scale = Math.min(state.stageSize / state.imgW, state.stageSize / state.imgH) * scaleFactor;

    const drawW = state.imgW * scale;
    const drawH = state.imgH * scale;
    const dx = (size - drawW) / 2;
    const dy = (size - drawH) / 2;

    return { dx, dy, drawW, drawH, scale, size };
  }

  // Stage/display px -> original image px
  function screenToImage(sx, sy) {
    const t = getRenderTransform(state.stageSize);
    if (!t.scale) return { ix: 0, iy: 0 };
    return { ix: (sx - t.dx) / t.scale, iy: (sy - t.dy) / t.scale };
  }

  // Original image px -> stage/display px
  function imageToScreen(ix, iy) {
    const t = getRenderTransform(state.stageSize);
    return { sx: ix * t.scale + t.dx, sy: iy * t.scale + t.dy };
  }

  /* ══════════════════════════════════════
     RENDER — interactive preview canvas (image layer only;
     brush strokes are drawn on a separate overlay canvas by
     brush-engine.js so redraw costs stay cheap)
  ══════════════════════════════════════ */
  function render() {
    if (!ctx || !state.stageSize) return;

    const size = state.stageSize;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size, size);

    if (!state.image) return;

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
    onResize,
    loadImage,
    refit,
    render,
    setBackground,
    getRenderTransform,
    screenToImage,
    imageToScreen,
    getCanvas: () => canvas,
    getStageEl: () => stageEl,
    getStageSize: () => state.stageSize,
    getState: () => state,
    hasImage: () => !!state.image,
    getDpr: () => dpr
  };

})();
