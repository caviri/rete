# Retelens, the browser extension

Retelens is a browser extension (tested in Chrome, Brave and Firefox; one source, two builds) that opens `.rete` graph files where they are hosted, instead of downloading them. It shows the file's Dataset Card, tables from its example queries, results as a table, cards or a graph, and a SPARQL console. It works on Hugging Face (datasets and storage buckets), GitHub and Zenodo inside the page, in each site's own look. Any other `.rete` URL opens in a standalone viewer with a Download button. User guide: [docs/chrome.md](../../docs/chrome.md).

The engine is `rete-graph` (`clients/js`) built from the same commit, so the extension always carries the engine of its release, as the Claude Desktop extension does.

## Install

Every release attaches `retelens-<version>.zip`, and `retelens.zip` under a fixed name: https://github.com/caviri/rete/releases/latest/download/retelens.zip. Unzip it, open `chrome://extensions` (`brave://extensions` in Brave), turn on Developer mode, choose **Load unpacked** and pick the unzipped folder.

Firefox: every release also attaches `retelens-firefox-<version>.zip`, and `retelens-firefox.zip` under a fixed name: https://github.com/caviri/rete/releases/latest/download/retelens-firefox.zip (`node clients/chrome/build.mjs --browser firefox --zip <file>` builds it; `build-firefox/` is the folder). Open `about:debugging`, choose **This Firefox**, **Load Temporary Add-on** and pick the zip. A temporary add-on goes when Firefox quits; a permanent install needs the add-on signed by addons.mozilla.org (not published yet). What differs from Chrome is under *Firefox* below.

## Build

In Docker, from the repository root (the dev image builds the wasm engine; the Playwright image has Node and Chromium):

```sh
docker compose run --rm -e RETE_SOURCE_REVISION=$(git rev-parse HEAD) dev bash clients/js/build-wasm.sh
docker run --rm --ipc=host -v "$PWD:/work" -w /work mcr.microsoft.com/playwright:v1.49.0-noble sh -c '
  npm --prefix clients/js ci && node clients/js/build.mjs &&
  npm --prefix clients/chrome ci && node clients/chrome/build.mjs --zip dist/retelens.zip &&
  xvfb-run -a node --test clients/chrome/test/*.test.mjs'
```

`build.mjs` writes `build/` (load that folder unpacked while developing):

- copies the sources listed in `RUNTIME`;
- stamps the workspace version from `Cargo.toml` into the manifest and the status line;
- bundles the graph view from `lib/graphkit/src` with esbuild, and writes the licence of every package in the bundle to `vendor/graphkit/`;
- copies the engine, `clients/js/dist/rete-graph.min.js`.

`--zip <file>` packs `build/` with sorted entries and a fixed date, so the same tree gives the same bytes.

`--browser firefox` builds the same sources into `build-firefox/` (see *Firefox*); the Chrome build is the same with or without it.

`test/smoke.test.mjs` loads `build/` into Chromium and serves `docs/plaza/data/linked-jazz.rete` from a local Range server. It checks the manifest, the first example query's answer, the engine version in the status line and the Graph view. It needs no network.

`test/rich.test.mjs` builds its fixtures in memory (`test/fixtures.mjs`: PNGs, a one-tile PMTiles archive, a IIIF v3 manifest, a page with JSON-LD, microdata and Open Graph) and checks the cells (images, IIIF, locator maps, Markdown from the column menu), the column statistics (a click on a bar filters), the cards and their focus view, the Map view over a basemap set as the popup does (its own archive, so no network), the PMTiles viewer,, a slow remote 15 MB file read by Range (live bytes, Stop and Esc, the card in the running box, the lightest example first, what each query cost) and *Read this page's data* end to end (reader, graph, download). Set `RETELENS_SHOTS=<dir>` to keep screenshots. Tiles embedded in a `.rete` (0x05 only) and the host pages are checked by hand: `geoadmin-tiles.rete` and `geoadmin.pmtiles` on data.graphplaza.com. The host pages themselves (Hugging Face, GitHub, Zenodo) change under us, so they are checked by hand before a release.

## Cells, cards and maps (from the playground)

`lib/cells.js` draws every value of a result, in the Table and the Cards alike, the way the playground learnt to:
images as thumbnails (Commons `Special:FilePath` and IIIF Image API URLs scaled by the server; a larger copy on hover
on fine pointers; a lightbox on click; an *Open image* link under each), IIIF manifests (Presentation v2 and v3) as a
paged thumbnail that opens a paged viewer with the manifest's metadata, WKT geometries as an offline locator map,
audio and video players, PDF and web links, opt-in Markdown and page previews (a sandboxed frame), numbers. The
column menu's *Show as* and the cards' *Fields* dialog force a type per variable (kept across queries by name).
Manifests and page previews load when their cell comes near the viewport. On a host page whose CSP refuses outside
images, an image is fetched from the content script and shown from a `blob:` URL; when that fails too (no CORS),
the explorer says so and offers the file in the extension's viewer.

`lib/views.js` builds the cards: the first image / IIIF / video field fills the top, a title from the first name-like
literal, then the fields label over value; a click opens the focus view (native horizontal scroll with snap; arrow
keys, Shift+wheel, drag).

`lib/maps.js` adds the Map view (a WKT column, or latitude + longitude columns; 2,000 rows), the map a geometry cell
opens, and PMTiles. Leaflet, protomaps-leaflet and pmtiles are bundled by `build.mjs` from `lib/mapkit/src` into
`lib/mapkit/mapkit.js` (300 kB) and injected like the graph view when a map is first opened. The basemap is an open
PMTiles archive (`basemapUrl` in `chrome.storage.local`, set in the popup). The default is OpenStreetMap as the
Protomaps basemap: `pmtiles extract https://build.protomaps.com/20261124.pmtiles … --maxzoom=12` (18 GB; z11 is
8.1 GB, z13 36 GB), at `https://data.graphplaza.com/osm-basemap/osm-basemap-z12-2026-11-24.pmtiles` and `rete/osm-basemap/` in the rete-public bucket, drawn with protomaps-leaflet's
light or dark flavour. Another archive in the Protomaps layout gets the same; any other vector archive a quiet style
derived from its tilestats (the coarsest polygon layer as land, finer ones as borders by zoom, named points
labelled), e.g. `data.graphplaza.com/geoadmin/geoadmin.pmtiles`. No raster service: from an extension page
Carto answers "API key required" and tile.openstreetmap.org "Access blocked" (measured 2026-11-24).

`lib/stats.js` puts column statistics under each table header, as Hugging Face's viewer does: a histogram (numbers,
dates, string lengths; at most 12 bins with nice steps, min and max under it), one bar per value for columns with at
most 12 distinct values, namespaces for IRI columns, % empty. Hover a bar for its range and count; a click sets the
column's filter to exactly the rows of that bar (the bin's smallest and largest value, the value, or the namespace)
and a second click clears it. Computed on the model's rows (every row up to 10,000) or the page before they load.
A `.pmtiles` URL or file opens the PMTiles viewer (header, metadata, layers with their fields and colour, features
under a click). A PMTiles archive embedded in a `.rete` (`scripts/embed_tiles.py`, format 0x05 only) is found by
the worker (`tiles` op: kind 7 or an unknown kind, at least 16 KiB, PMTiles magic) and read through the engine
(`readRange` op, so the chunk cache and 429 handling apply); the Map view draws it under the result and draws the
features whose properties match a value of the result on top.

## Shared with the Claude extension and the file explorer

`lib/octicons.js`, `format.js`, `results.js`, `cells.js`, `stats.js`, `hints.js` and `maps.js` (with
`lib/mapkit/src`, `rl-common.css`, `rl-rich.css`) are also bundled into the graph view of the Claude Desktop extension
by `clients/mcpb/view-build.mjs`, and through it into the file explorer and the desktop app. They stay free of
`chrome.*` except where a host can answer first: `window.RetelensHost.loadMapKit()` starts the map library a page
carries, `RetelensHost.openLayer(url, name)` is what a *Map layer* button does, `window.RetelensTheme.tokens()` says
light or dark. `hints.js` sets `globalThis.RetelensHints`, so the extension's server reads hints in Node. A change here
runs the extension's tests too (`.github/workflows/mcpb-test.yml`).

## Several files: the chooser

`Explorer.start()` opens nothing when the session has more than one file and none is named (`file` in the URL): it
draws `renderChooser()`, the files with an **About** (the worker's `peekCard` op: `rete.open` on the file's URL on
a graph of its own, `card()` and the header's counts, then `free()`; the xhr shim passes reads of other URLs
through, so the open file is untouched) and an **Open** (`start(i)`). The README's default file (`hf.js`
`defaultFile`, `f.default`) comes first with its card shown. `viewer.html` takes several `src` (and `name`)
parameters, a set of files to choose from.

## The first impression of a big file

Opening a file is not only a query. Three things keep the first seconds light.

**The dataset at once.** `meta()` already carries the card and the header, so the running box shows, under its
progress line, a few lines from them: title, description (three lines at most), statements, size, licence, the
snapshot date, a link to the source and the five biggest classes of the card's profile. Nothing more is read for it.
It stays under the *Stopped* note too. All of it is text (card text is untrusted); the source is a link only when it is
http(s).

**The lightest example starts.** On a file over 5 MB with example queries, `firstQuery()` (`lib/costs.js`) picks the
example to run first. A query that ran to its end within 5 s last time starts again: its reads are saved (see *Read chunks and the cache*), so
it is quicker still, and the page shows what it showed. Otherwise the one that cost least when it was last run on this
file, else the one a guess from its text puts first (a LIMIT and nothing else is cheap; an ORDER BY or an aggregate over
everything is heavy; a query that was stopped counts as heavy). Among queries that look alike the earlier one wins. The list keeps the card's order and no
query is changed; the running box says which one it started with and why. A query named in the URL (`q`, a search or
filter state, `console`) or clicked is never replaced. A small file runs the first example, as before.

**What a query cost.** Every run is remembered per file (its URL and the content hash from `meta()`, so a new version
starts over) and per query text: time, bytes and requests read, rows, and whether it was stopped. The list shows it next
to the title ("1.7 s · 10 MB", "stopped after 8 s · 8.3 MB"), in the Examples panel and the Query list. A query that
runs for a second and is then replaced by another one, or by another file, is remembered as stopped. The store is one
list in `chrome.storage.local` (`retelens.costs`), 300 entries at most, least recently used out; it holds numbers and a
hash of the query, not the query. A second run of a query reads less when the file's chunks are cached, and that is
what is shown.

**Esc** stops the running query like the Stop button: when the running box is on screen and the focus is in Retelens
(on the extension's own page also when nothing has the focus). A host page's own controls and dialogs keep their Esc,
and so do ours (the Query list, the cell and column menus close first).

## Query hints, layers, the example

`lib/hints.js` reads a query's comments: the title (first line), a description (more plain lines), `# view:` (table,
cards, graph, map) and `# column ?var: Label — note`. Without a view line the view is guessed (WKT -> map,
CONSTRUCT/DESCRIBE -> graph, picture predicates -> cards, a starter query's `dimension`). The examples panel and the
query popover show the view and the explained columns as chips; selecting an example (or running a console query with a
view line) opens it in that view; the table, cards and map popups use the column labels and notes. The convention is
documented for card authors in docs/dataset-card-reference.md.

A column of `.pmtiles` URLs is drawn by the Map view as layers (raster via `pmtiles.leafletRasterLayer`, vector with
the generic style) between the basemap and the result, each with a switch; a cell shows a *Map layer* button that opens
the PMTiles viewer.

The default example is `https://huggingface.co/datasets/katospiegel/rete-graphs/resolve/main/antequera/antequera-2026-11-24.rete` (viewer start page, popup). On Hugging Face, `content/adapters/hf.js` puts first
the file named by the README's `configs` entry with `default: true` (the API's `cardData`). The example is built by
`data/antequera/build2.mjs` (outside this repository, like the catalog's pipelines): REDIAM WFS (RENPA, Red Natura
2000, humedales, senderos, equipamientos), Overpass, Wikidata, Copernicus GLO-30 with GDAL (relief tiles and zonal
elevation).

## Reading a page's data

On request only (context menu *Read this page's data*, the popup, the `read-page` command; `activeTab`), the service
worker injects `content/extract.js` into the tab. It returns the text of every JSON-LD block, the microdata items as
JSON-LD with absolute IRIs (WHATWG microdata values), the Open Graph / description meta tags and the canonical link.
The result goes to `chrome.storage.session` (the last 8 pages) and `viewer.html?page=<id>` opens next to the tab.

`lib/page-data.js` prepares the JSON-LD for `rete.build(..., "jsonld")` (the engine loads no remote context): the
schema.org context becomes its inline equivalent (the official context is `@vocab` `http://schema.org/` with no
coercions), `@base` is the page URL, blocks are parsed leniently (raw newlines, trailing commas), `{@context, @graph}`
wrappers are opened, other remote contexts are read as their namespace, and every repair is listed. The worker builds
one `.rete` from all of it (`buildJsonld`), or, when the engine refuses that, from the documents it accepts one by
one, and opens it from bytes (`openBytes`). The reader renders the JSON objects, not the graph (RDF keeps no order):
the main things first (named as `mainEntity`, else typed nodes nobody points to that are not site furniture, richest
first), ISO 8601 durations and dates, ratings, prices, quantities, addresses as one line, lists of strings and of
steps in order, long lists folded. Starter queries: things on the page, every statement, pictures, links.

## What it does on Hugging Face

The UI is built as DOM in the HF page with HF's own Tailwind classes, so fonts, colours and dark mode are HF's.

- **Dataset home** (repo has `.rete` files): "Dataset Viewer" box in place of "not available", a Data Studio tab, chips (Formats, Size, License, Tags), a card block in the right column, a README-style summary of the embedded card.
- **`/datasets/<id>/viewer`**: full-width Data Studio under HF's header, with a back button, Graph/Query pills (`?file=&q=&view=`), search, Table | Cards | Graph, pager, side panel (Examples, Console, Schema, Card).
- **Tree / blob**: "Open in viewer" links; blob pages get the viewer box.
- **Buckets**: file pages get the box and a Data Studio switch (`?studio=1`, same URL, back/forward work); folder pages get "Open in viewer" links, and a folder holding exactly one `.rete` gets the card summary.
- Datasets without `.rete` files, and datasets where HF's own viewer works, are left alone.

`viewer.html?src=<url>` is the same studio as a normal extension page (popup, other hosts), styled by `shim.css`.

## What it does on Zenodo

InvenioRDM on Semantic UI, so the markup is Zenodo's own (`ui compact mini button`, `ui accordion panel`, `ui definition table`). Light only.

- **Record page with `.rete` files:** a Preview button (eye icon) before Download on each `.rete` row; an accordion panel right after the "Files" heading, open by default, with the shared viewer in it (`?preview_file=<name>` is kept like Zenodo does). Its Data Studio button goes full width under Zenodo's header (`?studio=1`, back control, breadcrumb).
- **Sidebar "Graph card"** after Rights, and a header label `rete 0x07 · 119.9 M statements`. Attribution merges the file's card with the record metadata in `#recordVersions[data-record]` (creators with ORCID, DOI, concept DOI, version, date, licence; Zenodo ids and SPDX ids are normalised). Where the two disagree both are shown, labelled "from the file's card" / "from Zenodo".
- Files are read through `/records/<id>/files/<name>?download=1`, which needs the `zenodo.org` host permission (the API URL does not expose `Content-Range`). Zenodo's CSP does not block the hidden engine iframe.
- The concept record (`/records/<concept>`) redirects to the latest version on Zenodo's side.

## Read chunks and the cache

Zenodo limits requests (about 133 per window, Range reads count). The engine worker installs a shim over `XMLHttpRequest` (`rete-xhr-shim.js`): for hosts with a chunk policy it answers the engine's synchronous Range reads from large aligned chunks (a RAM LRU of 256 MiB, one real request per run of missing chunks) and passes everything else through. A 429 is waited out (`Retry-After`, up to 3 retries) with a note in the status line. Chunks are also kept in IndexedDB (`rete-cache.js`, 1 GiB cap, LRU, keyed by URL + size + ETag + chunk; validated against the first response), so a second visit costs one request. The popup's Advanced section sets the chunk size per host (Auto / 1 / 4 / 8 / 16 MiB) and clears the cache. Default: 1 MiB on zenodo.org, Auto (the engine's own 128/256/512 KiB blocks) elsewhere. On `wikidata.rete` (1.56 GB) a cold open with 1 MiB chunks took 8 requests, a second visit 1.

With Auto (the default on Hugging Face and everywhere else) reads still pass straight through, but each range the engine read is now kept exactly as read, in RAM and in the same IndexedDB (key: the URL you opened without its query, the file's length and its ETag; never the signed CDN link). A later read that falls inside kept bytes is answered from them and is not a request; the status line says how much came "from the saved copy". A changed file has another length or ETag, so it finds nothing, and a kept range at offset 0 must also match the first bytes the probe just read. Same 1 GiB cap and LRU as the chunks; Clear cache empties both. Ranges are written when a call ends, before the worker takes the next one (a running query blocks the worker, and a write left open across it would keep the light worker, which reads the same store, waiting), so a query that is stopped saves nothing. Files of 2 MB or less are fetched whole and not kept. On `dblp.rete` (2.2 GB, Hugging Face) the first result took 20 to 50 s with 341 requests / 47 MB (the network varies); the second visit 1.1 s with 1 request, the same 47 MB served from the saved copy.

## Turning the viewer off

Right-click a page on huggingface.co, github.com or zenodo.org: "rete viewer" has "Turn off on this page", "... this dataset / bucket / repository / record" and "... this site", and "Turn on again" for the ones that are off. The popup shows the same three switches and lists what is off. It is live: everything the adapters changed is reverted (`content/main.js` registry: `ctx.track/hide/replace/on/observe/every`), the engine iframe is removed, turning it on again mounts afresh. Rules are plain strings in `chrome.storage.local` (`offRules`). "Preview with rete" on links keeps working.

## The .rete link scanner

Besides each adapter's precise hooks, `content/scanner.js` finds `.rete` links and filenames in text (README tables, file lists) and adds a small native-looking Preview next to them. On websites the user granted ("every website" or a host in the viewer's permission prompt) the same scanner is registered as a dynamic content script (`content/scan-any.js`) with a neutral badge in a closed shadow root.

## Firefox

One source, two builds. `node build.mjs --browser firefox` writes `build-firefox/`: the same files as `build/`, with a manifest for Firefox and the engine's wasm as a file of its own. Everything the Chrome build does works in it, except where a line below says otherwise. Each point was checked against MDN's browser-compat data (`@mdn/browser-compat-data`) and then by the suite in `test/firefox/`.

What differs, and what was done about it:

- **Event page, not a service worker.** Firefox MV3 has no `background.service_worker`; the manifest says `background.scripts: ["background.js"]` and the same file runs as an event page. It uses nothing only a service worker has (`self.registration`, `clients`, `importScripts`), registers every listener at the top level, so each event wakes it, and keeps its state in `chrome.storage`. `chrome.runtime.getBackgroundPage()` gives the page to a test.
- **Add-on settings.** `browser_specific_settings.gecko` holds `id` (`hi@h4ck1ng.science`, permanent once the add-on is on addons.mozilla.org), `strict_min_version` `140.0` and `data_collection_permissions: {required: ["none"]}` (Retelens collects nothing). 140 is the oldest Firefox that has all of it: `data_collection_permissions` needs 140, `optional_host_permissions` 128, `declarativeNetRequest` 113, `storage.session` 115, `web_accessible_resources` with `matches` 109, the `action` menu context 109, `scripting.registerContentScripts` 102. `version_name` is not read by Firefox and is dropped. addons-linter warns that Firefox for Android 140 predates the data-collection key (Android has it from 142); nothing here is built or tested for Android.
- **The engine's wasm is a file.** The single-file engine (`rete-graph.min.js`, 8.6 MB with the wasm as base64 text) is over the 5 MB addons-linter parses, which is an error and would stop an upload. The Firefox build takes the same file, checks that its embedded wasm is byte for byte `dist/rete_wasm_bg.wasm`, and replaces the embedded text with the URL of `vendor/rete_wasm_bg.wasm`, which `rete.init()` fetches. It stays the same engine; the worker's code is unchanged.
- **No `downloads.onDeterminingFilename`.** Chrome holds a download in "determining filename" while Retelens decides, then cancels it. Firefox has no such event, so Retelens cancels a `.rete` download as soon as `downloads.onCreated` reports it, deletes what was written (`removeFile`), erases it from the list and opens the viewer. The downloads panel can flash first. The redirect rules (below) catch the usual links before any download starts. The code feature-detects the event, so Chrome is unchanged.
- **Redirect rules work as in Chrome.** `declarativeNetRequest` dynamic rules with `regexFilter`, `regexSubstitution` to the viewer's `moz-extension://` URL, the `allow` rule for `download=1` and `declarativeNetRequestWithHostAccess` are all supported from Firefox 113. The viewer is reached from a web page's navigation because `viewer.html` is a web-accessible resource for the three hosts (Firefox needs it for a redirect from a page).
- **Host permissions are the user's.** In Firefox MV3 a site's access is a permission the user can take back (Add-ons Manager, Permissions). Installed (and loaded as a temporary add-on) in Firefox 161, the build was granted every `host_permissions` entry; if a user removes `huggingface.co`, the page integration stops there, and the standalone viewer, which needs only the file's host, keeps working. The optional "every website" and per-site prompts are `permissions.request`, asked from a click in the popup or the viewer, as in Chrome. The tests add `http://127.0.0.1/*` to a copy of the manifest, as the Chrome suite does.
- **`globalThis` is not `window` in a Firefox content script.** `lib/hints.js` published `RetelensHints` on `globalThis`, which every other library read as `window.RetelensHints`: the explorer failed on a Hugging Face page in Firefox ("window.RetelensHints is undefined"). It is published on `window` now (on `globalThis` in Node, where clients/mcpb reads it); in Chrome both are the same object.
- **Match patterns have no port** (`tabs.query({url})`), and Firefox gives `tab.url` only with a host permission; the code never filtered by port.
- **IndexedDB commits later.** The saved ranges are written after the reply; a tab closed in the first moments after a first result can lose the last of them (Chrome commits sooner). A second visit then reads a bit more.
- **Page policies.** GitHub's `frame-src`/`child-src` do not name `moz-extension:`; Firefox lets the extension's hidden `engine.html` frame load all the same (checked on github.com and zenodo.org with the real pages, and in the suite under a policy of GitHub's kind), and its workers run.
- **Not exercised.** The right-click menus and the keyboard shortcut cannot be clicked from automation (as in Chrome); what they call (`retelensReadPage`, the off rules) is. The Long Tasks API does not exist in Firefox, so the live check's "no long main-thread task" line says 0 there and proves nothing.

Tests: the suite passes on Firefox 161 (stable) and on 140.17 ESR, the minimum. `test/firefox/firefox.test.mjs` (`harness.mjs`, `host-probe.js`) runs stock Firefox with Puppeteer over WebDriver BiDi, the build installed with `browser.installExtension` (what *Load Temporary Add-on* does; Firefox 138 or later). Playwright cannot load a Firefox add-on, and Puppeteer's page API reads like Playwright's, so the Chrome suite's fixtures and helpers carry over (`test/fixtures.mjs` is shared; the fixture server is rebuilt in the harness). BiDi cannot navigate to a `moz-extension://` URL, so a test opens the viewer from a page of the fixture server, as a web page does; evaluating in an extension page needs `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` (the harness sets it); and Firefox 140 lists a tab the extension opened as `about:blank`, so the harness asks the page for its address. A test content script on `http://127.0.0.1` stands in for a host adapter: it loads the libraries a host page gets, makes the hidden engine frame, and reports. In Docker, from the repository root:

```sh
docker run --rm --init --ipc=host -v "$PWD:/work" -w /work/clients/chrome -e PUPPETEER_CACHE_DIR=/work/.ff mcr.microsoft.com/playwright:v1.49.0-noble sh -c '
  apt-get update -qq && apt-get install -y -qq xz-utils >/dev/null &&
  npm ci --no-audit --no-fund && npx @puppeteer/browsers install firefox@stable --path /work/.ff &&
  node build.mjs --browser firefox && node --test --test-timeout=300000 test/firefox/*.test.mjs'
```

(`FIREFOX_BIN=<path>` picks another Firefox; `FF_HEADFUL=1` shows the window under `xvfb-run`.) CI runs it on Firefox stable and on 140.17.0 ESR (the minimum), in `chrome-test.yml` and before a release packs the zip. It checks the manifest and the event page, the table and a console query, the slow remote file (live bytes, Stop, first rows streamed), the second open from the saved ranges, the light worker answering Schema and About during a query, the engine frame on a host page (also under a strict page policy), the redirect rule, the downloads net, the Download button, the scanner registered for an allowed site, and *Read this page's data*. `npx web-ext lint -s build-firefox` has no errors; its warnings are the innerHTML assignments of static icon templates and of Leaflet, the `Function` constructor in cytoscape's bundle, the absent `onDeterminingFilename` (feature-detected) and the Android line above.

## Architecture

```
manifest.json             MV3; wasm allowed in extension pages; "scripting" to inject graphkit on demand
build.mjs                 copies the sources to build/ (Chrome) or, with --browser firefox, to build-firefox/ (event page, gecko settings, wasm as a file)
test/                     Chrome suite (Playwright); test/firefox/ the Firefox suite (Puppeteer over WebDriver BiDi)
engine.html, engine-frame.js   hidden extension iframe, ONE per host page: owns the Worker, takes the first MessagePort
rete-worker.js            classic Worker: owns the rete-graph Graph (sync XHR range reads only work in a worker)
lib/engine.js             promise client over a Worker or a MessagePort
lib/format.js             DOM builder (text nodes only), http(s)-only URLs, static icons, IRI shortening
lib/cells.js              one value as DOM: images, IIIF, WKT locator, media, links, Markdown, page preview; render types, hover zoom, dialogs
lib/views.js              Table and Cards views (sort/filter controls in the header), the card focus view and Fields dialog
lib/maps.js               Map view, geometry map, PMTiles viewer and layers (loads lib/mapkit/mapkit.js on first use)
lib/page-data.js          a page's structured data: JSON-LD preparation, the reader, starter queries (viewer only)
lib/mapkit/src/           Leaflet + protomaps-leaflet + pmtiles; build.mjs bundles it to lib/mapkit/mapkit.js
lib/rl-rich.css, rl-reader.css   styles of the cells, cards, dialogs and maps; of the reader (hand-written)
content/extract.js        injected on request: a page's JSON-LD, microdata and meta tags
lib/results.js, results-ui.js  search / per-column filters / sort model, filter bar, column menu, Cards facets, Add-as-FILTER
lib/graph-view.js         Graph view: rows -> GraphKit nodes/edges, expand through the shared engine, host tokens + skin
lib/theme.js              host colour/font tokens, theme-change watcher, class vocabulary of the page
lib/rl-common.css         thin themed scrollbars, search-hit marks
lib/card-sidebar.js       Dataset Card in HF's sidebar vocabulary
lib/explorer.js           Session (engine + files) and Explorer (pills, search, view switch, pager, side panel)
content/main.js           picks the adapter, creates the engine iframe once
content/adapters/hf.js    all HF page logic (github.js, zenodo.js the same for their hosts)
content/scanner.js        .rete link / filename scanner shared by the adapters; scan-any.js = the same on granted sites
rete-xhr-shim.js, rete-cache.js   engine worker: chunked Range reads, saved ranges, 429 backoff, IndexedDB cache
content/retelens.css      GENERATED: only the Tailwind classes HF's stylesheet lacks, scoped under [data-retelens]
shim.css                  GENERATED: the class vocabulary for the standalone viewer, with bundled fonts
tools/                    Tailwind config + CSS build scripts (Docker); scope.mjs prefixes selectors; icon.svg
vendor/                   Octicons licence; the build adds rete-graph.min.js and vendor/graphkit/*.LICENSE
lib/graphkit/src/         the graph view (cytoscape + layouts); build.mjs bundles it to lib/graphkit/graphkit.js
store/                    Chrome Web Store listing text and promo tile source
fonts/                    Source Sans 3 and IBM Plex Mono (OFL, licenses included)
```

The engine: rete-graph's lazy remote open uses synchronous XHR, allowed only in a Worker. The content script cannot start an extension Worker from the HF origin, so it adds a hidden `engine.html` iframe; the iframe starts the Worker and bridges it to the content script over one `MessageChannel` port (it accepts only the first port). All components on a page share that one engine. The HF `resolve/` URL answers 302 to a signed CDN URL; the worker resolves it once and re-resolves on 403.

The worker runs one op at a time. While an op reads, the XHR shim posts its progress (bytes and requests so far, at most every 120 ms, and the exact total before the reply); a sync read blocks the worker but not its `postMessage`, so the page sees the bytes arrive while the query runs. The viewer shows them in the box of the running query (with the time) and at the end of the status line. A sync read cannot be interrupted, so `Engine.restart()` ends the worker (the engine frame swaps it for a new one) and opens the file again: the box's **Stop** does that, and so does picking another query, a search or another file while the engine has been on something for 0.4 s. A fresh worker is ready in about 0.15 s and reopens a Hugging Face file in 0.4 to 1 s.

A SELECT shows its first rows while it runs: the worker asks the engine for them (`queryRows` with `onRows`, rete-graph's streamed rows) and posts the first 100, decoded, then the count (message -5). The viewer draws them under the running box once the query has run for 0.3 s (a faster one shows its result directly) and counts the rows found in the box's line; the result replaces them. After a Stop they stay, as what the query had found. A query with an aggregate or `ORDER BY` has no row before its end, so it shows none early.

A second, light worker keeps small actions quick while a long query runs. When the main worker has been on a `run` (or a search, a page of rows, a tile read) for 0.4 s, the calls that need no result handle go to the light worker instead of waiting: `schema` (the Schema tab), `meta`, `examples`, `search` and `peekCard` (About in the file chooser). Rows of a result (`page`, `free`) stay on the main worker, which owns the handles. The light worker starts on the first such call, opens the file the main worker has open (`peekCard` needs no file), and uses a 128 MiB engine cache instead of the default 1 GiB (`rete.wasm.set_memory_budget_mb`, set by the worker when its name is `retelens-light`). It lives until another file is opened or the page closes. Stop reopens the same file and leaves it running; on a host page the engine frame owns it, and calls for it carry `lane: "light"` on the same port. Its live progress and notices are dropped, so the running box keeps showing the query's own reads. `Engine.busy()` and `preempt` look at the main worker only. Measured on dblp (2.2 GB) on Hugging Face: the light worker costs about 35 MB of renderer memory when idle (2 MB of wasm heap) and its open reads 196 kB in 2 requests (3 with the probe), 0.5 s; the main worker after a heavy query holds 40 MB of wasm heap and about 50 MB more.

Security rules: card fields, IRIs, literals and query results are untrusted and HF pages have no CSP. They only enter the DOM through text nodes; links and thumbnails must be `http(s)` (`rel="noopener noreferrer"`, thumbnails `loading="lazy" referrerpolicy="no-referrer"`); cytoscape labels are plain text; `innerHTML` is used only for static icon templates. IRIs are validated before they are put into an Expand query.

Regenerate CSS: `docker run --rm --memory 4g -v "$PWD/clients/chrome:/ext" node:22 sh /ext/tools/build-css.sh` (and `build-zenodo-css.sh`). The generated CSS is committed.

## Known limits

- Reads the formats its engine reads (0x05 to 0x08). Older files show an error naming the format.
- Graph view is GraphKit (lib/graphkit): at most 1,500 nodes / 3,000 edges per result. graphkit.js (1.4 MB) is injected into the page when a Graph view is first opened (as a manifest content script it made Chrome refuse to load the extension); Chrome refuses an injected script that holds a Unicode noncharacter (a raw U+FFFF gives "It isn't UTF-8 encoded"). esbuild's `charset: "ascii"` escapes strings but not regex literals, so build.mjs checks every built script and fails on one.
- Reads are serial synchronous XHR. A running query is ended by restarting the worker (Stop, or moving on to another query or file), which costs reopening the file. The light worker answers the small calls meanwhile (above); another query, or the rows of the running one, still wait for it.
- Search, filters and sort are exact up to 10,000 rows (all rows are fetched in batches: in the background for a file in memory or on disk, and for a remote file's result of up to 500 rows; a bigger remote result loads its rows when a search, filter, sort, the facets or a column menu needs them); above that they apply to the first 10,000 loaded rows and the bar says so, with "Add as FILTER to the query" writing the rewritten SPARQL into the console (never run for you). State is in the URL (`rq`, `rf`, `rs`).
- A CONSTRUCT/DESCRIBE without a LIMIT over a file larger than 5 MB is not started by itself: a hint shows first, with a Run anyway button.
- The `/viewer` and bucket-studio takeovers edit inside HF's header island and re-apply on mutation; a markup change on HF may break them.
- Private or gated files are not supported (no auth is passed to the engine).
- Zenodo: no Zenodo-side preview or search integration beyond the record page; the Graph/Cards/Table views read the file lazily, so a cold first open of the 1.6 GB file is about 6 requests / 38 MB.
