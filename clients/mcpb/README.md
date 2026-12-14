# rete.mcpb — the rete engine as a Claude Desktop extension

A one-click [MCP Bundle](https://github.com/modelcontextprotocol/mcpb) that puts
the whole `.rete` engine — compiled to WebAssembly — on the user's machine, so
Claude can query knowledge graphs **locally and lazily**:

- **Your own graphs.** Grant a folder; every `.rete` in it becomes queryable
  with SPARQL 1.1. Files are read **byte range by byte range**, so a
  multi-gigabyte graph answers a selective query in megabytes and never has to
  be loaded into memory. No network involved.
- **The published catalogue.** 78 public graphs read the same lazy way over
  HTTP Range, with no server in between.
- **Building.** Turn Turtle/N-Triples into a real `.rete` file offline, then
  query it immediately.
- **Quality.** SHACL Core validation and OWL 2 QL reasoning, both lazy.

Every tool result carries `stats` — the bytes and requests actually read.

## Why this format fits MCPB unusually well

MCPB's own guidance warns that Python bundles "cannot portably bundle compiled
dependencies" and that binaries need a per-platform build. The rete engine is
Rust **already compiled to architecture-neutral wasm**, so this is a plain
`node` bundle — two JS files plus one `.wasm` — that runs unchanged on macOS,
Windows and Linux with the Node runtime Claude Desktop ships.

```
build/
  manifest.json
  icon.png
  server/
    index.mjs              1.3 MB   server + MCP SDK + rete-graph client, bundled
    worker.mjs             0.1 MB   the query worker (rete-graph client), bundled
    rete_wasm_bg.wasm      3.8 MB   the engine, loaded by each thread
    catalog.json           0.8 MB   published-dataset catalogue
```

No `node_modules` in the archive, no native modules, nothing to install.

## Tools

| Tool | What it does |
| --- | --- |
| `about` | The extension's version and build (commit, date), credits, how to cite rete, links (docs, playground, source, issues, releases), and the bundled open-source software with its licences |
| `list_datasets` | Local files + published catalogue, optionally filtered |
| `dataset_card` | The file's embedded self-description, and its `capabilities`: schema, name search, full-text search (2 small reads, any size) |
| `dataset_schema` | Classes and relations with counts, from the baked pyramid — or, in a file built without one, the lists its card carries |
| `example_queries` | Runnable SPARQL the dataset ships with |
| `gql_query` | A GQL read query (`MATCH … RETURN …`), translated to SPARQL on the query worker and answered like `sparql_query`; the answer carries the `sparql`. Labels, edge labels and properties are looked up in the graph by local name ([GQL](../../docs/gql.md)) |
| `sparql_query` | SELECT / ASK / CONSTRUCT / DESCRIBE, `reason=true` for OWL 2 QL, `union_default_graph=true` to match every named graph from a pattern outside `GRAPH`; waits up to 40 s, then answers with a `job_id` while the query keeps running. A FILTER type error (CONTAINS on an IRI, …) comes back as `warnings` plus a plain-language line |
| `start_query` | The same, without waiting: a `job_id` at once. Both take `partition_by`, which runs a long extraction in resumable chunks |
| `query_status` | Waits up to 45 s for a job; state, reads, bytes, elapsed; the first rows once done. No `job_id`: every job held |
| `query_result` | A finished job's rows by cursor (up to 1000 a page), or all of them to a `.csv` / `.tsv` / `.json` / `.jsonl` / `.nt` file in a granted folder (`save_as`; never overwrites) |
| `cancel_query` | Stops a job by terminating its worker |
| `find_entities` | Label-prefix + full-text search → entity IRIs; a graph with neither index answers at once, saying so and how to find the entity by SPARQL |
| `describe_entity` | Every statement about one IRI, both directions |
| `validate_shacl` | SHACL Core report; only the shapes' targets are read |
| `build_rete` | RDF text (Turtle, TriG, N-Triples, N-Quads) → a new `.rete` in a granted folder, offline; Turtle/TriG is read as RDF 1.2 by default, as `rete build` does; `quoted_triple_syntax: "rdf-star"` reads `<< s p o >>` as a quoted triple; `blobs` (`true` or a size in bytes) stores base64 files raw in a blob section, as `rete build --blobs` |
| `load_rdf` | RDF shared in the chat → a graph held in memory, `chat:<name>`, no folder needed; `append` adds a part, `path` reads a file in a granted folder (also a binary `.jelly` file), `save_as` keeps it as a `.rete`; `blobs` as for `build_rete`, kept for the parts appended after it |

Every `dataset` argument accepts a local file name or path, a catalogue key,
an `https://` URL to any published `.rete`, `chat:<name>`, or the sandbox
path of a file attached to the chat (below). Local files win a name clash.

`dataset_card` includes `signals.quoted_triples` — whether the graph holds quoted
triples and the surfaces `rete export` can write them in — measured from the
file's header, so it answers for every published file.

### Graph views

Where the client renders MCP Apps (Claude Desktop does), `graph_view` opens an
interactive view in the conversation; `graph_view_update` changes it and
`graph_view_state` reads what the user selected. Its page (`src/view/`) is
built into one self-contained HTML file — cytoscape, dagre and the 3D viewer
inlined, since the sandbox has no network — and fetches its elements with app-only tools, so
the data never passes through the model. It draws the graph three ways:

- **nodes** — a dot per entity (circles, or squares), in a force layout;
- **boxes** — a box per entity: its name on a band in its layer's colour, its
  type, then its properties a line each (a UML object diagram);
- **classes** — a box per `rdf:type` listing the properties its members carry
  and how many do, joined by the predicates between classes, counted (a UML
  class diagram). A class leads to its members.

Boxes and classes come laid out in layers (dagre, top down; what is not linked
is packed in rows underneath) with square connectors; lines can also be curved
or straight. `graph_view(dataset, schema: true)` draws a dataset's own schema —
its most frequent classes as boxes listing their literal properties with
counts, linked by their relations — from the schema pyramid, or the card's
lists in a file without one.

**Hive layout.** The layout menu also has **hive**: nodes sit on a few radial
axes, ordered along each by a measure, and each edge is a curve between two
axes, so two plots of the same graph can be compared. The axes come from the
nodes' classes (the five commonest, the rest sharing one); when the nodes have
no classes, from their role (sources, both, sinks), then their kind (resource,
literal, …), then thirds by number of links. **Axes** picks one of these, and
**Order** what runs along an axis, from the centre out: links (the default),
links in, links out or name. An edge between two nodes of one axis is an arc
beside it. It stays a graph: select, hover, pan and zoom work as in the other
layouts. `options.layout: "hive"`, `hive_axes`, `hive_order`; the arithmetic
is `src/view/hive.js`.

### Table, map and query hints

The rows are drawn by the same code as the [Retelens](../chrome) browser
extension: `clients/chrome/lib/` (cells, column statistics, hints, maps),
bundled into the page as it is.

- **Table.** Each value is drawn for what it is: a picture as a thumbnail, a
  IIIF manifest as its first page, a WKT geometry as a small map with its
  coordinates (a click opens it on a map), audio and video as players, a web
  address as a link. Under each column's name, a chart of its values, as
  Hugging Face's dataset viewer draws them: a histogram for numbers and dates,
  the values with their counts when there are few, the namespaces of IRIs, the
  lengths of text, and the share left empty. A click on a bar keeps the rows
  it counts (**Clear filters** undoes it); the column name sorts. The search
  box, the column filters and the sort apply to the table and to the map.
- **Map.** Offered when the rows have a WKT column, latitude and longitude
  columns, or `.pmtiles` addresses. The shapes are drawn over an open
  OpenStreetMap basemap read as PMTiles from `data.graphplaza.com`
  (Protomaps, zoom 0 to 12, light or dark with the view); a click on a shape
  shows its row. A column of `.pmtiles` addresses (a raster such as an
  elevation model, or vector tiles) is drawn under the shapes as layers, each
  with a switch. Leaflet, protomaps-leaflet and pmtiles ride in the page as
  text, like the 3D viewer, and start when a map is first shown; raster tiles
  are painted on a canvas, so a policy that refuses `blob:` images does not
  stop them.
- **Query hints.** A query's comment lines can say how to show it, and every
  SPARQL engine ignores them: `# view: map` (or `table`, `cards`,
  `graph`) opens that tab when Claude does not name one, and
  `# column ?km2: Area (km²) — of the polygon` names a column in the table
  and the cards, the note shown on hover.
  [Hints in example queries](../../docs/dataset-card-reference.md#hints-in-example-queries)
  has the convention; the example queries of the
  [Antequera graph](https://huggingface.co/datasets/katospiegel/rete-graphs)
  use it.

`options.view: "map"` opens the view on the map. The server sends the rows
with their terms typed (`table.terms`: IRI, literal, datatype, language), so
numbers, dates and geometries are known for what they are, and the query text
with them (`table.query`) for its hints.

### Cards

The **Cards** tab draws the rows of the table, one card per row, as the
playground's Cards output does: the fields stacked, in a masonry on a wide page
and in one column on a narrow one. A card is a row, so clicking one selects its
entity in the graph. **⚙ Fields** sets how each column is drawn, with the
playground's field types that make sense in an offline page: Auto, Text, Link,
Button, Image, IIIF, Map, Audio, Video, 3D, PDF (a link), Markdown, Map layer and
Number. Auto looks at the value only (a file extension, or a Commons
`Special:FilePath` address, never a dataset or a predicate): `.jpg` `.png`
`.svg` … is an image, a IIIF manifest address its pictures, a WKT geometry a
small map, a `.pmtiles` address a map layer (a button to the Map tab), `.mp3` …
audio, `.mp4` `.webm` … video, `.glb` `.gltf` a 3D model (drawn with
[`<model-viewer>`](https://modelviewer.dev), built into the page and started
the first time a model is shown), `.pdf` a link, another web address a link, the
rest text. IIIF, maps and Markdown are drawn by the Retelens cells; molecular
structures, PDF.js and page previews are not in the extension. `options.view: "cards"` and `options.card_fields`
(`{ "photo": "image" }`) let Claude open the view on cards and set the fields;
`graph_view_state` reports what the user set.

Cards are built from text, never from markup, and an address loads only if it
is `http(s)` (or a `data:image/…` for a picture); a value that is not an address
is text whatever type it is given. Media loads when its card nears the screen,
24 cards are drawn and **Show more** adds 48 at a time, up to 500, and at most
six 3D viewers are alive at once (each holds a WebGL context). Every media field
has an **Open … ↗** link under it, which opens through the host.

**What can load.** The page runs in a sandboxed frame whose content security
policy the host builds from what the extension declares in `_meta.ui.csp`; a
host enforces exactly those origins, so a site that is not declared cannot be
reached. The extension declares `resourceDomains` (pictures, audio, video) and
`connectDomains` (the fetch of a 3D model, a IIIF manifest, the basemap and
map layers, read by HTTP Range) for Wikimedia, graphplaza.com (the basemap),
Hugging Face (`*.hf.co` included, where its files redirect), archive.org and
GitHub user content (`MEDIA_DOMAINS` in `src/views.mjs`). A IIIF manifest or a
map layer on another site does not load in Claude; the cell says so and links
to it. `RETE_VIEW_MEDIA_DOMAINS` replaces the list for a build or a
server process (comma separated CSP origins, `https://*.example.org` for
subdomains, `https:` for any https site, `none` for no network at all); a 3D
model also needs the site to send CORS headers, and a Draco-compressed model
needs the decoder, which `<model-viewer>` fetches from gstatic.com. Where the
host says what it approved (`hostCapabilities.sandbox.csp`) the card does not
even ask a site outside it; where it says nothing the page tries, and a picture,
player or model that does not load is replaced by the reason and a link to the
file. The footer names the sites a host blocked. In the file explorer, which
hosts the page in a frame with no policy of its own, any `https` address loads
(subject to the site's own CORS for models).

A right-click on a node opens its menu — on a node of the selection, the
selection's: **Expand** (its links), **Compress** (take out what hangs only off
it; Expand brings it back), **Select neighbours**, **Search its name** in the
dataset, **Send to chat** (a message listing the nodes with their IRIs, types
and properties), **Select several…** (clicks add or remove, a drag draws a box;
a stray click on the background keeps the selection), **Aggregate** (draw
several nodes — or every node of a layer — as one, their links merged and
counted; **Ungroup** splits it), **Hide**, **Remove** (Delete does too) and
**Open in browser**. The background has its own (select several, select all,
show hidden, ungroup all, fit, lay out again). Removals and aggregates live on
the server (`graph_view_edit`, app-only), so `graph_view_state` reports them,
and `graph_view_update` can aggregate a type and ungroup too. The ◐ button
switches the view between Claude's theme, light and dark (`options.theme`).

What a view holds and how query results become its nodes and edges is
`src/view-model.mjs`, plain JavaScript shared with the
[rete file explorer](../../experiments/rete-file-explorer), which hosts the
same page itself and answers its tool calls from the file it has open.
rete-server serves the same page to its MCP clients, with a Python port of
`src/views.mjs` and the model (`clients/server/rete_server/views.py`).
`build-explorer.mjs` writes both copies: the explorer's (the page, and the
model with the MCP Apps host bridge) and rete-server's (the page); regenerate
them after changing `src/view/` or the model, as CI checks
(`node build-explorer.mjs --check`). Samples and expansions are
`SELECT … LIMIT` queries: the engine does not apply `LIMIT` to a `CONSTRUCT`, so
expanding a hub that way read every link it has.

### Version, credits and links

`build.mjs` stamps every build with its version (from the workspace
`Cargo.toml`), its commit (`RETE_BUILD_COMMIT`, CI's `GITHUB_SHA`, or git) and
date, and `RETE_BUILD_LABEL` for a build that is not a release. With them goes
who made it and how to cite it — read from `CITATION.cff` — the project's links,
and the open-source packages the bundle inlines, each with the version and
licence read from its own `package.json`. Claude reads the version in the
server's instructions and the rest from the `about` tool; the graph view shows
it in an About panel behind the version in its footer, whose links open
through the host.

### What each graph supports

Not every `.rete` carries every index. The largest published graphs are built
by the low-memory builder, which writes no schema and no label index for
names, and only files built with `--text-index` can be searched by word.
`src/capabilities.mjs` reads what a file has from its header and its card (two
small reads, cached per file version), before anything opens it. It reads both
header layouts: `0x05` (a section directory, most of the published catalogue
for now) and `0x06`–`0x08` (presence bits; the engine decodes the card):

- `dataset_card` reports it as `capabilities` and one plain `supports` line, and
  now reads the card itself that way: crossref's card used to cost the full
  open, 106 MB and 17 s.
- `dataset_schema` on a file without a pyramid answers from the class, class-link
  and predicate lists the card carries, marked `from: "card"`; with no card
  either, it says how to look at the data without reading all of it.
- `find_entities` runs only the searches the file can answer and names them
  (`searched`). With neither index it answers at once that nothing was searched
  and how to find the entity by SPARQL, rather than "nothing matched" after
  opening the graph for nothing. The graph view's search box does the same.
- `list_datasets` marks the published graphs built with a text index.

### Files shared in the chat

Claude Desktop does not hand chat attachments to an extension, and the path
the model sees for an upload (`/mnt/user-data/uploads/…`) is in Claude's own
sandbox, not on this machine. Every tool still takes that path:

- A file of that name in a granted folder, or one the user already opened in a
  graph view, is used.
- Otherwise the tool says how to get it here: `graph_view` with that path opens
  a view that asks the user to choose or drop the file. The view sends it to
  the server in 1 MB parts (`graph_view_upload`, app-only), so the bytes never
  pass through the conversation; it becomes `chat:<name>` (a `.rete` held as
  it is, up to 512 MB; RDF text built as below), the view shows what Claude
  asked for, and posts a message saying the file is open. Any view also has an
  **Open file…** button, and takes a file dropped on it.

RDF text can also travel as text: the model passes an attached or pasted RDF
file's text to `load_rdf`:

- It is built in-wasm into a graph held in memory, shared with the query
  workers (one `SharedArrayBuffer`, no copy per job), until the extension
  restarts. Nothing is written to disk unless `save_as` asks.
- The syntax comes from the file's extension (`.ttl`, `.nt`, `.nq`, `.trig`;
  otherwise Turtle). A file too long for one call goes in parts with
  `append: true`; each part is added to the text already held and the whole
  graph rebuilt, so the first part's prefixes carry over. A part that does not
  parse is refused and the graph keeps the parts before it. Up to 32 MB of
  text per graph.
- Reloading a name without `append` replaces the graph; the workers key it by
  a generation, so none answers from the old bytes.
- CSV, JSON, RDF/XML and JSON-LD are the model's to convert to Turtle first; a
  `.rete` is binary and comes through a graph view, a granted folder or a URL.

### Long queries: jobs

Claude gives up on a tool call after 60 s, and the engine's range reads are
synchronous: a query run on the server's own thread blocked every other call
until it finished, and one the client had abandoned could not be cancelled.
So every query runs on a worker thread (`src/worker.mjs`, scheduled by
`src/jobs.mjs`) as a job:

- A call answers well inside the limit: with the result, or with the
  `job_id` of a query that is still running and keeps running.
- Up to three jobs run at once, each worker with its own engine and caches;
  more wait in a queue. An idle worker is let go after ten minutes, a finished
  job's rows after fifty newer jobs have finished.
- Progress (reads, bytes) is counted while the query runs, through the
  engine's `reteProgress` / `reteReadMany` hooks into counters shared with
  the server.
- `cancel_query`, or the client cancelling a `sparql_query` call, terminates
  the worker mid-read. A `query_status` call that is cancelled only stops
  waiting.
- Workers key their open graphs by a stamp of the file (rebuild count, size,
  mtime), so a local file rebuilt under the same name is never answered from
  its old bytes.

The server's instructions tell the model what a query costs (one round trip
per scattered entity, so COUNT first), how to follow a job, and when and how
to split a large extraction with `partition_by`.

### Long extractions: `partition_by`

A job that runs for many minutes is lost when Claude Desktop restarts or the
query is cancelled. `partition_by: "?work"` on `sparql_query` / `start_query`
runs it as many short queries instead (`src/partition.mjs`), driving the
engine's split planner ([SPARQL docs](../../docs/sparql.md#partition)):

1. **Plan** (a worker step): the engine refuses a split that would change the
   answer, saying why, and writes the keys query — from the query's own
   `VALUES` list on the variable, else from the cheapest constant pattern on
   it (`keys_from`). It also returns the graph's content hash.
2. **Keys**: the variable's values, listed once (refused past 1,000,000, or
   when they are blank nodes). With `keys_job: "<job_id>"` they are instead the
   rows of an earlier job — its column named like the variable, or its only
   column — such as the works a query listed in another graph; the query then
   answers for those values only, and the model never copies them into it.
3. **Chunks**: the query with a chunk's keys seeded as `VALUES`, two at once
   (the third worker stays free for other queries). The first holds 25 keys;
   later ones are sized from the engine time of earlier ones to take about 15 s,
   up to 5,000. A chunk whose reads failed is sent again (twice); one that
   crashed its worker is halved.
4. **Merge**: chunks in key order, deduplicated when the plan says so, then
   the query's OFFSET/LIMIT. A LIMIT stops starting chunks once the finished
   ones hold enough rows.

Every finished chunk is written to disk, under
`<temp>/rete-mcpb/partitions/<hash of graph, query, variable, reason, keys_job's values>/`
(`RETE_MCPB_RUNS` moves it): `state.json`, `keys.json` and one
`c<start>-<end>.json` per chunk, each written aside and renamed. Sending the
same call again — after a cancel, a crash or a restart — resumes from them;
a checkpoint made on other bytes (a rebuilt local file, a republished URL:
the content hash differs) is discarded instead. A call identical to one still
running joins it rather than starting a second copy. Checkpoints untouched for
a week are deleted at startup. `query_status` reports the phase, keys and
chunks done, rows so far, the chunk size and how many keys were resumed.

## Install

**⬇ <https://github.com/caviri/rete/releases/latest/download/rete.mcpb>** —
the current build, always at that URL: it is an asset of whichever GitHub
release is Latest.

Every tagged release attaches the bundle twice, same bytes: `rete.mcpb` (what
that link serves) and the pinned `rete-<version>.mcpb`, for example
<https://github.com/caviri/rete/releases/download/v0.3.6/rete-0.3.6.mcpb>.
The release workflow builds it, runs the stdio suite against it, validates the
manifest, and publishes both names in `SHA256SUMS` with build provenance, so
you can verify before installing:

```sh
sha256sum --ignore-missing -c SHA256SUMS
gh attestation verify rete.mcpb --repo caviri/rete
```

Then double-click it, or drag it into Claude Desktop, or Settings → Extensions
→ Advanced settings → Install Extension…

At install time you pick the **Graph folders** to expose. Leaving it empty is
fine — the published catalogue still works, and the extension can read nothing
on disk.

### Sealed values and encrypted files

Three optional settings, next to the graph folders, open what is locked:

| Setting | What | Opens |
| --- | --- | --- |
| Seal key file | a file of seal keys, one per line (64 hex characters; `rete keygen --seal` writes one) | the sealed values of graphs built with `--seal-key` |
| Age identity file | an age identity file (`rete keygen --age`) | `.rete.age` files |
| Passphrase | the passphrase of a `.rete.age` made with one | the same |

Every graph the extension opens, on the server and in each query worker, is opened with them. A
`.rete.age` in a granted folder is listed and queried by its name like any other file, read by
range; one at an https URL works too. Without a key a sealed value is a `rete:sealed` term and an
encrypted file is refused with the reason (no identity, a wrong one, a failed MAC).

Claude Desktop hands the settings to the server as environment variables (`RETE_SEAL_KEY_FILE`,
`RETE_AGE_IDENTITY_FILE`, `RETE_AGE_PASSPHRASE`), not on its command line; by hand a variable may
name several files, separated like `RETE_GRAPH_DIRS`. The keys appear in no tool answer and no log:
the start-up line counts them and a bad setting is named by file and line, never by content, and
any message is scrubbed of them before it leaves the extension.

## Build it yourself

Needs Docker only (no host node):

```sh
./build.sh          # assemble build/ and pack rete.mcpb
./build.sh --test   # ... running the stdio suites first
```

CI runs the same suites (`test/smoke.test.mjs`, `test/jobs.test.mjs`,
`test/chat.test.mjs`, `test/partition.test.mjs`, `test/encryption.test.mjs`) on every
pull request that touches the extension, the JS client or the engine
(`.github/workflows/mcpb-test.yml`), on Node 22 and on the Node 18 floor, and
validates the manifest; the release job runs them again before packing.

The bundle's version is stamped from the workspace `Cargo.toml` at build time —
the extension *is* the engine, so it never carries a second version to keep in
sync (the `version` in `manifest.json` is an inert placeholder).

The bundle ships the JS client's `dist/`, so rebuild that first if the engine
changed:

```sh
docker compose run --rm --user root dev bash -c \
  'wasm-pack build crates/rete-wasm --target web --no-opt --out-dir /work/clients/js/vendor/pkg -- --features unicode-regex'
docker run --rm -v "$PWD":/w -w /w/clients/js node:22-slim node build.mjs
```

The catalogue is projected at build time from the playground's
`web/playground-src/catalog.js` — the source of truth — so a bundle can never
ship a listing that has drifted behind it. Datasets published as shards are
listed with their shard URLs and a note, since they are not one file.

## Publish it

There is no manual step: a `v*` tag publishes the bundle. The `Claude Desktop
extension` job of `.github/workflows/release.yml` packs
`rete-<version>.mcpb`, copies it to `rete.mcpb`, and the release job uploads
both, checksums them in `SHA256SUMS` and attests them. Once that release is
published as Latest, `releases/latest/download/rete.mcpb` serves it.

The bundle used to be uploaded by hand to R2 (`clients/mcpb/publish.sh`,
removed in 0.3.6). Those objects stay where they were, frozen at 0.3.5, so old
links keep working but no longer move:
`https://data.graphplaza.com/mcpb/rete.mcpb` (0.3.5) and the pinned
`https://data.graphplaza.com/mcpb/rete-<version>.mcpb` builds up to 0.3.5.

## Test

```sh
docker run --rm -v "$PWD/../..":/w -w /w/clients/mcpb node:22-slim \
  sh -c 'npm install --silent && node --test ./test/*.test.mjs'
```

The suite spawns the built server and speaks MCP over stdio exactly as Claude
Desktop does — covering a local graph, the sandbox refusal, an offline build,
SHACL, and a published graph over HTTP Range.

The graph view's browser tests (`test/view-ui.test.mjs`) are skipped unless
`RETE_UI_TEST=1`. They load the view in Chromium inside a sandboxed iframe
behind a small MCP Apps host, so they need the Playwright image;
`RETE_UI_SHOT=<file>.png` also saves screenshots, one per step:

```sh
docker run --rm --ipc=host -v "$PWD/../..":/w -w /w/clients/mcpb -e RETE_UI_TEST=1 \
  mcr.microsoft.com/playwright:v1.49.0-jammy \
  sh -c 'npm install --no-save --silent playwright@1.49.0 && node --test test/view-ui.test.mjs'
```

## Notes and limits

- **stdout is protocol.** Diagnostics go to stderr; nothing else may print.
- **Queries run off the server's thread.** The engine's range reads are
  synchronous (sync XHR semantics bridged over `worker_threads`), so every
  SPARQL query runs in a worker (see *Long queries: jobs*). The other tools —
  card, schema, examples, entity lookups, SHACL — are a few reads each and
  still run on the server's own thread.
- **Sandbox.** Local reads and writes are confined to the granted folders,
  compared on *real* paths so a symlink cannot escape.
- **`build_rete` is in-wasm**, therefore uncompressed — for very large datasets
  use the `rete build` CLI and drop the result into a granted folder.
