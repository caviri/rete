//! `rete merge` — fold several `.rete` files into one, without going back
//! through text.
//!
//! # Why this exists
//!
//! A sharded dataset is built by splitting the source and running one build per
//! shard. Consolidating it into a single file used to mean rebuilding from the
//! original input: re-running whatever produced the RDF (for OpenAIRE, ~110 GB of
//! Parquet through a converter), re-parsing every line, and re-deriving the
//! dictionary from raw strings. That is the whole build again, and the source is
//! not always still on disk.
//!
//! Merging reads the SHARDS instead — dictionary-encoded and compressed, so
//! roughly a quarter of the bytes for OpenAIRE — and skips conversion and RDF
//! parsing outright.
//!
//! # What it does NOT save
//!
//! Not the sorting. It would be nice to claim the shards are already sorted and
//! a k-way merge yields sorted output for free, but that is false for this
//! format: the dictionary is HDT-style, with `shared` (a term used as BOTH
//! subject and object), `subject-only` and `object-only` sections, and IDs are
//! assigned per section. A term that is subject-only in shard A and object-only
//! in shard B becomes SHARED in the merge — it changes section, so its ID moves
//! non-monotonically against its neighbours and their relative order can invert.
//! Only a merge that recomputed the shared set up front and then re-derived every
//! permutation could exploit ordering, and it would still have to sort five of
//! the six.
//!
//! So the honest description is: this skips the conversion and the parse, and
//! feeds the SAME memory-bounded external builder the raw path uses. The sorting
//! is unchanged, and it spills to disk exactly as it would have.
//!
//! # Memory
//!
//! Bounded on both ends, by the one `--memory-budget-mb`. Each input is opened
//! by range — never read whole, whatever its size — and walked with
//! `Rete::dump_batch`, whose entire resume state is one subject id; its
//! dictionary, tile and block caches are capped to a quarter of the budget
//! ([`reader_share`]), and each named graph's index is dropped once the graph
//! is walked. The builder's chunk phase, which runs while the inputs are
//! read, takes the rest; its later phases the whole budget. Merging files far
//! larger than RAM is the point.
//!
//! # The card
//!
//! With a card, the merged file gets the **full** one, exactly as
//! `rete build --memory-budget-mb` writes it: derived from the merged file's
//! own sorted sections once they are done, its starter queries run against
//! them, the card and the build record going into the card region of the one
//! file the merge writes ([`crate::commands::build::full_card_hook`]). The inputs' own cards are not
//! read into it: a shard's title, description or coherence verdict describes
//! the shard, so the curated half comes from `--card-file` and the curated
//! flags alone, and the build record names the shards it folded (file name,
//! size, BLAKE3).
use rete_core::ingest::RawQuad;
use rete_core::Rete;
use std::path::Path;

use crate::commands::buildinfo;
use crate::commands::card::{self, CardArgs};
use crate::commands::progress;
use rete_core::build_progress::{self as live, Stat, Ticker, Unit};

/// Quads per `dump_batch` call. Same reasoning as the wasm cursor's batch: big
/// enough that the per-call overhead disappears, small enough that the transient
/// buffer stays trivial next to the builder's own budget.
const BATCH: usize = 10_000;

/// The share of `--memory-budget-mb` the walk of the inputs gets (G22): the
/// open shard's dictionary chunk cache, index tile cache and raw block cache
/// are capped to it, and the builder's chunk phase — the only phase that runs
/// while a shard is open — sizes itself to the rest. A quarter, between
/// 64 MiB and 1 GiB.
///
/// Up to 0.4.1 a shard was opened like any local file: read whole when small
/// (its decoded dictionary and every permutation resident, about seven times
/// the file), or lazily with no cap on its caches, and with every named
/// graph's index kept once walked. None of it was in the budget: two halves of
/// the OpenCitations sample merged at 3,026 MiB with a budget of 2,000.
pub(crate) fn reader_share(budget: u64) -> u64 {
    (budget / 4).clamp(64 << 20, 1 << 30)
}

/// Open one input for the walk: always by range, never read whole, with its
/// caches capped to `share` bytes.
pub(crate) fn open_input(path: &str, share: u64) -> anyhow::Result<Rete> {
    crate::commands::range_source::open_local_ranged(path, Some(share))
}

/// Push every quad of one opened `.rete` into `visit`, graph by graph.
///
/// `dump_batch` cuts batches on a subject boundary and reports `done`, so this
/// resumes with a `u32` rather than holding a scan open across calls. Like
/// `rete export`, it charges the named-graph directory it walks to the
/// reader's share and drops each named graph's index once the graph is done,
/// so a shard of many graphs holds one graph's tiles at a time.
pub(crate) fn stream_file<E>(
    rete: &mut Rete,
    label: &str,
    share: u64,
    visit: &mut dyn FnMut(RawQuad) -> Result<(), E>,
) -> Result<u64, E> {
    // The default graph, then the named graphs. A quad-index file's named
    // graphs come out of one pass over their tiles (`dump_named_quads`): no
    // list of the graphs' names (43 M of them are gigabytes) and no view per
    // graph. A per-graph file (kind 5) has no such pass and walks its graphs.
    rete.set_memory_budget(Some(share));
    let mut total: u64 = 0;
    let mut slots: Vec<Option<String>> = vec![None];
    if rete.header().has_quad_index() {
        // Counted by the pass below.
    } else {
        // Listing the graphs walked the directory, which stays resident: it is
        // charged to the reader's share.
        slots.extend(rete.graph_names().iter().map(|g| Some((*g).to_string())));
        rete.set_memory_budget(Some(share));
    }
    for slot in slots {
        let mut cursor = 0u32;
        loop {
            let (triples, next, done) = rete.dump_batch(slot.as_deref(), cursor, BATCH);
            for (s, p, o) in triples {
                visit((s, p, o, slot.clone()))?;
                total += 1;
            }
            cursor = next;
            if done {
                break;
            }
        }
        if let Some(g) = &slot {
            rete.release_named_graph(g);
        }
    }
    if rete.header().has_quad_index() {
        let mut named = 0u64;
        let pass = rete.dump_named_quads(BATCH, &mut |q| {
            named += 1;
            visit(q)
        })?;
        debug_assert!(pass, "a quad-index file has a scan");
        total += named;
    }
    eprintln!("merge: {label} contributed {total} quad(s)");
    Ok(total)
}

/// Hash one input for the build record: its size and the BLAKE3 of its bytes
/// as stored, in one sequential read (the walk reads it by range, in index
/// order, so it cannot be hashed on the way).
fn hash_input(path: &str, tap: &buildinfo::InputTap) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let file = std::fs::File::open(path).map_err(|e| anyhow::anyhow!("{path}: {e}"))?;
    let mut reader = std::io::BufReader::with_capacity(1 << 20, progress::CountingRead(file));
    let mut hasher = tap.hasher.borrow_mut();
    let n = std::io::copy(&mut reader, &mut *hasher).map_err(|e| anyhow::anyhow!("{path}: {e}"))?;
    tap.bytes.set(n);
    eprintln!(
        "merge: hashed {path} ({:.1} MB) in {:.1} s",
        n as f64 / 1e6,
        started.elapsed().as_secs_f64()
    );
    Ok(())
}

/// The names of the inputs whose own card carries curated fields (title,
/// licence, description, …) — the fields a merge does not carry over.
fn inputs_with_curated_cards(inputs: &[String]) -> Vec<String> {
    inputs
        .iter()
        .filter(|path| {
            crate::commands::range_source::LocalRangeReader::open(path)
                .ok()
                .and_then(|r| card::load_card_and_build_ranged(&r).ok())
                .and_then(|read| read.card)
                .is_some_and(|c| !card::CardInput::from_card(&c).is_empty())
        })
        .map(|p| buildinfo::file_name(p))
        .collect()
}

/// `rete merge a.rete b.rete … -o out.rete`
pub(crate) fn merge_cmd(
    inputs: &[String],
    output: &str,
    memory_budget_mb: u64,
    tmp_dir: Option<&str>,
    card_args: CardArgs,
    measure_costs: bool,
) -> anyhow::Result<()> {
    if inputs.is_empty() {
        anyhow::bail!("merge needs at least one input .rete file");
    }
    for i in inputs {
        if i == "-" {
            anyhow::bail!(
                "merge reads .rete files, not stdin — a .rete is read by range, not streamed"
            );
        }
        if !Path::new(i).exists() {
            anyhow::bail!("no such file: {i}");
        }
    }
    if inputs.iter().any(|i| i == output) {
        anyhow::bail!("refusing to overwrite an input ({output} is also an input)");
    }
    // Build conditions (kind-7 section, outside the content hash), with a card
    // only: the flags in force, the inputs by name, size and BLAKE3, then —
    // once the merged file is on disk — the counts, the spill, the card's
    // costs and every phase's time. Timed from here.
    let tapped: Vec<(&str, &'static str)> = inputs.iter().map(|i| (i.as_str(), "rete")).collect();
    let rec = std::rc::Rc::new(buildinfo::Recorder::start(&tapped[..]));

    // The merged file carries the UNION of its inputs' permutation sets: an
    // all-lean merge stays lean, and one full input is enough to keep the
    // merge-join orders that input's queries relied on. `merge` has no
    // `--permutations` of its own — it consolidates shards, it does not
    // re-decide how they were built.
    // The named-graph layout follows the same rule: one quad-index input makes
    // the merge a quad-index file (its readers are new enough by construction).
    let mut perms_bits = rete_core::PermSet::CORE.bits();
    // Likewise the label index: kept when any input carries one. The merged
    // file always carries a SCHEMA section, as `rete build` writes. And the
    // named-graph layout: a quad-index input makes a quad-index merge.
    let mut label_index = false;
    // Format 0x06 stores named graphs in the quad index only.
    let graphs = rete_core::GraphLayout::Quad;
    let budget = memory_budget_mb.saturating_mul(1 << 20);
    let share = reader_share(budget);
    // What the walk will read, for `--progress`: every input's statements.
    let mut statements = 0u64;
    let mut named = false;
    // Inputs with a blob section: their stored files are read back as the
    // base64 literals they stand for, so the merge keeps every one, inline.
    let mut blob_inputs = Vec::new();
    // Sealed inputs: merge reads their values with the keys given and seals the
    // merged file again, under the same plan (slots, keys, sealed predicates).
    let mut seal_plan: Option<rete_core::seal::SealPlan> = None;
    for path in inputs {
        let rete = open_input(path, share)?;
        statements += rete.header().quad_count;
        named |= rete.header().has_quads();
        perms_bits |= rete.header().perms.bits();
        label_index |= rete.has_label_index();
        if rete.dictionary().blobs().is_some() {
            blob_inputs.push(path.as_str());
        }
        if let Some(p) = crate::commands::seal::plan_of_file(&rete, path, "merge")? {
            if seal_plan.as_ref().is_some_and(|first| *first != p) {
                anyhow::bail!(
                    "merge: the sealed inputs have different seal plans (their slots, keys, sealed predicates or base64 slot differ); merge sealed inputs of one plan"
                );
            }
            if let Some(k) = p.first_key() {
                rec.key_inputs(k);
            }
            seal_plan = Some(p);
        }
    }
    if !blob_inputs.is_empty() {
        eprintln!(
            "merge: {} store files in a blob section; the merged file keeps them as \
             xsd:base64Binary literals in its dictionary, without a blob section",
            blob_inputs.join(", ")
        );
    }
    if seal_plan.is_some() {
        eprintln!(
            "merge: sealed inputs are read with their keys and the merged file is sealed again under the same plan: \
the same predicates and base64 values of every input are sealed"
        );
    }
    // One plan per command, kept for the life of the process (see `BuildSections`).
    let seal_static: Option<&'static rete_core::seal::SealPlan> =
        seal_plan.clone().map(|p| &*Box::leak(Box::new(p)));

    // The inputs' own cards are not carried (see the module docs): say so when
    // one of them has curated fields that the merged file will not.
    let curated_inputs = inputs_with_curated_cards(inputs);
    if !curated_inputs.is_empty() {
        let what = if card_args.requested() {
            "the merged card's curated fields come from --card-file and the curated flags only"
        } else {
            "the merged file has no card unless --card-file (or --card) gives it one"
        };
        eprintln!(
            "merge: the cards of {} carry curated fields; a merge does not carry an input's \
             card: {what}",
            curated_inputs.join(", ")
        );
    }

    let perms = rete_core::PermSet::from_bits(perms_bits).map_err(|e| anyhow::anyhow!("{e}"))?;
    let curated = if card_args.requested() {
        Some(card::load_curated(&card_args)?)
    } else {
        None
    };
    let flags = crate::commands::build::RecordFlags {
        command: "merge",
        format: None,
        no_pyramid: true,
        pyramid_algo: rete_core::PyramidAlgo::Louvain,
        text_index: None,
        materialize: false,
        reason: false,
        sections: crate::commands::build::BuildSections {
            label_index,
            schema: true,
            derive_iris: true,
            blobs: None,
            seal: seal_static,
            spatial_index: false,
            vector_index: None,
            blobs_dir: None,
            csr: None,
        },
        perms,
        graphs,
        collapse_graphs: false,
        strict: false,
        surface: Default::default(),
        type_predicate: None,
        measure_costs,
        memory_budget_mb: Some(memory_budget_mb),
        card_args: &card_args,
    };
    let wants_card = curated.is_some();
    let info = {
        let mut info = buildinfo::new_build_info(flags.params(None));
        rec.begin(&mut info);
        std::rc::Rc::new(std::cell::RefCell::new(info))
    };
    let outcome = std::rc::Rc::new(crate::commands::build::CardOutcome::default());
    let card_from_image = Some(crate::commands::build::full_card_hook(
        info.clone(),
        curated,
        measure_costs,
        memory_budget_mb,
        rec.clone(),
        rete_core::IriReport::default,
        outcome.clone(),
        "merge",
    ));
    progress::plan(crate::commands::build::external_plan(
        progress::Kind::Merge,
        !rec.taps.is_empty(),
        named,
        false,
        flags.sections,
        wants_card,
        measure_costs,
        perms,
    ));
    if !rec.taps.is_empty() {
        let bytes = inputs
            .iter()
            .take(buildinfo::MAX_INPUTS_LISTED)
            .map(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0))
            .sum();
        live::begin(
            rete_core::build_trace::Phase::Read,
            Some(bytes),
            Unit::Bytes,
        );
    }
    for (path, tap) in inputs
        .iter()
        .zip(&rec.taps)
        .take(buildinfo::MAX_INPUTS_LISTED)
    {
        hash_input(path, tap)?;
    }
    if !rec.taps.is_empty() {
        rec.lap(rete_core::build_trace::Phase::Read);
    }

    eprintln!("merge: {} input file(s) -> {output}", inputs.len());
    if perms != rete_core::PermSet::ALL {
        eprintln!(
            "merge: every input is {}-permutation; the merged file will be too",
            perms.len()
        );
    }
    let out_path = Path::new(output).to_path_buf();
    let read = rec.statements_read.clone();
    let stats = rete_core::extbuild::build_external(
        |visit| {
            live::set_total(Some(statements), Unit::Statements);
            let mut ticker = Ticker::new();
            let mut counted = |q: RawQuad| {
                read.set(read.get() + 1);
                ticker.tick(1);
                if read.get() & 0xFFF == 0 {
                    live::set_stat(Stat::Statements, read.get());
                }
                visit(q)
            };
            for path in inputs {
                // By range, behind a block cache, with every cache capped to
                // the reader's share: a shard of any size is walked inside it.
                let mut rete = open_input(path, share).map_err(|e| {
                    rete_core::extbuild::ExtBuildError::Ingest(rete_core::ingest::IngestError::Io(
                        format!("{path}: {e}"),
                    ))
                })?;
                stream_file(&mut rete, path, share, &mut counted)?;
                // A shard that lost bytes to a failed read would silently shrink
                // the merged graph, which is worse than failing.
                if rete.index_incomplete() {
                    return Err(rete_core::extbuild::ExtBuildError::Ingest(
                        rete_core::ingest::IngestError::Io(format!(
                            "{path}: reads failed during the walk — the merge would be short"
                        )),
                    ));
                }
            }
            Ok(())
        },
        &out_path,
        rete_core::extbuild::ExternalBuildOptions {
            resume: None,
            memory_budget: budget,
            tmp_dir: tmp_dir.map(std::path::PathBuf::from),
            // The card, when asked for, is derived from the merged sections
            // (`card_from_image`) into the one file the merge writes.
            metadata: Box::new(|_| Vec::new()),
            build_info: Vec::new(),
            perms,
            label_index,
            schema: true,
            type_override: None,
            text_index: None,
            graphs,
            // The open shard's capped caches, out of the chunk phase's share.
            input_memory: share,
            card_from_image,
            derive: Some(rete_core::derived::DeriveOpts::default()),
            pyramid: None,
            types_pyramid: false,
            // The inputs' stored files come back inline (see above); sealed ones
            // are sealed again, with every other base64Binary literal.
            blobs: None,
            seal: seal_plan,
            spatial_index: false,
            vector_index: None,
            blobs_dir: None,
            csr: None,
        },
    )
    .map_err(|e| anyhow::anyhow!("{e}"))?;
    crate::commands::build::finish_full_card(output, &info, &rec, &outcome, memory_budget_mb)?;

    let size = std::fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    progress::finish(stats.statements as u64, output);
    eprintln!(
        "merge: wrote {output}: {} statement(s), {} term(s), {:.2} MB",
        stats.statements,
        stats.terms,
        size as f64 / 1e6
    );
    Ok(())
}
