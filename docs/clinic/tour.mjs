import { camera } from "./building.mjs";

const steps = [
  [
    "clinic",
    "#stage",
    "Meet the care team",
    "Watch the room change as a pet moves through the clinic. Choose Building to see the whole team at work, or Ward to check on patients staying overnight.",
  ],
  [
    "clinic",
    "#streams",
    "Follow a visit",
    "Each column keeps its own history. Find a pet in Visits, then follow the treatment in Operations and the bill in Payments. Select a card for details.",
  ],
  [
    "dev",
    ".config",
    "Choose where to save",
    "SQLite and IndexedDB each keep a separate run in this browser. Switch between them to compare progress without overwriting either save.",
  ],
  [
    "dev",
    ".devhead",
    "See the connections",
    "IT database shows the facts on file. Simulation connects patients, staff and events. Select a node to inspect its links. Warm colors mark recent activity.",
  ],
  [
    "dev",
    ".tabs",
    "Check what changed",
    "Open an event to see which facts it added or removed. The SPARQL endpoint lets you query the original graph together with those edits.",
  ],
  [
    "dev",
    ".devnav",
    "Explore Rete Dev",
    "Explore the vocabulary in Ontology, check clinic rules in SHACL or compare two moments in History. Use Benchmarks to compare save and rebuild times.",
  ],
  [
    "clinic",
    ".hero",
    "Take the next step",
    "Use Step for a single event or Play to run the clinic. The colored bars show when visits, calls and payments happen. Pick a day to review it.",
  ],
];
const key = "clover-tour-seen";
const $ = (id) => document.getElementById(id);
const clamp = (n, max) => Math.max(10, Math.min(n, max - 10));

export function setupTour({ panes, pause, expand, activePage, showSection, firstEvent, welcome }) {
  const dialog = $("tour"),
    card = $("tourCard"),
    spot = $("spotlight");
  const frame = $("clinic"),
    rail = $("dev");
  const narrow = matchMedia("(max-width: 900px)");
  let index,
    original,
    drawn = false;

  function open() {
    pause();
    original = {
      pane: panes.current,
      expanded: $("workspace").classList.contains("expanded"),
      top: window.scrollY,
      dev: rail.scrollTop,
      clinic: frame.contentWindow.scrollY,
    };
    if (!drawn) {
      const art = camera($("tourBuilding"));
      art.paint(firstEvent, 12, 1);
      art.view(firstEvent, 1, 0);
      drawn = true;
    }
    render(-1);
    dialog.showModal();
    position();
  }

  function close() {
    if (!dialog.open) return;
    dialog.close();
    showSection(activePage());
    expand(original.expanded);
    panes.show(original.pane);
    rail.scrollTop = original.dev;
    frame.contentWindow.scrollTo(0, original.clinic);
    window.scrollTo(0, original.top);
    try {
      localStorage.setItem(key, "1");
    } catch {}
  }

  function render(next) {
    if (next === steps.length) return close();
    index = next;
    const intro = index < 0;
    dialog.classList.toggle("welcome", intro);
    $("tourTitle").textContent = intro ? "Welcome to Clover Vet" : steps[index][2];
    $("tourCopy").textContent = intro
      ? "I’m Blondie. Follow a pet from check-in to checkout and see each visit update a graph in your browser. All the clinic data is fictional."
      : steps[index][3];
    $("tourBack").hidden = intro;
    $("tourNext").textContent = intro ? "Start tour" : index === steps.length - 1 ? "Finish" : "Next";
    if (!intro) {
      expand(false);
      showSection("week");
      panes.show(steps[index][0]);
    }
    card.scrollTop = 0;
    if (dialog.open) {
      position();
      $("tourNext").focus({ preventScroll: true });
    }
  }

  function position() {
    if (!dialog.open) return;
    const mobile = narrow.matches;
    $("tourProgress").textContent = index < 0 ? "Your clinic guide" : `Step ${index + 1} of ${steps.length}`;
    if (index < 0) return;
    const [pane, selector] = steps[index];
    const inFrame = selector === "#stage" || selector === "#streams";
    const target = (inFrame ? frame.contentDocument : document).querySelector(selector);
    if (mobile && index === 0)
      $("tourCopy").textContent =
        "After the tour, swipe left on the scene to open Rete Dev and right to return. You can also tap the tabs. Choose Building to see every room.";
    else if (mobile && selector === ".devhead")
      $("tourCopy").textContent =
        "Switch between IT database and Simulation. Pinch to zoom, drag to move and tap a node to inspect its links. Building takes you back to the clinic.";
    else $("tourCopy").textContent = steps[index][3];
    // Scroll the inner viewport first. The developer navigation stays pinned.
    if (inFrame) frame.contentWindow.scrollTo(0, target.offsetTop);
    if (pane === "dev") {
      rail.scrollTop = 0;
      const nav = rail.querySelector(".devnav");
      if (target !== nav)
        rail.scrollTop = target.getBoundingClientRect().top - nav.getBoundingClientRect().bottom - 8;
    }
    const rect = target.getBoundingClientRect();
    const bounds = (inFrame ? frame : pane === "dev" ? rail : target).getBoundingClientRect();
    const offset = inFrame ? bounds.top : 0;
    const left = inFrame ? bounds.left : rect.left;
    let top = Math.max(bounds.top, rect.top + offset);
    // Include the first records or graph nodes, even on a short phone screen.
    const extra = selector === ".devhead" ? 260 : selector === ".tabs" ? 108 : 0;
    const width = dialog.clientWidth,
      height = dialog.clientHeight;
    const cw = card.offsetWidth,
      ch = card.offsetHeight;
    const side = !mobile && selector !== ".hero";
    let h = Math.min(bounds.bottom - top, rect.height + extra, side ? height : height - ch - 46);
    if (mobile) {
      const before = selector === ".hero";
      const previous = window.scrollY;
      window.scrollBy(0, top - (before ? height - h - 12 : 12));
      top += previous - window.scrollY;
      // The end of the document can prevent the target from reaching the top.
      // Keep its heading visible if there isn't room for the card above it.
      if (top < ch + 28) h = Math.min(h, height - top - ch - 30);
    }
    const bottom = top + h;
    const right = Math.min(bounds.right, left + rect.width);
    const x = side ? (pane === "clinic" ? (width + right - cw) / 2 : (left - cw) / 2) : (width - cw) / 2;
    const y = side ? (top + bottom - ch) / 2 : bottom + 18 + ch <= height - 8 ? bottom + 18 : top - ch - 18;
    Object.assign(spot.style, {
      left: left + 3 + "px",
      top: top + 2 + "px",
      width: right - left - 6 + "px",
      height: Math.max(4, h - 4) + "px",
    });
    card.style.left = clamp(x, width - cw) + "px";
    card.style.top = clamp(y, height - ch) + "px";
  }

  $("tourStart").onclick = open;
  $("tourClose").onclick = $("tourSkip").onclick = close;
  $("tourBack").onclick = () => render(index - 1);
  $("tourNext").onclick = () => render(index + 1);
  dialog.oncancel = (event) => {
    event.preventDefault();
    close();
  };
  dialog.onkeydown = (event) => {
    if (event.key === "ArrowRight") render(index + 1);
    if (event.key === "ArrowLeft" && index >= 0) render(index - 1);
  };
  window.addEventListener("resize", position);
  window.addEventListener("hashchange", close, { capture: true });
  if (welcome) {
    let seen = false;
    try {
      seen = localStorage.getItem(key);
    } catch {}
    if (!seen && !document.querySelector("dialog[open]")) open();
  }
}
