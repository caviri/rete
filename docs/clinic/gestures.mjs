// Track each canvas independently, including when both graphs are visible.
export function graphGestures(canvas, { transform, tap, hover, leave }) {
  const pointers = new Map();
  let previous, tapping, frame;

  function track({ pointerId, offsetX, offsetY }) {
    pointers.set(pointerId, { offsetX, offsetY });
  }

  function geometry() {
    const [a, b] = pointers.values();
    if (!b) return { x: a.offsetX, y: a.offsetY };
    return {
      x: (a.offsetX + b.offsetX) / 2,
      y: (a.offsetY + b.offsetY) / 2,
      distance: Math.max(1, Math.hypot(b.offsetX - a.offsetX, b.offsetY - a.offsetY)),
    };
  }

  // Apply both fingers' moves together. Anchor the old midpoint to the new one.
  function flush() {
    if (!frame) return;
    cancelAnimationFrame(frame);
    frame = null;
    const next = geometry();
    const factor = previous.distance ? next.distance / previous.distance : 1;
    transform(factor, previous.x, previous.y, next.x - previous.x, next.y - previous.y);
    previous = next;
  }

  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    flush();
    canvas.setPointerCapture(e.pointerId);
    track(e);
    previous = geometry();
    tapping = pointers.size === 1;
  };
  function move(e) {
    track(e);
    if (tapping) {
      const distance = Math.hypot(e.offsetX - previous.x, e.offsetY - previous.y);
      if (distance < (e.pointerType === "touch" ? 9 : 5)) return;
      tapping = false;
    }
    canvas.style.cursor = "grabbing";
    frame ??= requestAnimationFrame(flush);
  }
  canvas.onpointermove = (e) => {
    if (pointers.has(e.pointerId)) move(e);
    else if (!pointers.size && e.pointerType !== "touch") hover(e);
  };
  function end(e) {
    if (!pointers.has(e.pointerId)) return;
    if (e.type === "pointerup" && tapping) move(e);
    flush();
    pointers.delete(e.pointerId);
    // Rebase the remaining finger without turning a pinch into a tap.
    if (pointers.size) previous = geometry();
    else canvas.style.cursor = "grab";
    if (tapping && e.type === "pointerup") tap(e);
    tapping = false;
  }
  canvas.onpointerup = canvas.onpointercancel = canvas.onlostpointercapture = end;
  canvas.onpointerleave = canvas.onblur = leave;
}
