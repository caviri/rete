// Hidden engine iframe (extension origin), one per host page. It owns the Worker
// (sync XHR for lazy range reads only works in workers) and bridges it to the
// content script over ONE MessagePort: the first port it is handed, from its parent.
// {retelens: "restart"} on the port ends the worker (a query that runs too long, or one the user moved on from:
// a sync read cannot be interrupted any other way) and starts a fresh one; the content script opens its file again.
// Messages with lane "light" go to a second worker (opened on first use, with a smaller engine cache) that answers small
// ops while the first is on a query; {retelens: "light-close"} ends it. Its replies come back on the same port; its
// messages without a call id (ready, live progress, notices) are tagged lane "light" so the page can tell them apart.
(function () {
  let taken = false;
  window.addEventListener("message", (e) => {
    if (taken || e.source !== parent) return;
    if (e.data?.retelens !== "port" || !e.ports || !e.ports[0]) return;
    taken = true;
    const port = e.ports[0];
    let worker = null;
    let light = null;
    const spawnLight = () => {
      const w = new Worker(chrome.runtime.getURL("rete-worker.js"), { name: "retelens-light" });
      w.onmessage = (ev) => { if (w === light) port.postMessage(ev.data && ev.data.id <= 0 ? { ...ev.data, lane: "light" } : ev.data); };
      w.onerror = (ev) => { if (w === light) port.postMessage({ id: -4, lane: "light", error: { message: ev.message || "engine worker failed", code: "worker" } }); };
      return w;
    };
    const spawn = () => {
      const w = new Worker(chrome.runtime.getURL("rete-worker.js"));
      w.onmessage = (ev) => { if (w === worker) port.postMessage(ev.data); };
      w.onerror = (ev) => { if (w === worker) port.postMessage({ id: -4, error: { message: ev.message || "engine worker failed", code: "worker" } }); };
      return w;
    };
    worker = spawn();
    port.onmessage = (ev) => {
      if (ev.data && ev.data.retelens === "light-close") { if (light) { light.terminate(); light = null; } return; }
      if (ev.data && ev.data.lane === "light") { if (!light) light = spawnLight(); const { lane, ...msg } = ev.data; light.postMessage(msg); return; }
      if (ev.data && ev.data.retelens === "restart") { const old = worker; worker = spawn(); old.terminate(); return; }
      worker.postMessage(ev.data);
    };
    port.start();
  });
})();
