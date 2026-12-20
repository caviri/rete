import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { chromium, firefox, webkit } from "playwright";

const server = spawn(process.execPath, ["serve.mjs", "../../docs", "0"]);
const [message] = await once(server.stdout, "data");
const docs = message.toString().match(/http:\/\/\S+/)[0];
const browser = await { chromium, firefox, webkit }[process.argv[2] ?? "chromium"].launchPersistentContext("", {
  executablePath: process.env.CLINIC_CHROME,
  viewport: { width: 1360, height: 970 },
});
const page = await browser.newPage();
const frame = page.frameLocator("#clinic");
page.setDefaultTimeout(25000);
const errors = [];
page.on("pageerror", (e) => {
  errors.push(e);
  console.error(e);
});
const click = (selector) => page.click(selector);
const shot = async (name) => {
  if (process.env.SHOTS)
    await page.screenshot({ path: "../../clients/js/vendor/" + name + ".png", fullPage: true });
};
const scene = () => frame.locator("#pixelRoom").getAttribute("data-kind");
const ready = async () => {
  await page.waitForSelector("#step:enabled, #error:not([hidden]), #state:text-is('Complete')");
  assert.equal(await page.innerText("#error"), "");
};
async function download(selector) {
  const [d] = await Promise.all([page.waitForEvent("download"), click(selector)]);
  return Array.from(await readFile(await d.path()));
}
try {
  // Start where a reader does so a broken index or guide link fails the smoke test.
  await page.goto(docs + "/apps.html");
  await click('a[href="clinic-guide.html"]');
  await page.waitForURL(docs + "/clinic-guide.html");
  await click('a[href="clinic/index.html?months=2#home"]');
  await ready();
  await page.waitForSelector("#homeTotal");
  await page.waitForSelector("#tour[open]");
  await click("#tourSkip");
  await page.goBack();
  await click('a[href="clinic/index.html"]');
  await ready();
  await click("#about");
  await page.waitForSelector("#description[open]");
  assert.match(await page.innerText("#description"), /Measure the cost/);
  await page.keyboard.press("Escape");
  const fallback = await page.isVisible("#notice");
  if (fallback) {
    assert.equal(process.argv[2], "webkit");
    console.log(await page.innerText("#notice"));
    assert.equal(await page.getAttribute("[data-store=indexeddb]", "aria-pressed"), "true");
  }
  const banner = await page.locator(".banner").boundingBox();
  assert.equal(banner.width, 1360);
  assert.equal(banner.y, 0);
  for (const pane of [".preview", ".rail"])
    assert.equal(
      (await page.locator(pane).boundingBox()).y,
      banner.height + (await page.locator(".runbar").boundingBox()).height,
    );
  assert.equal(await scene(), "OPEN");
  assert.ok(await frame.locator(".clinic-logo").evaluate((img) => img.complete && img.naturalWidth > 0));
  assert.match(await page.getAttribute("#network", "aria-label"), /Dogs 12, Cats 11, Rabbits 5/);
  await shot("clinic");
  await frame.locator("#building").click();
  await frame.locator('[data-view="building"]').waitFor();
  assert.equal(await frame.locator("#pixelRoom").getAttribute("data-crew"), "9");
  await frame.locator("#building").click();
  await frame.locator('[data-view="room"]').waitFor();
  await frame.locator("#screen").click();
  assert.equal(await frame.locator("#screen").getAttribute("aria-expanded"), "true");
  await frame.locator("#screen").click();
  assert.match(
    await page.getAttribute("#network", "aria-label"),
    /Clients 28, Patients 28, Visits 25, Billing 0, Values 159, Operations 33/,
  );
  const unmoving = await page.evaluate(async () => {
    const { painter } = await import("./pixels.mjs");
    const { events } = await import("./data.mjs");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 96;
    const paint = painter(canvas);
    return events
      .filter((event) => {
        paint(event, 0, 0);
        const initial = canvas.toDataURL();
        paint(event, 9, 0.65);
        return canvas.toDataURL() === initial;
      })
      .map((event) => event.title);
  });
  assert.deepEqual(unmoving, []);
  assert.equal(await page.locator("#metrics strong").last().textContent(), "28");
  const panes = await page.evaluate(() =>
    [".preview", ".rail"].map((sel) => document.querySelector(sel).offsetWidth),
  );
  assert.deepEqual(panes, [680, 680]);
  assert.match(await page.innerText("#netCount"), /344 triples/);
  // While switching panes the canvas can briefly shrink below the label height.
  await page.locator("#network").evaluate(async (canvas) => {
    canvas.style.height = "80px";
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    canvas.style.removeProperty("height");
  });
  await click("#zoomIn");
  await click("#fit");
  await page.focus("#network");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#detail[open]");
  assert.match(await page.innerText("#body"), /urn:clover/);
  await page.keyboard.press("Escape");
  await click("#queryTab");
  await click("#run");
  await page.waitForSelector("#run:enabled");
  await page.waitForSelector("#rows tbody");
  assert.equal(await page.locator("#rows tbody tr").count(), 28);
  await click("#logTab");
  await click("#motion");
  assert.equal(await page.getAttribute("#motion", "aria-label"), "Resume marquee");
  await click("#expand");
  assert.equal(await page.isVisible(".rail"), false);
  await click("#expand");
  await page.setViewportSize({ width: 390, height: 850 });
  await shot("small");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 1360, height: 970 });
  await click("#autoBuild");
  await click("#step");
  await page.waitForSelector('#durations :text("Median (1)")');
  assert.match(await page.textContent("#fileStatus"), /verified/);
  await frame.locator('[data-state="Checked in"]').waitFor();
  assert.equal(await scene(), "UPDATE");
  assert.match(await page.getAttribute("#network", "data-predicates"), /status/);
  assert.match(await page.innerText("#feed [aria-current]"), /Milo checked in/);
  await click("#feed .event");
  assert.match(await page.innerText("#body"), /DELETE DATA/);
  assert.ok((await page.locator("#detail").boundingBox()).width > 900);
  assert.match(await page.innerText(".changeLine"), /Scheduled.*Checked in/s);
  assert.ok(await page.locator(".source .predicate").count());
  await click(".recordLinks button");
  assert.match(await page.innerText("#detailTitle"), /visit0/);
  await click('.edgeRow:has-text("Milo")');
  assert.match(await page.innerText("#detailTitle"), /Milo/);
  await click("#detail .heading button:first-child");
  await click(".reveal");
  assert.match(await page.innerText(".source"), /urn:clover:status/);
  await click(".lastEvent");
  assert.match(await page.innerText("#detailTitle"), /Milo checked in/);
  await page.keyboard.press("Escape");
  await page.locator("#detail").waitFor({ state: "hidden" });
  await page.reload();
  await ready();
  assert.match(await frame.locator("#visits").innerText(), /Checked in/);
  await click('a[href="#benchmarks"]');
  await page.waitForSelector("#csv:enabled");
  assert.match(await page.innerText("#traceCount"), /1 single save · 1 rebuild/);
  const csv = Buffer.from(await download("#csv"))
    .toString("utf8")
    .trim()
    .split(/\r?\n/);
  assert.equal(csv.length, 2);
  const values = csv[1].split(",");
  assert.equal(Number(values[7]), 344);
  assert.ok(Number(values[8]) > 0);
  assert.ok(Math.abs(Number(values[9]) + Number(values[10]) - Number(values[11])) < 0.003);
  await page.selectOption("#trialScope", "1");
  const prior = await page.innerText("#metrics");
  await click("#compare");
  await page.waitForSelector("#compare:enabled", { timeout: 90000 });
  assert.match(await page.innerText("#trialStatus"), /Same final graph verified/);
  const builds = await page.locator("#policies tbody tr td:nth-child(2)").allTextContents();
  assert.ok(+builds[0] > 1);
  assert.deepEqual(builds.slice(1), ["1", "1", "1"]);
  const summary = Buffer.from(await download("#exportTrials"))
    .toString("utf8")
    .split(/\r?\n/);
  assert.equal(summary.length, 5);
  for (const row of summary.slice(1)) {
    const fields = row.split(",");
    assert.ok(Math.abs(Number(fields[4]) + Number(fields[5]) - Number(fields[6])) < 0.003);
  }
  assert.equal(await page.innerText("#metrics"), prior);
  assert.equal(
    Buffer.from(await download("#csv"))
      .toString("utf8")
      .trim(),
    csv.join("\r\n"),
  );
  await click('a[href="#week"]');
  if (!fallback) {
    await click('[data-store="indexeddb"]');
    await page.waitForSelector('[data-store="indexeddb"][aria-pressed=true]:enabled');
    assert.doesNotMatch(await frame.locator("#visits").innerText(), /Checked in/);
    await click("#step");
    await frame.locator('[data-state="Checked in"]').waitFor();
    // Record transient camera views at frame speed. Polling can miss the
    // short pause on the building between the two zooms.
    await frame.locator("#pixelRoom").evaluate((canvas) => {
      const observer = new MutationObserver(() => {
        if (canvas.dataset.view === "building") {
          canvas.dataset.sawBuilding = "true";
          observer.disconnect();
        }
      });
      observer.observe(canvas, { attributes: true, attributeFilter: ["data-view"] });
    });
    await click("#step");
    await frame.locator('[data-state="In consult"]').waitFor();
    await frame.locator('[data-saw-building="true"][data-view="room"]').waitFor();
    await page.reload();
    await ready();
    assert.match(await frame.locator("#visits").innerText(), /In consult/);
    assert.equal(await scene(), "EXAM");
    const metrics = await page.innerText("#metrics");
    await frame.locator("#previous").click();
    assert.equal(await scene(), "UPDATE");
    await frame.locator("#latest").click();
    assert.equal(await scene(), "EXAM");
    assert.equal(await page.innerText("#metrics"), metrics);
    await frame.locator('[data-view="room"]').waitFor();
    await click('[data-store="sqlite-opfs"]');
    await page.waitForSelector('[data-store="sqlite-opfs"][aria-pressed=true]:enabled');
    assert.match(await frame.locator("#visits").innerText(), /Checked in/);
  }
  await ready();
  await click('#days [data-day="6"] small');
  await frame.locator("#skip").click();
  await page.waitForSelector('#metrics :text("278 / 317")');
  await page.selectOption("#speed", "8");
  await click("#play");
  await page.waitForSelector('#state:text-is("Complete")', { timeout: 60000 });
  assert.match(await frame.locator("#complete").innerText(), /35 \/ 35/);
  assert.match(await page.innerText("#netCount"), /2228 triples/);
  assert.match(await frame.locator("#balance").innerText(), /CHF 45/);
  assert.match(await page.getAttribute("#network", "aria-label"), /Calls 13, Emails 22/);
  assert.equal(await page.locator("#feed .recent").count(), 3);
  assert.equal(await page.locator("#feed [aria-current]").count(), 1);
  assert.match(await frame.locator("#contact").innerText(), /Emergency on the way/);
  assert.match(await frame.locator("#accounts").innerText(), /CHF/);
  assert.match(await frame.locator("#others").innerText(), /Weekly ledger/);
  assert.match(await frame.locator("#others").innerText(), /Mediation scheduled/);
  assert.match(await frame.locator("#others").innerText(), /Jo called in sick/);
  assert.match(await frame.locator("#others").innerText(), /passed the workshop/);
  assert.equal(await frame.locator(".entries").count(), 5);
  assert.equal(await frame.locator(".entry[data-index]").count(), 317);
  assert.equal(await page.locator("#days .happened").count(), 317);
  const scroll = await frame.locator(".entries").evaluateAll((lists) =>
    lists.map((list) => {
      list.scrollTop = 50;
      return list.scrollTop;
    }),
  );
  assert.deepEqual(scroll, [50, 50, 50, 50, 50]);
  await frame.locator("#others").evaluate((el) => (el.scrollTop = 0));
  assert.equal(await frame.locator("#operations").evaluate((el) => el.scrollTop), 50);
  assert.match(
    await page.getAttribute("#network", "aria-label"),
    /Clients 35, Patients 35, Visits 35, Billing 72, Values 494, Operations 261/,
  );
  assert.equal(await scene(), "NIGHT");
  await frame.locator(".entry").filter({ hasText: "Max checked in" }).click();
  assert.equal(await scene(), "URGENT");
  await frame.locator("#replay").click();
  assert.match(await frame.locator("#room").innerText(), /Replay/);
  await frame.locator("#latest").click();
  assert.equal(await scene(), "NIGHT");
  assert.match(await page.innerText("#netCount"), /932 nodes\s+\/\s+2228 triples/);
  await shot("complete");
  await frame.locator("#building").click();
  await frame.locator('[data-view="building"]').waitFor();
  assert.equal(await frame.locator("#pixelRoom").getAttribute("data-crew"), "4");
  await frame.locator("#building").click();
  await frame.locator('[data-view="room"]').waitFor();
  await click('[data-day="0"]');
  await frame.locator(".entry").filter({ hasText: "Reception computer failed" }).click();
  assert.equal(await scene(), "OUTAGE");
  await frame.locator(".entry").filter({ hasText: "Spare computer online" }).click();
  assert.equal(await scene(), "REPAIR");
  await click('#days [data-day="6"] small');
  await click('a[href="#ontology"]');
  await page.waitForSelector("#ontology .paths");
  const vocabulary = await download("#saveOntology");
  const terms = await page.evaluate(async (bytes) => {
    const { build, open } = await import("./index.js");
    const graph = await open(await build(new TextDecoder().decode(Uint8Array.from(bytes)), "ttl"));
    return graph.query(
      "SELECT ?term ?description WHERE { ?term <http://www.w3.org/2000/01/rdf-schema#comment> ?description }",
    ).length;
  }, vocabulary);
  assert.equal(terms, 35 + 151);
  const map = page.locator("#termMap");
  await map.scrollIntoViewIfNeeded();
  assert.match(await map.getAttribute("aria-label"), /Visit.*relationships/);
  assert.match(await page.innerText("#typeInfo"), /appointment/);
  await map.hover();
  await page.mouse.wheel(0, -120);
  await page.waitForFunction(() => Number(document.getElementById("termMap").dataset.zoom) > 1);
  await click('#termNetwork [data-zoom="1"]');
  await click('#termNetwork [data-mode="all"]');
  assert.match(await map.getAttribute("aria-label"), /All 35 clinic/);
  // The 17-node left column is centered opposite the 18-node right column.
  const mapHeight = (await map.boundingBox()).height;
  await map.click({ position: { x: 45, y: mapHeight / 2 - (7 * (mapHeight - 10)) / 18 } });
  assert.match(await page.innerText("#typeInfo"), /Booking/);
  await page.fill("#ontology input", "c:balanceCHF");
  await click('#typeSearch [data-field="balanceCHF"]');
  assert.match(await page.innerText("#body"), /outstanding in Swiss francs/);
  await click("#closeDetail");
  assert.match(await map.getAttribute("aria-label"), /Invoice/);
  await map.focus();
  await page.keyboard.press("ArrowRight");
  assert.match(await page.innerText("#mapReadout"), /c:invoice/);
  await page.keyboard.press("Enter");
  await page.waitForSelector("#detail[open]");
  assert.match(await page.innerText("#body"), /matching triples/);
  await click("#closeDetail");
  await click('#families [data-family="pet"]');
  assert.match(await page.innerText("#terms"), /Rabbits?|Rabbit/);
  await click('#terms [data-value="Dog"]');
  assert.match(await page.innerText("#body"), /15 matching triples/);
  await click("#closeDetail");
  await click('#families [data-family="hr"]');
  assert.match(await page.innerText("#terms"), /Mediation pending/);
  await click('a[href="#week"]');
  await click("#queryTab");
  await click("#run");
  await page.waitForSelector("#run:enabled");
  await page.waitForSelector("#rows tbody");
  assert.equal(await page.locator("#rows tbody tr").count(), 35);
  await shot("query");
  if (await page.evaluate(() => "serviceWorker" in navigator)) {
    await page.waitForFunction(() => navigator.serviceWorker.controller);
    const payload = await page.evaluate(async () => {
      const query = "SELECT ?name WHERE { ?p <urn:clover:name> ?name }";
      return (await fetch("./sparql?query=" + encodeURIComponent(query))).json();
    });
    assert.deepEqual(payload.head.vars, ["name"]);
    assert.equal(payload.results.bindings.length, 35);
  }
  await click('a[href="#benchmarks"]');
  await click("#bench");
  await page.waitForSelector("#bench:enabled");
  console.log(await page.innerText("#benchStatus"), await page.innerText("#results"));
  assert.equal(await page.locator(".bar").count(), fallback ? 4 : 8);
  await shot("bench");
  await click('a[href="#files"]');
  await click("#run");
  await page.waitForSelector("#run:enabled");
  await page.waitForSelector("#rows tbody");
  console.log(await page.innerText("#queryInfo"));
  assert.equal(await page.locator("#rows tbody tr").count(), 35);
  await shot("files");
  await page.selectOption("#preset", "removed");
  await click("#run");
  await page.waitForSelector("#run:enabled");
  await page.waitForSelector("#rows tbody");
  assert.equal(await page.locator("#rows tbody tr").count(), 36);
  for (const [preset, rows] of [
    ["messages", 35],
    ["personnel", 14],
    ["issues", 1],
    ["due", 1],
    ["ledger", 35],
    ["pharmacy", 7],
    ["cases", 3],
    ["theatre", 4],
  ]) {
    await page.selectOption("#preset", preset);
    await click("#run");
    await page.waitForSelector("#run:enabled");
    await page.waitForSelector("#rows tbody");
    assert.equal(await page.locator("#rows tbody tr").count(), rows);
    if (preset === "due") assert.match(await page.innerText("#rows"), /Nina Keller\s+95\s+45/);
  }
  await page.selectOption("#preset", "current");
  await click("#run");
  await page.waitForSelector("#run:enabled");
  await page.waitForSelector("#rows tbody");
  assert.equal(await page.locator("#rows tbody tr").count(), 35);
  const base = await download('#files a[href="clover.rete"]');
  const delta = await download("#delta");
  await click("#rebuild");
  const snapshot = await download("#save");
  const counts = await page.evaluate(
    async (files) => {
      const { open, federate } = await import("./index.js");
      const [base, delta, snapshot] = files.map((a) => Uint8Array.from(a));
      const union = await federate([base, delta], "SELECT ?name WHERE { ?p <urn:clover:name> ?name }");
      const current = await open(snapshot);
      const statuses = current.query("SELECT ?s WHERE { ?v <urn:clover:status> ?s }");
      return [union.result.length, statuses.length, statuses.filter((r) => r.s.value === "Complete").length];
    },
    [base, delta, snapshot],
  );
  assert.deepEqual(counts, [35, 35, 35]);
  await click('a[href="#week"]');
  await click("#reset");
  await page.waitForSelector('#state:text-is("Ready")');
  if (!fallback) {
    await click('[data-store="indexeddb"]');
    await frame.locator('[data-state="In consult"]').waitFor();
  }
  if (process.env.FULL_WEEK) {
    await click("#reset");
    await page.waitForSelector('#state:text-is("Ready")');
    await page.selectOption("#speed", "8");
    await click("#autoBuild");
    await click("#play");
    await page.waitForSelector('#state:text-is("Complete")', { timeout: 200000 });
    assert.equal(await page.locator("#feed .event").count(), 321);
    assert.match(await page.innerText("#metrics"), /2228/);
    assert.match(await page.innerText("#durations"), /Median \(317\)/);
    console.log(await page.innerText("#durations"));
    await click('a[href="#files"]');
    await page.waitForSelector("#save");
    const rebuilt = await download("#save");
    assert.equal(
      await page.evaluate(async (bytes) => {
        const { open } = await import("./index.js");
        return (await open(Uint8Array.from(bytes))).query("SELECT ?s ?p ?o WHERE { ?s ?p ?o }").length;
      }, rebuilt),
      2228,
    );
  }
  await click('nav a[href="#home"]');
  await page.waitForSelector("#homeTotal");
  assert.match(await page.innerText("#home"), /How Clover Vet works/);
  assert.equal(
    (await page.innerText("#homeTotal")).replace(/\D/g, ""),
    await page.locator("#metrics strong").nth(4).textContent(),
  );
  await click('nav a[href="#week"]');
  await click("#settings");
  await page.selectOption("#duration", "2");
  await page.selectOption("#mode", "nights");
  await Promise.all([page.waitForURL(/months=2/), click("#parameters .primary")]);
  await ready();
  await click("[data-graph=both]");
  assert.ok(await page.isChecked("#autopilot"));
  await page.uncheck("#autopilot");
  await click("#nextDay");
  await page.waitForSelector("#choices button");
  await click("#choices button:last-child");
  await ready();
  assert.match(await frame.locator("#inpatients").innerText(), /3\/4/);
  assert.match(await page.getAttribute("#sim-network", "aria-label"), /Stays 6/);
  await click('[data-graph="rooms"]');
  assert.match(await page.innerText("#roomsPlot"), /3\/4 beds/);
  await click('[data-graph="simulation"]');
  await page.locator("#sim-network").hover();
  await page.mouse.wheel(0, -180);
  await page.waitForFunction(() => Number(document.querySelector("#sim-network").dataset.zoom) > 1);
  await click("#sim-fit");
  await page.focus("#sim-network");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#detail[open]");
  assert.match(await page.innerText("#body"), /connections?/);
  await page.keyboard.press("Escape");
  await frame.locator("#inpatients").click();
  assert.equal(await frame.locator("#bedList button:enabled").count(), 3);
  await frame.locator("#closeWard").click();
  const original = await page.innerText("#metrics");
  await page.reload();
  await ready();
  assert.equal(await page.innerText("#metrics"), original);
  await click('nav a[href="#history"]');
  await page.fill("#numberB", "3");
  assert.match(await page.innerText("#diffInfo"), /Postpone/);
  await click("#inspectPast");
  assert.equal(await page.isDisabled("#play"), true);
  assert.match(await frame.locator("#inpatients").innerText(), /0\/4/);
  await click("#live");
  await ready();
  assert.equal(await page.innerText("#metrics"), original);
  await click("#queryTab");
  await page.selectOption("#preset", "beds");
  await click("#run");
  await ready();
  assert.equal(await page.locator("#rows tbody tr").count(), 3);
  await page.selectOption("#preset", "samples");
  await click("#run");
  await ready();
  assert.ok(await page.locator("#rows tbody tr").count());
  await click("#logTab");
  const violations = await page.evaluate(async () => {
    const engine = await import("./index.js");
    const { shapes, createValidator } = await import("./limits.mjs");
    const invalid = await engine.open(
      await engine.build(
        `@prefix c: <urn:clover:> .
      c:bed1 c:occupant c:v . c:bed2 c:occupant c:v . c:bed5 c:occupant c:v2 .
      c:v c:stock -1 ; c:activeBeds 6 ; c:workMinutes 601 .
      c:bill c:billedCHF 10 ; c:balanceCHF 20 ; c:visit c:v .`,
        "ttl",
      ),
    );
    const broken = await engine.open(
      await engine.build(
        `@prefix c: <urn:clover:> .
c:lab1 c:labState "Pending" ; c:test "Cytology" ; c:visit c:visit1 ; c:patient c:pet2 ; c:sample c:sample1 .
c:visit2 c:medicineLot c:lot1 ; c:medicine c:sku1 ; c:patient c:pet1 .
c:visit3 c:lot c:lot1 ; c:item c:sku0 .
c:lab0 c:labState "Reported" ; c:test "Cytology" ; c:visit c:visit1 ; c:patient c:pet1 .
c:sample1 c:barcode "CV-12345" ; c:patient c:pet1 ; c:visit c:visit1 ; c:specimen "Blood" ; c:sampleState "Analyzed" ; c:collectedBy c:support1 ; c:day "2026-06-09" ; c:collectedAt "11:00" ; c:receivedAt "10:59" ; c:analyzedAt "12:00" .
c:lot1 c:receivedUnits 8 ; c:remaining 10 ; c:receivedOn "2026-06-06" ; c:expires "2026-06-01" ; c:item c:sku3 .
c:order1 c:purchaseKind "Medicine" ; c:supplier c:supplier1 ; c:item c:sku3 ; c:quantity 2 ; c:costCHF 24 ; c:unitPriceCHF 12 ; c:orderState "Delivered" ; c:expected "2026-06-04" ; c:day "2026-06-01" .
c:pet4 c:species "Dragon" ; c:name "Luna" ; c:breed "Calico" ; c:client c:client1 .
c:recovery1 c:admitted "2026-06-09" ; c:discharged "2026-06-08" ; c:bed 1 ; c:room c:room6 ; c:condition "Discharged" ; c:visit c:visit1 ; c:patient c:pet1 .`,
        "ttl",
      ),
    );
    const problems = broken
      .shacl(shapes)
      .results.map((r) => r.focusNode.replace("urn:clover:", ""))
      .sort();
    const iri = (k) => "<urn:clover:" + k + ">";
    const slot = (id, v) => [iri(id), iri("treating"), iri(v)];
    const first = slot("vet0", "visit0"),
      next = slot("vet0", "visit1");
    const change = (added, deleted = []) => ({ added, deleted });
    async function rejected(events) {
      const validate = createValidator();
      await validate(engine, events, 0, 1);
      try {
        await validate(engine, events, 1, events.length);
        return false;
      } catch (error) {
        if (!error.message.includes("SHACL stopped")) throw error;
        return true;
      }
    }
    const start = change([first]);
    const stock = [iri("sku0"), iri("stock"), '"-1"^^<http://www.w3.org/2001/XMLSchema#integer>'];
    return [
      problems,
      invalid.shacl(shapes).results.length,
      await rejected([start, change([next], [first])]),
      await rejected([start, change([next]), change([], [first])]),
      await rejected([start, change([slot("vet1", "visit0")])]),
      await rejected([start, change([stock]), change([], [stock])]),
      await rejected([start, change([[iri("bed5"), iri("occupant"), iri("visit1")]])]),
      await rejected([
        change([[iri("lot1"), iri("item"), iri("sku1")]]),
        change([
          [iri("order1"), iri("lot"), iri("lot1")],
          [iri("order1"), iri("item"), iri("sku2")],
        ]),
      ]),
    ];
  });
  assert.deepEqual(violations, [
    ["lab0", "lab1", "lot1", "lot1", "order1", "order1", "pet4", "recovery1", "sample1", "visit2", "visit3"],
    6,
    false,
    true,
    true,
    true,
    true,
    true,
  ]);
  await click("#constraints");
  await page.fill("#shapeSearch", "ChainShape");
  assert.match(await page.innerText("#shapeRows"), /Sample timeline/);
  await click("#shapeRows button");
  assert.match(await page.innerText("#typeInfo"), /Lab sample/);
  await click("#typeInfo .shapeJump");
  assert.equal(await page.inputValue("#shapeType"), "sample");
  assert.match(await page.innerText("#shapeRows"), /Specimen collection/);
  await page.selectOption("#shapeType", "");
  const downloadedShapes = new TextDecoder().decode(Uint8Array.from(await download("#downloadShapes")));
  assert.match(downloadedShapes, /c:PharmacyShape a sh:NodeShape/);
  await click("#checkShapes");
  await page.waitForSelector('#shapeReport[data-valid="true"]');
  assert.match(await page.innerText("#shapeReport"), /Conforms/);
  await page.check("#autopilot");
  await click('a[href="#files"]');
  await page.check("#keepWeeks");
  await click('a[href="#week"]');
  await click("#finish");
  await page.waitForSelector("#team:enabled", { timeout: 90000 });
  assert.equal(await page.innerText("#error"), "");
  assert.equal(await page.innerText("#state"), "Complete");
  assert.equal(await page.innerText("#runDate"), "7 Aug");
  await click("#team");
  assert.match(await page.innerText("#dashboard"), /Ward admissions/);
  await page.keyboard.press("Escape");
  await click("#constraints");
  await click("#checkShapes");
  await page.waitForSelector('#shapeReport[data-valid="true"]', { timeout: 60000 });
  assert.match(await page.innerText("#shapeReport"), /Conforms/);
  await click('nav a[href="#week"]');
  const laneSizes = await frame
    .locator(".entries")
    .evaluateAll((lanes) => lanes.map((lane) => lane.querySelectorAll("button").length));
  for (const id of ["visits", "operations", "contact", "accounts", "others"]) {
    assert.ok(await frame.locator("#" + id + ' [data-day="0"]').count());
    assert.ok(await frame.locator("#" + id + ' [data-day="60"]').count());
  }
  assert.equal(await page.locator("#feed .event").count(), laneSizes.slice(1).reduce((a, b) => a + b, 0) + 2);
  await page.selectOption("#period", "0");
  assert.deepEqual(
    await frame
      .locator(".entries")
      .evaluateAll((lanes) => lanes.map((lane) => lane.querySelectorAll("button").length)),
    laneSizes,
  );
  await page.selectOption("#period", "56");
  await click("#queryTab");
  for (const key of ["purchases", "dispensed"]) {
    await page.selectOption("#preset", key);
    await click("#run");
    await page.waitForSelector("#run:enabled");
    await page.waitForSelector("#rows tbody tr");
    assert.equal(await page.innerText("#error"), "");
  }
  await click("#logTab");
  const triples = await page.locator("#metrics strong").nth(4).textContent();
  assert.ok((await page.innerText("#netCount")).includes(triples + " triples"));
  await page.focus("#network");
  await page.keyboard.press("ArrowRight");
  await page.waitForSelector("#tip");
  assert.match(await page.innerText("#tip"), /Last active|No activity/);
  await click('[data-graph="simulation"]');
  assert.match(await page.getAttribute("#sim-network", "aria-label"), /Sundays 8, Holidays 1/);
  await click('a[href="#files"]');
  await click("#rebuild");
  await page.waitForSelector("#save");
  assert.match(await page.innerText("#fileStatus"), /verified/);
  assert.equal(await page.locator("#weekFiles button").count(), 9);
  assert.match(await page.textContent("#weekStatus"), /Saved in IndexedDB/);
  await click("#queryWeeks");
  await page.waitForSelector("#rows tbody");
  assert.match(await page.innerText("#queryInfo"), /W1 .*W9 /);
  const visits = await page.locator("#rows tbody tr td:first-child").allTextContents();
  assert.equal(new Set(visits).size, visits.length);
  await page.selectOption("#preset", "weeklyCount");
  await click("#run");
  await page.waitForSelector("#run:enabled");
  await page.waitForSelector("#rows tbody");
  assert.equal(Number(await page.innerText("#rows tbody td")), visits.length);
  if (await page.evaluate(() => !!navigator.serviceWorker?.controller)) {
    const same = await page.evaluate(async () => {
      const { open } = await import("./index.js");
      const bytes = await (await fetch(document.getElementById("save").href)).arrayBuffer();
      const graph = await open(new Uint8Array(bytes));
      const query = "SELECT ?s ?p ?o WHERE { ?s ?p ?o }";
      const result = await fetch("./sparql?source=weekly&query=" + encodeURIComponent(query));
      const rows = (await result.json()).results.bindings;
      const key = ({ s, p, o }) => JSON.stringify([s.value, p.value, o.value, o.datatype ?? "", o.lang ?? ""]);
      const actual = rows.map(key).sort(),
        expected = graph.query(query).map(key).sort();
      return (
        JSON.parse(result.headers.get("X-Clover-Weeks")).length === 9 &&
        actual.length === expected.length &&
        actual.every((value, i) => value === expected[i])
      );
    });
    assert.ok(same, "Weekly federation must match every fact in the consolidated graph");
  }
  await click('nav a[href="#history"]');
  await page.fill("#numberB", "0");
  await click("#inspectPast");
  await click('nav a[href="#files"]');
  await click("#buildWeeks");
  await page.waitForSelector("#weekFiles button");
  assert.equal(await page.locator("#weekFiles button").count(), 1);
  assert.match(await page.innerText("#weekStatus"), /History preview/);
  await click('a[href="#ontology"]');
  await click('#families [data-family="audit"]');
  assert.match(await page.innerText("#typeInfo"), /0 records/);
  await click("#live");
  await page.waitForSelector("#team:enabled");
  assert.equal(await page.innerText("#state"), "Complete");
  assert.doesNotMatch(await page.innerText("#typeInfo"), /\b0 records/);
  await click('a[href="#files"]');
  await page.reload();
  await page.waitForSelector("#weekFiles button");
  assert.equal(await page.locator("#weekFiles button").count(), 9);
  assert.equal(await page.isChecked("#keepWeeks"), true);
  console.log(
    "Two-month run, weekly archive and federation, inpatient ward, graph history, decisions and snapshot passed",
  );
  assert.deepEqual(errors, []);
  console.log("Clinic week, reloads, isolation, benchmark, exports and federation passed");
} catch (e) {
  console.error(await page.textContent("#error"), await page.innerText("#metrics"));
  throw e;
} finally {
  await browser.close();
  server.kill();
}
