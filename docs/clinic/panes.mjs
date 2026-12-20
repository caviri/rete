// Touch events inside the appointment book stay in its document.
export function createPanes(frame) {
  const media = matchMedia("(max-width: 900px)");
  const workspace = document.getElementById("workspace");
  const buttons = document.querySelectorAll("#panes button");
  const dev = document.getElementById("dev");
  let current = "clinic";

  function show(pane) {
    current = pane;
    const right = media.matches && pane === "dev";
    workspace.classList.toggle("show-dev", right);
    frame.parentElement.inert = right;
    dev.inert = media.matches && !right;
    for (const button of buttons)
      button.setAttribute("aria-pressed", button.getAttribute("aria-controls") === pane);
  }
  for (const button of buttons) button.onclick = () => show(button.getAttribute("aria-controls"));
  media.onchange = () => show(current);
  show(current);

  // Leave panning, selections and horizontal scrollers to their own controls.
  // At the end of a row, a fresh swipe can move on to the next pane.
  function gestures(doc) {
    let start;
    doc.addEventListener(
      "touchstart",
      (event) => {
        start = null;
        if (!media.matches || event.touches.length !== 1 || document.querySelector("dialog[open]")) return;
        const target = event.target;
        if (target.closest("input, select, textarea, dialog, [contenteditable], .plot canvas, #termMap"))
          return;
        const { clientX: x, clientY: y } = event.touches[0];
        let scroller = target;
        while (
          scroller &&
          !(
            scroller.scrollWidth > scroller.clientWidth &&
            /auto|scroll/.test(getComputedStyle(scroller).overflowX)
          )
        )
          scroller = scroller.parentElement;
        if (
          scroller &&
          (current === "clinic"
            ? scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1
            : scroller.scrollLeft > 1)
        )
          return;
        start = { x, y };
      },
      { passive: true },
    );
    doc.addEventListener("touchcancel", () => {
      start = null;
    });
    doc.addEventListener(
      "touchend",
      (event) => {
        if (!start || !media.matches) return;
        const dx = event.changedTouches[0].clientX - start.x;
        const dy = event.changedTouches[0].clientY - start.y;
        start = null;
        if (Math.abs(dx) < 54 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
        const next = dx < 0 ? "dev" : "clinic";
        if (next === current) return;
        if (event.cancelable) event.preventDefault();
        show(next);
      },
      { passive: false },
    );
  }
  gestures(frame.contentDocument);
  gestures(workspace);
  gestures(document.getElementById("panes"));
  return {
    show,
    get compact() {
      return media.matches;
    },
    get current() {
      return current;
    },
  };
}
