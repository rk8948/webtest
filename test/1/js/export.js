/* ═══════════════════════════════════════════════════
   Circle Crop Image Tool — export.js
   Renders the current crop as a true circular image at any
   output resolution, reusing CanvasEngine's exact transform
   math so the Step-3 preview and the downloaded file are
   always pixel-identical (WYSIWYG — this is what "not
   perfectly export" bugs usually come from: preview and
   export drifting apart because they used separate math).

   DOM/toast-agnostic on purpose — returns Promises, lets
   main.js own all user feedback. Depends on: CanvasEngine.
═══════════════════════════════════════════════════ */

const ExportEngine = (() => {

  const MAX_OUTPUT_PX = 4096; // guard against OOM crashes on low-end mobile

  /* ══════════════════════════════════════
     "Original resolution" — native pixel size of the current
     circular crop, so we never upscale past source quality
  ══════════════════════════════════════ */
  function getNativeSize() {
    const s = CanvasEngine.getState();
    if (!s.image || !s.stageSize || !s.imgW || !s.imgH) return 0;

    const baseScale = Math.max(s.stageSize / s.imgW, s.stageSize / s.imgH);
    const scale = baseScale * s.zoom;
    if (!scale) return 0;

    return Math.round(s.stageSize / scale);
  }

  function resolveOutputSize(sizeOptionValue) {
    let size;
    if (sizeOptionValue === 'original') {
      size = getNativeSize();
    } else {
      size = parseInt(sizeOptionValue, 10);
    }
    if (!size || Number.isNaN(size)) size = 1024; // safe default, never silently crash
    return Math.min(MAX_OUTPUT_PX, Math.max(64, Math.round(size)));
  }

  /* ══════════════════════════════════════
     CORE RENDERER — used by BOTH the live preview and the
     final download, at any pixel size
  ══════════════════════════════════════ */
  function renderCropToCanvas(targetCanvas, outputSize) {
    const s = CanvasEngine.getState();
    if (!s.image || !outputSize) return false;

    const size = Math.round(outputSize);
    targetCanvas.width = size;
    targetCanvas.height = size;

    const ctx = targetCanvas.getContext('2d', { alpha: true });
    ctx.clearRect(0, 0, size, size);
    ctx.save();

    // Background — only visible in the 4 corners outside the circle,
    // since the image always fully covers the square (cover-fit).
    if (s.bgMode === 'color') {
      ctx.fillStyle = s.bgColor;
      ctx.fillRect(0, 0, size, size);
    }

    // Circular clip
    ctx.beginPath();
    ctx.arc(size / 2, size / 2, size / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();

    // Same transform math the interactive stage uses, rescaled to `size`
    const t = CanvasEngine.getRenderTransform(size);
    if (t.drawW > 0 && t.drawH > 0) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(s.image, t.dx, t.dy, t.drawW, t.drawH);
    }

    ctx.restore();
    return true;
  }

  /* ══════════════════════════════════════
     STEP 3 PREVIEW — retina-sharp, always matches export
  ══════════════════════════════════════ */
  function updatePreview(previewCanvasEl) {
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));
    const cssSize = previewCanvasEl.clientWidth || 220;
    return renderCropToCanvas(previewCanvasEl, Math.round(cssSize * dpr));
  }

  /* ══════════════════════════════════════
     BLOB / DOWNLOAD
  ══════════════════════════════════════ */
  function toBlob(sizeOptionValue) {
    return new Promise((resolve, reject) => {
      if (!CanvasEngine.hasImage()) {
        reject(new Error('No image loaded'));
        return;
      }
      const outputSize = resolveOutputSize(sizeOptionValue);
      const off = document.createElement('canvas');
      const ok = renderCropToCanvas(off, outputSize);
      if (!ok) {
        reject(new Error('Render failed'));
        return;
      }
      off.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Canvas export failed — image may be too large for this device'));
      }, 'image/png');
    });
  }

  async function download(sizeOptionValue, filename) {
    const blob = await toBlob(sizeOptionValue);
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'circle-crop.png';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);

    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  }

  /* ══════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════ */
  return {
    getNativeSize,
    resolveOutputSize,
    renderCropToCanvas,
    updatePreview,
    toBlob,
    download
  };

})();
