import { occupants, paintWard } from "./pixels.mjs";
import { dateLabel } from "./season.mjs";
export function createWard(get, pause, inspect) {
  const dialog = get("hospital"),
    button = get("inpatients");
  let event, timer;
  function draw() {
    const patients = occupants(event);
    paintWard(get("wardRoom"), event, 0);
    const list = get("bedList");
    list.replaceChildren();
    for (let i = 1; i <= 4; i++) {
      const v = patients.find((v, j) => (v.bed ?? j + 1) === i);
      const row = list.ownerDocument.createElement("button");
      const state = event?.wardState?.find((x) => x.bed === i);
      row.disabled = !v;
      row.textContent =
        "Bed " +
        i +
        " · " +
        (v
          ? v.name + " · " + (state?.condition ?? v.reason)
          : i === 1 && event?.wardState
            ? "Available · ICU capable"
            : "Available");
      if (v)
        row.onclick = () => {
          dialog.close();
          inspect(
            v.name + " · Bed " + i,
            v.owner + " · " + v.vet,
            [
              "Admission · " + dateLabel(v.day),
              v.breed + " · " + v.reason,
              state
                ? state.condition + " · Review " + dateLabel(state.next)
                : v.bed
                  ? "Overnight observation · review tomorrow"
                  : "Recovery · awaiting pickup",
            ].join("\n"),
          );
        };
      list.append(row);
    }
  }
  button.onclick = () => {
    pause();
    draw();
    dialog.showModal();
    if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
      let tick = 0;
      timer = setInterval(() => paintWard(get("wardRoom"), event, tick++), 135);
    }
  };
  dialog.onclose = () => clearInterval(timer);
  get("closeWard").onclick = () => dialog.close();
  return (current) => {
    event = current;
    button.textContent = "Ward · " + occupants(event).length + "/4";
    if (dialog.open) draw();
  };
}
