import { events, visits, dayStarts } from "./data.mjs";
import { camera } from "./building.mjs";
import { roomName } from "./pixels.mjs";
import { icon } from "./icons.mjs";

// Replaying a scene only reads the committed portion of the selected day.
// No update or timer for the graph is started from this module.
const ease = (t) => t * t * (3 - 2 * t);
export function createScenes(get, pause, inspect, shortcut) {
  const canvas = get("pixelRoom"),
    { paint, view } = camera(canvas);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let start, end, index, selected, frame, current;
  let shown,
    overview = false;
  function animate(event, rate, toggle = false) {
    cancelAnimationFrame(frame);
    const from = shown;
    const change = from && roomName(from) !== roomName(event);
    const travel = reduced.matches || rate > 2 ? 0 : toggle ? 450 : change && !overview ? 1100 : 0;
    const begun = performance.now();
    let last = -1;
    function draw(time) {
      const elapsed = Math.max(0, time - begun) * rate;
      if (elapsed < travel) {
        const p = elapsed / travel;
        const t = toggle ? (overview ? p : 1 - p) : Math.min(1, Math.min(p, 1 - p) / 0.36);
        if (!toggle && p < 0.5) view(from, ease(t), elapsed / 65);
        else {
          if (shown !== event) {
            paint(event, 0, 0);
            shown = event;
          }
          view(event, ease(t), elapsed / 65);
        }
      } else {
        const progress = reduced.matches || toggle ? 1 : Math.min(1, (elapsed - travel) / 1280);
        const tick = Math.floor(progress * 15);
        if (last < 15 && tick !== last) {
          paint(event, tick, progress);
          shown = event;
          view(event, overview ? 1 : 0, overview && !reduced.matches ? Math.floor(time / 120) : tick);
          last = tick;
        }
        if (progress === 1) {
          if (!overview || reduced.matches || document.hidden) return;
          const clock = Math.floor(time / 120);
          if (last !== clock) {
            last = clock;
            view(event, 1, clock);
          }
        }
      }
      frame = requestAnimationFrame(draw);
    }
    draw(begun);
    return travel;
  }
  function highlight() {
    const streams = get("streams");
    streams.querySelectorAll(".focus").forEach((row) => row.classList.remove("focus"));
    if (index < 0) return;
    streams.querySelector('[data-index="' + index + '"]')?.classList.add("focus");
    if (current.visit) streams.querySelector('[data-visit="' + current.visit.i + '"]')?.classList.add("focus");
  }
  function show(i, rate = 1) {
    index = i;
    get("inspectScene").disabled = index < 0;
    const next = visits.find((v) => v.day === selected) ?? visits[0];
    current = events[i] ?? {
      kind: "OPEN",
      day: selected,
      at: next.time === "08:00" && next.pet === undefined ? "07:45" : "07:00",
      visit: next,
      title: next.name + " is up next",
      detail: next.time + " · " + next.reason + " · " + next.vet,
    };
    const night = current.at >= "19:00";
    get("stage").classList.toggle("night", night);
    get("sceneTime").textContent = current.at;
    get("room").textContent = (index < end - 1 && i >= start ? "Replay · " : "") + roomName(current);
    get("action").textContent = current.title;
    get("story").textContent = current.detail;
    canvas.dataset.kind = current.kind;
    get("screen").setAttribute(
      "aria-label",
      (get("stage").classList.contains("large") ? "Shrink" : "Enlarge") + " scene · " + current.title,
    );
    get("previous").disabled = i <= start;
    get("forward").disabled = i >= end - 1 || i < start;
    get("latest").hidden = i === end - 1 || i < start;
    highlight();
    return animate(current, rate);
  }
  function review(i) {
    if (!current || i < start || i >= end) return;
    pause();
    show(i);
  }
  function setBuilding(enabled = !overview) {
    if (!current || overview === enabled) return;
    overview = enabled;
    get("building").setAttribute("aria-pressed", overview);
    get("building").title = overview ? "Follow the active room" : "Show the whole clinic building";
    shortcut.setAttribute("aria-pressed", overview);
    animate(current, 1, true);
  }
  get("building").insertAdjacentHTML("afterbegin", icon("building"));
  get("building").onclick = () => setBuilding();
  get("screen").onclick = () => {
    if (!current) return;
    const large = get("stage").classList.toggle("large");
    get("screen").setAttribute("aria-expanded", large);
    get("enlarge").innerHTML = icon(large ? "collapse" : "expand");
    get("screen").setAttribute("aria-label", (large ? "Shrink" : "Enlarge") + " scene · " + current.title);
  };
  get("enlarge").innerHTML = icon("expand");
  get("previous").innerHTML = get("forward").innerHTML = icon("right");
  get("replay").insertAdjacentHTML("afterbegin", icon("reset"));
  get("previous").onclick = () => review(index - 1);
  get("forward").onclick = () => review(index + 1);
  get("replay").onclick = () => {
    if (current) {
      pause();
      animate(current, 1);
    }
  };
  get("inspectScene").onclick = () => inspect(events[index]);
  get("latest").onclick = () => review(end - 1);
  reduced.addEventListener("change", () => {
    if (current) animate(current, 1);
  });
  return {
    setBuilding,
    update(day, cursor, rate, reviewIndex) {
      selected = day;
      start = dayStarts[day];
      end = Math.min(cursor, dayStarts[day + 1]);
      return show(reviewIndex ?? (end > start ? end - 1 : -1), rate);
    },
  };
}
