/* ═══════════════════════════════════════════════════
   Brush Crop Image Tool — export.js
   Turns the stage-space brush mask into a final cropped PNG at
   full original-image resolution:

   1. Resample the mask (drawn in stage/display px) into image
      pixel space — a single affine drawImage using the same
      contain-fit transform CanvasEngine used to render, so mask
      and image line up exactly regardless of screen size/DPR.
   2. Composite: draw the image, then punch the mask in with
      'destination-in' so only painted pixels survive.
   3. Auto-crop to the bounding box of what's left (scanned on a
      small thumbnail first for speed, then mapped back to full
      resolution — stays fast even on large photos).
   4. Fill background (transparent or solid color), scale to the
      requested export size, and hand back a canvas ready to
      preview or download.
═══════════════════════════════════════════════════ */

const ExportEngine = (() => {

  let canvasEngine, brushEngine;

  function init(cEngine, bEngine) {
    canvasEngine = cEngine;
    brushEngine = bEngine;
  }

  /* ══════════════════════════════════════
     STEP 1 — mask, stage px -> image px
  ══════════════════════════════════════ */
  function _maskToImageSpace() {
    const state = canvasEngine.getState();
    const t = canvasEngine.getRenderTransform(canvasEngine.getStageSize());
    const dpr = brushEngine.getDpr();
    const overlay = brushEngine.getMaskCanvas();

    const out = document.createElement('canvas');
    out.width = Math.max(1, state.imgW);
    out.height = Math.max(1, state.imgH);
    const octx = out.getContext('2d');

    if (t.drawW > 0 && t.drawH > 0) {
      octx.drawImage(
        overlay,
        t.dx * dpr, t.dy * dpr, t.drawW * dpr, t.drawH * dpr,   // source: the image's own footprint on the overlay
        0, 0, out.width, out.height                              // dest: full original-resolution canvas
      );
    }
    return out;
  }

  /* ══════════════════════════════════════
     STEP 1B — invert (Invert toggle)
     Flips which side of the mask is "kept": paint white over a
     full opaque canvas, then punch the drawn mask OUT of it, so
     everything except what was drawn survives.
  ══════════════════════════════════════ */
  function _invertMask(maskImgSpace) {
    const out = document.createElement('canvas');
    out.width = maskImgSpace.width;
    out.height = maskImgSpace.height;
    const octx = out.getContext('2d');

    octx.fillStyle = '#ffffff';
    octx.fillRect(0, 0, out.width, out.height);
    octx.globalCompositeOperation = 'destination-out';
    octx.drawImage(maskImgSpace, 0, 0);
    octx.globalCompositeOperation = 'source-over';
    return out;
  }

  /* ══════════════════════════════════════
     STEP 2 — composite image ∩ mask
  ══════════════════════════════════════ */
  function _compositeMasked(maskImgSpace) {
    const state = canvasEngine.getState();
    const out = document.createElement('canvas');
    out.width = state.imgW;
    out.height = state.imgH;
    const octx = out.getContext('2d');

    octx.drawImage(state.image, 0, 0, state.imgW, state.imgH);
    octx.globalCompositeOperation = 'destination-in';
    octx.drawImage(maskImgSpace, 0, 0);
    octx.globalCompositeOperation = 'source-over';
    return out;
  }

  /* ══════════════════════════════════════
     STEP 3 — bounding box, via a fast small-thumbnail scan
  ══════════════════════════════════════ */
  function _findBBox(composited) {
    const THUMB_MAX = 320;
    const scale = Math.min(1, THUMB_MAX / Math.max(composited.width, composited.height));
    const tw = Math.max(1, Math.round(composited.width * scale));
    const th = Math.max(1, Math.round(composited.height * scale));

    const thumb = document.createElement('canvas');
    thumb.width = tw;
    thumb.height = th;
    const tctx = thumb.getContext('2d', { willReadFrequently: true });
    tctx.drawImage(composited, 0, 0, tw, th);

    const data = tctx.getImageData(0, 0, tw, th).data;
    let minX = tw, minY = th, maxX = -1, maxY = -1;

    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        const a = data[(y * tw + x) * 4 + 3];
        if (a > 8) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (maxX < 0) return null; // nothing painted

    // Map thumbnail bbox back to full resolution, with a small
    // padding so we don't clip antialiased mask edges.
    const fx = composited.width / tw;
    const fy = composited.height / th;
    const padX = Math.max(2, Math.round((maxX - minX) * fx * 0.015));
    const padY = Math.max(2, Math.round((maxY - minY) * fy * 0.015));

    const x0 = Math.max(0, Math.floor(minX * fx) - padX);
    const y0 = Math.max(0, Math.floor(minY * fy) - padY);
    const x1 = Math.min(composited.width, Math.ceil((maxX + 1) * fx) + padX);
    const y1 = Math.min(composited.height, Math.ceil((maxY + 1) * fy) + padY);

    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  /* ══════════════════════════════════════
     BUILD FINAL CANVAS
     sizeOption: '512' | '1024' | '2048' | 'original'
     Longest side is scaled to the chosen number; 'original'
     keeps native cropped resolution.
  ══════════════════════════════════════ */
  function build(sizeOption) {
    const state = canvasEngine.getState();
    if (!state.image || !brushEngine.hasMask()) return null;

    const maskImgSpace = _maskToImageSpace();
    const finalMask = brushEngine.getInvert() ? _invertMask(maskImgSpace) : maskImgSpace;
    const composited = _compositeMasked(finalMask);
    const bbox = _findBBox(composited);
    if (!bbox) return null;

    let targetW = bbox.w, targetH = bbox.h;
    if (sizeOption !== 'original') {
      const target = parseInt(sizeOption, 10);
      const longest = Math.max(bbox.w, bbox.h);
      const scale = target / longest;
      targetW = Math.max(1, Math.round(bbox.w * scale));
      targetH = Math.max(1, Math.round(bbox.h * scale));
    }

    const final = document.createElement('canvas');
    final.width = targetW;
    final.height = targetH;
    const fctx = final.getContext('2d');

    if (state.bgMode === 'color') {
      fctx.fillStyle = state.bgColor;
      fctx.fillRect(0, 0, targetW, targetH);
    }

    fctx.drawImage(composited, bbox.x, bbox.y, bbox.w, bbox.h, 0, 0, targetW, targetH);
    return final;
  }

  /* ══════════════════════════════════════
     PREVIEW — draw the built canvas into the step-3 preview,
     letterboxed/centered to fit whatever aspect the crop has
  ══════════════════════════════════════ */
  function renderPreview(previewCanvasEl, sizeOption) {
    const built = build(sizeOption);
    const pctx = previewCanvasEl.getContext('2d');
    const pw = previewCanvasEl.clientWidth || 240;
    const ph = previewCanvasEl.clientHeight || 240;
    const dpr = Math.max(1, Math.min(window.devicePixelRatio || 1, 3));

    previewCanvasEl.width = pw * dpr;
    previewCanvasEl.height = ph * dpr;
    pctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    pctx.clearRect(0, 0, pw, ph);

    if (!built) return false;

    const scale = Math.min(pw / built.width, ph / built.height);
    const dw = built.width * scale;
    const dh = built.height * scale;
    const dx = (pw - dw) / 2;
    const dy = (ph - dh) / 2;
    pctx.drawImage(built, dx, dy, dw, dh);
    return true;
  }

  /* ══════════════════════════════════════
     DOWNLOAD
  ══════════════════════════════════════ */
  function download(sizeOption, filename) {
    return new Promise((resolve, reject) => {
      const built = build(sizeOption);
      if (!built) { reject(new Error('Nothing painted to crop yet.')); return; }

      built.toBlob((blob) => {
        if (!blob) { reject(new Error('Export failed.')); return; }
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename || 'brush-crop.png';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        resolve(true);
      }, 'image/png');
    });
  }

  return { init, build, renderPreview, download };

})();
