/* ═══════════════════════════════════════════════════
   Circle Crop Image Tool — main.js
   App entry point: wires CanvasEngine + GestureEngine +
   ExportEngine to the DOM. File input (select/drag/paste),
   step navigation (with the defensive refit() call that
   fixes the blank-canvas-after-switching-steps bug), controls,
   and download — all local, nothing ever leaves the device.

   Load order: canvas.js → gestures.js → export.js → main.js (this file)
═══════════════════════════════════════════════════ */

(function () {
  'use strict';

  /* ══════════════════════════════════════
     DOM REFS
  ══════════════════════════════════════ */
  const fileInput = document.getElementById('cc-file-input');
  const dropzone  = document.getElementById('cc-dropzone');

  const stageEl   = document.getElementById('cc-stage');
  const canvasEl  = document.getElementById('cc-canvas');
  const loadingEl = document.getElementById('cc-stage-loading');
  const lockBtn   = document.getElementById('cc-lock-btn');

  const zoomSlider = document.getElementById('cc-zoom');
  const zoomVal    = document.getElementById('cc-zoom-val');

  const bgTransparentBtn = document.getElementById('cc-bg-transparent');
  const bgColorBtn       = document.getElementById('cc-bg-color');
  const bgSwatch         = document.getElementById('cc-bg-swatch');
  const colorInput       = document.getElementById('cc-color-input');

  const backToSelectBtn = document.getElementById('cc-back-to-select');
  const goToExportBtn   = document.getElementById('cc-go-to-export');
  const backToAdjustBtn = document.getElementById('cc-back-to-adjust');
  const downloadBtn     = document.getElementById('cc-download');

  const previewCanvas = document.getElementById('cc-preview-canvas');
  const sizeSelect     = document.getElementById('cc-size');

  const panels = document.querySelectorAll('.cc-circle-crop-panel');
  const steps  = document.querySelectorAll('.cc-circle-crop-stepper__step');
  const toastEl = document.getElementById('cc-toast');

  const ACCEPTED_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  let currentStep = 1;
  let resizeDebounce = null;

  /* ══════════════════════════════════════
     INIT
  ══════════════════════════════════════ */
  CanvasEngine.init(canvasEl, stageEl);
  GestureEngine.init(canvasEl, {
    onLockChange: (locked) => {
      stageEl.classList.toggle('is-locked', locked);
      lockBtn.classList.toggle('is-locked', locked);
      lockBtn.setAttribute('aria-pressed', String(locked));
      lockBtn.setAttribute('aria-label', locked
        ? 'Image locked — tap to unlock and adjust'
        : 'Lock image so the page scrolls normally');
      zoomSlider.disabled = locked;
    }
  });
  lockBtn.addEventListener('click', () => GestureEngine.toggleLock());
  goToStep(1);

  /* ══════════════════════════════════════
     STEP 1 — SELECT (click / drag-drop / paste)
  ══════════════════════════════════════ */
  fileInput.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) handleIncomingFile(file);
    fileInput.value = ''; // allow re-selecting the same file later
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
      GestureEngine.setLocked(false);
      resetAdjustControls();
      await goToStep(2);
    } catch (err) {
      console.error('[circle-crop] load failed:', err);
      showToast('Could not read that image. Please try another file.', true);
    }
  }

  /* ══════════════════════════════════════
     STEP 2 — ADJUST
  ══════════════════════════════════════ */
  zoomSlider.addEventListener('input', (e) => {
    const zoom = parseInt(e.target.value, 10) / 100;
    CanvasEngine.setZoom(zoom);
    zoomVal.textContent = e.target.value + '%';
  });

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

  function resetAdjustControls() {
    const minZoomPct = Math.round(CanvasEngine.getState().minZoom * 100);
    zoomSlider.min = minZoomPct;
    zoomSlider.value = 100;
    zoomVal.textContent = '100%';
    CanvasEngine.setBackground('transparent');
    setActiveBgButton('transparent');
    const c = CanvasEngine.getState().bgColor;
    bgSwatch.style.background = c;
    colorInput.value = c;
  }

  /* ══════════════════════════════════════
     STEP NAVIGATION (with defensive refit)
  ══════════════════════════════════════ */
  backToSelectBtn.addEventListener('click', () => goToStep(1));
  goToExportBtn.addEventListener('click', () => goToStep(3));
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
      // The critical fix: stage was just unhidden and may report width 0
      // for a frame or two — refit() retries until it gets a real size.
      loadingEl.classList.add('is-visible');
      await CanvasEngine.refit();
      loadingEl.classList.remove('is-visible');
    }

    if (n === 3) {
      ExportEngine.updatePreview(previewCanvas);
    }
  }

  // Keep things crisp/correct across resize + orientation change
  window.addEventListener('resize', () => {
    clearTimeout(resizeDebounce);
    resizeDebounce = setTimeout(() => {
      if (currentStep === 2) CanvasEngine.refit();
      if (currentStep === 3) ExportEngine.updatePreview(previewCanvas);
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
      await ExportEngine.download(sizeSelect.value, 'circle-crop.png');
      showToast('Downloaded successfully.');
    } catch (err) {
      console.error('[circle-crop] export failed:', err);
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
