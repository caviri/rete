# Concurrent graph writes in Rete

**Goal.** Two programs on one machine can open the same RDF snapshot directly, commit atomic SPARQL updates and read consistent snapshots. A subsequent milestone lets harvesters publish independently from different machines.

**Delivery order.** Start with embedded local editing in Rust and the CLI. Use SQLite WAL to serialize updates before evaluating their WHERE clauses. Export a standalone snapshot for distribution. Conditional publication on R2 follows as a separate milestone.

**Baseline.** Rete at `01d27c23` already supports an ordered log of additions and tombstones, cross-segment joins, a text update journal, sealing, and compaction. Manifest publication currently assumes one writer. Opening a manifest materializes its visible quads. [Manifest contract](../../manifest.md) · [Manifest commands](../../../crates/rete-cli/src/commands/manifest.rs) · [Live server](../../../crates/rete-cli/src/commands/serve.rs)

## Milestone 1 — Direct-open local editing

- Provide `LocalGraph::open`, `update`, `query` and `snapshot` to Rust programs. Expose the same operations through `rete local update`, `query` and `snapshot`.
- Open the immutable base and store the most recent membership of edited quads in an adjacent SQLite database. Pin it to the base content hash. Enable WAL with full synchronous commits and acquire the write transaction before evaluating the update.
- Give every request a private working set. Commit its changes in one transaction. On any evaluation or storage error discard the working set. Scope new blank nodes to their insertion operation.
- Pin a read snapshot per query. Exports go to a new standalone file. Keep independent processes on the same local filesystem and base path.
- Acceptance tests cover concurrent increments from 10 to 12, concurrent first-open, rollback, named graphs, distinct blank nodes, reads and export during a writer transaction, earlier snapshots, and refusal to apply edits to a replaced base.
- Scale boundary for the first implementation: an edited view is materialized in RAM. Measure startup time and peak memory before choosing a lazy overlay.

## Milestone 2 — Publish immutable segments concurrently

### 1. Define a commit and a stable snapshot

- [ ] Extend `crates/rete-core/src/manifest.rs` with an opt-in version 2 manifest. The mutable head identifies an immutable revision. Each revision records its parent, generation, request ID, request fingerprint and the segment pins needed to resolve its graph. A compaction revision retains its parent. Readers resolve the head once per query and use immutable references thereafter.
- [ ] Define the writer result as **committed** (revision and generation), **already committed** (the original receipt), or **conflict** (expected and current revisions). Allocate the request ID before sending. Bind it to the original operation and segment contents so a retry can find a prior success even after another writer commits or compacts. Reusing the ID for another operation is an error.
- [ ] Keep v1 readable and make migration explicit. Perform the upgrade with legacy writers stopped. Verify that an older CLI refuses to modify the v2 head. Keep historical revisions and referenced segments throughout the first release so an open reader and a delayed retry both have a defined lifetime.

### 2. Implement one publication rule for local disk and R2

- [ ] In `crates/rete-cli/src/commands/manifest.rs`, stage segments and the candidate revision at immutable keys before publishing the head. Use the entire content identifier in generated keys. A referenced artifact must be durable before the head points to it. Route initialization, append, seal and compaction through the same conditional publication operation.
- [ ] For local disk, take a cross-process lock on a stable sibling path, re-read the head under the lock, compare the expected revision, then atomically replace the head. Use a unique temporary file and platform-appropriate durability barriers. Test replacement on Windows and Linux while another process opens the manifest.
- [ ] For R2, read the head and its ETag from the storage origin. Create the first head with `If-None-Match: *` and advance it with `If-Match`. A failed precondition triggers a fresh read. An ambiguous response triggers a lookup of the request ID in committed history. Expose expected revision and request ID through `ManifestCommand` in the CLI command parser. [R2 conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)
- [ ] Pin compaction to one input revision. If the head moves during the build, discard the proposed head change and retry against the new revision. Leave unpublished objects eligible for later cleanup. Automatic garbage collection is a separate retention decision.

### 3. Limit automatic retries to operations with a safe merge

| Incoming change based on an older revision | First-release behavior |
|---|---|
| Unconditional insert-only batch, with only unconditional inserts since its base | Rebase and retry within a bounded budget. Duplicate RDF quads collapse under set semantics. |
| Two input batches both use the blank-node label `_:b0` | Scope newly introduced blank nodes to their originating batch before publication. Preserve identity within a batch and on retry. |
| Delete, replacement, graph clear, conditional SPARQL update, or an intervening change whose semantics are unknown | Return a conflict. The caller can read the new revision and recompute the operation. |
| Retry of an already committed request after a timeout | Return its original receipt, including when the head has since advanced. |

- [ ] Put these cases in `crates/rete-cli/tests/manifest_cli.rs`. Also test named-graph boundaries and a cross-segment join before and after compaction. Explicitly exercise two editors replacing the same old status with different values. The second receives a conflict and the graph contains one replacement.
- [ ] **Release gate.** Start two independent writer processes at the same revision and hold them at a barrier before publication. Verify that both insert-only batches appear exactly once, a pinned reader sees its original result, and retry after a lost response returns the original receipt. Repeat against an isolated R2 prefix to verify the provider's conditional-write behavior.

## Follow-up — Share local edits through the server and manifest

The legacy HTTP server has its own text journal. An optional direct-open server mode should use the same embedded API as local programs. Import old journals explicitly and atomically, preserving the input until recovery is verified. To publish incremental edits while writers continue, introduce a transaction history or equivalent frozen delta plus a sequence number. The first milestone stores net edits and exports complete snapshots.

For online sealing, pin the input manifest revision and the highest committed sequence, build immutable segments from that cut, and conditionally publish both the segments and watermark. Keep journal changes on conflict. Test interruption on either side of publication while update 101 commits during a seal through 100.

## Verification and scaling decision

Run the focused integration suites with `docker compose run --rm dev cargo test -p rete-cli --test local_cli --test manifest_cli --test serve_cli`. Add core manifest round-trip and ordering tests to `rete-core`. Exercise real R2 publication separately from the deterministic local concurrency suite.

Measure commit latency, conflict and retry counts, manifest cold-open time, bytes fetched and peak memory at 1, 10 and 100 segments with the same total quad count. The existing fold is the correctness reference. Use the measurements to choose a compaction threshold and decide whether a lazy multi-segment reader is worth building.
