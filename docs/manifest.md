# Writable graphs — the manifest & WAL

A `.rete` file is **immutable by design**: sorted, delta-encoded tiles behind a
content hash are what make it range-cacheable forever. So how do you *edit* a
graph — grow it across sessions, delete and update quads, keep querying while
you write — without giving that up?

The answer is the same one LevelDB, RocksDB, and the lakehouse formats reached:
**never mutate data files; mutate a tiny pointer to them.** A **manifest** is a
small JSON document naming an *ordered log* of immutable `.rete` **segments**;
the graph you see is the fold of that log. The only file that ever changes is
the manifest itself.

```json
{
  "rete_manifest": 1,
  "name": "mygraph",
  "generation": 3,
  "log": [
    { "adds": { "url": "base-1a2b3c4d.rete", "size": 84210, "blake3_16": "…" } },
    { "adds": { "url": "mygraph-g2-5e6f7a8b.rete", "size": 1204, "blake3_16": "…" } },
    { "adds": { "url": "mygraph-g3-9c0d1e2f.rete", "size": 890, "blake3_16": "…" },
      "dels": { "url": "mygraph-g3-9c0d1e2f.tomb.rete", "size": 412, "blake3_16": "…" } }
  ]
}
```

Each log entry contributes quads to **add** and, optionally, a **tombstone**
segment — a plain `.rete` whose quads are the *deleted* quads. The visible
graph is the ordered fold:

```text
visible = ∅
for entry in log:   visible = (visible ∖ entry.dels) ∪ entry.adds
```

Deletion, update, and re-add all follow from entry order:

- **delete** — a later entry's tombstone hides an earlier quad;
- **update** — one entry that deletes the old quad and adds the new one
  (RDF has no in-place update: an update *is* delete + insert);
- **re-add** — an even later `adds` wins over the older tombstone.

Every segment is pinned by `{size, blake3_16}` — the 16-byte blake3 content
hash each `.rete` already carries in its header (the same contract the
playground's `datasets.lock.json` uses). A replaced or truncated segment fails
loudly at query time, never silently returns fewer rows.

## Quickstart

```sh
# Session 1: start the log from a built base file.
rete manifest init mygraph.rete-manifest.json base.rete

# Session 2 (independent, later, elsewhere): built its own segment — append it.
rete manifest add mygraph.rete-manifest.json --adds session2.rete

# Query it all as ONE graph — joins across segments resolve.
rete manifest query mygraph.rete-manifest.json \
  "SELECT ?n WHERE { <http://ex/a> <http://ex/knows> ?x . ?x <http://ex/name> ?n }"

# Delete/update by appending a tombstone segment.
rete manifest add mygraph.rete-manifest.json --adds new.rete --dels obsolete.rete

# The log, verified against its pins (add --count for the visible quad count).
rete manifest status mygraph.rete-manifest.json

# Fold everything back into ONE fresh .rete (single entry, generation++).
rete manifest compact mygraph.rete-manifest.json
```

`manifest query` is **not** `rete federate`: federation runs the whole query
per source and unions rows (each file keeps its own dictionary — see
[Federated queries](federation.md)), so a join whose patterns live in
*different* files cannot resolve. The manifest fold re-assembles all segments
under **one dictionary**, so cross-segment joins behave exactly as if the
graph had been built as one file — which is the point: segments are *one*
logical graph's history, not independent datasets.

## Concurrent writers (version 2)

Version 1 has one mutable file and one writer at a time: two sessions that
`add` at once can overwrite each other. **Version 2** is opt-in and fixes that
without touching the `.rete` format. The manifest file becomes a **head**, a
few lines naming one immutable **revision**; everything else is written once
and never changed.

```text
g.rete-manifest.json                  the head: the only object that is ever replaced
g.rete-manifest.json.lock             local only: the lock writers take (a stable sibling)
g.rete-manifest.d/rev/<id>.json       a revision; <id> is the blake3 of its bytes
g.rete-manifest.d/seg/<hash>.rete     a segment, named by its whole content hash
g.rete-manifest.d/seg/<hash>.tomb.rete
```

```json
{ "rete_manifest": 2, "name": "g", "generation": 3,
  "revision": "9f2c…", "url": "g.rete-manifest.d/rev/9f2c….json" }
```

A revision holds its `parent`, `generation`, `kind` (`init`, `migrate`,
`append`, `update`, `compact`), the request that made it (`id` and a
`fingerprint` of the operation and the contents of its segments) and the whole
pinned log, so one read resolves the graph. A compaction revision keeps its
parent: history stays walkable, and an old revision keeps answering
(`rete manifest query g.rete-manifest.json --revision <id> …`) as long as its
segments are kept. A reader reads the head once per query and uses immutable
references from there, so it never sees a graph half-way between two commits.

```sh
rete manifest init    g.rete-manifest.json base.rete --manifest-version 2
rete manifest migrate g.rete-manifest.json      # a version-1 manifest, in place
```

`migrate` is explicit and meant to run with the version-1 writers stopped. The
head it leaves has `"rete_manifest": 2`, which a build that only knows
version 1 refuses to read or modify, so an old `rete` cannot corrupt it. Paths
given to a version-2 `init`/`add`/`seal` are relative to the current directory
(a version-1 manifest resolves them against its own); segments are copied to
their content-addressed key first.

### Publishing

Every write (init, append, seal, compaction) takes the same steps:

1. Stage the segments and the candidate revision at their content-addressed
   keys. They are durable before the head can point at them.
2. Replace the head only if it still is the one that was read.
3. If it is not, read again and decide (below).

On local disk step 2 takes an exclusive lock on `g.rete-manifest.json.lock`,
re-reads the head under it, compares, writes a uniquely named temporary file,
flushes it, renames it over the head and flushes the directory (Unix). Readers
never take the lock. Against a bucket it is one conditional `PUT`: `If-None-Match: *`
for the first head, `If-Match: <ETag read with the head>` after that. A `412`
(or R2's `409`) means someone else moved the head; a timeout, a reset or a
`5xx` is *ambiguous*, and the writer looks its request id up in committed
history before doing anything else.

The result of a write is one of three, and the exit status tells them apart:

| result | exit | meaning |
|---|---|---|
| committed | 0 | this call moved the head; the receipt has the new revision and generation |
| already committed | 10 | the request id is in committed history; the receipt is the **original** one |
| conflict | 11 | the head is not where the change can be applied; nothing was written |

`--json` prints the receipt (`status`, `revision`, `generation`, `request_id`,
`attempts`, `rebased_over`, and for a conflict `expected` and `current`).

The **request id** is `--request-id` or a fresh one, chosen before anything is
sent. It is bound to the operation and the contents of the segments, so a retry
after a lost answer finds an earlier success wherever it is in history, even
after other writers and a compaction. Using the same id for a different
operation is an error. `seal` keeps its id next to the journal until the
journal is truncated, so an interrupted seal never publishes twice.

### When a retry is safe

`--expected-revision` names the revision the change was computed against (by
default, the head the command first read). If the head has moved:

| change since the base | result |
|---|---|
| an insert-only batch, and only inserts or compactions in between | rebased on the new head and retried, up to `--retries` (8) times; duplicate quads collapse |
| the batch uses a blank-node label such as `_:b0` | labels are scoped to the batch (`_:b0-<scope>`, the scope derived from the request id), so two batches never share a node and a retry keeps its own |
| a delete, a replacement (adds and dels), a graph clear, or anything of a kind this build does not know | conflict (11): read the new revision and recompute |
| a retry of a request that is already committed | already committed (10), the original receipt, even if the head has advanced |

A conditional SPARQL update is a replacement as far as the manifest is
concerned (it deletes and inserts), so it conflicts. Blank nodes inside quoted
triples are not renamed.

### Compaction

`compact` reads the head, builds one segment from that revision's fold and
publishes a revision whose parent is that input. If the head moved while it
built, the proposal is dropped and the build starts again on the new revision.
Objects staged by a lost race or a dropped proposal stay where they are:
nothing deletes segments or revisions yet, so an open reader and a late retry
both have something to read.

### An S3-compatible bucket

```sh
export RETE_S3_ENDPOINT=https://<account>.r2.cloudflarestorage.com   # or any S3 endpoint
export AWS_ACCESS_KEY_ID=…  AWS_SECRET_ACCESS_KEY=…                  # AWS_REGION defaults to us-east-1
rete manifest init s3://bucket/graphs/g.rete-manifest.json base.rete
rete manifest add  s3://bucket/graphs/g.rete-manifest.json --adds delta.rete
```

Requests use path-style addressing and SigV4. The bucket needs conditional
writes (`If-Match`, `If-None-Match` on `PutObject`); R2, current S3, MinIO and
RustFS have them. `status`, `query` and every write accept an
`s3://` manifest. Credentials come from the environment only. The opt-in tests
`s3_release_gate` and `s3_conditional_publication` in
`crates/rete-cli/tests/manifest_cli.rs` run against any endpoint, from
`RETE_S3_TEST_*` variables (see the doc comment there), and write only under
the prefix you give them.

### Cost, and when to compact

One million triples split into 1, 10 and 100 segments, a release build, a
local disk and a RustFS container on the same machine (so the S3 numbers are
protocol cost, not network cost; Docker's bind mount makes local file opens
slower than a native disk would):

| segments | commit, local / S3 (median) | `query` opens the fold: time, peak memory | S3: requests and bytes per open | status |
|---|---|---|---|---|
| 1 | n/a | 1.9 s, 413 MB (S3 2.8 s) | 5 requests, 15.1 MB | 0.01 s |
| 10 | 91 ms / 109 ms | 2.0–2.2 s, 300 MB (S3 3.1–3.3 s) | 23 requests, 19.6 MB | |
| 100 | 38 ms / 42 ms | 2.3–2.4 s, 370 MB (S3 3.3–3.4 s) | 203 requests, 16.2 MB | 0.48 s local, 0.26 s S3 |
| after `compact` | | 1.9 s, 413 MB (S3 2.6–2.7 s) | 5 requests, 15.1 MB | |

A commit is the cost of reading and staging the segment (it is parsed to
scope blank nodes) plus two small writes; the conditional replacement itself
is not visible in it. The fold costs about the same at 1 and at 100 segments
because it is O(total quads): peak memory is the visible set, and the dozen
extra dictionaries add a few percent. What grows with the segment count is the
number of objects to open (two requests per segment on S3, so a status of a
100-segment manifest is half a second) and the bytes when segments repeat
terms (+30% at 10 segments here, +7% at 100).

The same data read **lazily**, as one compacted `.rete` (`rete sparql`): a
selective query takes under 10 ms and 15 MB, a full count 20 ms and 34 MB, a
join 20 ms and 41 MB, against 1.9–2.5 s and 370–415 MB through the fold.
Compaction is therefore what buys the fast read path, not a lower segment
count as such.

Eight writers started from one revision all commit, after 1 to 6 attempts
each (0.3 s in all, local and S3); thirty-two take up to 12 attempts and
1.8 s local, 2.7 s S3, and need `--retries 32` (the default is 8). Every loser
rewrites only a small revision document, not its segment.

**Recommendation.** Compact when the log reaches about 32 entries, or sooner
when readers are interactive: the fold itself is not slower at 100 segments,
but a reader pays two requests per segment on a bucket and all of them before
the first row. A multi-segment reader that stays lazy looks worth building only
for graphs too large to fold in memory (the fold needs about 400 bytes per
quad here); for anything smaller, compacting and reading the one file lazily is
already 100 times faster and 10–25 times smaller in memory.

## Editing a local file without a server

For one machine, `rete local update` (CLI), `rete.open_local()` (Python) and
`rete_cli::LocalGraph` (Rust) edit a plain `.rete` in place of a manifest: the
file stays immutable and the edits go to an adjacent SQLite database
(`<file>.sqlite`) pinned to the file's content hash. All three share one
implementation and one sidecar, so they can edit the same file at once.
Nothing is materialized: a query reads the file by range with the edits
laid over it (`Rete::with_delta`), only the edits are held in memory (at most
`RETE_LOCAL_MAX_EDITS`, default 2,000,000), and `rete local snapshot`
(`export()`) compiles them into a new file. `rete-server` can offer the same over HTTP for local files (opt-in, needs a
token; see its README). This is separate from the journal below. See the
[CLI crate README](https://github.com/caviri/rete/blob/main/crates/rete-cli/README.md#direct-open-local-editing)
and [Python](python.md#edit-a-local-file-open_local).

## Live writes: serve, journal, seal

`rete serve` accepts a manifest, which closes the write loop:

```sh
rete serve mygraph.rete-manifest.json          # SPARQL 1.1 Protocol + Update
```

Updates append to a plain-text journal (`<manifest>.changes`, one `+`/`-`
N-Quads line per change — the write-ahead log) while queries keep answering
from memory; the segments are never touched. **Sealing** is the checkpoint:

```sh
rete manifest seal mygraph.rete-manifest.json  # stop the server first
```

`seal` nets the journal per quad (the last op wins), builds the net additions
as a fresh segment and the net deletions as a tombstone segment, appends one
log entry, and truncates the journal. Restarting the server on the sealed
manifest reproduces the exact same state — now durable in content-addressed
segments instead of a replay log. Repeat forever; `compact` when the log gets
long.

## Semantics in short

| operation | how |
|---|---|
| add quads | append an entry with `adds` |
| delete quads | append an entry with `dels` (tombstone `.rete`) |
| update a quad | one entry: old quad in `dels`, new quad in `adds` |
| re-add after delete | later `adds` beats the older tombstone |
| named graphs | preserved — segments hold quads, not just triples |
| detect change | `generation` counter (one small-file poll, never the data) |
| verify | every segment checked against `{size, blake3_16}` before use |
| consolidate | `compact` → one `.rete`, deterministic (same fold ⇒ same hash) |

## Limitations (prototype honesty)

- **The fold is materialized per open.** `manifest query` and `serve` load
  every segment and re-assemble one in-memory image — O(total quads), like
  `rete serve` has always worked. Right for living datasets up to a few
  million quads; wrong for multi-GB catalogs. A lazy multi-segment view that
  keeps the base file range-read is future work; until then, `compact` is the
  bridge back to the serverless read path. For one base edited locally,
  `rete local` already reads that way (see
  [above](#editing-a-local-file-without-a-server)).
- **The per-query image skips the pyramid and text index** (fast open). Use
  `compact` to get a full artifact with semantic zoom back.
- **One writer for the journal.** `rete serve`'s journal is a single-writer text file, and `seal` and `serve` must not run concurrently. Version-1 manifests are single-writer too. Many writers publishing segments is what [version 2](#concurrent-writers-version-2) is for.
- **Writing needs a local file or an `s3://` manifest.** Segments may be `http(s)://` URLs (they are fetched and verified), but a version-1 manifest is read and written as a local file, and a version-2 head only on local disk or in an S3-compatible bucket.
- **No cleanup yet.** Nothing deletes old revisions, superseded segments or the objects of a lost race; that is a retention decision for later.
