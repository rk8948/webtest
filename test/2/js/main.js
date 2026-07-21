/* ═══════════════════════════════════════════════════
   Brush Crop Image Tool — main.js
   App entry point: wires CanvasEngine + BrushEngine + ShapeEngine +
   ExportEngine to the DOM. File input (select/drag/paste), step
   navigation (with the defensive refit() call that fixes the
   blank-canvas-after-switching-steps bug), the 4-button toolbar
   (Brush / Shape / Eraser / Invert), and download — all local,
   nothing ever leaves the device.

   Load order: canvas.js → brush-engine.js → shape-engine.js → export.js → main.js (this file)
═══════════════════════════════════════════════════ */

(function () {
  'use strict';

  /* ══════════════════════════════════════
     DOM REFS
  ══════════════════════════════════════ */
  const fileInput = document.getElementById('bc-file-input');
  const dropzone  = document.getElementById('bc-dropzone');

  const stageEl      = document.getElementById('bc-stage');
  const canvasEl     = document.getElementById('bc-canvas');
  const drawCanvasEl = document.getElementById('bc-draw-canvas');
  const loadingEl    = document.getElementById('bc-stage-loading');

  // 4-button toolbar: Brush / Shape / Eraser / Invert
  const brushBtn  = document.getElementById('bc-btn-brush');
  const shapeBtn  = document.getElementById('bc-btn-shape');
  const eraserBtn = document.getElementById('bc-btn-eraser');
  const invertBtn = document.getElementById('bc-btn-invert');

  const brushSizeRow    = document.getElementById('bc-brush-size-row');
  const brushSizeSlider = document.getElementById('bc-brush-size');
  const brushSizeVal    = document.getElementById('bc-brush-size-val');

  const shapePanel         = document.getElementById('bc-shape-panel');
  const shapeGrid          = document.getElementById('bc-shape-grid');
  const shapeControlsRow   = document.getElementById('bc-shape-controls');
  const shapeSizeSlider    = document.getElementById('bc-shape-size');
  const shapeSizeVal       = document.getElementById('bc-shape-size-val');
  const shapeRotateSlider  = document.getElementById('bc-shape-rotate');
  const shapeRotateVal     = document.getElementById('bc-shape-rotate-val');
  const shapeAddBtn        = document.getElementById('bc-shape-add');
  const shapeRemoveBtn     = document.getElementById('bc-shape-remove');

  const undoBtn  = document.getElementById('bc-undo');
  const redoBtn  = document.getElementById('bc-redo');
  const clearBtn = document.getElementById('bc-clear');

  const bgTransparentBtn = document.getElementById('bc-bg-transparent');
  const bgColorBtn       = document.getElementById('bc-bg-color');
  const bgSwatch         = document.getElementById('bc-bg-swatch');
  const colorInput       = document.getElementById('bc-color-input');

  const backToSelectBtn = document.getElementById('bc-back-to-select');
  const goToExportBtn   = document.getElementById('bc-go-to-export');
  const backToAdjustBtn = document.getElementById('bc-back-to-adjust');
  const downloadBtn     = document.getElementById('bc-download');

  const previewCanvas = document.getElementById('bc-preview-canvas');
  const sizeSelect     = document.getElementById('bc-size');

  const panels = document.querySelectorAll('.bc-brush-crop-panel');
  const steps  = document.querySelectorAll('.bc-brush-crop-stepper__step');
  const toastEl = document.getElementById('bc-toast');

  const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  let currentStep = 1;
  let activeTool  = 'brush';       // 'brush' | 'eraser' | 'shape'
  let resizeDebounce = null;

  /* ══════════════════════════════════════
     INIT
  ══════════════════════════════════════ */
  CanvasEngine.init(canvasEl, stageEl);
  BrushEngine.init(drawCanvasEl, CanvasEngine);
  ShapeEngine.init(drawCanvasEl, CanvasEngine, BrushEngine);
  ExportEngine.init(CanvasEngine, BrushEngine);

  CanvasEngine.onResize(() => {
    BrushEngine.syncSize();
    if (activeTool === 'shape') ShapeEngine.render();
  });

  BrushEngine.onChange(() => {
    updateHistoryButtons();
    updateContinueState();
    if (activeTool === 'shape') ShapeEngine.render();
  });

  // Keeps the shape Size/Rotation sliders in sync while the person
  // drags the on-canvas resize or rotate handle instead of the
  // sliders themselves.
  ShapeEngine.onChange(() => {
    const pct = Math.round(ShapeEngine.getSizePct());
    shapeSizeSlider.value = pct;
    shapeSizeVal.textContent = pct + '%';

    const deg = Math.round(ShapeEngine.getRotationDeg());
    shapeRotateSlider.value = deg;
    shapeRotateVal.textContent = deg + '°';
  });

  goToStep(1);

  /* ══════════════════════════════════════
     STEP 1 — SELECT (click / drag-drop / paste)
  ══════════════════════════════════════ */
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleIncomingFile(file);
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    dropzone.addEventListener(evt, (e) => {
      e.preventDefault();
      dropzone.classList.add('is-dragover');
    });
  });

  ['dragleave', 'dragend'].forEach((evt) => {
    dropzone.addEventListener(evt, () => dropzone.classList.remove('is-dragover'));
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('is-dragover');
    const file = e.dataTransfer.files && e.dataTransfer.files[0];
    if (file) handleIncomingFile(file);
  });

  dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
      e.preventDefault();
      fileInput.click();
    }
  });

  window.addEventListener('paste', (e) => {
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file' && ACCEPTED_TYPES.includes(item.type)) {
        const file = item.getAsFile();
        if (file) handleIncomingFile(file);
        break;
      }
    }
  });

  async function handleIncomingFile(file) {
    if (!ACCEPTED_TYPES.includes(file.type)) {
      showToast('Please choose a PNG, JPG, WEBP, or GIF image.', true);
      return;
    }
    try {
      await CanvasEngine.loadImage(file);
      resetDrawControls();
      await goToStep(2);
    } catch (err) {
      console.error('[brush-crop] load failed:', err);
      showToast('Could not read that image. Please try another file.', true);
    }
  }

  /* ══════════════════════════════════════
     4-BUTTON TOOLBAR — Brush / Shape / Eraser / Invert
     Brush, Shape, and Eraser are mutually exclusive tool choices.
     Invert is an independent flag button — it never changes which
     of the three is selected.
  ══════════════════════════════════════ */
  brushBtn.addEventListener('click', () => selectTool('brush'));
  eraserBtn.addEventListener('click', () => selectTool('eraser'));
  shapeBtn.addEventListener('click', () => {
    // Toggle: clicking Shape again while it's already open closes it
    // and drops back to Brush, instead of doing nothing.
    selectTool(activeTool === 'shape' ? 'brush' : 'shape');
  });

  function selectTool(tool) {
    activeTool = tool;

    [brushBtn, eraserBtn, shapeBtn].forEach((b) => b.classList.remove('is-active'));
    ({ brush: brushBtn, eraser: eraserBtn, shape: shapeBtn }[tool]).classList.add('is-active');
    shapeBtn.setAttribute('aria-expanded', String(tool === 'shape'));

    const isShape = tool === 'shape';
    brushSizeRow.hidden = isShape;
    shapePanel.hidden = !isShape;

    BrushEngine.setEnabled(!isShape);
    ShapeEngine.setEnabled(isShape);
    if (!isShape) BrushEngine.setMode(tool); // 'brush' | 'eraser'

    drawCanvasEl.style.cursor = tool === 'eraser' ? 'cell' : (isShape ? 'grab' : 'crosshair');

    // Repaint the shared canvas for whichever tool now owns it.
    if (isShape) ShapeEngine.render(); else BrushEngine.renderIndicator();
  }

  brushSizeSlider.addEventListener('input', (e) => {
    const px = parseInt(e.target.value, 10);
    BrushEngine.setBrushSize(px);
    brushSizeVal.textContent = px + 'px';
  });

  /* ══════════════════════════════════════
     SHAPE PANEL
  ══════════════════════════════════════ */
  const shapeButtons = Array.from(shapeGrid.querySelectorAll('.bc-brush-crop-shapebtn'));

  shapeButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.shape;
      shapeButtons.forEach((b) => b.classList.toggle('is-active', b === btn));

      ShapeEngine.selectShape(key);
      shapeSizeSlider.value = 55;
      shapeSizeVal.textContent = '55%';
      ShapeEngine.setSizePct(55);
      shapeRotateSlider.value = 0;
      shapeRotateVal.textContent = '0°';
      ShapeEngine.setRotationDeg(0);

      shapeControlsRow.hidden = false;
    });
  });

  shapeSizeSlider.addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10);
    shapeSizeVal.textContent = v + '%';
    ShapeEngine.setSizePct(v);
  });

  shapeRotateSlider.addEventListener('input', (e) => {
    const v = parseInt(e.target.value, 10);
    shapeRotateVal.textContent = v + '°';
    ShapeEngine.setRotationDeg(v);
  });

  shapeAddBtn.addEventListener('click', () => {
    if (!ShapeEngine.hasActiveShape()) {
      showToast('Pick a shape first.', true);
      return;
    }
    if (ShapeEngine.addToCrop()) showToast('Shape added to crop.');
  });

  shapeRemoveBtn.addEventListener('click', () => {
    ShapeEngine.deselect();
    shapeButtons.forEach((b) => b.classList.remove('is-active'));
    shapeControlsRow.hidden = true;
  });

  /* ══════════════════════════════════════
     INVERT
  ══════════════════════════════════════ */
  invertBtn.addEventListener('click', () => {
    const now = !BrushEngine.getInvert();
    BrushEngine.setInvert(now);
    invertBtn.setAttribute('aria-pressed', String(now));
  });

  /* ══════════════════════════════════════
     UNDO / REDO / CLEAR
  ══════════════════════════════════════ */
  undoBtn.addEventListener('click', () => BrushEngine.undo());
  redoBtn.addEventListener('click', () => BrushEngine.redo());
  clearBtn.addEventListener('click', () => {
    if (!BrushEngine.hasMask()) return;
    BrushEngine.clear();
    showToast('Cleared all strokes.');
  });

  function updateHistoryButtons() {
    undoBtn.disabled = !BrushEngine.canUndo();
    redoBtn.disabled = !BrushEngine.canRedo();
  }

  function updateContinueState() {
    goToExportBtn.disabled = !BrushEngine.hasMask();
  }

  /* ══════════════════════════════════════
     BACKGROUND
  ══════════════════════════════════════ */
  bgTransparentBtn.addEventListener('click', () => {
    CanvasEngine.setBackground('transparent');
    setActiveBgButton('transparent');
  });

  bgColorBtn.addEventListener('click', () => colorInput.click());
  bgSwatch.addEventListener('click', () => colorInput.click());

  colorInput.addEventListener('input', (e) => {
    CanvasEngine.setBackground('color', e.target.value);
    bgSwatch.style.background = e.target.value;
    setActiveBgButton('color');
  });

  function setActiveBgButton(mode) {
    bgTransparentBtn.classList.toggle('is-active', mode === 'transparent');
    bgColorBtn.classList.toggle('is-active', mode === 'color');
  }

  /* ══════════════════════════════════════
     RESET (on new image load)
  ══════════════════════════════════════ */
  function resetDrawControls() {
    brushSizeSlider.value = 28;
    brushSizeVal.textContent = '28px';
    BrushEngine.setBrushSize(28);

    BrushEngine.setInvert(false);
    invertBtn.setAttribute('aria-pressed', 'false');

    shapeButtons.forEach((b) => b.classList.remove('is-active'));
    shapeControlsRow.hidden = true;

    selectTool('brush');

    CanvasEngine.setBackground('transparent');
    setActiveBgButton('transparent');
    const c = CanvasEngine.getState().bgColor;
    bgSwatch.style.background = c;
    colorInput.value = c;

    updateHistoryButtons();
    updateContinueState();
  }

  /* ══════════════════════════════════════
     STEP NAVIGATION (with defensive refit)
  ══════════════════════════════════════ */
  backToSelectBtn.addEventListener('click', () => goToStep(1));
  goToExportBtn.addEventListener('click', () => {
    if (!BrushEngine.hasMask()) {
      showToast('Draw or add a shape first.', true);
      return;
    }
    goToStep(3);
  });
  backToAdjustBtn.addEventListener('click', () => goToStep(2));

  async function goToStep(n) {
    currentStep = n;

    panels.forEach((p) => p.classList.toggle('is-active', Number(p.dataset.panel) === n));
    steps.forEach((s) => {
      const step = Number(s.dataset.step);
      s.classList.toggle('is-active', step === n);
      s.classList.toggle('is-done', step < n);
    });

    if (n === 2) {
      // Stage was just unhidden and may report width 0 for a frame
      // or two — refit() retries until it gets a real size, then
      // BrushEngine.syncSize() (wired via onResize) matches the
      // mask/indicator canvases to it.
      loadingEl.classList.add('is-visible');
      await CanvasEngine.refit();
      BrushEngine.syncSize();
      if (activeTool === 'shape') ShapeEngine.render();
      loadingEl.classList.remove('is-visible');
    }

    if (n === 3) {
      ExportEngine.renderPreview(previewCanvas, sizeSelect.value);
    }
  }

  sizeSelect.addEventListener('change', () => {
    if (currentStep === 3) ExportEngine.renderPreview(previewCanvas, sizeSelect.value);
  });

  window.addEventListener('resize', () => {
    clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(() => {
      if (currentStep === 2) {
        CanvasEngine.refit();
        BrushEngine.syncSize();
        if (activeTool === 'shape') ShapeEngine.render();
      }
      if (currentStep === 3) ExportEngine.renderPreview(previewCanvas, sizeSelect.value);
    }, 150);
  });

  /* ══════════════════════════════════════
     STEP 3 — EXPORT
  ══════════════════════════════════════ */
  downloadBtn.addEventListener('click', async () => {
    downloadBtn.disabled = true;
    const originalLabel = downloadBtn.textContent;
    downloadBtn.textContent = 'Preparing…';

    try {
      await ExportEngine.download(sizeSelect.value, 'brush-crop.png');
      showToast('Downloaded successfully.');
    } catch (err) {
      console.error('[brush-crop] export failed:', err);
      showToast(err.message || 'Export failed. Please try again.', true);
    } finally {
      downloadBtn.disabled = false;
      downloadBtn.textContent = originalLabel;
    }
  });

  /* ══════════════════════════════════════
     TOAST
  ══════════════════════════════════════ */
  let toastTimer = null;
  function showToast(message, isError) {
    clearTimeout(toastTimer);
    toastEl.textContent = message;
    toastEl.classList.toggle('is-error', !!isError);
    toastEl.classList.add('is-visible');
    toastTimer = setTimeout(() => toastEl.classList.remove('is-visible'), 3000);
  }

})();
