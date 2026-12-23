// Run from tests/gate. Chromium delivers touch sequences into the actual frame.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chromium } from "playwright";

const server = spawn(process.execPath, ["serve.mjs", "../../docs", "0"]);
const [message] = await once(server.stdout, "data");
const url = message.toString().match(/http:\/\/\S+/)[0] + "/clinic/index.html";
const browser = await chromium.launch({ executablePath: process.env.CLINIC_CHROME });
try {
  const page = await browser.newPage({
    viewport: { width: 320, height: 568 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error));
  const tap = (id) => page.tap("#" + id);
  const pane = () => page.getAttribute("#panes [aria-pressed=true]", "aria-controls");
  // Hold back the module tree. The screen and its recovery controls must work without it.
  const slow = await browser.newPage({ viewport: { width: 320, height: 568 }, isMobile: true });
  slow.on("pageerror", (error) => errors.push(error));
  await slow.clock.install();
  let fail;
  const stalled = new Promise((resolve) => (fail = resolve));
  await slow.route("**/app.mjs", async (route) => {
    await stalled;
    await route.abort();
  });
  await slow.goto(url, { waitUntil: "commit" });
  await slow.waitForSelector("#startup[open]");
  await slow.keyboard.press("Escape");
  assert.ok(await slow.isVisible("#startup"));
  assert.ok(await slow.isHidden("#reloadClinic"));
  await slow.clock.fastForward(12500);
  assert.ok(await slow.isVisible("#reloadClinic"));
  fail();
  await slow.waitForSelector("#startup.failed");
  assert.ok(await slow.isHidden("#startupDev"));
  await slow.unroute("**/app.mjs");
  await slow.route("**/clover.rete", (route) => route.fulfill({ status: 503 }));
  await slow.getByRole("button", { name: /reload/i }).click({ timeout: 3000 });
  await slow.waitForSelector("#startupDev:visible");
  await slow.click("#startupDev");
  await slow.waitForSelector("#error:visible");
  await slow.unroute("**/clover.rete");
  await slow.click("[data-store=indexeddb]");
  await slow.waitForSelector("#step:enabled");
  await slow.close();

  // A blocked editing worker must not take the IndexedDB recovery path down with SQLite.
  const blocked = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  blocked.on("pageerror", (error) => errors.push(error));
  await blocked.route("**/local-worker.js", (route) => route.abort());
  const waitForStore = async () => {
    await blocked.waitForSelector("#step:enabled, #startup.failed");
    assert.equal(await blocked.textContent("#error"), "");
    assert.equal(await blocked.getAttribute("[data-store=indexeddb]", "aria-pressed"), "true");
  };
  await blocked.goto(url + "?months=2");
  await waitForStore();
  await blocked.click("#tourSkip");
  await blocked.click("#step");
  await waitForStore();
  const saved = await blocked.textContent("#metrics");
  assert.match(saved, /Events1 \/ /);
  await blocked.reload();
  await waitForStore();
  assert.equal(await blocked.textContent("#metrics"), saved);
  await blocked.unroute("**/local-worker.js");
  await blocked.reload();
  await waitForStore();
  assert.equal(await blocked.textContent("#metrics"), saved);
  await blocked.close();

  await page.goto(url + "?months=2#home");
  await page.waitForSelector("#tour[open]");
  assert.ok(await page.isHidden("#startup"));
  const metrics = await page.textContent("#metrics");
  for (const [i, side] of ["clinic", "clinic", "dev", "dev", "dev", "dev", "clinic"].entries()) {
    await tap("tourNext");
    assert.equal(await pane(), side);
    const card = await page.locator("#tourCard").boundingBox();
    const spot = await page.locator("#spotlight").boundingBox();
    assert.ok(spot.height > 24 && spot.y >= 0 && spot.y + spot.height <= 568);
    assert.ok(
      card.y + card.height <= spot.y || spot.y + spot.height <= card.y,
      "tour overlap at step " + (i + 1),
    );
  }
  await tap("tourNext");
  assert.equal(await pane(), "dev");
  assert.ok(await page.isVisible("#home"));
  assert.equal(await page.textContent("#metrics"), metrics);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  await page.waitForSelector("#step:enabled");
  assert.ok(await page.isHidden("#tour"));
  await tap("tourStart");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.innerText("#tourTitle"), "Welcome to Clover Vet");
  await page.keyboard.press("Escape");
  assert.ok(await page.isHidden("#tour"));

  await page.tap('#panes [aria-controls="dev"]');
  await page.waitForSelector('#panes [aria-controls="dev"][aria-pressed=true]', { timeout: 3000 });
  await page.tap('#panes [aria-controls="clinic"]');
  await page.waitForSelector('#panes [aria-controls="clinic"][aria-pressed=true]', { timeout: 3000 });
  const cdp = await page.context().newCDPSession(page);
  async function swipe(locator, dx) {
    const rect = await locator.boundingBox();
    const y = rect.y + Math.min(50, rect.height / 2);
    const send = (type, t) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: t == null ? [] : [{ x: (dx > 0 ? 55 : 315) + dx * t, y }],
      });
    await send("touchStart", 0);
    for (let i = 1; i <= 8; i++) await send("touchMove", i / 8);
    await send("touchEnd");
  }
  const frame = page.frameLocator("#clinic");
  await swipe(frame.locator("#streams"), -160);
  await frame.locator("#streams").evaluate((el) => {
    if (el.scrollLeft <= 0) throw new Error("The activity columns did not scroll");
  });
  assert.equal(await pane(), "clinic");
  await swipe(frame.locator("#stage"), -200);
  assert.equal(await pane(), "dev");
  await swipe(page.locator("#network"), 200);
  assert.equal(await pane(), "dev", "panning the graph must keep the inspector open");
  // Send real paired touches, then keep dragging with the remaining finger.
  async function pinch(selector, from, to) {
    const canvas = page.locator(selector);
    await canvas.scrollIntoViewIfNeeded();
    await canvas.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    const rect = await canvas.boundingBox();
    const x = rect.x + rect.width / 2;
    const y = rect.y + rect.height / 2;
    const send = (type, touchPoints) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints });
    const pair = (r) => [
      { id: 1, x: x - r, y },
      { id: 2, x: x + r, y },
    ];
    await send("touchStart", pair(from));
    for (let i = 1; i <= 6; i++) await send("touchMove", pair(from + ((to - from) * i) / 6));
    await send("touchEnd", [pair(to)[0]]);
    await send("touchMove", [{ id: 1, x: x - to + 22, y: y + 12 }]);
    await send("touchEnd", []);
    assert.equal(await pane(), "dev");
    assert.equal(await page.locator("dialog[open]").count(), 0);
    assert.equal(await page.evaluate(() => visualViewport.scale), 1);
    return Number(await canvas.getAttribute("data-zoom"));
  }
  await tap("fit");
  assert.ok((await pinch("#network", 38, 95)) > 2);
  const zoom = await pinch("#network", 95, 38);
  assert.ok(zoom < 1.1);
  await tap("fit");
  // A cancelled gesture must not leave a captured pointer or block the next tap.
  const graph = page.locator("#network");
  const bounds = await graph.boundingBox();
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: bounds.x + 55, y: bounds.y + 90 }],
  });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await graph.tap({ position: { x: 55, y: 90 } });
  await page.waitForSelector("#detail[open]", { timeout: 3000 });
  await page.keyboard.press("Escape");
  await page.tap('[data-graph="simulation"]');
  assert.ok((await pinch("#sim-network", 36, 90)) > 2);
  assert.equal(await page.getAttribute("#network", "data-zoom"), "1.000");
  await tap("sim-fit");
  assert.equal(await page.getAttribute("#sim-network", "data-zoom"), "1.000");
  await tap("showBuilding");
  assert.equal(await pane(), "clinic");
  await frame.locator('[data-view="building"]').waitFor({ timeout: 3000 });
  assert.ok(await frame.locator("#building span").isVisible());
  await frame.locator("#building").tap();
  assert.equal(await page.getAttribute("#showBuilding", "aria-pressed"), "false");
  await page.tap('#panes [aria-controls="dev"]');
  await page.tap('.devnav a[href="#ontology"]');
  assert.ok((await pinch("#termMap", 40, 96)) > 2);
  await page.tap('.devnav a[href="#week"]');
  await swipe(page.locator(".devnav"), 200);
  assert.equal(await pane(), "clinic");
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.waitForSelector("#clinic:visible");
  assert.ok(await page.isVisible("#dev"));
  assert.ok(await page.isHidden("#panes"));
  await page.click("#showBuilding");
  await frame.locator('[data-view="building"]').waitFor({ timeout: 3000 });
  await page.click("#showBuilding");
  await frame.locator('[data-view="room"]').waitFor({ timeout: 3000 });
  assert.equal(await page.getAttribute('[data-graph="simulation"]', "aria-pressed"), "true");
  // A fresh profile must run unattended even before anyone has seen the tour.
  const auto = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  auto.on("pageerror", (error) => errors.push(error));
  await auto.goto(url + "?months=2&play=day#week");
  await auto.waitForFunction(() => parseInt(document.querySelector("#logCount").textContent) > 0);
  assert.ok(await auto.isHidden("#tour"));
  assert.ok(await auto.isHidden("#startup"));
  await auto.close();
  assert.deepEqual(errors, []);
  console.log(
    "Startup recovery, tour, restore, replay, swipe, pinch, building view, scrolling and resize passed.",
  );
} finally {
  await browser.close();
  server.kill();
}
