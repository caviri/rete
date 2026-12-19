# The playground

[Launch the playground](playground.html) to open a graph, run an example query,
and see both its answer and the bytes needed to get it. The rete engine runs
in your browser. Embedded datasets work offline; remote datasets and optional
online resources still need a connection.

## Choose a dataset {#pick-a-dataset}

The picker groups datasets by theme and shows a description, licence and size.
Each row also shows the file's format: `0x08`, `0x09` (needs a 0.9.0 reader), or
an older `0x05`–`0x07` in amber. See [Compatibility](compatibility.md).
Choose one whose example questions interest you. **Embedded** opens bytes
already in the page. **Lazy** reads a remote file as queries need it. **Cache**
downloads the whole file into IndexedDB for later local use; remove it under
**Settings > Whole-file caches**. A sharded dataset combines several files as
one logical graph, with queries fanning out across its shards.

<a id="what-it-looks-like"></a>
[![The playground with a SPARQL editor, fetched-byte counter and results table.](img/playground-sparql.png)](playground.html#dataset=opencitations-meta&load=lazy&ex=2)

<a id="card"></a>
Before querying an unfamiliar graph, open **Card** beside the source. The
[Dataset Card](dataset-cards.md) can tell you its title, licence, provenance,
counts, vocabulary and starter queries without reading the triple index.
**Use** loads a card query into the editor; these also appear beside catalog
examples. **JSON** lets you copy or download the card. The rendered view also
shows any separate build record. Older files may lack these fields.

To open your own file, use **+ Add source > Connect (lazy)** with a `.rete` URL.
Its host needs ranges and browser CORS; see [Hosting](hosting.md).

<a id="which-browser"></a>
Chromium uses concurrent reads by default. Firefox and Safari default to
sequential reads because their engines can trap in the concurrent reader;
large remote queries may therefore take longer. Settings can force concurrent
reads, with that risk. Mobile memory limits can prevent very large graphs
from opening. The optional local AI and semantic-search models need WebGPU.

## Run a question you can interpret {#write-a-query}

Click an example query, read its tip, then run it. Start with the default
**Whole index** strategy so you are querying full data. The table columns
correspond to the variables selected by the query. IRIs identify resources;
labels help you read them, and media-aware cells can show pictures, documents,
models or geometry.

Change one part of the query and run it again. **Find a term** browses classes
and predicates, searches entities by label, and inserts an IRI at the cursor.
A predicate's **values >** drill shows its distinct objects. **Labels** adds
human-readable chips. **SPARQL AI** can draft a query locally on your GPU;
check the draft and its results against the question you intended.

Two controls change the meaning of a query:

- **Reason** includes solutions entailed through supported OWL 2 QL query
  rewriting. See [Reasoning](reasoning.md#reasoning-by-query-rewriting-owl-2-ql).
- **All graphs** treats the default graph as the union of default and named
  graphs. It can help when all statements are in named graphs, but it is
  nonstandard and can add substantial reads. It does not apply to federated
  runs or live endpoints. See [Union default graph](sparql.md#union-default-graph).

<a id="output-views"></a>
Choose an **Output** that fits the selected columns:

| Output | Needs | Query shape |
| --- | --- | --- |
| **Table** | anything | any `SELECT`, `ASK`, or `CONSTRUCT` |
| **Cards** | anything | the same rows as Table, but **one card per row** with the fields stacked — media renders full-width, so it reads well on a phone; on a wide screen the cards flow as a **masonry**. The **⚙ Fields** button picks how each field renders (the same types as a table column's header dropdown). |
| **Graph** | edges to draw | a `CONSTRUCT { ?a ?p ?b } …`, or a `SELECT` with **≥ 2 variables** — 2 vars are read as `v1 → v2` ("related") edges; **3 vars** are read as (subject, predicate, object). A 1-variable `SELECT` has nothing to connect. |
| **Map** | a WKT geometry column | a `SELECT` that binds a variable to a `geo:wktLiteral` (e.g. `?w` via `geo:hasGeometry/geo:asWKT ?w`). `POINT` / `LINESTRING` / `POLYGON` / `MULTI*` all plot; the first **non-geometry** column becomes each feature's hover label. |
| **Time** | a year / date column | a `SELECT` that binds a variable to `xsd:gYear`, `xsd:date` / `xsd:dateTime`, or a plain **year integer** (e.g. `ex:year ?y`). The other selected column(s) become the items listed in each cell's tooltip. |
| **TTL / JSON-LD** | triples | a `CONSTRUCT` query — these serialise the constructed graph. A `SELECT` has no triples to serialise. |


Map and Time detect geometry and dates in the returned columns. Time buckets
years to fit the span and recognizes negative years as BCE. The Map plot can
work offline; a dataset with PMTiles can also offer **Tiles**. Use Whole index
or Split by community for individual geometry and dates: **Progressive** uses
summary data and returns approximate answers. See [GeoSPARQL](geosparql.md)
and [Media & SQL companions](media-companions.md) for examples and media types.

## Ask in SQL {#sql}

The **SQL** tab shows the open graph as tables, the way the
[DuckDB extension](duckdb.md) does. Each class is a table and each predicate a
column. A predicate with several values per subject is a LIST column. The
sidebar lists the tables, largest first; click one to query it.

A query reads the tables it names from the graph and loads them into
[DuckDB-Wasm](https://duckdb.org/docs/api/wasm/overview), which runs the SQL in
the page. DuckDB-Wasm loads from jsDelivr on the first run. **Rows per table**
sets how many subjects of each class are read: 10,000 at first for a graph in
memory, 1,000 for a remote file, where each table costs range requests. A
query that is only `SELECT … FROM` one table `LIMIT n` reads n rows of it. While
the tables are read, the file meter shows the step, the parts of the file
being fetched, and what was read of it so far (see
[below](#the-file-meter)). The result line shows the total.

The result streams in: the first rows show as soon as DuckDB sends them, and
more are drawn, 200 at a time, as you scroll the table. The page keeps the
first 100,000 rows and counts the rest. While a query runs, **Run SQL** becomes
**Stop**. A query DuckDB is still working on is cancelled. If DuckDB does not
answer within a second and a half, it is restarted, and the tables are read
again on the next run.

The extension's functions work here too, so a query moves between the page and
DuckDB:

| Function | Gives |
| --- | --- |
| `rete_tables()`, `rete_columns()` | the tables and their columns |
| `rete_table('name')` | one table; the class IRI works as the name |
| `rete_sparql('SELECT …')` | a SPARQL result as a table |
| `rete_triples(s := '…', p := '…', o := '…')` | the matching triples |

In the page they read the open graph, so a file argument, as in
`rete_table('graph.rete', 'person')`, is ignored. A `WHERE` filters the rows
read; it does not reach into the graph. Write the filter in SPARQL with
`rete_sparql` when the table is larger than the rows you can read.

## Ask in Cypher {#cypher}

The **Cypher** tab takes a small read-only subset of Cypher:
`MATCH … [WHERE …] RETURN … [LIMIT n]`. The playground translates it to
SPARQL and runs that through the same console, so the outputs, Cancel,
History and the cost line all work as they do for SPARQL.

Names come from the open dataset's schema. A label such as `Person` matches
a class, and a relationship or property such as `knows` or `name` matches a
predicate, by its local name or its label. The sidebar lists the names you
can use; click one to insert it. A name the schema does not have, or one
that fits two terms, is an error that says which names exist. Any IRI works
in backticks: ``(n:`http://xmlns.com/foaf/0.1/Person`)``.

The examples are built from the dataset's own classes and relations. Under
the editor you can see the SPARQL that each query becomes; **Open in SPARQL
console** carries it over so you can go on from there. A link to the tab
keeps the query: `#dataset=scholar&mode=cypher&cq=MATCH (n) RETURN n LIMIT 5`.

Writes, `OPTIONAL MATCH`, `WITH`, aggregations, `ORDER BY` and relationship
properties are not supported, and the error message says so. See
[Could it speak Cypher too?](compatibility.md#could-it-speak-cypher-too) for
the whole subset.

## Ask in GQL {#gql}

The **GQL** tab takes [GQL](gql.md) (ISO/IEC 39075) read queries: `MATCH … WHERE …
RETURN … ORDER BY … LIMIT`, with `OPTIONAL MATCH`, `LET`, `FILTER`, counts and
the other aggregates, repeated edges such as `->+` and `{1,3}`, and `UNION`. It
is the Cypher tab with more language: the query is translated to SPARQL in your
browser and runs through the same console, so the outputs, Cancel, History and
the cost line work as for SPARQL.

Names come from the dataset's schema and resolve exactly as they do in the
Cypher tab: a label is a class, an edge label or a property is a predicate,
matched by local name or label, ignoring case, and an unknown or ambiguous name
is an error that lists what the dataset has. Click a name under the editor to
insert it; any IRI works in backticks. The example chips are built from the
schema (the biggest class, a count, a property, the busiest relationship, the
most linked node, a reachability query, a two-step path), and each is
translated before it is offered. The SPARQL each query becomes is under the
editor, and **Open in SPARQL console** carries it over. A link keeps the query:
`#dataset=scholar&mode=gql&gq=MATCH (n) RETURN n LIMIT 5`.

Writes, path variables, `SHORTEST`, edge properties, `WITH`, `CASE` and
`EXISTS` are refused by name. [GQL](gql.md) has the full table.

## Read the cost, then explore further {#watching-the-bytes-and-the-caches}

On a remote graph the result line reports
`N range requests / M KB fetched / file is X MB`.
These are bytes read, not a promise that every query reads a
small fraction. Open **requests** for the actual ranges. Run the query again:
`0 new bytes` means the session cache supplied its reads, even if query
computation still took time.

While a `SELECT` on a remote graph runs, its rows show as they are found, in
the output you chose (Graph and Tiles show them as a table): the first at
once, then each new one within a tenth of a second, up to the 500 rows a
table holds (2,000 in the other outputs), with how many rows it has found so
far and how long the first row took. Under a table, a few empty rows with
spinners say it is still working. A Table or Cards only adds rows at the end,
and the result goes into the same rows when the query ends, so you can scroll,
turn a page or open a photo while it runs. A Map or Timeline is drawn again as
rows arrive, and the result replaces them. **Cancel** stops the query and
keeps those rows, marked as a part of the result. A query with `ORDER BY` or an aggregate has no row before its end, so
it shows only the file meter. Cypher runs the same way.

A table shows its rows in pages: **«** **‹** *Rows 1–100 of N* **›** **»** and
**Rows per page** (100, 250 or 500) under it. A remote table reads its
first 500 rows; a later page is read from the result the engine keeps, when
you open it. After another query runs that result is gone, and the table
says to run its query again.

**Settings > Persist fetched ranges across reloads** keeps fetched blocks in
IndexedDB; whole-file caches are separate. **Parallel range reads** fetches a
query's ranges across a pool of workers. It is on by default (not in Safari,
which cannot isolate the page this way): the first visit reloads once into
cross-origin isolation. Turning it off in Settings is remembered.

<a id="beyond-sparql-the-other-modes"></a>
The same source supports other ways to investigate it:

| Mode | What to do next |
| --- | --- |
| Schema | Browse classes and relations; see [Semantic zoom](semantic-zoom.md). |
| Explore | Browse entity tables by class, or SQL companions where supplied; see [Media & SQL companions](media-companions.md). |
| Semantic | Search by meaning on files with embeddings, turn hits into a SPARQL `VALUES` block, or draft a grounded answer; see [Ask the graph](ask-the-graph.md). |
| SHACL | Check shapes; see [SHACL validation](shacl.md). |
| Reach | Follow one predicate transitively from seed entities; see [CLI reachability](cli.md). |
| Provenance | Inspect the physical dictionary, index and tile ranges behind a match; see [Browser API](browser.md). |
| Coherence | Run tiered checks, from schema scans to materialization; see [Reasoning](reasoning.md). |

<a id="build"></a>
**Build** turns pasted or uploaded N-Triples, N-Quads or Turtle into a file you
can query, save in the browser or download. In step 3, the catalog entry controls
how the playground lists the graph; the separate Dataset Card JSON travels
inside the file. Form fields patch that JSON. The same engine validation as
`rete build --card-file` checks it; unknown fields belong in `extra`, and themes
must be IRIs. See [Dataset Cards](dataset-cards.md) for the full schema.

A browser build currently writes curated fields and measured counts, without
the derived profile, starter-query library or build record. An empty card editor
produces no card. Rebuild with the CLI for the full derived card and compressed
sections. The WASM API offers derived-card building, but this UI does not call
it. See [Getting started](getting-started.md) and [Hosting](hosting.md) to publish.

<a id="federation-query-several-sources-as-one"></a>
**+ Add source** also lets you query several files together, including
cross-source joins for flat basic graph patterns. Nested query shapes have
limits; read [Federation](federation.md#in-the-playground). The sources run
at once. While they do, each has a line with its state and a strip of its
file whose marks are the parts being read, a log says what each source was
asked and what it answered, and a `SELECT`'s merged rows appear as they
arrive. The log stays under the result. You can also name a
file inside the query with `SERVICE <https://…/file.rete> { … }`; the source chips
have a button that inserts it, and [Federation](federation.md#two-ways-the-sources-strip-or-service-in-the-query)
says when each way fits. A SPARQL endpoint
with **live** enabled becomes the query target and permits updates. Connected
to `rete serve`, this lets you edit the live graph and download a snapshot;
`#endpoint=<url>` opens an endpoint directly.

### The file meter {#the-file-meter}

While the playground waits on the engine, it shows the file meter, as on the
landing page: a strip of the whole file, from byte 0 to its size, with a mark
for each part a read fetched. A mark is bright while it is new and dimmer
after; the parts earlier runs fetched from the same file stay faint. Above the
strip, what the run is doing; under it, what was read of the file, in how
many requests and how long: *Read 12.0 MB of a 1.16 GB file (1.0%) · 32
requests · 4.8 s*. The SPARQL and Cypher console, SHACL, the SQL tab and the
other reads of a remote file (schema, coherence, reach, provenance) show it. A
graph held in this tab is one full bar: nothing goes over the network. A
federation shows a strip for each remote source.

Over the strip, a histogram shows the heat of the file in this tab: how many
times each byte was fetched, by earlier runs and this one, counted exactly over
the fetched byte ranges. A bar stands for a part of the file (a slice as wide
as the bar) and is as tall as the most any of its bytes was fetched. Fetched
once is green, twice amber, three or four times orange, five or more red; a
scan that reads a region once stays green however many requests it took. The
strip's marks take the same colours, by their own bytes, and so do a
federation's strips. The line under it says how much was fetched again, in how
many parts and up to how many times: *Heat in this tab: 1.5 MB fetched again,
in 5 parts of the file, up to 12×*. A reload starts the heat over.

### When a query is stopped {#limits}

Settings has a **Limits** group, on by default: how much a query may fetch from
the file (512 MB), how many rows one step may hold in memory (5,000,000), how
many rows its result may have (1,000,000) and, if you set one, how long it may
run (no limit by default).
A query that passes one is stopped, and the result area says which, with the
amounts and the two ways out: raise it (the **Open limits** button goes to
Settings), or narrow the query with a `LIMIT` or a more selective pattern.
Nothing of the stopped query is shown as if it were the answer, and the page
carries on: the next query runs, the file's cache keeps what it fetched, and
**Cancel** and <kbd>Esc</kbd> work as before. Empty a box for no limit on that
one; the checkbox turns all four off. They are kept in this browser, and the
agent tools see and change the same ones (`get_settings`, `set_settings`).
[Limits in the browser](browser.md#limits) says what each counts and why these
numbers.

## Share the answer and its settings {#sharing}

Press **Share**, or use an example chip's link button. Catalog examples and
datasets have preview pages under `q/` and `d/` that open the corresponding
playground view. Their cards show measured answers and costs; browse
[Shareable queries](shared.html). Edited queries, a Cypher or GQL query, any
tab other than SPARQL and views with extra settings use a playground deep link
instead.

<a id="sharing-view-state"></a>
The URL fragment records the dataset, query or example, and relevant controls.
Settings that change the answer must travel with it:

| Parameter | Control | Values | Effect |
| --- | --- | --- | --- |
| `union` | ⛁ **All graphs** | `1` / `0` (default off) | *answer* — mounts the file as if the default graph were the union of the default graph and every named graph |
| `reason` | 🧠 **Reason** | `1` / `0` (default off) | *answer* — OWL 2 QL entailment, so subclass/subproperty instances also match |
| `strategy` | **Strategy** | `whole` (default) · `progressive` · `community` | *answer* — `progressive` answers from the pyramid summary and is **approximate by contract** |
| `round` | **Round** | an integer | *answer* — which dendrogram round the `community` strategy answers from |
| `fed` | **SOURCES** | comma-separated catalog keys, e.g. `fed=nomisma,mimotext` | *answer* — extra datasets the query also runs against |
| `view` | **Output** | `table` (default) · `cards` · `graph` · `map` · `tiles` · `time` · `ttl` · `jsonld` | *presentation* — how the same rows are drawn |
| `labels` | 🏷 **Labels** | `1` (default on) / `0` | *presentation* — the human-label chips beside IRIs in the editor |


The first five controls change query results; `view` and `labels` change their
presentation. The address bar updates as you change them.

An external file uses `#url=<https://your-host.example/file.rete>&mode=sparql`. Catalog sources
added for federation can travel as `fed` keys, but **additional sources pasted
as URLs or endpoints are omitted**. Share warns when it leaves one out, so
check that warning before sending a link. A link cannot supply a recipient
with browser-local built data or private access to a source.

## Let an agent use it {#agents}

The playground registers its actions as [WebMCP](https://github.com/webmachinelearning/webmcp)
tools, so an agent in the browser can open a dataset, run queries, read the
answers and build a file while you watch the same page. In a browser without
WebMCP nothing is registered and the page works as before.

Tools that only read:

| Tool | What it gives |
| --- | --- |
| `get_state` | the open dataset, in memory or remote, the active tab, the query in the editor, a link to this view |
| `list_datasets` | the catalog, with a text filter and pages |
| `get_dataset_card` | the Dataset Card carried in the open file |
| `get_schema` | classes with counts and the relations between them |
| `list_examples` | the example queries of the dataset, with their SPARQL |
| `run_sparql` | the rows of a SELECT, ASK, CONSTRUCT or DESCRIBE; 50 by default, 500 at most |
| `sql_query` | the rows of SQL over the graph's tables (the [SQL tab](#sql)); 50 by default, 500 at most |
| `run_cypher` | the rows of a read-only Cypher query, with the SPARQL it ran; names come from the dataset's schema |
| `run_gql` | the rows of a [GQL](gql.md) read query, with the SPARQL it ran; names come from the dataset's schema |
| `find_entities` | labels that start with some letters, with their IRIs |
| `read_page` | the text the active tab shows and its result line; in the Cypher and GQL tabs also the query and the SPARQL it becomes |
| `describe_dataset` | one answer about a dataset: what it is, its size and licence, its example queries by title, its largest classes |
| `get_settings` | output view, strategy, reasoning, concurrent reads, kept byte ranges, theme |
| `get_cache` | how much of each remote file the browser holds, and the whole files cached |
| `get_history` | the queries run in the page recently |
| `get_activity` | the tool calls made since the page loaded |

Tools that act on the page, as a click would:

| Tool | What it does |
| --- | --- |
| `open_dataset` | opens a catalog dataset by key, or any `.rete` by its https address |
| `show_query` | puts a query in the editor and runs it with the output you name |
| `select_example` | loads an example and runs it |
| `open_tab` | switches to SPARQL, SQL, Cypher, GQL, SHACL, Reach, Coherence, Provenance, Schema, Explore, Semantic or Build |
| `run_tab` | presses Run in the active tab |
| `build_rete` | builds a `.rete` from RDF text (N-Triples, N-Quads, Turtle, TriG, JSON-LD, RDF/XML), keeps it in this browser and opens it |
| `download_rete` | saves the built file through the browser's download |
| `set_settings` | changes the settings above; parallel range reads need a reload and are not set here |
| `clear_cache` | drops the kept byte ranges, of every file or of one, or one cached whole file |

Values come back as RDF terms the way N-Triples writes them: `<iri>`,
`"text"@en`, `"1"^^<datatype>`. A result stays under about 18 KB and says when
it was cut. An engine error comes back as the tool's error, with its message.
On a remote file a query costs the byte ranges it touches, the same as when
you run it yourself.

You see what the agent does. A small label at the bottom of the page names
each call while it runs, and **Settings → Agents** lists them all: the tool,
its arguments, whether it worked, how long it took. With **Follow the agent**
on, which is the default, the reading tools show what they read: a query from
`run_sparql` or `sql_query` lands in its editor with the result, `get_dataset_card` opens the
card, `get_schema` brings the Schema tab forward. Turn it off and the reading
tools leave the page as it is.

To try it, use a Chrome that has WebMCP (149 or later, with
`chrome://flags/#enable-webmcp-testing` on) and the "Model Context Tool
Inspector" extension. WebMCP is an early preview and may change. A page script
can call the same tools without it: `window.retePlaygroundTools.list()` and
`window.retePlaygroundTools.call("run_sparql", { query: "…" })`.

<a id="under-the-hood"></a>
For embedding the engine in your own page, see the [Browser API](browser.md).
For source builds and playground generation, see [Contributing](contributing.md).
