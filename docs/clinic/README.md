# Clover Vet

A static, fictional veterinary clinic in an iframe, with developer controls in the parent page.
All graph reads, updates, benchmarks and file builds run on the visitor's device.

## Run the app

Serve the parent directory containing both `clinic/` and `engine/` over HTTPS or localhost.
For the repository checkout, run the following command in the repository root.

```sh
python -m http.server 8000 --bind 127.0.0.1 --directory docs
```

Open [Clover Vet](http://127.0.0.1:8000/clinic/index.html). Opening HTML directly from disk
will not work. The host needs to serve JavaScript modules, WebAssembly, the base graph,
the clinic logo and font. All assets are local. No backend or cross-origin isolation is needed.

## First visit and mobile controls

The opening screen shows which part of the clinic is loading. After 12 seconds
you can keep waiting or use **Try again** to reload the page. If the local store
fails to open, **Open Rete Dev** lets you inspect the error and switch storage.

Choose **Start tour** to follow Blondie through the clinic and the graph inspector.
Use **Back** and **Next** or the arrow keys. **Escape** and **Skip tour** close the
guide. **Guided tour** reopens it without resetting the run. Automatic playback
links skip the welcome screen.

On narrow screens, swipe left on the clinic scene to see **Rete Dev**, then
swipe right on the developer toolbar to return. The two tabs also switch views.
In **IT database**, **Simulation** and **Ontology**, spread two fingers to zoom
in, pinch to zoom out and drag with one or two fingers to pan. Tap a node to
inspect it. The fit button restores the full graph. Swiping inside the graph
keeps you in Rete Dev.

Choose **Building** in the inspector to see the whole clinic while the simulation
continues. On a phone this takes you back to Clover Vet. Tap **Building** in
the clinic to follow the active room again.

## Rete Dev

[Home](http://127.0.0.1:8000/clinic/?months=2#home) explains the project and shows the opening graph, net edits and current triple count. Use **Step** to compare one event’s additions and removals. **Inspector** remains the default when opening an existing link without a tab.

**Ontology** maps 35 record types, 151 predicates and 73 connections. Choose **Lab samples**, **Drug purchases** or **Stock lots** to trace an example. Counts update with the selected event. The SHACL link on a record type opens the related rules. Each rule links back to the ontology. Download the vocabulary and shape graphs separately in Turtle. The class definitions reference the shapes through `rdfs:seeAlso`.

**History** compares two event numbers inside the developer pane. Green lines are additions and coral lines are removals. **Inspect B** opens the earlier graph in the inspector. Use the **Return to live** button in the developer pane to leave read-only mode.

## Simulate a longer run

Open [two months with both graphs](http://127.0.0.1:8000/clinic/?months=2&mode=normal&seed=42&graph=both) or choose **Classic week · Open hospital**. Runs begin on 8 June 2026. Choose one, two, three, six or twelve calendar months. The first two months end on 7 August. The date picker changes the histogram week and scrolls the lists to that date. Every recorded week remains in the five columns.

- Use **Step** for one event, **+ Day** for the next morning, or **Run to end** to fast-forward. **Auto decisions** is on by default. Turn it off to make management choices yourself. **Day** speed runs a full day per frame. [Start daily playback](http://127.0.0.1:8000/clinic/?months=2&mode=normal&seed=42&graph=simulation&play=day) to watch the simulation advance without prompts. A run can end early if the clinic closes a day with negative cash.
- **Team & cash** shows shift assignments, energy, morale, reputation and outstanding payments. Patient records persist across repeat visits. In **Emergency nights**, advance a day to see the previous night's patients in **Ward** before discharge. In a hospital run, the final invoice includes the actual number of nights in care. The four beds are shared by surgical and emergency admissions. Select a bed for details.
- In **Inspector**, **IT database** maps the current RDF triples. **Simulation** accumulates the people, patients, rooms, events, decisions, bookings and dates behind them. **Both** stacks the two graphs. **Rooms** shows the current assignments and inpatients. Switching graphs keeps the same simulation time. Both graphs cover the entire run up to the selected event.
- Zoom with the mouse wheel over either graph, drag to pan, hover to see the last activity and click to inspect connections. The node gradient fades from gold to blue over seven simulated days. Gray indicates no recorded activity. Toggle **Node activity** to color nodes by group. The database tracks changes to triple subjects and objects, excluding the sequence counter. The simulation tracks participation in events.
- Monday’s booking call reserves a slot. A second call removes the old time and adds a replacement. Friday cancellations release the slot. The **Booking calls and changes** query retains both calls. Compare adjacent events in **History** for the exact deletions. A booking added and removed within a single run leaves no net deletion against the base.
- Sundays and [Canton Zurich public holidays](https://www.zh.ch/de/wirtschaft-arbeit/arbeitsbedingungen/arbeitsssicherheit-gesundheitsschutz/arbeits-ruhezeiten/feiertage.html) have on-call staffing, emergency visits and inpatient care. The simulated bank processes transfers on weekdays outside these holidays. In the two-month run, 1 August is Swiss National Day.
- **History** compares the net additions and removals between two event numbers and samples up to 24 of each. **Inspect B** opens a read-only replay with its own graph views, queries and downloads. **Return to live** refreshes the saved state. The developer log keeps all committed events, newest first.
- Scenarios model normal operations, frequent incidents, heavy night intake, a cash crisis, outbreak demand, referrals between two locations, a stress workload and a sandbox with more frequent decisions. The two locations share one graph. These are synthetic workloads.
- The calendar base is generated in-browser from the scenario, duration and seed. Its content hash isolates each save per storage engine. Decisions and the event cursor are RDF facts. The simulator reconstructs the event history deterministically from the selected run and its committed choices. The query menu includes event provenance, management decisions and hospital stays. The clinical scenes use the same committed event sequence.
- Long jumps combine up to 400 events into a net update per commit. **Rebuild after each event** always commits and verifies each event individually, which can take much longer on extended runs.

Run `node tests/gate/clinic-calendar.mjs` for calendar consistency checks and the browser gate for the interactive workflow.

## Hospital model

The hospital is the default for month-long runs. To reopen a save from before specimen tracking, select **Hospital v2** or **Legacy calendar** with the original duration, scenario, seed and storage engine. The [classic week](http://127.0.0.1:8000/clinic/) remains a fixed benchmark. Each model uses a separate base graph.

The hospital schedules arrivals, examinations, results, room turnover and callbacks on one clock. Urgent cases move ahead of routine bookings. Waiting patients can be rebooked or referred if a room, vet or nurse is unavailable. Missed bookings can go to the standby list. The scheduler takes staff skills, absences, workload and available equipment into account. The night team handles emergencies and inpatient rounds.

Patient profiles track age, household changes and health between visits. A stay can lead to a complication, another overnight review, discharge or death. **Team & cash** summarizes the run so far. The **Event causes** query and event inspector connect actions to earlier events. Try **Queues and workload**, **Lab results**, **Expiry and stock**, **Invoice breakdown** and **Insurance claims** in the SPARQL menu.

Supplies are taken from the earliest expiring usable batch. Deliveries, expired stock, claims, collections, write-offs, payroll and rent affect the ledger. Depreciation is recorded separately from cash. All prices, the 8% tax, outcomes, time limits and probabilities are fictional workload assumptions. The model has no clinical or financial calibration.

### Laboratory and pharmacy

Open a new hospital run and advance several days. In **Files & queries**, try these snapshot queries.

- **Lab sample timeline** shows the barcode, patient, specimen, collector and times of collection, receipt and analysis. Each lab request points to its sample. A result appears only after analysis.
- **Medicine purchases** shows supplier, order date, quantity, price, cost, delivery status and lot. Receipt increases stock and charges the clinic once. A delayed order has no lot until it arrives.
- **Medicine lots used** follows a visit to the exact batch and, where available, the corresponding purchase. Opening stock predates this run.

The clinic uses simulated same-day laboratory times and fictional procurement data. Older hospital saves retain their original sequence and queries.

## SHACL validation

Open **SHACL** in Rete Dev on a live or historical event. Search the 60 shapes by name or predicate, or filter by record type. Expand a rule to see its Turtle definition. **Validate snapshot** rebuilds the base plus the current delta in memory, then runs Rete's SHACL validator. The displayed time covers validation only. Expand **View all SHACL Core shapes** or use **Download .ttl** to inspect the Turtle rules. Snapshot validation leaves the saved run unchanged.

The operating limits in [limits.mjs](limits.mjs) allow four beds, one intensive care patient, twelve waiting patients and 600 minutes of assigned work per vet per day. SHACL checks integer ranges, stock and lot balances, allowed visit states, patient and vet links, invoice balances and unique use of beds, rooms, vets and nurses. Each resource can serve at most one active visit, and each visit can use at most one resource of each kind.

Checks cover patient and booking records, intake priorities, shift contracts, invoice line items, insurance claims and supplier deliveries. Sample times must be in order. The sample and lab request must identify the same visit and patient. An issued medicine and a purchased product must each match their respective lot. The clinic test suite additionally checks cash reconciliation and unit-price arithmetic.

During hospital playback the scheduler prevents conflicts and SHACL checks the proposed changes before persistence. For speed, the validator projects changed records and simultaneous assignments into a temporary graph, with identifiers scoped to each event. A negative stock count or overlapping assignment still fails if the next event corrects it. A failed check stops the batch before writing. Historical graph validation checks the complete selected snapshot. The classic week and legacy calendar support manual checks only.

## Walk through a classic week

The left pane contains the clinic. The right pane contains the developer tools. On narrow screens the tools appear below the clinic. All patients, owners, staff, procedures, prices and timings in the simulation are fictional.

1. Press **Play week** or **Step**. The timeline uses two-hour bins. Faint segments show the planned workload. Completed events fill in by category. Select a weekday to jump the lists to that day. **Advance** commits intervening events.
2. Use **Building** to keep the cutaway in view. Click the pixel scene to enlarge it. At 1× and 2× the camera travels between rooms. Fast playback skips camera moves. Reduced motion uses still frames.
3. The five lists scroll independently. **Visits** includes scheduled and newly registered patients. The other four columns divide the committed events into operations, inbox, payments and other work. Select an event to pause and replay it without writing to the graph. **Latest** returns to the newest scene for the selected day.
4. On Monday, Milo’s card fails and reception switches to paper during a computer outage. Over the week, follow Jo’s sick leave, Alex’s training, a contested dismissal, courier pickups, surgery recovery and an equipment alert. Week net includes purchases, laundry, payments and refunds. The outstanding CHF 45 is excluded from cash received.
5. In **Inspector**, the latest log row and its new graph edges are gold. Subgroups separate species, visit categories, payment types and operational work. Hover to trace links, drag to pan, zoom for detail and select a node or log row for triples. Arrow keys and Enter also work on the graph. The inspector shows incoming and outgoing edges, neighboring records and the last recorded event. Select a connection to follow it and use Back to return. The event log and the scene’s **Details** button open the color-coded update with changed values, linked records and individual timings when the event was saved separately.
6. In **Ontology**, use **All types** to explore the full clinic or **Connections** to follow arrows around one record type. Blue arrows point out and gold arrows point in. Solid lines have matching triples at the selected time. Dashed lines show other relationships the simulator supports. Select a predicate or an enumerated value to inspect the current triples. Use the wheel to zoom, drag to pan, or press the arrow keys and Enter. Home fits the canvas. The catalog covers all modes and infers record types from IDs. **Download .ttl** exports the catalog as Turtle, including English labels, definitions, suggested external references, and the possible record types and values for each property. The exported class IRIs use `urn:clover:type:`. Exporting leaves the simulation data unchanged.
7. Run the **SPARQL endpoint** names query after Bean arrives on Monday at 12:05. The base contributes 28 names and the delta one. Snapshot queries also cover outstanding invoices, equipment incidents and messages.
8. At Sunday close, 317 events have completed 35 visits. The 344 base triples, 1,920 net additions and 36 deletions give 2,228 triples. This version adds staff records to the base. Its new content hash starts a separate week in each store and leaves earlier saves untouched.

## Benchmark snapshot rebuilding

Enable **Rebuild after each event** to generate and verify a full file after every commit, including each intervening event when advancing to another day. Only the latest snapshot is kept in memory. Download it under **Files & queries**. The original base and the accumulated delta remain available throughout. The inspector shows the last rebuild time and the median since enabling the option, resetting or switching stores.

The **Graph size & latency** panel under **Benchmarks** plots live measurements against triple count or verified snapshot size in KiB. [Open the simulator with per-event measurements enabled](http://127.0.0.1:8000/clinic/?months=2&mode=normal&seed=42&measure=1#benchmarks). Each dot is a commit. Lines connect the medians of up to ten equal-width size groups. Batch updates appear in the commit log and CSV only. Without a rebuild the snapshot size, rebuild time and combined time are empty. Timings are saved separately in IndexedDB per base hash and storage engine. Reset clears the measurements for that run. If the timing database is unavailable, the log stays in memory for the current session.

**When to rebuild** compares four strategies on the selected storage engine. Select the first day, first week, first two weeks (on longer runs) or entire run. Each trial replays the same planned events, including any management decisions already saved. It starts a fresh session on an isolated benchmark copy, warms up once and clears the edits. Each event is committed individually. The first three schedules rebuild one snapshot after each event, at each day boundary, or at each week boundary. **Weekly files** partitions the current graph at each week boundary and regenerates changed files. Builds count checkpoints, and Files counts the final set of files. The benchmark measures partitioning, file generation and verification in memory. It excludes IndexedDB archive writes, downloads and SPARQL queries. A final partial interval is always consolidated. The rebuilt file is a verified snapshot of the original base plus its accumulated delta. Generating a snapshot preserves the working delta. Final triples are compared across all four trials. Select **Export comparison** for a CSV of the complete totals, counts, final sizes and elapsed times.

The **Total** column adds the measured save and rebuild times. **Elapsed** also includes loop and progress updates. Setup, warm-up, comparison and cleanup are outside both measurements. The test can take several minutes on longer runs. Use **Stop test** to end after the current operation. Keep the tab active and minimize other workloads for cleaner comparisons.

**Visit workload** measures both storage engines on isolated copies, regardless of the live toggle. Each store processes the same 15 Monday events following a warm-up cycle. The bars share a time scale and show the median of each metric. Commit time includes worker messaging, update planning and persistence. Query time measures the separate status read. Rebuilding reads the net changes, merges them into the base, encodes a new file and verifies all its triples. The combined metric is the median of the paired commit and rebuild times, excluding the status query. Device load affects all measurements.

## Local edits and the two export formats

The classic week’s immutable `clover.rete` contains 28 existing patients, 25 scheduled visits, staffing and inventory. Rete WASM plans each
update and the JS client persists only edits, keyed by the base content hash. SQLite WASM
uses OPFS in a dedicated worker. IndexedDB uses the same Rete API. If the default SQLite
session cannot open, the demo opens the IndexedDB week automatically with a notice.
Browser storage is per origin and may be cleared by the browser or user.

**Rebuild .rete** streams the base triples with `dump({raw:true})`, removes the deleted
triples, adds the net insertions and calls `build` on the resulting RDF. It reopens the
new file and checks every fact before enabling download. See [graph.mjs](graph.mjs).

**Download delta** builds an independent, queryable Rete file. This demo reserves two
named graphs because its clinic data lives only in the default graph.

| Graph | Contents |
| --- | --- |
| Default | Net additions |
| `urn:clover:removed` | Tombstones for original triples that were removed |
| `urn:clover:meta` | The original file's Rete content hash |

This convention is specific to the demo. Federation merges per-source results without
cross-file joins or automatic subtraction. Use the rebuilt snapshot to query current status.
For append-only patient names, the two files can be queried directly with the JS package.

```js
import { readFile } from "node:fs/promises"
import { federate } from "rete-graph"
const files = await Promise.all(["clover.rete", "clover-delta.rete"].map(path => readFile(path)))
const { result } = await federate(files, "SELECT ?name WHERE { ?pet <urn:clover:name> ?name }")
console.log(result.map(row => row.name.value))
```

## One file per week

Open **Files & queries** in a multi-week run. Turn on **Save at each week-end** to archive the files at each Sunday close and at the end of a partial final week. **Build weekly files** saves the current set immediately. Click any file to download it. The archive uses IndexedDB, keyed by the base hash and the selected live store. Reset clears the archive for that run. Building while inspecting history produces a temporary preview.

Each subject belongs to its first recorded week. Seed subjects belong to week 1. A payment in week 3 can change the balance of a week 1 invoice, so a later build refreshes that earlier file. Download a complete set from the same checkpoint. These files together contain the current graph, including audit records. They are neither cumulative snapshots nor immutable weekly change logs.

**Query all weeks** includes the partial week and refreshes stale files in memory. The weekly presets run a federated visit list, visit count or invoice query. The result line reports each file's contribution before merging. A query can join properties on the same subject. For joins across weeks, such as matching visits to a patient's name, use the full snapshot. When using the JavaScript client, pass all weekly files to `federate` with `{ disjoint: true }` for COUNT or SUM. Do not include the original base or the delta in that set.

## Browser endpoint

While the simulator is open, the clinic-scoped service worker handles requests made **from
that tab** to `./sparql`. GET accepts a `query` parameter. POST accepts SPARQL text or a form
field named `query`. SELECT and ASK run against the base and delta and return SPARQL Results
JSON. Try this in the top-level developer console.

```js
const query = "SELECT ?name WHERE { ?pet <urn:clover:name> ?name }"
const response = await fetch("./sparql?query=" + encodeURIComponent(query))
console.log(await response.json())
```

For weekly federation, send the same request to `./sparql?source=weekly&query=…` or POST to `./sparql?source=weekly`. The `X-Clover-Weeks` response header contains an array of contribution counts in week order.

Other computers and command-line clients cannot reach this tab-local route. When a service
worker is unavailable the query panel runs federation directly. The snapshot preset always
runs on the rebuilt file.

## Maintenance

After building the JS client as described in [the package guide](../../clients/js/README.md),
run `node clients/js/build-clinic.mjs` from the repository root to regenerate the seed,
JS client and SQLite runtime. The app references the shared Pages engine in `../engine/`.
To test, install the Playwright dependencies in `tests/gate` and run `node clinic.mjs`
from that directory. Set `FULL_WEEK=1` to play all 317 events individually.
Run `node clinic-mobile.mjs` in the same directory for the guided tour and Chromium touch tests.

DM Sans is distributed under the [SIL Open Font License](font-LICENSE.txt).
The SQLite runtime carries its [own notices](sqlite-LICENSE.md).

### Clinic logo

The [pixel-art logo](blondie-logo.png) depicts Blondie.
