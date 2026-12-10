//! `rete manifest` — a **writable logical graph** as an ordered log of
//! immutable `.rete` segments (see `rete_core::manifest` for the model).
//!
//! The workflow the subcommands cover:
//!
//! ```text
//! rete manifest init  g.rete-manifest.json base.rete     # start the log
//! rete manifest add   g.rete-manifest.json --adds d.rete # append a session's segment
//! rete serve          g.rete-manifest.json               # live SPARQL 1.1 + Update (journal)
//! rete manifest seal  g.rete-manifest.json               # journal → adds + tombstone segments
//! rete manifest query g.rete-manifest.json "SELECT …"    # the fold, queried as ONE graph
//! rete manifest compact g.rete-manifest.json             # fold the log → one fresh .rete
//! rete manifest migrate g.rete-manifest.json             # version 1 → version 2, in place
//! ```
//!
//! Two manifest versions share these commands. **Version 1** is one JSON file
//! with one writer at a time. **Version 2** (`init --manifest-version 2`, or
//! `migrate`, or any `s3://` manifest) is a head that names an immutable
//! revision; writers publish through [`publish::commit`] and may run
//! concurrently, on local disk or against an S3-compatible bucket. A version-1
//! build refuses a version-2 head ([`legacy_add`] is that build's write path).
//!
//! Queries here are **pattern-level correct** across segments (unlike
//! `rete federate`'s query-level UNION): the fold is re-assembled into one
//! in-memory image with a single dictionary, so joins spanning segments — a
//! delta adding a triple about a base entity — resolve. That re-assembly is
//! O(total quads) per open: right for the living-dataset scale `rete serve`
//! already targets, not for multi-GB catalogs (their lazy multi-segment view
//! is future work; `compact` is the bridge).
//!
//! Segments are verified against the manifest's `{size, blake3_16}` pins
//! before use (the same contract `datasets.lock.json` uses), so a swapped or
//! truncated segment fails loudly, never silently returns fewer rows.

mod publish;
mod s3;
mod store;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use rete_core::ingest::{assemble_dataset_with_opts, RawQuad};
use rete_core::manifest::{fold_entry, Document, LogEntry, Manifest, SegmentRef, WriteOutcome};
use rete_core::{eval_query, Header, Rete, HEADER_LEN};
use serde_json::json;

use crate::commands::card::hex16;
use crate::commands::range_source::is_url;
use crate::commands::render::print_query_output;
use publish::{Intent, Layout, Op, Staged, StagedSource};
use store::{HeadPut, LocalStore, Store};

/// Exit status of a write that did not simply succeed: 10 when the request
/// had already been committed earlier (the receipt printed is the original),
/// 11 on a conflict. Plain success is 0, any other failure 1.
#[derive(Debug)]
pub(crate) struct ExitWith(pub u8);

impl std::fmt::Display for ExitWith {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "exit status {}", self.0)
    }
}

impl std::error::Error for ExitWith {}

/// Exit status for "already committed".
pub(crate) const EXIT_ALREADY_COMMITTED: u8 = 10;
/// Exit status for "conflict".
pub(crate) const EXIT_CONFLICT: u8 = 11;

/// Flags every version-2 write shares.
#[derive(clap::Args, Debug, Clone)]
pub(crate) struct WriteOpts {
    /// Name this request (1-128 of A-Z a-z 0-9 . _ : -). Retry with the same
    /// id after a lost answer: if the first try was committed you get its
    /// original receipt instead of a second commit. Default: a fresh id.
    #[arg(long, value_name = "ID")]
    pub request_id: Option<String>,
    /// How many times a lost race on the head may be retried.
    #[arg(long, default_value_t = 8, value_name = "N")]
    pub retries: u32,
    /// Print the receipt as JSON.
    #[arg(long)]
    pub json: bool,
}

/// Does this source name a manifest rather than a `.rete`? (Extension-based:
/// manifests are JSON documents, segments never are.)
pub(crate) fn is_manifest_path(source: &str) -> bool {
    source.ends_with(".json")
}

fn open_store(manifest: &str) -> anyhow::Result<Box<dyn Store>> {
    if manifest.starts_with("s3://") {
        Ok(Box::new(s3::S3Store::open(manifest)?))
    } else {
        Ok(Box::new(LocalStore::new(manifest)))
    }
}

fn is_s3(manifest: &str) -> bool {
    manifest.starts_with("s3://")
}

/// The version of the manifest at `path`: `None` when there is none.
fn version_of(store: &dyn Store, path: &str) -> anyhow::Result<Option<u64>> {
    let Some((bytes, _)) = store.read_head()? else {
        return Ok(None);
    };
    let text = String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("{path}: not UTF-8"))?;
    Ok(Some(
        match Document::parse(&text).map_err(|e| anyhow::anyhow!("{path}: {e}"))? {
            Document::V1(_) => 1,
            Document::V2(_) => 2,
        },
    ))
}

fn name_of(manifest: &str) -> String {
    let file = manifest.rsplit(['/', '\\']).next().unwrap_or(manifest);
    file.trim_end_matches(".json")
        .trim_end_matches(".rete-manifest")
        .to_string()
}

/// A segment's pin from its bytes: size and the content hash in the header.
fn pin_of(bytes: &[u8], url: &str) -> anyhow::Result<SegmentRef> {
    anyhow::ensure!(bytes.len() >= HEADER_LEN, "{url}: too short to be a .rete");
    let header = Header::from_bytes(&bytes[..HEADER_LEN])
        .map_err(|e| anyhow::anyhow!("{url}: bad header: {e}"))?;
    Ok(SegmentRef {
        url: url.to_string(),
        size: bytes.len() as u64,
        blake3_16: hex16(&header.content_hash),
    })
}

/// Describe a segment for the manifest: its size and the 16-byte blake3
/// content hash every `.rete` carries at header bytes 8..24. `as_written` is
/// stored (relative URLs stay relative), `rel` is what the store opens.
fn describe_segment(store: &dyn Store, rel: &str, as_written: &str) -> anyhow::Result<SegmentRef> {
    let size = store.len(rel)?;
    let head = store.read_range(rel, 0, HEADER_LEN as u64)?;
    let header =
        Header::from_bytes(&head).map_err(|e| anyhow::anyhow!("{rel}: bad header: {e}"))?;
    Ok(SegmentRef {
        url: as_written.to_string(),
        size,
        blake3_16: hex16(&header.content_hash),
    })
}

/// Check a segment still is the exact artifact the manifest pinned. A mismatch
/// means the file was replaced or truncated — results over it would be wrong.
fn verify_segment(store: &dyn Store, seg: &SegmentRef) -> anyhow::Result<()> {
    let actual = describe_segment(store, &seg.url, &seg.url)?;
    if actual.size != seg.size || actual.blake3_16 != seg.blake3_16 {
        anyhow::bail!(
            "segment {} does not match its manifest pin: \
             size {} vs pinned {}, blake3_16 {} vs pinned {}",
            seg.url,
            actual.size,
            seg.size,
            actual.blake3_16,
            seg.blake3_16
        );
    }
    Ok(())
}

/// Every quad (default + named graphs) of a segment image, term-level.
fn quads_of_image(bytes: &[u8], what: &str) -> anyhow::Result<Vec<RawQuad>> {
    let rete = Rete::open(bytes).map_err(|e| anyhow::anyhow!("{what}: {e}"))?;
    let mut out: Vec<RawQuad> = Vec::new();
    rete.dump_each(None, |s, p, o| {
        out.push((s.to_string(), p.to_string(), o.to_string(), None));
    });
    let graphs: Vec<String> = rete.graph_names().iter().map(|g| g.to_string()).collect();
    for g in graphs {
        rete.dump_each(Some(&g), |s, p, o| {
            out.push((s.to_string(), p.to_string(), o.to_string(), Some(g.clone())));
        });
    }
    Ok(out)
}

/// Load one pinned segment: read it, check the pin, decode its quads.
fn load_segment_quads(store: &dyn Store, seg: &SegmentRef) -> anyhow::Result<Vec<RawQuad>> {
    let bytes = store.read_all(&seg.url)?;
    let actual = pin_of(&bytes, &seg.url)?;
    if actual.size != seg.size || actual.blake3_16 != seg.blake3_16 {
        anyhow::bail!(
            "segment {} does not match its manifest pin: \
             size {} vs pinned {}, blake3_16 {} vs pinned {}",
            seg.url,
            actual.size,
            seg.size,
            actual.blake3_16,
            seg.blake3_16
        );
    }
    quads_of_image(&bytes, &seg.url)
}

/// The ordered fold `(visible ∖ dels) ∪ adds` of a resolved manifest.
fn fold(store: &dyn Store, m: &Manifest) -> anyhow::Result<BTreeSet<RawQuad>> {
    let mut visible: BTreeSet<RawQuad> = BTreeSet::new();
    for entry in &m.log {
        let dels = match &entry.dels {
            Some(seg) => load_segment_quads(store, seg)?,
            None => Vec::new(),
        };
        let adds = match &entry.adds {
            Some(seg) => load_segment_quads(store, seg)?,
            None => Vec::new(),
        };
        fold_entry(&mut visible, dels, adds);
    }
    Ok(visible)
}

/// Resolve the manifest once (head → revision), failing when there is none.
fn snapshot(store: &dyn Store, path: &str, at: Option<&str>) -> anyhow::Result<publish::Snapshot> {
    publish::resolve(store, &Layout::of(path), at)
        .map_err(|e| anyhow::anyhow!("{path}: {e:#}"))?
        .ok_or_else(|| anyhow::anyhow!("cannot read manifest {path}: no such manifest"))
}

/// The manifest's visible graph: resolve the head once, verify every pinned
/// segment, then apply the ordered fold entry by entry.
pub(crate) fn visible_quads(manifest_path: &str) -> anyhow::Result<BTreeSet<RawQuad>> {
    let store = open_store(manifest_path)?;
    let snap = snapshot(&*store, manifest_path, None)?;
    fold(&*store, &snap.manifest)
}

/// Assemble the fold into one queryable in-memory image. Pyramid and text
/// index off: this image is per-invocation and only needs to answer queries
/// fast, exactly like `rete serve`'s rebuild.
fn assemble(quads: Vec<RawQuad>) -> anyhow::Result<Rete> {
    let (image, _stats) = assemble_dataset_with_opts(quads, false, false, None, |_, _| Vec::new());
    Ok(Rete::open(&image)?)
}

/// Build a plain segment (no pyramid, no text index) from quads.
fn build_segment_image(quads: Vec<RawQuad>, what: &str) -> anyhow::Result<Vec<u8>> {
    let (image, stats) = rete_core::ingest::assemble_dataset_with_opts_algo_quad(
        quads,
        false,
        false,
        None,
        rete_core::PyramidAlgo::Louvain,
        |_, _| Vec::new(),
    );
    super::v06::finish_recorded(image, what, &stats)
}

/// Fold `m` into one fresh, full artifact (pyramid on unless `no_pyramid`),
/// pinned at its content-addressed key. Returns the bytes to stage.
fn build_compacted(
    store: &dyn Store,
    layout: &Layout,
    m: &Manifest,
    no_pyramid: bool,
) -> anyhow::Result<(Vec<u8>, SegmentRef)> {
    let quads: Vec<RawQuad> = fold(store, m)?.into_iter().collect();
    let (image, stats) = rete_core::ingest::assemble_dataset_with_opts_algo_quad(
        quads,
        !no_pyramid,
        false,
        None,
        rete_core::PyramidAlgo::Louvain,
        |_, _| Vec::new(),
    );
    let image = super::v06::finish_recorded(image, "manifest compact", &stats)?;
    let probe = pin_of(&image, "")?;
    let seg = SegmentRef {
        url: layout.segment_key(&probe.blake3_16, false),
        size: probe.size,
        blake3_16: probe.blake3_16,
    };
    Ok((image, seg))
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

/// Print the outcome of a version-2 write and turn it into an exit status.
fn finish(
    report: publish::Report,
    store: &dyn Store,
    as_json: bool,
    elapsed: std::time::Duration,
) -> anyhow::Result<()> {
    let (status, code) = match &report.outcome {
        WriteOutcome::Committed(_) => ("committed", 0),
        WriteOutcome::AlreadyCommitted(_) => ("already_committed", EXIT_ALREADY_COMMITTED),
        WriteOutcome::Conflict { .. } => ("conflict", EXIT_CONFLICT),
    };
    if as_json {
        let mut out = json!({
            "schemaVersion": crate::JSON_SCHEMA_VERSION,
            "status": status,
            "request_id": report.request_id,
            "kind": format!("{:?}", report.kind).to_lowercase(),
            "attempts": report.attempts,
            "rebased_over": report.rebased_over,
            "elapsed_ms": elapsed.as_millis() as u64,
        });
        match &report.outcome {
            WriteOutcome::Committed(r) | WriteOutcome::AlreadyCommitted(r) => {
                out["revision"] = json!(r.revision);
                out["generation"] = json!(r.generation);
            }
            WriteOutcome::Conflict { expected, current } => {
                out["expected"] = json!(expected);
                out["current"] = json!(current);
            }
        }
        if let Some(s) = store.stats() {
            out["store"] = json!({
                "requests": s.requests,
                "bytes_fetched": s.bytes_fetched,
                "bytes_sent": s.bytes_sent,
            });
        }
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        match &report.outcome {
            WriteOutcome::Committed(r) => println!(
                "committed revision {} (generation {}), request {}",
                r.revision, r.generation, r.request_id
            ),
            WriteOutcome::AlreadyCommitted(r) => println!(
                "already committed: revision {} (generation {}), request {}",
                r.revision, r.generation, r.request_id
            ),
            WriteOutcome::Conflict { expected, current } => {
                println!(
                    "conflict: based on revision {}, the head is at {}",
                    expected.as_deref().unwrap_or("(none)"),
                    current.as_deref().unwrap_or("(none)")
                );
                eprintln!(
                    "the head moved and this change cannot be merged automatically; \
                     read the new revision, recompute the change and try again"
                );
            }
        }
    }
    if code == 0 {
        Ok(())
    } else {
        Err(ExitWith(code).into())
    }
}

// ---------------------------------------------------------------------------
// Staging inputs
// ---------------------------------------------------------------------------

/// A segment named on the command line, ready to publish. A local file is
/// read, pinned, and (for additions) has its blank nodes scoped to the
/// request; an absolute http(s) URL is pinned in place.
fn stage_input(
    store: &dyn Store,
    layout: &Layout,
    source: &str,
    is_dels: bool,
    scope_request: Option<&str>,
) -> anyhow::Result<Staged> {
    if is_url(source) {
        let pin = describe_segment(store, source, source)?;
        return Ok(Staged {
            seg: pin.clone(),
            original: pin,
            source: StagedSource::Remote,
        });
    }
    let bytes = std::fs::read(source).map_err(|e| anyhow::anyhow!("cannot read {source}: {e}"))?;
    stage_bytes(layout, bytes, source, is_dels, scope_request)
}

fn stage_bytes(
    layout: &Layout,
    bytes: Vec<u8>,
    label: &str,
    is_dels: bool,
    scope_request: Option<&str>,
) -> anyhow::Result<Staged> {
    let original = pin_of(&bytes, label)?;
    let mut bytes = bytes;
    if let Some(id) = scope_request {
        let quads = quads_of_image(&bytes, label)?;
        let (scoped, changed) = publish::scope_blank_nodes(quads, id);
        if changed {
            bytes = build_segment_image(publish::sorted(scoped), "manifest segment")?;
        }
    }
    let pin = pin_of(&bytes, "")?;
    let seg = SegmentRef {
        url: layout.segment_key(&pin.blake3_16, is_dels),
        size: pin.size,
        blake3_16: pin.blake3_16,
    };
    Ok(Staged {
        seg,
        original,
        source: StagedSource::Bytes(bytes),
    })
}

/// The request id a write will use, decided before anything is staged (the
/// blank-node scope derives from it).
fn request_id_for(opts: &WriteOpts) -> String {
    opts.request_id
        .clone()
        .unwrap_or_else(publish::new_request_id)
}

// ---------------------------------------------------------------------------
// Version-1 write path (also what an older build does)
// ---------------------------------------------------------------------------

/// Read a **version-1** manifest. Anything else — a version-2 head included —
/// is refused: this is the reader an older build has.
fn legacy_load(store: &dyn Store, path: &str) -> anyhow::Result<(Manifest, store::Tag)> {
    let (bytes, tag) = store
        .read_head()?
        .ok_or_else(|| anyhow::anyhow!("cannot read manifest {path}: no such manifest"))?;
    let text = String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("{path}: not UTF-8"))?;
    let m = Manifest::parse(&text).map_err(|e| anyhow::anyhow!("{path}: {e}"))?;
    Ok((m, tag))
}

/// Replace a version-1 manifest if it still is the one that was read.
fn legacy_store(
    store: &dyn Store,
    path: &str,
    m: &Manifest,
    tag: Option<&store::Tag>,
) -> anyhow::Result<()> {
    match store.cas_head(m.to_json_pretty().as_bytes(), tag)? {
        HeadPut::Done => Ok(()),
        _ => anyhow::bail!("{path} changed while it was being updated; run the command again"),
    }
}

/// Append one entry to a version-1 manifest (`rete manifest add` on v1).
fn legacy_add(manifest_path: &str, adds: Option<&str>, dels: Option<&str>) -> anyhow::Result<()> {
    let store = LocalStore::new(manifest_path);
    let (mut m, tag) = legacy_load(&store, manifest_path)?;
    let entry = LogEntry {
        adds: adds.map(|u| describe_segment(&store, u, u)).transpose()?,
        dels: dels.map(|u| describe_segment(&store, u, u)).transpose()?,
    };
    m.log.push(entry);
    m.generation += 1;
    legacy_store(&store, manifest_path, &m, Some(&tag))?;
    println!(
        "{manifest_path}: appended log entry #{} (generation {})",
        m.log.len(),
        m.generation
    );
    Ok(())
}

fn refuse_v2_flags(opts: &WriteOpts, expected: Option<&str>, path: &str) -> anyhow::Result<()> {
    if opts.request_id.is_some() || expected.is_some() || opts.json {
        anyhow::bail!(
            "{path} is a version-1 manifest: --request-id, --expected-revision and --json \
             need version 2 (`rete manifest migrate`)"
        );
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

fn intent_for(opts: &WriteOpts, id: String, expected: Option<&str>) -> Intent {
    Intent {
        explicit_id: opts.request_id.is_some(),
        request_id: id,
        expected: expected.map(str::to_ascii_lowercase),
        retries: opts.retries,
    }
}

/// `rete manifest init <manifest> <base.rete>` — start a log with one entry.
/// `version` 2 creates a head and a first revision (and is the only choice
/// for an `s3://` manifest).
pub(crate) fn init(
    manifest_path: &str,
    base: &str,
    name: Option<&str>,
    version: u8,
    opts: &WriteOpts,
) -> anyhow::Result<()> {
    let name = name
        .map(str::to_string)
        .unwrap_or_else(|| name_of(manifest_path));
    let store = open_store(manifest_path)?;
    if version == 2 || is_s3(manifest_path) {
        let started = std::time::Instant::now();
        let layout = Layout::of(manifest_path);
        let id = request_id_for(opts);
        let staged = stage_input(&*store, &layout, base, false, None)?;
        let report = publish::commit(
            &*store,
            &layout,
            &name,
            Op::Init { base: staged },
            &intent_for(opts, id, None),
        )?;
        return finish(report, &*store, opts.json, started.elapsed());
    }
    refuse_v2_flags(opts, None, manifest_path)?;
    if Path::new(manifest_path).exists() {
        anyhow::bail!("{manifest_path} already exists — `add` appends to an existing manifest");
    }
    let seg = describe_segment(&*store, base, base)?;
    let m = Manifest {
        name,
        generation: 1,
        log: vec![LogEntry {
            adds: Some(seg.clone()),
            dels: None,
        }],
    };
    legacy_store(&*store, manifest_path, &m, None)?;
    println!(
        "initialized {manifest_path} (generation 1)\n  adds {} ({} bytes, blake3 {})",
        seg.url, seg.size, seg.blake3_16
    );
    Ok(())
}

/// `rete manifest add` — append one log entry (a session's built segment,
/// and/or a tombstone file) and bump the generation.
pub(crate) fn add(
    manifest_path: &str,
    adds: Option<&str>,
    dels: Option<&str>,
    expected: Option<&str>,
    opts: &WriteOpts,
) -> anyhow::Result<()> {
    if adds.is_none() && dels.is_none() {
        anyhow::bail!("nothing to add: pass --adds and/or --dels");
    }
    let store = open_store(manifest_path)?;
    match version_of(&*store, manifest_path)? {
        None => anyhow::bail!("cannot read manifest {manifest_path}: no such manifest"),
        Some(1) => {
            refuse_v2_flags(opts, expected, manifest_path)?;
            legacy_add(manifest_path, adds, dels)
        }
        Some(_) => {
            let started = std::time::Instant::now();
            let layout = Layout::of(manifest_path);
            let id = request_id_for(opts);
            let adds = adds
                .map(|u| stage_input(&*store, &layout, u, false, Some(&id)))
                .transpose()?;
            let dels = dels
                .map(|u| stage_input(&*store, &layout, u, true, None))
                .transpose()?;
            let report = publish::commit(
                &*store,
                &layout,
                "",
                Op::Batch { adds, dels },
                &intent_for(opts, id, expected),
            )?;
            finish(report, &*store, opts.json, started.elapsed())
        }
    }
}

/// `rete manifest migrate` — turn a version-1 manifest into a version-2 head.
pub(crate) fn migrate(manifest_path: &str, opts: &WriteOpts) -> anyhow::Result<()> {
    anyhow::ensure!(
        !is_s3(manifest_path),
        "migrate works on a local version-1 manifest; an s3:// manifest is always version 2"
    );
    let started = std::time::Instant::now();
    let store = open_store(manifest_path)?;
    let report = publish::migrate(&*store, &Layout::of(manifest_path), opts.request_id.clone())?;
    finish(report, &*store, opts.json, started.elapsed())
}

/// `rete manifest status` — the log, and whether every pinned segment still
/// verifies. `--count` additionally runs the full fold for the quad count.
pub(crate) fn status(
    manifest_path: &str,
    count: bool,
    as_json: bool,
    revision: Option<&str>,
) -> anyhow::Result<()> {
    let store = open_store(manifest_path)?;
    let snap = snapshot(&*store, manifest_path, revision)?;
    let m = &snap.manifest;
    let mut rows = Vec::new();
    let mut all_ok = true;
    for (i, entry) in m.log.iter().enumerate() {
        for (seg, is_dels) in [(&entry.adds, false), (&entry.dels, true)] {
            let Some(seg) = seg else { continue };
            let verified = verify_segment(&*store, seg);
            all_ok &= verified.is_ok();
            rows.push((i, is_dels, seg.clone(), verified));
        }
    }
    let visible = if count {
        Some(fold(&*store, m)?.len())
    } else {
        None
    };
    if as_json {
        let out = json!({
            "schemaVersion": crate::JSON_SCHEMA_VERSION,
            "name": m.name,
            "version": snap.version,
            "revision": snap.revision,
            "parent": snap.parent,
            "request_id": snap.request_id,
            "generation": m.generation,
            "entries": m.log.len(),
            "verified": all_ok,
            "visible_quads": visible,
            "segments": rows.iter().map(|(i, is_dels, seg, v)| json!({
                "entry": i,
                "role": if *is_dels { "dels" } else { "adds" },
                "url": seg.url,
                "size": seg.size,
                "blake3_16": seg.blake3_16,
                "ok": v.is_ok(),
                "error": v.as_ref().err().map(|e| e.to_string()),
            })).collect::<Vec<_>>(),
        });
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        println!(
            "{} — generation {}, {} log entr{}{}",
            m.name,
            m.generation,
            m.log.len(),
            if m.log.len() == 1 { "y" } else { "ies" },
            snap.revision
                .as_deref()
                .map(|r| format!(", revision {r}"))
                .unwrap_or_default()
        );
        for (i, is_dels, seg, verified) in &rows {
            let role = if *is_dels { "dels" } else { "adds" };
            let state = match verified {
                Ok(()) => "ok".to_string(),
                Err(e) => format!("MISMATCH — {e}"),
            };
            println!(
                "  [{i}] {role} {} ({} bytes, blake3 {}) {state}",
                seg.url, seg.size, seg.blake3_16
            );
        }
        if let Some(n) = visible {
            println!("  visible quads: {n}");
        }
    }
    if !all_ok {
        anyhow::bail!("one or more segments no longer match their manifest pins");
    }
    Ok(())
}

/// `rete manifest query` — SPARQL over the fold, **as one graph**: one merged
/// dictionary, so joins across segments resolve (`federate`'s per-source UNION
/// cannot do that). The head is read once; everything after is immutable.
pub(crate) fn query(
    manifest_path: &str,
    query: &str,
    as_json: bool,
    entail: bool,
    revision: Option<&str>,
) -> anyhow::Result<()> {
    let store = open_store(manifest_path)?;
    let snap = snapshot(&*store, manifest_path, revision)?;
    let visible = fold(&*store, &snap.manifest)?;
    let quads: Vec<RawQuad> = visible.into_iter().collect();
    let n = quads.len();
    let mut rete = assemble(quads)?;
    rete.set_service_client(Box::new(super::service_http::HttpServiceClient));
    let eval = if entail {
        rete_core::eval_query_reasoned
    } else {
        eval_query
    };
    let result = eval(&rete, query).map_err(|e| anyhow::anyhow!("{e}"))?;
    print_query_output(&result, as_json);
    eprintln!("(fold: {n} visible quads)");
    if let Some(s) = store.stats() {
        eprintln!(
            "(store: {} requests, {} bytes fetched)",
            s.requests, s.bytes_fetched
        );
    }
    Ok(())
}

/// Parse one journal line (`+ <nquads>` / `- <nquads>`) — the format
/// `rete serve` appends (see `commands::serve`).
fn parse_journal_line(line: &str, at: &str) -> anyhow::Result<(bool, RawQuad)> {
    let (op, payload) = line.split_at(1);
    let add = match op {
        "+" => true,
        "-" => false,
        other => anyhow::bail!("{at}: unknown journal op {other:?} (expected + or -)"),
    };
    let mut quads = rete_core::ingest::parse_quads(payload.trim_start())
        .map_err(|e| anyhow::anyhow!("{at}: {e}"))?;
    match quads.len() {
        1 => Ok((add, quads.pop().expect("len checked"))),
        n => anyhow::bail!("{at}: journal line held {n} statements"),
    }
}

/// `rete manifest seal` — the WAL checkpoint: net the journal per quad (last
/// op wins), build the net additions as a fresh segment and the net deletions
/// as a tombstone segment, append one log entry, truncate the journal.
///
/// Stop `rete serve` first: seal and serve are both journal writers, and the
/// journal is single-writer by design.
pub(crate) fn seal(
    manifest_path: &str,
    journal: Option<&str>,
    out_dir: Option<&str>,
    expected: Option<&str>,
    opts: &WriteOpts,
) -> anyhow::Result<()> {
    let journal_path = journal
        .map(str::to_string)
        .unwrap_or_else(|| format!("{manifest_path}.changes"));
    if !Path::new(&journal_path).exists() {
        println!("nothing to seal: no journal at {journal_path}");
        return Ok(());
    }
    // Net the journal per quad, in order: the LAST op on a quad wins. A quad
    // added then deleted within the chunk nets to a tombstone — conservative
    // and correct whether or not an earlier segment holds it (deleting an
    // absent quad is a no-op in the fold).
    let journal_text = std::fs::read_to_string(&journal_path)?;
    let mut net: BTreeMap<RawQuad, bool> = BTreeMap::new();
    for (i, line) in journal_text.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let (add, quad) = parse_journal_line(line, &format!("{journal_path}:{}", i + 1))?;
        net.insert(quad, add);
    }
    if net.is_empty() {
        println!("nothing to seal: journal at {journal_path} is empty");
        return Ok(());
    }
    let adds: Vec<RawQuad> = net
        .iter()
        .filter(|(_, &add)| add)
        .map(|(q, _)| q.clone())
        .collect();
    let dels: Vec<RawQuad> = net
        .iter()
        .filter(|(_, &add)| !add)
        .map(|(q, _)| q.clone())
        .collect();

    let store = open_store(manifest_path)?;
    if version_of(&*store, manifest_path)? == Some(1) {
        refuse_v2_flags(opts, expected, manifest_path)?;
        return legacy_seal(manifest_path, &journal_path, out_dir, adds, dels);
    }
    anyhow::ensure!(
        out_dir.is_none(),
        "--dir applies to version-1 manifests; a version-2 manifest stages its segments next to the head"
    );
    let started = std::time::Instant::now();
    let layout = Layout::of(manifest_path);
    // A seal that is interrupted after publishing but before the journal is
    // truncated must not publish twice: its request id is kept next to the
    // journal, bound to the journal's content.
    let journal_hash = store::tag_of(journal_text.as_bytes());
    let request_file = format!("{journal_path}.request");
    let id = match (&opts.request_id, std::fs::read_to_string(&request_file)) {
        (Some(id), _) => id.clone(),
        (None, Ok(saved)) => match saved.split_once('\n') {
            Some((id, hash)) if hash.trim() == journal_hash => id.to_string(),
            _ => publish::new_request_id(),
        },
        (None, Err(_)) => publish::new_request_id(),
    };
    std::fs::write(&request_file, format!("{id}\n{journal_hash}\n"))?;
    let adds = if adds.is_empty() {
        None
    } else {
        let image = build_segment_image(adds, "manifest segment")?;
        Some(stage_bytes(
            &layout,
            image,
            "journal adds",
            false,
            Some(&id),
        )?)
    };
    let dels = if dels.is_empty() {
        None
    } else {
        let image = build_segment_image(dels, "manifest segment")?;
        Some(stage_bytes(&layout, image, "journal dels", true, None)?)
    };
    let report = publish::commit(
        &*store,
        &layout,
        "",
        Op::Batch { adds, dels },
        &Intent {
            explicit_id: true,
            ..intent_for(opts, id, expected)
        },
    )?;
    let landed = matches!(
        report.outcome,
        WriteOutcome::Committed(_) | WriteOutcome::AlreadyCommitted(_)
    );
    if landed {
        // The manifest carries the changes; an interrupted run before this
        // truncation finds its own request in history and truncates then.
        std::fs::write(&journal_path, "")?;
        let _ = std::fs::remove_file(&request_file);
    }
    finish(report, &*store, opts.json, started.elapsed())
}

fn legacy_seal(
    manifest_path: &str,
    journal_path: &str,
    out_dir: Option<&str>,
    adds: Vec<RawQuad>,
    dels: Vec<RawQuad>,
) -> anyhow::Result<()> {
    let store = LocalStore::new(manifest_path);
    let (mut m, tag) = legacy_load(&store, manifest_path)?;
    let dir = out_dir
        .map(PathBuf::from)
        .unwrap_or_else(|| manifest_dir(manifest_path));
    std::fs::create_dir_all(&dir)?;
    let gen = m.generation + 1;

    let mut entry = LogEntry {
        adds: None,
        dels: None,
    };
    let mut built = Vec::new();
    for (quads, is_dels) in [(adds, false), (dels, true)] {
        if quads.is_empty() {
            continue;
        }
        let n = quads.len();
        let image = build_segment_image(quads, "manifest segment")?;
        let pin = pin_of(&image, "")?;
        let hash = pin.blake3_16.clone();
        let suffix = if is_dels { ".tomb.rete" } else { ".rete" };
        let file_name = format!("{}-g{gen}-{}{suffix}", m.name, &hash[..8]);
        let path = dir.join(&file_name);
        std::fs::write(&path, &image)?;
        let seg = SegmentRef {
            url: file_name.clone(),
            size: pin.size,
            blake3_16: hash,
        };
        if is_dels {
            entry.dels = Some(seg);
        } else {
            entry.adds = Some(seg);
        }
        built.push(format!(
            "  {} {} ({n} quad{})",
            if is_dels { "dels" } else { "adds" },
            file_name,
            if n == 1 { "" } else { "s" }
        ));
    }

    m.log.push(entry);
    m.generation = gen;
    legacy_store(&store, manifest_path, &m, Some(&tag))?;
    // The manifest now carries the changes; an interrupted run before this
    // truncation re-seals the same content into identically-hashed segments.
    std::fs::write(journal_path, "")?;
    println!("sealed journal into generation {gen}:");
    for line in built {
        println!("{line}");
    }
    Ok(())
}

/// The directory segment-relative URLs of a version-1 manifest resolve against.
fn manifest_dir(manifest_path: &str) -> PathBuf {
    Path::new(manifest_path)
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// `rete manifest compact` — fold the whole log into ONE fresh `.rete`
/// (pyramid on: this is a durable artifact, not a per-query image), then
/// reset the manifest to a single entry. Superseded segments are left in
/// place — delete them once no reader still uses the old generation.
///
/// Version 2: the fold is pinned to the revision the head names when the
/// build starts; if the head moved by the time it is done, the proposal is
/// dropped (its staged objects stay for a later cleanup) and the build
/// starts again on the new revision.
pub(crate) fn compact(
    manifest_path: &str,
    output: Option<&str>,
    no_pyramid: bool,
    opts: &WriteOpts,
) -> anyhow::Result<()> {
    let store = open_store(manifest_path)?;
    match version_of(&*store, manifest_path)? {
        None => anyhow::bail!("cannot read manifest {manifest_path}: no such manifest"),
        Some(1) => {
            refuse_v2_flags(opts, None, manifest_path)?;
            legacy_compact(manifest_path, output, no_pyramid)
        }
        Some(_) => {
            anyhow::ensure!(
                output.is_none(),
                "--output applies to version-1 manifests; a version-2 compaction is stored at its content-addressed key"
            );
            let started = std::time::Instant::now();
            let layout = Layout::of(manifest_path);
            let id = request_id_for(opts);
            let report = publish::commit(
                &*store,
                &layout,
                "",
                Op::Compact { no_pyramid },
                &intent_for(opts, id, None),
            )?;
            finish(report, &*store, opts.json, started.elapsed())
        }
    }
}

fn legacy_compact(
    manifest_path: &str,
    output: Option<&str>,
    no_pyramid: bool,
) -> anyhow::Result<()> {
    let store = LocalStore::new(manifest_path);
    let (mut m, tag) = legacy_load(&store, manifest_path)?;
    let folded_entries = m.log.len();
    let quads: Vec<RawQuad> = fold(&store, &m)?.into_iter().collect();
    let n = quads.len();
    let (image, stats) = rete_core::ingest::assemble_dataset_with_opts_algo_quad(
        quads,
        !no_pyramid,
        false,
        None,
        rete_core::PyramidAlgo::Louvain,
        |_, _| Vec::new(),
    );
    let image = super::v06::finish_recorded(image, "manifest compact", &stats)?;
    let pin = pin_of(&image, "")?;
    let hash = pin.blake3_16.clone();
    let gen = m.generation + 1;

    let dir = manifest_dir(manifest_path);
    let (path, url) = match output {
        Some(out) => (PathBuf::from(out), out.to_string()),
        None => {
            let file_name = format!("{}-g{gen}-{}.rete", m.name, &hash[..8]);
            (dir.join(&file_name), file_name)
        }
    };
    std::fs::write(&path, &image)?;

    m.log = vec![LogEntry {
        adds: Some(SegmentRef {
            url,
            size: pin.size,
            blake3_16: hash,
        }),
        dels: None,
    }];
    m.generation = gen;
    legacy_store(&store, manifest_path, &m, Some(&tag))?;
    println!(
        "compacted {folded_entries} log entr{} into {} ({n} quads, {} bytes) — generation {gen}\n\
         superseded segments were left in place; remove them once no reader needs them",
        if folded_entries == 1 { "y" } else { "ies" },
        path.display(),
        image.len()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quads_to_segment(dir: &Path, name: &str, nq: &str) -> PathBuf {
        let quads = rete_core::ingest::parse_quads(nq).unwrap();
        let image = build_segment_image(quads, "test").unwrap();
        let path = dir.join(name);
        std::fs::write(&path, image).unwrap();
        path
    }

    fn opts() -> WriteOpts {
        WriteOpts {
            request_id: None,
            retries: 4,
            json: false,
        }
    }

    /// An older build only knows version 1. Its write path must refuse a
    /// version-2 head and leave every byte of it alone.
    #[test]
    fn the_version_1_write_path_refuses_a_version_2_head() {
        let dir = tempfile::tempdir().unwrap();
        let base = quads_to_segment(
            dir.path(),
            "base.rete",
            "<http://ex/a> <http://ex/p> <http://ex/b> .\n",
        );
        let manifest = dir.path().join("g.rete-manifest.json");
        let m = manifest.to_str().unwrap();
        init(m, base.to_str().unwrap(), None, 2, &opts()).unwrap();
        let before = std::fs::read(&manifest).unwrap();
        let revisions: Vec<_> = std::fs::read_dir(dir.path().join("g.rete-manifest.d/rev"))
            .unwrap()
            .collect();

        let extra = quads_to_segment(
            dir.path(),
            "extra.rete",
            "<http://ex/b> <http://ex/p> <http://ex/c> .\n",
        );
        let err = legacy_add(m, Some(extra.to_str().unwrap()), None).unwrap_err();
        assert!(err.to_string().contains("version 2 not supported"), "{err}");
        assert!(legacy_load(&LocalStore::new(m), m).is_err());
        let store = LocalStore::new(m);
        let err = legacy_seal(m, "none.changes", None, vec![], vec![]).unwrap_err();
        assert!(err.to_string().contains("version 2 not supported"), "{err}");
        drop(store);

        assert_eq!(std::fs::read(&manifest).unwrap(), before);
        assert_eq!(
            std::fs::read_dir(dir.path().join("g.rete-manifest.d/rev"))
                .unwrap()
                .count(),
            revisions.len()
        );
    }
}
