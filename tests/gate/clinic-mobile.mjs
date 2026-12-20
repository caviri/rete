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
  await page.goto(url + "?months=2#home");
  await page.waitForSelector("#tour[open]");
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
  await swipe(page.locator(".devnav"), 200);
  assert.equal(await pane(), "clinic");
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.waitForSelector("#clinic:visible");
  assert.ok(await page.isVisible("#dev"));
  assert.ok(await page.isHidden("#panes"));
  // A fresh profile must run unattended even before anyone has seen the tour.
  const auto = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true });
  auto.on("pageerror", (error) => errors.push(error));
  await auto.goto(url + "?months=2&play=day#week");
  await auto.waitForFunction(() => parseInt(document.querySelector("#logCount").textContent) > 0);
  assert.ok(await auto.isHidden("#tour"));
  await auto.close();
  assert.deepEqual(errors, []);
  console.log("Tour layout, restore, replay, swipe, nested scrolling and desktop resize passed.");
} finally {
  await browser.close();
  server.kill();
}
