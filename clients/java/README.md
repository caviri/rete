# rete — Java clients

**Pure-Java** clients for the [rete](https://caviri.github.io/rete/)
cloud-native RDF graph file format.

The same Rust engine the native CLI and the browser use is compiled to a small,
**WebAssembly module** and run *inside the JVM* by the
[Chicory](https://chicory.dev) runtime.

Range-reader entry points use the host's `env.rete_host_read_range` import for file or
HTTP reads; the byte-array entry points receive an image already in memory.

This means:

- **No native library.** No JNI, no `.so`/`.dll`/`.dylib`, no per-platform
  artifacts to ship. Just a JAR that runs anywhere a JVM (21+) does.
- **No `wasm-bindgen` / JS glue.** The wasm boundary is a plain C ABI over
  linear memory (see [`ffi/src/lib.rs`](ffi/src/lib.rs)), so a JVM wasm runtime
  can call it directly.
- **Compiled, not interpreted.** Chicory translates the engine to JVM bytecode
  once per JVM and HotSpot JITs it from there — see
  [Execution mode](#execution-mode-compiled-by-default) for the numbers and the
  escape hatch.

This mirrors the design of the [browser client](../js) and the
[Python client](../python): `clients/` consumes `crates/`, one thin binding per
language.

Two Maven modules (Reactor under this directory):

| Module        | Artifact                     | What it gives you                                    |
| ------------- | ---------------------------- | ---------------------------------------------------- |
| `rete-client` | `io.github.caviri:rete-client` | the lightweight engine wrapper (Chicory only)      |
| `rete-rdf4j`  | `io.github.caviri:rete-rdf4j`  | a read-only [RDF4J](https://rdf4j.org/) `Sail`/`Repository` over a `.rete` |

Both read a `.rete` from three sources: an **in-memory** image, a **file on
disk**, or a **URL**. The last two are read *lazily* — only the byte ranges a
query touches are ever read, so file size stops being a limit (see [Lazy
(range-read) querying](#lazy-range-read-querying-any-size)). Named graphs are
exposed as RDF4J contexts. The binding is read-only.

## `rete-client` usage

```java
import io.github.caviri.rete.Rete;
import java.nio.file.Files;
import java.nio.file.Path;

try (Rete rete = Rete.load()) {
    // Build a tiny graph from RDF text (or load a real file's bytes)...
    byte[] file = rete.build(
        "<http://example.org/book1> <http://purl.org/dc/terms/title> \"Rete\" .", "nt");
    // ...or: byte[] file = Files.readAllBytes(Path.of("dataset.rete"));

    System.out.println(rete.info(file));
    // {"schemaVersion":1,"quads":1,"terms":2,"pyramidLevels":..,"namedGraphs":..}

    String json = rete.query(file, "SELECT ?title WHERE { ?s <http://purl.org/dc/terms/title> ?title }");
    System.out.println(json);
    // {"kind":"select","vars":["title"],"rows":[{"title":"\"Rete\""}]}
}
```

The `query` result is the same JSON envelope the browser client returns:

| Query form           | Envelope                                                        |
| -------------------- | --------------------------------------------------------------- |
| `SELECT`             | `{"kind":"select","vars":[...],"rows":[{var:term,...},...]}`     |
| `ASK`                | `{"kind":"ask","boolean":true|false}`                           |
| `CONSTRUCT`/`DESCRIBE` | `{"kind":"construct","triples":[[s,p,o],...]}`                |

### RDF 1.2 Turtle/TriG

`build(rdf, format, quotedTripleSyntax)` reads Turtle/TriG `<< … >>` in the
surface you name, the values of `rete build --quoted-triple-syntax`:
`"rdf12"` (the default, same bytes as `build(rdf, format)`: `<<( s p o )>>` triple terms, `<< s p o >>` reifiers, `{| … |}` annotations,
`"…"@lang--dir` literals). The same file is a different graph under each, so
you choose. `format` also takes `"trig"`.

```java
byte[] file = rete.build(
    "@prefix ex: <http://example.org/> .\n"
        + "<< ex:bob ex:knows ex:dave >> ex:source ex:wiki .", "ttl", "rdf12");
```

### Stored files

`build(rdf, format, quotedTripleSyntax, blobsMin)` is `rete build --blobs=MIN`:
every `xsd:base64Binary` literal of at least `blobsMin` decoded bytes goes into
the file's blob section instead of the dictionary. `Rete.DEFAULT_BLOBS_MIN` is
the CLI's 16 KiB, and `0` writes no section (what the shorter overloads do).
Queries return the same literals; `fn:blobSize`, `fn:blobType` and `fn:blobRef`
describe the stored file (see [Stored files](https://github.com/caviri/rete/blob/main/docs/stored-files.md)).

```java
byte[] file = rete.build(nt, "nt", "", Rete.DEFAULT_BLOBS_MIN);
```

### Sealed values and encrypted files

`build(rdf, format, quotedTripleSyntax, blobsMin, sealKeyHex)` is `rete build --seal-key`: every
canonical `xsd:base64Binary` literal is encrypted into the blob section (64 hex characters, or `null`
for none). A value that cannot be sealed makes the build throw `ReteException`, with the count and
the first subject. See [Sealed values](https://github.com/caviri/rete/blob/main/docs/sealed.md).

`OpenOptions` carries what a graph is read with: `sealKey(hex or 32 bytes)` for sealed values,
`identity(text)` for an age identity (an `AGE-SECRET-KEY-1...` line or the text of an identity
file) and `passphrase(...)` for a file encrypted to one. Pass it to `Rete.load`, `openFile` or
`openRemote`; it belongs to that `Rete`, so two graphs with different keys work in one JVM, and a
federation reads each source with the source's own. A `.rete.age` is read by range, as a plain file:
only the 64 KiB chunks a query touches are fetched and decrypted. Failures are `ReteException`s
that name the problem: an age file without an identity, a wrong key (by its id), a failed MAC, a
damaged chunk, a sealed item that does not open (by its offset). The options print without their
secrets. `ReteSail` and `ReteEngine` take an `OpenOptions` too. See
[Encrypted files](https://github.com/caviri/rete/blob/main/docs/encrypted-files.md).

```java
byte[] file = rete.build(nt, "nt", "", 0L, keyHex);
OpenOptions keys = OpenOptions.none().sealKey(keyHex).identity(Files.readString(Path.of("age.txt")));
try (Rete r = Rete.openFile(Path.of("graph.rete.age"), keys)) {
    String json = r.query("SELECT * WHERE { ?s ?p ?o } LIMIT 5");
}
```

Anonymous blank nodes (`[]`, reifiers, annotations) get random labels. The
engine has no OS entropy, so it draws them from a non-cryptographic generator
that `Rete` seeds from `SecureRandom` each time it creates an engine instance.
Labels therefore differ between instances, and files built in two connections
can be merged or federated without their blank nodes colliding.

Engine errors (bad file, SPARQL parse/eval failure, invalid RDF) are raised as
`ReteException`, carrying the engine's own message.

A `Rete` instance owns a single wasm linear memory and is **not** thread-safe —
use one per thread (loading is cheap after the first, see
[Execution mode](#execution-mode-compiled-by-default)) or guard calls with a lock.

### Lazy (range-read) querying: any size

The `byte[]` entry points above copy the whole image into **wasm32 linear
memory on every call**. That is a hard ceiling at roughly 700 MB and the JVM
heap has nothing to do with it — the wasm address space is what runs out, so
`-Xmx` does not move it. Open the file *by range* instead and the image never
enters linear memory at all:

```java
import java.nio.file.Path;
import java.net.URI;

// From disk — a FileChannel serves the ranges.
try (Rete rete = Rete.openFile(Path.of("/data/cordis.rete"))) {
    String json = rete.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10");
    System.out.println(rete.bytesRead() + " bytes read (≪ file size)");
}

// Over HTTP — Range requests serve the ranges. Same reader, same methods.
try (Rete rete = Rete.openRemote(URI.create("https://data.example.org/dataset.rete"))) {
    String json = rete.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 10");
}
```

`info()`, `query(String)`, `graphs()`, `scanInGraph(g,s,p,o)` and
`scanQuads(s,p,o)` work on either. (`infoRemote()`, `queryRemote(String)`, …
are kept as aliases; they were never HTTP-specific, only HTTP-named.) A remote
resource must support HTTP range requests (206 / `Content-Range`); a file needs
nothing but read permission. Either way the open cost is paid once into a
resident handle whose block cache stays warm across queries — `close()` releases
it, and the file descriptor with it.

`query(sparql, true)` (and `query(file, sparql, true)` for a byte array) runs the
query against the **union default graph**: a pattern outside `GRAPH` matches the
default graph and every named graph, a triple stored in several graphs counting
once. It is not standard SPARQL, so it is off by default.

`gql(gql)` (and `gql(file, gql)`) runs a GQL read query (`MATCH … RETURN …`)
and returns the same JSON envelope as `query`. `gqlToSparql(…)` returns the
SPARQL it becomes. Labels, edge labels and properties are looked up in the file
by local name; see [GQL](../../docs/gql.md).

Measured in this repo's Java image (`--memory=12g`, `-Xmx8g`, one fresh JVM per
figure, peak RSS from the kernel's `VmHWM`, compiled engine):

| file | op | whole-image `byte[]` | `openFile(Path)` | |
| --- | --- | --- | --- | --- |
| `mirbase.rete` 39.2 MiB | `info()` | 14.3 s · 738 MB · 100% read | **1.3 s · 557 MB · 6.4% read** | 10.7× faster |
| | `query()` `LIMIT 100` | 14.4 s · 708 MB · 100% | **1.7 s · 544 MB · 8.9%** | 8.6× faster |
| `davidrumsey.rete` 71.3 MiB | `info()` | 30.4 s · 1004 MB · 100% | **1.4 s · 556 MB · 3.9%** | 22× faster |
| | `query()` `LIMIT 100` | 30.2 s · 935 MB · 100% | **1.7 s · 569 MB · 7.7%** | 17.7× faster |
| `cordis.rete` 763.9 MiB | `info()` | **fails** after 79.6 s · 4212 MB | **1.7 s · 582 MB · 6.0%** | — |
| | `query()` `LIMIT 100` | **fails** after 78.9 s · 4990 MB | **1.6 s · 587 MB · 5.6%** | — |

"fails" is `ReteException: decompression failed: out of memory`, raised inside
wasm with 8 GiB of JVM heap untouched.

### Federation: one query over several files

`Rete.federate` runs one SPARQL query over several open files
(`openFile` / `openRemote`) and merges the answers. It is the union federation of
`rete federate`: no joins across sources.

```java
try (Rete a = Rete.openFile(Path.of("cites-2021.rete"));
     Rete b = Rete.openRemote(URI.create("https://example.org/cites-2024.rete"))) {
    Federation fed = Rete.federate(List.of(a, b), query,
            FederateOptions.defaults().withDisjoint(true).withMaxResultRows(10_000));
    fed.result();    // merged result, the JSON envelope query() returns
    fed.sources();   // per source: name, pruned, contributed, routingError
}
```

A SELECT is a bag, ASK is an OR, CONSTRUCT triples are unioned. A source whose
predicates cannot match the query is skipped (`withRoute(false)` turns that
off). `ORDER BY`, `OFFSET` and `LIMIT` apply to the merged rows; `COUNT` and `SUM`
merge only with `withDisjoint(true)`; what cannot merge (`AVG`, `GROUP_CONCAT`,
`HAVING`) throws a `ReteException` that says why. The limits (`maxRowsHeld`,
`maxFetchBytes`, `maxResultRows`) bound the federation as a whole and throw when
run past; there is no time limit, since the engine has no clock in the JVM. The
bytes a source's open fetched are not counted. The merge runs in a fresh engine
instance that reads through the sources' files or connections, which stay open
and yours to close. See [Federated queries](../../docs/federation.md).

### Streaming a scan — `scanCursor`

`scanQuads(s,p,o)` returns a `List`, which means the **engine builds the whole
result inside wasm before the first row comes back**. For a narrow pattern that
is fine. For `(null, null, null)` it is the wall: on `cordis.rete` (26.4 M quads)
it exhausts wasm32's 4 GiB address space after 71 s having produced nothing.

`scanCursor` pulls bounded batches instead, so time-to-first-row and peak memory
are set by the batch, not by the graph:

```java
try (Rete rete = Rete.openFile(Path.of("/data/cordis.rete"));
     QuadCursor rows = rete.scanCursor(null, null, null)) {
    while (rows.hasNext()) {
        String[] quad = rows.next();   // {s, p, o, graph}; graph == null = default
    }
}
```

`scanCursorInGraph(g, s, p, o)` is the graph-scoped form. The batch ramps from 32
rows and doubles to `-Drete.scan.batch` (default 2048) — small first so a
consumer that stops after one row pays for 32, growing so a drain runs at full
speed.

**Close it.** A cursor holds engine-side state until released. Draining it to
exhaustion, an exception, and `Rete.close()` all release it too; a cursor
abandoned mid-scan and garbage-collected is queued by a `Cleaner` and released on
the next engine call from the owning thread. `openCursorCount()` is the leak
check.

| `cordis.rete` 763.9 MiB, 26.4 M quads | `scanQuads` (list) | `scanCursor` |
| --- | --- | --- |
| first row of `(null,null,null)` | **never** — wasm trap after 71.2 s at 2794 MB | **6.4 s · 826 MB** (2.2 s at `-Drete.scan.batch=32`) |

`mirbase.rete` (2.70 M quads) goes from 14.1 s · 4098 MB to **2.0 s · 689 MB**,
and drains all 2,701,457 rows in 14.2 s inside a 1 GiB heap.

**What streaming does not fix.** The *result* no longer accumulates, but the
engine's lazily-faulted caches still do: every decoded dictionary chunk and index
tile a scan touches stays resident for the life of the handle, and wasm32 has
4 GiB of address space. So a scan that touches enough of a big file still runs
out — draining `cordis.rete` reaches **17.0 M of its 26.4 M quads** (241 s,
3581 MB) and then traps. That ceiling is a property of the handle, not of the
cursor: it lands within 0.2% of the same row at every batch size (17,042,502 at
32 · 17,041,438 at 2048 · 17,012,078 at 16384). Before, the same scan produced
**zero** rows and trapped in 71 s. Bounded consumption — `LIMIT n`, a filtered
pattern, the first few million rows — is what streaming makes safe; an
unqualified drain of a multi-GB quads file from a 32-bit engine is not.

About 545 MB of every figure in the right-hand column is the floor: a JVM plus
the one-off Chicory compile of the engine (see
[Execution mode](#execution-mode-compiled-by-default)). The graph itself costs
tens of megabytes, not gigabytes.

### Execution mode: compiled by default

Chicory can either **interpret** the wasm module or **compile** it to JVM
bytecode. This client compiles, via
[`com.dylibso.chicory:compiler`](https://chicory.dev) — the module is translated
once per JVM (and the parsed module cached with it), so every later `Rete.load()`
/ `openRemote()` in that JVM is nearly free, and HotSpot JITs the generated
classes from there.

Measured in this repo's own Java image (`--memory=12g`, `-Xmx8g`, one fresh JVM
per figure, peak RSS from the kernel's `VmHWM`), two calls per op:

| file | op | interpreted | compiled | |
| --- | --- | --- | --- | --- |
| `mirbase.rete` 39.2 MiB, 2.70 M quads | `info()` | 84.1 s / 79.8 s · 1332 MB | **12.8 s / 12.6 s · 839 MB** | 6.6× faster, 1.6× less RSS |
| | `query()` `LIMIT 100` | 82.0 s / 81.8 s · 1581 MB | **12.9 s / 13.0 s · 840 MB** | 6.3× faster, 1.9× less RSS |
| `davidrumsey.rete` 71.3 MiB, 5.00 M quads | `info()` | 162.7 s / 157.7 s · 2953 MB | **28.9 s / 28.6 s · 961 MB** | 5.6× faster, 3.1× less RSS |
| | `query()` `LIMIT 100` | 150.5 s / 150.9 s · 1776 MB | **28.8 s / 28.7 s · 1140 MB** | 5.2× faster, 1.6× less RSS |

(Interpreted figures are the best of two runs — the interpreter's wall time
varies by up to ±30% under load, while the compiled figures repeat within 2%.)

**The startup cost is real and is not hidden here.** Compiling the 1.56 MiB
engine takes about **0.8 s**, once per JVM: the first `Rete.load()` goes from
~0.5 s (parse only) to ~1.3 s (parse + compile), and resident memory after that
load goes from ~250 MB to ~555 MB. A process that loads the engine and does
nothing is therefore *worse off*. A process that touches a real file is ahead
after the first call.

Caching the parsed module alongside the compiled code also fixes a second cost:
on `main` every additional `Rete.load()` re-parsed the wasm at **224–292 ms**
each — which an RDF4J `Sail` pays *per connection*. It is now **1–7 ms**.

To force the interpreter, set the system property:

```sh
java -Drete.chicory.interpreter=true -jar your-app.jar
```

That is the right call in three cases:

- a **short-lived process** that opens one small file, runs one small query and
  exits — the one-off compile can cost more than it saves;
- a runtime that **forbids defining classes at execution time** — GraalVM
  `native-image` (closed-world) or Android (no JVM bytecode loader). For those,
  Chicory's build-time compiler (`chicory-compiler-maven-plugin`) is the real
  answer; this client does not use it yet;
- **excluding the dependency** to slim the classpath. Dropping
  `com.dylibso.chicory:compiler` still works — `Rete` logs one warning and falls
  back to the interpreter rather than failing to load.

Cost of shipping it: `+510 KiB` of dependency JARs (`compiler` plus ASM), no
change to the `rete-client` artifact itself, and no new licence obligations —
`compiler` is Apache-2.0, ASM is BSD-3-Clause.

### What this does *not* fix

Compiling makes the same work faster; it does not change how much work there is.
Byte-array calls still copy the entire file into wasm linear memory **on every call**,
and every scan is materialized twice (a wasm `Vec`, then a JVM `List`), so the
byte-array API is still bounded by `byte[]`/`Integer.MAX_VALUE` on one side and the
4 GiB `wasm32` linear memory on the other. `cordis.rete` (763.9 MiB) still dies
in `info()` with `decompression failed: out of memory` — inside linear memory,
with 8 GiB of heap unused — compiled exactly as it did interpreted, only sooner.
The range APIs `openFile` and `openRemote` avoid that whole-image copy.
See the historical measurements in [issue #115](https://github.com/caviri/rete/issues/115).

## `rete-rdf4j` usage

`ReteSail` makes a `.rete` a first-class, **read-only** [RDF4J](https://rdf4j.org/)
store, so RDF4J's own SPARQL engine, `SailRepository`, and Workbench can query it:

```java
import io.github.caviri.rete.rdf4j.ReteSail;
import org.eclipse.rdf4j.repository.Repository;
import org.eclipse.rdf4j.repository.sail.SailRepository;

byte[] file = Files.readAllBytes(Path.of("dataset.rete"));
Repository repo = new SailRepository(new ReteSail(file));
repo.init();
try (var conn = repo.getConnection();
     var result = conn.prepareTupleQuery("SELECT ?s ?p ?o WHERE { ?s ?p ?o }").evaluate()) {
    result.forEach(System.out::println);
}
```

RDF4J does the join/filter/ASK work, calling rete only for triple-pattern scans
(`getStatements`). rete terms are N-Triples syntax, so `NTriplesUtil` maps both
directions. Each connection loads its own wasm instance, so connections are
independent across threads.

Over a `Path`/`URI` Sail those scans **stream**: `getStatements` returns a
`CloseableIteration` driven by a `QuadCursor`, and `close()` releases the
engine-side cursor. That is what makes the most trivial exploratory query there
is answerable —

```sparql
SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 1
```

— because RDF4J issues it to the Sail as `getStatements(null, null, null)`: the
`LIMIT` is a `Slice` *above* the triple source, so the Sail never sees it. RDF4J
then takes one row and closes the iteration. Materializing that scan turned the
query into a whole-graph read:

| through a `SailRepository` | `SELECT ?s ?p ?o … LIMIT 1` |
| --- | --- |
| `mirbase.rete` 39.2 MiB / 2.70 M quads | 14.9 s · 4151 MB → **2.0 s · 670 MB** |
| `cordis.rete` 763.9 MiB / 26.4 M quads | wasm trap after 72 s → **6.3 s · 825 MB** |
| **`datacite.rete` 48.6 GiB / 9,834,714,813 quads, over HTTP** | impossible → **27.4 s · 1504 MB** |

The in-memory (`byte[]`) Sail still buffers: the whole image is already resident
in linear memory there, so a cursor would bound nothing.

**Named graphs** are exposed as RDF4J contexts: `getContextIDs()` lists them, a
plain pattern is the union of all graphs, `GRAPH <iri> { … }` restricts to one,
`GRAPH ?g { … }` binds `?g` to each named graph, and `getStatements(…, ctx)`
scopes to a context (`null` = the default graph). Each statement carries its
graph.

A **remote** Sail is `new ReteSail(uri)` — the same RDF4J API, backed by a
`.rete` read lazily over HTTP (each connection opens a resident handle whose
block cache is reused across the query's scans):

```java
Repository repo = new SailRepository(new ReteSail(URI.create("https://data.example.org/x.rete")));
repo.init();
```

The Sail is **read-only**.

### `ReteEngine` — the planner fast-path

Through the Sail, RDF4J's engine drives the query and calls rete once per triple
pattern (`getStatements`) — fully interoperable, but over a *remote* file that is
many small scans. `ReteEngine` instead hands the whole SPARQL string to rete's
own engine, which plans it and fetches the minimal set of byte ranges in one
shot, then returns the same RDF4J value types:

```java
try (ReteEngine engine = ReteEngine.openRemote(URI.create("https://data.example.org/x.rete"))) {
    List<BindingSet> rows = engine.select("SELECT ?p ?fn WHERE { ?p <http://ex/knows> ?f . ?f <http://ex/name> ?fn }");
    boolean any = engine.ask("ASK { ?s ?p ?o }");
    List<Statement> built = engine.construct("CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }");
}
```

Results are differential-tested to match the Sail (RDF4J-engine) path exactly.
Use `ReteSail` for full `Repository`/Workbench interop; use `ReteEngine` when you
just want to run SPARQL with rete's planner (especially over HTTP).

## Build & test (Docker — no host toolchain)

Everything builds and tests in Docker, with the build context at the **repo
root** (the wasm crate path-deps `../../../crates`):

```sh
# Build the wasm engine + both JARs and run every test:
docker build -f clients/java/Dockerfile -t rete-java .

# Re-run the tests (offline; deps + wasm already in the image):
docker run --rm rete-java

# ...or via compose:
docker compose run --rm java
```

The build is two stages:

1. **`rust:1.92` → wasm.** Compiles the `ffi/` crate for
   `wasm32-unknown-unknown` into `rete_ffi.wasm` — whose only import is the
   host range-read function used on the remote path (no wasm-bindgen glue).
   It sets `CARGO_TARGET_WASM32_UNKNOWN_UNKNOWN_RUSTFLAGS='--cfg
   getrandom_backend="custom"'`, which the RDF 1.2 reader's getrandom 0.3
   needs (`ffi/build.rs` refuses a wasm build without it), and first runs
   `scripts/check_getrandom03.sh ffi`, which fails if anything but blank-node
   labelling comes to depend on that non-cryptographic source. Building the
   crate by hand takes the same variable.
2. **`maven` + Temurin 21.** Drops that wasm into `rete-client`'s resources
   (where `Rete.load()` reads it) and runs `mvn verify` across the reactor.

The generated `rete_ffi.wasm` is **not committed** — it is produced fresh at
build time so it never lags the engine sources.

A **live** integration test (`LiveRemoteTest`) checks the client against a real
published dataset over HTTP; it is skipped by default (network) and enabled with
a flag:

```sh
docker run --rm rete-java \
  mvn -B -o -pl rete-client test -Dtest=LiveRemoteTest -Drete.live=true -DforkCount=0
```

It opens a 13.6 MB / 1.2 M-quad dataset over HTTP `Range` and queries it while
fetching ~17% of the file — the lazy path against production infrastructure.

CI runs the full (offline) suite on every change to `clients/java/**` or
`crates/rete-core/**` — see `.github/workflows/java-test.yml`.

## Layout

A Maven reactor with a shared wasm crate:

```
clients/java/
  pom.xml                  # parent (io.github.caviri:rete-parent:0.7.4)
  ffi/                     # Rust C-ABI crate → wasm32-unknown-unknown (no wasm-bindgen)
    Cargo.toml             #   excluded from the workspace; locks independently
    src/lib.rs             #   alloc/free + build/info/query/scan over linear memory
  rete-client/             # artifact rete-client — the Chicory engine wrapper (light)
    src/main/java/…/Rete.java, ReteException.java
    src/test/java/…/ReteTest.java          # self-contained end-to-end test
  rete-rdf4j/              # artifact rete-rdf4j — RDF4J Sail/Repository over a .rete
    src/main/java/…/rdf4j/ReteSail.java, ReteSailConnection.java
    src/test/java/…/rdf4j/ReteSailTest.java # SPARQL through the RDF4J engine
  Dockerfile               # multi-stage build+test (context = repo root)
```

## The wasm ABI

The Java side never touches raw pointers beyond a few helpers. The contract with
the wasm module (`ffi/src/lib.rs`):

- `rete_alloc(len) -> ptr` / `rete_free(ptr, len)` — host-driven allocation in
  the module's linear memory.
- `rete_seed_entropy(lo, hi)` — mixes 128 host bits into the engine's entropy
  source; `Rete` calls it once per instance, before anything else.
- `rete_version()`, `rete_build(text,fmt)`, `rete_build_syntax(text,fmt,syntax)`, `rete_build_blobs(text,fmt,syntax,blobsMin)`,
  `rete_build_sealed(…, blobsMin, key)` (a 64-character hex seal key, or none),
  `rete_info(bytes)`,
  `rete_query(bytes,query)`, `rete_query_opts(bytes,query,flags)` (flag bit 0: the
  union default graph) — each returns a pointer to a result buffer laid out
  as `[status: u32 LE][len: u32 LE][payload: len bytes]`. `status == 0` is
  success (`payload` is JSON, or raw `.rete` bytes for `build`); `status == 1`
  is an error (`payload` is a UTF-8 message).
- `rete_scan(bytes, s,p,o)` / `rete_scan_in_graph(…, g)` / `rete_scan_quads(…)`
  / `rete_graphs(bytes)` — triple/graph scans for the RDF4J `getStatements` and
  `getContextIDs` primitives (zero-length position = wildcard). Success payloads
  are length-framed binary blobs of N-Triples terms — no JSON escaping for a
  machine consumer.

The host reads `status`/`len`/`payload`, then frees every buffer it was handed.

### Ranged reads (the one import)

The module imports a single function the runtime supplies:

- `env.rete_host_read_range(offset: i64, len: i32, dest: i32) -> i32` — the host
  writes `len` bytes at `offset` of the resource into linear memory at `dest`
  and returns the count. Because the call is synchronous, the engine's sync
  range reads work without Asyncify.

**That import is the whole seam, and it is source-agnostic**: the Java side
satisfies it with an HTTP `Range` GET (`openRemote`) or a positional
`FileChannel.read` (`openFile`), and nothing in the wasm module can tell the
difference. This is the same shape the browser client uses — one
`XhrRangeReader` whose bottom transport is either `fetch` or `Blob.slice()`.

`rete_set_crypto(frame)` gives the instance its seal keys, age identities and passphrase
(`[n][len,key]…[n][len,identity]…[len,passphrase]`, counts and lengths `u32` LE). It is called
once, before anything is opened; every open of the instance, whole image or ranged, uses it, and an
age file is decrypted below the block cache.

Ranged querying uses a resident handle: `rete_ranged_open(file_len) -> id`, then
`rete_handle_query(id, query)` / `rete_handle_scan_quads(id, …)` /
`rete_handle_scan_in_graph(id, …, g)` / `rete_handle_graphs(id)` /
`rete_handle_info(id)`, and `rete_handle_close(id)`. Opening once keeps the
block cache warm across a query's many scans. (`rete_remote_open` remains as an
alias of `rete_ranged_open`, for a host built against the older ABI.)

### Federation

`rete_federate(req, query, flags, max_rows_held, max_fetch_bytes, max_result_rows)`
opens each source of the request (`[count: u32]`, then `[file_len: u64][name_len: u32][name]`
and that source's crypto frame per source) and answers `[env_len: u32][envelope]` followed by the per-source
report. Its sources are read through a second import,
`env.rete_host_read_range_source(source: i32, offset: i64, len: i32, dest: i32) -> i32`,
which is `rete_host_read_range` for the source at that position.

### Streaming cursors (the second piece of state)

- `rete_handle_scan_open(id, s,p,o, g, all_graphs) -> cursor_id`
- `rete_handle_scan_next(cursor_id, max_rows) -> [count][done][rows…]`
- `rete_handle_scan_close(cursor_id)`, and `rete_open_cursors()` for the leak
  check. `rete_handle_close(id)` drops every cursor on that handle.

What survives between `next` calls is deliberately **not** a suspended Rust
iterator — that would have to borrow the `Rete` stored beside it, a
self-referential struct whose soundness rests on drop order and on the engine's
lazily-faulted caches staying write-once. It is a `u64` resume token
(`(tile index, next a-group)`) plus a graph slot, which `Rete::query_batch` in
`rete-core` was built to take. So a cursor holds no borrow, an abandoned one
leaks a few dozen bytes rather than pinning the engine, and closing the handle
can drop every cursor unconditionally.
