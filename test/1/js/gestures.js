/* ═══════════════════════════════════════════════════
   Circle Crop Image Tool — gestures.js
   Unified pointer-event gesture engine: single-pointer drag
   (pan), two-pointer pinch (zoom, anchored at midpoint),
   and desktop wheel-zoom (anchored at cursor).
   Talks to CanvasEngine only through its public API —
   never touches its internal state directly.
═══════════════════════════════════════════════════ */

const GestureEngine = (() => {

  let canvas;
  const pointers = new Map();  // pointerId -> {x, y, type}
  let dragStart = null;         // {x, y, offsetX, offsetY}
  let pinchStart = null;        // {dist, zoom, midX, midY, offsetX, offsetY}
  let locked = false;
  let onLockChange = null;

  function init(canvasEl, opts) {
    canvas = canvasEl;
    onLockChange = (opts && opts.onLockChange) || null;
    _bindPointerGestures();
    _bindWheelZoom();
    _bindDoubleTapLock();
  }

  /* ══════════════════════════════════════
     POINTER DRAG + PINCH (mouse, touch, pen — one code path)

     Touch rule: a LONE touch finger is never captured or panned — it's
     left alone so the browser's native scroll (touch-action: pan-y on
     the canvas) keeps working, even mid-edit. Image panning on touch
     only kicks in once a SECOND finger comes down, at which point the
     two-finger gesture drives pan (via midpoint movement) and zoom
     (via finger-distance change) together. Mouse/pen are unaffected —
     they still pan on a single pointer, since touch-action doesn't
     apply to them and there is no page-scroll conflict to avoid.
  ══════════════════════════════════════ */
  function _bindPointerGestures() {

    canvas.addEventListener('pointerdown', (e) => {
      if (locked) return;
      if (!CanvasEngine.hasImage()) return;

      const isLoneTouch = e.pointerType === 'touch' && pointers.size === 0;

      if (isLoneTouch) {
        // Track it (so a second finger can start a pinch) but don't
        // capture or pan — let the browser scroll the page natively.
        pointers.set(e.pointerId, _localPos(e));
        return;
      }

      canvas.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, _localPos(e));

      if (pointers.size === 1) {
        const p = pointers.get(e.pointerId);
        const s = CanvasEngine.getState();
        dragStart = { x: p.x, y: p.y, offsetX: s.offsetX, offsetY: s.offsetY };
      } else if (pointers.size === 2) {
        // Second finger just landed — claim both pointers for the
        // image gesture and cancel any native scroll that may have
        // just started under the first finger.
        e.preventDefault();
        pointers.forEach((_, id) => {
          try { canvas.setPointerCapture(id); } catch (err) { /* already captured */ }
        });
        dragStart = null;
        pinchStart = _pinchState();
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, _localPos(e));

      if (pointers.size === 1 && dragStart) {
        const p = pointers.get(e.pointerId);
        CanvasEngine.setPan(
          dragStart.offsetX + (p.x - dragStart.x),
          dragStart.offsetY + (p.y - dragStart.y)
        );

      } else if (pointers.size === 2 && pinchStart) {
        e.preventDefault();
        const now = _pinchState();

        // Zoom, anchored at the ORIGINAL midpoint (keeps that image
        // point fixed under the fingers as they spread/pinch)...
        const ratio = now.dist / pinchStart.dist;
        const nextZoom = pinchStart.zoom * ratio;
        CanvasEngine.setZoom(nextZoom, pinchStart.midX, pinchStart.midY);

        // ...then shift by however far the midpoint itself has moved,
        // so dragging two fingers together also pans the image —
        // this is the two-finger replacement for one-finger pan.
        const s = CanvasEngine.getState();
        CanvasEngine.setPan(
          s.offsetX + (now.midX - pinchStart.midX),
          s.offsetY + (now.midY - pinchStart.midY)
        );
        pinchStart.midX = now.midX;
        pinchStart.midY = now.midY;
        pinchStart.dist = now.dist;
        pinchStart.zoom = CanvasEngine.getState().zoom;
      }
    });

    const endPointer = (e) => {
      const wasTracked = pointers.has(e.pointerId);
      pointers.delete(e.pointerId);
      if (!wasTracked) return;

      if (pointers.size === 0) {
        dragStart = null;
        pinchStart = null;
      } else if (pointers.size === 1) {
        const [[id, p]] = pointers;
        // Only resume a live single-pointer drag if that remaining
        // pointer is already part of an active JS-driven gesture
        // (i.e. it was captured — true for mouse/pen, or for a touch
        // finger that survived a two-finger pinch). A still-lone touch
        // that never had a partner stays hands-off, per the rule above.
        let isCaptured = true;
        try { isCaptured = canvas.hasPointerCapture(id); } catch (err) { /* ignore */ }
        if (isCaptured) {
          const s = CanvasEngine.getState();
          dragStart = { x: p.x, y: p.y, offsetX: s.offsetX, offsetY: s.offsetY };
        }
        pinchStart = null;
      }
    };

    canvas.addEventListener('pointerup', endPointer);
    canvas.addEventListener('pointercancel', endPointer);
    canvas.addEventListener('pointerleave', (e) => {
      if (e.pointerType !== 'touch') endPointer(e); // let touch survive brief leave
    });
  }

  /* ══════════════════════════════════════
     DESKTOP WHEEL ZOOM — anchored at cursor
  ══════════════════════════════════════ */
  function _bindWheelZoom() {
    canvas.addEventListener('wheel', (e) => {
      if (!CanvasEngine.hasImage() || locked) return;
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      const x = e.clientX - r.left;
      const y = e.clientY - r.top;
      const delta = -e.deltaY * 0.0025; // gentle sensitivity
      const s = CanvasEngine.getState();
      CanvasEngine.setZoom(s.zoom * (1 + delta), x, y);
    }, { passive: false });
  }

  /* ══════════════════════════════════════
     DOUBLE-TAP TO LOCK/UNLOCK
     Mobile browsers fire the native 'dblclick' event for a double-tap
     inconsistently (some delay it, some drop it entirely — especially
     with touch-action set to anything other than 'auto'), so double-tap
     is detected by hand here: two pointerdown→pointerup "taps" (short
     duration, little movement, both events) landing close together in
     time and space. Works the same for touch, mouse, and pen.
  ══════════════════════════════════════ */
  function _bindDoubleTapLock() {
    const MAX_TAP_MS = 400;      // pointerdown→pointerup must be shorter than this to count as a tap
    const MAX_TAP_MOVE = 12;     // px of movement allowed within one tap
    const MAX_GAP_MS = 350;      // max time between the two taps
    const MAX_GAP_MOVE = 40;     // px allowed between the two taps' positions

    let tapStart = null;   // {id, x, y, time}
    let lastTap = null;    // {x, y, time}

    canvas.addEventListener('pointerdown', (e) => {
      tapStart = { id: e.pointerId, x: e.clientX, y: e.clientY, time: Date.now() };
    });

    canvas.addEventListener('pointerup', (e) => {
      if (!CanvasEngine.hasImage()) { tapStart = null; return; }
      if (!tapStart || tapStart.id !== e.pointerId) { tapStart = null; return; }

      const dt = Date.now() - tapStart.time;
      const moved = Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y);
      const thisTap = { x: e.clientX, y: e.clientY, time: Date.now() };
      tapStart = null;

      // A drag, pinch leg, or long-press doesn't count as a tap at all —
      // and shouldn't be allowed to combine with a later tap either.
      if (dt > MAX_TAP_MS || moved > MAX_TAP_MOVE) { lastTap = null; return; }

      if (lastTap &&
          (thisTap.time - lastTap.time) < MAX_GAP_MS &&
          Math.hypot(thisTap.x - lastTap.x, thisTap.y - lastTap.y) < MAX_GAP_MOVE) {
        toggleLock();
        lastTap = null; // consumed — don't let a third tap chain into another toggle
      } else {
        lastTap = thisTap;
      }
    });
  }

  /* ══════════════════════════════════════
     LOCK STATE
  ══════════════════════════════════════ */
  function setLocked(v) {
    locked = !!v;
    pointers.clear();
    dragStart = null;
    pinchStart = null;
    if (onLockChange) onLockChange(locked);
  }

  function toggleLock() {
    setLocked(!locked);
  }

  function isLocked() {
    return locked;
  }

  /* ══════════════════════════════════════
     HELPERS
  ══════════════════════════════════════ */
  function _localPos(e) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  function _pinchState() {
    const pts = Array.from(pointers.values());
    const dx = pts[0].x - pts[1].x;
    const dy = pts[0].y - pts[1].y;
    const s = CanvasEngine.getState();
    return {
      dist: Math.hypot(dx, dy),
      zoom: s.zoom,
      midX: (pts[0].x + pts[1].x) / 2,
      midY: (pts[0].y + pts[1].y) / 2
    };
  }

  /* ══════════════════════════════════════
     PUBLIC API
  ══════════════════════════════════════ */
  return { init, setLocked, toggleLock, isLocked };

})();
