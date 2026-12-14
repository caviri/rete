//! `.rete` file assembly and reading (SPEC.md Â§4, Â§9).
//!
//! v0 layout:
//!
//! ```text
//! [0..1024)  header ([`crate::header::HEADER_LEN`])
//! [dict]     dictionary container: 4 front-coded sections
//! [index]    permutation container: 6 triple blocks (SPO/POS/OSP/SOP/PSO/OPS)
//! [pyramid]  summary meta (and, in future, tile directories)
//! [footer]   trailing magic
//! ```
//!
//! The header points at the dictionary container (`dictionary_offset/len`) and
//! the permutation container (`root_dir_offset/len`); routed readers can fetch a
//! single permutation payload from that container.

use crate::dictionary::Dictionary;
use crate::header::{
    Header, Section, SectionKind, FLAG_HAS_QUADS, FLAG_HAS_QUOTED_TRIPLES, FLAG_TILE_SYNOPSIS,
    HEADER_LEN, MAGIC,
};
use crate::index::{GraphIndex, IndexPermutation, Pattern, PermSet, NUM_PERMS};
use crate::meta::{ClassNode, CommunityDescriptor, LevelLinks, LevelRollup, PyramidMeta};
use crate::pyramid::{build_dendrogram, project_graph, Dendrogram, PyramidAlgo};
use crate::reader::RangeReader;
use crate::tiling::{choose_round_for_budget, summarize, SuperEdge};
use crate::triples::Triple;
use crate::varint::{read_uvarint, write_uvarint};

#[cfg(test)]
mod hardening_tests;

/// Default per-tile byte budget `T` (SPEC.md Â§7.1).
pub const DEFAULT_TILE_BUDGET: usize = 64 * 1024;

/// Build the encoded pyramid-meta section for a graph: cluster, pick a round
/// sized to `budget`, then emit the **summary** (quotient) graph. Returns
/// `(encoded_meta, pyramid_levels)`.
///
/// Per-community tiles are *not* stored: they would duplicate every triple, and
/// the exact ranged single-pattern path now routes into one permutation section
/// without that fourth copy. Physical community-tile directories are the next
/// storage step (SPEC Â§7.2).
pub fn build_pyramid_meta(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    budget: usize,
) -> (Vec<u8>, u16) {
    build_pyramid_meta_with(dict, triples, budget, None)
}

/// Like [`build_pyramid_meta`], but `type_override` forces the schema-pyramid's
/// type predicate (e.g. `wdt:P31`) instead of auto-detection. Uses the default
/// [`PyramidAlgo::Louvain`] community algorithm — byte-identical to before.
pub fn build_pyramid_meta_with(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    budget: usize,
    type_override: Option<&str>,
) -> (Vec<u8>, u16) {
    build_pyramid_meta_algo(dict, triples, budget, type_override, PyramidAlgo::Louvain)
}

/// Like [`build_pyramid_meta_with`], but selects the community [`PyramidAlgo`].
/// [`PyramidAlgo::Types`] partitions by `rdf:type` — the deterministic,
/// parallelizable alternative to Louvain (one linear pass, no modularity) that
/// still emits the full summary + `query_stats`; it falls back to Louvain when the
/// graph has no usable typing. Everything downstream of the dendrogram (round
/// choice, summary, schema pyramid, planner stats) is shared across algorithms.
pub fn build_pyramid_meta_algo(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    budget: usize,
    type_override: Option<&str>,
    algo: PyramidAlgo,
) -> (Vec<u8>, u16) {
    build_pyramid_meta_layout(
        dict,
        triples,
        budget,
        type_override,
        algo,
        PyramidLayout::Combined,
    )
}

/// What a pyramid-meta section carries besides the community summary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PyramidLayout {
    /// Everything, as every build up to 0.3.x wrote it: the summary, the
    /// per-community descriptors, the schema pyramid, `query_stats`, the
    /// characteristic sets and the bounded (8,192-entry) label block.
    #[default]
    Combined,
    /// Only what needs the community partition: the summary and the
    /// per-community descriptors. The schema, `query_stats` and the
    /// characteristic sets live in the SCHEMA section (kind 9) and the labels
    /// in the LABEL_INDEX section (kind 8) — what `rete build` writes.
    CommunityOnly,
}

/// Like [`build_pyramid_meta_algo`], choosing the [`PyramidLayout`].
pub fn build_pyramid_meta_layout(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    budget: usize,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    layout: PyramidLayout,
) -> (Vec<u8>, u16) {
    // Optional sub-phase timing (set RETE_BUILD_TIMING=1) — the pyramid build is
    // the dominant cost of a big `rete build`; this shows where inside it.
    // `Instant::now()` must stay behind the flag: `std::time` is unsupported on
    // `wasm32-unknown-unknown` and panics ("time not implemented"), so an
    // unconditional clock read would break every in-browser `build()`.
    let timing = std::env::var_os("RETE_BUILD_TIMING").is_some();
    let mut t = timing.then(std::time::Instant::now);
    let mut lap = |label: &str| {
        if let Some(t0) = &mut t {
            eprintln!(
                "  [pyramid] {label}: {:.0} ms",
                t0.elapsed().as_secs_f64() * 1000.0
            );
            *t0 = std::time::Instant::now();
        }
    };

    // The community partition — the only step that differs by algorithm.
    let louvain = |lap: &mut dyn FnMut(&str)| {
        let g = project_graph(dict, triples);
        lap("project_graph");
        let d = build_dendrogram(&g);
        lap("build_dendrogram (Louvain)");
        d
    };
    let dend = match algo {
        PyramidAlgo::Louvain => louvain(&mut lap),
        PyramidAlgo::Types => {
            match crate::schema_pyramid::build_type_dendrogram(dict, triples, type_override) {
                Some(d) => {
                    lap("build_type_dendrogram");
                    d
                }
                None => {
                    eprintln!(
                        "  [pyramid] --pyramid-algo types: no usable rdf:type \
                         predicate — falling back to louvain"
                    );
                    louvain(&mut lap)
                }
            }
        }
    };
    pyramid_meta_from(
        dict,
        triples,
        budget,
        type_override,
        layout,
        &dend,
        &mut lap,
    )
}

/// The `types` pyramid ([`PyramidAlgo::Types`]) without the fallback: `None`
/// when no subject has a usable type, where [`build_pyramid_meta_layout`]
/// runs Louvain instead. For the memory-bounded build, which can hold the
/// id-triples and a community per node but not what Louvain needs.
pub fn build_types_pyramid_meta(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    budget: usize,
    type_override: Option<&str>,
    layout: PyramidLayout,
) -> Option<(Vec<u8>, u16)> {
    let dend = crate::schema_pyramid::build_type_dendrogram(dict, triples, type_override)?;
    Some(pyramid_meta_from(
        dict,
        triples,
        budget,
        type_override,
        layout,
        &dend,
        &mut |_| {},
    ))
}

/// Everything downstream of the dendrogram, shared by the algorithms: the
/// round, the summary, and the layout's descriptors or schema, statistics and
/// labels.
fn pyramid_meta_from(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    budget: usize,
    type_override: Option<&str>,
    layout: PyramidLayout,
    dend: &Dendrogram,
    lap: &mut dyn FnMut(&str),
) -> (Vec<u8>, u16) {
    let round = choose_round_for_budget(dict, triples, dend, budget);
    lap("choose_round_for_budget");
    let summary = summarize(dict, triples, dend, round);
    lap("summarize");
    // Attach the v2 schema pyramid (the non-exclusive subClassOf DAG + per-level
    // type rollups + per-level lateral class relations + per-community
    // descriptors). Empty when the graph has no usable typing, in which case the
    // encoding stays byte-identical to a v1 pyramid-meta.
    if layout == PyramidLayout::CommunityOnly {
        // Descriptors only: the schema pyramid's other fields, the planner
        // stats, the shapes and the labels have sections of their own.
        let descriptors = crate::schema_pyramid::build_community_descriptors(
            dict,
            triples,
            dend,
            round,
            type_override,
        );
        lap("build_community_descriptors");
        let meta = PyramidMeta::new(round as u32, summary, &[]).with_schema(
            Vec::new(),
            Vec::new(),
            Vec::new(),
            descriptors,
            Vec::new(),
            Vec::new(),
            Vec::new(),
        );
        let out = (meta.encode(), dend.rounds() as u16);
        lap("encode");
        return out;
    }
    let sp =
        crate::schema_pyramid::build_schema_pyramid_with(dict, triples, dend, round, type_override);
    lap("build_schema_pyramid");
    let predicate_stats = compute_predicate_stats(triples);
    lap("compute_predicate_stats");
    let char_sets = compute_char_sets(triples);
    lap("compute_char_sets");
    let label_index = compute_label_index(dict, triples);
    lap("compute_label_index");
    let meta = PyramidMeta::new(round as u32, summary, &[])
        .with_schema(
            sp.class_hierarchy,
            sp.level_rollups,
            sp.level_links,
            sp.descriptors,
            sp.subclass_cycles,
            sp.disjoint_pairs,
            sp.equivalent_pairs,
        )
        .with_predicate_stats(predicate_stats)
        .with_char_sets(char_sets)
        .with_label_index(label_index);
    let out = (meta.encode(), dend.rounds() as u16);
    lap("encode");
    out
}

/// The label predicates a [`compute_label_index`] entry can come from — the
/// common "human-readable name of this subject" terms, angle-bracketed as the
/// dictionary stores them. Order is irrelevant (we union their ids). The same
/// list the LABEL_INDEX section's rule L1 uses.
const LABEL_PREDICATES: &[&str] = crate::label_index::DIRECT_LABEL_PREDICATES;

/// Build the bounded, **legacy** label block of a [`PyramidLayout::Combined`]
/// pyramid-meta (the LABEL_INDEX section, kind 8, replaces it): the display labels of
/// the most-connected labeled subjects, sorted by the label's lowercased form.
/// Ranking keeps autocomplete useful on a huge graph (the prominent entities
/// survive the bound); a graph with fewer than `MAX_LABELS` labels keeps them
/// all. Deterministic (degree, then subject id, then label) so builds are
/// reproducible. O(triples) transient memory, freed before the file is written.
fn compute_label_index(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
) -> Vec<crate::meta::LabelEntry> {
    use crate::terms::{is_literal, literal_lexical};
    use std::collections::{HashMap, HashSet};
    const MAX_LABELS: usize = 8192;

    // Resolve the label predicates that actually occur in this graph.
    let label_pids: HashSet<u32> = LABEL_PREDICATES
        .iter()
        .filter_map(|p| dict.predicate_id(p))
        .collect();
    if label_pids.is_empty() {
        return Vec::new();
    }
    // Subject degree (triple count) — the ranking used to bound the index.
    let mut degree: HashMap<u32, u32> = HashMap::new();
    for &(s, _p, _o) in triples {
        *degree.entry(s).or_insert(0) += 1;
    }
    // Candidate (subject, label) pairs, deduped on (subject, lowercased label).
    let mut seen: HashSet<(u32, String)> = HashSet::new();
    let mut candidates: Vec<(u32, String, u32)> = Vec::new(); // (degree, label, subject)
    for &(s, p, o) in triples {
        if !label_pids.contains(&p) {
            continue;
        }
        let Some(term) = dict.object_term(o) else {
            continue;
        };
        // a sealed value is a reference, nobody's label
        if !is_literal(&term) || crate::blob::is_ref_token(&term) {
            continue;
        }
        let Some(label) = literal_lexical(&term) else {
            continue;
        };
        if label.is_empty() {
            continue;
        }
        if seen.insert((s, label.to_lowercase())) {
            candidates.push((*degree.get(&s).unwrap_or(&0), label, s));
        }
    }
    // Keep the most-connected entities when over budget: rank by degree desc,
    // then subject asc, then label asc (deterministic).
    if candidates.len() > MAX_LABELS {
        candidates.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| a.2.cmp(&b.2))
                .then_with(|| a.1.cmp(&b.1))
        });
        candidates.truncate(MAX_LABELS);
    }
    // Final order: by lowercased label (search key), then label, then subject.
    candidates.sort_by(|a, b| {
        a.1.to_lowercase()
            .cmp(&b.1.to_lowercase())
            .then_with(|| a.1.cmp(&b.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    candidates
        .into_iter()
        .map(|(_deg, label, subject)| crate::meta::LabelEntry { label, subject })
        .collect()
}

/// Build the default-scope full-text index section (`token → subjects`) over
/// every literal object of `triples`: tokenize each literal into words and
/// record the subject that carries it. Empty when the graph has no literals.
/// This is the pre-0.4.0 index, byte for byte; the builds call
/// `text_index::build_section` with their scope (`--text-index-graphs`,
/// `--text-index-include`/`-exclude`). O(literal bytes) transient. The token
/// table is compressed with `writer_codec` (the reader decompresses with
/// `block_codec`).
pub fn compute_text_index(dict: &Dictionary, triples: &[(u32, u32, u32)]) -> Vec<u8> {
    crate::text_index::build_section(
        dict,
        &crate::text_index::TextIndexScope::default().words(),
        triples,
        std::iter::empty(),
        writer_codec(),
    )
}

/// The top entity **shapes** (characteristic sets): group subjects by the exact
/// set of predicates they carry, keep the most common. Bounded to `MAX_CHAR_SETS`
/// and sorted deterministically (by subject count, then predicate list) so the
/// encoding is reproducible. O(triples) transient memory.
fn compute_char_sets(triples: &[(u32, u32, u32)]) -> Vec<crate::meta::CharSet> {
    use std::collections::{BTreeSet, HashMap};
    const MAX_CHAR_SETS: usize = 128;
    let mut by_subject: HashMap<u32, BTreeSet<u32>> = HashMap::new();
    for &(s, p, _o) in triples {
        by_subject.entry(s).or_default().insert(p);
    }
    let mut shapes: HashMap<Vec<u32>, u64> = HashMap::new();
    for set in by_subject.into_values() {
        *shapes.entry(set.into_iter().collect()).or_insert(0) += 1;
    }
    let mut v: Vec<crate::meta::CharSet> = shapes
        .into_iter()
        .map(|(predicates, subjects)| crate::meta::CharSet {
            predicates,
            subjects,
        })
        .collect();
    v.sort_by(|a, b| {
        b.subjects
            .cmp(&a.subjects)
            .then_with(|| a.predicates.cmp(&b.predicates))
    });
    v.truncate(MAX_CHAR_SETS);
    v
}

/// Per-predicate cardinality for the cost-based planner, in one pass over the
/// triples (deduped, so a per-(subject,predicate) count is its distinct-object
/// count). Returned sorted by predicate id for a reproducible encoding. Holds a
/// transient `(subject -> count, object -> count)` map per predicate — O(triples)
/// memory, freed before the file is written.
fn compute_predicate_stats(triples: &[(u32, u32, u32)]) -> Vec<crate::meta::PredStat> {
    use std::collections::HashMap;
    #[allow(clippy::type_complexity)]
    let mut acc: HashMap<u32, (HashMap<u32, u32>, HashMap<u32, u32>, u64)> = HashMap::new();
    for &(s, p, o) in triples {
        let e = acc.entry(p).or_default();
        *e.0.entry(s).or_insert(0) += 1;
        *e.1.entry(o).or_insert(0) += 1;
        e.2 += 1;
    }
    let mut stats: Vec<crate::meta::PredStat> = acc
        .into_iter()
        .map(|(predicate, (subj, obj, count))| crate::meta::PredStat {
            predicate,
            count,
            distinct_subjects: subj.len() as u64,
            distinct_objects: obj.len() as u64,
            max_objects_per_subject: subj.values().copied().max().unwrap_or(0),
            max_subjects_per_object: obj.values().copied().max().unwrap_or(0),
        })
        .collect();
    stats.sort_by_key(|p| p.predicate);
    stats
}

/// No compression.
pub const CODEC_NONE: u8 = 0;
/// zstd compression (per section).
pub const CODEC_ZSTD: u8 = 1;
/// Fast Static Symbol Table (FSST) dictionary chunk compression (`--dict-codec fsst`).
pub const CODEC_FSST_ZSTD: u8 = 2;

#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum FileError {
    #[error("header: {0}")]
    Header(#[from] crate::header::HeaderError),
    #[error("malformed container: {0}")]
    Container(&'static str),
    #[error("unknown codec: {0}")]
    UnknownCodec(u8),
    #[error("decompression failed: {0}")]
    Decompress(std::io::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    /// A file that needs a feature this build does not have.
    #[error("unsupported .rete feature {0:?}: this Rete build does not know it")]
    Feature(String),
    /// A sealed file and the keys it was opened with.
    #[error("{0}")]
    Seal(String),
    /// An age-encrypted file that did not open (see [`crate::age`]).
    #[error(transparent)]
    Age(#[from] crate::age::AgeError),
}

/// The codec the writer uses: zstd when the `compression` feature is on, else
/// none. Reading honors whatever codec the header records (when supported).
pub fn writer_codec() -> u8 {
    if cfg!(feature = "compression") {
        CODEC_ZSTD
    } else {
        CODEC_NONE
    }
}

/// The dictionary chunk codec the writer uses: [`CODEC_FSST_ZSTD`] (`2`) when
/// [`crate::write_opts::DictCodec::Fsst`] is active, else [`writer_codec`].
pub fn writer_dict_codec() -> u8 {
    match crate::write_opts::dict_codec() {
        crate::write_opts::DictCodec::Fsst => CODEC_FSST_ZSTD,
        crate::write_opts::DictCodec::Default => writer_codec(),
    }
}

/// Intersection of two ascending-sorted, deduped id lists — the AND of two
/// posting lists in a multi-word text search. Linear merge, output sorted.
fn intersect_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0, 0);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

pub(crate) fn compress(codec: u8, bytes: &[u8]) -> Vec<u8> {
    match codec {
        // Level and frame shape are writer knobs (`crate::write_opts`); any
        // combination decodes with every conformant zstd decoder.
        #[cfg(feature = "compression")]
        CODEC_ZSTD => {
            let level = crate::write_opts::zstd_level();
            match crate::write_opts::frame_shape() {
                crate::write_opts::FrameShape::Stream => zstd::encode_all(bytes, level),
                crate::write_opts::FrameShape::Sized => zstd::bulk::compress(bytes, level),
            }
            .expect("zstd encode is infallible in-memory")
        }
        CODEC_FSST_ZSTD => crate::fsst::compress_one(bytes),
        _ => bytes.to_vec(),
    }
}

/// The streaming twin of [`compress`]: the same codec, level and frame shape,
/// read from `src` (exactly `src_len` bytes) and written to `dst`, for a
/// payload the memory-bounded build keeps on disk (the TEXT_INDEX token
/// table). A streaming frame is what `zstd::encode_all` writes, through the
/// same `Encoder`. A sized frame is told the source size up front
/// (`set_pledged_src_size`), so it picks the same small-input parameters and
/// records the same content size as `zstd::bulk::compress`, without holding
/// the payload. The encoder cuts blocks from its own input buffer, not from
/// how the input was handed to it, so how `src` hands out its bytes never
/// changes the output.
///
/// It equals [`compress`]'s one-shot output only while the payload fits the
/// level's window (4 MiB at level 9): past it the streaming encoder's ring
/// buffer wraps and it finds slightly different matches. A payload that one
/// writer streams and another holds whole must therefore go through
/// [`compress_streamed`] on the in-memory side — the token table does.
/// `text_index_spill` pins both facts.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn compress_to(
    codec: u8,
    src_len: u64,
    src: &mut dyn std::io::Read,
    dst: &mut dyn std::io::Write,
) -> std::io::Result<()> {
    match codec {
        #[cfg(feature = "compression")]
        CODEC_ZSTD => zstd_stream(src_len, src, dst),
        _ => {
            let _ = src_len;
            std::io::copy(src, dst).map(|_| ())
        }
    }
}

/// [`compress`] through the streaming encoder: byte for byte what
/// [`compress_to`] writes for the same payload, whatever its size. For the
/// in-memory writer of a payload the memory-bounded build compresses from
/// disk (the TEXT_INDEX token table), so the two builds write the same bytes
/// past the zstd window too. Below it this is [`compress`]'s output.
pub(crate) fn compress_streamed(codec: u8, bytes: &[u8]) -> Vec<u8> {
    match codec {
        #[cfg(feature = "compression")]
        CODEC_ZSTD => {
            let mut out = Vec::with_capacity(bytes.len() / 4 + 64);
            zstd_stream(bytes.len() as u64, &mut &bytes[..], &mut out)
                .expect("zstd encode is infallible in-memory");
            out
        }
        _ => bytes.to_vec(),
    }
}

/// The streaming zstd encoder at the writer's level and frame shape.
#[cfg(feature = "compression")]
fn zstd_stream(
    src_len: u64,
    src: &mut dyn std::io::Read,
    dst: &mut dyn std::io::Write,
) -> std::io::Result<()> {
    let mut enc = zstd::stream::Encoder::new(dst, crate::write_opts::zstd_level())?;
    if crate::write_opts::frame_shape() == crate::write_opts::FrameShape::Sized {
        enc.set_pledged_src_size(Some(src_len))?;
        enc.include_contentsize(true)?;
    }
    let copied = std::io::copy(src, &mut enc)?;
    if copied != src_len {
        return Err(std::io::Error::other(format!(
            "zstd stream: {copied} bytes read, {src_len} announced"
        )));
    }
    enc.finish()?;
    Ok(())
}

pub(crate) fn decompress(codec: u8, bytes: &[u8]) -> Result<Vec<u8>, FileError> {
    match codec {
        CODEC_NONE => Ok(bytes.to_vec()),
        // Native (the `compression` feature — always on for the CLI, off for
        // wasm) decodes through the C `zstd` library, the same one
        // [`compress`] encodes with. It is roughly 2× the pure-Rust decoder
        // and speeds every read path, not just export; the multi-pass tight
        // budget of a bounded export (`--memory-budget-mb`) re-decodes the
        // dictionary, so a faster decoder is the single largest lever there.
        // A valid zstd frame decodes to the same bytes under any conformant
        // decoder, so the output is byte-for-byte what `ruzstd` produced.
        #[cfg(feature = "compression")]
        CODEC_ZSTD => zstd::decode_all(bytes).map_err(FileError::Decompress),
        // Pure-Rust decode so a target WITHOUT a C toolchain (wasm, or a
        // `--no-default-features` build) can still read compressed files.
        // This is the ONLY decode path wasm ever compiles — the C `zstd`
        // crate is gated behind `compression`, which wasm never enables.
        #[cfg(not(feature = "compression"))]
        CODEC_ZSTD => {
            use std::io::Read;
            let mut dec = ruzstd::decoding::StreamingDecoder::new(bytes)
                .map_err(|e| FileError::Decompress(std::io::Error::other(e.to_string())))?;
            let mut out = Vec::new();
            dec.read_to_end(&mut out).map_err(FileError::Decompress)?;
            Ok(out)
        }
        CODEC_FSST_ZSTD => crate::fsst::decompress(bytes),
        other => Err(FileError::UnknownCodec(other)),
    }
}

/// The `Frame_Content_Size` a zstd frame header declares (RFC 8878 §3.1.1.1),
/// or `None` when the frame does not state it (or `bytes` is not a zstd
/// frame). Reads the header only.
pub(crate) fn zstd_frame_content_size(b: &[u8]) -> Option<u64> {
    if b.len() < 5 || b[..4] != [0x28, 0xB5, 0x2F, 0xFD] {
        return None;
    }
    let fhd = b[4];
    let fcs_flag = fhd >> 6;
    let single_segment = fhd & 0x20 != 0;
    let did_size = [0usize, 1, 2, 4][(fhd & 0x03) as usize];
    let mut pos = 5 + usize::from(!single_segment) + did_size;
    let fcs_size = match (fcs_flag, single_segment) {
        (0, false) => return None,
        (0, true) => 1,
        (1, _) => 2,
        (2, _) => 4,
        _ => 8,
    };
    let f = b.get(pos..pos + fcs_size)?;
    pos += fcs_size;
    let _ = pos;
    let mut v = 0u64;
    for (i, x) in f.iter().enumerate() {
        v |= (*x as u64) << (8 * i);
    }
    Some(if fcs_size == 2 { v + 256 } else { v })
}

/// [`decompress`] with the output bounded by `max` bytes: a frame whose header
/// declares more is refused before any decoding, and a frame that does not
/// declare its size is decoded at most `max + 1` bytes far and refused past
/// `max`. Format `0x06` records each section's largest block, so a corrupt or
/// hostile frame cannot make a reader allocate more than the writer did.
pub(crate) fn decompress_bounded(codec: u8, bytes: &[u8], max: u64) -> Result<Vec<u8>, FileError> {
    let too_big = |n: u64| {
        FileError::Decompress(std::io::Error::other(format!(
            "a block of {n} bytes exceeds its section's {max}-byte maximum"
        )))
    };
    match codec {
        CODEC_NONE => {
            if bytes.len() as u64 > max {
                return Err(too_big(bytes.len() as u64));
            }
            Ok(bytes.to_vec())
        }
        CODEC_ZSTD => {
            let declared = zstd_frame_content_size(bytes);
            if let Some(n) = declared.filter(|&n| n > max) {
                return Err(too_big(n));
            }
            #[cfg(feature = "compression")]
            {
                if let Some(n) = declared {
                    // One-shot into exactly the declared size: a frame that
                    // lies about it fails here instead of growing the buffer.
                    return zstd::bulk::decompress(bytes, n as usize)
                        .map_err(FileError::Decompress);
                }
                use std::io::Read;
                let mut out = Vec::new();
                let mut dec = zstd::stream::read::Decoder::with_buffer(bytes)
                    .map_err(FileError::Decompress)?;
                dec.window_log_max(27).map_err(FileError::Decompress)?;
                dec.take(max.saturating_add(1))
                    .read_to_end(&mut out)
                    .map_err(FileError::Decompress)?;
                if out.len() as u64 > max {
                    return Err(too_big(out.len() as u64));
                }
                Ok(out)
            }
            #[cfg(not(feature = "compression"))]
            {
                use std::io::Read;
                let dec = ruzstd::decoding::StreamingDecoder::new(bytes)
                    .map_err(|e| FileError::Decompress(std::io::Error::other(e.to_string())))?;
                let mut out = Vec::new();
                dec.take(max.saturating_add(1))
                    .read_to_end(&mut out)
                    .map_err(FileError::Decompress)?;
                if out.len() as u64 > max {
                    return Err(too_big(out.len() as u64));
                }
                Ok(out)
            }
        }
        CODEC_FSST_ZSTD => crate::fsst::decompress_bounded(bytes, max),
        other => Err(FileError::UnknownCodec(other)),
    }
}

/// The decompressed length of one stored block — from its frame header when
/// it states it, else by decoding it (bounded by `ceiling`). What the `0x06`
/// writer records as a section's largest block.
pub(crate) fn block_raw_len(codec: u8, bytes: &[u8], ceiling: u64) -> Result<u64, FileError> {
    match codec {
        CODEC_NONE => Ok(bytes.len() as u64),
        CODEC_ZSTD => match zstd_frame_content_size(bytes) {
            Some(n) => Ok(n),
            None => Ok(decompress_bounded(codec, bytes, ceiling)?.len() as u64),
        },
        CODEC_FSST_ZSTD => {
            let n = crate::fsst::frame_raw_len(bytes)?;
            if n > ceiling {
                return Err(FileError::Decompress(std::io::Error::other(format!(
                    "a block of {n} bytes exceeds its section's {ceiling}-byte maximum"
                ))));
            }
            Ok(n)
        }
        other => Err(FileError::UnknownCodec(other)),
    }
}

/// Bytes this close are cheaper fetched as one read than as two round trips:
/// tiles are laid back-to-back so this only ever bridges a tile already made
/// resident by an earlier window — keep it tight to avoid re-fetching it.
const TILE_COALESCE_GAP: u64 = 4096;

/// The dictionary chunks a query's output terms touch are scattered across the
/// section (terms are sorted, output ids are not), so byte-adjacency is rare.
/// A wider gap trades a little over-fetch for far fewer round trips — the right
/// call on a latency-bound remote read, where one skipped 64 KiB chunk is much
/// cheaper than another request's RTT.
const DICT_COALESCE_GAP: u64 = 64 * 1024;

/// The default `rete export --memory-budget-mb` when the flag is omitted — the
/// same number `rete build`/`merge` default to, so one figure governs both the
/// build and the export of a file. Comfortably above a sub-4-GB-dictionary
/// file's decompressed dictionary (those export in a single pass at today's
/// speed), and far under a large VM's RAM so a 50-GB-class file is bounded
/// rather than OOM. See [`split_memory_budget`].
pub const DEFAULT_EXPORT_BUDGET_MB: u64 = 4096;

/// The largest default memory budget, in MiB, of a lazily-opened file — the
/// bound on its dictionary chunk cache, index tile cache and raw block cache,
/// split as [`split_memory_budget`] describes. The default actually applied is
/// sized from the memory the process can still use, half of it, between
/// [`crate::sysmem::MIN_DEFAULT_QUERY_BUDGET_MB`] and this figure (see
/// [`crate::sysmem::default_query_budget_mb`]; this figure whenever the memory
/// cannot be read). `rete sparql --memory-budget-mb` (and the other query
/// commands) default to it too, and so does every client that opens through
/// [`Rete::open_ranged_lazy`] (Python, R, Java, the relay), so a long-lived
/// session no longer grows with every tile a query ever touched. The same
/// figure as [`DEFAULT_EXPORT_BUDGET_MB`].
pub const DEFAULT_QUERY_BUDGET_MB: u64 = DEFAULT_EXPORT_BUDGET_MB;

/// The [`Rete::spill_threshold`] a memory budget implies: an eighth of it. A
/// spilling `COUNT(DISTINCT …)` buffer can briefly occupy about twice its
/// threshold while it sorts, so this keeps it within a quarter of the budget.
pub fn spill_threshold_for(budget: u64) -> u64 {
    budget / 8
}

/// The lowest byte cap the dictionary chunk cache is ever given, whatever the
/// budget. It only has to guarantee forward progress and hold a handful of
/// chunks (a single front-coded run can dwarf the 64 KiB chunk budget — a
/// base64-embedded image, say). Correctness never depends on it: the cache's
/// `Arc` handout keeps a chunk alive across its one decode even if it is
/// evicted the instant it is inserted, so a full dump completes at *any* cap.
/// This floor only keeps a pathologically small `--memory-budget-mb` from
/// thrashing the whole dictionary chunk-by-chunk.
const MIN_DICT_CACHE_CAP: u64 = 64 << 20; // 64 MiB

/// Upper bound of the budget share [`split_memory_budget`] holds back for
/// transient, uncached allocations (see the `reserve` there).
const TRANSIENT_RESERVE_MAX: u64 = 128 << 20; // 128 MiB

/// How a total `--memory-budget-mb` splits across the export's three bounded
/// consumers. The three caps sum to the total less a small reserve (≤ 128 MiB)
/// for the window's buffers and one window's in-flight reads, which no cache
/// owns. [`Rete::set_memory_budget`] further subtracts the open's fixed
/// directories ([`Rete::fixed_overhead`]) from the dictionary share, so the
/// live heap of a dump stays within the total.
#[derive(Debug, Clone, Copy)]
pub struct MemoryBudget {
    /// Raw file-block LRU (the `BlockCacheReader` that backs the ranged reader).
    pub block_cache: u64,
    /// Decompressed dictionary chunk bodies (the old ~4.3 GB export floor).
    pub dict_cache: u64,
    /// Decoded index tiles of the scanned permutation.
    pub tile_cache: u64,
}

/// Split a total byte budget across the block cache, the dictionary chunk cache
/// and the index tile cache (bounded-export phase 2, plan §5.2). `u64::MAX`
/// (unlimited, e.g. `--in-memory` or `--memory-budget-mb 0`) passes straight
/// through to every consumer.
///
/// The dictionary is the dominant consumer on scholar files (literal-heavy
/// object section), and its chunks recur across windows, so it gets the bulk of
/// the budget; the tile cache is small (a scanned permutation is far smaller
/// than the dictionary) and the block cache stays modest, capped like every
/// other ranged reader at [`crate::block_cache::DEFAULT_CACHE_CAP`].
pub fn split_memory_budget(total: u64) -> MemoryBudget {
    if total == u64::MAX {
        return MemoryBudget {
            block_cache: u64::MAX,
            dict_cache: u64::MAX,
            tile_cache: u64::MAX,
        };
    }
    // Raw file blocks: min(256 MiB, total/8). Repeated directory/header reads
    // must stay cheap, but this cache is not where the floor lived.
    let block_cache = (total / 8).min(crate::block_cache::DEFAULT_CACHE_CAP);
    // Scanned-permutation tiles: modest — tens of MB on epfl-class files. Cap
    // at total/16 (≤ 256 MiB) so the dictionary keeps the rest.
    let tile_cache = (total / 16).min(256 << 20);
    // Held back for what no cache owns: the window's id and string buffers,
    // the coalesced read spans and freshly decoded bodies of one window's
    // prefetch before they enter the cache, and the program itself. Measured at
    // ~80-120 MB on epfl and openaire-relation (dev/export-memory), so 1/32 of
    // the budget, capped at 128 MiB.
    let reserve = (total / 32).min(TRANSIENT_RESERVE_MAX);
    // The dictionary chunk cache gets everything else, floored so a tiny budget
    // still holds a working set of chunks.
    let dict_cache = total
        .saturating_sub(block_cache)
        .saturating_sub(tile_cache)
        .saturating_sub(reserve)
        .max(MIN_DICT_CACHE_CAP);
    MemoryBudget {
        block_cache,
        dict_cache,
        tile_cache,
    }
}

/// Heap an open `Rete` holds outside its bounded caches, by structure — see
/// [`Rete::fixed_overhead`].
#[derive(Debug, Clone, Copy, Default)]
pub struct FixedOverhead {
    /// The four dictionary sections' chunk directories.
    pub dict_directory: u64,
    /// The default graph's tile directories (every carried permutation).
    pub index_directory: u64,
    /// The named-graph directory plus the open graphs' tile directories.
    pub named_graphs: u64,
}

impl FixedOverhead {
    /// The sum of every part.
    pub fn total(&self) -> u64 {
        self.dict_directory + self.index_directory + self.named_graphs
    }
}

/// Format a cache byte cap for `RETE_OPEN_DEBUG` (`unlimited` for `u64::MAX`).
fn fmt_cap(cap: u64) -> String {
    if cap == u64::MAX {
        "unlimited".to_string()
    } else {
        format!("{}MiB", cap >> 20)
    }
}

/// Fetch a set of ascending, disjoint byte ranges, coalescing ranges whose gap
/// is at most `gap` into one span, then fetching the spans through
/// [`RangeReader::read_many`] (which a parallelizable reader issues
/// concurrently). Returns each requested range's bytes in order; `None` if any
/// read fails.
pub(crate) fn read_coalesced<R: RangeReader + ?Sized>(
    reader: &R,
    ranges: &[ByteRange],
    gap: u64,
) -> Option<Vec<Vec<u8>>> {
    coalesced(reader, ranges, gap, false)
}

/// [`read_coalesced`] for ranges known to be scattered (a probe window's
/// tiles): the spans go through [`RangeReader::read_many_scattered`], so the
/// reader asks for them as they are.
pub(crate) fn read_coalesced_scattered<R: RangeReader + ?Sized>(
    reader: &R,
    ranges: &[ByteRange],
    gap: u64,
) -> Option<Vec<Vec<u8>>> {
    coalesced(reader, ranges, gap, true)
}

fn coalesced<R: RangeReader + ?Sized>(
    reader: &R,
    ranges: &[ByteRange],
    gap: u64,
    scattered: bool,
) -> Option<Vec<Vec<u8>>> {
    // Build the coalesced spans and remember which span each input range maps
    // into, so the fetched span blobs can be sliced back apart in order.
    let mut spans: Vec<(u64, u64)> = Vec::new();
    let mut span_of: Vec<usize> = Vec::with_capacity(ranges.len());
    let mut i = 0;
    while i < ranges.len() {
        let start = ranges[i].offset;
        let mut end = ranges[i].offset.checked_add(ranges[i].len)?;
        let mut j = i + 1;
        while j < ranges.len() {
            let r = &ranges[j];
            if r.offset < end || r.offset - end > gap {
                break;
            }
            end = r.offset.checked_add(r.len)?;
            j += 1;
        }
        let si = spans.len();
        spans.push((start, end - start));
        for _ in i..j {
            span_of.push(si);
        }
        i = j;
    }
    let blobs = if scattered {
        reader.read_many_scattered(&spans)
    } else {
        reader.read_many(&spans)
    }
    .ok()?;
    if blobs.len() != spans.len() {
        return None;
    }
    let mut out = Vec::with_capacity(ranges.len());
    for (k, r) in ranges.iter().enumerate() {
        let (span_start, _) = spans[span_of[k]];
        let blob = &blobs[span_of[k]];
        out.push(checked_slice(blob, r.offset - span_start, r.len)?.to_vec());
    }
    Some(out)
}

/// Content hash (first 16 bytes of blake3) over the file payload sections.
/// Identifies the immutable content independent of the header.
fn content_hash(parts: &[&[u8]]) -> [u8; 16] {
    let mut h = blake3::Hasher::new();
    for p in parts {
        h.update(p);
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&h.finalize().as_bytes()[..16]);
    out
}

/// A resolved triple as terms.
pub type TermTriple = (String, String, String);

/// What a filtered dump will cost, before it runs — see
/// [`Rete::dump_plan`](crate::Rete::dump_plan).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DumpPlan {
    /// The routed scan this dump will run. `None` when it provably matches
    /// nothing without touching the index: an absent graph IRI, or a bound term
    /// the dictionary does not contain.
    pub scan: Option<crate::index::ScanPlan>,
    /// The file's whole dictionary section — the **ceiling** on what resolving
    /// the matched rows' terms can fault, and on a literal-heavy file the
    /// dominant term in a dump's real cost.
    ///
    /// It is deliberately not an estimate. A dump that matches one row faults
    /// only the chunks that row's three terms live in, but nothing in the tile
    /// directories says which chunks those are or how big they are, and a
    /// preview that guessed would be worse than one that states the bound.
    pub dictionary_bytes: u64,
}

/// One labelled byte region of a `.rete` file image (see
/// [`Rete::file_layout`]). `kind` is a stable machine tag: `header`,
/// `metadata`, `dictionary`, `directory`, `tile`, `pyramid`, `named-graphs`.
#[derive(Debug, Clone)]
pub struct LayoutSegment {
    pub kind: &'static str,
    pub label: String,
    pub offset: u64,
    pub len: u64,
}

/// A byte range in the `.rete` file image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ByteRange {
    pub offset: u64,
    pub len: u64,
}

impl ByteRange {
    pub fn end(self) -> u64 {
        self.offset + self.len
    }
}

/// Why a triple-pattern result is present in the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TripleProvenance {
    /// Matched triple resolved to canonical N-Triples tokens.
    pub terms: TermTriple,
    /// Matched triple in dictionary ID space.
    pub ids: Triple,
    /// Named graph IRI, or `None` for the default graph.
    pub graph: Option<String>,
    /// The resolved ID-space pattern that was matched.
    pub matched_pattern: Pattern,
    /// Permutation selected to answer the pattern.
    pub index_permutation: IndexPermutation,
    /// File byte range containing the dictionary container.
    pub dictionary_range: ByteRange,
    /// File byte range containing the permutation index container.
    pub index_range: ByteRange,
    /// File byte range containing the selected permutation payload inside the
    /// index container.
    pub index_section_range: ByteRange,
    /// File byte range containing the pyramid metadata, when present.
    pub pyramid_range: Option<ByteRange>,
    /// Physical tile identifier, once tile directories are materialized.
    /// Physical tile identifier (`PERM/index`, e.g. `POS/3`) for tiled (v0.2)
    /// files; `None` for pre-tiling files.
    pub tile: Option<String>,
    /// File byte range of that (compressed) tile â€” the exact bytes a ranged
    /// client would fetch to re-derive this match.
    pub tile_range: Option<ByteRange>,
}

/// Encode a length-prefixed container of byte sections, each compressed with
/// `codec` independently (so a range-reading client decompresses only the
/// sections it fetches). Stored length is the *compressed* length.
fn encode_container(sections: &[&[u8]], codec: u8) -> Vec<u8> {
    let mut out = Vec::new();
    write_uvarint(&mut out, sections.len() as u64);
    for s in sections {
        let payload = compress(codec, s);
        write_uvarint(&mut out, payload.len() as u64);
        out.extend_from_slice(&payload);
    }
    out
}

/// Decode a container into owned, decompressed sections.
fn decode_container(bytes: &[u8], codec: u8) -> Result<Vec<Vec<u8>>, FileError> {
    let (n, mut pos) = read_uvarint(bytes).ok_or(FileError::Container("truncated count"))?;
    // `n` is untrusted; each section needs â‰¥1 byte, so cap the pre-allocation at
    // the buffer length rather than trusting the count (avoids an OOM on a bogus
    // header pointing at a small region).
    let n = wire_usize(n, "section count too large")?;
    let mut out = Vec::with_capacity(n.min(bytes.len()));
    for _ in 0..n {
        let (len, used) = read_uvarint(bytes.get(pos..).unwrap_or(&[]))
            .ok_or(FileError::Container("truncated length"))?;
        pos += used;
        // Checked: a hostile length near u64::MAX used to overflow `pos + len`
        // (a panic), and on wasm32 `len as usize` kept the low 32 bits.
        let end = pos
            .checked_add(wire_usize(len, "section length too large")?)
            .filter(|&end| end <= bytes.len())
            .ok_or(FileError::Container("section overruns buffer"))?;
        out.push(decompress(codec, &bytes[pos..end])?);
        pos = end;
    }
    Ok(out)
}

fn checked_end(off: u64, len: u64) -> Result<u64, FileError> {
    off.checked_add(len)
        .ok_or(FileError::Container("section range overflows"))
}

/// A length or count read from the file, as an in-memory `usize` — or a clean
/// error. `as usize` truncates on wasm32, a 32-bit target: a length of
/// `2^32 + 5` read 5 bytes there and decoding went on as if nothing were wrong.
fn wire_usize(v: u64, what: &'static str) -> Result<usize, FileError> {
    usize::try_from(v).map_err(|_| FileError::Container(what))
}

/// The in-memory slice `[off, off + len)` of `bytes`, or `None` when the range
/// does not fit this target's `usize` or overruns the buffer.
fn checked_slice(bytes: &[u8], off: u64, len: u64) -> Option<&[u8]> {
    let start = usize::try_from(off).ok()?;
    let end = start.checked_add(usize::try_from(len).ok()?)?;
    bytes.get(start..end)
}

/// Per-chunk budget for dictionary section bodies â€” same reasoning as
/// [`crate::index::INDEX_TILE_BUDGET`]: one fetch, one decompress per touch.
const DICT_CHUNK_BUDGET: usize = crate::write_opts::DEFAULT_DICT_CHUNK_BYTES;

/// Encode one dictionary section as a chunked payload (format v0.2):
/// `[header_len, raw header (term_count/interval/restart table)]
///  [num_chunks; per chunk: Î”first_run, key_len, key, comp_len]
///  [individually compressed run-aligned body slices]`.
/// The header keeps its original encoding, so restart offsets stay valid in
/// the section's coordinate space.
///
/// `key` is the chunk's **routing separator**, not its first term: the
/// shortest string strictly above the previous chunk's last term and at most
/// the chunk's own first term (empty for chunk 0). See
/// [`crate::dict::SectionChunk::key`] for the invariant and
/// [`crate::dict::shortest_separator`] for the choice. Storing the first term
/// verbatim — what this wrote before — is the degenerate case of the same
/// invariant, so readers of either vintage route both correctly; the
/// separator is simply orders of magnitude smaller when the boundary term is a
/// long literal.
#[cfg(test)]
fn encode_chunked_dict_section(raw: &[u8], codec: u8) -> Vec<u8> {
    encode_chunked_dict_section_ordered(raw, codec, crate::term_order::TermOrder::Bytewise)
}

/// [`encode_chunked_dict_section`] for a section whose terms are sorted in
/// `order`: the routing keys are separators in that order.
fn encode_chunked_dict_section_ordered(
    raw: &[u8],
    codec: u8,
    order: crate::term_order::TermOrder,
) -> Vec<u8> {
    let meta = crate::dict::parse_meta(raw).unwrap_or(crate::dict::SectionMeta {
        term_count: 0,
        restart_interval: 1,
        restart_offsets: Vec::new(),
    });
    let body_start = meta
        .restart_offsets
        .first()
        .copied()
        .unwrap_or(raw.len() as u64);
    let header = &raw[..(body_start.min(raw.len() as u64)) as usize];

    // Split runs into chunks by body-byte budget (whole runs only).
    let chunk_budget = crate::write_opts::dict_chunk_budget() as u64;
    let n_runs = meta.restart_offsets.len();
    let mut bounds: Vec<(usize, u64, u64)> = Vec::new(); // (first_run, start, end)
    let mut r = 0;
    while r < n_runs {
        let start = meta.restart_offsets[r];
        let mut r2 = r + 1;
        while r2 < n_runs && meta.restart_offsets[r2] - start < chunk_budget {
            r2 += 1;
        }
        let end = if r2 < n_runs {
            meta.restart_offsets[r2]
        } else {
            raw.len() as u64
        };
        bounds.push((r, start, end));
        r = r2;
    }

    // When FSST dictionary compression is active, train one shared 255-symbol
    // table across the section body so 4–8 KiB micro-chunks share section-level
    // symbol learning (identical to `extbuild::RawSectionWriter::finish_chunked`).
    let fsst_table = (codec == CODEC_FSST_ZSTD).then(|| {
        let start = (body_start.min(raw.len() as u64)) as usize;
        crate::fsst::SymbolTable::train_from_slice(&raw[start..])
    });
    let compress_chunk = |slice: &[u8]| -> Vec<u8> {
        match &fsst_table {
            Some(tbl) => tbl.encode_chunk(slice),
            None => compress(codec, slice),
        }
    };

    // Chunks are independent: compress them across all cores, as the index
    // tiles are (`par_iter` keeps the order, so the bytes are unchanged). At a
    // high `--zstd-level` this serial loop was most of a build's wall time.
    #[cfg(feature = "parallel")]
    let compressed: Vec<Vec<u8>> = {
        use rayon::prelude::*;
        bounds
            .par_iter()
            .map(|&(_, s, e)| compress_chunk(&raw[s as usize..e as usize]))
            .collect()
    };
    #[cfg(not(feature = "parallel"))]
    let compressed: Vec<Vec<u8>> = bounds
        .iter()
        .map(|&(_, s, e)| compress_chunk(&raw[s as usize..e as usize]))
        .collect();
    let mut out = Vec::new();
    write_uvarint(&mut out, header.len() as u64);
    out.extend_from_slice(header);
    write_uvarint(&mut out, bounds.len() as u64);
    let mut prev_run = 0usize;
    // The previous chunk's last term — the separator's lower bound. Decoding it
    // walks at most `restart_interval` front-coded entries of one chunk, which
    // is nothing beside the zstd pass over the same 64 KiB.
    let mut prev_last: Option<Vec<u8>> = None;
    for (i, (&(first_run, start, end), comp)) in bounds.iter().zip(&compressed).enumerate() {
        let key = if i == 0 {
            // Everything routes to chunk 0; it needs no separator at all.
            Vec::new()
        } else {
            let first = crate::dict::run_first_term(raw, start as usize).unwrap_or_default();
            match &prev_last {
                // Undecodable predecessor: the verbatim first term is always a
                // valid separator, just not a short one.
                None => first,
                Some(pl) => order.separator(pl, &first),
            }
        };
        if i + 1 < bounds.len() {
            // The last run of THIS chunk starts one run before the next chunk's.
            let last_run_off = meta.restart_offsets[bounds[i + 1].0 - 1] as usize;
            prev_last = crate::dict::run_last_term(raw, last_run_off, end as usize);
        }
        write_uvarint(&mut out, (first_run - prev_run) as u64);
        write_uvarint(&mut out, key.len() as u64);
        out.extend_from_slice(&key);
        write_uvarint(&mut out, comp.len() as u64);
        prev_run = first_run;
    }
    for comp in &compressed {
        out.extend_from_slice(comp);
    }
    out
}

/// A parsed chunked-dict-section directory entry: the chunk's run/key/body
/// coordinates plus its compressed byte range *within the payload*. `key` is a
/// routing separator, not a term — see [`crate::dict::SectionChunk::key`].
pub(crate) struct DictChunkEntry {
    pub(crate) first_run: usize,
    pub(crate) key: Vec<u8>,
    body_start: u64,
    pub(crate) start: u64,
    pub(crate) end: u64,
}

/// Parse a chunked dictionary section's header + directory (not the chunks).
/// `bytes` may be a prefix of the payload; compressed ranges validate against
/// `total_len`.
fn parse_chunked_dict_dir(
    bytes: &[u8],
    total_len: u64,
) -> Result<(crate::dict::SectionMeta, Vec<DictChunkEntry>), FileError> {
    let mut pos = 0usize;
    let take = |pos: &mut usize| -> Result<u64, FileError> {
        let (v, n) = read_uvarint(bytes.get(*pos..).unwrap_or(&[]))
            .ok_or(FileError::Container("truncated dict chunk directory"))?;
        *pos += n;
        Ok(v)
    };
    let header_len = wire_usize(take(&mut pos)?, "dict header too large")?;
    let header = bytes
        .get(pos..pos.saturating_add(header_len))
        .ok_or(FileError::Container("truncated dict header"))?;
    let meta = crate::dict::parse_meta(header)
        .map_err(|_| FileError::Container("malformed dict header"))?;
    pos += header_len;

    let num_chunks = wire_usize(take(&mut pos)?, "dict chunk count too large")?;
    let mut entries = Vec::with_capacity(num_chunks.min(bytes.len()));
    let mut lens = Vec::with_capacity(num_chunks.min(bytes.len()));
    let mut prev_run = 0usize;
    for i in 0..num_chunks {
        let drun = wire_usize(take(&mut pos)?, "dict chunk run too large")?;
        let klen = wire_usize(take(&mut pos)?, "dict chunk key too large")?;
        let key = bytes
            .get(pos..pos.saturating_add(klen))
            .ok_or(FileError::Container("truncated dict chunk key"))?
            .to_vec();
        pos += klen;
        let clen = take(&mut pos)?;
        let first_run = next_chunk_run(i, prev_run, drun)?;
        let body_start = meta
            .restart_offsets
            .get(first_run)
            .copied()
            .ok_or(FileError::Container("dict chunk run out of range"))?;
        entries.push(DictChunkEntry {
            first_run,
            key,
            body_start,
            start: 0,
            end: 0,
        });
        lens.push(clen);
        prev_run = first_run;
    }
    let mut start = pos as u64;
    for (e, len) in entries.iter_mut().zip(lens) {
        let end = start
            .checked_add(len)
            .filter(|&e| e <= total_len)
            .ok_or(FileError::Container("dict chunk overruns section"))?;
        e.start = start;
        e.end = end;
        start = end;
    }
    Ok((meta, entries))
}

/// The `i`-th chunk's first run from the previous chunk's and the stored delta.
/// Both writers start chunk 0 at run 0 and give every later chunk at least one
/// run, so the runs strictly ascend — which is what routing a term id to its
/// chunk (a binary search over `first_run`) relies on. A directory that breaks
/// that, or whose sum overflows, is corrupt: refuse it instead of routing ids
/// to the wrong chunk.
fn next_chunk_run(i: usize, prev_run: usize, drun: usize) -> Result<usize, FileError> {
    match (i, drun) {
        (0, 0) => Ok(0),
        (0, _) => Err(FileError::Container(
            "first dict chunk does not start at run 0",
        )),
        (_, 0) => Err(FileError::Container("dict chunk runs do not ascend")),
        _ => prev_run
            .checked_add(drun)
            .ok_or(FileError::Container("dict chunk run overflows")),
    }
}

/// Fetch and parse a remote chunked dict section's header + directory: read a
/// small prefix and grow it geometrically until it parses, never fetching past
/// the section.
/// Read a chunked dictionary section's directory over a range reader WITHOUT
/// materializing the section-wide restart table. That table is one offset per
/// restart run — a 50 M-term section has ~3 M of them (~24 MiB resident), and
/// holding it is an iOS-Safari OOM on a big remote file. We read only the tiny
/// header prefix (term_count / interval) and the chunk directory, skipping the
/// restart-table bytes entirely; per-run offsets are derived per chunk on fault
/// (`SectionChunk::run_offsets`). The returned meta has an empty
/// `restart_offsets`, which the chunked lookups read as "derive per chunk".
pub(crate) fn read_dict_dir_ranged<R: RangeReader + ?Sized>(
    reader: &R,
    section: ByteRange,
) -> Result<(crate::dict::SectionMeta, Vec<DictChunkEntry>), FileError> {
    let total = section.len;
    // Initial prefix: the header prefix ([header_len][term_count][interval]) and,
    // for a *small* section, the whole chunk directory too — so those still cost
    // a single read. A big section has a huge restart table between the header
    // and the directory; we detect that (dir_start past the prefix) and range-
    // read only the directory below, never fetching the table.
    let init = 8192.min(total); // never over-read past the section (a tiny/empty
                                // section holds only its header + a stub directory)
    let head = reader.read_at(section.offset, init)?;
    let (header_len, n0) =
        read_uvarint(&head).ok_or(FileError::Container("truncated dict header len"))?;
    let hbase = n0; // first byte of the header body
    let (term_count, n1) = read_uvarint(head.get(hbase..).unwrap_or(&[]))
        .ok_or(FileError::Container("truncated dict term_count"))?;
    let (restart_interval, _n2) = read_uvarint(head.get(hbase + n1..).unwrap_or(&[]))
        .ok_or(FileError::Container("truncated dict interval"))?;
    if restart_interval == 0 {
        return Err(FileError::Container("zero restart interval"));
    }
    // The chunk directory begins right after the header body — i.e. past the
    // `header_len` bytes, which include the restart table we never materialize.
    let dir_start = (hbase as u64)
        .checked_add(header_len)
        .filter(|&d| d <= total)
        .ok_or(FileError::Container("dict header overruns section"))?;
    let dir_total = total - dir_start;
    let meta = crate::dict::SectionMeta {
        term_count: u32::try_from(term_count)
            .map_err(|_| FileError::Container("dict term count too large"))?,
        restart_interval: u32::try_from(restart_interval)
            .map_err(|_| FileError::Container("dict restart interval too large"))?,
        restart_offsets: Vec::new(),
    };
    // Runs in the section: what a chunk's first run must stay below.
    let num_runs = (meta.term_count as usize).div_ceil(meta.restart_interval as usize);
    let finish = |mut entries: Vec<DictChunkEntry>| {
        for e in &mut entries {
            e.start += dir_start; // dir-relative → section-relative
            e.end += dir_start;
        }
        (meta.clone(), entries)
    };
    // Fast path: the directory already sits in the prefix we read (small section
    // — its restart table is tiny, so the ~few KiB over-read is negligible).
    // A short prefix is not wasted: those bytes seed the probe below.
    let mut have: Vec<u8> = Vec::new();
    if dir_start < head.len() as u64 {
        match parse_chunk_dir_only(&head[dir_start as usize..], dir_total, num_runs)? {
            ChunkDirParse::Done(entries) => return Ok(finish(entries)),
            ChunkDirParse::Truncated { .. } => have = head[dir_start as usize..].to_vec(),
        }
    }
    // Big section: range-read the directory on its own, skipping the table.
    //
    // Nothing records the directory's byte length, so it has to be probed. Two
    // things keep that probe near ONE directory's worth of bytes. Each round
    // **appends** to the bytes already held instead of re-reading from the
    // start — the previous loop re-read the whole prefix every time, so a
    // 234 MB directory (epfl-infoscience's object section) cost 537 MB of range
    // reads to fetch. And a truncated parse reports how many entries fit in how
    // many bytes, which extrapolates the rest instead of blindly doubling. The
    // extrapolation may only quadruple a round, so a wild guess on a directory
    // with wildly uneven entries (one stored term can be hundreds of KB) can
    // never fetch the section body.
    let mut want = 4096u64.min(dir_total).max(1);
    loop {
        let held = have.len() as u64;
        if want > held {
            let extra = reader.read_at(section.offset + dir_start + held, want - held)?;
            if extra.is_empty() {
                return Err(FileError::Container("truncated dict chunk directory"));
            }
            have.extend_from_slice(&extra);
        }
        let held = have.len() as u64;
        match parse_chunk_dir_only(&have, dir_total, num_runs)? {
            ChunkDirParse::Done(entries) => return Ok(finish(entries)),
            ChunkDirParse::Truncated { .. } if held >= dir_total => {
                return Err(FileError::Container("truncated dict chunk directory"));
            }
            ChunkDirParse::Truncated {
                parsed,
                used,
                total,
            } => {
                // Extrapolate from a sample big enough to mean something;
                // otherwise just double. Undershooting only costs another
                // (append-only) round, so the estimate carries a small margin
                // rather than a generous one.
                let est = if parsed >= 16 && used > 0 {
                    let whole = ((used as u64) / (parsed as u64)).saturating_mul(total as u64);
                    whole.saturating_add(whole / 8).saturating_add(64)
                } else {
                    // Too small a sample to extrapolate from: double.
                    held.saturating_mul(2)
                };
                want = est
                    .max(held.saturating_add(1))
                    .min(held.saturating_mul(4))
                    .min(dir_total);
            }
        }
    }
}

/// What [`parse_chunk_dir_only`] made of a chunk-directory prefix: either the
/// whole directory, or how far a truncated one got (the probe's step hint).
/// Truncation is not an error here — the caller is deliberately reading a
/// prefix and deciding how much more to fetch.
enum ChunkDirParse {
    Done(Vec<DictChunkEntry>),
    Truncated {
        /// Entries fully decoded from the prefix.
        parsed: usize,
        /// Bytes those entries occupied (directory-relative).
        used: usize,
        /// Chunk count the directory declares.
        total: usize,
    },
}

/// Parse just the chunk directory (the bytes after a section header):
/// `[num_chunks][per chunk: Δfirst_run, key_len, key, comp_len]`.
/// Chunk byte ranges (`start`/`end`) come back relative to the directory's own
/// start; `body_start` is 0 (a lite section never uses it — lookups derive run
/// offsets per chunk). Bodies aren't needed here, so `dir` may end at the first
/// body as long as it covers the whole directory. A `dir` that stops mid-entry
/// is reported as [`ChunkDirParse::Truncated`], not an error: only bytes that
/// cannot be a directory at any length (a chunk range overrunning the section,
/// chunk runs that do not ascend from 0 or pass `num_runs`) fail.
fn parse_chunk_dir_only(
    dir: &[u8],
    dir_total: u64,
    num_runs: usize,
) -> Result<ChunkDirParse, FileError> {
    let mut pos = 0usize;
    let take = |pos: &mut usize| -> Option<u64> {
        let (v, n) = read_uvarint(dir.get(*pos..).unwrap_or(&[]))?;
        *pos += n;
        Some(v)
    };
    let Some(num_chunks) = take(&mut pos) else {
        return Ok(ChunkDirParse::Truncated {
            parsed: 0,
            used: 0,
            total: 0,
        });
    };
    let num_chunks = wire_usize(num_chunks, "dict chunk count too large")?;
    let mut entries = Vec::with_capacity(num_chunks.min(dir.len()));
    let mut lens: Vec<u64> = Vec::with_capacity(num_chunks.min(dir.len()));
    let mut prev_run = 0usize;
    for i in 0..num_chunks {
        let entry_start = pos;
        let short = ChunkDirParse::Truncated {
            parsed: entries.len(),
            used: entry_start,
            total: num_chunks,
        };
        let (Some(drun), Some(klen)) = (take(&mut pos), take(&mut pos)) else {
            return Ok(short);
        };
        let drun = wire_usize(drun, "dict chunk run too large")?;
        let klen = wire_usize(klen, "dict chunk key too large")?;
        let Some(key) = dir.get(pos..pos.saturating_add(klen)) else {
            return Ok(short);
        };
        let key = key.to_vec();
        pos += klen;
        let Some(clen) = take(&mut pos) else {
            return Ok(short);
        };
        let first_run = next_chunk_run(i, prev_run, drun)?;
        if first_run >= num_runs {
            return Err(FileError::Container("dict chunk run out of range"));
        }
        entries.push(DictChunkEntry {
            first_run,
            key,
            body_start: 0,
            start: 0,
            end: 0,
        });
        lens.push(clen);
        prev_run = first_run;
    }
    let mut start = pos as u64;
    for (e, len) in entries.iter_mut().zip(lens) {
        let end = start
            .checked_add(len)
            .filter(|&e| e <= dir_total)
            .ok_or(FileError::Container("dict chunk overruns section"))?;
        e.start = start;
        e.end = end;
        start = end;
    }
    Ok(ChunkDirParse::Done(entries))
}

/// Decode one chunked dictionary section payload into a resident
/// [`crate::dict::ChunkedSection`] (chunks decompressed up front â€” the local
/// open path).
fn decode_chunked_dict_section(
    payload: &[u8],
    codec: u8,
    cache: std::sync::Arc<crate::chunk_cache::ChunkCache>,
    section_index: u8,
) -> Result<crate::dict::ChunkedSection, FileError> {
    let (meta, entries) = parse_chunked_dict_dir(payload, payload.len() as u64)?;
    let chunks = entries
        .into_iter()
        .map(|e| {
            let body = decompress(codec, &payload[e.start as usize..e.end as usize])?;
            Ok((
                crate::dict::SectionChunk::new(e.first_run, e.key, e.body_start),
                body,
            ))
        })
        .collect::<Result<Vec<_>, FileError>>()?;
    Ok(crate::dict::ChunkedSection::resident(
        meta,
        chunks,
        cache,
        section_index,
    ))
}

fn decode_dictionary_container(
    bytes: &[u8],
    codec: u8,
    order: crate::term_order::TermOrder,
) -> Result<Dictionary, FileError> {
    let dsecs = decode_container(bytes, CODEC_NONE)?;
    if dsecs.len() != 4 {
        return Err(FileError::Container("expected 4 dictionary sections"));
    }
    // The four sections share one (unlimited) cache — residency is identical to
    // the previous per-chunk `OnceLock`s.
    let cache = crate::chunk_cache::ChunkCache::unlimited_arc();
    let mut sections = Vec::with_capacity(4);
    for (si, sec) in dsecs.iter().enumerate() {
        sections.push(
            decode_chunked_dict_section(sec, codec, cache.clone(), si as u8)?.with_order(order),
        );
    }
    let arr: [crate::dict::ChunkedSection; 4] = sections
        .try_into()
        .map_err(|_| FileError::Container("expected 4 dictionary sections"))?;
    Ok(Dictionary::from_chunked_sections(arr))
}

/// Encode one permutation's tiled section payload (format v0.2):
/// `[num_tiles][per tile: delta(min_a), max_a - min_a, compressed_len][tilesâ€¦]`,
/// each tile compressed independently with `codec` so a ranged reader can
/// fetch and decompress exactly the tiles a query routes to. The directory
/// itself is uncompressed (it must be readable before any tile).
fn encode_tiled_section(index: &GraphIndex, si: usize, codec: u8) -> Vec<u8> {
    let tiles = index.tile_sections()[si];
    let n = tiles.len();
    // Tile bodies live in the index's chunk cache (keyed by (section, tile));
    // fetch each as a shared handle. For a locally-built index every tile is
    // resident, so this is a cheap `Arc` clone under an uncontended lock.
    // Per-tile compression is the bulk of serialization time on a large graph and
    // the tiles are independent, so compress them across all cores. `par_iter`
    // preserves order, so the output is byte-identical to the serial map.
    #[cfg(feature = "parallel")]
    let compressed: Vec<Vec<u8>> = {
        use rayon::prelude::*;
        (0..n)
            .into_par_iter()
            .map(|ti| compress(codec, &index.tile_body(si, ti)))
            .collect()
    };
    #[cfg(not(feature = "parallel"))]
    let compressed: Vec<Vec<u8>> = (0..n)
        .map(|ti| compress(codec, &index.tile_body(si, ti)))
        .collect();
    let mut out = Vec::new();
    write_uvarint(&mut out, tiles.len() as u64);
    let mut prev_min = 0u32;
    for (tile, comp) in tiles.iter().zip(&compressed) {
        let (min_a, max_a) = tile.leading_range();
        write_uvarint(&mut out, (min_a - prev_min) as u64);
        write_uvarint(&mut out, (max_a - min_a) as u64);
        write_uvarint(&mut out, comp.len() as u64);
        prev_min = min_a;
    }
    for comp in &compressed {
        out.extend_from_slice(comp);
    }
    // Tile-synopsis trailer (FLAG_TILE_SYNOPSIS): per tile, the inclusive min/max
    // of the two non-leading columns `(min_b, span_b, min_c, span_c)`, derived
    // from each tile's zone map. Appended **after** the tile payloads so a reader
    // that predates the flag — which locates tiles by length and stops — never
    // reads it (backward-compatible). A reader honoring the flag reads it from the
    // section tail. On the (impossible for a built tile) parse failure, emit a
    // full range so nothing is ever wrongly pruned.
    for ti in 0..n {
        let body = index.tile_body(si, ti);
        let (min_b, max_b, min_c, max_c) = match crate::triples::TripleBlock::parse(&body) {
            Ok(b) => {
                let z = b.zone();
                (z.min_b, z.max_b, z.min_c, z.max_c)
            }
            Err(_) => (0, u32::MAX, 0, u32::MAX),
        };
        write_uvarint(&mut out, min_b as u64);
        write_uvarint(&mut out, (max_b - min_b) as u64);
        write_uvarint(&mut out, min_c as u64);
        write_uvarint(&mut out, (max_c - min_c) as u64);
    }
    out
}

/// A parsed v0.2 tile-directory entry: leading-id range plus the tile's byte
/// range *within the section payload*.
pub(crate) struct TileDirEntry {
    pub(crate) min_a: u32,
    pub(crate) max_a: u32,
    pub(crate) start: u64,
    pub(crate) end: u64,
}

/// One tile's synopsis: inclusive min/max of the two non-leading columns.
type TileSynopsis = (u32, u32, u32, u32);

/// Parse the **tile-synopsis trailer** (when [`FLAG_TILE_SYNOPSIS`] is set): the
/// `num_tiles × (min_b, span_b, min_c, span_c)` records that follow the last tile
/// payload, starting at `trailer_start` within `payload`. Returns one synopsis per
/// tile, in directory order. `payload` may be just the trailer slice (remote) or
/// the whole section (local); `trailer_start` is the offset of the trailer within
/// it. A short/garbled trailer yields `None` (the caller keeps `None` synopses —
/// pruning simply doesn't fire, never a wrong result).
fn parse_tile_synopsis(
    payload: &[u8],
    trailer_start: usize,
    num_tiles: usize,
) -> Option<Vec<TileSynopsis>> {
    let mut pos = trailer_start;
    let take = |pos: &mut usize| -> Option<u32> {
        let (v, n) = read_uvarint(payload.get(*pos..)?)?;
        *pos += n;
        u32::try_from(v).ok()
    };
    let mut out = Vec::with_capacity(num_tiles.min(payload.len()));
    for _ in 0..num_tiles {
        let min_b = take(&mut pos)?;
        let max_b = min_b.checked_add(take(&mut pos)?)?;
        let min_c = take(&mut pos)?;
        let max_c = min_c.checked_add(take(&mut pos)?)?;
        out.push((min_b, max_b, min_c, max_c));
    }
    Some(out)
}

/// Parse a tiled section payload's directory (not the tiles). `bytes` may be a
/// **prefix** of the payload (a ranged reader fetches the directory before any
/// tile); tile byte ranges are validated against `total_len`, the full payload
/// length. Every length is untrusted.
fn parse_tile_directory(bytes: &[u8], total_len: u64) -> Result<Vec<TileDirEntry>, FileError> {
    let mut pos = 0usize;
    let take = |pos: &mut usize| -> Result<u64, FileError> {
        let (v, n) = read_uvarint(bytes.get(*pos..).unwrap_or(&[]))
            .ok_or(FileError::Container("truncated tile directory"))?;
        *pos += n;
        Ok(v)
    };
    let num_tiles = wire_usize(take(&mut pos)?, "tile count too large")?;
    let mut entries = Vec::with_capacity(num_tiles.min(bytes.len()));
    let mut prev_min = 0u32;
    let mut lens = Vec::with_capacity(num_tiles.min(bytes.len()));
    // Leading ids are u32. A delta or span past that, or a sum that leaves
    // the id space, is corrupt: `as u32` and `wrapping_add` used to turn it
    // into some other, plausible id range and route lookups to the wrong tile.
    let id = |v: u64| u32::try_from(v).map_err(|_| FileError::Container("tile id out of range"));
    for _ in 0..num_tiles {
        let dmin = id(take(&mut pos)?)?;
        let span = id(take(&mut pos)?)?;
        let len = take(&mut pos)?;
        let min_a = prev_min
            .checked_add(dmin)
            .ok_or(FileError::Container("tile id out of range"))?;
        let max_a = min_a
            .checked_add(span)
            .ok_or(FileError::Container("tile id out of range"))?;
        entries.push(TileDirEntry {
            min_a,
            max_a,
            start: 0,
            end: 0,
        });
        lens.push(len);
        prev_min = min_a;
    }
    let mut start = pos as u64;
    for (e, len) in entries.iter_mut().zip(lens) {
        let end = start
            .checked_add(len)
            .filter(|&e| e <= total_len)
            .ok_or(FileError::Container("tile overruns section"))?;
        e.start = start;
        e.end = end;
        start = end;
    }
    Ok(entries)
}

/// Fetch and parse a remote tiled section's directory: read a small prefix and
/// grow it geometrically until the directory parses, never fetching past the
/// section. A directory that still fails on the whole section is corrupt.
pub(crate) fn read_tile_directory_ranged<R: RangeReader + ?Sized>(
    reader: &R,
    section: ByteRange,
) -> Result<Vec<TileDirEntry>, FileError> {
    let total = section.len;
    let mut prefetch = 4096u64.min(total);
    loop {
        let prefix = reader.read_at(section.offset, prefetch)?;
        match parse_tile_directory(&prefix, total) {
            Ok(dir) => return Ok(dir),
            Err(_) if prefetch < total => prefetch = prefetch.saturating_mul(2).min(total),
            Err(e) => return Err(e),
        }
    }
}

/// Fetch and parse a remote section's **tile-synopsis trailer** (only when the
/// header's [`FLAG_TILE_SYNOPSIS`] is set): one targeted range read of the bytes
/// past the last tile, parsed into one synopsis per tile (directory order). A
/// missing/short/garbled trailer degrades to all-`None` — pruning simply doesn't
/// fire, never a wrong result. The directory gives the trailer's start (the last
/// tile's end).
pub(crate) fn read_tile_synopsis_ranged<R: RangeReader + ?Sized>(
    reader: &R,
    section: ByteRange,
    dir: &[TileDirEntry],
) -> Vec<Option<TileSynopsis>> {
    let n = dir.len();
    let none = vec![None; n];
    let trailer_start = dir.iter().map(|e| e.end).max().unwrap_or(0);
    let total = section.len;
    if n == 0 || trailer_start >= total {
        return none; // no trailer bytes present
    }
    // Four varints per tile, each a u32 (at most 5 bytes): never read more,
    // whatever the section claims. The trailer is the section's tail, so a
    // hostile section length used to make this one read as large as it said.
    let max_trailer = (n as u64).saturating_mul(4 * 5);
    let trailer_len = (total - trailer_start).min(max_trailer);
    let Some(offset) = section.offset.checked_add(trailer_start) else {
        return none;
    };
    let Ok(bytes) = reader.read_at(offset, trailer_len) else {
        return none;
    };
    match parse_tile_synopsis(&bytes, 0, n) {
        Some(v) => v.into_iter().map(Some).collect(),
        None => none,
    }
}

/// Per-tile absolute file ranges of each permutation section, for provenance.
/// A malformed directory yields an empty section (provenance degrades, queries
/// are unaffected).
fn tile_file_ranges(
    index_bytes: &[u8],
    container_offset: u64,
    section_ranges: &[ByteRange; NUM_PERMS],
) -> [Vec<(u32, u32, ByteRange)>; NUM_PERMS] {
    let mut out: [Vec<(u32, u32, ByteRange)>; NUM_PERMS] = Default::default();
    for (section, range) in out.iter_mut().zip(section_ranges) {
        // A permutation the file does not carry has a zeroed range. Its
        // `offset - container_offset` underflows, and before this guard it
        // panicked the whole `open_ranged` path on the first lean file.
        if range.len == 0 || range.offset < container_offset {
            continue;
        }
        let Some(payload) = checked_slice(index_bytes, range.offset - container_offset, range.len)
        else {
            continue;
        };
        if let Ok(dir) = parse_tile_directory(payload, payload.len() as u64) {
            *section = dir
                .into_iter()
                .map(|e| {
                    (
                        e.min_a,
                        e.max_a,
                        ByteRange {
                            offset: range.offset + e.start,
                            len: (e.end - e.start),
                        },
                    )
                })
                .collect();
        }
    }
    out
}

/// Decode a tiled section payload into `(min_a, max_a, uncompressed tile)`
/// triples.
fn decode_tiled_section(payload: &[u8], codec: u8) -> Result<Vec<(u32, u32, Vec<u8>)>, FileError> {
    parse_tile_directory(payload, payload.len() as u64)?
        .into_iter()
        .map(|e| {
            Ok((
                e.min_a,
                e.max_a,
                decompress(codec, &payload[e.start as usize..e.end as usize])?,
            ))
        })
        .collect()
}

/// Decode the index container: one raw tiled section payload per permutation
/// the file carries (`perms`, from the header — [`PermSet::ALL`] for every file
/// written before the mask existed), each tile compressed individually.
///
/// The section count is checked against `perms.len()`, so a file whose header
/// and container disagree is rejected rather than silently short-read. A reader
/// that does not know about lean files at all reaches the same conclusion by a
/// different route: it passes six, the container says three, and this errors —
/// which is why a lean file cannot be misread as an empty one.
fn decode_index_container(
    bytes: &[u8],
    codec: u8,
    perms: PermSet,
) -> Result<GraphIndex, FileError> {
    let isecs = decode_container(bytes, CODEC_NONE)?;
    if isecs.len() != perms.len() {
        return Err(FileError::Container(
            "index container section count does not match the header permutation mask",
        ));
    }
    decode_index_sections(isecs, codec, perms)
}

fn decode_index_sections(
    mut isecs: Vec<Vec<u8>>,
    codec: u8,
    perms: PermSet,
) -> Result<GraphIndex, FileError> {
    let mut sections: [Vec<(u32, u32, Vec<u8>)>; NUM_PERMS] = Default::default();
    for (perm, sec) in perms.iter().zip(isecs.iter_mut()) {
        sections[perm.section_index()] = decode_tiled_section(sec, codec)?;
    }
    Ok(GraphIndex::from_tiles(sections, perms))
}

/// Decode the file's **root** index container (the default graph): the
/// permutation sections, plus — on a quad-index file — the trailing seal, which
/// is checked and set aside. Returns the seal's digest of the QUAD_INDEX
/// section when there is one.
fn decode_root_index_container(
    bytes: &[u8],
    header: &Header,
) -> Result<(GraphIndex, Option<[u8; 16]>), FileError> {
    if !header.has_quad_index() {
        return Ok((
            decode_index_container(bytes, header.block_codec, header.perms)?,
            None,
        ));
    }
    let mut isecs = decode_container(bytes, CODEC_NONE)?;
    if isecs.len() != header.index_container_sections() {
        return Err(FileError::Container(
            "index container section count does not match the header permutation mask",
        ));
    }
    let seal = isecs.pop().unwrap_or_default();
    let digest = crate::quad::parse_seal(&seal)?;
    Ok((
        decode_index_sections(isecs, header.block_codec, header.perms)?,
        Some(digest),
    ))
}

/// The named-graph layout a header announces must be the one its directory
/// holds: the quad flag with a QUAD_INDEX section and no NAMED_GRAPHS section,
/// or no flag and no QUAD_INDEX section. Anything else is a corrupt (or a
/// hand-edited) header, refused before either layout is read.
fn check_named_layout(header: &Header) -> Result<(), FileError> {
    let quad = header.quad_index_section().is_some();
    if header.has_quad_index() {
        if !quad {
            return Err(FileError::Container(
                "quad-index flag set but the file has no quad-index section",
            ));
        }
        if header.named_graphs_len > 0 {
            return Err(FileError::Container(
                "a file cannot carry both a quad index and a named-graphs section",
            ));
        }
        crate::quad::check_perms(header.perms)?;
    } else if quad {
        return Err(FileError::Container(
            "quad-index section present but the header does not flag it",
        ));
    }
    Ok(())
}

fn container_section_payload_ranges(
    bytes: &[u8],
    container_offset: u64,
    expected_sections: usize,
) -> Result<Vec<ByteRange>, FileError> {
    let (section_count, mut pos) =
        read_uvarint(bytes).ok_or(FileError::Container("truncated count"))?;
    let section_count = usize::try_from(section_count)
        .map_err(|_| FileError::Container("section count too large"))?;
    if section_count != expected_sections {
        return Err(FileError::Container("unexpected section count"));
    }

    let mut ranges = Vec::with_capacity(section_count);
    for _ in 0..section_count {
        let remaining = bytes
            .get(pos..)
            .ok_or(FileError::Container("truncated length"))?;
        let (payload_len, used) =
            read_uvarint(remaining).ok_or(FileError::Container("truncated length"))?;
        pos = pos
            .checked_add(used)
            .ok_or(FileError::Container("section range overflows"))?;
        let payload_len_usize = usize::try_from(payload_len)
            .map_err(|_| FileError::Container("section length too large"))?;
        let payload_end = pos
            .checked_add(payload_len_usize)
            .ok_or(FileError::Container("section range overflows"))?;
        if payload_end > bytes.len() {
            return Err(FileError::Container("section overruns buffer"));
        }
        ranges.push(ByteRange {
            offset: checked_end(container_offset, pos as u64)?,
            len: payload_len,
        });
        pos = payload_end;
    }

    Ok(ranges)
}

/// The permutation payload ranges of an index container holding `sections`
/// sections (the permutations, then — on a quad-index root — the seal, which
/// is not a permutation and is left out).
fn decode_index_section_ranges(
    bytes: &[u8],
    container_offset: u64,
    perms: PermSet,
    sections: usize,
) -> Result<[ByteRange; NUM_PERMS], FileError> {
    let ranges = container_section_payload_ranges(bytes, container_offset, sections)?;
    let mut out = [ByteRange { offset: 0, len: 0 }; NUM_PERMS];
    for (perm, range) in perms.iter().zip(ranges) {
        out[perm.section_index()] = range;
    }
    Ok(out)
}

fn read_uvarint_at<R: RangeReader + ?Sized>(
    reader: &R,
    absolute_offset: u64,
    container_end: u64,
) -> Result<(u64, u64), FileError> {
    if absolute_offset >= container_end {
        return Err(FileError::Container("truncated container varint"));
    }
    let remaining = container_end - absolute_offset;
    let probe_len = remaining.min(10);
    let bytes = reader.read_at(absolute_offset, probe_len)?;
    read_uvarint(&bytes)
        .map(|(value, used)| (value, used as u64))
        .ok_or(FileError::Container("truncated container varint"))
}

/// Locate one section's payload byte range inside a remote container, walking
/// only the (tiny) varint framing â€” no payload bytes are fetched.
pub(crate) fn locate_container_section_ranged<R: RangeReader + ?Sized>(
    reader: &R,
    container_offset: u64,
    container_len: u64,
    section_index: usize,
    expected_sections: u64,
) -> Result<ByteRange, FileError> {
    let container_end = checked_end(container_offset, container_len)?;
    let (section_count, used) = read_uvarint_at(reader, container_offset, container_end)?;
    if section_count != expected_sections {
        return Err(FileError::Container("unexpected container section count"));
    }
    if section_index >= section_count as usize {
        return Err(FileError::Container(
            "container section index out of bounds",
        ));
    }

    let mut pos = checked_end(container_offset, used)?;
    for i in 0..section_count as usize {
        let (payload_len, len_used) = read_uvarint_at(reader, pos, container_end)?;
        pos = checked_end(pos, len_used)?;
        let payload_end = checked_end(pos, payload_len)?;
        if payload_end > container_end {
            return Err(FileError::Container("section overruns buffer"));
        }
        if i == section_index {
            return Ok(ByteRange {
                offset: pos,
                len: payload_len,
            });
        }
        pos = payload_end;
    }
    Err(FileError::Container("container section not found"))
}

/// Open one index container (six tiled permutation sections) **lazily** over a
/// range reader: fetch each section's tile directory (and synopsis trailer,
/// when the file has one) but no tile payloads — tiles fault in on first scan.
/// Returns the index plus its section and tile file ranges (provenance).
///
/// This is the machinery `open_ranged_lazy` always used for the default
/// graph's container at `root_dir_offset`; a named graph's container is the
/// same format at a different offset, so the lazy named-graphs path opens a
/// LARGE graph through this too instead of decoding it resident.
#[allow(clippy::type_complexity)]
fn open_index_container_lazy(
    reader: &std::sync::Arc<dyn RangeReader + Send + Sync>,
    container: ByteRange,
    block_codec: u8,
    has_synopsis: bool,
    read_concurrency: usize,
    perms: PermSet,
    sections: usize,
) -> Result<
    (
        GraphIndex,
        [ByteRange; NUM_PERMS],
        std::sync::Arc<[Vec<(u32, u32, ByteRange)>; NUM_PERMS]>,
    ),
    FileError,
> {
    let mut index_section_ranges = [ByteRange { offset: 0, len: 0 }; NUM_PERMS];
    let mut tile_ranges: [Vec<(u32, u32, ByteRange)>; NUM_PERMS] = Default::default();
    #[allow(clippy::type_complexity)]
    let mut directories: [Vec<(u32, u32, Option<TileSynopsis>)>; NUM_PERMS] = Default::default();
    for (pos, perm) in perms.iter().enumerate() {
        let si = perm.section_index();
        let section = locate_container_section_ranged(
            reader,
            container.offset,
            container.len,
            pos,
            sections as u64,
        )?;
        index_section_ranges[si] = section;
        let dir = read_tile_directory_ranged(reader, section)?;
        // Tile synopses (one extra small tail read per section) let a routed
        // scan prune a tile by a bound secondary component before faulting it.
        let syn = if has_synopsis {
            read_tile_synopsis_ranged(reader, section, &dir)
        } else {
            vec![None; dir.len()]
        };
        directories[si] = dir
            .iter()
            .zip(syn)
            .map(|(e, s)| (e.min_a, e.max_a, s))
            .collect();
        tile_ranges[si] = dir
            .into_iter()
            .map(|e| {
                (
                    e.min_a,
                    e.max_a,
                    ByteRange {
                        offset: section.offset + e.start,
                        len: (e.end - e.start),
                    },
                )
            })
            .collect();
    }

    // The loader fetches and decompresses one tile per call; the bulk
    // loader serves multi-tile scans by coalescing adjacent tile ranges
    // into single range reads (tiles are back-to-back in their section,
    // so a full-section scan is typically one request).
    //
    // Either loader returns `None` (a failed load: the index marks itself
    // incomplete and a reset retries) unless the tile arrived whole and its
    // zone map parses. Without the length check, a short read of a raw
    // (uncompressed) tile decoded as a shorter tile and silently lost rows.
    let tile_ranges = std::sync::Arc::new(tile_ranges);
    let codec = block_codec;
    let loader_ranges = std::sync::Arc::clone(&tile_ranges);
    let loader_reader = reader.clone();
    let loader: crate::index::TileLoader = Box::new(move |si, ti| {
        let (_, _, range) = loader_ranges.get(si)?.get(ti)?;
        let bytes = loader_reader.read_at(range.offset, range.len).ok()?;
        if bytes.len() as u64 != range.len {
            return None;
        }
        checked_tile(codec, &bytes)
    });
    let bulk_ranges = std::sync::Arc::clone(&tile_ranges);
    let bulk_reader = reader.clone();
    let bulk: crate::index::TileBulkLoader = Box::new(move |si, tis| {
        let section = bulk_ranges.get(si)?;
        let want: Option<Vec<ByteRange>> = tis
            .iter()
            .map(|&ti| section.get(ti).map(|&(_, _, r)| r))
            .collect();
        let blobs = read_coalesced(bulk_reader.as_ref(), &want?, TILE_COALESCE_GAP)?;
        blobs.iter().map(|b| checked_tile(codec, b)).collect()
    });
    let mut index =
        GraphIndex::from_remote_directories(directories, perms, loader).with_bulk_loader(bulk);
    // Per-tile encoded lengths (from the directory) feed the join planner's
    // fatness gates — free here, unavailable later without a fetch.
    index.set_tile_lens(std::array::from_fn(|si| {
        tile_ranges[si]
            .iter()
            .map(|&(_, _, r)| r.len.min(u32::MAX as u64) as u32)
            .collect()
    }));
    // The reader's fan-out widens the planner's remote probe budget: a
    // desktop/CLI reader overlapping 16 range reads probes far more cheaply
    // than a phone's serial sync-XHR path.
    index.set_read_concurrency(read_concurrency);
    Ok((index, index_section_ranges, tile_ranges))
}

/// A fetched tile, decompressed, or `None` when it does not decompress or its
/// zone map does not parse: a lazy tile load fails on the first scan that
/// touches it, instead of a corrupt tile reading as an empty or partial one.
fn checked_tile(codec: u8, bytes: &[u8]) -> Option<Vec<u8>> {
    let tile = decompress(codec, bytes).ok()?;
    crate::triples::TripleBlock::parse(&tile).ok()?;
    Some(tile)
}

/// Serialize a complete `.rete` file image from a dictionary, index, and an
/// (optionally empty) encoded pyramid-meta section. `pyramid_levels` records the
/// number of dendrogram rounds the pyramid spans (0 if no pyramid).
///
/// The image is format `0x06`, the one layout every writer produces (the
/// legacy `0x05` image is [`write_file_v05`]).
pub fn write_file(
    dict: &Dictionary,
    index: &GraphIndex,
    has_quads: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
) -> Vec<u8> {
    write_dataset(dict, index, &[], has_quads, pyramid_meta, pyramid_levels)
}

/// The legacy `0x05` image of [`write_file`]. The layout of the first stable
/// generation, kept for the tests that pin its byte layout, for the in-RAM
/// builders that hand their `0x05` image to the one `0x06` finish step, and for
/// `RETE_WRITE_FORMAT=5`.
#[doc(hidden)]
pub fn write_file_v05(
    dict: &Dictionary,
    index: &GraphIndex,
    has_quads: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
) -> Vec<u8> {
    write_dataset_v05(dict, index, &[], has_quads, pyramid_meta, pyramid_levels)
}

/// A finished `0x05` image as the `0x06` file the public writers return (the
/// image is untouched under `RETE_WRITE_FORMAT=5`).
fn into_v06(image: Vec<u8>) -> Vec<u8> {
    crate::build_record::finish_in_ram(image, None)
        .unwrap_or_else(|e| panic!("writing format 0x06: {e}"))
}

/// Encode an index container (v0.2): one raw tiled section payload per
/// permutation the index carries, in [`crate::index::ALL_PERMS`] order, tiles
/// compressed individually with `codec`. A three-permutation index writes three
/// sections — not six with three empty, which would be indistinguishable from
/// an empty graph to a reader that does not check the header mask.
pub(crate) fn encode_index_container(index: &GraphIndex, codec: u8) -> Vec<u8> {
    encode_index_container_sealed(index, codec, None)
}

/// [`encode_index_container`] with an optional trailing **seal** section —
/// the root container of a quad-index file (see `quad.rs`). The seal is what
/// makes every reader that predates the quad index refuse the file: they all
/// check the container's section count before reading a payload.
fn encode_index_container_sealed(index: &GraphIndex, codec: u8, seal: Option<&[u8]>) -> Vec<u8> {
    let payloads: Vec<Vec<u8>> = index
        .perms()
        .iter()
        .map(|perm| encode_tiled_section(index, perm.section_index(), codec))
        .collect();
    let mut refs: Vec<&[u8]> = payloads.iter().map(|p| p.as_slice()).collect();
    if let Some(seal) = seal {
        refs.push(seal);
    }
    encode_container(&refs, CODEC_NONE)
}

/// Encode the named-graphs section: each graph as `(iri, permutation container)`.
fn encode_named_graphs(named: &[(String, GraphIndex)], codec: u8) -> Vec<u8> {
    let mut out = Vec::new();
    write_uvarint(&mut out, named.len() as u64);
    for (iri, index) in named {
        write_uvarint(&mut out, iri.len() as u64);
        out.extend_from_slice(iri.as_bytes());
        let container = encode_index_container(index, codec);
        write_uvarint(&mut out, container.len() as u64);
        out.extend_from_slice(&container);
    }
    out
}

fn decode_named_graphs(
    bytes: &[u8],
    codec: u8,
    perms: PermSet,
) -> Result<Vec<(String, GraphIndex)>, FileError> {
    let (n, mut pos) = read_uvarint(bytes).ok_or(FileError::Container("truncated graph count"))?;
    // Bounds-checked slice within this (already bounded) section. Lengths read
    // below are untrusted, so every range is validated before indexing.
    let bound = |start: usize, len: u64| -> Result<usize, FileError> {
        usize::try_from(len)
            .ok()
            .and_then(|len| start.checked_add(len))
            .filter(|&e| e <= bytes.len())
            .ok_or(FileError::Container("named-graph field overruns buffer"))
    };
    let n = wire_usize(n, "named-graph count too large")?;
    let mut out = Vec::with_capacity(n.min(bytes.len()));
    for _ in 0..n {
        let (ilen, u1) = read_uvarint(bytes.get(pos..).unwrap_or(&[]))
            .ok_or(FileError::Container("truncated iri len"))?;
        pos += u1;
        let iend = bound(pos, ilen)?;
        let iri = String::from_utf8_lossy(&bytes[pos..iend]).into_owned();
        pos = iend;
        let (clen, u2) = read_uvarint(bytes.get(pos..).unwrap_or(&[]))
            .ok_or(FileError::Container("truncated container len"))?;
        pos += u2;
        let cend = bound(pos, clen)?;
        let index = decode_index_container(&bytes[pos..cend], codec, perms)?;
        // Resident, so the count is a pass over tile headers; the planner
        // sizes this graph's patterns by it, not by the file's total.
        index.set_size_hint(u64::from(index.triple_count()));
        out.push((iri, index));
        pos = cend;
    }
    Ok(out)
}

/// Serialize a full RDF *dataset*: the default-graph index plus zero or more
/// named graphs `(iri, index)`, all sharing one dictionary. Format `0x06`; named
/// graphs, given per graph here, are stored as the quad index (`0x06` has no
/// other layout).
pub fn write_dataset(
    dict: &Dictionary,
    default_index: &GraphIndex,
    named: &[(String, GraphIndex)],
    has_quads: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
) -> Vec<u8> {
    write_dataset_with_metadata(
        dict,
        default_index,
        named,
        has_quads,
        pyramid_meta,
        pyramid_levels,
        &[],
        &[],
    )
}

/// The legacy `0x05` image of [`write_dataset`] (see [`write_file_v05`]).
#[doc(hidden)]
pub fn write_dataset_v05(
    dict: &Dictionary,
    default_index: &GraphIndex,
    named: &[(String, GraphIndex)],
    has_quads: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
) -> Vec<u8> {
    write_dataset_with_metadata_v05(
        dict,
        default_index,
        named,
        has_quads,
        pyramid_meta,
        pyramid_levels,
        &[],
        &[],
    )
}

/// Serialize a dictionary to its on-file container bytes (4 front-coded, chunked
/// sections). Exposed so a low-RAM build can serialize **and drop** the live
/// `Dictionary` before building the permutation index — the index build works on
/// id-triples and never needs the dictionary.
pub(crate) fn encode_dict_container(dict: &Dictionary, codec: u8) -> Vec<u8> {
    let raw_sections = dict.sections();
    let dict_payloads: Vec<Vec<u8>> = raw_sections
        .iter()
        .map(|raw| encode_chunked_dict_section_ordered(raw, codec, dict.order()))
        .collect();
    encode_container(
        &[
            dict_payloads[0].as_slice(),
            dict_payloads[1].as_slice(),
            dict_payloads[2].as_slice(),
            dict_payloads[3].as_slice(),
        ],
        CODEC_NONE,
    )
}

/// Serialize a dataset with an opaque **metadata** payload occupying the file's
/// metadata section (the application layer defines its meaning — the CLI stores a
/// JSON Dataset Card there). The section sits immediately after the header and
/// before the dictionary, so `metadata_offset` stays at `HEADER_LEN` and every
/// downstream section shifts by `metadata.len()`. The payload is folded into the
/// `content_hash`, so `verify` covers it and it is tamper-evident.
///
/// Passing an empty `metadata` is byte-identical to [`write_dataset`]: the section
/// is omitted (`metadata_len = 0`, `dictionary_offset = HEADER_LEN`) and the hash
/// is computed over exactly the same parts (a zero-length hash update is a no-op).
#[allow(clippy::too_many_arguments)]
pub fn write_dataset_with_metadata(
    dict: &Dictionary,
    default_index: &GraphIndex,
    named: &[(String, GraphIndex)],
    has_quads: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
    metadata: &[u8],
    text_index: &[u8],
) -> Vec<u8> {
    into_v06(write_dataset_with_metadata_v05(
        dict,
        default_index,
        named,
        has_quads,
        pyramid_meta,
        pyramid_levels,
        metadata,
        text_index,
    ))
}

/// The legacy `0x05` image of [`write_dataset_with_metadata`] (see
/// [`write_file_v05`]).
#[doc(hidden)]
#[allow(clippy::too_many_arguments)]
pub fn write_dataset_with_metadata_v05(
    dict: &Dictionary,
    default_index: &GraphIndex,
    named: &[(String, GraphIndex)],
    has_quads: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
    metadata: &[u8],
    text_index: &[u8],
) -> Vec<u8> {
    let codec = writer_codec();
    let dict_codec = writer_dict_codec();
    let dict_container = encode_dict_container(dict, dict_codec);
    // This entry point takes a finished section, so it reads the section's own
    // scope block to pick the directory kind (6, or 11 for a partial index) and
    // the header's named-graphs bit.
    let scope = (!text_index.is_empty())
        .then(|| crate::text_index::TextIndex::from_section(text_index, codec).ok())
        .flatten()
        .map(|ti| ti.scope().clone());
    let text_index_v2 = scope
        .as_ref()
        .is_some_and(crate::text_index::TextIndexScope::is_postings);
    let text_index_partial = !text_index_v2
        && scope
            .as_ref()
            .is_some_and(crate::text_index::TextIndexScope::restricts_predicates);
    let text_index_named = scope
        .as_ref()
        .is_some_and(crate::text_index::TextIndexScope::covers_named_graphs);
    write_dataset_from_parts(
        &dict_container,
        dict.term_count(),
        default_index,
        NamedPart::PerGraph(named),
        has_quads,
        dict.has_quoted_triples(),
        pyramid_meta,
        pyramid_levels,
        metadata,
        text_index,
        text_index_partial,
        text_index_v2,
        text_index_named,
        dict_codec,
        codec,
        dict.order(),
    )
}

/// How the named graphs reach the writer: one index per graph (the
/// NAMED_GRAPHS section, kind 5), or an encoded quad index (kind 10).
pub(crate) enum NamedPart<'a> {
    PerGraph(&'a [(String, GraphIndex)]),
    Quad(&'a crate::quad::EncodedQuadIndex),
}

/// Assemble the final file image from an **already-serialized** dictionary
/// container (so the caller can drop the live `Dictionary` before calling this)
/// plus the permutation index and optional sections. The byte output is identical
/// to serializing the dictionary inline.
#[allow(clippy::too_many_arguments)]
pub(crate) fn write_dataset_from_parts(
    dict_container: &[u8],
    term_count: u64,
    default_index: &GraphIndex,
    named: NamedPart<'_>,
    has_quads: bool,
    has_quoted_triples: bool,
    pyramid_meta: &[u8],
    pyramid_levels: u16,
    metadata: &[u8],
    text_index: &[u8],
    text_index_partial: bool,
    text_index_v2: bool,
    text_index_named: bool,
    dict_codec: u8,
    codec: u8,
    term_order: crate::term_order::TermOrder,
) -> Vec<u8> {
    // The named graphs: either the per-graph section (kind 5) or the quad index
    // (kind 10), whose digest the root container's seal carries. An empty quad
    // index is written as no named graphs at all.
    let (named_section, quad, named_quads) = match named {
        NamedPart::PerGraph(named) => (
            if named.is_empty() {
                Vec::new()
            } else {
                encode_named_graphs(named, codec)
            },
            None,
            named
                .iter()
                .map(|(_, idx)| idx.triple_count() as u64)
                .sum::<u64>(),
        ),
        NamedPart::Quad(q) if q.graph_count == 0 => (Vec::new(), None, 0),
        NamedPart::Quad(q) => (Vec::new(), Some(q), q.quad_count),
    };
    let seal = quad.map(|q| crate::quad::encode_seal(crate::quad::digest(&q.bytes)));
    let index_container = encode_index_container_sealed(default_index, codec, seal.as_deref());
    // A predicate-restricted index (kind 11) is outside the content hash, like
    // kinds 8 and 9, and starts with its own digest instead: a reader older
    // than 0.4.0 does not see kind 11, so a hashed one would make its `verify`
    // call every such file corrupt. A kind-6 index is hashed, as it always was.
    let text_index_v2 = text_index_v2 && !text_index.is_empty();
    let text_index_partial = text_index_partial && !text_index_v2 && !text_index.is_empty();
    let self_digested = text_index_partial || text_index_v2;
    let digested;
    let text_index: &[u8] = if self_digested {
        digested = crate::text_index::with_partial_digest(text_index);
        &digested
    } else {
        text_index
    };

    // The metadata section (if any) sits between the header and the dictionary,
    // so the dictionary â€” and everything after it â€” shifts forward by its length.
    let meta_section_len = metadata.len() as u64;
    let dict_offset = HEADER_LEN as u64 + meta_section_len;
    let dict_len = dict_container.len() as u64;
    let index_offset = dict_offset + dict_len;
    let index_len = index_container.len() as u64;
    let pyr_offset = index_offset + index_len;
    let pyr_len = pyramid_meta.len() as u64;
    // Optional full-text index between the pyramid and the named graphs.
    let text_offset = pyr_offset + pyr_len;
    let text_len = text_index.len() as u64;
    let named_offset = text_offset + text_len;
    let named_len = named_section.len() as u64;
    // The quad index sits where the named-graphs section would (the two are
    // exclusive).
    let quad_len = quad.map_or(0, |q| q.bytes.len() as u64);

    // Hash parts in physical order, with the metadata payload prepended when
    // present. Omitting it entirely (rather than hashing an empty slice) keeps the
    // no-metadata output's hash byte-identical to the pre-metadata writer.
    // `verify()` rebuilds this exact list from the header — any section added
    // here must be added there too (and covered by a tamper test).
    let mut parts: Vec<&[u8]> = Vec::with_capacity(5);
    if meta_section_len > 0 {
        parts.push(metadata);
    }
    parts.push(dict_container);
    parts.push(&index_container);
    parts.push(pyramid_meta);
    if text_len > 0 && !self_digested {
        parts.push(text_index);
    }
    if named_len > 0 {
        parts.push(&named_section);
    }

    // Length of the trailing schema-pyramid block (0 if none), so a reader can
    // fetch just that block for an index/dictionary/summary-free Tier-0 read.
    let schema_meta_len = crate::meta::schema_block_len(pyramid_meta);

    // The QUAD_INDEX section is not a hash part of its own: the seal inside the
    // index container carries its digest, so the content hash covers it — and a
    // reader that predates it computes the same hash over the same parts.
    let header = Header {
        version: crate::header::LEGACY_FORMAT_VERSION,
        flags: FLAG_TILE_SYNOPSIS
            | if has_quads { FLAG_HAS_QUADS } else { 0 }
            | if quad.is_some() {
                crate::header::FLAG_QUAD_INDEX
            } else {
                0
            }
            | if has_quoted_triples {
                FLAG_HAS_QUOTED_TRIPLES
            } else {
                0
            }
            | if text_len > 0 && text_index_named {
                crate::header::FLAG_TEXT_INDEX_NAMED_GRAPHS
            } else {
                0
            }
            | if term_order == crate::term_order::TermOrder::Sparql {
                crate::header::FLAG_SPARQL_TERM_ORDER
            } else {
                0
            },
        metadata_offset: HEADER_LEN as u64,
        metadata_len: meta_section_len,
        dictionary_offset: dict_offset,
        dictionary_len: dict_len,
        root_dir_offset: index_offset,
        root_dir_len: index_len,
        pyramid_meta_offset: if pyr_len > 0 { pyr_offset } else { 0 },
        pyramid_meta_len: pyr_len,
        dict_codec,
        block_codec: codec,
        pyramid_levels,
        id_widths: 0,
        // Every container in the file — default graph and named graphs alike —
        // is written from an index built with the same set, so the mask is a
        // file-level fact and the default index is its source of truth.
        perms: default_index.perms(),
        quad_count: default_index.triple_count() as u64 + named_quads,
        term_count,
        content_hash: content_hash(&parts),
        named_graphs_offset: if named_len > 0 { named_offset } else { 0 },
        named_graphs_len: named_len,
        schema_meta_len,
        text_index_offset: if text_len > 0 { text_offset } else { 0 },
        text_index_len: text_len,
        text_index_partial: text_len > 0 && text_index_partial,
        text_index_v2: text_len > 0 && text_index_v2,
        build_info_offset: 0,
        build_info_len: 0,
        extra_sections: if quad_len > 0 {
            vec![crate::header::Section {
                kind: crate::header::SectionKind::QuadIndex,
                flags: 0,
                offset: named_offset,
                length: quad_len,
            }]
        } else {
            Vec::new()
        },
    };

    let mut out = Vec::with_capacity(
        HEADER_LEN
            + metadata.len()
            + dict_container.len()
            + index_container.len()
            + pyramid_meta.len()
            + text_index.len()
            + named_section.len()
            + quad_len as usize
            + MAGIC.len(),
    );
    out.extend_from_slice(&header.to_bytes());
    if meta_section_len > 0 {
        out.extend_from_slice(metadata);
    }
    out.extend_from_slice(dict_container);
    out.extend_from_slice(&index_container);
    out.extend_from_slice(pyramid_meta);
    if text_len > 0 {
        out.extend_from_slice(text_index);
    }
    if named_len > 0 {
        out.extend_from_slice(&named_section);
    }
    if let Some(q) = quad {
        out.extend_from_slice(&q.bytes);
    }
    out.extend_from_slice(&MAGIC); // footer marker
    out
}

/// `rdf:type` â€” the predicate that assigns a class to a resource.
pub const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";

/// An **ontology-aware** coarse graph: instead of structural communities, group
/// entities by their `rdf:type` class and aggregate relations between classes.
/// Returns `(subject_class, predicate, object_class, count)` over the default
/// graph. Entities with no type are `(untyped)`; literals are `(literal)`.
/// `rdf:type` triples themselves define the classes and are not counted as
/// relations. This is the dataset's effective schema with instance volumes.
pub fn schema_summary(rete: &Rete) -> Vec<(String, String, String, u32)> {
    schema_profile(rete).1
}

/// Class populations: the number of resources of each `rdf:type` class in the
/// default graph, descending by count. The instance-count companion to
/// [`schema_summary`].
pub fn schema_classes(rete: &Rete) -> Vec<(String, u32)> {
    schema_profile(rete).0
}

/// `(schema_classes, schema_summary)`.
pub type SchemaProfile = (Vec<(String, u32)>, Vec<(String, String, String, u32)>);

/// Both halves of the ontology profile in one pass: `(schema_classes,
/// schema_summary)`. Streams the sorted `rdf:type` range and SPO section in
/// memory that grows with the subject count (about a byte per subject) and the
/// number of distinct class/predicate/class rows, not with the statement
/// count. A file that cannot be streamed (no SPO or POS section, a union
/// default graph) falls back to [`schema_profile_dump`], which materializes
/// every triple.
pub fn schema_profile(rete: &Rete) -> SchemaProfile {
    crate::card_derive::schema_profile_streaming(rete).unwrap_or_else(|| schema_profile_dump(rete))
}

/// The reference derivation behind [`schema_profile`]: dump every default-graph
/// triple and tally in memory. Kept for files the streaming path cannot read,
/// and as the oracle its tests compare against.
pub fn schema_profile_dump(rete: &Rete) -> SchemaProfile {
    use std::collections::{BTreeMap, HashMap};
    let triples = rete.dump(None);

    let mut class_of: HashMap<&str, &str> = HashMap::new();
    let mut class_counts: BTreeMap<&str, u32> = BTreeMap::new();
    for (s, p, o) in &triples {
        if p == RDF_TYPE {
            class_of.insert(s.as_str(), o.as_str());
            *class_counts.entry(o.as_str()).or_default() += 1;
        }
    }
    let classify = |t: &str| -> String {
        if let Some(c) = class_of.get(t) {
            (*c).to_string()
        } else if t.starts_with('"') {
            "(literal)".to_string()
        } else {
            "(untyped)".to_string()
        }
    };

    let mut counts: BTreeMap<(String, String, String), u32> = BTreeMap::new();
    for (s, p, o) in &triples {
        if p == RDF_TYPE {
            continue; // type assertions define classes, not data relations
        }
        *counts
            .entry((classify(s), p.clone(), classify(o)))
            .or_default() += 1;
    }
    let relations = counts
        .into_iter()
        .map(|((a, p, b), c)| (a, p, b, c))
        .collect();
    let mut classes: Vec<(String, u32)> = class_counts
        .into_iter()
        .map(|(c, n)| (c.to_string(), n))
        .collect();
    classes.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    (classes, relations)
}

/// Fetch **only** the metadata section (the opaque Dataset Card blob) via a
/// [`RangeReader`]: read the 1 KiB header, then the metadata byte range â€”
/// nothing else. This is the index-free CARD tier of the exploration model: a
/// remote/S3 client learns the dataset's self-description in **two small range
/// requests**, never touching the dictionary, index, or pyramid. Returns `None`
/// when the file carries no metadata.
///
/// Companion to [`Rete::open_ranged`] (which deliberately *skips* the card to
/// keep the query path minimal); this is the explicit "I want the card" path.
pub fn read_metadata_ranged<R: RangeReader>(reader: &R) -> Result<Option<Vec<u8>>, FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    if crate::v06::open::is_v06(&head) {
        let h = crate::v06::Header06::from_bytes(&head)?;
        return Ok(crate::v06::open::read_card_build(reader, &h)?.0);
    }
    let header = Header::from_bytes(&head)?;
    if header.metadata_len == 0 {
        return Ok(None);
    }
    let bytes = reader.read_at(header.metadata_offset, header.metadata_len)?;
    Ok(Some(bytes))
}

/// The card **with its annex** (format `0x07`) merged back in: the fields the
/// hot card could not hold (`extra`, `description` over 8 KiB) are fetched from
/// the cold annex, a second range request. For a file with no annex (and for
/// every older format) this is [`read_metadata_ranged`].
pub fn read_card_full_ranged<R: RangeReader>(reader: &R) -> Result<Option<Vec<u8>>, FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    if crate::v06::open::is_v06(&head) {
        return Ok(crate::v06::open::read_card_full(reader)?.0);
    }
    read_metadata_ranged(reader)
}

/// Fetch the metadata (Dataset Card) **and** build-info sections via a
/// [`RangeReader`] in the fewest requests: the 1 KiB header, then — because the
/// writer lays the build-info section immediately after the metadata — **one**
/// coalesced range covering both. A file with only one of the two costs the
/// same two requests; a file with neither costs just the header read. This
/// keeps "card + build conditions" within the CARD tier's 1 header + 1 range
/// budget instead of adding a third request.
///
/// Returns `(metadata, build_info)`, each `None` when absent.
#[allow(clippy::type_complexity)]
pub fn read_card_and_build_info_ranged<R: RangeReader>(
    reader: &R,
) -> Result<(Option<Vec<u8>>, Option<Vec<u8>>), FileError> {
    read_card_and_build_info_with_header(reader).map(|(_, m, b)| (m, b))
}

/// [`read_card_and_build_info_ranged`], also returning the parsed [`Header`] it
/// had to read anyway.
///
/// The header is not a bonus: it carries the content hash and the section
/// directory — including whether the file has a TEXT_INDEX section, which the
/// card does not state (see
/// [`read_text_index_token_table_len_ranged`]). A caller that wants both and
/// used the tuple-only form would issue a **second** 1 KiB request for bytes it
/// already had, turning the CARD tier's documented "one header + one coalesced
/// range" into three requests.
#[allow(clippy::type_complexity)]
pub fn read_card_and_build_info_with_header<R: RangeReader>(
    reader: &R,
) -> Result<(Header, Option<Vec<u8>>, Option<Vec<u8>>), FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    let header = Header::from_bytes(&head)?;
    if crate::v06::reads(header.version) {
        let h = crate::v06::Header06::from_bytes(&head)?;
        let (card, build) = crate::v06::open::read_card_build(reader, &h)?;
        return Ok((header, card, build));
    }
    let meta = (header.metadata_offset, header.metadata_len);
    let build = (header.build_info_offset, header.build_info_len);
    if meta.1 > 0 && build.1 > 0 && build.0 == meta.0 + meta.1 {
        // Adjacent (the layout this crate writes): one read spans both.
        let both = reader.read_at(meta.0, meta.1 + build.1)?;
        let (m, b) = usize::try_from(meta.1)
            .ok()
            .and_then(|mid| both.split_at_checked(mid))
            .ok_or(FileError::Container("short card read"))?;
        return Ok((header, Some(m.to_vec()), Some(b.to_vec())));
    }
    let fetch = |off: u64, len: u64| -> Result<Option<Vec<u8>>, FileError> {
        if len == 0 {
            return Ok(None);
        }
        Ok(Some(reader.read_at(off, len)?))
    };
    Ok((header, fetch(meta.0, meta.1)?, fetch(build.0, build.1)?))
}

/// The build-info section of a whole file image, or `None` if absent. The
/// payload is an opaque application-layer blob (the CLI stores build-conditions
/// JSON there); it is **not** covered by the content hash — see
/// [`attach_build_info`].
pub fn read_build_info(bytes: &[u8]) -> Result<Option<Vec<u8>>, FileError> {
    if crate::v06::open::is_v06(bytes) {
        let h = crate::v06::Header06::from_bytes(bytes)?;
        let r = crate::reader::SliceReader::new(bytes);
        return Ok(crate::v06::open::read_card_build(&r, &h)?.1);
    }
    let header = Header::from_bytes(bytes)?;
    if header.build_info_len == 0 {
        return Ok(None);
    }
    let section = checked_slice(bytes, header.build_info_offset, header.build_info_len)
        .ok_or(FileError::Container("build-info section overruns buffer"))?;
    Ok(Some(section.to_vec()))
}

/// Everything needed to splice a build-info section into a finished file
/// **without holding the file in memory**: the rewritten header, where the
/// section goes, and where the bytes that do not move resume.
///
/// See [`plan_build_info`] for what the fields mean together: the build-info
/// section always follows the metadata section, so the layout is
/// `[header][metadata][build info][everything else, verbatim]` — or, for a
/// card placed after the data, `[header][data…][metadata][build info][footer]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildInfoPlan {
    /// The header bytes to write at offset 0.
    pub header: [u8; HEADER_LEN],
    /// Offset the new section is written at: the end of the metadata section
    /// (the length of the unchanged prefix up to and including the card).
    pub insert: u64,
    /// Offset in the **old** file where the bytes that do not move resume. The
    /// span `insert..tail_start` is the old build-info section, if any, and is
    /// the only part of the old file the new one drops.
    pub tail_start: u64,
    /// Length of the file this plan produces.
    pub new_len: u64,
}

/// Plan the splice of a build-info section of `info_len` bytes into a file
/// whose first [`HEADER_LEN`] bytes are `head` and whose total length is
/// `file_len`.
///
/// The section goes immediately after the metadata section — adjacent, so
/// [`read_card_and_build_info_ranged`] fetches card + build info in one
/// coalesced range — and every later section's offset shifts by the length
/// delta. That shift is the whole of the arithmetic, and it lives here so the
/// in-memory splice ([`attach_build_info`]) and any streaming rewriter derive
/// the same header from the same rule instead of each carrying a copy that can
/// drift.
///
/// The content hash is **deliberately left untouched**: build info records the
/// facts that differ between two builds of identical data (timestamp, builder,
/// measured costs), and folding them into the hash would break the
/// reproducible-hash property. `verify` accordingly ignores this section, on an
/// old reader (which sees an unknown kind-7 entry) and a new one alike — so a
/// file that gains, loses or changes a build record **keeps its content
/// identity**.
///
/// `info_len` of 0 plans the removal of an existing section.
pub fn plan_build_info(
    head: &[u8],
    file_len: u64,
    info_len: u64,
) -> Result<BuildInfoPlan, FileError> {
    let mut header = Header::from_bytes(head)?;
    // The insert point: immediately after the metadata section, wherever it
    // lies — at HEADER_LEN as the in-RAM writers place it, or after the data
    // where the memory-bounded build and `recard --in-place` put it
    // (`crate::recard::plan_card_append`). No card: right after the header.
    let insert = if header.metadata_len > 0 {
        header
            .metadata_offset
            .checked_add(header.metadata_len)
            .filter(|&end| header.metadata_offset >= HEADER_LEN as u64 && end <= file_len)
            .ok_or(FileError::Container(
                "the metadata section lies outside the file",
            ))?
    } else {
        HEADER_LEN as u64
    };
    let old_len = header.build_info_len;
    if old_len > 0 && header.build_info_offset != insert {
        return Err(FileError::Container(
            "existing build-info section is not adjacent to the metadata",
        ));
    }
    let tail_start = insert.saturating_add(old_len);
    if tail_start > file_len || insert > file_len {
        return Err(FileError::Container("build-info splice out of bounds"));
    }

    // Shift every section that lives at or after the old tail.
    let shift = |off: &mut u64, len: u64| {
        if len > 0 && *off >= tail_start {
            *off = *off - old_len + info_len;
        }
    };
    shift(&mut header.dictionary_offset, header.dictionary_len);
    shift(&mut header.root_dir_offset, header.root_dir_len);
    shift(&mut header.pyramid_meta_offset, header.pyramid_meta_len);
    shift(&mut header.named_graphs_offset, header.named_graphs_len);
    shift(&mut header.text_index_offset, header.text_index_len);
    for s in &mut header.extra_sections {
        if s.length > 0 && s.offset >= tail_start {
            s.offset = s.offset - old_len + info_len;
        }
    }
    if info_len == 0 {
        header.build_info_offset = 0;
        header.build_info_len = 0;
    } else {
        header.build_info_offset = insert;
        header.build_info_len = info_len;
    }

    Ok(BuildInfoPlan {
        header: header.to_bytes(),
        insert,
        tail_start,
        new_len: file_len - old_len + info_len,
    })
}

/// Attach (or replace) a **build-info** section in a finished file image,
/// returning the new image. Layout and hash semantics: [`plan_build_info`].
///
/// Passing an empty `info` removes an existing section (or returns the image
/// unchanged when there is none).
pub fn attach_build_info(image: &[u8], info: &[u8]) -> Result<Vec<u8>, FileError> {
    if crate::v06::open::is_v06(image) {
        // 0x06: the record lives in the card region; the card stays.
        return crate::v06::write::replace_card_with(
            image,
            crate::v06::write::NewCard::Keep,
            (!info.is_empty()).then_some(info),
        );
    }
    let plan = plan_build_info(image, image.len() as u64, info.len() as u64)?;
    let mut out = Vec::with_capacity(plan.new_len as usize);
    out.extend_from_slice(&plan.header);
    out.extend_from_slice(&image[HEADER_LEN..plan.insert as usize]);
    out.extend_from_slice(info);
    out.extend_from_slice(&image[plan.tail_start as usize..]);
    debug_assert_eq!(out.len() as u64, plan.new_len);
    Ok(out)
}

/// Replace the **metadata** section (the Dataset Card blob) of a finished file
/// image, returning the new image. The section is the first one after the
/// header, so every later section's offset shifts by the length delta.
///
/// Unlike [`attach_build_info`], the metadata payload **is** inside the content
/// hash — it is part of what the file says about itself — so the hash is
/// recomputed here. The result is byte-identical to what the writer would have
/// produced had it been handed this payload in the first place
/// (`write_dataset_with_metadata`): the section sits at `HEADER_LEN`, every
/// later offset is derived from its length, and the hash folds the same parts
/// in the same order.
///
/// Why splice rather than rebuild: the only caller that needs this is a build
/// that has already assembled the file and then learned something about it by
/// **running** its own starter queries against it. Re-deriving the whole image
/// to correct a metadata blob would mean re-parsing the input; a splice costs
/// one memcpy and one rehash of an image that is already resident.
///
/// Passing an empty payload removes the section.
pub fn replace_metadata(image: &[u8], metadata: &[u8]) -> Result<Vec<u8>, FileError> {
    if crate::v06::open::is_v06(image) {
        // 0x06: the card region is rewritten; every section is kept.
        let h = crate::v06::Header06::from_bytes(image)?;
        let (_, build) =
            crate::v06::open::read_card_build(&crate::reader::SliceReader::new(image), &h)?;
        return crate::v06::write::replace_card(
            image,
            (!metadata.is_empty()).then_some(metadata),
            build.as_deref(),
        );
    }
    let mut header = Header::from_bytes(image)?;
    // The writers in this crate always place metadata (when present) at
    // HEADER_LEN; anything else is a file this function must not reshape.
    let insert = HEADER_LEN as u64;
    if header.metadata_len > 0 && header.metadata_offset != insert {
        return Err(FileError::Container(
            "metadata section does not sit immediately after the header",
        ));
    }
    let old_len = header.metadata_len;
    let tail_start = (insert + old_len) as usize;
    if tail_start > image.len() {
        return Err(FileError::Container("metadata splice out of bounds"));
    }
    let new_len = metadata.len() as u64;

    let shift = |off: &mut u64, len: u64| {
        if len > 0 && *off >= insert + old_len {
            *off = *off - old_len + new_len;
        }
    };
    shift(&mut header.dictionary_offset, header.dictionary_len);
    shift(&mut header.root_dir_offset, header.root_dir_len);
    shift(&mut header.pyramid_meta_offset, header.pyramid_meta_len);
    shift(&mut header.named_graphs_offset, header.named_graphs_len);
    shift(&mut header.text_index_offset, header.text_index_len);
    shift(&mut header.build_info_offset, header.build_info_len);
    for s in &mut header.extra_sections {
        if s.length > 0 && s.offset >= insert + old_len {
            s.offset = s.offset - old_len + new_len;
        }
    }
    header.metadata_offset = insert;
    header.metadata_len = new_len;

    let mut out = Vec::with_capacity(image.len() - old_len as usize + metadata.len());
    out.extend_from_slice(&header.to_bytes());
    out.extend_from_slice(metadata);
    out.extend_from_slice(&image[tail_start..]);
    // The payload changed, so the hash must: recompute it over the same part
    // list `verify` will rebuild from this very header, then re-serialize the
    // header carrying it.
    header.content_hash = hash_of_sections(&header, &out)?;
    out[..HEADER_LEN].copy_from_slice(&header.to_bytes());
    Ok(out)
}

/// The content hash of a file image, folded over exactly the parts the writer
/// hashed (see `write_dataset_from_parts`): the metadata payload when present,
/// then dict, index, pyramid-meta, and — when present — the text index and the
/// named graphs. [`verify`] compares this against the header; [`replace_metadata`]
/// writes it.
fn hash_of_sections(header: &Header, bytes: &[u8]) -> Result<[u8; 16], FileError> {
    let slice = |off: u64, len: u64| -> Result<&[u8], FileError> {
        // `off` and `len` come STRAIGHT FROM THE FILE HEADER, so a crafted or
        // corrupt .rete can set them near u64::MAX and make `off + len` overflow
        // — which panics in debug and wraps in release, BEFORE `.get()` gets the
        // chance to reject the range. Found by the weekly fuzz run
        // (fuzz_targets/open.rs, "attempt to add with overflow"). Saturating the
        // sum turns both cases into the same clean Container error.
        // `checked_slice` also refuses an offset past this target's usize
        // (wasm32), which `as usize` used to wrap onto other bytes.
        checked_slice(bytes, off, len).ok_or(FileError::Container("section overruns buffer"))
    };
    let parts = content_hash_parts(header)
        .into_iter()
        .map(|(off, len)| slice(off, len))
        .collect::<Result<Vec<&[u8]>, FileError>>()?;
    Ok(content_hash(&parts))
}

/// The byte ranges the content hash folds, **in the order it folds them**: the
/// metadata payload when present, then dictionary, index, pyramid-meta, and —
/// when present — a kind-6 text index and the named graphs. Build info, the
/// self-digested kinds (8 LABEL_INDEX, 9 SCHEMA, 11 predicate-restricted text
/// index) and any section kind this reader does not know are deliberately
/// outside it. The quad index (kind 10) is not a range here either: its digest
/// is the seal at the end of the index container, so it is hashed by reference.
///
/// The one list [`verify`], [`verify_ranged`] and [`replace_metadata`] hash
/// over, and what a streaming rewriter (`rete recard`) feeds a hasher while it
/// copies — so a section a future format adds to the hash is added here, once,
/// and every one of them follows.
pub fn content_hash_parts(header: &Header) -> Vec<(u64, u64)> {
    let mut parts: Vec<(u64, u64)> = Vec::with_capacity(6);
    if header.metadata_len > 0 {
        parts.push((header.metadata_offset, header.metadata_len));
    }
    parts.push((header.dictionary_offset, header.dictionary_len));
    parts.push((header.root_dir_offset, header.root_dir_len));
    // A zero-length pyramid folds nothing either way; it is listed only when
    // present so the ranges a rewriter walks are all real sections.
    if header.pyramid_meta_len > 0 {
        parts.push((header.pyramid_meta_offset, header.pyramid_meta_len));
    }
    // A kind-11 (predicate-restricted) text index is self-digested instead.
    if header.text_index_len > 0 && !header.text_index_self_digested() {
        parts.push((header.text_index_offset, header.text_index_len));
    }
    if header.named_graphs_len > 0 {
        parts.push((header.named_graphs_offset, header.named_graphs_len));
    }
    parts
}

/// `verify` for a `0x06` file over any reader: what failed (empty = all good).
/// `only` restricts the section checks to one kind (`verify --section`).
pub fn verify_ranged_v06(
    reader: &dyn crate::reader::RangeReader,
    head: &[u8],
    only: Option<u8>,
) -> Result<Vec<String>, FileError> {
    const SLICE: u64 = 8 << 20;
    let h = crate::v06::Header06::from_bytes(head)?;
    if h.file_len != reader.len() {
        return Ok(vec!["file length".to_string()]);
    }
    let mut bad = Vec::new();
    let root_bytes = reader.read_at(crate::v06::HEADER_LEN as u64, h.root_len as u64)?;
    if crate::v06::digest16(&root_bytes) != h.root_digest {
        bad.push("root".to_string());
        return Ok(bad);
    }
    let root = crate::v06::Root06::decode(&root_bytes, h.internal_codec)?;
    if crate::v06::content_hash(&h) != h.content_hash {
        bad.push("content hash".to_string());
    }
    let card = h.card_range();
    if only.is_none() && card.len > 0 {
        let stored = reader.read_at(card.offset, card.len)?;
        if crate::v06::digest16(&stored) != h.card_digest {
            bad.push("card".to_string());
        }
    }
    for s in &root.sections {
        if only.is_some_and(|k| k != s.kind) {
            continue;
        }
        let a = match s.abs(&h) {
            Ok(a) if a.offset + a.len <= h.file_len => a,
            _ => {
                bad.push(crate::v06::kind::name(s.kind).to_string());
                continue;
            }
        };
        let mut hs = blake3::Hasher::new();
        let mut at = a.offset;
        while at < a.offset + a.len {
            let n = (a.offset + a.len - at).min(SLICE);
            hs.update(&reader.read_at(at, n)?);
            at += n;
        }
        if hs.finalize().as_bytes()[..16] != s.digest {
            bad.push(crate::v06::kind::name(s.kind).to_string());
        }
    }
    if only.is_none() {
        let n = crate::v06::FOOTER.len() as u64;
        if reader.read_at(h.file_len - n, n)? != crate::v06::footer(h.version) {
            bad.push("footer".to_string());
        }
    }
    Ok(bad)
}

/// Recompute the content hash from a file image and check it against the header
/// — detects corruption or truncation of the payload sections. The
/// LABEL_INDEX, SCHEMA and predicate-restricted TEXT_INDEX sections (kinds 8,
/// 9, 11) are outside that hash — an older reader's `verify` must keep passing
/// on a file that carries them — so each is checked against its own leading
/// digest instead. The QUAD_INDEX section (kind 10) is hashed by reference: its
/// digest is the seal inside the (hashed) index container, checked here.
pub fn verify(bytes: &[u8]) -> Result<bool, FileError> {
    if crate::v06::open::is_v06(bytes) {
        let r: std::sync::Arc<dyn RangeReader + Send + Sync> =
            std::sync::Arc::new(crate::reader::BytesReader(std::sync::Arc::from(bytes)));
        return crate::v06::open::V06File::open(r, bytes)?.verify(None);
    }
    let header = Header::from_bytes(bytes)?;
    if hash_of_sections(&header, bytes)? != header.content_hash {
        return Ok(false);
    }
    // The QUAD_INDEX section is covered through the seal's digest (inside the
    // hashed index container), so it is checked against that.
    if header.has_quad_index() || header.quad_index_section().is_some() {
        check_named_layout(&header)?;
        let slice = |off: u64, len: u64| -> Result<&[u8], FileError> {
            checked_slice(bytes, off, len).ok_or(FileError::Container("section overruns buffer"))
        };
        let root = slice(header.root_dir_offset, header.root_dir_len)?;
        let ranges = container_section_payload_ranges(
            root,
            header.root_dir_offset,
            header.index_container_sections(),
        )?;
        let seal = ranges
            .last()
            .ok_or(FileError::Container("missing quad-index seal"))?;
        let want = crate::quad::parse_seal(slice(seal.offset, seal.len)?)?;
        let q = header
            .quad_index_section()
            .ok_or(FileError::Container("missing quad-index section"))?;
        if crate::quad::digest(slice(q.offset, q.length)?) != want {
            return Ok(false);
        }
    }
    for s in self_digested_sections(&header) {
        let section = checked_slice(bytes, s.offset, s.length)
            .ok_or(FileError::Container("section overruns buffer"))?;
        if !crate::label_index::digest_ok(section) {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The sections that carry their own leading 16-byte digest rather than being
/// folded into the header content hash: LABEL_INDEX (8), SCHEMA (9) and a
/// predicate-restricted TEXT_INDEX (11).
fn self_digested_sections(header: &Header) -> Vec<Section> {
    [
        header.label_index_section(),
        header.schema_section(),
        header
            .section(crate::header::SectionKind::TextIndexPartial)
            .filter(|s| s.length > 0),
        header
            .section(crate::header::SectionKind::TextIndexPostings)
            .filter(|s| s.length > 0),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// Append LABEL_INDEX / SCHEMA sections (kinds 8, 9) to a finished file image,
/// just before its 4-byte footer, and return the new image.
///
/// They sit outside the content hash, so nothing before them moves and the
/// hash is unchanged: only the header's directory gains entries. An empty
/// payload is skipped. Each kind may be appended once; a second append of a
/// kind the file already carries is an error, as is any other kind.
pub fn append_sections(
    image: &[u8],
    sections: &[(SectionKind, &[u8])],
) -> Result<Vec<u8>, FileError> {
    let lens: Vec<(SectionKind, u64)> =
        sections.iter().map(|(k, b)| (*k, b.len() as u64)).collect();
    let (header, body_end) = plan_append(image, image.len() as u64, &lens)?;
    let extra: usize = sections.iter().map(|(_, b)| b.len()).sum();
    let mut out = Vec::with_capacity(image.len() + extra);
    out.extend_from_slice(&header.to_bytes());
    out.extend_from_slice(&image[HEADER_LEN..body_end as usize]);
    for (_, b) in sections {
        out.extend_from_slice(b);
    }
    out.extend_from_slice(&MAGIC);
    Ok(out)
}

/// The header an append produces, and where the old footer starts.
fn plan_append(
    head: &[u8],
    file_len: u64,
    sections: &[(SectionKind, u64)],
) -> Result<(Header, u64), FileError> {
    let mut header = Header::from_bytes(head)?;
    if header.expected_file_len() != Some(file_len) {
        return Err(FileError::Container(
            "cannot append sections: the file length does not match its header",
        ));
    }
    let body_end = file_len - MAGIC.len() as u64;
    let mut at = body_end;
    for &(kind, len) in sections {
        if !matches!(kind, SectionKind::LabelIndex | SectionKind::Schema)
            && kind != crate::header::BLOB_DATA_05
            && kind != crate::header::SEAL_05
            && kind != crate::header::SEAL_INDEX_05
            && kind != crate::header::SPATIAL_INDEX_05
            && kind != crate::header::VECTOR_INDEX_05
            && kind != crate::header::CSR_OPT_05
        {
            return Err(FileError::Container(
                "only LABEL_INDEX, SCHEMA and the in-RAM build's transient 0x08 sections can be appended",
            ));
        }
        if len == 0 {
            continue;
        }
        if header.section(kind).is_some_and(|s| s.length > 0) {
            return Err(FileError::Container(
                "the file already carries that section",
            ));
        }
        header = header.with_section(kind, at, len);
        at += len;
    }
    Ok((header, body_end))
}

/// Open a file's dictionary over a [`RangeReader`] with only its chunk
/// directories resident — for the memory-bounded build, which resolves the
/// SCHEMA section's few class and predicate ids through the file it just
/// wrote.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn open_dictionary_lazy<R: RangeReader + Send + Sync + 'static>(
    reader: R,
) -> Result<Dictionary, FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    let header = Header::from_bytes(&head)?;
    ranged_chunked_dictionary(&std::sync::Arc::new(reader), &header, [true; 4])
}

/// [`verify`] over a [`RangeReader`](crate::reader::RangeReader), streaming:
/// the hashed sections are read in bounded slices and folded into one BLAKE3
/// state, so peak memory is one slice, not the file. The same sections, in
/// the same order, as `hash_of_sections`; on a 49 GB file the in-memory form
/// needs 49 GB.
pub fn verify_ranged(reader: &dyn crate::reader::RangeReader) -> Result<bool, FileError> {
    /// Read size per step: large enough that a local or remote read is
    /// throughput-bound, small enough to be negligible next to any budget.
    const SLICE: u64 = 8 << 20;
    let len = reader.len();
    if len < HEADER_LEN as u64 {
        return Err(FileError::Container("file shorter than its header"));
    }
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    if crate::v06::open::is_v06(&head) {
        return verify_ranged_v06(reader, &head, None).map(|bad| bad.is_empty());
    }
    let header = Header::from_bytes(&head)?;
    let mut h = blake3::Hasher::new();
    for (off, n) in content_hash_parts(&header) {
        // Offsets come straight from the header: reject an overrun (or an
        // overflowing sum) before reading, as `hash_of_sections` does.
        if off.checked_add(n).is_none_or(|end| end > len) {
            return Err(FileError::Container("section overruns buffer"));
        }
        let mut at = off;
        while at < off + n {
            let take = (off + n - at).min(SLICE);
            h.update(&reader.read_at(at, take)?);
            at += take;
        }
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&h.finalize().as_bytes()[..16]);
    if out != header.content_hash {
        return Ok(false);
    }
    // The QUAD_INDEX section, against the digest in the index container's seal
    // (see `verify`), streamed the same way.
    if header.has_quad_index() || header.quad_index_section().is_some() {
        check_named_layout(&header)?;
        let sections = header.index_container_sections();
        let seal = locate_container_section_ranged(
            reader,
            header.root_dir_offset,
            header.root_dir_len,
            sections - 1,
            sections as u64,
        )?;
        let want = crate::quad::parse_seal(&reader.read_at(seal.offset, seal.len)?)?;
        let q = header
            .quad_index_section()
            .ok_or(FileError::Container("missing quad-index section"))?;
        if q.offset.checked_add(q.length).is_none_or(|end| end > len) {
            return Err(FileError::Container("section overruns buffer"));
        }
        let mut h = blake3::Hasher::new();
        let mut at = q.offset;
        while at < q.offset + q.length {
            let take = (q.offset + q.length - at).min(SLICE);
            h.update(&reader.read_at(at, take)?);
            at += take;
        }
        let mut got = [0u8; 16];
        got.copy_from_slice(&h.finalize().as_bytes()[..16]);
        if got != want {
            return Ok(false);
        }
    }
    // The self-digested sections (kinds 8, 9, 11), streamed the same way.
    for s in self_digested_sections(&header) {
        if s.length < 16 || s.offset.checked_add(s.length).is_none_or(|end| end > len) {
            return Err(FileError::Container("section overruns buffer"));
        }
        let want = reader.read_at(s.offset, 16)?;
        let mut h = blake3::Hasher::new();
        let mut at = s.offset + 16;
        while at < s.offset + s.length {
            let take = (s.offset + s.length - at).min(SLICE);
            h.update(&reader.read_at(at, take)?);
            at += take;
        }
        if h.finalize().as_bytes()[..16] != want[..] {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Faults the pyramid meta in on first access. `None` = the fetch failed.
type PyramidLoader = Box<dyn Fn() -> Option<PyramidMeta> + Send + Sync>;

/// The pyramid-meta section, held either resident (eager opens) or deferred
/// (the lazy remote open). SPARQL never touches the pyramid, but on a Wikidata
/// file it can be tens of MB (114k communities, millions of superedges), so a
/// remote SPARQL query must not pay to fetch it — it faults in only when a
/// community/pyramid query actually calls [`Rete::pyramid`].
enum PyramidSlot {
    Resident(Option<PyramidMeta>),
    Lazy {
        loader: PyramidLoader,
        cell: std::sync::OnceLock<Option<PyramidMeta>>,
    },
}

/// A section held resident (eager opens) or faulted in on first use (lazy
/// opens) — the LABEL_INDEX and SCHEMA sections. `None` inside means the file
/// has no such section, or it could not be read or parsed: both are optional
/// and derived, so a bad one degrades to "absent" (and `verify` reports it).
pub(crate) enum SectionSlot<T> {
    Resident(Option<T>),
    Lazy {
        loader: Box<dyn Fn() -> Option<T> + Send + Sync>,
        cell: std::sync::OnceLock<Option<T>>,
    },
}

impl<T> SectionSlot<T> {
    /// The section, faulting it in on the lazy path.
    pub(crate) fn get(&self) -> Option<&T> {
        match self {
            SectionSlot::Resident(v) => v.as_ref(),
            SectionSlot::Lazy { loader, cell } => cell.get_or_init(loader).as_ref(),
        }
    }

    /// The section only if it is resident or already faulted — never a read.
    pub(crate) fn get_if_loaded(&self) -> Option<&T> {
        match self {
            SectionSlot::Resident(v) => v.as_ref(),
            SectionSlot::Lazy { cell, .. } => cell.get().and_then(|o| o.as_ref()),
        }
    }
}

/// The LABEL_INDEX of a file image held in memory.
fn resident_label_slot<'a>(
    header: &Header,
    region: &dyn Fn(u64, u64) -> Result<&'a [u8], FileError>,
) -> SectionSlot<crate::label_index::LabelIndex> {
    SectionSlot::Resident(header.label_index_section().and_then(|s| {
        let bytes = region(s.offset, s.length).ok()?;
        crate::label_index::LabelIndex::from_section(bytes, header.block_codec).ok()
    }))
}

/// The SCHEMA section of a file image held in memory.
fn resident_schema_slot<'a>(
    header: &Header,
    region: &dyn Fn(u64, u64) -> Result<&'a [u8], FileError>,
) -> SectionSlot<crate::schema_section::SchemaMeta> {
    SectionSlot::Resident(header.schema_section().and_then(|s| {
        crate::schema_section::SchemaMeta::decode(region(s.offset, s.length).ok()?).ok()
    }))
}

/// The deferred LABEL_INDEX of a ranged open: the first search reads the
/// section head (preamble + root, ≤ [`crate::label_index::HEAD_READ`] bytes),
/// then one directory node per level and the data blocks it needs.
fn ranged_label_slot<R: RangeReader + Send + Sync + 'static>(
    reader: &std::sync::Arc<R>,
    header: &Header,
) -> SectionSlot<crate::label_index::LabelIndex> {
    let Some(s) = header.label_index_section() else {
        return SectionSlot::Resident(None);
    };
    let r = reader.clone();
    let codec = header.block_codec;
    SectionSlot::Lazy {
        loader: Box::new(move || {
            let head = r
                .read_at(s.offset, crate::label_index::HEAD_READ.min(s.length))
                .ok()?;
            let rr = r.clone();
            let loader = Box::new(move |off: u64, len: u64| rr.read_at(s.offset + off, len).ok());
            crate::label_index::LabelIndex::from_head(&head, s.length, codec, loader).ok()
        }),
        cell: std::sync::OnceLock::new(),
    }
}

/// The deferred SCHEMA section of a ranged open: one range read, on first use.
fn ranged_schema_slot<R: RangeReader + Send + Sync + 'static>(
    reader: &std::sync::Arc<R>,
    header: &Header,
) -> SectionSlot<crate::schema_section::SchemaMeta> {
    let Some(s) = header.schema_section() else {
        return SectionSlot::Resident(None);
    };
    let r = reader.clone();
    SectionSlot::Lazy {
        loader: Box::new(move || {
            let bytes = r.read_at(s.offset, s.length).ok()?;
            crate::schema_section::SchemaMeta::decode(&bytes).ok()
        }),
        cell: std::sync::OnceLock::new(),
    }
}

/// Read and decode a file's SCHEMA section over a [`RangeReader`] — the
/// header and one range. `Ok(None)` when the file has none (or it is
/// malformed: the section is optional and derived).
pub fn read_schema_ranged<R: RangeReader + ?Sized>(
    reader: &R,
) -> Result<Option<crate::schema_section::SchemaMeta>, FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    let header = Header::from_bytes(&head)?;
    Ok(read_schema_with_header(reader, &header))
}

fn read_schema_with_header<R: RangeReader + ?Sized>(
    reader: &R,
    header: &Header,
) -> Option<crate::schema_section::SchemaMeta> {
    if crate::v06::reads(header.version) {
        let b = crate::v06::open::read_schema_bytes(reader).ok()??;
        return crate::schema_section::SchemaMeta::decode(&b).ok();
    }
    let s = header.schema_section()?;
    let bytes = reader.read_at(s.offset, s.length).ok()?;
    crate::schema_section::SchemaMeta::decode(&bytes).ok()
}

/// Faults the text index in on first search. `None` = the file has none, or the
/// fetch/parse failed.
type TextIndexLoader = Box<dyn Fn() -> Option<crate::text_index::TextIndex> + Send + Sync>;

/// Answers the token table's byte length from the section's first ≤10 bytes —
/// the length varint alone, never the table it measures.
type TokenTableProbe = Box<dyn Fn() -> Option<u64> + Send + Sync>;

/// The TEXT_INDEX section, held either resident (eager opens decode the whole
/// thing) or deferred (the lazy remote open keeps only a loader that fetches the
/// token table on first search, then faults posting lists one at a time). SPARQL
/// never touches it, so the lazy remote path keeps its small range budget.
///
/// Both variants can also answer how long the section's leading **token table**
/// is without faulting it — the figure a caller needs to state what a first
/// search will cost, since `header.text_index_len` counts the postings blob too
/// and overstates it by several times on a literal-heavy graph.
enum TextIndexSlot {
    Resident {
        index: Option<crate::text_index::TextIndex>,
        /// Measured from the section bytes this open already held; `None` when
        /// the file carries no text index.
        token_table_len: Option<u64>,
    },
    Lazy {
        loader: TextIndexLoader,
        cell: std::sync::OnceLock<Option<crate::text_index::TextIndex>>,
        /// One ≤10-byte range read, memoized in `token_table_cell`.
        token_table: TokenTableProbe,
        token_table_cell: std::sync::OnceLock<Option<u64>>,
    },
}

impl TextIndexSlot {
    /// The parsed index, faulting it in (token table first) on the lazy path.
    fn index(&self) -> Option<&crate::text_index::TextIndex> {
        match self {
            TextIndexSlot::Resident { index, .. } => index.as_ref(),
            TextIndexSlot::Lazy { loader, cell, .. } => cell.get_or_init(loader).as_ref(),
        }
    }

    /// Byte length of the section's leading token table — see
    /// [`Rete::text_index_token_table_len`].
    fn token_table_len(&self) -> Option<u64> {
        match self {
            TextIndexSlot::Resident {
                token_table_len, ..
            } => *token_table_len,
            TextIndexSlot::Lazy {
                token_table,
                token_table_cell,
                ..
            } => *token_table_cell.get_or_init(token_table),
        }
    }
}

/// Decode a whole TEXT_INDEX section held in memory, measuring its token table
/// on the way past. `section` is `None` when the file carries no text index.
fn resident_text_index_slot(section: Option<&[u8]>, codec: u8) -> Result<TextIndexSlot, FileError> {
    let Some(section) = section else {
        return Ok(TextIndexSlot::Resident {
            index: None,
            token_table_len: None,
        });
    };
    Ok(TextIndexSlot::Resident {
        index: Some(
            crate::text_index::TextIndex::from_section(section, codec)
                .map_err(|_| FileError::Container("malformed text index"))?,
        ),
        token_table_len: crate::text_index::TextIndex::postings_base(section).map(|b| b as u64),
    })
}

/// Byte length of the TEXT_INDEX section's leading **token table**, from a
/// header a caller has already parsed — the prefix range a first
/// [`Rete::text_search`] fetches, and the honest figure to quote as its cost
/// (`header.text_index_len` counts the postings blob too and overstates it
/// several-fold). `None` when the file carries no text index, or its first
/// bytes could not be read.
///
/// Costs **one range read of ≤10 bytes** — the section's leading length varint
/// and nothing else, never the table it measures. This is the free-standing
/// companion to [`Rete::text_index_token_table_len`], for readers that hold a
/// [`Header`] and a [`RangeReader`] but never open the file (the CARD tier:
/// `rete card`, `rete card-url`).
pub fn read_text_index_token_table_len_ranged<R: RangeReader + ?Sized>(
    reader: &R,
    header: &Header,
) -> Option<u64> {
    if crate::v06::reads(header.version) {
        return crate::v06::open::read_token_table_bytes(reader);
    }
    let (ti_off, ti_len) = header.text_index_payload();
    if ti_len == 0 {
        return None;
    }
    read_token_table_len(reader, ti_off, ti_len)
}

/// Byte length of the TEXT_INDEX section's leading token table — its length
/// varint plus the compressed table, i.e. the prefix range a first search
/// fetches. Reads the section's first ≤10 bytes and nothing else.
fn read_token_table_len<R: RangeReader + ?Sized>(reader: &R, off: u64, len: u64) -> Option<u64> {
    let head = reader.read_at(off, 10u64.min(len)).ok()?;
    let (ttlen, n) = crate::varint::read_uvarint(&head)?;
    Some((n as u64 + ttlen).min(len))
}

/// A named graph's container decodes RESIDENT (one range read, one decode) up
/// to this size on the lazy path; a larger container opens as a remote-lazy
/// tile index instead, so one selective `GRAPH <g>` query over a multi-GB
/// graph faults only the tile directories plus the tiles it touches.
const NAMED_GRAPH_RESIDENT_MAX: u64 = 1 << 20; // 1 MiB

/// Largest quad-index graph (in quads) a many-graph walk evaluates through an
/// owned, dropped view ([`Rete::named_graph_transient`]) rather than a memoised
/// one. A view is ~1–2 KB of descriptors whatever the graph's size, so keeping
/// one per graph is what grows with the graph count; past this size a graph is
/// worth memoising, and its rows are no longer worth materializing per graph.
pub const TRANSIENT_GRAPH_QUADS: u64 = 1024;

/// Entries per lazily-allocated named-graph slab. The outer table is sized by
/// the section's leading count varint, which is UNTRUSTED — slabbing keeps a
/// hostile count from ballooning the allocation (the outer table costs a few
/// bytes per claimed slab; entry storage only materializes when touched).
const NAMED_SLAB: usize = 1024;

/// First read of the named-graph walk, and the floor its ramp resets to. One
/// chunk covers a few dozen small-graph records, so a `LIMIT`ed `GRAPH ?g`
/// pays exactly one small read — the targeted-query win this size protects.
const NAMED_WALK_CHUNK: u64 = 64 * 1024;

/// Ceiling of the walk's geometric read ramp — the read size an exhaustive
/// walk converges to (and starts at, when the demand is known exhaustive).
///
/// Sized from measurement, not taste. Against the nkod reference file
/// (67.9 MB, 31,974 named graphs, 65.4 MB section) the fixed 64 KiB walk cost
/// 262 requests / ~16.5 s in Chromium where the old eager whole-section fetch
/// cost ~8.5 s — i.e. ~31 ms of per-request overhead on ~8 s of transfer
/// (~7.7 MB/s). At 8 MiB per read a chunk transfers in ~1 s, putting the
/// request overhead near 3% of total time; halving the cap to 4 MiB doubles
/// that overhead, doubling the cap to 16 MiB buys back under 2% while doubling
/// both the walk buffer a wasm32 session must hold resident and the worst-case
/// over-read past the point a query stops. 8 MiB is the knee.
const NAMED_WALK_CHUNK_MAX: u64 = 8 * 1024 * 1024;

/// One named graph, walked lazily out of the NAMED_GRAPHS section.
#[derive(Default)]
struct NamedEntry {
    /// `(iri, absolute byte range of the graph's index container)` — filled
    /// when the sequential directory walk reaches this slot.
    meta: std::sync::OnceLock<(String, ByteRange)>,
    /// The graph's permutation index, opened on first access. Boxed: most
    /// entries of a many-graph dataset are never touched by a given query.
    index: std::sync::OnceLock<Box<GraphIndex>>,
}

/// Sequential position of the lazy named-graphs walk. The section has no
/// random-access directory — each entry's offset is the previous entry's end —
/// so entries are parsed strictly in order and memoised.
#[derive(Default)]
struct NamedWalk {
    /// Next entry index to parse.
    next: usize,
    /// Absolute file offset of that entry's header; `0` = the leading count
    /// varint has not been consumed yet (offset 0 is the file header, never
    /// inside a section).
    pos: u64,
    /// Read buffer carried ACROSS walk calls: `buf` holds the section bytes at
    /// `[buf_off, buf_off + buf.len())`. Entry-by-entry iteration (the
    /// `GRAPH ?g` path advances one entry per call) parses ~30 small-graph
    /// headers per 64 KiB chunk instead of re-reading a chunk per entry.
    /// [`LazyNamedGraphs::open_graph`] also serves whole small containers out
    /// of it, so a bulk chunk's ride-along payloads are never re-fetched.
    buf: Vec<u8>,
    buf_off: u64,
    /// Current read size of the geometric ramp (`0` = not started; treated as
    /// [`NAMED_WALK_CHUNK`]). Doubles on every buffer refill up to
    /// [`NAMED_WALK_CHUNK_MAX`], so a walk that keeps going converges to bulk
    /// reads after fetching at most as many bytes as it already used (the
    /// doubling bound: wasted read-ahead ≤ useful bytes). Reset to the floor
    /// whenever an oversized container is parsed — see `big_seen`.
    chunk: u64,
    /// A container larger than [`NAMED_GRAPH_RESIDENT_MAX`] has been parsed.
    /// Such graphs open tile-lazily (their payload bytes are NOT wanted by the
    /// walk), so ride-along prefetch stops paying off: the ramp resets and the
    /// exhaustive-demand hint stops seeding full-size reads. Without this, a
    /// header walk over a file of multi-MB containers would fetch the payloads
    /// it exists to hop over.
    big_seen: bool,
}

/// The NAMED_GRAPHS section opened lazily over a [`RangeReader`]: nothing is
/// fetched at open. The section is a count varint followed by
/// `iri_len | iri | container_len | container` records, so the directory is
/// walked forward on demand — header bytes only, skipping container payloads —
/// and each touched graph's index is decoded (or opened tile-lazily) on first
/// access. A `LIMIT`ed `GRAPH ?g` query therefore reads a prefix of the
/// section; only a query that genuinely touches every graph (e.g. a full
/// `COUNT` over `GRAPH ?g`) walks it all — which is exactly what the eager
/// open used to fetch unconditionally.
///
/// **Failure contract** (same as lazy tiles/chunks): a failed read or a
/// malformed record sets a sticky flag and the accessor returns `None`;
/// nothing failed is ever memoised, so a later evaluation retries.
pub(crate) struct LazyNamedGraphs {
    reader: std::sync::Arc<dyn RangeReader + Send + Sync>,
    /// Absolute byte range of the NAMED_GRAPHS section.
    section: ByteRange,
    codec: u8,
    has_synopsis: bool,
    read_concurrency: usize,
    /// The file's permutation set — every graph container in a file carries
    /// the same one, so it comes from the header rather than per graph.
    perms: PermSet,
    /// `(count, slab table)` — set once the leading count varint is read.
    /// Slabs allocate on first touch; boxed slices never move, so `&` handed
    /// out to entries stay valid for `&self`'s lifetime with no unsafe.
    #[allow(clippy::type_complexity)]
    dir: std::sync::OnceLock<(usize, Box<[std::sync::OnceLock<Box<[NamedEntry]>>]>)>,
    walk: std::sync::Mutex<NamedWalk>,
    failed: std::sync::atomic::AtomicBool,
    /// Tile-cache byte cap applied to each LARGE (lazily-opened, loader-bearing)
    /// named graph as it is opened (bounded-export phase 2). `u64::MAX` =
    /// unlimited. Small resident graphs (no loader, ≤ 1 MiB) are never capped —
    /// an evicted tile could not be reloaded — but they are bounded by size and
    /// released per slot, so they need no cap.
    tile_cap: std::sync::atomic::AtomicU64,
}

impl LazyNamedGraphs {
    fn new(
        reader: std::sync::Arc<dyn RangeReader + Send + Sync>,
        section: ByteRange,
        codec: u8,
        has_synopsis: bool,
        read_concurrency: usize,
        perms: PermSet,
    ) -> Self {
        LazyNamedGraphs {
            reader,
            section,
            codec,
            has_synopsis,
            read_concurrency,
            perms,
            dir: std::sync::OnceLock::new(),
            walk: std::sync::Mutex::new(NamedWalk::default()),
            failed: std::sync::atomic::AtomicBool::new(false),
            tile_cap: std::sync::atomic::AtomicU64::new(u64::MAX),
        }
    }

    /// Set the tile-cache cap for large named graphs: records it for graphs
    /// opened later, and re-caps every large graph already opened. Small
    /// resident (loaderless) graphs are left unlimited.
    fn set_tile_cap(&self, cap: u64) {
        self.tile_cap
            .store(cap, std::sync::atomic::Ordering::Relaxed);
        self.for_each_opened(|g| {
            if g.is_lazy() {
                g.set_cache_cap(cap);
            }
        });
    }

    /// Record a fetch/parse failure (checked by `index_incomplete`).
    fn fail(&self) {
        self.failed
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// The directory scaffold, reading the leading count varint on first call.
    #[allow(clippy::type_complexity)]
    fn directory(&self) -> Option<&(usize, Box<[std::sync::OnceLock<Box<[NamedEntry]>>]>)> {
        if let Some(d) = self.dir.get() {
            return Some(d);
        }
        let end = self.section.offset.checked_add(self.section.len)?;
        let (n, used) = match read_uvarint_at(&self.reader, self.section.offset, end) {
            Ok(v) => v,
            Err(_) => {
                self.fail();
                return None;
            }
        };
        // Each record needs at least 2 bytes of framing (two length varints),
        // so a count beyond len/2 is malformed — refuse before sizing by it.
        if n > self.section.len / 2 {
            self.fail();
            return None;
        }
        let Ok(n) = usize::try_from(n) else {
            self.fail();
            return None;
        };
        let slabs = n.div_ceil(NAMED_SLAB);
        let table: Box<[std::sync::OnceLock<Box<[NamedEntry]>>]> =
            (0..slabs).map(|_| std::sync::OnceLock::new()).collect();
        let _ = self.dir.set((n, table));
        {
            // Idempotent under an init race: both racers computed the same
            // `used` from the same bytes.
            let mut w = self.walk.lock().unwrap();
            if w.pos == 0 {
                w.pos = self.section.offset + used;
            }
        }
        self.dir.get()
    }

    fn count(&self) -> usize {
        self.directory().map(|(n, _)| *n).unwrap_or(0)
    }

    /// The `i`-th entry's cell (allocating its slab on first touch).
    fn entry(&self, i: usize) -> Option<&NamedEntry> {
        let (n, table) = self.directory()?;
        if i >= *n {
            return None;
        }
        let slab = table[i / NAMED_SLAB].get_or_init(|| {
            let len = NAMED_SLAB.min(n - (i / NAMED_SLAB) * NAMED_SLAB);
            (0..len).map(|_| NamedEntry::default()).collect()
        });
        slab.get(i % NAMED_SLAB)
    }

    /// The next walk read's length, advancing the geometric ramp: at least
    /// `need` (a long IRI's header), at most the section remainder, and
    /// otherwise the current ramp value — which doubles per refill up to
    /// [`NAMED_WALK_CHUNK_MAX`]. The doubling keeps a stopping walk's wasted
    /// read-ahead bounded by the bytes it already used, while a walk that
    /// keeps going converges to bulk reads: the runtime safety net for
    /// exhaustive-looking queries the demand analysis could not prove.
    fn next_read_len(w: &mut NamedWalk, pos: u64, end: u64, need: u64) -> u64 {
        let cur = w.chunk.max(NAMED_WALK_CHUNK);
        w.chunk = (cur * 2).min(NAMED_WALK_CHUNK_MAX);
        cur.max(need).min(end - pos)
    }

    /// Walk entry headers forward until `entries[upto].meta` is set. Reads the
    /// section in chunks and hops over container payloads, so the walk fetches
    /// O(headers) — not O(section) — where containers are large; small
    /// containers ride along in the same chunk and cost nothing extra.
    ///
    /// `exhaustive` is the demand hint from the query engine: the caller has
    /// PROVEN it will visit and open every named graph (an unrestricted
    /// `GRAPH ?g` under a consumer that drains the pipeline), so the walk
    /// starts at full-size reads instead of ramping up to them — the whole
    /// section arrives in `section/8 MiB` requests instead of hundreds. The
    /// hint is per-call, never memoised: a later targeted query on the same
    /// handle walks small again. It also defers to the layout: once an
    /// oversized (tile-lazy) container is seen, ride-along bytes stop being
    /// useful and the hint no longer seeds bulk reads.
    fn ensure_meta(&self, upto: usize, exhaustive: bool) -> Option<()> {
        let target = self.entry(upto)?;
        if target.meta.get().is_some() {
            return Some(());
        }
        let end = self.section.offset.checked_add(self.section.len)?;
        let mut w = self.walk.lock().unwrap();
        if exhaustive && !w.big_seen {
            w.chunk = NAMED_WALK_CHUNK_MAX;
        }
        while w.next <= upto {
            let pos = w.pos;
            if pos >= end {
                // The count varint promised more entries than the bytes hold.
                self.fail();
                return None;
            }
            // Make sure the whole header (two varints + the IRI, ≤ 20+iri_len
            // bytes) is buffered; refetch a larger window when the IRI is long.
            let have =
                |b: &[u8], off: u64, need: u64| pos >= off && pos + need <= off + b.len() as u64;
            if !have(&w.buf, w.buf_off, 20.min(end - pos)) {
                let len = Self::next_read_len(&mut w, pos, end, 20.min(end - pos));
                w.buf = match self.reader.read_at(pos, len) {
                    Ok(b) => b,
                    Err(_) => {
                        self.fail();
                        return None;
                    }
                };
                w.buf_off = pos;
            }
            // Every slice of `buf` below is checked: a reader may return fewer
            // bytes than asked, and the lengths are untrusted.
            let rel = (pos - w.buf_off) as usize;
            let Some((ilen, u1)) = w.buf.get(rel..).and_then(read_uvarint) else {
                self.fail();
                return None;
            };
            let Some(iri_end) = (u1 as u64)
                .checked_add(ilen)
                .and_then(|n| pos.checked_add(n))
                .filter(|&e| e <= end)
            else {
                self.fail(); // IRI overruns the section: malformed
                return None;
            };
            // iri_len + iri + container_len varint
            let header_need = (iri_end - pos).saturating_add(10);
            if !have(&w.buf, w.buf_off, header_need.min(end - pos)) {
                let len = Self::next_read_len(&mut w, pos, end, header_need);
                w.buf = match self.reader.read_at(pos, len) {
                    Ok(b) => b,
                    Err(_) => {
                        self.fail();
                        return None;
                    }
                };
                w.buf_off = pos;
            }
            let rel = (pos - w.buf_off) as usize;
            let istart = rel + u1;
            let Some(iend) = usize::try_from(ilen)
                .ok()
                .and_then(|l| istart.checked_add(l))
                .filter(|&e| e <= w.buf.len())
            else {
                self.fail(); // short read: the header is not all here
                return None;
            };
            let iri = String::from_utf8_lossy(&w.buf[istart..iend]).into_owned();
            let Some((clen, u2)) = read_uvarint(&w.buf[iend..]) else {
                self.fail();
                return None;
            };
            let cend = match iri_end
                .checked_add(u2 as u64)
                .and_then(|cstart| cstart.checked_add(clen))
            {
                Some(e) if e <= end => e,
                _ => {
                    self.fail(); // container overruns the section: malformed
                    return None;
                }
            };
            if clen > NAMED_GRAPH_RESIDENT_MAX {
                // This graph opens tile-lazily: the walk exists to HOP its
                // payload, so big read-ahead here is pure over-fetch. Drop the
                // ramp back to the floor and stop the exhaustive hint from
                // re-seeding it (headers stay cheap on payload-heavy files).
                w.big_seen = true;
                w.chunk = NAMED_WALK_CHUNK;
            }
            let range = ByteRange {
                offset: cend - clen,
                len: clen,
            };
            if let Some(e) = self.entry(w.next) {
                let _ = e.meta.set((iri, range));
            }
            w.pos = cend;
            w.next += 1;
        }
        Some(())
    }

    /// The `i`-th graph's IRI — a header walk, never an index decode.
    /// `exhaustive`: see [`ensure_meta`](Self::ensure_meta).
    fn name_at(&self, i: usize, exhaustive: bool) -> Option<&str> {
        self.ensure_meta(i, exhaustive)?;
        self.entry(i)?.meta.get().map(|(iri, _)| iri.as_str())
    }

    /// The `i`-th graph as `(iri, index)`, opening the index on first access.
    /// `exhaustive`: see [`ensure_meta`](Self::ensure_meta).
    fn graph_at(&self, i: usize, exhaustive: bool) -> Option<(&str, &GraphIndex)> {
        self.ensure_meta(i, exhaustive)?;
        let e = self.entry(i)?;
        let (iri, range) = e.meta.get()?;
        if e.index.get().is_none() {
            let opened = self.open_graph(*range)?;
            let _ = e.index.set(Box::new(opened));
        }
        Some((iri.as_str(), e.index.get()?.as_ref()))
    }

    /// A small container's bytes: out of the walk buffer when the last chunk
    /// already carried them (bulk chunks always do — that is their point),
    /// else one targeted range read. Never called for tile-lazy containers.
    fn container_bytes(&self, range: ByteRange) -> Option<Vec<u8>> {
        {
            let w = self.walk.lock().unwrap();
            let buf_end = w.buf_off + w.buf.len() as u64;
            if range.offset >= w.buf_off && range.offset + range.len <= buf_end {
                let a = (range.offset - w.buf_off) as usize;
                return Some(w.buf[a..a + range.len as usize].to_vec());
            }
        }
        match self.reader.read_at(range.offset, range.len) {
            // A short read is a failed read, not a shorter container.
            Ok(b) if b.len() as u64 == range.len => Some(b),
            _ => {
                self.fail();
                None
            }
        }
    }

    /// Open one graph's index container: small ones resident (one read),
    /// large ones as a remote-lazy tile index — the same machinery as the
    /// default graph, so a selective query over a huge named graph fetches
    /// only the tile directories plus the tiles it touches.
    fn open_graph(&self, range: ByteRange) -> Option<GraphIndex> {
        if range.len <= NAMED_GRAPH_RESIDENT_MAX {
            let bytes = self.container_bytes(range)?;
            match decode_index_container(&bytes, self.codec, self.perms) {
                Ok(g) => {
                    // Resident, so counting is a pass over tile headers: the
                    // planner sizes this graph's patterns by it.
                    g.set_size_hint(u64::from(g.triple_count()));
                    Some(g)
                }
                Err(_) => {
                    self.fail();
                    None
                }
            }
        } else {
            match open_index_container_lazy(
                &self.reader,
                range,
                self.codec,
                self.has_synopsis,
                self.read_concurrency,
                self.perms,
                self.perms.len(),
            ) {
                Ok((g, _, _)) => {
                    // A large graph faults its tiles through a loader, so bound
                    // its tile residency to the budget's share (an evicted tile
                    // simply re-faults). No-op when unlimited.
                    let cap = self.tile_cap.load(std::sync::atomic::Ordering::Relaxed);
                    if cap != u64::MAX {
                        g.set_cache_cap(cap);
                    }
                    Some(g)
                }
                Err(_) => {
                    self.fail();
                    None
                }
            }
        }
    }

    /// Drop the decoded index of the graph named `iri`, if it has been opened,
    /// so its tiles and per-graph tile cache are freed. Takes `&mut self`:
    /// `OnceLock::take` needs unique access, which the export loop has between
    /// slots. Leaves the entry's `meta` (iri + range) so the graph re-opens
    /// lazily if touched again. A no-op if the graph is absent or never opened.
    fn release(&mut self, iri: &str) {
        let Some((_, table)) = self.dir.get_mut() else {
            return;
        };
        for slab in table.iter_mut() {
            let Some(entries) = slab.get_mut() else {
                continue;
            };
            for e in entries.iter_mut() {
                let matches = e
                    .meta
                    .get()
                    .map(|(name, _)| name.as_str() == iri)
                    .unwrap_or(false);
                if matches {
                    e.index.take();
                    return;
                }
            }
        }
    }

    /// Visit every already-opened graph index (never triggers a fetch).
    fn for_each_opened(&self, mut f: impl FnMut(&GraphIndex)) {
        if let Some((_, table)) = self.dir.get() {
            for slab in table.iter().filter_map(|s| s.get()) {
                for e in slab.iter() {
                    if let Some(g) = e.index.get() {
                        f(g);
                    }
                }
            }
        }
    }
}

/// The NAMED_GRAPHS section, held resident (in-memory and eager ranged opens —
/// unchanged) or walked lazily (the lazy ranged open, where fetching and
/// decoding every graph's index up front defeated remote laziness: 67 MB
/// fetched and ~32k indexes built before the first query on a many-graph file).
pub(crate) enum NamedGraphsSlot {
    Resident(Vec<(String, std::sync::Arc<GraphIndex>)>),
    Lazy(LazyNamedGraphs),
    /// The quad index (kind 10), on every open path: graphs are views over
    /// shared tiles, found through the dictionary and the sorted directory.
    Quad(crate::quad::QuadNamed),
    /// Another slot with local edits on top of some of its graphs (see
    /// [`crate::overlay`]).
    Overlay(Box<crate::overlay::OverlayNamed>),
}

impl NamedGraphsSlot {
    /// Heap bytes the named-graph directory holds outside any cache: every
    /// walked entry's IRI and range, the walk buffer, and the directories of
    /// the graph indexes currently open (see [`GraphIndex::directory_bytes`]).
    pub(crate) fn directory_bytes(&self) -> u64 {
        match self {
            NamedGraphsSlot::Resident(v) => v
                .iter()
                .map(|(iri, g)| iri.capacity() as u64 + g.directory_bytes())
                .sum(),
            NamedGraphsSlot::Lazy(l) => {
                let mut bytes = l.walk.lock().map(|w| w.buf.capacity() as u64).unwrap_or(0);
                if let Some((_, table)) = l.dir.get() {
                    bytes += table.len() as u64
                        * std::mem::size_of::<std::sync::OnceLock<Box<[NamedEntry]>>>() as u64;
                    for slab in table.iter().filter_map(|s| s.get()) {
                        bytes += slab.len() as u64 * std::mem::size_of::<NamedEntry>() as u64;
                        for e in slab.iter() {
                            if let Some((iri, _)) = e.meta.get() {
                                bytes += iri.capacity() as u64;
                            }
                            if let Some(g) = e.index.get() {
                                bytes += g.directory_bytes();
                            }
                        }
                    }
                }
                bytes
            }
            NamedGraphsSlot::Quad(q) => q.directory_bytes(),
            NamedGraphsSlot::Overlay(o) => o.directory_bytes(),
        }
    }

    pub(crate) fn count(&self) -> usize {
        match self {
            NamedGraphsSlot::Resident(v) => v.len(),
            NamedGraphsSlot::Lazy(l) => l.count(),
            NamedGraphsSlot::Quad(q) => q.count(),
            NamedGraphsSlot::Overlay(o) => o.count(),
        }
    }

    /// `exhaustive` is the walk-demand hint (resident opens ignore it): see
    /// [`LazyNamedGraphs::ensure_meta`]. `dict` names the graphs of a quad
    /// index (their names are dictionary terms there).
    pub(crate) fn name_at<'a>(
        &'a self,
        dict: &Dictionary,
        i: usize,
        exhaustive: bool,
    ) -> Option<&'a str> {
        match self {
            NamedGraphsSlot::Resident(v) => v.get(i).map(|(iri, _)| iri.as_str()),
            NamedGraphsSlot::Lazy(l) => l.name_at(i, exhaustive),
            NamedGraphsSlot::Quad(q) => q.name_at(dict, i, exhaustive),
            NamedGraphsSlot::Overlay(o) => o.name_at(dict, i, exhaustive),
        }
    }

    /// [`name_at`](Self::name_at) without keeping the name: a quad-index walk
    /// over many graphs must not memoise one string per graph it passes.
    pub(crate) fn name_owned(
        &self,
        dict: &Dictionary,
        i: usize,
        exhaustive: bool,
    ) -> Option<String> {
        match self {
            NamedGraphsSlot::Quad(q) => q.name_owned(dict, i, exhaustive),
            NamedGraphsSlot::Overlay(o) => o.name_owned(dict, i, exhaustive),
            _ => self.name_at(dict, i, exhaustive).map(str::to_owned),
        }
    }

    pub(crate) fn graph_at<'a>(
        &'a self,
        dict: &Dictionary,
        i: usize,
        exhaustive: bool,
    ) -> Option<(&'a str, &'a GraphIndex)> {
        match self {
            NamedGraphsSlot::Resident(v) => v.get(i).map(|(iri, g)| (iri.as_str(), &**g)),
            NamedGraphsSlot::Lazy(l) => l.graph_at(i, exhaustive),
            NamedGraphsSlot::Quad(q) => q.graph_at(dict, i, exhaustive),
            NamedGraphsSlot::Overlay(o) => o.graph_at(dict, i, exhaustive),
        }
    }

    pub(crate) fn find<'a>(&'a self, dict: &Dictionary, iri: &str) -> Option<&'a GraphIndex> {
        match self {
            NamedGraphsSlot::Quad(q) => q.find(dict, iri),
            NamedGraphsSlot::Overlay(o) => o.find(dict, iri),
            NamedGraphsSlot::Resident(v) => {
                v.iter().find(|(name, _)| name == iri).map(|(_, g)| &**g)
            }
            NamedGraphsSlot::Lazy(l) => {
                // Walk headers only until the IRI matches; decode just that
                // graph's index. An absent IRI costs a full header walk — the
                // layout has no by-name directory. A point lookup is targeted
                // demand: never hint the walk exhaustive.
                for i in 0..l.count() {
                    if l.name_at(i, false)? == iri {
                        return l.graph_at(i, false).map(|(_, g)| g);
                    }
                }
                None
            }
        }
    }

    pub(crate) fn load_incomplete(&self) -> bool {
        match self {
            NamedGraphsSlot::Overlay(o) => o.load_incomplete(),
            NamedGraphsSlot::Resident(v) => v.iter().any(|(_, g)| g.load_incomplete()),
            NamedGraphsSlot::Lazy(l) => {
                if l.failed.load(std::sync::atomic::Ordering::Relaxed) {
                    return true;
                }
                let mut bad = false;
                l.for_each_opened(|g| bad |= g.load_incomplete());
                bad
            }
            NamedGraphsSlot::Quad(q) => q.load_incomplete(),
        }
    }

    pub(crate) fn reset_load_failures(&self) {
        match self {
            NamedGraphsSlot::Overlay(o) => o.reset_load_failures(),
            NamedGraphsSlot::Resident(v) => {
                for (_, g) in v {
                    g.reset_load_failure();
                }
            }
            NamedGraphsSlot::Lazy(l) => {
                l.failed.store(false, std::sync::atomic::Ordering::Relaxed);
                l.for_each_opened(|g| g.reset_load_failure());
            }
            NamedGraphsSlot::Quad(q) => q.reset_load_failures(),
        }
    }

    /// Cap the tile cache of the graphs that re-fault their tiles.
    pub(crate) fn set_tile_cap(&self, cap: u64) {
        match self {
            NamedGraphsSlot::Lazy(lazy) => lazy.set_tile_cap(cap),
            // Every quad-index view, and the tiles they share, re-fault
            // through loaders — on every open path — so they take the cap too.
            NamedGraphsSlot::Quad(q) => q.set_tile_cap(cap),
            NamedGraphsSlot::Overlay(o) => o.set_tile_cap(cap),
            NamedGraphsSlot::Resident(_) => {}
        }
    }

    /// Drop graph `iri`'s decoded index, when it can be re-opened.
    pub(crate) fn release(&mut self, dict: &Dictionary, iri: &str) {
        match self {
            NamedGraphsSlot::Lazy(lazy) => lazy.release(iri),
            NamedGraphsSlot::Quad(q) => q.release(dict, iri),
            NamedGraphsSlot::Overlay(o) => o.release(dict, iri),
            NamedGraphsSlot::Resident(_) => {}
        }
    }

    /// Graph `i`'s index as a handle the caller keeps: shared for a resident
    /// graph, opened afresh (not memoised here) otherwise. What a graph with
    /// local edits on top reads ([`crate::overlay`]).
    pub(crate) fn graph_handle(&self, i: usize) -> Option<std::sync::Arc<GraphIndex>> {
        match self {
            NamedGraphsSlot::Resident(v) => v.get(i).map(|(_, g)| std::sync::Arc::clone(g)),
            NamedGraphsSlot::Lazy(l) => {
                l.ensure_meta(i, false)?;
                let (_, range) = l.entry(i)?.meta.get()?;
                l.open_graph(*range).map(std::sync::Arc::new)
            }
            NamedGraphsSlot::Quad(q) => q.transient_view(i, u64::MAX).map(std::sync::Arc::new),
            NamedGraphsSlot::Overlay(_) => None,
        }
    }

    /// The ordinal of the graph named `iri`: a dictionary lookup on a quad
    /// index, a walk of the names otherwise.
    pub(crate) fn ordinal_of(&self, dict: &Dictionary, iri: &str) -> Option<usize> {
        match self {
            NamedGraphsSlot::Quad(q) => q.ordinal_of_iri(dict, iri),
            NamedGraphsSlot::Resident(v) => v.iter().position(|(name, _)| name == iri),
            NamedGraphsSlot::Lazy(l) => (0..l.count()).find(|&i| l.name_at(i, false) == Some(iri)),
            NamedGraphsSlot::Overlay(_) => None,
        }
    }

    /// The named-graph slot of a file opened with all its bytes in hand
    /// (`Rete::open`, `open_ranged`): the per-graph section decoded resident,
    /// or the quad index read through an owned copy of its section.
    fn resident(
        header: &Header,
        quad_section: impl FnOnce(u64, u64) -> Result<Vec<u8>, FileError>,
        per_graph: impl FnOnce() -> Result<Vec<(String, GraphIndex)>, FileError>,
    ) -> Result<Self, FileError> {
        check_named_layout(header)?;
        if let Some(q) = header.quad_index_section() {
            let bytes = quad_section(q.offset, q.length)?;
            return Ok(NamedGraphsSlot::Quad(crate::quad::QuadNamed::resident(
                bytes,
                header.block_codec,
                header.perms,
            )));
        }
        Ok(NamedGraphsSlot::Resident(if header.named_graphs_len > 0 {
            per_graph()?
                .into_iter()
                .map(|(iri, g)| (iri, std::sync::Arc::new(g)))
                .collect()
        } else {
            Vec::new()
        }))
    }
}

/// What [`Rete::verify_sealed`] found.
#[derive(Debug, Default, Clone)]
pub struct SealCheck {
    /// Items that opened.
    pub opened: u64,
    /// Items of a slot no key was given for.
    pub skipped: u64,
    /// Items that did not open, each described.
    pub failed: Vec<String>,
}

/// A read-only, in-memory view over a `.rete` file image.
pub struct Rete {
    pub(crate) header: Header,
    pub(crate) dict: Dictionary,
    pub(crate) index: std::sync::Arc<GraphIndex>,
    index_section_ranges: [ByteRange; NUM_PERMS],
    /// Per-permutation tile directories as absolute file ranges
    /// (`(min_a, max_a, compressed-tile range)`), for provenance. Empty for
    /// pre-tiling (v0.1) files.
    tile_ranges: std::sync::Arc<[Vec<(u32, u32, ByteRange)>; NUM_PERMS]>,
    pyramid: PyramidSlot,
    text_index: TextIndexSlot,
    /// The LABEL_INDEX section (kind 8), if any.
    labels: SectionSlot<crate::label_index::LabelIndex>,
    /// The SCHEMA section (kind 9), if any.
    schema: SectionSlot<crate::schema_section::SchemaMeta>,
    /// The spatial WKB + Hilbert R-tree index (`0x08`), if any.
    spatial: SectionSlot<crate::spatial_index::SpatialIndex>,
    /// The quantized IVF vector ANN index (`0x08`), if any.
    vectors: SectionSlot<crate::vector_index::VectorIndex>,
    pub(crate) named_graphs: NamedGraphsSlot,
    /// Raw bytes of the metadata section (empty if the file has none). The
    /// application layer decodes this (the CLI stores a JSON Dataset Card here).
    /// Only [`Rete::open`] populates it; [`Rete::open_ranged`] leaves it empty to
    /// preserve its minimal-fetch budget.
    metadata: Vec<u8>,
    /// Executes remote `SERVICE` blocks (SPARQL 1.1 federated query) — attached
    /// by the host via [`Rete::set_service_client`]; `None` means a non-SILENT
    /// `SERVICE` fails the query. Like the range readers, the engine never does
    /// I/O itself.
    service_client: Option<Box<dyn crate::service::ServiceClient>>,
    /// First failed non-SILENT `SERVICE` call of the current query. The row
    /// pipeline is infallible (the same contract as lazy tile fetches), so the
    /// failure is recorded here and taken by the top-level eval entry points.
    service_error: std::sync::Mutex<Option<String>>,
    /// Bytes a query's `COUNT(DISTINCT …)` set may hold before it spills to
    /// disk — see [`Rete::spill_threshold`].
    spill_threshold: std::sync::atomic::AtomicU64,
    /// Active byte budget configured via [`Rete::set_memory_budget`]
    /// (`u64::MAX` when unlimited).
    memory_budget: std::sync::atomic::AtomicU64,
    /// The file is read lazily through a reader whose reads are round trips
    /// (not [`RangeReader::is_local`]): see [`Rete::reads_are_remote`].
    remote_reads: std::sync::atomic::AtomicBool,
    /// The reader can only be used from the thread that opened it: see
    /// [`Rete::set_reads_thread_bound`].
    thread_bound_reads: std::sync::atomic::AtomicBool,
    /// The open `0x06` file (header, root, reader), for a `0x06` open.
    v06: Option<std::sync::Arc<crate::v06::open::V06File>>,
    /// The `0x08` typed physical literal & value zone-map accelerator (`P_VALUES`).
    typed_values: Option<std::sync::Arc<crate::typed_values::TypedValues>>,
    /// 64-bit hybrid default-graph index reader when `Header06::id_widths != 0`.
    pub(crate) index64: Option<std::sync::Arc<crate::id64::Index64>>,
}

impl Rete {
    /// Parse a full file image (v0 loads everything; a range-reading client
    /// will fetch only the sections it needs â€” same container format).
    pub fn open(bytes: &[u8]) -> Result<Self, FileError> {
        match crate::age::detect(bytes) {
            crate::age::Detect::Plain => {}
            crate::age::Detect::Armored => return Err(crate::age::AgeError::Armored.into()),
            // An age file: decrypt it whole with the installed identities.
            crate::age::Detect::Age => {
                let ids = crate::age::installed_identities().unwrap_or_default();
                return Self::open(&crate::age::decrypt_all(bytes, &ids)?);
            }
        }
        #[cfg(feature = "v06-parity")]
        if let Some(v6) = parity_image(bytes) {
            return Self::open(&v6);
        }
        if crate::v06::open::is_v06(bytes) {
            // A 0x06 image opens through the lazy machinery over the bytes in
            // memory: the same structures, faulted from RAM.
            let r: std::sync::Arc<dyn RangeReader + Send + Sync> =
                std::sync::Arc::new(crate::reader::BytesReader(std::sync::Arc::from(bytes)));
            let mut rete = Self::open_v06(r, bytes, false)?;
            rete.metadata = rete
                .v06
                .as_ref()
                .and_then(|f| f.card().ok().flatten())
                .unwrap_or_default();
            return Ok(rete);
        }
        let header = Header::from_bytes(bytes)?;

        // Header offsets/lengths are untrusted (a `.rete` may be fetched truncated
        // or corrupt from an arbitrary URL). Slice through a checked helper so a
        // bad region yields an error instead of panicking on an OOB index.
        let region = |off: u64, len: u64| -> Result<&[u8], FileError> {
            checked_slice(bytes, off, len)
                .ok_or(FileError::Container("section range out of bounds"))
        };

        let dict = decode_dictionary_container(
            region(header.dictionary_offset, header.dictionary_len)?,
            header.dict_codec,
            header.term_order(),
        )?;

        check_named_layout(&header)?;
        let index_bytes = region(header.root_dir_offset, header.root_dir_len)?;
        let (index, _) = decode_root_index_container(index_bytes, &header)?;
        let index_section_ranges = decode_index_section_ranges(
            index_bytes,
            header.root_dir_offset,
            header.perms,
            header.index_container_sections(),
        )?;

        let pyramid = PyramidSlot::Resident(if header.pyramid_meta_len > 0 {
            Some(
                PyramidMeta::decode(region(header.pyramid_meta_offset, header.pyramid_meta_len)?)
                    .map_err(|_| FileError::Container("malformed pyramid meta"))?,
            )
        } else {
            None
        });

        // The TEXT_INDEX section (opt-in `--text-index`); decode the whole thing
        // resident on a full-image open.
        let (ti_off, ti_len) = header.text_index_payload();
        let text_index = resident_text_index_slot(
            if ti_len > 0 {
                Some(region(ti_off, ti_len)?)
            } else {
                None
            },
            header.block_codec,
        )?;
        let labels = resident_label_slot(&header, &region);
        let schema = resident_schema_slot(&header, &region);

        let named_graphs = NamedGraphsSlot::resident(
            &header,
            |off, len| Ok(region(off, len)?.to_vec()),
            || {
                decode_named_graphs(
                    region(header.named_graphs_offset, header.named_graphs_len)?,
                    header.block_codec,
                    header.perms,
                )
            },
        )?;

        let metadata = if header.metadata_len > 0 {
            region(header.metadata_offset, header.metadata_len)?.to_vec()
        } else {
            Vec::new()
        };

        let tile_ranges = std::sync::Arc::new(tile_file_ranges(
            index_bytes,
            header.root_dir_offset,
            &index_section_ranges,
        ));
        Ok(Self {
            header,
            dict,
            index: std::sync::Arc::new(index),
            index_section_ranges,
            tile_ranges,
            pyramid,
            text_index,
            labels,
            schema,
            spatial: SectionSlot::Resident(None),
            vectors: SectionSlot::Resident(None),
            named_graphs,
            metadata,
            service_client: None,
            service_error: std::sync::Mutex::new(None),
            spill_threshold: std::sync::atomic::AtomicU64::new(u64::MAX),
            memory_budget: std::sync::atomic::AtomicU64::new(u64::MAX),
            remote_reads: std::sync::atomic::AtomicBool::new(false),
            thread_bound_reads: std::sync::atomic::AtomicBool::new(false),
            v06: None,
            typed_values: None,
            index64: None,
        })
    }

    /// Attach the client that executes `SERVICE <endpoint> { … }` blocks
    /// (SPARQL 1.1 federated query) against remote SPARQL endpoints. Without
    /// one, a non-SILENT `SERVICE` fails the query with a clear error and a
    /// `SERVICE SILENT` degrades to one empty solution, per the spec.
    pub fn set_service_client(&mut self, client: Box<dyn crate::service::ServiceClient>) {
        self.service_client = Some(client);
    }

    pub(crate) fn service_client(&self) -> Option<&dyn crate::service::ServiceClient> {
        self.service_client.as_deref()
    }

    /// Record a failed non-SILENT `SERVICE` call (first error wins).
    pub(crate) fn record_service_error(&self, msg: &str) {
        let mut e = self.service_error.lock().unwrap();
        if e.is_none() {
            *e = Some(msg.to_string());
        }
    }

    /// Take (and clear) the pending `SERVICE` failure — called by every
    /// top-level eval entry so it can never leak into a later query.
    pub(crate) fn take_service_error(&self) -> Option<String> {
        self.service_error.lock().unwrap().take()
    }

    pub fn header(&self) -> &Header {
        &self.header
    }

    /// The file's byte layout, for visualization: header, metadata,
    /// dictionary, each index permutation's tile directory and individual
    /// tiles, pyramid summary, and named graphs — sorted by offset. Bytes not
    /// covered by any segment are container framing (section directories and
    /// length fields).
    pub fn file_layout(&self) -> Vec<LayoutSegment> {
        if let Some(f) = &self.v06 {
            return v06_layout(f);
        }
        let h = &self.header;
        let seg = |kind: &'static str, label: String, offset: u64, len: u64| LayoutSegment {
            kind,
            label,
            offset,
            len,
        };
        // The size in the label is DERIVED from the constant that defines the
        // span, never typed out: this line read "fixed 128 bytes" — the
        // pre-v0.3 header size — while emitting a 1024-byte span, and it is
        // what the file explorer shows a reader inspecting a real file.
        // `layout_header_label_matches_its_span` pins the two together.
        let mut out = vec![seg(
            "header",
            format!("header (fixed {} bytes)", crate::header::HEADER_LEN),
            0,
            crate::header::HEADER_LEN as u64,
        )];
        if h.metadata_len > 0 {
            out.push(seg(
                "metadata",
                "metadata (dataset card)".into(),
                h.metadata_offset,
                h.metadata_len,
            ));
        }
        out.push(seg(
            "dictionary",
            "dictionary (4 front-coded term sections)".into(),
            h.dictionary_offset,
            h.dictionary_len,
        ));
        for (si, perm) in crate::index::ALL_PERMS.into_iter().enumerate() {
            let sec = self.index_section_ranges[si];
            if sec.len == 0 {
                continue;
            }
            let first_tile = self.tile_ranges[si]
                .first()
                .map(|&(_, _, r)| r.offset)
                .unwrap_or(sec.offset + sec.len);
            if first_tile > sec.offset {
                out.push(seg(
                    "directory",
                    format!("{} tile directory", perm.name()),
                    sec.offset,
                    first_tile - sec.offset,
                ));
            }
            for (ti, &(min_a, max_a, r)) in self.tile_ranges[si].iter().enumerate() {
                out.push(seg(
                    "tile",
                    format!("{} tile {ti} (leading ids {min_a}..{max_a})", perm.name()),
                    r.offset,
                    r.len,
                ));
            }
        }
        if h.pyramid_meta_len > 0 {
            out.push(seg(
                "pyramid",
                "pyramid summary (communities + superedges)".into(),
                h.pyramid_meta_offset,
                h.pyramid_meta_len,
            ));
        }
        if h.named_graphs_len > 0 {
            out.push(seg(
                "named-graphs",
                format!("named graphs ({})", self.named_graphs.count()),
                h.named_graphs_offset,
                h.named_graphs_len,
            ));
        }
        if let Some(s) = h.label_index_section() {
            let label = match self.labels.get_if_loaded() {
                Some(li) => format!("label index ({} entries)", li.entry_count()),
                None => "label index".to_string(),
            };
            out.push(seg("label-index", label, s.offset, s.length));
        }
        if let Some(s) = h.schema_section() {
            out.push(seg(
                "schema",
                "schema (classes, query_stats, shapes)".into(),
                s.offset,
                s.length,
            ));
        }
        if let Some(q) = h.quad_index_section() {
            out.push(seg(
                "quad-index",
                format!("quad index ({} named graphs)", self.named_graphs.count()),
                q.offset,
                q.length,
            ));
        }
        out.sort_by_key(|s| s.offset);
        out
    }

    /// Raw bytes of the file's metadata section, or `None` if it has none. The
    /// CLI stores a JSON Dataset Card here; `rete-core` treats it as opaque.
    /// Populated by [`Rete::open`] only â€” an [`Rete::open_ranged`] view returns
    /// `None` here (the card is not fetched on the minimal query path).
    pub fn metadata(&self) -> Option<&[u8]> {
        if self.metadata.is_empty() {
            None
        } else {
            Some(&self.metadata)
        }
    }

    pub fn dictionary(&self) -> &Dictionary {
        &self.dict
    }

    /// Give a sealed file its keys ([`crate::seal`]); each is matched by key id
    /// to a slot, and one that matches none is an error naming its id. Values
    /// of those slots then read back as the original `xsd:base64Binary`
    /// literals. Replaces keys given before (or installed with
    /// [`crate::seal::install_keys`]).
    pub fn set_seal_keys(&self, keys: &[crate::seal::SealKey]) -> Result<(), FileError> {
        match self.dict.blobs() {
            Some(b) if !b.slots().is_empty() => b.set_keys(keys, true).map_err(FileError::Seal),
            _ => crate::seal::match_keys(&[], keys, true)
                .map(|_| ())
                .map_err(FileError::Seal),
        }
    }

    /// Open every sealed item the keys given cover ([`crate::seal`]): the check
    /// `rete verify --key` runs. Items of a slot with no key are counted as
    /// skipped; each that fails to open is described.
    pub fn verify_sealed(&self) -> SealCheck {
        let mut c = SealCheck::default();
        let Some(store) = self.dict.blobs() else {
            return c;
        };
        // The blind index, as a file lists it: every entry once, by slot and salt.
        let mut indexed: std::collections::HashMap<(u8, [u8; 16]), u32> =
            std::collections::HashMap::new();
        if let Some(ix) = store.index() {
            match ix.entries() {
                Ok(es) => {
                    let mut last: Option<(u8, [u8; 16])> = None;
                    for (slot, salt, id) in es {
                        if last.is_some_and(|l| l >= (slot, salt)) {
                            c.failed
                                .push("the seal index is not sorted by salt".to_string());
                            break;
                        }
                        last = Some((slot, salt));
                        indexed.insert((slot, salt), id);
                    }
                }
                Err(e) => c.failed.push(format!("the seal index cannot be read: {e}")),
            }
        }
        let mut literals = 0usize;
        self.dict.for_each_object_raw_id(|oid, t| {
            let Some(r) = crate::seal::SealedRef::parse_token(t) else {
                return;
            };
            if r.is_literal() {
                literals += 1;
                let listed = |salt: &[u8; 16]| indexed.get(&(r.slot, *salt)).copied();
                match store.open_literal(&r) {
                    None => c.skipped += 1,
                    Some(Ok(tok)) => {
                        c.opened += 1;
                        // the key gives the salt: the index must list this term
                        if let Some(key) = store.key_for_slot(r.slot) {
                            if listed(&crate::seal::literal_salt(&key, &tok)) != Some(oid) {
                                c.failed.push(format!(
                                    "sealed literal at slot {} offset {}: the seal index does not list it",
                                    r.slot, r.rel
                                ));
                            }
                        }
                    }
                    Some(Err(e)) => c.failed.push(e),
                }
                return;
            }
            match store.open_sealed(&r) {
                None => c.skipped += 1,
                Some(Ok(_)) => c.opened += 1,
                Some(Err(e)) => c.failed.push(e),
            }
        });
        if literals != indexed.len() {
            c.failed.push(format!(
                "the seal index lists {} literal(s), the dictionary holds {literals}",
                indexed.len()
            ));
        }
        c
    }

    /// The seal section of a sealed file: its slots, the predicates it sealed and
    /// the base64 slot. `None` when the file is not sealed or the section is
    /// not readable.
    pub fn seal_info(&self) -> Option<crate::seal::SectionInfo> {
        self.v06.as_ref()?.seal_info().ok()
    }

    /// The key slots of a sealed file (empty when it is not sealed).
    pub fn seal_slots(&self) -> Vec<crate::seal::Slot> {
        self.dict
            .blobs()
            .map(|b| b.slots().to_vec())
            .unwrap_or_default()
    }

    /// The pyramid metadata (summary graph + tiles), if the file has a pyramid.
    pub fn pyramid(&self) -> Option<&PyramidMeta> {
        match &self.pyramid {
            PyramidSlot::Resident(p) => p.as_ref(),
            // Faults the (possibly large) pyramid section on first access only.
            PyramidSlot::Lazy { loader, cell } => cell.get_or_init(loader).as_ref(),
        }
    }

    /// The pyramid metadata **only if already resident or previously faulted** —
    /// never triggers a lazy range read. The query planner uses this for
    /// cardinality estimation so it is free for an in-memory file and never adds
    /// a fetch on the lazy remote path (which defers the pyramid by design).
    pub fn pyramid_if_loaded(&self) -> Option<&PyramidMeta> {
        match &self.pyramid {
            PyramidSlot::Resident(p) => p.as_ref(),
            PyramidSlot::Lazy { cell, .. } => cell.get().and_then(|o| o.as_ref()),
        }
    }

    /// The SCHEMA section (kind 9): class hierarchy, level rollups and links,
    /// coherence axioms, `query_stats`, characteristic sets. Faults it in (one
    /// small range read) on the lazy path. `None` when the file has none — a
    /// file built before it existed keeps those fields in its pyramid-meta
    /// ([`schema_or_pyramid`](Self::schema_or_pyramid) reads either).
    pub fn schema(&self) -> Option<&crate::schema_section::SchemaMeta> {
        self.schema.get()
    }

    /// The schema fields from the SCHEMA section when the file has one, else
    /// from the pyramid-meta (faulting either on the lazy path). `None` when
    /// the file carries neither.
    pub fn schema_or_pyramid(
        &self,
    ) -> Option<std::borrow::Cow<'_, crate::schema_section::SchemaMeta>> {
        if let Some(s) = self.schema() {
            return Some(std::borrow::Cow::Borrowed(s));
        }
        self.pyramid()
            .map(|p| std::borrow::Cow::Owned(crate::schema_section::SchemaMeta::from_pyramid(p)))
    }

    /// Per-predicate planner statistics (`query_stats`): from the SCHEMA
    /// section (faulting it on the lazy path — it is small), else from the
    /// pyramid-meta when that is resident. Empty when the file has neither.
    /// See [`crate::meta::PredStat`].
    pub fn predicate_stats(&self) -> &[crate::meta::PredStat] {
        if let Some(s) = self.schema().filter(|s| !s.predicate_stats.is_empty()) {
            return &s.predicate_stats;
        }
        self.pyramid_if_loaded()
            .map(|p| p.predicate_stats.as_slice())
            .unwrap_or(&[])
    }

    /// The statistics the planner may use **without a read it was not going to
    /// make**: the SCHEMA section if it is resident or already faulted — or,
    /// with `fault`, after faulting it (one small range, once per session) —
    /// else the resident pyramid-meta's block.
    pub(crate) fn planner_stats(&self, fault: bool) -> &[crate::meta::PredStat] {
        let schema = if fault {
            self.schema.get()
        } else {
            self.schema.get_if_loaded()
        };
        if let Some(s) = schema.filter(|s| !s.predicate_stats.is_empty()) {
            return &s.predicate_stats;
        }
        self.pyramid_if_loaded()
            .map(|p| p.predicate_stats.as_slice())
            .unwrap_or(&[])
    }

    /// The entity shapes (characteristic sets): from the SCHEMA section, else
    /// from a resident pyramid-meta. See [`crate::meta::CharSet`].
    pub fn char_sets(&self) -> &[crate::meta::CharSet] {
        if let Some(s) = self.schema().filter(|s| !s.char_sets.is_empty()) {
            return &s.char_sets;
        }
        self.pyramid_if_loaded()
            .map(|p| p.char_sets.as_slice())
            .unwrap_or(&[])
    }

    /// The **legacy** label block of a pyramid-meta (≤ 8,192 entries) — empty
    /// when the file has none or the pyramid isn't resident. Files built with
    /// `--label-index` carry a LABEL_INDEX section instead; see
    /// [`label_index_section`](Self::label_index_section). See
    /// [`crate::meta::LabelEntry`].
    pub fn label_index(&self) -> &[crate::meta::LabelEntry] {
        self.pyramid_if_loaded()
            .map(|p| p.label_index.as_slice())
            .unwrap_or(&[])
    }

    /// Whether the file carries a LABEL_INDEX section (kind 8). Header only.
    pub fn has_label_index(&self) -> bool {
        self.header.label_index_section().is_some()
    }

    /// The LABEL_INDEX section, faulting its head in on the lazy path.
    pub fn label_index_section(&self) -> Option<&crate::label_index::LabelIndex> {
        self.labels.get()
    }

    /// Whether the file carries a spatial WKB + Hilbert R-tree section (`P_SPATIAL`).
    pub fn has_spatial_index(&self) -> bool {
        self.header.spatial_index_section().is_some()
    }

    /// The spatial WKB + Hilbert R-tree index, faulting its root metadata on first access.
    pub fn spatial_index(&self) -> Option<&crate::spatial_index::SpatialIndex> {
        self.spatial.get()
    }

    /// Whether the file carries a quantized IVF vector ANN section (`P_VECTORS`).
    pub fn has_vector_index(&self) -> bool {
        self.header.vector_index_section().is_some()
    }

    /// The quantized IVF vector ANN index, faulting its root metadata on first access.
    pub fn vector_index(&self) -> Option<&crate::vector_index::VectorIndex> {
        self.vectors.get()
    }

    /// Prefix-search the labels: the subjects whose label starts with `prefix`
    /// (case-insensitive), as `(label, subject term)`, capped at `limit`.
    /// Reads the LABEL_INDEX section when the file has one (every labelled
    /// subject, no dictionary read); otherwise the legacy pyramid-meta block,
    /// which **faults the pyramid** on the lazy path. Empty when the file
    /// carries neither.
    pub fn prefix_search(&self, prefix: &str, limit: usize) -> Vec<(String, String)> {
        if let Some(li) = self.labels.get() {
            return li.prefix_search(prefix, limit);
        }
        let Some(pyr) = self.pyramid() else {
            return Vec::new();
        };
        resolve_label_hits(&self.dict, pyr.prefix_search(prefix, limit))
    }

    /// The full-text index (TEXT_INDEX section), faulting it in on first access
    /// on the lazy remote path. `None` when the file carries no text index.
    pub(crate) fn text_index(&self) -> Option<&crate::text_index::TextIndex> {
        self.text_index.index()
    }

    /// Whether this file carries a full-text (TEXT_INDEX) section, i.e. it was
    /// built with `--text-index`. Cheap — reads the header, never faults.
    pub fn has_text_index(&self) -> bool {
        self.header.text_index_len > 0
    }

    /// What the full-text index covers (graphs, predicates) — `None` when the
    /// file has none. Faults the token table on the lazy remote path, as a
    /// search does; the scope block lives in it.
    pub fn text_index_scope(&self) -> Option<crate::text_index::TextIndexScope> {
        self.text_index().map(|ti| ti.scope().clone())
    }

    /// Byte length of the TEXT_INDEX section's leading **token table** — the
    /// length varint plus the compressed table, which is exactly what a first
    /// [`text_search`](Self::text_search) faults. `None` when the file carries
    /// no text index (or its head could not be read).
    ///
    /// This is the number to quote as the cost of a first search, NOT
    /// `header().text_index_len`: that counts the postings blob too, which is
    /// the bulk of the section and is only ever fetched one posting list at a
    /// time. On the published `epfl-infoscience.rete` the section is 195 MB and
    /// its token table 29 MB — a 6.5× difference.
    ///
    /// Costs nothing on a resident open (measured while the bytes were in hand);
    /// a lazy/ranged open pays one ≤10-byte range read, memoized, and still
    /// never faults the table itself.
    pub fn text_index_token_table_len(&self) -> Option<u64> {
        self.text_index.token_table_len()
    }

    /// Full-text search over the literals: subject IRIs that carry **every** word
    /// in `words` (whole-word, case-insensitive — AND semantics), optionally also
    /// requiring a word that **starts with** `prefix` (token-prefix). Results are
    /// ordered by subject id and capped at `limit` (0 = uncapped). Empty when the
    /// file has no text index or nothing matches.
    ///
    /// Like [`prefix_search`](Self::prefix_search), this **faults** the index on
    /// the lazy remote path — a search is an explicit read, and only the queried
    /// posting lists are fetched, not the whole index.
    pub fn text_search(&self, words: &[&str], prefix: Option<&str>, limit: usize) -> Vec<String> {
        let named = match self.quad_named() {
            Some(q) => NamedSrc::Quad(q),
            None if self.named_graph_count() > 0 => NamedSrc::Graphs(self),
            None => NamedSrc::None,
        };
        text_search_in(
            self.text_index(),
            Some(SubjectSource {
                index: &self.index,
                named,
            }),
            &self.dict,
            words,
            prefix,
            limit,
        )
    }

    /// The default-graph permutation index.
    pub fn default_index(&self) -> &GraphIndex {
        &self.index
    }

    /// Resolve every triple of a graph (`None` = default graph) back to terms.
    pub fn dump(&self, graph: Option<&str>) -> Vec<TermTriple> {
        let index = match graph {
            None => &*self.index,
            Some(g) => match self.graph_index(g) {
                Some(i) => i,
                None => return Vec::new(),
            },
        };
        index
            .match_pattern((None, None, None))
            .into_iter()
            .filter_map(|(s, p, o)| {
                Some((
                    self.dict.subject_term(s)?,
                    self.dict.predicate_term(p)?,
                    self.dict.object_term(o)?,
                ))
            })
            .collect()
    }

    /// Stream every triple of a graph (`None` = default) to `f`, resolving terms
    /// a batch at a time — no full `Vec` materialization, so it is safe on graphs far
    /// larger than RAM. `rete export` uses this to serialize 100M+ triple files
    /// that `dump()` (which collects every term into a `Vec<String>`) would OOM on.
    ///
    /// On a lazy/ranged open the dictionary is **not** prefetched whole: each
    /// batch faults only the chunks its own terms live in. Dumping ONE named
    /// graph therefore costs that graph's terms, not the file's. Dumping
    /// *everything* still reads every dictionary byte and leaves every chunk
    /// resident — that is inherent, and it, not the prefetch, is what sets the
    /// peak of a full export. See the comment in the body for both measurements.
    ///
    /// To dump a *slice* — one predicate, one subject, one object — call
    /// [`dump_filtered_each`](Self::dump_filtered_each), which is this method
    /// with a triple pattern and prunes tiles instead of filtering rows.
    pub fn dump_each<F: FnMut(&str, &str, &str)>(&self, graph: Option<&str>, f: F) {
        self.dump_filtered_each(graph, None, None, None, f)
    }

    /// [`dump_each`](Self::dump_each) restricted to a triple **pattern** — the
    /// filtered dump. Any of `s` / `p` / `o` may be bound (canonical N-Triples
    /// term tokens); all three unbound is exactly `dump_each`.
    ///
    /// # Why this is cheap, and how much
    ///
    /// It is the same access path a routed *query* takes, not a full scan with a
    /// predicate test bolted on: [`GraphIndex::scan_iter`] picks the permutation
    /// with the longest bound prefix, binary-searches that section's tile
    /// directory down to the span a bound leading id can live in, and then drops
    /// every remaining tile whose recorded synopsis proves it cannot hold a
    /// bound secondary component — **all from directories, without fetching a
    /// tile**. So a filtered dump pays for the slice, which is the whole point
    /// of issue #117.
    ///
    /// Measured on `cordis.rete` (801 MB, a 417 MB dictionary, 26.4M quads,
    /// six named graphs), lazily opened; "before" is the only way to get a
    /// predicate slice out of a dump previously — dump the graph and throw away
    /// what does not match, in the consumer:
    ///
    /// ```text
    ///   graph=results  p=s66#doi     -> 337,811 rows
    ///     before  375.8 MB · 1797 req · 2105.8 MB RSS · 12.8 s · first row 409 ms
    ///     after    16.0 MB ·  105 req ·  182.6 MB RSS ·  0.41 s · first row  14 ms
    ///   graph=results  p=s66#isbn    ->  40,761 rows
    ///     before  375.8 MB · 1797 req · 2105.7 MB RSS · 12.8 s
    ///     after    15.5 MB ·  104 req ·  155.2 MB RSS ·  0.23 s
    /// ```
    ///
    /// # Where it does NOT help
    ///
    /// The index is pruned; the **dictionary is not**. Term resolution still
    /// faults whichever chunks the surviving rows' terms live in, and on a file
    /// whose payload *is* the literals those chunks are most of the file. Same
    /// file, a predicate whose objects are the long abstracts:
    ///
    /// ```text
    ///   graph=projects p=s66#abstract ->  80,206 rows
    ///     before  260.7 MB · 1142 req · 1496.9 MB RSS · 5.97 s
    ///     after   213.4 MB · 1606 req · 1144.4 MB RSS · 2.91 s   (1.2x, not 23x)
    /// ```
    ///
    /// An *unfiltered* dump is unchanged by construction — it is the floor, and
    /// its peak is the resident dictionary, not this. Two ceilings sit above
    /// both: a faulted dictionary chunk is a `OnceCell` nothing ever evicts, and
    /// on a literal-heavy file the chunk directory alone can be a third of the
    /// file before any dump work at all (#198).
    ///
    /// # Permutations
    ///
    /// Every one of the eight bound/unbound shapes routes inside
    /// [`PermSet::CORE`] — `{SPO, POS, OSP}`, the minimum a legal file carries
    /// (see `perm_routing_never_leaves_core`). A file built with
    /// `--permutations 3` therefore prunes *identically* to a six-permutation
    /// one: same tiles, same rows, no fallback path to get wrong.
    ///
    /// A bound term the dictionary does not know, or an absent graph IRI, yields
    /// nothing without touching the index.
    ///
    /// # Order
    ///
    /// Rows arrive in the **routed permutation's** order, which is the price of
    /// routing at all. Unfiltered (and subject-bound) that is SPO — canonical
    /// `(s, p, o)`, unchanged from [`dump_each`](Self::dump_each). A bound
    /// predicate routes to POS and streams `(p, o, s)`; a bound object routes to
    /// OSP. The *set* is identical to the unfiltered dump filtered; the order is
    /// not, so a consumer that needs canonical order must sort. N-Quads, the
    /// format `rete export` writes, is order-independent.
    ///
    /// [`PermSet::CORE`]: crate::index::PermSet::CORE
    pub fn dump_filtered_each<F: FnMut(&str, &str, &str)>(
        &self,
        graph: Option<&str>,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
        mut f: F,
    ) {
        let index = match graph {
            None => Some(&*self.index),
            Some(g) => self.graph_index(g),
        };
        let Some(index) = index else { return };
        // A bound term the dictionary does not know can match nothing, and the
        // index is never touched — same contract as `query_iter`/`query_batch`.
        let Some(pattern) = self.resolve_query_pattern(s, p, o) else {
            return;
        };
        let dict = &self.dict;
        // Resolve in fixed-size batches with ONE coalesced dictionary fault per
        // batch — the same `prefetch_terms` call `dump_batch` makes, for the
        // same reason.
        //
        // This used to be `Dictionary::prefetch_all` up front, on the argument
        // that a full dump reaches every term anyway so the bytes are owed
        // either way. That argument only holds for a dump of EVERYTHING, and
        // this takes a graph AND a pattern. Measured on `cordis.rete` (801 MB,
        // a 417 MB dictionary, six named graphs), lazily opened:
        //
        //   dump_each(Some(fundingschemes))  417 MB read, 2510 MB peak RSS
        //                              →     173 MB read,  619 MB peak RSS
        //   dump_each(None) — the EMPTY default graph, which is the first thing
        //   `rete export` calls on a quads file:
        //                                    415 MB read, 2508 MB peak RSS
        //                              →       0 MB read,   95 MB peak RSS
        //
        // The 2.5 GB comes from asking for every chunk at once: the bulk loader
        // coalesces adjacent chunks into one span, so the whole dictionary
        // section is materialized three times over before the first triple —
        // the fetched span, the per-chunk copies sliced out of it, and the
        // decompressed bodies.
        //
        // Be clear about what this does NOT buy. A dump of the whole default
        // graph still faults every chunk, and chunks stay resident once
        // faulted, so `rete export` of a single-graph file is unchanged:
        // `figshare.rete` (222 MB, a 126 MB dictionary) peaks at 874 MB lazily
        // either way. The resident dictionary is the floor there, not this.
        //
        // Within each window, term resolution is CHUNK-ORDERED, not row-ordered
        // (`Dictionary::resolve_window`, bounded-export phase 1): the window's
        // ids are grouped by the `(section, chunk)` they live in and each chunk
        // is decoded once and its runs walked once, filling every slot that
        // chunk owns, then the rows are emitted in the original scan order. Two
        // things follow. First, a window's objects — which scatter across the
        // object-only section for one subject — touch each chunk a single time
        // instead of re-faulting it per row. Second, the per-id re-walk from a
        // run's start that the old row-order path did for *every* id collapses
        // to one monotonic forward pass per run. The output is byte-for-byte
        // identical (same bytes per id, same emission order, same
        // all-three-resolved emit rule); the cap is still unlimited, so this is
        // structural preparation for the real bound (phase 2), plus a small
        // free speedup. The coalesced bulk fault (`prefetch_terms`) is
        // unchanged, so the read pattern and peak residency are as before.
        const WINDOW: usize = 4096;
        // The whole-window coalesced prefetch (`prefetch_terms`) materializes
        // every distinct chunk the window touches at once — up to ~2·WINDOW
        // chunks for scattered objects. Under a GENEROUS budget that transient
        // fits and the coalesced reads are the fast path (small/normal files,
        // `--in-memory`, unlimited). Under a TIGHT budget it would blow the cap
        // and thrash (insert-then-evict every chunk, then re-fault it in
        // `resolve_window`), so skip it: `resolve_window` is chunk-ordered and
        // holds one chunk `Arc` at a time (plan §3.5), keeping the window's
        // working set to a single chunk regardless of how the objects scatter.
        // Output is byte-identical either way — prefetch only warms the cache.
        let cap = dict.cache_cap();
        let prefetch_window =
            cap == u64::MAX || cap >= (WINDOW as u64) * 2 * (DICT_CHUNK_BUDGET as u64);
        // Under a finite budget the prefetch also goes in batches of
        // PREFETCH_BATCH chunks: one bulk read holds everything it fetched
        // (span, slices, decoded bodies) until it is all cached, which for a
        // scattered window was thousands of chunks — up to ~1 GB on
        // openaire-relation — outside the cache cap. Unlimited keeps one read
        // per section (the latency-optimal shape for a remote file).
        const PREFETCH_BATCH: usize = 64;
        let prefetch_batch = if cap == u64::MAX {
            usize::MAX
        } else {
            PREFETCH_BATCH
        };
        let mut ids: Vec<(u32, u32, u32)> = Vec::with_capacity(WINDOW);
        let mut nodes: Vec<u32> = Vec::with_capacity(WINDOW * 2);
        let mut preds: Vec<u32> = Vec::with_capacity(WINDOW);
        let mut resolver = crate::dictionary::WindowResolver::default();
        let mut flush = |ids: &mut Vec<(u32, u32, u32)>,
                         resolver: &mut crate::dictionary::WindowResolver,
                         f: &mut F| {
            if ids.is_empty() {
                return;
            }
            // Coalesced bulk fault of exactly the chunks this window needs —
            // only under a generous budget (see `prefetch_window` above); a
            // tight budget faults chunk-by-chunk inside `resolve_window`.
            if prefetch_window {
                nodes.clear();
                preds.clear();
                for &(s, p, o) in ids.iter() {
                    nodes.push(dict.subject_node(s));
                    nodes.push(dict.object_node(o));
                    preds.push(p);
                }
                dict.prefetch_terms_batched(&nodes, &preds, prefetch_batch);
            }
            dict.resolve_window(ids, resolver, |s, p, o| {
                if crate::blob::is_ref_token(o) {
                    f(s, p, &dict.expand_blob(o.to_string()))
                } else {
                    f(s, p, o)
                }
            });
            ids.clear();
        };
        for t in index.scan_iter(pattern) {
            ids.push(t);
            if ids.len() == WINDOW {
                flush(&mut ids, &mut resolver, &mut f);
            }
        }
        flush(&mut ids, &mut resolver, &mut f);
    }

    /// What a [`dump_filtered_each`](Self::dump_filtered_each) over this graph
    /// and pattern will fetch, **before** it starts — the dump twin of
    /// `rete cost`'s query preview.
    ///
    /// Costed from the tile directories, so it fetches no tile. It does read the
    /// dictionary far enough to resolve the bound terms (that is a real,
    /// unavoidable cost of the dump too) and to learn whether the graph exists.
    pub fn dump_plan(
        &self,
        graph: Option<&str>,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> DumpPlan {
        let index = match graph {
            None => Some(&*self.index),
            Some(g) => self.graph_index(g),
        };
        let scan = index
            .zip(self.resolve_query_pattern(s, p, o))
            .map(|(ix, pattern)| ix.scan_plan(pattern));
        DumpPlan {
            scan,
            dictionary_bytes: match &self.v06 {
                Some(f) => f.section(crate::v06::kind::DICT_DATA).map_or(0, |r| r.len),
                None => self.header.dictionary_len,
            },
        }
    }

    /// The **pull** twin of [`Rete::dump_each`](Self::dump_each): every triple of a
    /// graph (`None` = default) as a lazy iterator of resolved terms.
    ///
    /// Same constant-memory scan — one triple decoded and resolved per `next()`,
    /// never a `Vec` of the whole graph — but the caller drives it, so it can
    /// stop early or be **suspended and resumed** across a foreign-function
    /// boundary. That is what the wasm/JS client's batched quad cursor needs:
    /// a callback cannot be paused mid-scan to hand control back to JavaScript,
    /// an iterator can.
    ///
    /// The dictionary is NOT prefetched: terms fault in as they are resolved, so
    /// stopping after a handful of triples costs a handful of dictionary reads
    /// rather than the whole dictionary — which on a lazy remote open of a large
    /// file would be gigabytes before the first triple, defeating the point of a
    /// pull API. [`dump_each`](Self::dump_each) does not prefetch it whole
    /// either; it batches the same per-term faults. Peak memory is
    /// O(faulted dictionary chunks + faulted index tiles), *not* O(triples).
    pub fn dump_iter(&self, graph: Option<&str>) -> impl Iterator<Item = TermTriple> + '_ {
        self.query_iter(graph, None, None, None)
    }

    /// [`dump_iter`](Self::dump_iter) generalized to a triple **pattern**: the
    /// lazy pull form of [`query_in_graph`](Self::query_in_graph). A bound term
    /// unknown to the dictionary, or an unknown graph IRI, yields nothing.
    ///
    /// Same constant-memory guarantee — one triple decoded and resolved per
    /// `next()`, never a `Vec` of every match — and the same absence of a
    /// dictionary prefetch, so stopping after a handful of matches costs a
    /// handful of dictionary reads. `query_in_graph` is the eager twin; prefer
    /// this one wherever the consumer can stop early (`ASK`, `LIMIT`, an RDF4J
    /// `getStatements` that is about to be sliced).
    pub fn query_iter(
        &self,
        graph: Option<&str>,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> impl Iterator<Item = TermTriple> + '_ {
        let index = match graph {
            None => Some(&*self.index),
            Some(g) => self.graph_index(g),
        };
        index
            .zip(self.resolve_query_pattern(s, p, o))
            .into_iter()
            .flat_map(|(ix, pattern)| ix.scan_iter(pattern))
            .filter_map(move |(s, p, o)| {
                Some((
                    self.dict.subject_term(s)?,
                    self.dict.predicate_term(p)?,
                    self.dict.object_term(o)?,
                ))
            })
    }

    /// One bounded, **resumable** slice of a pattern's matches inside one graph
    /// (`None` = default): `(triples, next_cursor, done)`. Start at `cursor = 0`
    /// and feed the returned cursor back until `done`.
    ///
    /// This is [`query_in_graph`](Self::query_in_graph) made streamable across a
    /// boundary that cannot hold a Rust borrow — the wasm/JVM one. The engine
    /// keeps no iterator alive between calls; the entire resume state is the
    /// opaque `u64` (see [`GraphIndex::scan_batch`]), so a client's cursor
    /// survives being suspended, and a cursor that is abandoned leaks nothing
    /// but a `u64`.
    ///
    /// The dictionary is faulted **per batch**, not whole: taking ten matches
    /// off the front of a 9.8-billion-quad file reads ten matches' worth of
    /// terms. That is the difference between `LIMIT 1` answering in bounded time
    /// and it reading a 30 GB dictionary first.
    ///
    /// `max_quads` is a floor (batches end on an a-group boundary), and every
    /// call either returns at least one row or reports `done`.
    pub fn query_batch(
        &self,
        graph: Option<&str>,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
        cursor: u64,
        max_quads: usize,
    ) -> (Vec<TermTriple>, u64, bool) {
        let index = match graph {
            None => &*self.index,
            // An unknown graph IRI is an empty scan, not an error — same as
            // `query_in_graph` and `dump_batch`.
            Some(g) => match self.graph_index(g) {
                Some(i) => i,
                None => return (Vec::new(), cursor, true),
            },
        };
        // A bound term the dictionary does not know can match nothing, and the
        // index is never touched.
        let Some(pattern) = self.resolve_query_pattern(s, p, o) else {
            return (Vec::new(), cursor, true);
        };
        let (ids, next, done) = index.scan_batch(pattern, cursor, max_quads);
        // One coalesced dictionary fault for THIS batch — the same call
        // `query_in_graph` and `dump_batch` make, and the reason a partial walk
        // costs in proportion to what it actually read.
        if !ids.is_empty() {
            let mut nodes = Vec::with_capacity(ids.len() * 2);
            let mut preds = Vec::with_capacity(ids.len());
            for &(s, p, o) in &ids {
                nodes.push(self.dict.subject_node(s));
                nodes.push(self.dict.object_node(o));
                preds.push(p);
            }
            self.dict.prefetch_terms(&nodes, &preds);
        }
        let triples = ids
            .into_iter()
            .filter_map(|(s, p, o)| {
                Some((
                    self.dict.subject_term(s)?,
                    self.dict.predicate_term(p)?,
                    self.dict.object_term(o)?,
                ))
            })
            .collect();
        (triples, next, done)
    }

    /// Resolve one bounded slice of a graph's triples. Returns
    /// `(triples, next_cursor, done)`; start with `cursor = 0` and feed the
    /// returned cursor back until `done`.
    ///
    /// This is the PULL half of the dump, and it exists because [`Rete::dump_each`] is
    /// push-based: it drives the scan itself and hands each triple to a
    /// callback. A client that wants to pull (a Python generator, a JS async
    /// iterator) has to hold the scan's stack between calls — which means a
    /// thread (unavailable on Pyodide and in wasm) or a self-referential struct
    /// holding an iterator that borrows the `Rete` stored next to it, whose
    /// soundness rests on drop order plus an unstated promise that this crate's
    /// lazily-faulted caches stay write-once. Neither is worth it for a dump.
    ///
    /// Instead the scan is made RESUMABLE: SPO tiles are ordered by subject id,
    /// so "every triple of subject `sid`, for ascending `sid`" visits exactly the
    /// tiles a full scan visits, in the same order, and the whole resume state
    /// collapses to one `u32`. No thread, no `unsafe`, no borrow held across
    /// calls — and unlike `(offset, limit)` it is O(n) overall rather than
    /// O(n²/limit), because nothing is ever re-scanned.
    ///
    /// `max_quads` is the FLOOR of a batch, not a hard cut: a batch always ends
    /// on a subject boundary, so no subject is split across two calls. Work per
    /// call is bounded by a probe budget too — a sparse named graph whose few
    /// subjects are spread over a huge id space returns early with `done = false`
    /// rather than grinding through absent ids, and the caller just asks again.
    pub fn dump_batch(
        &self,
        graph: Option<&str>,
        cursor: u32,
        max_quads: usize,
    ) -> (Vec<TermTriple>, u32, bool) {
        let index = match graph {
            None => self.default_index(),
            // An unknown graph IRI is an empty dump, not an error — same as
            // `dump_each`.
            Some(g) => match self.graph_index(g) {
                Some(i) => i,
                None => return (Vec::new(), cursor, true),
            },
        };
        // Tile leading ranges live in the section directory, so both the span and
        // the gap jumps below are free on a lazy/remote open — no tile is fetched
        // to decide where to look.
        let spo = IndexPermutation::Spo.section_index();
        let Some((first, last)) = index.leading_bounds(spo) else {
            return (Vec::new(), cursor, true); // empty graph
        };

        let mut sid = cursor.max(first);
        let mut probes = max_quads.saturating_mul(4).max(1 << 16);
        let mut ids: Vec<(u32, u32, u32)> = Vec::new();
        let mut exhausted = false;
        while sid <= last && probes > 0 {
            probes -= 1;
            let hits = index.match_pattern((Some(sid), None, None));
            if hits.is_empty() {
                match index.next_leading(IndexPermutation::Spo.section_index(), sid) {
                    Some(next) if next > sid => {
                        sid = next;
                        continue;
                    }
                    None if !index.load_incomplete() => {
                        exhausted = true;
                        break;
                    }
                    _ => {}
                }
                match index.next_tile_start(spo, sid) {
                    None => {
                        exhausted = true;
                        break;
                    }
                    Some(next) if next > sid => {
                        sid = next;
                        continue;
                    }
                    Some(_) => {}
                }
            } else {
                ids.extend(hits);
            }
            if sid == u32::MAX {
                exhausted = true;
                break;
            }
            sid += 1;
            if ids.len() >= max_quads {
                break;
            }
        }
        let done = exhausted || sid > last;

        // One coalesced dictionary fault for this batch, then resolve.
        // Deliberately NOT `Dictionary::prefetch_all` (what `dump_each` uses):
        // on a lazy open that pulls the ENTIRE dictionary — gigabytes on a big
        // file — before the first quad, so taking five quads off the front would
        // cost as much as a full dump. Per-batch prefetch keeps a partial walk
        // proportional to what it actually read.
        let dict = self.dictionary();
        if !ids.is_empty() {
            let mut nodes = Vec::with_capacity(ids.len() * 2);
            let mut preds = Vec::with_capacity(ids.len());
            for &(s, p, o) in &ids {
                nodes.push(dict.subject_node(s));
                nodes.push(dict.object_node(o));
                preds.push(p);
            }
            dict.prefetch_terms(&nodes, &preds);
        }
        let triples = ids
            .into_iter()
            .filter_map(|(s, p, o)| {
                Some((
                    dict.subject_term(s)?,
                    dict.predicate_term(p)?,
                    dict.object_term(o)?,
                ))
            })
            .collect();
        (triples, sid, done)
    }

    /// Every quad of the **named graphs** of a quad-index file, as
    /// `(s, p, o, Some(graph))`, in graph order, handed to `visit` in batches
    /// of at least `batch` quads (the terms of a batch are faulted in one
    /// coalesced read). One sequential pass over the graph-leading tiles: no
    /// view per graph and no list of the graphs' names, so it walks 43 M graphs
    /// in the memory of a batch (`graph_names` memoises every name, which over
    /// that many graphs is gigabytes). `Ok(false)`, and nothing visited, when
    /// the file has no quad index to scan (a per-graph file: walk
    /// [`graph_names`](Self::graph_names) and [`dump_batch`](Self::dump_batch)
    /// instead). A failed read is recorded ([`index_incomplete`](Self::index_incomplete)).
    pub fn dump_named_quads<E>(
        &self,
        batch: usize,
        visit: &mut dyn FnMut(crate::ingest::RawQuad) -> Result<(), E>,
    ) -> Result<bool, E> {
        let Some(scan) = self.named_quad_scan((None, None, None)) else {
            return Ok(false);
        };
        let dict = self.dictionary();
        let batch = batch.max(1);
        let mut ids: Vec<(u32, (u32, u32, u32))> = Vec::with_capacity(batch.min(1 << 20));
        // The graph names of one batch decode once each.
        let mut graph: Option<(u32, String)> = None;
        let mut flush = |ids: &mut Vec<(u32, (u32, u32, u32))>| -> Result<(), E> {
            let mut nodes = Vec::with_capacity(ids.len() * 3);
            let mut preds = Vec::with_capacity(ids.len());
            for &(g, (s, p, o)) in ids.iter() {
                nodes.push(dict.subject_node(g));
                nodes.push(dict.subject_node(s));
                nodes.push(dict.object_node(o));
                preds.push(p);
            }
            dict.prefetch_terms(&nodes, &preds);
            for (g, (s, p, o)) in ids.drain(..) {
                if graph.as_ref().is_none_or(|(id, _)| *id != g) {
                    graph = dict.subject_term(g).map(|name| (g, name));
                }
                let (Some((_, name)), Some(s), Some(p), Some(o)) = (
                    graph.as_ref(),
                    dict.subject_term(s),
                    dict.predicate_term(p),
                    dict.object_term(o),
                ) else {
                    continue;
                };
                visit((s, p, o, Some(name.clone())))?;
            }
            Ok(())
        };
        for q in scan {
            ids.push(q);
            if ids.len() >= batch {
                flush(&mut ids)?;
            }
        }
        flush(&mut ids)?;
        Ok(true)
    }

    /// How many named graphs this dataset has. On a lazy ranged open this
    /// reads only the section's leading count varint — never the graphs.
    pub fn named_graph_count(&self) -> usize {
        self.named_graphs.count()
    }

    /// The `i`-th named graph's quad count, when the file records it: a
    /// quad-index file keeps it in its graph directory, so this reads one
    /// directory block and never the graph's index. `None` for a per-graph
    /// (NAMED_GRAPHS section) file, or past the last graph.
    pub fn named_graph_quad_count(&self, i: usize) -> Option<u64> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.quad_count_at(i),
            _ => None,
        }
    }

    /// The `i`-th named graph as an **owned** index that is not memoised,
    /// when the file can make one cheaply: a quad-index file's graph of at
    /// most [`TRANSIENT_GRAPH_QUADS`] quads. A walk over every graph (`GRAPH
    /// ?g`, the union default graph, `query_quads`) evaluates each such graph
    /// and drops it, instead of keeping one index per graph for the life of
    /// the open — 1.5 M of them on the OpenCitations sample. `None` for a
    /// larger graph, a per-graph file, or a failed read: use
    /// [`named_graph_at`](Self::named_graph_at) then.
    pub fn named_graph_transient(&self, i: usize) -> Option<GraphIndex> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.transient_view(i, TRANSIENT_GRAPH_QUADS),
            // A graph the edits do not touch is its base's.
            NamedGraphsSlot::Overlay(o) => match o.untouched_base(i)? {
                NamedGraphsSlot::Quad(q) => q.transient_view(i, TRANSIENT_GRAPH_QUADS),
                _ => None,
            },
            _ => None,
        }
    }

    /// The ordinals (ascending, as [`named_graph_at`](Self::named_graph_at)
    /// counts them) of the named graphs holding at least one quad whose
    /// subject is one of `subjects` (subject ids), for a quad-index file: one
    /// sequential pass over its graph-leading SPO tiles, never a view per
    /// graph. `None` for a per-graph file, which has no such pass, or on a
    /// failed read (recorded, see [`index_incomplete`](Self::index_incomplete)).
    pub(crate) fn named_graphs_with_subjects(
        &self,
        subjects: &std::collections::BTreeSet<u32>,
    ) -> Option<Vec<usize>> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.graphs_with_subjects(subjects),
            _ => None,
        }
    }

    /// Deduplicated quads across every named graph, when the file records it
    /// (a quad-index file, from its preamble: one small read). `None` for a
    /// per-graph file — there it is the header's `quad_count` minus the
    /// default graph's triples.
    pub fn named_quad_count(&self) -> Option<u64> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => Some(q.quad_count()),
            _ => None,
        }
    }

    /// How many triples `index` holds, for sizing a pattern's tile estimate:
    /// a named graph's own count when it is known without a tile read (a
    /// quad-index graph's directory count, a resident per-graph index), else
    /// the header's total. The default graph keeps the total: its size is not
    /// recorded in the header, and the planner's thresholds were tuned on it.
    pub(crate) fn index_triples(&self, index: &GraphIndex) -> u64 {
        index.size_hint().unwrap_or(self.header().quad_count)
    }

    /// The `i`-th named graph's IRI (stored order). On a lazy ranged open this
    /// walks entry HEADERS up to `i` — it never decodes a graph's index.
    pub fn named_graph_name_at(&self, i: usize) -> Option<&str> {
        self.named_graphs.name_at(&self.dict, i, false)
    }

    /// The `i`-th named graph as `(iri, index)`. On a lazy ranged open the
    /// index is fetched and decoded on first access and memoised; check
    /// [`index_incomplete`](Self::index_incomplete) after evaluating.
    pub fn named_graph_at(&self, i: usize) -> Option<(&str, &GraphIndex)> {
        self.named_graphs.graph_at(&self.dict, i, false)
    }

    /// The `i`-th graph's name as an owned string that the file does **not**
    /// keep: what a walk over millions of graphs uses, so the names it has
    /// passed are not all held at once. `exhaustive = true` tells a lazy walk
    /// the caller will visit every graph, so it may read the section in bulk
    /// chunks; purely a fetch strategy, results are identical either way. Only
    /// the SPARQL evaluator sets it, from shapes where full consumption is
    /// provable.
    pub(crate) fn named_graph_name_owned_demand(
        &self,
        i: usize,
        exhaustive: bool,
    ) -> Option<String> {
        self.named_graphs.name_owned(&self.dict, i, exhaustive)
    }

    /// The dictionary node that names the quad-index graph at ordinal `i`, as
    /// a query row binds a graph variable: no term is decoded. `None` for
    /// another layout (whose graphs are named by strings).
    pub(crate) fn named_graph_node_demand(&self, i: usize, exhaustive: bool) -> Option<u32> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.node_at(&self.dict, i, exhaustive),
            _ => None,
        }
    }

    /// The ordinal of the quad-index graph named `iri`: a dictionary lookup and
    /// a directory binary search. `None` for another file layout, or no such
    /// graph.
    pub(crate) fn named_graph_ordinal(&self, iri: &str) -> Option<usize> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.ordinal_of_iri(&self.dict, iri),
            _ => None,
        }
    }

    /// The ordinal of the quad-index graph named by the dictionary node `node`,
    /// as a query row holds it: a directory search, no term decoded. `None`
    /// for another layout, or when the node names no graph.
    pub(crate) fn named_graph_ordinal_of_node(&self, node: u32) -> Option<usize> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.ordinal_of_node(&self.dict, node),
            _ => None,
        }
    }

    /// The ordinal of the quad-index graph whose subject id is `g` (as
    /// [`named_quad_scan`](Self::named_quad_scan) yields it).
    pub(crate) fn named_graph_ordinal_of_id(&self, g: u32) -> Option<usize> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.ordinal_of_id(g),
            _ => None,
        }
    }

    /// A streaming scan of the quads matching `pat` (dictionary ids: subject,
    /// predicate, object) over every named graph of a quad-index file, as
    /// `(graph subject id, (s, p, o))`; see [`crate::quad::QuadScan`]. `None`
    /// for another layout, or when the section cannot be read.
    pub(crate) fn named_quad_scan(
        &self,
        pat: (Option<u32>, Option<u32>, Option<u32>),
    ) -> Option<crate::quad::QuadScan> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => q.scan(pat),
            _ => None,
        }
    }

    /// The union default graph as an index that streams it from the quad
    /// index (see [`crate::union_scan`]): the file's default graph and every
    /// named graph, each triple once, nothing materialized. `None` when the
    /// file has no quad index with the three graph-last orders (a per-graph
    /// layout, or a file written before `0x07`): the caller merges instead.
    pub(crate) fn union_default_index(&self) -> Option<GraphIndex> {
        let src = self.quad_named()?.union_src()?;
        Some(GraphIndex::union_of(
            std::sync::Arc::clone(&self.index),
            src,
        ))
    }

    /// The quad index, when the file has one.
    pub(crate) fn quad_named(&self) -> Option<&crate::quad::QuadNamed> {
        match &self.named_graphs {
            NamedGraphsSlot::Quad(q) => Some(q),
            _ => None,
        }
    }

    /// [`named_graph_at`](Self::named_graph_at) under a declared demand: see
    /// [`named_graph_name_owned_demand`](Self::named_graph_name_owned_demand).
    pub(crate) fn named_graph_at_demand(
        &self,
        i: usize,
        exhaustive: bool,
    ) -> Option<(&str, &GraphIndex)> {
        self.named_graphs.graph_at(&self.dict, i, exhaustive)
    }

    /// IRIs of the named graphs in this dataset (the default graph is unnamed).
    /// On a lazy ranged open this walks the whole directory (headers only) —
    /// prefer [`named_graph_count`](Self::named_graph_count) when the number
    /// is all that's needed.
    pub fn graph_names(&self) -> Vec<&str> {
        (0..self.named_graphs.count())
            .filter_map(|i| self.named_graphs.name_at(&self.dict, i, false))
            .collect()
    }

    /// The permutation index of a named graph, or `None` if absent.
    pub fn graph_index(&self, iri: &str) -> Option<&GraphIndex> {
        self.named_graphs.find(&self.dict, iri)
    }

    /// Match a triple pattern in dictionary-ID space (subject/predicate/object
    /// IDs), returning integer triples â€” the fast path used by the BGP engine.
    pub fn match_ids(
        &self,
        pattern: (Option<u32>, Option<u32>, Option<u32>),
    ) -> Vec<(u32, u32, u32)> {
        self.index.match_pattern(pattern)
    }

    /// All `(subject_node, object_node)` pairs for a predicate, as unified node
    /// IDs â€” no term resolution. The fast path for graph traversal.
    pub fn predicate_pairs(&self, predicate: &str) -> Vec<(u32, u32)> {
        let pid = match self.dict.predicate_id(predicate) {
            Some(p) => p,
            None => return Vec::new(),
        };
        self.index
            .match_pattern((None, Some(pid), None))
            .into_iter()
            .map(|(s, _p, o)| (self.dict.subject_node(s), self.dict.object_node(o)))
            .collect()
    }

    /// Open via a [`RangeReader`], fetching only the header and the named
    /// section ranges â€” never a linear scan of the whole resource. A full query
    /// open touches at most 4 ranges (header, dictionary, index, pyramid-meta).
    pub fn open_ranged<R: RangeReader>(reader: &R) -> Result<Self, FileError> {
        let head = reader.read_at(0, (HEADER_LEN as u64).min(reader.len()))?;
        if crate::age::detect(&head) != crate::age::Detect::Plain {
            // An age file is decrypted whole, then opened from memory.
            return Self::open(&reader.read_at(0, reader.len())?);
        }
        if crate::v06::open::is_v06(&head) {
            // The eager path reads the whole image — the rest of it, in one
            // more request — and a 0x06 one then opens from memory.
            let mut all = head;
            let at = all.len() as u64;
            if reader.len() > at {
                all.extend_from_slice(&reader.read_at(at, reader.len() - at)?);
            }
            return Self::open(&all);
        }
        let header = Header::from_bytes(&head)?;

        let dict_bytes = reader.read_at(header.dictionary_offset, header.dictionary_len)?;
        let dict =
            decode_dictionary_container(&dict_bytes, header.dict_codec, header.term_order())?;

        check_named_layout(&header)?;
        let index_bytes = reader.read_at(header.root_dir_offset, header.root_dir_len)?;
        let (index, _) = decode_root_index_container(&index_bytes, &header)?;
        let index_section_ranges = decode_index_section_ranges(
            &index_bytes,
            header.root_dir_offset,
            header.perms,
            header.index_container_sections(),
        )?;

        let pyramid = PyramidSlot::Resident(if header.pyramid_meta_len > 0 {
            let mb = reader.read_at(header.pyramid_meta_offset, header.pyramid_meta_len)?;
            Some(
                PyramidMeta::decode(&mb)
                    .map_err(|_| FileError::Container("malformed pyramid meta"))?,
            )
        } else {
            None
        });

        // Fetch the whole TEXT_INDEX section resident (this opener does one range
        // read per section; the lazy opener below is the one that defers it).
        let (ti_off, ti_len) = header.text_index_payload();
        let text_index_bytes = if ti_len > 0 {
            Some(reader.read_at(ti_off, ti_len)?)
        } else {
            None
        };
        let text_index = resident_text_index_slot(text_index_bytes.as_deref(), header.block_codec)?;
        // LABEL_INDEX and SCHEMA: one range read each, held resident like the
        // other sections of this opener.
        let labels = SectionSlot::Resident(header.label_index_section().and_then(|s| {
            let b = reader.read_at(s.offset, s.length).ok()?;
            crate::label_index::LabelIndex::from_section(&b, header.block_codec).ok()
        }));
        let schema = SectionSlot::Resident(read_schema_with_header(reader, &header));

        let named_graphs = NamedGraphsSlot::resident(
            &header,
            |off, len| Ok(reader.read_at(off, len)?),
            || {
                let nb = reader.read_at(header.named_graphs_offset, header.named_graphs_len)?;
                decode_named_graphs(&nb, header.block_codec, header.perms)
            },
        )?;

        // The metadata section (Dataset Card) is deliberately NOT fetched here:
        // a ranged query open keeps to its small range budget. Use `Rete::open`
        // (or a dedicated card fetch) when the card is actually needed.
        let tile_ranges = std::sync::Arc::new(tile_file_ranges(
            &index_bytes,
            header.root_dir_offset,
            &index_section_ranges,
        ));
        Ok(Self {
            header,
            dict,
            index: std::sync::Arc::new(index),
            index_section_ranges,
            tile_ranges,
            pyramid,
            text_index,
            labels,
            schema,
            spatial: SectionSlot::Resident(None),
            vectors: SectionSlot::Resident(None),
            named_graphs,
            metadata: Vec::new(),
            service_client: None,
            service_error: std::sync::Mutex::new(None),
            spill_threshold: std::sync::atomic::AtomicU64::new(u64::MAX),
            memory_budget: std::sync::atomic::AtomicU64::new(u64::MAX),
            remote_reads: std::sync::atomic::AtomicBool::new(false),
            thread_bound_reads: std::sync::atomic::AtomicBool::new(false),
            v06: None,
            typed_values: None,
            index64: None,
        })
    }

    /// Open a `0x06` file whose first bytes are `first`: the header and root
    /// come from them; the dictionary and index are two-level directories whose
    /// leaves fault on demand; text, labels, schema, pyramid and named graphs
    /// are deferred. `budget` applies the default memory budget (the lazy
    /// remote path) as [`open_ranged_lazy`](Self::open_ranged_lazy) does.
    fn open_v06(
        reader: std::sync::Arc<dyn RangeReader + Send + Sync>,
        first: &[u8],
        budget: bool,
    ) -> Result<Self, FileError> {
        let f = std::sync::Arc::new(crate::v06::open::V06File::open(reader.clone(), first)?);
        let header = crate::v06::logical_header(&f.h);
        let rc = reader.concurrency();
        let mut dict = f.dictionary([true; 4])?;
        let installed = crate::seal::installed_keys();
        if f.h.flags & crate::v06::F_BLOBS != 0 {
            if let Some(r) = f.section(crate::v06::kind::BLOB_DATA) {
                let mut store = crate::blob::BlobStore::new(reader.clone(), r.offset, r.len);
                if f.section(crate::v06::kind::SEAL).is_some() {
                    let info = f.seal_info()?;
                    store = store
                        .with_sealed_predicates(&info.predicates)
                        .with_slots(info.slots);
                    if let Some(r) = f.section(crate::v06::kind::SEAL_INDEX) {
                        let index = crate::seal::SealIndex::open(reader.clone(), r.offset, r.len)
                            .map_err(FileError::Container)?;
                        store = store.with_index(index);
                    }
                    if let Some(i) = &installed {
                        store.set_keys(&i.keys, i.strict).map_err(FileError::Seal)?;
                    }
                }
                dict = dict.with_blobs(store);
            }
        }
        if f.section(crate::v06::kind::SEAL).is_none() {
            // A key was given and there is nothing for it to open.
            if let Some(i) = installed.filter(|i| i.strict) {
                crate::seal::match_keys(&[], &i.keys, true).map_err(FileError::Seal)?;
            }
        }
        let index = std::sync::Arc::new(f.index(rc)?);
        let index64 = if f.h.id_widths != 0 {
            Some(std::sync::Arc::new(f.index64()?))
        } else {
            None
        };
        dict.wire_derived(index.clone());
        let (pyramid, text_index, labels, schema) = v06_slots(&f);
        let spatial = if f.h.has(crate::v06::P_SPATIAL) {
            let a = f.clone();
            SectionSlot::Lazy {
                loader: Box::new(move || a.spatial_index()?.ok()),
                cell: std::sync::OnceLock::new(),
            }
        } else {
            SectionSlot::Resident(None)
        };
        let vectors = if f.h.has(crate::v06::P_VECTORS) {
            let a = f.clone();
            SectionSlot::Lazy {
                loader: Box::new(move || a.vector_index()?.ok()),
                cell: std::sync::OnceLock::new(),
            }
        } else {
            SectionSlot::Resident(None)
        };
        let named_graphs = match f.quad(rc) {
            Some(q) => NamedGraphsSlot::Quad(q?),
            None => NamedGraphsSlot::Resident(Vec::new()),
        };
        let typed_values = f.typed_values()?;
        let rete = Self {
            header,
            dict,
            index,
            index_section_ranges: [ByteRange::default(); NUM_PERMS],
            tile_ranges: Default::default(),
            pyramid,
            text_index,
            labels,
            schema,
            spatial,
            vectors,
            named_graphs,
            metadata: Vec::new(),
            service_client: None,
            service_error: std::sync::Mutex::new(None),
            spill_threshold: std::sync::atomic::AtomicU64::new(u64::MAX),
            memory_budget: std::sync::atomic::AtomicU64::new(u64::MAX),
            remote_reads: std::sync::atomic::AtomicBool::new(false),
            thread_bound_reads: std::sync::atomic::AtomicBool::new(false),
            v06: Some(f),
            typed_values,
            index64,
        };
        #[cfg(not(target_arch = "wasm32"))]
        if budget {
            rete.set_memory_budget(match crate::sysmem::default_query_budget_mb() {
                0 => None,
                mb => Some(mb << 20),
            });
        }
        #[cfg(target_arch = "wasm32")]
        let _ = budget;
        Ok(rete)
    }

    /// The open `0x06` file (header, root, reader), `None` for a `0x05` open.
    pub fn v06(&self) -> Option<&crate::v06::open::V06File> {
        self.v06.as_deref()
    }

    /// The `0x09` shape-columnar subject order, when the file carries one.
    pub fn shape_order(&self) -> Option<Result<crate::v06::shape::ShapeOrder<'_>, FileError>> {
        let f = self.v06()?;
        match crate::v06::shape::ShapeOrder::open(&*f.reader, &f.h, &f.root) {
            Ok(Some(so)) => Some(Ok(so)),
            Ok(None) => None,
            Err(e) => Some(Err(e)),
        }
    }

    /// The `0x08` typed physical literal & value zone-map accelerator
    /// (`--typed-values`, `P_VALUES`), if present on this file.
    pub fn typed_values(&self) -> Option<&crate::typed_values::TypedValues> {
        self.typed_values.as_deref()
    }

    /// 64-bit hybrid default-graph index reader (`Some` iff `Header06::id_widths != 0`).
    pub fn index64(&self) -> Option<&crate::id64::Index64> {
        self.index64.as_deref()
    }

    /// Whether this file carries an on-disk paged CSR adjacency section (`P_CSR`)
    /// with no local SQLite overlay edits on top.
    pub fn has_csr(&self) -> bool {
        self.dict.overlay.is_none()
            && self.index.delta.is_none()
            && self.v06.as_ref().is_some_and(|f| f.paged_csr().is_some())
    }

    /// Lazy out-of-core [`crate::csr_section::PagedCsr`] reader for this file's
    /// paged CSR adjacency section (`P_CSR`), or `None` when the file was not
    /// built with `--csr` (or has local overlay edits).
    pub fn paged_csr(&self) -> Option<crate::csr_section::PagedCsr> {
        if self.dict.overlay.is_some() || self.index.delta.is_some() {
            return None;
        }
        self.v06.as_ref()?.paged_csr().cloned()
    }

    /// Open via an **owned** [`RangeReader`] with lazy tile faulting (tiled
    /// v0.2 files): fetches the header, dictionary, pyramid meta, named graphs,
    /// and each permutation's tile **directory** â€” but no default-graph tile
    /// payloads. Tiles fault in (one range request each) the first time a scan
    /// touches them, so a selective SPARQL query fetches O(touched tiles)
    /// bytes instead of the whole index.
    ///
    /// **Failure contract:** scans are infallible by design, so a failed tile
    /// fetch yields an empty tile and sets a sticky flag â€” after evaluating,
    /// callers MUST check [`index_incomplete`](Self::index_incomplete) and
    /// surface an error instead of the (possibly partial) results.
    pub fn open_ranged_lazy<R: RangeReader + Send + Sync + 'static>(
        reader: R,
    ) -> Result<Self, FileError> {
        Self::open_ranged_lazy_with(reader, crate::v06::FIRST_READ)
    }

    /// [`open_ranged_lazy`](Self::open_ranged_lazy) with an explicit first-read
    /// size (at least the 1 KiB a `0x05` header needs). The default is
    /// [`crate::v06::FIRST_READ`]; a smaller one keeps a byte-accounting test
    /// of a tiny `0x05` file from reading the whole file up front.
    pub fn open_ranged_lazy_with<R: RangeReader + Send + Sync + 'static>(
        reader: R,
        first_read: u64,
    ) -> Result<Self, FileError> {
        let remote = !reader.is_local();
        // A reader that does not tell `guard` what it fetches is told for it.
        let rete =
            Self::open_ranged_lazy_inner(crate::reader::FetchCounted::new(reader), first_read)?;
        rete.remote_reads
            .store(remote, std::sync::atomic::Ordering::Relaxed);
        Ok(rete)
    }

    /// Does a read of this file cost a round trip? True for a lazy open over a
    /// reader that is not [`RangeReader::is_local`] (HTTP, a host callback);
    /// false for a file held in memory or read lazily from a local disk. Only
    /// a strategy hint: a grouped query is cut into slices for several threads
    /// when reads are local, and keeps its one scan with its coalesced
    /// read-ahead when each read is a request.
    pub fn reads_are_remote(&self) -> bool {
        self.remote_reads.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Declare that this file's reader can only be used from the thread that
    /// holds it, so no query may fan out over threads. The browser's local
    /// `File` is such a source: a `Blob` handle belongs to the JS realm of one
    /// worker, and another thread cannot read it. Default: not bound.
    pub fn set_reads_thread_bound(&self, bound: bool) {
        self.thread_bound_reads
            .store(bound, std::sync::atomic::Ordering::Relaxed);
    }

    /// See [`Rete::set_reads_thread_bound`].
    pub fn reads_thread_bound(&self) -> bool {
        self.thread_bound_reads
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    fn open_ranged_lazy_inner<R: RangeReader + Send + Sync + 'static>(
        reader: R,
        first_read: u64,
    ) -> Result<Self, FileError> {
        // One first read — 64 KiB, or the whole file when smaller — decides the
        // format, and every later read inside it is served from memory.
        let first_len = first_read.max(HEADER_LEN as u64).min(reader.len());
        let first: std::sync::Arc<[u8]> = std::sync::Arc::from(reader.read_at(0, first_len)?);
        #[cfg(feature = "v06-parity")]
        if !crate::v06::open::is_v06(&first) {
            let all = reader.read_at(0, reader.len())?;
            if let Some(v6) = parity_image(&all) {
                let r: std::sync::Arc<dyn RangeReader + Send + Sync> =
                    std::sync::Arc::new(crate::reader::BytesReader(std::sync::Arc::from(v6)));
                let head = r.read_at(0, crate::v06::FIRST_READ.min(r.len()))?;
                return Self::open_v06(r, &head, true);
            }
        }
        match crate::age::detect(&first) {
            crate::age::Detect::Plain => {}
            crate::age::Detect::Armored => return Err(crate::age::AgeError::Armored.into()),
            // An age file: the engine reads its plaintext through an
            // `AgeReader`, which keeps the ciphertext first read.
            crate::age::Detect::Age => {
                let ids = crate::age::installed_identities().unwrap_or_default();
                let plain = crate::age::AgeReader::open_with_prefix(reader, first.to_vec(), &ids)?;
                let plain: std::sync::Arc<dyn RangeReader + Send + Sync> =
                    std::sync::Arc::new(plain);
                return Self::open_ranged_lazy_inner(plain, first_read);
            }
        }
        let reader = crate::reader::PrefixReader::new(reader, first.clone());
        if crate::v06::open::is_v06(&first) {
            let r: std::sync::Arc<dyn RangeReader + Send + Sync> = std::sync::Arc::new(reader);
            return Self::open_v06(r, &first, true);
        }
        let head = reader.read_at(0, HEADER_LEN as u64)?;
        let header = Header::from_bytes(&head)?;
        check_named_layout(&header)?;
        let reader = std::sync::Arc::new(reader);
        // Captured before the loader closures take the Arc: the reader's
        // concurrent-range fan-out, stamped onto the index for the planner.
        let read_concurrency = reader.concurrency();

        // Lazily-chunked dictionary: locate the four sections, fetch each
        // section's header + restart table + chunk directory (small), and
        // fault the chunk bodies in on first term lookup.
        let open_dict = || ranged_chunked_dictionary(&reader, &header, [true; 4]);

        // Locate the six index section payloads (container framing only) and
        // fetch just their tile directories — shared with the per-named-graph
        // lazy opener, which opens a large graph's container the same way.
        let reader_dyn: std::sync::Arc<dyn RangeReader + Send + Sync> = reader.clone();
        let open_index = || {
            open_index_container_lazy(
                &reader_dyn,
                ByteRange {
                    offset: header.root_dir_offset,
                    len: header.root_dir_len,
                },
                header.block_codec,
                header.has_tile_synopsis(),
                read_concurrency,
                header.perms,
                header.index_container_sections(),
            )
        };

        // Each of the two is a chain of small dependent reads (a container's
        // sections are found by walking their length prefixes), ~8 round trips
        // apiece on a real file, and the header already says where both
        // containers start. So a reader that can keep several reads in flight
        // walks them at the same time: the open costs the longer chain, not
        // the sum. Same reads, same result; only their overlap changes.
        let (dict, index) = open_side_by_side(read_concurrency, open_dict, open_index);
        let dict = dict?;
        let (index, index_section_ranges, tile_ranges) = index?;

        // The pyramid meta is large on real graphs (tens of MB) and SPARQL never
        // reads it, so defer its fetch: it faults in only if `pyramid()` is
        // called (community / pyramid_tree / inspect queries).
        let pyramid = ranged_pyramid_slot(&reader, &header);

        // The TEXT_INDEX section is also deferred: a text search faults the token
        // table on first call (the leading varint then its compressed bytes), then
        // fetches individual posting lists by `(offset, len)` — never the whole
        // postings blob. A SPARQL query, which never searches, pays nothing.
        let text_index = ranged_text_index_slot(&reader, &header);

        // LABEL_INDEX: the first prefix search reads its head and walks down.
        // SCHEMA: read once, on first use — a stats question, or the planner
        // ordering a join that needs a measured selectivity.
        let labels = ranged_label_slot(&reader, &header);
        let schema = ranged_schema_slot(&reader, &header);

        // Named graphs are the last eagerly-fetched section standing on this
        // path — and on a many-graph file they dwarf everything else (67 MB
        // fetched and ~32k graph indexes decoded before the first query, on a
        // file whose queries then touch a handful of graphs). Defer them like
        // the pyramid and text index: nothing is read at open; a query walks
        // the directory and decodes only the graphs it touches.
        let named_graphs = if let Some(q) = header.quad_index_section() {
            // The quad index: nothing read at open either; the preamble on the
            // first named-graph touch, then only the routing parts and tiles
            // a query uses.
            NamedGraphsSlot::Quad(crate::quad::QuadNamed::new(
                reader_dyn,
                ByteRange {
                    offset: q.offset,
                    len: q.length,
                },
                header.block_codec,
                header.perms,
                read_concurrency,
            ))
        } else if header.named_graphs_len > 0 {
            NamedGraphsSlot::Lazy(LazyNamedGraphs::new(
                reader_dyn,
                ByteRange {
                    offset: header.named_graphs_offset,
                    len: header.named_graphs_len,
                },
                header.block_codec,
                header.has_tile_synopsis(),
                read_concurrency,
                header.perms,
            ))
        } else {
            NamedGraphsSlot::Resident(Vec::new())
        };

        let rete = Self {
            header,
            dict,
            index: std::sync::Arc::new(index),
            index_section_ranges,
            tile_ranges,
            pyramid,
            text_index,
            labels,
            schema,
            spatial: SectionSlot::Resident(None),
            vectors: SectionSlot::Resident(None),
            named_graphs,
            metadata: Vec::new(),
            service_client: None,
            service_error: std::sync::Mutex::new(None),
            spill_threshold: std::sync::atomic::AtomicU64::new(u64::MAX),
            memory_budget: std::sync::atomic::AtomicU64::new(u64::MAX),
            remote_reads: std::sync::atomic::AtomicBool::new(false),
            thread_bound_reads: std::sync::atomic::AtomicBool::new(false),
            v06: None,
            typed_values: None,
            index64: None,
        };
        // A lazy open is the path for files too big to read whole, and the
        // one a long-lived session (relay, Python/R/Java clients, `rete serve`)
        // keeps resident across queries. Unbounded, its dictionary and tile
        // caches grow with everything any query ever touched: a GROUP BY over
        // a 9.5-billion-triple file ran a 16 GB container out of memory. Cap
        // them by default; a caller that wants another figure (or unlimited)
        // calls `set_memory_budget` again. The default is sized from the
        // memory this process can still use (`RETE_QUERY_BUDGET_MB` overrides
        // it; see `crate::sysmem`): a fixed 4096 MiB did not fit a 4 GiB
        // container. Not on wasm32, whose 4 GiB address space makes the default
        // meaningless and whose callers bound their own range budgets.
        #[cfg(not(target_arch = "wasm32"))]
        rete.set_memory_budget(match crate::sysmem::default_query_budget_mb() {
            0 => None,
            mb => Some(mb << 20),
        });
        Ok(rete)
    }

    /// Did any lazy fetch (index tile or dictionary chunk) fail since this
    /// `Rete` was opened? When true, query results may be silently incomplete â€”
    /// callers using [`Rete::open_ranged_lazy`] must check this after
    /// evaluating and turn it into an error.
    pub fn index_incomplete(&self) -> bool {
        self.index.load_incomplete()
            || self.index64.as_ref().is_some_and(|i| i.load_incomplete())
            || self.dict.load_incomplete()
            || self.named_graphs.load_incomplete()
    }

    /// Forget recorded lazy-fetch failures — the start-of-evaluation reset for
    /// a RESIDENT session (a browser worker holding one `Rete` across many
    /// queries): it makes [`index_incomplete`](Self::index_incomplete) a
    /// per-query verdict instead of a per-open one, so a single transient
    /// network failure no longer fails every subsequent query on the session.
    /// Sound because failed tiles/chunks are never cached — the next
    /// evaluation simply retries the fetch.
    pub fn reset_load_failures(&self) {
        self.index.reset_load_failure();
        if let Some(i64_idx) = &self.index64 {
            i64_idx.reset_load_failure();
        }
        self.dict.reset_load_failure();
        self.named_graphs.reset_load_failures();
    }

    /// Bound peak resident memory to roughly `budget` bytes by capping the
    /// evictable dictionary chunk cache and the default-graph index tile cache
    /// (bounded-export phase 2). `None` or `u64::MAX` means unlimited — nothing
    /// is evicted and residency is identical to a plain open, which is what
    /// `--in-memory` and every query/wasm path use.
    ///
    /// Sound at any cap: the dictionary and the default-graph index both fault
    /// their chunks/tiles through a loader, so an evicted body is simply
    /// re-faulted on its next touch; the export dump reads each needed body
    /// while holding it (the cache `Arc` handout invariant), so eviction never
    /// drops bytes in use. Named-graph indexes are **not** capped here — a small
    /// resident graph has no loader and could never reload an evicted tile — so
    /// they stay unlimited and are released whole per slot instead (see
    /// [`release_named_graph`](Self::release_named_graph)).
    ///
    /// The open's **fixed** heap — chunk and tile directories, the named-graph
    /// directory walked so far ([`fixed_overhead`](Self::fixed_overhead)) — is
    /// paid whatever the caches hold, so it comes out of the dictionary share:
    /// the caps plus the fixed heap stay within `budget`. It grows with the
    /// file's chunk/tile/graph count (~18 MB of directories on the 14.75 GiB
    /// openaire-relation, 88 MB with its tile directories; 224 MB on a pre-#198
    /// epfl-infoscience whose chunk keys are whole boundary terms). Calling
    /// this again after a walk of the named-graph directory (as `rete export`
    /// does once it has listed the graph slots) re-subtracts the larger figure.
    /// The dictionary share never drops below its 64 MiB floor, which is the
    /// only way the total can be exceeded: a file whose directories alone
    /// approach the budget.
    ///
    /// Returns the split actually applied (dictionary share net of the fixed
    /// heap), for `RETE_OPEN_DEBUG` logging.
    pub fn set_memory_budget(&self, budget: Option<u64>) -> MemoryBudget {
        let total = budget.unwrap_or(u64::MAX);
        self.memory_budget
            .store(total, std::sync::atomic::Ordering::Relaxed);
        self.set_spill_threshold(budget.map(spill_threshold_for));
        let mut split = split_memory_budget(total);
        let fixed = if total == u64::MAX {
            0
        } else {
            self.fixed_overhead().total()
        };
        if split.dict_cache != u64::MAX {
            split.dict_cache = split
                .dict_cache
                .saturating_sub(fixed)
                .max(MIN_DICT_CACHE_CAP);
        }
        self.dict.set_cache_cap(split.dict_cache);
        self.index.set_cache_cap(split.tile_cache);
        // Large named graphs (opened lazily, loader-bearing) get the same tile
        // cap; small resident ones stay unlimited (bounded by size + per-slot
        // release). Combined with `release_named_graph`, a many-graph dump holds
        // one graph's tiles at a time, each capped.
        self.named_graphs.set_tile_cap(split.tile_cache);
        if std::env::var("RETE_OPEN_DEBUG").is_ok() {
            eprintln!(
                "[memory-budget] total={} dict_cache={} tile_cache={} block_cache={} fixed={:.1}MiB",
                if total == u64::MAX {
                    "unlimited".to_string()
                } else {
                    format!("{}MiB", total >> 20)
                },
                fmt_cap(split.dict_cache),
                fmt_cap(split.tile_cache),
                fmt_cap(split.block_cache),
                fixed as f64 / (1u64 << 20) as f64,
            );
        }
        split
    }

    /// The active byte budget last configured via
    /// [`set_memory_budget`](Self::set_memory_budget), or `None` when unlimited.
    pub fn memory_budget(&self) -> Option<u64> {
        match self
            .memory_budget
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            u64::MAX => None,
            b => Some(b),
        }
    }

    /// How many bytes a query's `COUNT(DISTINCT …)` keeps in memory before it
    /// writes sorted runs to the temporary directory (`TMPDIR`) and counts by
    /// merging them; the count is exact either way. `u64::MAX` (the default of
    /// an eager open) never spills. [`set_memory_budget`](Self::set_memory_budget)
    /// sets it to an eighth of the budget, so a lazy open spills past 512 MiB
    /// by default.
    pub fn spill_threshold(&self) -> u64 {
        self.spill_threshold
            .load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Set [`spill_threshold`](Self::spill_threshold) without touching the
    /// caches — for an eager (resident) open, whose caches cannot be capped.
    /// `None` = never spill.
    pub fn set_spill_threshold(&self, bytes: Option<u64>) {
        self.spill_threshold.store(
            bytes.unwrap_or(u64::MAX),
            std::sync::atomic::Ordering::Relaxed,
        );
    }

    /// The dictionary chunk cache's observability counters (decoded chunks and
    /// bytes, hits/misses, evictions, resident bytes) — for the bounded-export
    /// work-accounting tests and `RETE_OPEN_DEBUG`.
    pub fn dict_cache_stats(&self) -> crate::chunk_cache::CacheStats {
        self.dict.cache_stats()
    }

    /// Heap bytes this open holds outside the bounded caches — the dictionary
    /// chunk directories, the index tile directories and the named-graph
    /// directory — for `RETE_OPEN_DEBUG` / `RETE_MEM_TRACE` accounting.
    pub fn fixed_overhead(&self) -> FixedOverhead {
        FixedOverhead {
            dict_directory: self.dict.directory_bytes(),
            index_directory: self.index.directory_bytes(),
            named_graphs: self.named_graphs.directory_bytes(),
        }
    }

    /// The default-graph index tile cache's observability counters.
    pub fn index_cache_stats(&self) -> crate::chunk_cache::CacheStats {
        self.index.cache_stats()
    }

    /// The current dictionary chunk-cache byte cap (`u64::MAX` = unlimited).
    pub fn dict_cache_cap(&self) -> u64 {
        self.dict.cache_cap()
    }

    /// Release a named graph's decoded index after its slot has been exported,
    /// dropping its `GraphIndex` (and, with it, that graph's decoded tiles and
    /// its own tile cache) so a many-graph dump does not accumulate one resident
    /// index per graph — the next linear floor on many-graph files once the
    /// dictionary is bounded (plan §6). A no-op for the default graph, an
    /// unknown IRI, a resident (in-memory/eager) open, or a graph never opened.
    ///
    /// Takes `&mut self`: the export loop finishes one slot's dump (which only
    /// borrows `&self`) before releasing, so no outstanding borrow of the index
    /// exists. Correct because a released index is simply re-opened (headers +
    /// tile directory) on a later access — the same lazy contract as a chunk
    /// that was never faulted.
    pub fn release_named_graph(&mut self, iri: &str) {
        self.named_graphs.release(&self.dict, iri);
    }

    pub(crate) fn resolve_query_pattern(
        &self,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Option<Pattern> {
        let sid = match s {
            Some(t) => Some(self.dict.subject_id(t)?),
            None => None,
        };
        let pid = match p {
            Some(t) => Some(self.dict.predicate_id(t)?),
            None => None,
        };
        let oid = match o {
            Some(t) => Some(self.dict.object_id(t)?),
            None => None,
        };
        Some((sid, pid, oid))
    }

    /// Evaluate a triple pattern and include the file/index provenance for every
    /// matched result. A bound term that is unknown to the dictionary yields no
    /// matches.
    pub fn query_with_provenance(
        &self,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Vec<TripleProvenance> {
        let pattern = match self.resolve_query_pattern(s, p, o) {
            Some(pattern) => pattern,
            None => return Vec::new(),
        };

        let index_permutation = GraphIndex::best_permutation_in(self.header.perms, pattern);
        let si = index_permutation.section_index();
        let (dictionary_range, index_range, index_section_range, pyramid_range) = match &self.v06 {
            Some(f) => {
                use crate::v06::kind;
                let sec = |k| f.section(k).unwrap_or_default();
                let perm = f
                    .root
                    .unit(crate::v06::tag::INDEX)
                    .and_then(|u| crate::v06::decode_index_root(u).ok())
                    .and_then(|v| v.into_iter().find(|p| p.si == si))
                    .map(|p| ByteRange {
                        offset: sec(kind::INDEX_DATA).offset + p.data_off,
                        len: p.data_len,
                    })
                    .unwrap_or_default();
                (
                    sec(kind::DICT_DATA),
                    sec(kind::INDEX_DATA),
                    perm,
                    f.section(kind::PYRAMID),
                )
            }
            None => (
                ByteRange {
                    offset: self.header.dictionary_offset,
                    len: self.header.dictionary_len,
                },
                ByteRange {
                    offset: self.header.root_dir_offset,
                    len: self.header.root_dir_len,
                },
                self.index_section_ranges[si],
                (self.header.pyramid_meta_len > 0).then_some(ByteRange {
                    offset: self.header.pyramid_meta_offset,
                    len: self.header.pyramid_meta_len,
                }),
            ),
        };

        let tiles = &self.tile_ranges[si];
        let v06_tiles = self.v06.is_some().then(|| self.index.tile_sections()[si]);
        self.index
            .match_pattern(pattern)
            .into_iter()
            .filter_map(|(s, p, o)| {
                let terms = (
                    self.dict.subject_term(s)?,
                    self.dict.predicate_term(p)?,
                    self.dict.object_term(o)?,
                );
                // The physical tile holding this match: the one whose
                // leading-id range covers the match's permuted leading id.
                let a = index_permutation.forward((s, p, o)).0;
                let (tile, tile_range) = if let Some(tl) = v06_tiles {
                    let (ti, tj) = self.index.tile_span(si, Some(a));
                    match (ti < tj && ti < tl.len()).then(|| tl.range(ti)).flatten() {
                        Some((offset, len)) => (
                            Some(format!("{}/{ti}", index_permutation.name())),
                            Some(ByteRange { offset, len }),
                        ),
                        None => (None, None),
                    }
                } else {
                    let ti = tiles.partition_point(|&(_, max_a, _)| max_a < a);
                    match tiles.get(ti) {
                        Some(&(min_a, _, range)) if min_a <= a => (
                            Some(format!("{}/{ti}", index_permutation.name())),
                            Some(range),
                        ),
                        _ => (None, None),
                    }
                };
                Some(TripleProvenance {
                    terms,
                    ids: (s, p, o),
                    graph: None,
                    matched_pattern: pattern,
                    index_permutation,
                    dictionary_range,
                    index_range,
                    index_section_range,
                    pyramid_range,
                    tile,
                    tile_range,
                })
            })
            .collect()
    }

    /// Evaluate a triple pattern given as optional term strings, returning
    /// matching triples resolved back to terms. A bound term that is unknown to
    /// the dictionary yields no matches.
    pub fn query(&self, s: Option<&str>, p: Option<&str>, o: Option<&str>) -> Vec<TermTriple> {
        if let Some(i64_idx) = &self.index64 {
            return i64_idx.query_terms(&self.dict, s, p, o);
        }
        self.query_with_provenance(s, p, o)
            .into_iter()
            .map(|m| m.terms)
            .collect()
    }

    /// Match a triple pattern **within a single graph** — `None` is the default
    /// graph, `Some(iri)` a named graph — resolving matches to canonical terms.
    /// This is [`Rete::query`] (default-graph only) generalized to any graph: the
    /// graph-scoped primitive a quad-aware consumer (e.g. an RDF4J `Sail`'s
    /// `getStatements`) needs. An unknown graph IRI, or a bound term absent from
    /// the shared dictionary, yields an empty result. All graphs share one
    /// dictionary, so the pattern resolves once against that ID space.
    pub fn query_in_graph(
        &self,
        graph: Option<&str>,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Vec<TermTriple> {
        if graph.is_none() {
            if let Some(i64_idx) = &self.index64 {
                return i64_idx.query_terms(&self.dict, s, p, o);
            }
        }
        let pattern = match self.resolve_query_pattern(s, p, o) {
            Some(pattern) => pattern,
            None => return Vec::new(),
        };
        let index = match graph {
            None => &*self.index,
            Some(g) => match self.graph_index(g) {
                Some(i) => i,
                None => return Vec::new(),
            },
        };
        self.resolve_matches(index.match_pattern(pattern))
    }

    /// [`query_in_graph`](Self::query_in_graph) over any index of this file,
    /// such as the streamed union default graph.
    pub(crate) fn query_in_index(
        &self,
        index: &GraphIndex,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Vec<TermTriple> {
        match self.resolve_query_pattern(s, p, o) {
            Some(pattern) => self.resolve_matches(index.match_pattern(pattern)),
            None => Vec::new(),
        }
    }

    /// Resolve matched id-triples to terms, with one coalesced dictionary
    /// fault for exactly their terms.
    fn resolve_matches(&self, ids: Vec<Triple>) -> Vec<TermTriple> {
        // One coalesced dictionary fault for THIS pattern's output, not the
        // whole dictionary. `prefetch_all` used to sit here, which made a
        // bounded `(s, p, o, g)` lookup — the primitive an RDF4J `Sail`'s
        // `getStatements` calls, once per named graph via `query_quads` — pay
        // for every term in the file: on `cordis.rete` (801 MB, a 417 MB
        // dictionary) a 15-row answer read 416 MB and peaked at 2.5 GB RSS.
        // Same call `dump_batch` makes, for the same reason.
        if !ids.is_empty() {
            let mut nodes = Vec::with_capacity(ids.len() * 2);
            let mut preds = Vec::with_capacity(ids.len());
            for &(s, p, o) in &ids {
                nodes.push(self.dict.subject_node(s));
                nodes.push(self.dict.object_node(o));
                preds.push(p);
            }
            self.dict.prefetch_terms(&nodes, &preds);
        }
        ids.into_iter()
            .filter_map(|(s, p, o)| {
                Some((
                    self.dict.subject_term(s)?,
                    self.dict.predicate_term(p)?,
                    self.dict.object_term(o)?,
                ))
            })
            .collect()
    }

    /// Match a triple pattern across the default graph **and every named graph**,
    /// tagging each match with its graph (`None` = default). The quad-level
    /// companion to [`Rete::query`]; default-graph matches come first, then each
    /// named graph in stored order.
    pub fn query_quads(
        &self,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Vec<(TermTriple, Option<String>)> {
        let mut out: Vec<(TermTriple, Option<String>)> = self
            .query_in_graph(None, s, p, o)
            .into_iter()
            .map(|t| (t, None))
            .collect();
        let Some(pattern) = self.resolve_query_pattern(s, p, o) else {
            return out;
        };
        for i in 0..self.named_graphs.count() {
            // A quad dump visits every graph by construction — exhaustive
            // demand, so a lazy walk may read the section in bulk chunks.
            let Some(iri) = self.named_graphs.name_at(&self.dict, i, true) else {
                continue;
            };
            // A small quad-index graph through an owned view, dropped here:
            // the walk holds one view at a time, not one per graph.
            let owned = self.named_graph_transient(i);
            let index = match &owned {
                Some(view) => view,
                None => match self.named_graphs.graph_at(&self.dict, i, true) {
                    Some((_, g)) => g,
                    None => continue,
                },
            };
            for triple in self.resolve_matches(index.match_pattern(pattern)) {
                out.push((triple, Some(iri.to_string())));
            }
        }
        out
    }

    /// Evaluate one triple pattern through a [`RangeReader`] by fetching only
    /// the header, the dictionary, and â€” for a tiled (v0.2) file â€” the
    /// selected permutation section's tile **directory** plus the tile(s) the
    /// bound leading id routes to; an unbound leading id fetches the section's
    /// tile body in one request. v0.1 files fetch the whole selected section.
    /// Unknown bound terms return an empty result before touching the index.
    pub fn query_ranged<R: RangeReader>(
        reader: &R,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Result<Vec<TermTriple>, FileError> {
        let head = reader.read_at(0, (HEADER_LEN as u64).min(reader.len()))?;
        if crate::v06::open::is_v06(&head) {
            return Ok(v06_query_ranged(reader, head, s, p, o, true)?.unwrap_or_default());
        }
        let routed = match route_pattern(reader, head, s, p, o)? {
            Some(routed) => routed,
            None => return Ok(Vec::new()),
        };
        let matches = fetch_routed_matches(reader, &routed)?;
        Ok(matches
            .into_iter()
            .filter_map(|(s, p, o)| {
                Some((
                    routed.dict.subject_term(s)?,
                    routed.dict.predicate_term(p)?,
                    routed.dict.object_term(o)?,
                ))
            })
            .collect())
    }

    /// Route one triple pattern to its permutation section without fetching
    /// any payload bytes. Returns `false` when a bound term is unknown and the
    /// index was skipped.
    pub fn route_pattern_ranged<R: RangeReader>(
        reader: &R,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Result<bool, FileError> {
        let head = reader.read_at(0, (HEADER_LEN as u64).min(reader.len()))?;
        if crate::v06::open::is_v06(&head) {
            return Ok(v06_query_ranged(reader, head, s, p, o, false)?.is_some());
        }
        Ok(route_pattern(reader, head, s, p, o)?.is_some())
    }
}

/// [`Rete::query_ranged`] / [`Rete::route_pattern_ranged`] on a `0x06` file
/// through a borrowed reader: the front and the dictionary data — contiguous,
/// what the `0x05` path reads as header + dictionary — in one more request
/// after `head`, the pattern resolved there, then (with `fetch`) the routed
/// tiles in one span. `None` when a bound term is not in the dictionary.
fn v06_query_ranged<R: RangeReader>(
    reader: &R,
    head: Vec<u8>,
    s: Option<&str>,
    p: Option<&str>,
    o: Option<&str>,
    fetch: bool,
) -> Result<Option<Vec<TermTriple>>, FileError> {
    use crate::v06::{kind, open::SparseReader, Header06, Root06, HEADER_LEN};
    let len = reader.len();
    let h = Header06::from_bytes(&head)?;
    if h.flags & crate::v06::F_DERIVED != 0 {
        // A derived IRI is rebuilt from the index, which this one-request path
        // does not hold: answering without it would drop rows, so it refuses.
        return Err(FileError::Container(
            "this file derives IRIs from its index (format 0x08); a one-pattern ranged query cannot read it, use the lazy reader (`rete sparql-url`)",
        ));
    }
    let root_end = (HEADER_LEN as u64 + h.root_len as u64).min(len);
    let root_bytes = if root_end <= head.len() as u64 {
        head[HEADER_LEN..root_end as usize].to_vec()
    } else {
        reader.read_at(HEADER_LEN as u64, root_end - HEADER_LEN as u64)?
    };
    let root = Root06::decode(&root_bytes, h.internal_codec)?;
    root.check_features(h.flags)?;
    let dict = root.section(kind::DICT_DATA).and_then(|d| d.abs(&h).ok());
    // The open below reads only the 1 KiB it must (not the 64 KiB first
    // read): what it needs past that is the front and the dictionary, here.
    let end = dict
        .map_or(h.data_offset, |d| d.offset + d.len)
        .max(crate::header::HEADER_LEN as u64)
        .min(len);
    let mut held = head;
    if end > held.len() as u64 {
        let at = held.len() as u64;
        held.extend_from_slice(&reader.read_at(at, end - at)?);
    }
    let sparse = SparseReader::fetch(reader, held, &[])?;
    let rete = Rete::open_ranged_lazy_with(sparse, 0)?;
    let Some(pattern) = resolve_query_pattern(rete.dictionary(), s, p, o) else {
        return Ok(None);
    };
    if !fetch {
        return Ok(Some(Vec::new()));
    }
    let perm = GraphIndex::best_permutation_in(h.perms(), pattern);
    let si = perm.section_index();
    let index = rete.default_index();
    let [pa, _, _] = perm.order_pattern(pattern);
    // One span of tiles, contiguous in the file: one request. A clustered
    // section has a span per class run that can hold a bound subject.
    let mut out = Vec::new();
    for (start, stop) in index.routed_spans(si, pa) {
        let ranges: Vec<(u64, u64)> = (start..stop)
            .filter_map(|i| index.tile_range(si, i))
            .collect();
        if let (Some(&(lo, _)), Some(&(last, last_len))) = (ranges.first(), ranges.last()) {
            let body = reader.read_at(lo, last + last_len - lo)?;
            for &(off, l) in &ranges {
                let at = (off - lo) as usize;
                let tile = decompress(h.block_codec, &body[at..at + l as usize])?;
                out.extend(GraphIndex::match_serialized_block(&tile, perm, pattern));
            }
        }
    }
    out.sort_unstable();
    let d = rete.dictionary();
    Ok(Some(
        out.into_iter()
            .filter_map(|(s, p, o)| {
                Some((d.subject_term(s)?, d.predicate_term(p)?, d.object_term(o)?))
            })
            .collect(),
    ))
}

/// A pattern routed to its permutation section: everything needed to fetch
/// matches, with no payload bytes read yet.
struct RoutedPattern {
    dict: Dictionary,
    pattern: Pattern,
    permutation: IndexPermutation,
    header: Header,
    /// Absolute byte range of the selected section's payload.
    section: ByteRange,
}

/// Resolve a pattern against the remote dictionary and locate its permutation
/// section (header + dictionary + container framing only).
fn route_pattern<R: RangeReader>(
    reader: &R,
    head: Vec<u8>,
    s: Option<&str>,
    p: Option<&str>,
    o: Option<&str>,
) -> Result<Option<RoutedPattern>, FileError> {
    let header = Header::from_bytes(&head)?;

    let dict_bytes = reader.read_at(header.dictionary_offset, header.dictionary_len)?;
    let dict = decode_dictionary_container(&dict_bytes, header.dict_codec, header.term_order())?;

    let Some(pattern) = resolve_query_pattern(&dict, s, p, o) else {
        return Ok(None);
    };
    let permutation = GraphIndex::best_permutation_in(header.perms, pattern);
    let section = locate_container_section_ranged(
        reader,
        header.root_dir_offset,
        header.root_dir_len,
        header
            .perms
            .position(permutation)
            .ok_or(FileError::Container("routed to an absent permutation"))?,
        header.index_container_sections() as u64,
    )?;
    Ok(Some(RoutedPattern {
        dict,
        pattern,
        permutation,
        header,
        section,
    }))
}

/// Fetch and scan a routed pattern's matches: read the tile directory, then only
/// the matching tile byte ranges (the run of covering tiles for a bound leading
/// id — one for ordinary groups, several for a split mega-group — the
/// O(matching bytes) promise).
fn fetch_routed_matches<R: RangeReader>(
    reader: &R,
    routed: &RoutedPattern,
) -> Result<Vec<Triple>, FileError> {
    let dir = read_tile_directory_ranged(reader, routed.section)?;
    let [pa, _, _] = routed.permutation.order_pattern(routed.pattern);
    let codec = routed.header.block_codec;
    let mut out = Vec::new();
    match pa {
        // Bound leading id: the run of covering tiles (several for a split
        // mega-group; one otherwise).
        Some(a) => {
            for e in dir.iter().filter(|e| e.min_a <= a && a <= e.max_a) {
                let len = e.end - e.start;
                let bytes = reader.read_at(checked_end(routed.section.offset, e.start)?, len)?;
                if bytes.len() as u64 != len {
                    return Err(FileError::Container("short tile read"));
                }
                let tile = decompress(codec, &bytes)?;
                out.extend(GraphIndex::match_serialized_block(
                    &tile,
                    routed.permutation,
                    routed.pattern,
                ));
            }
        }
        // Unbound leading id: every tile matters â€” fetch the contiguous tile
        // body in one request and slice it.
        None => {
            if let (Some(first), Some(last)) = (dir.first(), dir.last()) {
                let base = first.start;
                let body =
                    reader.read_at(checked_end(routed.section.offset, base)?, last.end - base)?;
                for e in &dir {
                    // Checked: a reader may return fewer bytes than asked.
                    let stored = checked_slice(&body, e.start - base, e.end - e.start)
                        .ok_or(FileError::Container("short tile read"))?;
                    let tile = decompress(codec, stored)?;
                    out.extend(GraphIndex::match_serialized_block(
                        &tile,
                        routed.permutation,
                        routed.pattern,
                    ));
                }
            }
        }
    }
    out.sort_unstable();
    Ok(out)
}

fn resolve_query_pattern(
    dict: &Dictionary,
    s: Option<&str>,
    p: Option<&str>,
    o: Option<&str>,
) -> Option<Pattern> {
    let sid = match s {
        Some(t) => Some(dict.subject_id(t)?),
        None => None,
    };
    let pid = match p {
        Some(t) => Some(dict.predicate_id(t)?),
        None => None,
    };
    let oid = match o {
        Some(t) => Some(dict.object_id(t)?),
        None => None,
    };
    Some((sid, pid, oid))
}

/// The lazily-chunked dictionary of a ranged open: per section, fetch the
/// header + chunk directory and fault the chunk bodies in on first term lookup.
///
/// `want` selects which of the four sections (0 shared, 1 subject-only,
/// 2 object-only, 3 predicates) are really read; a skipped one becomes an empty
/// section whose terms resolve to `None`. On a file written before #198 a
/// **directory is not small**: it carried each chunk's first term verbatim, so
/// the object-only section of a dataset that stores abstracts can run to
/// hundreds of megabytes, and fetching it is most of what a remote open costs.
/// Current builds key it by the shortest separator instead (a few bytes per
/// chunk), but that is write-side, so every already-published file still pays.
/// A reader that only ever resolves subjects (see [`SearchView`]) skips
/// sections 2 and 3 and pays none of it. [`Rete::open_ranged_lazy`] wants all
/// four.
fn ranged_chunked_dictionary<R: RangeReader + Send + Sync + 'static>(
    reader: &std::sync::Arc<R>,
    header: &Header,
    want: [bool; 4],
) -> Result<Dictionary, FileError> {
    // One (unlimited) cache shared across the four sections, keyed by
    // (section_index, chunk_index).
    let cache = crate::chunk_cache::ChunkCache::unlimited_arc();
    let mut dict_sections: Vec<crate::dict::ChunkedSection> = Vec::with_capacity(4);
    let mut section_ranges: [std::sync::Arc<Vec<ByteRange>>; 4] = Default::default();
    for si in 0..4 {
        if !want[si] {
            dict_sections.push(
                crate::dict::ChunkedSection::from_parts(
                    crate::dict::SectionMeta {
                        term_count: 0,
                        restart_interval: 1,
                        restart_offsets: Vec::new(),
                    },
                    Vec::new(),
                    None,
                    cache.clone(),
                    si as u8,
                )
                .with_order(header.term_order()),
            );
            continue;
        }
        let section = locate_container_section_ranged(
            reader.as_ref(),
            header.dictionary_offset,
            header.dictionary_len,
            si,
            4,
        )?;
        let (meta, entries) = read_dict_dir_ranged(reader.as_ref(), section)?;
        // One copy of the chunk ranges, shared by this section's loaders and
        // the dictionary's cross-section batch loader.
        let ranges: std::sync::Arc<Vec<ByteRange>> = std::sync::Arc::new(
            entries
                .iter()
                .map(|e| ByteRange {
                    offset: section.offset + e.start,
                    len: (e.end - e.start),
                })
                .collect(),
        );
        section_ranges[si] = ranges.clone();
        let chunks: Vec<crate::dict::SectionChunk> = entries
            .into_iter()
            .map(|e| crate::dict::SectionChunk::new(e.first_run, e.key, e.body_start))
            .collect();
        let chunk_reader = reader.clone();
        let codec = header.dict_codec;
        let loader_ranges = ranges.clone();
        let loader: crate::dict::ChunkLoader = Box::new(move |ci| {
            let range = loader_ranges.get(ci)?;
            let bytes = chunk_reader.read_at(range.offset, range.len).ok()?;
            decompress(codec, &bytes).ok()
        });
        // Full-section sweeps (export/dump) batch their chunk fetches:
        // adjacent chunk ranges coalesce into a handful of range reads.
        let bulk_reader = reader.clone();
        let bulk: crate::dict::ChunkBulkLoader = Box::new(move |cis| {
            let want: Option<Vec<ByteRange>> =
                cis.iter().map(|&ci| ranges.get(ci).copied()).collect();
            let blobs = read_coalesced(bulk_reader.as_ref(), &want?, DICT_COALESCE_GAP)?;
            blobs.iter().map(|b| decompress(codec, b).ok()).collect()
        });
        dict_sections.push(
            crate::dict::ChunkedSection::from_parts(
                meta,
                chunks,
                Some(loader),
                cache.clone(),
                si as u8,
            )
            .with_bulk_loader(bulk)
            .with_order(header.term_order()),
        );
    }
    let dict_arr: [crate::dict::ChunkedSection; 4] = dict_sections
        .try_into()
        .map_err(|_| FileError::Container("expected 4 dictionary sections"))?;
    // Decoding a result touches several sections at once; this fetches all
    // their missing chunks in one batch (pairs arrive section by section in
    // ascending chunk order, so ascending in the file, as coalescing wants).
    let multi_reader = reader.clone();
    let codec = header.dict_codec;
    let multi: crate::dict::MultiChunkBulkLoader = Box::new(move |pairs| {
        let want: Option<Vec<ByteRange>> = pairs
            .iter()
            .map(|&(si, ci)| section_ranges.get(si as usize)?.get(ci).copied())
            .collect();
        let blobs = read_coalesced(multi_reader.as_ref(), &want?, DICT_COALESCE_GAP)?;
        blobs.iter().map(|b| decompress(codec, b).ok()).collect()
    });
    Ok(Dictionary::from_chunked_sections(dict_arr).with_multi_bulk_loader(multi))
}

/// Run two independent steps of an open: at the same time when the reader can
/// keep several reads in flight (`concurrency > 1`) on a target with threads,
/// else one after the other. Either way both run to completion and their
/// results come back as they would inline; a panic in either propagates.
#[cfg(not(target_arch = "wasm32"))]
fn open_side_by_side<A, B: Send>(
    concurrency: usize,
    a: impl FnOnce() -> A,
    b: impl FnOnce() -> B + Send,
) -> (A, B) {
    if concurrency <= 1 {
        return (a(), b());
    }
    std::thread::scope(|scope| {
        let hb = scope.spawn(b);
        let ra = a();
        let rb = hb
            .join()
            .unwrap_or_else(|panic| std::panic::resume_unwind(panic));
        (ra, rb)
    })
}

/// wasm32 has no threads here: always one after the other.
#[cfg(target_arch = "wasm32")]
fn open_side_by_side<A, B>(
    _concurrency: usize,
    a: impl FnOnce() -> A,
    b: impl FnOnce() -> B,
) -> (A, B) {
    (a(), b())
}

/// The `v06-parity` test hook: a 0x05 image converted to 0x06 (`None` for a
/// 0x06 image, or one the converter refuses, such as per-graph named graphs).
#[cfg(feature = "v06-parity")]
fn parity_image(bytes: &[u8]) -> Option<Vec<u8>> {
    if crate::v06::open::is_v06(bytes) || bytes.len() < HEADER_LEN {
        return None;
    }
    crate::v06::write::convert_image(bytes, crate::v06::write::WriteOpts::default()).ok()
}

/// [`Rete::file_layout`] for a `0x06` file: the header, the root, the card
/// region, then every front and data section, in file order.
fn v06_layout(f: &crate::v06::open::V06File) -> Vec<LayoutSegment> {
    let h = &f.h;
    let seg = |kind: &'static str, label: String, offset: u64, len: u64| LayoutSegment {
        kind,
        label,
        offset,
        len,
    };
    let mut out = vec![
        seg(
            "header",
            format!("header (fixed {} bytes)", crate::v06::HEADER_LEN),
            0,
            crate::v06::HEADER_LEN as u64,
        ),
        seg(
            "directory",
            "root block (section table, directory roots)".into(),
            h.root_offset(),
            h.root_len as u64,
        ),
    ];
    let c = h.card_range();
    if c.len > 0 {
        out.push(seg(
            "metadata",
            "metadata (dataset card, zstd)".into(),
            c.offset,
            c.len,
        ));
    }
    let b = h.build_range();
    if b.len > 0 {
        out.push(seg("build-info", "build record".into(), b.offset, b.len));
    }
    for s in &f.root.sections {
        let Ok(a) = s.abs(h) else { continue };
        let kind: &'static str = match s.kind {
            crate::v06::kind::SCHEMA => "schema",
            crate::v06::kind::DICT_DATA => "dictionary",
            crate::v06::kind::INDEX_DATA => "tile",
            crate::v06::kind::QUAD_DATA => "named-graphs",
            crate::v06::kind::LABEL_DATA => "label-index",
            crate::v06::kind::TEXT_DATA | crate::v06::kind::TEXT2_DATA => "text-index",
            crate::v06::kind::PYRAMID => "pyramid",
            crate::v06::kind::BLOB_DATA => "blob",
            crate::v06::kind::VALUES_DATA => "values",
            crate::v06::kind::SPATIAL_DATA => "spatial-index",
            crate::v06::kind::VECTOR_DATA => "vector-index",
            crate::v06::kind::CSR_DATA => "csr",
            crate::v06::kind::TRIPLE_TERMS_DATA => "triple-terms",
            _ => "directory",
        };
        out.push(seg(
            kind,
            crate::v06::kind::name(s.kind).to_string(),
            a.offset,
            a.len,
        ));
    }
    out.sort_by_key(|s| s.offset);
    out
}

/// The deferred slots of a `0x06` open: pyramid, text index, label index and
/// schema, each faulted on first use.
#[allow(clippy::type_complexity)]
fn v06_slots(
    f: &std::sync::Arc<crate::v06::open::V06File>,
) -> (
    PyramidSlot,
    TextIndexSlot,
    SectionSlot<crate::label_index::LabelIndex>,
    SectionSlot<crate::schema_section::SchemaMeta>,
) {
    use crate::v06::{P_LABELS, P_PYRAMID, P_SCHEMA, P_TEXT, P_TEXT2};
    let pyramid = if f.h.has(P_PYRAMID) {
        let a = f.clone();
        PyramidSlot::Lazy {
            loader: Box::new(move || PyramidMeta::decode(&a.pyramid_bytes()?).ok()),
            cell: std::sync::OnceLock::new(),
        }
    } else {
        PyramidSlot::Resident(None)
    };
    let text_index = if f.h.has(P_TEXT) || f.h.has(P_TEXT2) {
        let (a, b) = (f.clone(), f.clone());
        TextIndexSlot::Lazy {
            loader: Box::new(move || a.text_index()?.ok()),
            cell: std::sync::OnceLock::new(),
            token_table: Box::new(move || b.token_table_bytes()),
            token_table_cell: std::sync::OnceLock::new(),
        }
    } else {
        TextIndexSlot::Resident {
            index: None,
            token_table_len: None,
        }
    };
    let labels = if f.h.has(P_LABELS) {
        let a = f.clone();
        SectionSlot::Lazy {
            loader: Box::new(move || a.label_index()?.ok()),
            cell: std::sync::OnceLock::new(),
        }
    } else {
        SectionSlot::Resident(None)
    };
    let schema = if f.h.has(P_SCHEMA) {
        let a = f.clone();
        SectionSlot::Lazy {
            loader: Box::new(move || a.schema()),
            cell: std::sync::OnceLock::new(),
        }
    } else {
        SectionSlot::Resident(None)
    };
    (pyramid, text_index, labels, schema)
}

/// The pyramid meta is large on real graphs (tens of MB) and SPARQL never reads
/// it, so a ranged open defers its fetch: it faults in only if `pyramid()` is
/// called (community / pyramid_tree / label-prefix queries).
fn ranged_pyramid_slot<R: RangeReader + Send + Sync + 'static>(
    reader: &std::sync::Arc<R>,
    header: &Header,
) -> PyramidSlot {
    if header.pyramid_meta_len == 0 {
        return PyramidSlot::Resident(None);
    }
    let pyr_reader = reader.clone();
    let pyr_off = header.pyramid_meta_offset;
    let pyr_len = header.pyramid_meta_len;
    PyramidSlot::Lazy {
        loader: Box::new(move || {
            let mb = pyr_reader.read_at(pyr_off, pyr_len).ok()?;
            PyramidMeta::decode(&mb).ok()
        }),
        cell: std::sync::OnceLock::new(),
    }
}

/// The deferred TEXT_INDEX of a ranged open: a text search faults the token
/// table on first call (the leading varint then its compressed bytes), then
/// fetches individual posting lists by `(offset, len)` — never the whole
/// postings blob. A caller that never searches pays nothing.
fn ranged_text_index_slot<R: RangeReader + Send + Sync + 'static>(
    reader: &std::sync::Arc<R>,
    header: &Header,
) -> TextIndexSlot {
    let (ti_off, ti_len) = header.text_index_payload();
    if ti_len == 0 {
        return TextIndexSlot::Resident {
            index: None,
            token_table_len: None,
        };
    }
    let ti_reader = reader.clone();
    let probe_reader = reader.clone();
    let codec = header.block_codec;
    TextIndexSlot::Lazy {
        loader: Box::new(move || {
            // The section opens with `varint token_table_len`; read enough to
            // decode it (a uvarint is ≤ 10 bytes), then fetch the varint + the
            // compressed token table as one prefix range.
            let prefix_len = read_token_table_len(&*ti_reader, ti_off, ti_len)?;
            let prefix = ti_reader.read_at(ti_off, prefix_len).ok()?;
            let postings_base = crate::text_index::TextIndex::postings_base(&prefix)? as u64;
            let postings_abs = ti_off + postings_base;
            let pr = ti_reader.clone();
            let posting_loader =
                Box::new(move |off: u64, len: u64| pr.read_at(postings_abs + off, len).ok());
            crate::text_index::TextIndex::from_token_table(&prefix, codec, posting_loader).ok()
        }),
        cell: std::sync::OnceLock::new(),
        // The same leading varint the loader starts from, asked on its own so a
        // caller can *state* the cost of a first search without paying it.
        token_table: Box::new(move || read_token_table_len(&*probe_reader, ti_off, ti_len)),
        token_table_cell: std::sync::OnceLock::new(),
    }
}

/// The `(label, subject term)` pairs of a legacy (pyramid-block) label search.
/// The hits' subjects are scattered over the dictionary, so their chunks are
/// faulted in one batch first (one round trip on a remote file, as
/// [`text_search_in`] does for full-text hits), then decoded in one
/// chunk-ordered pass. A subject that does not resolve drops its hit, as
/// before; the order is the search's.
fn resolve_label_hits(
    dict: &Dictionary,
    hits: Vec<&crate::meta::LabelEntry>,
) -> Vec<(String, String)> {
    let ids: Vec<u32> = hits.iter().map(|e| e.subject).collect();
    dict.prefetch_subject_terms(&ids);
    hits.iter()
        .zip(dict.subject_terms(&ids))
        .filter_map(|(e, iri)| Some((e.label.clone(), iri?)))
        .collect()
}

/// Full-text search over `ti`, resolving the matched subject ids through `dict`.
/// The engine behind [`Rete::text_search`] and [`SearchView::text_search`].
fn text_search_in(
    ti: Option<&crate::text_index::TextIndex>,
    src: Option<SubjectSource<'_>>,
    dict: &Dictionary,
    words: &[&str],
    prefix: Option<&str>,
    limit: usize,
) -> Vec<String> {
    let Some(ti) = ti else {
        return Vec::new();
    };
    if ti.is_postings() {
        // The postings index names literals: the subjects come from the
        // object-leading permutation of the default graph.
        let Some(src) = src else {
            return Vec::new();
        };
        let ids = postings_subjects(ti, &src, words, prefix);
        let page = if limit > 0 {
            limit.min(ids.len())
        } else {
            ids.len()
        };
        dict.prefetch_subject_terms(&ids[..page]);
        return ids
            .into_iter()
            .filter_map(|id| dict.subject_term(id))
            .take(if limit > 0 { limit } else { usize::MAX })
            .collect();
    }
    // Each query word is tokenized exactly as at build time (so "Glucose"
    // matches the stored "glucose"); a word that splits into several tokens
    // requires all of them. AND across every required token + the prefix.
    let mut acc: Option<Vec<u32>> = None;
    if let Some(p) = prefix {
        acc = Some(ti.prefix(&p.to_lowercase()));
    }
    for w in words {
        for tok in crate::text_index::tokenize(w) {
            let posting = ti.lookup(&tok);
            acc = Some(match acc {
                Some(a) => intersect_sorted(&a, &posting),
                None => posting,
            });
            if acc.as_ref().is_some_and(|a| a.is_empty()) {
                return Vec::new();
            }
        }
    }
    let ids = acc.unwrap_or_default();
    let mut out = Vec::with_capacity(if limit > 0 {
        limit.min(ids.len())
    } else {
        ids.len()
    });
    // The hits' subject IRIs are scattered over many dictionary chunks: fault
    // the ones a page can return in one batch (on a remote file, one round
    // trip instead of one per chunk). Only warms the cache.
    let page = if limit > 0 {
        limit.min(ids.len())
    } else {
        ids.len()
    };
    dict.prefetch_subject_terms(&ids[..page]);
    for id in ids {
        if let Some(iri) = dict.subject_term(id) {
            out.push(iri);
            if limit > 0 && out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// Where the named graphs' triples are read from, for a postings index that
/// covers them.
enum NamedSrc<'a> {
    None,
    Quad(&'a crate::quad::QuadNamed),
    Graphs(&'a Rete),
}

/// What turns a postings index's literals into subjects: the default graph's
/// object-leading permutation and, when the index covers them, the named
/// graphs.
struct SubjectSource<'a> {
    index: &'a GraphIndex,
    named: NamedSrc<'a>,
}

impl SubjectSource<'_> {
    fn prefetch(&self, pats: &[crate::index::Pattern]) {
        self.index.prefetch_probe_tiles(pats);
    }

    /// Append the subjects of `(p, o)` in every graph the source reads.
    fn of_literal(&self, p: u32, o: u32, covers_named: bool, out: &mut Vec<u32>) {
        let pat = (None, Some(p), Some(o));
        out.extend(self.index.scan_iter(pat).map(|t| t.0));
        if covers_named {
            self.named_scan(pat, out);
        }
    }

    /// Does subject `s` hold a literal of `set` in any graph the source reads?
    fn holds(
        &self,
        s: u32,
        covers_named: bool,
        set: &std::collections::HashSet<(u32, u32)>,
    ) -> bool {
        let pat = (Some(s), None, None);
        if self
            .index
            .scan_iter(pat)
            .any(|(_, p, o)| set.contains(&(p, o)))
        {
            return true;
        }
        if !covers_named {
            return false;
        }
        let mut found = Vec::new();
        match &self.named {
            NamedSrc::None => {}
            NamedSrc::Quad(q) => {
                if let Some(sc) = q.scan(pat) {
                    return sc.into_iter().any(|(_, t)| set.contains(&(t.1, t.2)));
                }
            }
            NamedSrc::Graphs(r) => {
                for i in 0..r.named_graph_count() {
                    if let Some((_, gi)) = r.named_graph_at(i) {
                        found.extend(gi.scan_iter(pat).map(|(_, p, o)| (p, o)));
                    }
                }
            }
        }
        found.iter().any(|po| set.contains(po))
    }

    fn named_scan(&self, pat: crate::index::Pattern, out: &mut Vec<u32>) {
        match &self.named {
            NamedSrc::None => {}
            NamedSrc::Quad(q) => {
                if let Some(sc) = q.scan(pat) {
                    out.extend(sc.into_iter().map(|(_, t)| t.0));
                }
            }
            NamedSrc::Graphs(r) => {
                for i in 0..r.named_graph_count() {
                    if let Some((_, gi)) = r.named_graph_at(i) {
                        out.extend(gi.scan_iter(pat).map(|t| t.0));
                    }
                }
            }
        }
    }
}

/// The subjects, ascending, whose literals hold every word of `words` (and a
/// word starting with `prefix`) in a postings index. The words may sit in
/// different literals of one subject, as with the word index: the rarest word's
/// literals give the candidate subjects through the object-leading permutation,
/// and each other word is checked against the candidates' own literals.
fn postings_subjects(
    ti: &crate::text_index::TextIndex,
    src: &SubjectSource<'_>,
    words: &[&str],
    prefix: Option<&str>,
) -> Vec<u32> {
    let fold = ti.scope().fold_accents;
    let named = ti.scope().covers_named_graphs();
    let mut reqs: Vec<Vec<crate::text_index2::LitHit>> = Vec::new();
    if let Some(p) = prefix {
        let p = crate::text_index2::analyze(p, fold)
            .into_iter()
            .next()
            .unwrap_or_else(|| p.to_lowercase());
        reqs.push(ti.lit_hits_prefix(&p, usize::MAX, None).unwrap_or_default());
    }
    for w in words {
        for tok in crate::text_index2::analyze(w, fold) {
            reqs.push(ti.lit_hits(&tok, None));
        }
    }
    if reqs.is_empty() || reqs.iter().any(Vec::is_empty) {
        return Vec::new();
    }
    reqs.sort_by_key(Vec::len);
    let mut cands: Vec<u32> = Vec::new();
    for chunk in reqs[0].chunks(256) {
        let pats: Vec<crate::index::Pattern> =
            chunk.iter().map(|h| (None, Some(h.p), Some(h.o))).collect();
        src.prefetch(&pats);
        for h in chunk {
            src.of_literal(h.p, h.o, named, &mut cands);
        }
    }
    cands.sort_unstable();
    cands.dedup();
    for req in &reqs[1..] {
        if cands.is_empty() {
            break;
        }
        let set: std::collections::HashSet<(u32, u32)> = req.iter().map(|h| (h.p, h.o)).collect();
        cands.retain(|&s| src.holds(s, named, &set));
    }
    cands
}

/// A `.rete` opened for **search only**: the dictionary's chunk directories, and
/// the TEXT_INDEX / pyramid deferred behind their lazy slots. Nothing else.
///
/// What makes this cheap is skipping dictionary sections 2 and 3 (object-only
/// and predicates) — NOT skipping the index. Measured on the published
/// `epfl-infoscience.rete` (1.64 GB), a full [`Rete::open_ranged_lazy`] reads
/// 536,947,344 B, of which the six permutation tile directories are **49,940 B
/// in 40 reads** and the dictionary is 536,896,380 B in 36 reads: the
/// object-only chunk directory alone is 234,400,728 B, because that file stores
/// every chunk's first term verbatim. Files built since #198 key it by the
/// shortest separator (~600 KB on this graph); the published one still does
/// not, and only a rebuild changes that. This view opens sections 0 and 1
/// only — both search modes return subject IRIs — and costs **21,554 B in 9
/// reads** on the same file. It also skips the index container and defers the
/// TEXT_INDEX and pyramid, so it pays only for what it reads: the token table
/// on the first search, then one range per posting list and per dictionary
/// chunk holding a matched subject. This is what backs `rete search-url`.
///
/// On a file with a LABEL_INDEX section (kind 8) the dictionary is not opened
/// at all until a full-text search needs it: the section stores each subject's
/// term, so a prefix search costs the header, the section head, one directory
/// node per level and one data block.
pub struct SearchView {
    header: Header,
    dict: SectionSlot<Dictionary>,
    pyramid: PyramidSlot,
    text_index: TextIndexSlot,
    labels: SectionSlot<crate::label_index::LabelIndex>,
    /// The default graph's index, faulted only for a postings text index (its
    /// literals' subjects come from it).
    index: SectionSlot<GraphIndex>,
    /// The named graphs, with the index.
    named: SectionSlot<crate::quad::QuadNamed>,
}

impl SearchView {
    /// Open for search over any [`RangeReader`] (HTTP or local): header +
    /// dictionary chunk directories only (none at all on a file with a
    /// LABEL_INDEX, until a text search needs them), with the text index,
    /// label index and pyramid faulting in on first use.
    pub fn open_ranged<R: RangeReader + Send + Sync + 'static>(
        reader: R,
    ) -> Result<Self, FileError> {
        Self::open_ranged_with(reader, crate::v06::FIRST_READ)
    }

    /// [`open_ranged`](Self::open_ranged) with an explicit first-read size
    /// (see [`Rete::open_ranged_lazy_with`]).
    pub fn open_ranged_with<R: RangeReader + Send + Sync + 'static>(
        reader: R,
        first_read: u64,
    ) -> Result<Self, FileError> {
        let first_len = first_read.max(HEADER_LEN as u64).min(reader.len());
        let first: std::sync::Arc<[u8]> = std::sync::Arc::from(reader.read_at(0, first_len)?);
        match crate::age::detect(&first) {
            crate::age::Detect::Plain => {}
            crate::age::Detect::Armored => return Err(crate::age::AgeError::Armored.into()),
            // An age file: the engine reads its plaintext through an
            // `AgeReader`, which keeps the ciphertext first read.
            crate::age::Detect::Age => {
                let ids = crate::age::installed_identities().unwrap_or_default();
                let plain = crate::age::AgeReader::open_with_prefix(reader, first.to_vec(), &ids)?;
                let plain: std::sync::Arc<dyn RangeReader + Send + Sync> =
                    std::sync::Arc::new(plain);
                return Self::open_ranged_with(plain, first_read);
            }
        }
        let reader = crate::reader::PrefixReader::new(reader, first.clone());
        if crate::v06::open::is_v06(&first) {
            let rc = reader.concurrency();
            let r: std::sync::Arc<dyn RangeReader + Send + Sync> = std::sync::Arc::new(reader);
            let f = std::sync::Arc::new(crate::v06::open::V06File::open(r, &first)?);
            let header = crate::v06::logical_header(&f.h);
            let (pyramid, text_index, labels, _) = v06_slots(&f);
            // A derived IRI is rebuilt from the index and the object dictionary,
            // so a file that has some opens both.
            let derived = f.h.flags & crate::v06::F_DERIVED != 0;
            let want = [true, true, derived, derived];
            let make = move |f: &crate::v06::open::V06File| -> Result<Dictionary, FileError> {
                let d = f.dictionary(want)?;
                if derived {
                    d.wire_derived(std::sync::Arc::new(f.index(rc)?));
                }
                Ok(d)
            };
            let dict = if f.h.has(crate::v06::P_LABELS) {
                let a = f.clone();
                SectionSlot::Lazy {
                    loader: Box::new(move || make(&a).ok()),
                    cell: std::sync::OnceLock::new(),
                }
            } else {
                SectionSlot::Resident(Some(make(&f)?))
            };
            let index = if f.h.has(crate::v06::P_TEXT2) {
                let a = f.clone();
                SectionSlot::Lazy {
                    loader: Box::new(move || a.index(rc).ok()),
                    cell: std::sync::OnceLock::new(),
                }
            } else {
                SectionSlot::Resident(None)
            };
            let named = if f.h.has(crate::v06::P_TEXT2) && f.h.has(crate::v06::P_QUAD) {
                let a = f.clone();
                SectionSlot::Lazy {
                    loader: Box::new(move || a.quad(rc)?.ok()),
                    cell: std::sync::OnceLock::new(),
                }
            } else {
                SectionSlot::Resident(None)
            };
            return Ok(Self {
                header,
                dict,
                pyramid,
                text_index,
                labels,
                index,
                named,
            });
        }
        let head = reader.read_at(0, HEADER_LEN as u64)?;
        let header = Header::from_bytes(&head)?;
        let reader = std::sync::Arc::new(reader);
        // Sections 0 (shared) and 1 (subject-only) are the only ones a search
        // resolves — both modes return subject IRIs. Skipping 2 and 3 is what
        // makes this open cheap where a full one is not.
        let dict = if header.label_index_section().is_some() {
            let (r, h) = (reader.clone(), header.clone());
            SectionSlot::Lazy {
                loader: Box::new(move || {
                    ranged_chunked_dictionary(&r, &h, [true, true, false, false]).ok()
                }),
                cell: std::sync::OnceLock::new(),
            }
        } else {
            SectionSlot::Resident(Some(ranged_chunked_dictionary(
                &reader,
                &header,
                [true, true, false, false],
            )?))
        };
        let pyramid = ranged_pyramid_slot(&reader, &header);
        let text_index = ranged_text_index_slot(&reader, &header);
        let labels = ranged_label_slot(&reader, &header);
        Ok(Self {
            header,
            dict,
            pyramid,
            text_index,
            labels,
            index: SectionSlot::Resident(None),
            named: SectionSlot::Resident(None),
        })
    }

    /// Whether the file can answer a prefix search: it carries a LABEL_INDEX
    /// section or a pyramid (whose meta may hold the legacy label block). A
    /// header read, no fault.
    pub fn has_labels(&self) -> bool {
        self.header.label_index_section().is_some() || self.header.pyramid_meta_len > 0
    }

    /// Whether the file carries a LABEL_INDEX section (kind 8).
    pub fn has_label_index(&self) -> bool {
        self.header.label_index_section().is_some()
    }

    /// The file header (already fetched by [`open_ranged`](Self::open_ranged)).
    pub fn header(&self) -> &Header {
        &self.header
    }

    /// Whether the file carries a TEXT_INDEX section — a header read, no fault.
    pub fn has_text_index(&self) -> bool {
        self.header.text_index_len > 0
    }

    /// Whether the file carries a pyramid (where the label index lives) — a
    /// header read, no fault.
    pub fn has_pyramid(&self) -> bool {
        self.header.pyramid_meta_len > 0
    }

    /// Full-text search — see [`Rete::text_search`] for the semantics. Faults
    /// the token table on the first call, then only the queried postings.
    pub fn text_search(&self, words: &[&str], prefix: Option<&str>, limit: usize) -> Vec<String> {
        let Some(dict) = self.dict.get() else {
            return Vec::new();
        };
        let src = self.index.get().map(|index| SubjectSource {
            index,
            named: match self.named.get() {
                Some(q) => NamedSrc::Quad(q),
                None => NamedSrc::None,
            },
        });
        text_search_in(self.text_index.index(), src, dict, words, prefix, limit)
    }

    /// What that first search will cost — see
    /// [`Rete::text_index_token_table_len`]. One ≤10-byte range read, so a
    /// caller can quote the figure before deciding to search.
    pub fn text_index_token_table_len(&self) -> Option<u64> {
        self.text_index.token_table_len()
    }

    /// Label-prefix search — see [`Rete::prefix_search`]. Reads the
    /// LABEL_INDEX section when the file has one; otherwise faults the pyramid
    /// (which carries the legacy label block), the pricier path.
    pub fn prefix_search(&self, prefix: &str, limit: usize) -> Vec<(String, String)> {
        if let Some(li) = self.labels.get() {
            return li.prefix_search(prefix, limit);
        }
        let pyr = match &self.pyramid {
            PyramidSlot::Resident(p) => p.as_ref(),
            PyramidSlot::Lazy { loader, cell } => cell.get_or_init(loader).as_ref(),
        };
        let (Some(pyr), Some(dict)) = (pyr, self.dict.get()) else {
            return Vec::new();
        };
        resolve_label_hits(dict, pyr.prefix_search(prefix, limit))
    }
}

/// A lightweight, overview-only view of a file: the pyramid summary graph plus
/// just enough dictionary to label predicates. Fetched via ranges *without*
/// touching the (large) triple index — the "load the coarse graph first" path
/// from SPEC.md §7.2.
#[must_use]
pub struct SummaryView {
    pub round: u32,
    pub summary: Vec<SuperEdge>,
    /// The shipped `subClassOf` hierarchy (v2 schema pyramid; empty on v1 files).
    pub class_hierarchy: Vec<ClassNode>,
    /// Per-level type rollups — the leveled legend, read index-free.
    pub level_rollups: Vec<LevelRollup>,
    /// Per-level lateral class-relation graph (the non-`is-a` connections).
    pub level_links: Vec<LevelLinks>,
    /// Per-community descriptors (Phase 4 progressive refinement; may be empty).
    pub descriptors: Vec<CommunityDescriptor>,
    /// `subClassOf` cycles (v2.1; empty on older files).
    pub subclass_cycles: Vec<Vec<String>>,
    /// `owl:disjointWith` class pairs (v2.1; empty on older files).
    pub disjoint_pairs: Vec<(String, String)>,
    /// `owl:equivalentClass` class pairs (v2.1; empty on older files).
    pub equivalent_pairs: Vec<(String, String)>,
    dict: Dictionary,
}

impl SummaryView {
    /// Read header â†’ dictionary â†’ pyramid-meta only (skips the index container).
    pub fn open_ranged<R: RangeReader>(reader: &R) -> Result<Option<Self>, FileError> {
        let head = reader.read_at(0, (HEADER_LEN as u64).min(reader.len()))?;
        let header = Header::from_bytes(&head)?;
        if header.pyramid_meta_len == 0 {
            return Ok(None);
        }
        if crate::v06::reads(header.version) {
            return Self::open_ranged_v06(reader, &header, head).map(Some);
        }

        let dict_bytes = reader.read_at(header.dictionary_offset, header.dictionary_len)?;
        let dict =
            decode_dictionary_container(&dict_bytes, header.dict_codec, header.term_order())?;

        let mb = reader.read_at(header.pyramid_meta_offset, header.pyramid_meta_len)?;
        let mut meta =
            PyramidMeta::decode(&mb).map_err(|_| FileError::Container("malformed pyramid meta"))?;
        // A file whose schema moved to its own section (kind 9) keeps only the
        // community material here: take the schema fields from that section.
        if let Some(s) = read_schema_with_header(reader, &header) {
            meta.class_hierarchy = s.class_hierarchy;
            meta.level_rollups = s.level_rollups;
            meta.level_links = s.level_links;
            meta.subclass_cycles = s.subclass_cycles;
            meta.disjoint_pairs = s.disjoint_pairs;
            meta.equivalent_pairs = s.equivalent_pairs;
        }

        Ok(Some(SummaryView {
            round: meta.round,
            summary: meta.summary,
            class_hierarchy: meta.class_hierarchy,
            level_rollups: meta.level_rollups,
            level_links: meta.level_links,
            descriptors: meta.descriptors,
            subclass_cycles: meta.subclass_cycles,
            disjoint_pairs: meta.disjoint_pairs,
            equivalent_pairs: meta.equivalent_pairs,
            dict,
        }))
    }

    /// [`open_ranged`](Self::open_ranged) for a `0x06` file: the pyramid
    /// section, the schema, and the dictionary (its leaves and chunks read
    /// whole, as the `0x05` path reads the whole dictionary container).
    fn open_ranged_v06<R: RangeReader>(
        reader: &R,
        header: &Header,
        head: Vec<u8>,
    ) -> Result<Self, FileError> {
        use crate::v06::{kind, open};
        // One first read, then every range the view needs past it — the
        // pyramid, the schema, the dictionary's leaves and chunks — in one
        // batch.
        let mut first = head;
        let want_first = crate::v06::FIRST_READ.min(reader.len());
        if want_first > first.len() as u64 {
            let at = first.len() as u64;
            first.extend_from_slice(&reader.read_at(at, want_first - at)?);
        }
        // A root longer than the first read (a large dictionary directory) is
        // read too: the sparse reader below holds only what is fetched here,
        // and opening the file through it needs the whole root.
        let root_end = (crate::v06::HEADER_LEN as u64)
            .saturating_add(crate::v06::Header06::from_bytes(&first)?.root_len as u64)
            .min(reader.len());
        if root_end > first.len() as u64 {
            let at = first.len() as u64;
            first.extend_from_slice(&reader.read_at(at, root_end - at)?);
        }
        let pre = open::Prefixed {
            first: &first,
            r: reader,
        };
        let (h, root) = open::read_front(&pre)?;
        let want: Vec<ByteRange> = [
            kind::PYRAMID,
            kind::SCHEMA,
            kind::DICT_LEAVES,
            kind::DICT_DATA,
        ]
        .iter()
        .filter_map(|&k| root.section(k).and_then(|s| s.abs(&h).ok()))
        .collect();
        let sparse = open::SparseReader::fetch(&pre, first.clone(), &want)?;
        let mb = open::read_section(&sparse, &h, &root, kind::PYRAMID)?
            .ok_or(FileError::Container("0x06 file has no pyramid"))?;
        let mut meta =
            PyramidMeta::decode(&mb).map_err(|_| FileError::Container("malformed pyramid meta"))?;
        if let Some(s) = read_schema_with_header(&sparse, header) {
            meta.class_hierarchy = s.class_hierarchy;
            meta.level_rollups = s.level_rollups;
            meta.level_links = s.level_links;
            meta.subclass_cycles = s.subclass_cycles;
            meta.disjoint_pairs = s.disjoint_pairs;
            meta.equivalent_pairs = s.equivalent_pairs;
        }
        let f = open::V06File::open(std::sync::Arc::new(sparse), &first)?;
        let dict = f.dictionary([true; 4])?;
        Ok(SummaryView {
            round: meta.round,
            summary: meta.summary,
            class_hierarchy: meta.class_hierarchy,
            level_rollups: meta.level_rollups,
            level_links: meta.level_links,
            descriptors: meta.descriptors,
            subclass_cycles: meta.subclass_cycles,
            disjoint_pairs: meta.disjoint_pairs,
            equivalent_pairs: meta.equivalent_pairs,
            dict,
        })
    }

    /// A schema-only view of a file **without a pyramid**, from its SCHEMA
    /// section (kind 9): the hierarchy, levels and axioms, with an empty
    /// community summary. Reads the header and the SCHEMA section only — the
    /// section carries its own class and predicate strings, so no dictionary.
    /// `Ok(None)` when the file has no SCHEMA section. Callers that need the
    /// summary (`cost`, federation source selection, progressive queries) use
    /// [`open_ranged`](Self::open_ranged), which keeps requiring a pyramid.
    pub fn open_schema_ranged<R: RangeReader>(reader: &R) -> Result<Option<Self>, FileError> {
        let head = reader.read_at(0, HEADER_LEN as u64)?;
        let header = Header::from_bytes(&head)?;
        let Some(s) = read_schema_with_header(reader, &header) else {
            return Ok(None);
        };
        let dict = crate::DictionaryBuilder::new().build();
        Ok(Some(SummaryView {
            round: 0,
            summary: Vec::new(),
            class_hierarchy: s.class_hierarchy,
            level_rollups: s.level_rollups,
            level_links: s.level_links,
            descriptors: Vec::new(),
            subclass_cycles: s.subclass_cycles,
            disjoint_pairs: s.disjoint_pairs,
            equivalent_pairs: s.equivalent_pairs,
            dict,
        }))
    }

    /// Number of semantic-zoom levels in the schema pyramid (0 if none shipped).
    pub fn level_count(&self) -> usize {
        self.level_rollups.len()
    }

    /// The type rollup at semantic level `k` (0 = coarsest/most abstract), or
    /// `None` if `k` is out of range. Index-free — answered from the pyramid-meta.
    pub fn level_rollup(&self, k: usize) -> Option<&LevelRollup> {
        self.level_rollups.get(k)
    }

    /// Resolve a predicate ID in the summary to its term.
    pub fn predicate_term(&self, id: u32) -> Option<String> {
        self.dict.predicate_term(id)
    }

    /// Exact number of triples using `predicate`, summed from the summary's
    /// superedge counts â€” answered without ever reading the triple index.
    pub fn predicate_total(&self, predicate: &str) -> u32 {
        match self.dict.predicate_id(predicate) {
            Some(pid) => self
                .summary
                .iter()
                .filter(|e| e.predicate == pid)
                .map(|e| e.count)
                .sum(),
            None => 0,
        }
    }

    /// All predicates with their exact triple totals, descending by count.
    pub fn predicate_totals(&self) -> Vec<(String, u32)> {
        let mut by_pred: std::collections::BTreeMap<u32, u32> = std::collections::BTreeMap::new();
        for e in &self.summary {
            *by_pred.entry(e.predicate).or_default() += e.count;
        }
        let mut out: Vec<(String, u32)> = by_pred
            .into_iter()
            .filter_map(|(pid, c)| self.dict.predicate_term(pid).map(|t| (t, c)))
            .collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    /// Number of communities the summary spans (distinct supernode endpoints).
    pub fn community_count(&self) -> usize {
        let mut comms = std::collections::BTreeSet::new();
        for e in &self.summary {
            comms.insert(e.s_comm);
            comms.insert(e.o_comm);
        }
        comms.len()
    }

    /// **Index-free T-Box coherence (Tier-0).** Detect schema-level incoherent
    /// points purely from the shipped schema pyramid — no triple index, no
    /// instance data, O(ontology) regardless of graph size:
    /// - `subclass-cycle`: a set of classes that are mutually `rdfs:subClassOf`.
    /// - `unsatisfiable-class`: a class whose ancestor closure (over all parents,
    ///   folded through `owl:equivalentClass`) contains both ends of an
    ///   `owl:disjointWith` pair, so no individual can ever be one.
    ///
    /// Soundness is bounded by what the pyramid ships: the `subClassOf` hierarchy
    /// is capped (`MAX_HIERARCHY` in `schema_pyramid`), so on a very large ontology
    /// a pruned ancestor can hide an unsatisfiable class (a false *coherent*, never
    /// a false *incoherent*). Instance-level clashes (a node typed into disjoint
    /// classes, functional-property clashes) are NOT visible here — they need the
    /// A-Box (Tier-1/Tier-2 `reason`).
    pub fn tbox_coherence(&self) -> Vec<crate::reason::Inconsistency> {
        schema_coherence(
            &self.class_hierarchy,
            &self.subclass_cycles,
            &self.disjoint_pairs,
            &self.equivalent_pairs,
        )
    }

    /// True when [`tbox_coherence`](Self::tbox_coherence) finds no schema-level
    /// incoherent point.
    pub fn tbox_is_coherent(&self) -> bool {
        self.tbox_coherence().is_empty()
    }
}

/// Compute T-Box coherence points from the schema-pyramid fields alone — no
/// dictionary, no index, no instance data. Shared by [`SummaryView::tbox_coherence`]
/// and the dictionary-free [`read_schema_coherence_ranged`]. Emits `subclass-cycle`
/// and `unsatisfiable-class` (a class whose ancestor closure — over all parents,
/// folded through `owl:equivalentClass` — contains both ends of a disjoint pair).
pub fn schema_coherence(
    class_hierarchy: &[ClassNode],
    subclass_cycles: &[Vec<String>],
    disjoint_pairs: &[(String, String)],
    equivalent_pairs: &[(String, String)],
) -> Vec<crate::reason::Inconsistency> {
    use crate::reason::Inconsistency;
    use std::collections::{BTreeMap, BTreeSet, VecDeque};
    const MAX_REACH: usize = 100_000;

    let mut out: Vec<Inconsistency> = Vec::new();

    for cyc in subclass_cycles {
        let detail = if cyc.len() == 1 {
            format!("{} is rdfs:subClassOf itself (a cycle)", cyc[0])
        } else {
            format!(
                "classes {{{}}} are mutually rdfs:subClassOf (a cycle)",
                cyc.join(", ")
            )
        };
        out.push(Inconsistency {
            kind: "subclass-cycle",
            detail,
        });
    }

    if !disjoint_pairs.is_empty() {
        // Upward adjacency: subClassOf parents + bidirectional equivalence.
        let mut adj: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for n in class_hierarchy {
            let e = adj.entry(n.class.as_str()).or_default();
            for p in &n.parents {
                e.push(p.as_str());
            }
        }
        for (a, b) in equivalent_pairs {
            adj.entry(a.as_str()).or_default().push(b.as_str());
            adj.entry(b.as_str()).or_default().push(a.as_str());
        }

        // Candidate focus classes: every class named anywhere in the schema.
        let mut focuses: BTreeSet<&str> =
            class_hierarchy.iter().map(|n| n.class.as_str()).collect();
        for (a, b) in disjoint_pairs.iter().chain(equivalent_pairs) {
            focuses.insert(a.as_str());
            focuses.insert(b.as_str());
        }

        let mut seen: BTreeSet<&str> = BTreeSet::new();
        for &c in &focuses {
            // reach(c) = {c} ∪ ancestors (capped BFS over `adj`).
            let mut reach: BTreeSet<&str> = BTreeSet::new();
            let mut q: VecDeque<&str> = VecDeque::new();
            reach.insert(c);
            q.push_back(c);
            while let Some(x) = q.pop_front() {
                if reach.len() > MAX_REACH {
                    break;
                }
                if let Some(ns) = adj.get(x) {
                    for &p in ns {
                        if reach.insert(p) {
                            q.push_back(p);
                        }
                    }
                }
            }
            for (x, y) in disjoint_pairs {
                if reach.contains(x.as_str()) && reach.contains(y.as_str()) && seen.insert(c) {
                    out.push(Inconsistency {
                        kind: "unsatisfiable-class",
                        detail: format!(
                            "{c} is a subclass of both {x} and {y}, which are \
                             owl:disjointWith — no individual can be a {c}"
                        ),
                    });
                    break;
                }
            }
        }
    }

    out.sort_by(|a, b| (a.kind, &a.detail).cmp(&(b.kind, &b.detail)));
    out
}

/// **Dictionary-free Tier-0 coherence read.** Fetch only the header and the
/// pyramid-meta range (2 small range reads) and run [`schema_coherence`] over the
/// schema pyramid — never touching the **dictionary** (which a literal-heavy file
/// makes large) or the triple index. `Ok(None)` if the file ships no pyramid.
///
/// This is what makes the Tier-0 check cheap on big graphs: the schema pyramid
/// carries its own class-string table, so coherence needs none of the dictionary.
pub fn read_schema_coherence_ranged<R: RangeReader>(
    reader: &R,
) -> Result<Option<Vec<crate::reason::Inconsistency>>, FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    let header = Header::from_bytes(&head)?;
    // The SCHEMA section (kind 9) first: one range, and no pyramid needed.
    if let Some(s) = read_schema_with_header(reader, &header) {
        return Ok(Some(schema_coherence(
            &s.class_hierarchy,
            &s.subclass_cycles,
            &s.disjoint_pairs,
            &s.equivalent_pairs,
        )));
    }
    if header.pyramid_meta_len == 0 {
        return Ok(None);
    }
    // Fast path: the header records the trailing schema block's length, so read ONLY
    // that block (at the end of pyramid-meta) — never the community summary, the
    // dictionary, or the index. This is what makes Tier-0 flat at any graph size.
    if header.schema_meta_len > 0 && (header.schema_meta_len as u64) <= header.pyramid_meta_len {
        let off =
            header.pyramid_meta_offset + header.pyramid_meta_len - header.schema_meta_len as u64;
        let block = reader.read_at(off, header.schema_meta_len as u64)?;
        let (hierarchy, cycles, disjoint, equivalent) = crate::meta::decode_schema_block(&block)
            .map_err(|_| FileError::Container("malformed schema block"))?;
        return Ok(Some(schema_coherence(
            &hierarchy,
            &cycles,
            &disjoint,
            &equivalent,
        )));
    }
    // Fallback (pre-v0.2.1 files with no header field): decode the whole pyramid-meta.
    let mb = if crate::v06::reads(header.version) {
        crate::v06::open::read_pyramid(reader)?.unwrap_or_default()
    } else {
        reader.read_at(header.pyramid_meta_offset, header.pyramid_meta_len)?
    };
    let meta =
        PyramidMeta::decode(&mb).map_err(|_| FileError::Container("malformed pyramid meta"))?;
    Ok(Some(schema_coherence(
        &meta.class_hierarchy,
        &meta.subclass_cycles,
        &meta.disjoint_pairs,
        &meta.equivalent_pairs,
    )))
}

/// The **schema summary** (per-class histogram + class relations at the finest
/// level) read over a [`RangeReader`] from the schema pyramid alone — the
/// index-free, range-readable source for a Schema view of a remote graph. Returns
/// `(classes, relations)` with `classes = [(class_iri, count)]` and `relations =
/// [(s_class, predicate, o_class, count)]`; `None` when the file has no schema
/// pyramid. Like [`read_schema_coherence_ranged`], it reads only the trailing
/// schema block, so it stays flat at any graph size.
#[allow(clippy::type_complexity)]
pub fn read_schema_summary_ranged<R: RangeReader>(
    reader: &R,
) -> Result<Option<(Vec<(String, u64)>, Vec<(String, String, String, u64)>)>, FileError> {
    let head = reader.read_at(0, HEADER_LEN as u64)?;
    let header = Header::from_bytes(&head)?;
    // The SCHEMA section (kind 9) first: one range, and no pyramid needed.
    let meta = if let Some(s) = read_schema_with_header(reader, &header) {
        PyramidMeta::new(0, Vec::new(), &[]).with_schema(
            Vec::new(),
            s.level_rollups,
            s.level_links,
            Vec::new(),
            Vec::new(),
            Vec::new(),
            Vec::new(),
        )
    } else {
        if header.pyramid_meta_len == 0 {
            return Ok(None);
        }
        if header.schema_meta_len > 0 && (header.schema_meta_len as u64) <= header.pyramid_meta_len
        {
            let off = header.pyramid_meta_offset + header.pyramid_meta_len
                - header.schema_meta_len as u64;
            let block = reader.read_at(off, header.schema_meta_len as u64)?;
            let summary = crate::meta::decode_schema_block_summary(&block)
                .map_err(|_| FileError::Container("malformed schema block"))?;
            return Ok(Some(summary));
        }
        // Fallback (pre-v0.2.1 files): decode the whole pyramid-meta, pull finest levels.
        let mb = if crate::v06::reads(header.version) {
            crate::v06::open::read_pyramid(reader)?.unwrap_or_default()
        } else {
            reader.read_at(header.pyramid_meta_offset, header.pyramid_meta_len)?
        };
        PyramidMeta::decode(&mb).map_err(|_| FileError::Container("malformed pyramid meta"))?
    };
    if meta.level_rollups.is_empty() && meta.level_links.is_empty() {
        return Ok(None);
    }
    let classes = meta
        .level_rollups
        .iter()
        .max_by_key(|r| r.depth)
        .map(|r| r.classes.clone())
        .unwrap_or_default();
    let relations = meta
        .level_links
        .iter()
        .max_by_key(|l| l.depth)
        .map(|l| {
            l.links
                .iter()
                .map(|c| {
                    (
                        c.s_class.clone(),
                        c.predicate.clone(),
                        c.o_class.clone(),
                        c.count,
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(Some((classes, relations)))
}

/// Every dictionary section's chunk **routing keys**, exactly as stored, from a
/// finished file image. Test-only: it exists so a test in another module of
/// this crate (`extbuild`) can assert on the directory the writers produce
/// without any of this becoming public surface.
#[cfg(test)]
pub(crate) fn dict_chunk_keys_for_test(image: &[u8]) -> Vec<Vec<Vec<u8>>> {
    if crate::v06::open::is_v06(image) {
        // 0x06: the routing keys sit in the leaf directories of the dictionary.
        use crate::v06::{decode_chunk_leaf, decode_dict_root, kind, open, tag};
        let r = crate::reader::SliceReader::new(image);
        let (h, root) = open::read_front(&r).unwrap();
        let roots = decode_dict_root(root.unit(tag::DICT).unwrap(), h.version).unwrap();
        let leaves = open::read_section(&r, &h, &root, kind::DICT_LEAVES)
            .unwrap()
            .unwrap();
        return roots
            .iter()
            .map(|s| {
                s.leaves
                    .iter()
                    .flat_map(|(l, _, _, _)| {
                        let stored = &leaves[l.off as usize..(l.off + l.len) as usize];
                        let raw = decompress(h.internal_codec, stored).unwrap();
                        decode_chunk_leaf(&raw, l.n).unwrap()
                    })
                    .map(|c| c.key)
                    .collect()
            })
            .collect();
    }
    let header = Header::from_bytes(&image[..HEADER_LEN]).unwrap();
    let s = header.dictionary_offset as usize;
    let e = s + header.dictionary_len as usize;
    decode_container(&image[s..e], CODEC_NONE)
        .unwrap()
        .iter()
        .map(|payload| {
            let (_meta, entries) = parse_chunked_dict_dir(payload, payload.len() as u64).unwrap();
            entries.into_iter().map(|c| c.key).collect()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::{
        write_dataset_v05 as write_dataset,
        write_dataset_with_metadata_v05 as write_dataset_with_metadata,
        write_file_v05 as write_file,
    };
    use crate::dictionary::DictionaryBuilder;
    use crate::index::GraphIndexBuilder;

    /// The pure-Rust decode path (wasm, `--no-default-features`) reads a zstd
    /// frame back byte for byte. Guards the `ruzstd` API across upgrades.
    #[cfg(not(feature = "compression"))]
    #[test]
    fn ruzstd_decodes_a_zstd_frame() {
        let data: Vec<u8> = (0..50_000u32)
            .flat_map(|i| (i % 251).to_le_bytes())
            .collect();
        let frame = ruzstd::encoding::compress_to_vec(
            &data[..],
            ruzstd::encoding::CompressionLevel::Fastest,
        );
        assert!(frame.len() < data.len());
        assert_eq!(decompress(CODEC_ZSTD, &frame).unwrap(), data);
    }

    /// Bounded decompression: a frame whose header declares more than the
    /// bound is refused before decoding; one that states no size is decoded at
    /// most one byte past the bound; one that lies about its size fails; and
    /// the size a header states is read without decoding.
    #[cfg(feature = "compression")]
    #[test]
    fn decompression_is_bounded() {
        let data: Vec<u8> = (0..100_000u32).map(|i| (i % 251) as u8).collect();
        let sized = zstd::bulk::compress(&data, 3).unwrap();
        assert_eq!(zstd_frame_content_size(&sized), Some(100_000));
        assert_eq!(block_raw_len(CODEC_ZSTD, &sized, 1 << 20).unwrap(), 100_000);
        assert_eq!(
            decompress_bounded(CODEC_ZSTD, &sized, 100_000).unwrap(),
            data
        );
        assert!(decompress_bounded(CODEC_ZSTD, &sized, 99_999).is_err());
        // A streamed frame states no size: bounded by decoding.
        let stream = zstd::encode_all(&data[..], 3).unwrap();
        assert_eq!(zstd_frame_content_size(&stream), None);
        assert_eq!(
            block_raw_len(CODEC_ZSTD, &stream, 1 << 20).unwrap(),
            100_000
        );
        assert_eq!(
            decompress_bounded(CODEC_ZSTD, &stream, 100_000).unwrap(),
            data
        );
        assert!(decompress_bounded(CODEC_ZSTD, &stream, 50_000).is_err());
        // A header that under-states its content fails instead of growing.
        let mut liar = sized.clone();
        let fhd = liar[4];
        let fcs_at = 5 + usize::from(fhd & 0x20 == 0);
        liar[fcs_at] = liar[fcs_at].wrapping_sub(1);
        assert!(decompress_bounded(CODEC_ZSTD, &liar, 200_000).is_err());
        // Uncompressed blocks: the length is the size.
        assert!(decompress_bounded(CODEC_NONE, &data, 99_999).is_err());
        assert_eq!(
            decompress_bounded(CODEC_NONE, &data, 100_000).unwrap(),
            data
        );
        assert_eq!(zstd_frame_content_size(b"RETE"), None);
    }

    /// A three-permutation file must survive every opener — resident, ranged,
    /// ranged-lazy — and answer every pattern shape with the rows the
    /// six-permutation twin gives, including through a named graph's own
    /// container. The mask is a file-level fact, so getting it to the named
    /// graphs' decoder is a separate thing that can be forgotten.
    #[test]
    fn three_permutation_file_round_trips_every_open_path() {
        use crate::index::PermSet;
        use crate::reader::SliceReader;

        let build = |perms: PermSet| {
            let mut db = crate::DictionaryBuilder::new();
            let mut triples = Vec::new();
            for i in 0..60u32 {
                let (s, p, o) = (
                    format!("<http://ex/s{}>", i % 11),
                    format!("<http://ex/p{}>", i % 3),
                    format!("<http://ex/o{}>", i % 7),
                );
                db.observe(&s, &p, &o);
                triples.push((s, p, o));
            }
            let dict = db.build();
            let ids: Vec<(u32, u32, u32)> = triples
                .iter()
                .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
                .collect();
            let def = GraphIndexBuilder::from_triples(ids.clone())
                .with_tile_budget(96)
                .with_perms(perms)
                .build();
            let named = GraphIndexBuilder::from_triples(ids)
                .with_tile_budget(96)
                .with_perms(perms)
                .build();
            write_dataset(
                &dict,
                &def,
                &[("<http://ex/g>".to_string(), named)],
                true,
                &[],
                0,
            )
        };

        let six = build(PermSet::ALL);
        let three = build(PermSet::CORE);
        assert!(three.len() < six.len());
        assert_eq!(Header::from_bytes(&three).unwrap().perms, PermSet::CORE);
        assert_eq!(Header::from_bytes(&six).unwrap().perms, PermSet::ALL);

        let shapes: Vec<(Option<&str>, Option<&str>, Option<&str>)> = vec![
            (None, None, None),
            (Some("<http://ex/s3>"), None, None),
            (None, Some("<http://ex/p1>"), None),
            (None, None, Some("<http://ex/o5>")),
            (Some("<http://ex/s3>"), Some("<http://ex/p1>"), None),
            (Some("<http://ex/s3>"), None, Some("<http://ex/o5>")),
            (None, Some("<http://ex/p1>"), Some("<http://ex/o5>")),
            (
                Some("<http://ex/s3>"),
                Some("<http://ex/p1>"),
                Some("<http://ex/o5>"),
            ),
        ];

        for (image, tag) in [(&six, "six"), (&three, "three")] {
            let resident = Rete::open(image).unwrap();
            let leaked: &'static [u8] = Box::leak(image.clone().into_boxed_slice());
            let ranged = Rete::open_ranged(&SliceReader::new(leaked)).unwrap();
            let lazy =
                Rete::open_ranged_lazy_with(SliceReader::new(leaked), HEADER_LEN as u64).unwrap();
            for (s, p, o) in &shapes {
                let want: Vec<_> = {
                    let mut v = Rete::open(&six).unwrap().query(*s, *p, *o);
                    v.sort();
                    v
                };
                for (got, path) in [
                    (resident.query(*s, *p, *o), "resident"),
                    (ranged.query(*s, *p, *o), "ranged"),
                    (lazy.query(*s, *p, *o), "lazy"),
                ] {
                    let mut got = got;
                    got.sort();
                    assert_eq!(got, want, "{tag}/{path} disagreed on {:?}", (s, p, o));
                }
                // The named graph's container carries the same mask.
                let mut g = resident.query_in_graph(Some("<http://ex/g>"), *s, *p, *o);
                g.sort();
                assert_eq!(g, want, "{tag}/named disagreed on {:?}", (s, p, o));
            }
        }

        // And the single-pattern ROUTED read (the `query-url` path) locates its
        // section by container position, not by the format's fixed six-wide
        // slot — the one place the two indexes differ.
        let leaked: &'static [u8] = Box::leak(three.clone().into_boxed_slice());
        let reader = SliceReader::new(leaked);
        let routed = Rete::query_ranged(&reader, None, None, Some("<http://ex/o5>")).unwrap();
        let mut want = Rete::open(&six)
            .unwrap()
            .query(None, None, Some("<http://ex/o5>"));
        want.sort();
        let mut got = routed;
        got.sort();
        assert_eq!(got, want, "routed single-pattern read on a lean file");
    }

    #[test]
    fn read_coalesced_merges_within_gap_and_splits_beyond() {
        use crate::reader::{CountingReader, SliceReader};
        let bytes = vec![0u8; 4096];
        // Three 16-byte ranges: A..B gap = 32, B..C gap = 1024.
        let ranges = [
            ByteRange { offset: 0, len: 16 },
            ByteRange {
                offset: 48,
                len: 16,
            },
            ByteRange {
                offset: 1088,
                len: 16,
            },
        ];
        // Tight gap (16): nothing merges → one read per range.
        let r = CountingReader::new(SliceReader::new(&bytes));
        let out = read_coalesced(&r, &ranges, 16).unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(r.requests(), 3);
        // Gap 64 merges A+B (gap 32) but not C (gap 1024) → two reads.
        let r = CountingReader::new(SliceReader::new(&bytes));
        read_coalesced(&r, &ranges, 64).unwrap();
        assert_eq!(r.requests(), 2);
        // Gap 4096 merges all three into one read, over-fetching the gaps.
        let r = CountingReader::new(SliceReader::new(&bytes));
        read_coalesced(&r, &ranges, 4096).unwrap();
        assert_eq!(r.requests(), 1);
    }

    fn build_image() -> Vec<u8> {
        let triples = [
            ("Alice", "knows", "Bob"),
            ("Bob", "knows", "Carol"),
            ("Alice", "age", "30"),
        ];
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples {
            db.observe(s, p, o);
        }
        let dict = db.build();

        let mut ib = GraphIndexBuilder::new();
        for (s, p, o) in triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let index = ib.build();

        let (meta, levels) = build_pyramid_meta(&dict, &triples_ids(&dict), DEFAULT_TILE_BUDGET);
        write_file(&dict, &index, false, &meta, levels)
    }

    fn triples_ids(dict: &Dictionary) -> Vec<(u32, u32, u32)> {
        [
            ("Alice", "knows", "Bob"),
            ("Bob", "knows", "Carol"),
            ("Alice", "age", "30"),
        ]
        .iter()
        .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
        .collect()
    }

    #[test]
    fn file_round_trips_header_and_counts() {
        let bytes = build_image();
        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(rete.header().quad_count, 3);
        assert!(rete.header().term_count >= 5);
        let expected_codec = writer_codec();
        assert_eq!(rete.header().dict_codec, expected_codec);
        assert_eq!(rete.header().block_codec, expected_codec);
        assert_eq!(&bytes[bytes.len() - 4..], &MAGIC); // footer marker
    }

    /// A file whose index was built with a tiny tile budget (forcing many
    /// tiles per permutation) must round-trip through write/open and answer
    /// every query shape identically â€” through both the in-memory and the
    /// routed ranged read paths.
    #[test]
    fn multi_tile_file_round_trips_and_routes() {
        let triples: Vec<(String, String, String)> = (0..200)
            .map(|i| {
                (
                    format!("<http://ex/s/{i}>"),
                    format!("<http://ex/p/{}>", i % 5),
                    format!("<http://ex/o/{}>", i % 23),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(64);
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let index = ib.build();
        assert!(
            index.tile_sections()[0].len() > 3,
            "tiny budget must force many tiles"
        );
        let bytes = write_file(&dict, &index, false, &[], 0);

        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(rete.header().version, crate::header::LEGACY_FORMAT_VERSION);
        assert_eq!(rete.query(None, None, None).len(), 200);
        assert_eq!(rete.query(Some("<http://ex/s/7>"), None, None).len(), 1);
        assert_eq!(
            rete.query(None, Some("<http://ex/p/3>"), None).len(),
            40,
            "predicate extent spans tiles"
        );
        assert_eq!(
            rete.query(None, None, Some("<http://ex/o/22>")).len(),
            8 // 22, 45, 68, ... < 200
        );

        // Routed ranged read must agree (and only decompress matching tiles).
        use crate::reader::SliceReader;
        let reader = SliceReader::new(&bytes);
        let routed = Rete::query_ranged(&reader, Some("<http://ex/s/7>"), None, None).unwrap();
        assert_eq!(routed.len(), 1);
        let routed = Rete::query_ranged(&reader, None, Some("<http://ex/p/3>"), None).unwrap();
        assert_eq!(routed.len(), 40);
        let routed = Rete::query_ranged(&reader, None, None, Some("<http://ex/o/22>")).unwrap();
        assert_eq!(routed.len(), 8);
    }

    /// The tile-synopsis trailer round-trips through encode/parse, and each parsed
    /// synopsis is **exactly** the tile block's own b/c zone — so the directory
    /// can never prune a tile the tile itself would have matched.
    /// Section-internal byte offsets are u64: a directory whose tiles sit past
    /// 4 GiB must parse with exact offsets on EVERY platform. On wasm32 (32-bit
    /// usize) the old parse truncated a >4 GiB section length and rejected the
    /// tail ("dict chunk overruns section" on the first >4 GiB dictionary —
    /// crossref's 5.2 GB g.obj — the playground regression this guards).
    #[test]
    fn tile_directory_offsets_survive_past_4gib() {
        let mut dir = Vec::new();
        write_uvarint(&mut dir, 2); // two tiles
        write_uvarint(&mut dir, 5); // tile 1: Δmin_a
        write_uvarint(&mut dir, 0); //         span
        write_uvarint(&mut dir, 3 << 30); //   len = 3 GiB
        write_uvarint(&mut dir, 1); // tile 2: Δmin_a
        write_uvarint(&mut dir, 0);
        write_uvarint(&mut dir, 2 << 30); //   len = 2 GiB
        let total = dir.len() as u64 + (3u64 << 30) + (2u64 << 30) + 64;
        let entries = parse_tile_directory(&dir, total).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1].start, dir.len() as u64 + (3u64 << 30));
        assert!(
            entries[1].end > u32::MAX as u64,
            "tail tile sits past 4 GiB"
        );
        // a total smaller than the tiles must still reject the directory
        assert!(parse_tile_directory(&dir, 1 << 20).is_err());
    }

    #[test]
    fn tile_synopsis_trailer_round_trips() {
        let mut ib = GraphIndexBuilder::new().with_tile_budget(64);
        for i in 0..200u32 {
            ib.push((i, i % 7, i % 13));
        }
        let index = ib.build();
        let tile_count = index.tile_sections()[0].len();
        assert!(tile_count > 3, "tiny budget forces many tiles");

        let payload = encode_tiled_section(&index, 0, CODEC_NONE);
        let dir = parse_tile_directory(&payload, payload.len() as u64).unwrap();
        assert_eq!(dir.len(), tile_count);
        // The trailer sits past the last tile; the old directory parse stops there.
        let trailer_start = dir.iter().map(|e| e.end).max().unwrap();
        assert!(
            trailer_start < payload.len() as u64,
            "a trailer follows the tiles"
        );
        for e in &dir {
            assert!(
                e.end <= payload.len() as u64,
                "tiles still located within the payload"
            );
        }
        let syn = parse_tile_synopsis(&payload, trailer_start as usize, dir.len()).unwrap();
        for (e, (min_b, max_b, min_c, max_c)) in dir.iter().zip(syn) {
            let block = decompress(CODEC_NONE, &payload[e.start as usize..e.end as usize]).unwrap();
            let z = *crate::triples::TripleBlock::parse(&block).unwrap().zone();
            assert_eq!(
                (min_b, max_b, min_c, max_c),
                (z.min_b, z.max_b, z.min_c, z.max_c),
                "synopsis equals the tile's own zone"
            );
        }
    }

    /// End-to-end safety: a synopsis-carrying file, opened **lazily** (range
    /// reads), must return exactly the brute-force answer for every pattern shape
    /// — the synopsis prune may never drop a real match.
    #[test]
    fn tile_synopsis_lazy_matches_reference_every_shape() {
        use crate::reader::{CountingReader, SliceReader};
        let triples: Vec<(String, String, String)> = (0..200u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{i:04}>"),
                    format!("<http://ex/p/{}>", i % 7),
                    format!("<http://ex/o/{:04}>", i % 13),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(64);
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);

        let eager = Rete::open(&bytes).unwrap();
        assert!(
            eager.header().has_tile_synopsis(),
            "new files set the synopsis flag"
        );

        // `open_ranged_lazy` needs a `'static` reader; leak the image (the test
        // process exits straight after).
        let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
        let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
        let lazy = Rete::open_ranged_lazy_with(reader, HEADER_LEN as u64).unwrap();

        let brute = |s: Option<&str>, p: Option<&str>, o: Option<&str>| {
            let mut v: Vec<(String, String, String)> = triples
                .iter()
                .filter(|(a, b, c)| {
                    s.is_none_or(|x| x == a) && p.is_none_or(|x| x == b) && o.is_none_or(|x| x == c)
                })
                .cloned()
                .collect();
            v.sort();
            v
        };
        // Existing + absent terms in every position (and unbound) — 4×4×4 shapes.
        let sv = [
            None,
            Some("<http://ex/s/0007>"),
            Some("<http://ex/s/0130>"),
            Some("<http://ex/s/9999>"),
        ];
        let pv = [
            None,
            Some("<http://ex/p/3>"),
            Some("<http://ex/p/6>"),
            Some("<http://ex/p/999>"),
        ];
        let ov = [
            None,
            Some("<http://ex/o/0000>"),
            Some("<http://ex/o/0012>"),
            Some("<http://ex/o/9999>"),
        ];
        for &s in &sv {
            for &p in &pv {
                for &o in &ov {
                    let mut e = eager.query(s, p, o);
                    e.sort();
                    let mut l = lazy.query(s, p, o);
                    l.sort();
                    let r = brute(s, p, o);
                    assert_eq!(e, r, "eager {s:?} {p:?} {o:?}");
                    assert_eq!(l, r, "lazy {s:?} {p:?} {o:?} — synopsis over-pruned");
                }
            }
        }
        assert!(!lazy.index_incomplete(), "no lazy fetch failed");
    }

    /// Byte-0 / polyglot experiment: a real `.rete` embedded behind a large HTML
    /// shell (so byte 0 is `<`, not `RETE`) still opens and queries LAZILY through
    /// an `OffsetReader`, touching only the graph's bytes and never the shell.
    #[test]
    fn polyglot_offset_reads_lazily() {
        use crate::reader::{
            detect_polyglot_base, CountingReader, OffsetReader, SliceReader, POLYGLOT_DIGITS,
            POLYGLOT_MARKER,
        };

        // A real .rete image, hidden behind a 50 KB HTML shell that carries the
        // polyglot base-offset marker in its first bytes (a browser-ignored
        // comment). The .rete begins right after the shell.
        let image = build_image();
        let mut shell = Vec::new();
        shell.extend_from_slice(b"<!DOCTYPE html><html><head><!--");
        shell.extend_from_slice(POLYGLOT_MARKER);
        let digits_at = shell.len();
        shell.extend_from_slice(&[b'0'; POLYGLOT_DIGITS]); // patched below
        shell.extend_from_slice(b"--></head><body>a web page</body></html>\n");
        shell.resize(50_000, b' '); // >> the .rete, to prove the shell is untouched
        let base = shell.len() as u64;
        let digits = format!("{base:0width$}", width = POLYGLOT_DIGITS);
        shell[digits_at..digits_at + POLYGLOT_DIGITS].copy_from_slice(digits.as_bytes());

        let mut poly = shell;
        poly.extend_from_slice(&image);

        // byte 0 is a web page, not a .rete...
        assert_ne!(
            &poly[0..4],
            b"RETE",
            "polyglot must not start with the magic"
        );
        // ...but the marker in the first header window points at the embedded .rete.
        let detected = detect_polyglot_base(&poly[..crate::header::HEADER_LEN]).unwrap();
        assert_eq!(detected, base);

        // Open it LAZILY through the offset shim and query it.
        let leaked: &'static [u8] = Box::leak(poly.into_boxed_slice());
        let counting = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
        let lazy = Rete::open_ranged_lazy_with(
            OffsetReader::new(counting.clone(), detected),
            HEADER_LEN as u64,
        )
        .unwrap();

        // The polyglot must answer exactly like the plain .rete it embeds.
        let plain = Rete::open(&image).unwrap();
        let mut want = plain.query(None, None, None);
        want.sort();
        let mut got = lazy.query(None, None, None);
        got.sort();
        assert_eq!(
            got, want,
            "polyglot lazy query differs from the plain .rete"
        );
        assert!(!got.is_empty(), "expected some triples");
        assert!(!lazy.index_incomplete(), "a lazy fetch failed");

        // It was LAZY: it read fewer bytes than the HTML shell alone, i.e. it
        // never touched the prefix — only the embedded .rete's own bytes.
        let read = counting.bytes_read();
        eprintln!(
            "polyglot lazy read: HTML shell {base} B + .rete image {} B; \
             the query touched only {read} B (never the shell).",
            image.len()
        );
        assert!(
            read < base,
            "read {read} bytes; the HTML shell alone is {base} — the reader \
             touched the prefix instead of only the embedded .rete"
        );
    }

    /// Build a small file whose objects are string literals, **with** a text
    /// index, and return `(image, triples)`. Shared by the text-index tests.
    #[cfg(test)]
    fn build_text_indexed(triples: &[(String, String, String)]) -> Vec<u8> {
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(64);
        let mut id_triples: Vec<(u32, u32, u32)> = Vec::with_capacity(triples.len());
        for (s, p, o) in triples {
            let t = dict.encode(s, p, o).unwrap();
            ib.push(t);
            id_triples.push(t);
        }
        let index = ib.build();
        let text_index = compute_text_index(&dict, &id_triples);
        assert!(
            !text_index.is_empty(),
            "literals should produce a text index"
        );
        write_dataset_with_metadata(&dict, &index, &[], false, &[], 0, &[], &text_index)
    }

    /// A `--text-index` build round-trips: `text_search` returns exactly the
    /// subjects whose literals contain the queried word(s), with AND across words
    /// and token-prefix — matching a brute-force scan of the literals.
    #[test]
    fn text_index_eager_matches_brute_force() {
        let triples: Vec<(String, String, String)> = vec![
            (
                "<http://ex/s0>",
                "<http://ex/label>",
                "\"alpha glucose phosphate\"",
            ),
            ("<http://ex/s1>", "<http://ex/label>", "\"beta Glucose\""),
            ("<http://ex/s2>", "<http://ex/label>", "\"gamma fructose\""),
            (
                "<http://ex/s3>",
                "<http://ex/note>",
                "\"einstein relativity\"",
            ),
            (
                "<http://ex/s4>",
                "<http://ex/ref>",
                "<http://ex/not-a-literal>",
            ),
        ]
        .into_iter()
        .map(|(s, p, o)| (s.to_string(), p.to_string(), o.to_string()))
        .collect();
        let bytes = build_text_indexed(&triples);
        let rete = Rete::open(&bytes).unwrap();
        assert!(rete.has_text_index());

        // Brute-force reference: subjects whose literal objects contain all words.
        let brute = |words: &[&str]| -> Vec<String> {
            let mut v: Vec<String> = triples
                .iter()
                .filter(|(_, _, o)| {
                    crate::terms::is_literal(o)
                        && words.iter().all(|w| {
                            let wl = w.to_lowercase();
                            crate::terms::literal_lexical(o)
                                .unwrap()
                                .split(|c: char| !c.is_alphanumeric())
                                .any(|t| t.to_lowercase() == wl)
                        })
                })
                .map(|(s, _, _)| s.clone())
                .collect();
            v.sort();
            v.dedup();
            v
        };

        let mut got = rete.text_search(&["glucose"], None, 0);
        got.sort();
        assert_eq!(got, brute(&["glucose"]), "case-insensitive single word");

        // AND across two words: only s0 has both.
        let mut got = rete.text_search(&["glucose", "phosphate"], None, 0);
        got.sort();
        assert_eq!(got, brute(&["glucose", "phosphate"]));

        // A word nobody has → empty.
        assert!(rete.text_search(&["zzznope"], None, 0).is_empty());

        // Token-prefix: "ein…" matches "einstein".
        let got = rete.text_search(&[], Some("ein"), 0);
        assert_eq!(got, vec!["<http://ex/s3>".to_string()]);

        // No text index → empty, has_text_index() false.
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new();
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let plain = write_dataset(&dict, &ib.build(), &[], false, &[], 0);
        let plain_rete = Rete::open(&plain).unwrap();
        assert!(!plain_rete.has_text_index());
        assert!(plain_rete.text_search(&["glucose"], None, 0).is_empty());
    }

    /// The lazy/remote path returns the same subjects as the eager path **and**
    /// faults only the token table + the queried posting list — never the whole
    /// postings blob. A `CountingReader` proves the byte budget stays small.
    #[test]
    fn text_index_lazy_faults_only_queried_postings() {
        use crate::reader::{CountingReader, SliceReader};
        // Many subjects so the postings blob is large relative to one posting:
        // every subject carries "common", but only a few carry "rare".
        let mut triples: Vec<(String, String, String)> = (0..300u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{i:04}>"),
                    "<http://ex/label>".to_string(),
                    format!("\"common word number {i}\""),
                )
            })
            .collect();
        for i in [3u32, 77, 250] {
            triples.push((
                format!("<http://ex/s/{i:04}>"),
                "<http://ex/tag>".to_string(),
                "\"raretoken\"".to_string(),
            ));
        }
        let bytes = build_text_indexed(&triples);
        let eager = Rete::open(&bytes).unwrap();
        let mut want = eager.text_search(&["raretoken"], None, 0);
        want.sort();
        assert_eq!(want.len(), 3);

        let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
        let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
        let lazy = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
        // Bytes pulled by the open itself (dict dirs, index dirs, named graphs) —
        // the text index is deferred and not touched yet.
        let before = reader.bytes_read();
        let mut got = lazy.text_search(&["raretoken"], None, 0);
        got.sort();
        assert_eq!(got, want, "lazy search matches eager");
        let pulled = reader.bytes_read() - before;
        // The search faulted the token table + the one "raretoken" posting; it must
        // be far less than the whole text-index section (300 "common" postings).
        let ti_len = eager.header().text_index_len;
        assert!(
            pulled < ti_len,
            "search pulled {pulled} B but the section is {ti_len} B — faulted too much"
        );
        assert!(!lazy.index_incomplete());
    }

    /// `SearchView` answers exactly what a full open answers, having read
    /// strictly less: it skips the permutation tile directories and — the part
    /// that actually costs on a literal-heavy graph — the object-only
    /// dictionary's chunk directory.
    #[test]
    fn search_view_matches_full_open_for_far_fewer_bytes() {
        use crate::reader::{CountingReader, SliceReader};
        // Long object literals so the object-only dictionary (and its chunk
        // directory) dominates the file, as on a graph that stores abstracts.
        let filler = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(20);
        let mut triples: Vec<(String, String, String)> = (0..300u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{i:04}>"),
                    "<http://ex/abstract>".to_string(),
                    format!("\"{filler} number {i}\""),
                )
            })
            .collect();
        for i in [3u32, 77, 250] {
            triples.push((
                format!("<http://ex/s/{i:04}>"),
                "<http://ex/tag>".to_string(),
                "\"raretoken\"".to_string(),
            ));
        }
        let bytes = build_text_indexed(&triples);
        let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());

        let full_reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
        let full = Rete::open_ranged_lazy_with(full_reader.clone(), HEADER_LEN as u64).unwrap();
        let mut want = full.text_search(&["raretoken"], None, 0);
        want.sort();
        assert_eq!(want.len(), 3);

        let search_reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
        let view = SearchView::open_ranged_with(search_reader.clone(), HEADER_LEN as u64).unwrap();
        assert!(view.has_text_index());
        let mut got = view.text_search(&["raretoken"], None, 0);
        got.sort();
        assert_eq!(got, want, "search view matches the full open");
        assert!(
            search_reader.bytes_read() < full_reader.bytes_read(),
            "search read {} B, full open read {} B — the narrow open bought nothing",
            search_reader.bytes_read(),
            full_reader.bytes_read()
        );

        // A file without a text index says so from the header alone, and the
        // label-prefix mode still works through the same view.
        let mut prefix_hits = view.prefix_search("", 5);
        prefix_hits.sort();
        assert!(!prefix_hits.is_empty() || !view.has_pyramid());
    }

    /// Nothing records a dictionary chunk directory's byte length, so a ranged
    /// open probes for it. That probe must cost about ONE directory, not several
    /// — it used to re-read the whole prefix on every round, so the sum was
    /// ~2x the last (already over-sized) read: 537 MB of range reads to fetch
    /// epfl-infoscience's 234 MB object-only directory. Here the same probe runs
    /// against a file whose object literals are long enough that its directory
    /// is well past the 8 KiB header prefix, and must (a) stay inside the
    /// append-only bound of 2x the directory and (b) beat what the old
    /// re-reading loop would have spent.
    #[test]
    fn dict_chunk_directory_probe_costs_about_one_directory() {
        use crate::reader::{CountingReader, SliceReader};
        // Long literals that share a 3 KiB prefix with their neighbour, each
        // ending in a 1 KiB tail of its own: the WKT-polygon / JSON-blob shape
        // (#198's weak case). The directory stores the SHORTEST SEPARATOR per
        // chunk, and a separator has to reproduce the whole shared prefix — so
        // these keys are still ~3 KiB and the directory still runs well past
        // the 8 KiB header prefix, which is what gives the probe something to
        // measure.
        //
        // This fixture used to put the varying bytes FIRST (`"{i:04} xxxx…"`).
        // That shape is the one separators annihilate: its keys collapse to ~4
        // bytes, the whole directory to 192 B, it fits the header prefix, and
        // the probe never runs — the assertion below then fails naming itself.
        // Keep the shared prefix.
        let head = "x".repeat(3000);
        let triples: Vec<(String, String, String)> = (0..2000u32)
            .map(|i| {
                let tail = char::from(b'a' + (i % 26) as u8).to_string().repeat(1000);
                (
                    format!("<http://ex/s/{i:04}>"),
                    "<http://ex/abstract>".to_string(),
                    format!("\"{head}{i:04}{tail}\""),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new();
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);

        let reader = CountingReader::new(SliceReader::new(&bytes));
        let header = Header::from_bytes(&reader.read_at(0, HEADER_LEN as u64).unwrap()).unwrap();
        // Section 2 is object-only: the one carrying the long literals.
        let section = locate_container_section_ranged(
            &reader,
            header.dictionary_offset,
            header.dictionary_len,
            2,
            4,
        )
        .unwrap();

        let before = reader.bytes_read();
        let (_meta, entries) = read_dict_dir_ranged(&reader, section).unwrap();
        let spent = reader.bytes_read() - before;

        // The first chunk body starts where the directory ends.
        let dir_end = entries[0].start;
        let head = reader.read_at(section.offset, 64).unwrap();
        let (header_len, n0) = read_uvarint(&head).unwrap();
        let dir_start = n0 as u64 + header_len;
        let dir_len = dir_end - dir_start;
        let dir_total = section.len - dir_start;
        assert!(
            dir_start + dir_len > 8192,
            "directory fits the header prefix ({dir_len} B) — the probe never runs"
        );

        // What the previous loop spent: every round re-read from the start.
        let mut old = 0u64;
        let mut p = 4096u64.min(dir_total).max(1);
        loop {
            let got = p.min(dir_total);
            old += got;
            if got >= dir_len || p >= dir_total {
                break;
            }
            p = p.saturating_mul(2).min(dir_total);
        }
        assert!(
            spent <= dir_len * 2,
            "probe read {spent} B for a {dir_len} B directory — past the append-only bound"
        );
        assert!(
            spent < old,
            "probe read {spent} B; the re-reading loop it replaced spent {old} B"
        );
    }

    // ---------------------------------------------------------------------
    // Separator routing keys (#198 option (d))
    // ---------------------------------------------------------------------

    /// A verbatim-keyed twin of a chunked dictionary section: same header, same
    /// chunking, byte-identical compressed bodies — only every directory key
    /// replaced by the chunk's actual first term. That is exactly what
    /// `encode_chunked_dict_section` wrote before separator keys, so it is the
    /// control for every comparison below (and for the proptest).
    fn verbatim_keyed_twin(payload: &[u8], codec: u8) -> Vec<u8> {
        let (_meta, entries) = parse_chunked_dict_dir(payload, payload.len() as u64).unwrap();
        let (header_len, n0) = read_uvarint(payload).unwrap();
        let mut out = Vec::new();
        write_uvarint(&mut out, header_len);
        out.extend_from_slice(&payload[n0..n0 + header_len as usize]);
        write_uvarint(&mut out, entries.len() as u64);
        let mut prev_run = 0usize;
        for e in &entries {
            let body = decompress(codec, &payload[e.start as usize..e.end as usize]).unwrap();
            let first = crate::dict::run_first_term(&body, 0).unwrap();
            write_uvarint(&mut out, (e.first_run - prev_run) as u64);
            write_uvarint(&mut out, first.len() as u64);
            out.extend_from_slice(&first);
            write_uvarint(&mut out, e.end - e.start);
            prev_run = e.first_run;
        }
        for e in &entries {
            out.extend_from_slice(&payload[e.start as usize..e.end as usize]);
        }
        out
    }

    /// Each chunk's (first term, last term), decoded from the bodies.
    fn chunk_bounds_of(payload: &[u8], codec: u8) -> Vec<(Vec<u8>, Vec<u8>)> {
        let (_meta, entries) = parse_chunked_dict_dir(payload, payload.len() as u64).unwrap();
        entries
            .iter()
            .map(|e| {
                let body = decompress(codec, &payload[e.start as usize..e.end as usize]).unwrap();
                (
                    crate::dict::run_first_term(&body, 0).unwrap(),
                    crate::dict::run_last_term(&body, 0, body.len()).unwrap(),
                )
            })
            .collect()
    }

    /// A term set built to hit every shape the corpus has: plain IRIs, literals
    /// sharing a long prefix with their neighbour (separators are LONG there —
    /// the WKT/`ohm-full` weak case), literals that diverge in their first bytes
    /// (separators are tiny — the `epfl-infoscience` case), literals larger than
    /// `DICT_CHUNK_BUDGET` on their own, and multibyte UTF-8.
    fn adversarial_terms() -> Vec<String> {
        let mut terms: Vec<String> = Vec::new();
        for i in 0..6_000 {
            terms.push(format!("<http://example.org/work/{i:06}>"));
        }
        let shared = "X".repeat(900);
        for i in 0..4_000 {
            terms.push(format!("\"{shared}-{i:05}-tail\""));
        }
        let deep = "Y".repeat(3_000); // shared prefix far past any short key
        for i in 0..120 {
            terms.push(format!("\"{deep}{i:03}\""));
        }
        for i in 0..6 {
            // one literal larger than the 64 KiB budget: a chunk of one run
            terms.push(format!("\"BIG-{i:02}-{}\"", "Z".repeat(90_000)));
        }
        for i in 0..800 {
            terms.push(format!(
                "\"h\u{e9}llo-{}-\u{1F600}{i:04}\"",
                "\u{e9}".repeat(40)
            ));
        }
        for i in 0..2_000 {
            terms.push(format!("\"{i:05}-{}\"", "T".repeat(1_800)));
        }
        terms.sort();
        terms.dedup();
        terms
    }

    fn chunked_section_of(terms: &[String]) -> Vec<u8> {
        let mut b = crate::dict::DictSectionBuilder::new().with_restart_interval(16);
        for t in terms {
            b.push(t.clone());
        }
        b.build()
    }

    /// The invariant, asserted against the real chunk contents: the stored key
    /// of chunk `i` is strictly above chunk `i-1`'s LAST term and at most chunk
    /// `i`'s own first term, chunk 0's key is empty, and the keys ascend — the
    /// three facts `ChunkedSection::id`'s `partition_point` relies on.
    ///
    /// Plus the anti-regression the rename exists for: on a section like this
    /// the key must NOT be the first term. A writer that quietly went back to
    /// storing terms would pass every other test in this file — dumps and
    /// `term(id)` route by `first_run` and never read the key.
    #[test]
    fn chunk_directory_keys_are_separators_not_terms() {
        let terms = adversarial_terms();
        let raw = chunked_section_of(&terms);
        let payload = encode_chunked_dict_section(&raw, CODEC_NONE);
        let (_meta, entries) = parse_chunked_dict_dir(&payload, payload.len() as u64).unwrap();
        let bounds = chunk_bounds_of(&payload, CODEC_NONE);
        assert!(
            entries.len() > 20,
            "need a many-chunk section, got {}",
            entries.len()
        );

        assert!(entries[0].key.is_empty(), "chunk 0 needs no separator");
        let mut key_bytes = 0usize;
        let mut term_bytes = 0usize;
        let mut differ = 0usize;
        for (i, e) in entries.iter().enumerate() {
            key_bytes += e.key.len();
            term_bytes += bounds[i].0.len();
            if e.key != bounds[i].0 {
                differ += 1;
            }
            assert!(
                e.key <= bounds[i].0,
                "chunk {i}: key must be <= its own first term"
            );
            if i > 0 {
                assert!(
                    e.key.as_slice() > bounds[i - 1].1.as_slice(),
                    "chunk {i}: key must be > the previous chunk's last term"
                );
                assert!(
                    e.key > entries[i - 1].key,
                    "chunk {i}: keys must ascend for partition_point"
                );
                // shortest: one byte past the divergence from the predecessor
                assert_eq!(
                    e.key,
                    crate::dict::shortest_separator(&bounds[i - 1].1, &bounds[i].0),
                    "chunk {i}: key is not the SHORTEST separator"
                );
            }
        }
        assert!(
            differ > 0,
            "every key equalled its first term — the writer stores terms again"
        );
        assert!(
            key_bytes * 4 < term_bytes,
            "separators bought almost nothing: {key_bytes} B vs {term_bytes} B of first terms"
        );
        eprintln!(
            "chunks={} first-term keys={term_bytes} B  separator keys={key_bytes} B ({:.1}x)",
            entries.len(),
            term_bytes as f64 / key_bytes.max(1) as f64
        );
    }

    /// A separator-keyed section answers **identically** to the verbatim-keyed
    /// one built over the same bodies, under the same unmodified reader: every
    /// id, every term, and every boundary probe — the first and last term of
    /// each chunk, one byte either side of each, strings that fall strictly
    /// *between* two chunks, truncations, the empty string, and probes below
    /// and above the whole section.
    ///
    /// Probing `id(term)` is the entire point. A broken key (a truncation, a
    /// hash) leaves `term(id)`, `dump` and `export` byte-perfect — they route by
    /// `first_run` — and only lookups lie.
    #[test]
    fn separator_keys_route_identically_to_verbatim_first_terms() {
        let terms = adversarial_terms();
        let raw = chunked_section_of(&terms);
        let sep_payload = encode_chunked_dict_section(&raw, CODEC_NONE);
        let ver_payload = verbatim_keyed_twin(&sep_payload, CODEC_NONE);

        // Same chunking, byte-identical bodies — only the keys differ.
        let (_ms, es) = parse_chunked_dict_dir(&sep_payload, sep_payload.len() as u64).unwrap();
        let (_mv, ev) = parse_chunked_dict_dir(&ver_payload, ver_payload.len() as u64).unwrap();
        assert_eq!(es.len(), ev.len());
        for (a, b) in es.iter().zip(ev.iter()) {
            assert_eq!(a.first_run, b.first_run);
            assert_eq!(
                &sep_payload[a.start as usize..a.end as usize],
                &ver_payload[b.start as usize..b.end as usize],
                "chunk bodies must be identical"
            );
        }
        assert!(
            sep_payload.len() < ver_payload.len(),
            "separator payload is not smaller"
        );

        let sec_s = decode_chunked_dict_section(
            &sep_payload,
            CODEC_NONE,
            crate::chunk_cache::ChunkCache::unlimited_arc(),
            0,
        )
        .unwrap();
        let sec_v = decode_chunked_dict_section(
            &ver_payload,
            CODEC_NONE,
            crate::chunk_cache::ChunkCache::unlimited_arc(),
            0,
        )
        .unwrap();

        // 1. every present term → the same, correct id
        for (i, t) in terms.iter().enumerate() {
            let want = Some(i as u32 + 1);
            assert_eq!(sec_v.id(t), want, "verbatim id() lost a term");
            assert_eq!(sec_s.id(t), want, "separator id() lost a term");
        }
        // 2. every id → the same term
        for i in 0..terms.len() as u32 {
            assert_eq!(sec_s.term(i + 1), sec_v.term(i + 1));
            assert_eq!(
                sec_s.term(i + 1).as_deref(),
                Some(terms[i as usize].as_str())
            );
        }
        // 3. boundary probes, from the real chunk bounds
        let bounds = chunk_bounds_of(&sep_payload, CODEC_NONE);
        let mut probes: Vec<String> = Vec::new();
        let push = |bytes: &[u8], probes: &mut Vec<String>| {
            if let Ok(s) = std::str::from_utf8(bytes) {
                probes.push(s.to_string());
            }
        };
        for (first, last) in &bounds {
            for base in [first, last] {
                push(base, &mut probes); // present
                let mut after = base.clone();
                after.push(0x01); // immediately after — between chunks when base = last
                push(&after, &mut probes);
                let mut far = base.clone();
                far.push(b'~');
                push(&far, &mut probes);
                if !base.is_empty() {
                    push(&base[..base.len() - 1], &mut probes); // truncated
                    let mut down = base.clone();
                    *down.last_mut().unwrap() = down.last().unwrap().wrapping_sub(1);
                    push(&down, &mut probes);
                    let mut up = base.clone();
                    *up.last_mut().unwrap() = up.last().unwrap().wrapping_add(1);
                    push(&up, &mut probes);
                }
            }
        }
        // 4. the stored separators themselves, and the ends of the world
        for e in &es {
            push(&e.key, &mut probes);
            let mut plus = e.key.clone();
            plus.push(0);
            push(&plus, &mut probes);
        }
        probes.push(String::new()); // the empty key, i.e. chunk 0's
        probes.push("\u{1}".to_string()); // below every term
        probes.push("\u{10FFFF}\u{10FFFF}".to_string()); // above every term
        probes.push(terms.first().unwrap().clone());
        probes.push(terms.last().unwrap().clone());

        let mut hits = 0usize;
        for p in &probes {
            let (a, b) = (sec_v.id(p), sec_s.id(p));
            assert_eq!(
                a,
                b,
                "probe diverged: {:?}",
                p.get(..p.len().min(48)).unwrap_or(p.as_str())
            );
            hits += usize::from(a.is_some());
        }
        assert!(
            probes.len() > 500 && hits > 50,
            "probe set is too thin: {} probes, {hits} of them present",
            probes.len()
        );
        eprintln!(
            "{} boundary probes, {hits} present, all identical",
            probes.len()
        );
    }

    /// The same claim as a **property**: for arbitrary term sets and arbitrary
    /// probes, a separator-keyed section and the verbatim-keyed twin built from
    /// the same input are indistinguishable through the reader. The fixed test
    /// above picks the shapes I thought of; this one shrinks a counterexample
    /// out of the ones I did not.
    mod separator_props {
        use super::*;
        use proptest::prelude::*;

        /// Sorted, deduplicated term sets mixing the three shapes that decide a
        /// separator's length: short IRIs, literals whose payload comes BEFORE
        /// the discriminating bytes (long shared prefixes ⇒ long separators),
        /// and literals that diverge immediately (⇒ one-byte separators). Sizes
        /// straddle `DICT_CHUNK_BUDGET`, so single- and many-chunk sections both
        /// occur.
        fn term_set() -> impl Strategy<Value = Vec<String>> {
            prop::collection::vec(("[a-c]{1,6}", 0u8..3, 300usize..1200), 60..250).prop_map(
                |specs| {
                    let mut terms: Vec<String> = specs
                        .into_iter()
                        .enumerate()
                        .map(|(i, (core, kind, pad))| {
                            let block = "z".repeat(pad);
                            match kind {
                                0 => format!("<http://ex/{core}/{i:05}>"),
                                1 => format!("\"{block}{core}{i:05}\""),
                                _ => format!("\"{core}{i:05}{block}\""),
                            }
                        })
                        .collect();
                    terms.sort();
                    terms.dedup();
                    terms
                },
            )
        }

        proptest! {
            #[test]
            fn prop_separator_keyed_section_answers_like_verbatim(
                terms in term_set(),
                extra in prop::collection::vec(any::<String>(), 0..8),
            ) {
                let raw = chunked_section_of(&terms);
                let sep = encode_chunked_dict_section(&raw, CODEC_NONE);
                let ver = verbatim_keyed_twin(&sep, CODEC_NONE);
                prop_assert!(sep.len() <= ver.len());

                // The separator invariant, against the real chunk contents.
                let (_m, es) = parse_chunked_dict_dir(&sep, sep.len() as u64).unwrap();
                let bounds = chunk_bounds_of(&sep, CODEC_NONE);
                prop_assert!(es[0].key.is_empty());
                for i in 1..es.len() {
                    prop_assert!(es[i].key.as_slice() > bounds[i - 1].1.as_slice());
                    prop_assert!(es[i].key <= bounds[i].0);
                    prop_assert!(es[i].key > es[i - 1].key);
                }

                let sec_s = decode_chunked_dict_section(
                    &sep,
                    CODEC_NONE,
                    crate::chunk_cache::ChunkCache::unlimited_arc(),
                    0,
                )
                .unwrap();
                let sec_v = decode_chunked_dict_section(
                    &ver,
                    CODEC_NONE,
                    crate::chunk_cache::ChunkCache::unlimited_arc(),
                    0,
                )
                .unwrap();

                for (i, t) in terms.iter().enumerate() {
                    prop_assert_eq!(sec_s.id(t), Some(i as u32 + 1));
                    prop_assert_eq!(sec_v.id(t), Some(i as u32 + 1));
                    prop_assert_eq!(sec_s.term(i as u32 + 1), sec_v.term(i as u32 + 1));
                }

                // Probes: arbitrary strings, plus mutations of every boundary.
                let mut probes: Vec<String> = extra;
                probes.push(String::new());
                for (first, last) in &bounds {
                    for base in [first, last] {
                        if let Ok(s) = std::str::from_utf8(base) {
                            probes.push(s.to_string());
                            probes.push(format!("{s}\u{1}"));
                            probes.push(s[..s.len() - s.chars().next_back()
                                .map(char::len_utf8).unwrap_or(0)].to_string());
                        }
                    }
                }
                for e in &es {
                    if let Ok(s) = std::str::from_utf8(&e.key) {
                        probes.push(s.to_string());
                    }
                }
                for p in &probes {
                    prop_assert_eq!(sec_s.id(p), sec_v.id(p), "probe diverged: {:?}", p);
                }
            }
        }
    }

    /// The same property for a SPARQL-ordered section (format `0x08`): terms of
    /// every group (IRIs that are prefixes of each other, blank nodes, text
    /// literals with spaces, tags and escapes, typed literals), big enough to
    /// make several chunks. Every separator lies between its neighbours **in
    /// that order**, every term is found at its rank, and arbitrary and
    /// mutated probes are found exactly when a linear search finds them.
    mod sparql_order_props {
        use super::*;
        use crate::term_order::TermOrder;
        use proptest::prelude::*;

        fn term_set() -> impl Strategy<Value = Vec<String>> {
            prop::collection::vec(("[a-c]{1,5}", 0u8..7, 200usize..900), 60..220).prop_map(
                |specs| {
                    let mut terms: Vec<String> = specs
                        .into_iter()
                        .enumerate()
                        .map(|(i, (core, kind, pad))| {
                            let block = "z".repeat(pad);
                            match kind {
                                // an IRI and its extension: Ng8 / Ng8130_provenance
                                0 => format!("<http://ex/{core}/{}>", i % 40),
                                1 => format!("<http://ex/{core}/{}{block}_provenance>", i % 40),
                                2 => format!("_:{core}{i}"),
                                3 => format!("\"{block} {core}{i:04}\""),
                                4 => format!("\"{core}{i:04}\"@{}", ["en", "EN", "fr"][i % 3]),
                                5 => format!("\"{core}\\\"{i:04}{block}\""),
                                _ => format!("\"{core}{i}\"^^<http://ex/dt>"),
                            }
                        })
                        .collect();
                    terms.sort_by(|a, b| TermOrder::Sparql.cmp_str(a, b));
                    terms.dedup();
                    terms
                },
            )
        }

        fn section_of(terms: &[String]) -> Vec<u8> {
            let mut b = crate::dict::DictSectionBuilder::new()
                .with_restart_interval(16)
                .with_order(TermOrder::Sparql);
            for t in terms {
                b.push(t.clone());
            }
            b.build()
        }

        proptest! {
            #[test]
            fn prop_a_sparql_ordered_section_routes_and_finds(
                terms in term_set(),
                extra in prop::collection::vec(any::<String>(), 0..8),
            ) {
                let raw = section_of(&terms);
                let payload = encode_chunked_dict_section_ordered(&raw, CODEC_NONE, TermOrder::Sparql);
                let (_m, es) = parse_chunked_dict_dir(&payload, payload.len() as u64).unwrap();
                let bounds = chunk_bounds_of(&payload, CODEC_NONE);
                let o = TermOrder::Sparql;
                prop_assert!(es[0].key.is_empty());
                for i in 1..es.len() {
                    prop_assert!(o.cmp(&bounds[i - 1].1, &es[i].key) == std::cmp::Ordering::Less);
                    prop_assert!(o.cmp(&es[i].key, &bounds[i].0) != std::cmp::Ordering::Greater);
                    prop_assert!(o.cmp(&es[i - 1].key, &es[i].key) == std::cmp::Ordering::Less);
                }
                let sec = decode_chunked_dict_section(
                    &payload,
                    CODEC_NONE,
                    crate::chunk_cache::ChunkCache::unlimited_arc(),
                    0,
                )
                .unwrap()
                .with_order(o);
                for (i, t) in terms.iter().enumerate() {
                    prop_assert_eq!(sec.id(t), Some(i as u32 + 1));
                    prop_assert_eq!(sec.term(i as u32 + 1), Some(t.clone()));
                }
                // the counts of the groups are the terms'
                let mut counts = crate::term_order::GroupCounts::default();
                terms.iter().for_each(|t| counts.add(t.as_bytes()));
                prop_assert_eq!(sec.groups(), Some(counts));
                let mut probes: Vec<String> = extra;
                probes.push(String::new());
                for (first, last) in &bounds {
                    for base in [first, last] {
                        if let Ok(s) = std::str::from_utf8(base) {
                            probes.push(s.to_string());
                            probes.push(format!("{s}\u{1}"));
                        }
                    }
                }
                for p in &probes {
                    let want = terms.iter().position(|t| t == p).map(|i| i as u32 + 1);
                    prop_assert_eq!(sec.id(p), want, "probe: {:?}", p);
                    // the rank is the number of terms below the probe
                    let below = terms
                        .iter()
                        .filter(|t| o.cmp_str(t, p) == std::cmp::Ordering::Less)
                        .count() as u32;
                    prop_assert_eq!(sec.rank(p), Some(below), "rank of {:?}", p);
                }
            }
        }
    }

    /// The TEXT_INDEX section is inside the content hash: a freshly built
    /// text-indexed file must pass `verify()`, and flipping a byte inside the
    /// section must break it. (Regression: `verify()` once rebuilt the hash
    /// without the text index, so every `--text-index` file failed as corrupt.)
    #[test]
    fn text_index_is_tamper_evident_and_verifies() {
        let triples: Vec<(String, String, String)> = vec![(
            "<http://ex/s0>".to_string(),
            "<http://ex/label>".to_string(),
            "\"alpha glucose phosphate\"".to_string(),
        )];
        let bytes = build_text_indexed(&triples);
        let header = Rete::open(&bytes).unwrap().header().clone();
        assert!(header.text_index_len > 0);
        assert!(verify(&bytes).unwrap(), "a text-indexed build must verify");

        let mut tampered = bytes.clone();
        tampered[header.text_index_offset as usize] ^= 0xff;
        assert!(
            !verify(&tampered).unwrap(),
            "tampering with the text index must break verify()"
        );
    }

    /// End-to-end win: on a remote (range-read) file, a lookup whose routed tile
    /// is ruled out by a bound secondary fetches **fewer bytes** with the synopsis
    /// than without it — and the answer is identical (empty) either way.
    #[test]
    fn synopsis_cuts_remote_fetch_bytes() {
        use crate::header::FLAG_TILE_SYNOPSIS;
        use crate::reader::{CountingReader, SliceReader};

        // Zero-padded terms ⇒ dictionary ids are monotonic in i; subject s_i pairs
        // only with object o_i, so an OSP tile (routed by object) holds a
        // contiguous subject range — a subject from a far tile is provably absent.
        let triples: Vec<(String, String, String)> = (0..400u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{i:04}>"),
                    "<http://ex/p>".to_string(),
                    format!("<http://ex/o/{i:04}>"),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(64);
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);

        // (s_0395, ?, o_0005): routes OSP by the (early) object, secondary = the
        // (late) subject — outside that tile's subject range, so the synopsis
        // prunes the one routed tile.
        let q = (Some("<http://ex/s/0395>"), None, Some("<http://ex/o/0005>"));
        // Measure the bytes the QUERY pulls (after open) — isolating the per-query
        // saving from the one-time synopsis trailer reads done at open, which a
        // persistent remote session amortizes over many queries.
        let query_bytes = |image: &[u8]| -> (u64, usize) {
            let leaked: &'static [u8] = Box::leak(image.to_vec().into_boxed_slice());
            let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
            let rete = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
            let before = reader.bytes_read(); // after open (incl. trailer reads)
            let n = rete.query(q.0, q.1, q.2).len();
            assert!(!rete.index_incomplete());
            (reader.bytes_read() - before, n)
        };

        let (on_bytes, on_n) = query_bytes(&bytes);
        // Same file with the synopsis flag cleared = an older reader's behavior.
        let mut off = bytes.clone();
        off[5] &= !FLAG_TILE_SYNOPSIS;
        let (off_bytes, off_n) = query_bytes(&off);

        assert_eq!(on_n, 0, "the pair never co-occurs");
        assert_eq!(off_n, 0, "same answer without the synopsis");
        // Both pay the same dictionary-resolution bytes; the difference is the one
        // routed index tile that the synopsis skips (and the no-synopsis path
        // fetches only to have its zone map reject it).
        assert!(
            on_bytes < off_bytes,
            "synopsis skips the routed tile fetch: {on_bytes} < {off_bytes}"
        );
    }

    /// A double-bound-object intersection (`?p P o1 ; P o2 ; label ?l`) — the
    /// shape whose REMOTE join strategy changed (scan + hash-join instead of
    /// probing each prefix row) — must return the SAME rows opened eagerly (in
    /// memory) and lazily (remote-style, `is_remote()` true). Strategy is a
    /// performance choice; the result multiset is invariant.
    #[test]
    fn double_bound_object_join_eager_matches_lazy() {
        use crate::reader::SliceReader;
        let occ = "<http://ex/occ>";
        let phys = "<http://ex/physicist>";
        let phil = "<http://ex/philosopher>";
        let label = "<http://www.w3.org/2000/01/rdf-schema#label>";
        // p00..p19 are physicists; p00..p09 are also philosophers (the answer).
        let mut triples: Vec<(String, String, String)> = Vec::new();
        for i in 0..20u32 {
            triples.push((format!("<http://ex/p/{i:02}>"), occ.into(), phys.into()));
            if i < 10 {
                triples.push((format!("<http://ex/p/{i:02}>"), occ.into(), phil.into()));
            }
            triples.push((
                format!("<http://ex/p/{i:02}>"),
                label.into(),
                format!("\"Name {i:02}\""),
            ));
        }
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(16);
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);

        let q = "SELECT ?l WHERE { \
            ?p <http://ex/occ> <http://ex/physicist> ; \
               <http://ex/occ> <http://ex/philosopher> ; \
               <http://www.w3.org/2000/01/rdf-schema#label> ?l }";
        let run = |rete: &Rete| -> Vec<String> {
            let (_, sols) = crate::eval_sparql(rete, q).unwrap();
            let mut v: Vec<String> = sols.iter().filter_map(|b| b.get("l").cloned()).collect();
            v.sort();
            v
        };

        let eager_rows = run(&Rete::open(&bytes).unwrap());
        let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
        let lazy = Rete::open_ranged_lazy_with(
            std::sync::Arc::new(SliceReader::new(leaked)),
            HEADER_LEN as u64,
        )
        .unwrap();
        let lazy_rows = run(&lazy);
        assert!(!lazy.index_incomplete());

        assert_eq!(eager_rows.len(), 10, "the 10 physicist∩philosopher labels");
        assert_eq!(eager_rows, lazy_rows, "eager and lazy must agree exactly");
    }

    /// A dictionary big enough to split into multiple chunks per section must
    /// round-trip every idâ†”term mapping through the chunked (v0.2) encoding â€”
    /// including terms at chunk boundaries and absent near-misses.
    #[test]
    fn multi_chunk_dictionary_round_trips() {
        let mut db = DictionaryBuilder::new();
        let term = |i: u32| format!("<http://example.org/some/long/prefix/entity/{i:06}>");
        for i in 0..6000u32 {
            db.observe(&term(i), "<http://ex/p>", &term(i + 1));
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new();
        for i in 0..6000u32 {
            ib.push(
                dict.encode(&term(i), "<http://ex/p>", &term(i + 1))
                    .unwrap(),
            );
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);
        let rete = Rete::open(&bytes).unwrap();
        let d = rete.dictionary();
        assert_eq!(d.term_count(), dict.term_count());
        for i in (0..6000).step_by(97).chain([0, 1, 5999, 6000]) {
            let t = term(i);
            let sid = dict.subject_id(&t);
            assert_eq!(d.subject_id(&t), sid, "subject_id({t})");
            if let Some(id) = sid {
                assert_eq!(d.subject_term(id).as_deref(), Some(t.as_str()));
            }
            let oid = dict.object_id(&t);
            assert_eq!(d.object_id(&t), oid, "object_id({t})");
        }
        assert_eq!(d.subject_id("<http://example.org/absent>"), None);
        assert_eq!(d.predicate_id("<http://ex/p>"), Some(1));
        assert_eq!(d.predicate_term(1).as_deref(), Some("<http://ex/p>"));
    }

    #[test]
    #[cfg(feature = "compression")]
    fn compression_shrinks_repetitive_data() {
        // Many triples sharing IRI prefixes â€” exactly what front-coding + zstd
        // should crush. The compressed file must be far smaller than the raw
        // term bytes, and still query correctly.
        let mut db = DictionaryBuilder::new();
        let triples: Vec<(String, String, String)> = (0..500)
            .map(|i| {
                (
                    format!("<http://example.org/entity/{i}>"),
                    "<http://example.org/p/relatedTo>".to_string(),
                    format!("<http://example.org/entity/{}>", (i + 1) % 500),
                )
            })
            .collect();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new();
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);

        let raw: usize = triples
            .iter()
            .map(|(s, p, o)| s.len() + p.len() + o.len())
            .sum();
        assert!(
            bytes.len() < raw / 2,
            "expected strong compression: file {} vs raw terms {raw}",
            bytes.len()
        );

        // Still queryable after compression.
        let rete = Rete::open(&bytes).unwrap();
        let r = rete.query(Some("<http://example.org/entity/0>"), None, None);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].2, "<http://example.org/entity/1>");
    }

    fn big_file_with_pyramid() -> Vec<u8> {
        // A ring of 300 entities -> index dwarfs dict+meta.
        let triples: Vec<(String, String, String)> = (0..300)
            .map(|i| {
                (
                    format!("<http://ex/e{i}>"),
                    "<http://ex/next>".to_string(),
                    format!("<http://ex/e{}>", (i + 1) % 300),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let ids: Vec<_> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let mut ib = GraphIndexBuilder::new();
        for &t in &ids {
            ib.push(t);
        }
        let (meta, levels) = build_pyramid_meta(&dict, &ids, DEFAULT_TILE_BUDGET);
        write_file(&dict, &ib.build(), false, &meta, levels)
    }

    #[test]
    fn ranged_open_is_minimal_and_correct() {
        use crate::reader::{CountingReader, SliceReader};
        let bytes = big_file_with_pyramid();

        let full = CountingReader::new(SliceReader::new(&bytes));
        let rete = Rete::open_ranged(&full).unwrap();
        // Full open touches at most 4 ranges (header, dict, index, meta).
        assert!(full.requests() <= 4, "requests = {}", full.requests());
        assert_eq!(
            rete.query(Some("<http://ex/e0>"), None, None)[0].2,
            "<http://ex/e1>"
        );

        // Summary-only open skips the index â†’ strictly fewer bytes than the file.
        let summ_reader = CountingReader::new(SliceReader::new(&bytes));
        let view = SummaryView::open_ranged(&summ_reader).unwrap().unwrap();
        assert!(!view.summary.is_empty());
        assert!(
            summ_reader.bytes_read() < bytes.len() as u64,
            "summary read {} of {} bytes",
            summ_reader.bytes_read(),
            bytes.len()
        );
        // And fewer than a full open, since it never fetched the index.
        assert!(summ_reader.bytes_read() < full.bytes_read());
    }

    #[test]
    fn content_hash_is_set_and_verifies() {
        let bytes = build_image();
        let rete = Rete::open(&bytes).unwrap();
        assert_ne!(
            rete.header().content_hash,
            [0u8; 16],
            "hash must be populated"
        );
        assert!(verify(&bytes).unwrap(), "freshly built file verifies");
        assert!(
            verify_ranged(&crate::reader::SliceReader::new(&bytes)).unwrap(),
            "the streaming verify agrees"
        );

        // Same data builds an identical hash (deterministic).
        assert_eq!(
            Rete::open(&build_image()).unwrap().header().content_hash,
            rete.header().content_hash
        );

        // Corrupting a payload byte breaks verification.
        let mut tampered = bytes.clone();
        let last = tampered.len() - 5; // inside payload, before footer magic
        tampered[last] ^= 0xff;
        assert!(!verify(&tampered).unwrap());
        assert!(!verify_ranged(&crate::reader::SliceReader::new(&tampered)).unwrap());
        // A truncated file is an error, never a pass.
        let short = &bytes[..bytes.len() / 2];
        assert!(verify_ranged(&crate::reader::SliceReader::new(short)).is_err());
        assert!(verify_ranged(&crate::reader::SliceReader::new(&bytes[..10])).is_err());
    }

    /// Build the standard 3-triple image with an opaque metadata payload.
    fn build_with_metadata(meta: &[u8]) -> Vec<u8> {
        let triples = [
            ("Alice", "knows", "Bob"),
            ("Bob", "knows", "Carol"),
            ("Alice", "age", "30"),
        ];
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let ids: Vec<_> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let mut ib = GraphIndexBuilder::new();
        for &t in &ids {
            ib.push(t);
        }
        let (pmeta, levels) = build_pyramid_meta(&dict, &ids, DEFAULT_TILE_BUDGET);
        write_dataset_with_metadata(&dict, &ib.build(), &[], false, &pmeta, levels, meta, &[])
    }

    #[test]
    fn metadata_round_trips_and_shifts_offsets() {
        let card = br#"{"title":"My Dataset"}"#;
        let bytes = build_with_metadata(card);
        let rete = Rete::open(&bytes).unwrap();

        // The opaque payload reads back verbatim.
        assert_eq!(rete.metadata(), Some(card.as_slice()));
        let h = rete.header();
        assert_eq!(h.metadata_offset, HEADER_LEN as u64);
        assert_eq!(h.metadata_len, card.len() as u64);
        // The dictionary (and everything after it) shifted forward by the card.
        assert_eq!(h.dictionary_offset, HEADER_LEN as u64 + card.len() as u64);

        // The index still decodes correctly at its shifted offset.
        assert_eq!(
            rete.query(Some("Bob"), Some("knows"), Some("Carol")).len(),
            1
        );
        // The card is inside the content hash, so the file still verifies.
        assert!(verify(&bytes).unwrap());
    }

    #[test]
    fn empty_metadata_is_byte_identical_to_plain_writer() {
        // The `&[]` path must produce exactly the bytes of the metadata-free
        // writer for identical inputs â€” old files and outputs are unchanged.
        assert_eq!(
            build_with_metadata(&[]),
            build_image(),
            "empty-metadata output must equal the plain writer byte-for-byte"
        );
    }

    /// The contract `replace_metadata` has to meet to be usable at the end of a
    /// build: swapping the card must land on **exactly** the bytes the writer
    /// would have produced with that card in the first place — shorter, longer,
    /// and gone — so a spliced file and a rebuilt one are the same file.
    #[test]
    fn replace_metadata_matches_a_direct_write() {
        let first = br#"{"title":"My Dataset","queries":[1,2,3]}"#;
        let bytes = build_with_metadata(first);
        for target in [
            br#"{"title":"My Dataset","queries":[1,2]}"#.as_slice(), // shorter
            br#"{"title":"My Dataset","queries":[1,2,3,4,5,6,7]}"#.as_slice(), // longer
            b"".as_slice(),                                          // removed
            first.as_slice(),                                        // unchanged
        ] {
            let spliced = replace_metadata(&bytes, target).unwrap();
            assert_eq!(
                spliced,
                build_with_metadata(target),
                "splicing {} bytes of metadata must equal a direct write",
                target.len()
            );
            assert!(
                verify(&spliced).unwrap(),
                "the new hash covers the new card"
            );
            let rete = Rete::open(&spliced).unwrap();
            assert_eq!(
                rete.metadata(),
                (!target.is_empty()).then_some(target),
                "the new payload reads back verbatim"
            );
            // The data is untouched by the surgery.
            assert_eq!(
                rete.query(Some("Bob"), Some("knows"), Some("Carol")).len(),
                1
            );
        }
    }

    /// A build-info section survives the splice, still adjacent to the card, and
    /// still outside the content hash.
    #[test]
    fn replace_metadata_keeps_build_info_adjacent() {
        let with_info =
            attach_build_info(&build_with_metadata(br#"{"a":1}"#), br#"{"builder":"x"}"#).unwrap();
        let spliced = replace_metadata(&with_info, br#"{"a":1,"b":2}"#).unwrap();
        let h = Header::from_bytes(&spliced).unwrap();
        assert_eq!(h.metadata_offset, HEADER_LEN as u64);
        assert_eq!(h.build_info_offset, HEADER_LEN as u64 + h.metadata_len);
        assert_eq!(
            read_build_info(&spliced).unwrap().as_deref(),
            Some(br#"{"builder":"x"}"#.as_slice())
        );
        assert!(verify(&spliced).unwrap());
        // Same card, same content hash, whatever the build-info says.
        assert_eq!(
            h.content_hash,
            Header::from_bytes(&build_with_metadata(br#"{"a":1,"b":2}"#))
                .unwrap()
                .content_hash
        );
    }

    #[test]
    fn metadata_is_tamper_evident() {
        let card = br#"{"title":"x"}"#;
        let mut bytes = build_with_metadata(card);
        assert!(verify(&bytes).unwrap());
        // The card occupies [HEADER_LEN .. HEADER_LEN+card_len); flip a byte in it.
        bytes[HEADER_LEN + 2] ^= 0xff;
        assert!(
            !verify(&bytes).unwrap(),
            "tampering with the card must break verify()"
        );
    }

    #[test]
    fn ranged_opens_do_not_fetch_metadata() {
        use crate::reader::{CountingReader, SliceReader};
        let card = vec![0xABu8; 512]; // distinctive and sizable
        let bytes = build_with_metadata(&card);
        let total = bytes.len() as u64;

        // A full ranged open never loads the card and never reads its byte range.
        let r = CountingReader::new(SliceReader::new(&bytes));
        let rete = Rete::open_ranged(&r).unwrap();
        assert!(
            rete.metadata().is_none(),
            "open_ranged must not load the card"
        );
        assert!(r.requests() <= 4, "requests = {}", r.requests());
        assert!(
            r.bytes_read() <= total - card.len() as u64,
            "read {} of {} bytes; the {}-byte card must be skipped",
            r.bytes_read(),
            total,
            card.len()
        );

        // Summary-only open likewise ignores the card and still summarizes.
        let rs = CountingReader::new(SliceReader::new(&bytes));
        let view = SummaryView::open_ranged(&rs).unwrap().unwrap();
        assert!(!view.summary.is_empty());
        assert!(rs.bytes_read() <= total - card.len() as u64);
    }

    #[test]
    fn metadata_ranged_fetches_only_header_and_card() {
        use crate::reader::{CountingReader, SliceReader};
        // The CARD tier: fetch the self-description over a RangeReader touching
        // only the header + metadata range â€” never the dictionary/index/pyramid.
        let card = vec![0xCDu8; 384];
        let bytes = build_with_metadata(&card);

        let r = CountingReader::new(SliceReader::new(&bytes));
        let got = read_metadata_ranged(&r).unwrap().unwrap();
        assert_eq!(got, card, "the card reads back verbatim");
        assert_eq!(r.requests(), 2, "exactly header + metadata ranges");
        assert_eq!(
            r.bytes_read(),
            HEADER_LEN as u64 + card.len() as u64,
            "no dictionary/index/pyramid bytes are touched"
        );

        // A cardless file resolves to None after a single header read.
        let plain = build_image();
        let rp = CountingReader::new(SliceReader::new(&plain));
        assert!(read_metadata_ranged(&rp).unwrap().is_none());
        assert_eq!(rp.requests(), 1, "header only for a cardless file");
        assert_eq!(rp.bytes_read(), HEADER_LEN as u64);
    }

    #[test]
    fn build_info_attaches_outside_the_hash() {
        let card = br#"{"title":"My Dataset"}"#;
        let base = build_with_metadata(card);
        let base_hash = Header::from_bytes(&base).unwrap().content_hash;

        let info = br#"{"built_at":"2026-08-04T00:00:00Z","builder":"rete-cli 0.3.2"}"#;
        let with = attach_build_info(&base, info).unwrap();

        // The section reads back verbatim, adjacent to the metadata.
        assert_eq!(read_build_info(&with).unwrap().unwrap(), info);
        let h = Header::from_bytes(&with).unwrap();
        assert_eq!(h.build_info_offset, HEADER_LEN as u64 + card.len() as u64);
        assert_eq!(h.build_info_len, info.len() as u64);
        assert_eq!(h.expected_file_len(), Some(with.len() as u64));

        // OUTSIDE the hash: the content hash is unchanged and the file still
        // verifies — two builds of identical data stay hash-equal even though
        // their build-info differs.
        assert_eq!(h.content_hash, base_hash);
        assert!(verify(&with).unwrap());
        let other = attach_build_info(&base, br#"{"built_at":"1999-01-01T00:00:00Z"}"#).unwrap();
        assert_eq!(Header::from_bytes(&other).unwrap().content_hash, base_hash);

        // The graph still opens and answers at its shifted offsets.
        let rete = Rete::open(&with).unwrap();
        assert_eq!(
            rete.query(Some("Bob"), Some("knows"), Some("Carol")).len(),
            1
        );
        assert_eq!(rete.metadata(), Some(card.as_slice()));

        // Replacing an existing section works and removing it restores the
        // original image byte-for-byte (the strip-equality determinism proof).
        let replaced = attach_build_info(&with, br#"{"builder":"other"}"#).unwrap();
        assert_eq!(
            read_build_info(&replaced).unwrap().unwrap(),
            br#"{"builder":"other"}"#
        );
        assert!(verify(&replaced).unwrap());
        let stripped = attach_build_info(&replaced, &[]).unwrap();
        assert_eq!(stripped, base, "stripping build-info restores the image");
    }

    #[test]
    fn build_info_attaches_on_a_metadata_free_file() {
        // No card: the section slots in right after the header.
        let base = build_image();
        let info = b"{\"builder\":\"x\"}";
        let with = attach_build_info(&base, info).unwrap();
        let h = Header::from_bytes(&with).unwrap();
        assert_eq!(h.build_info_offset, HEADER_LEN as u64);
        assert_eq!(h.metadata_len, 0);
        assert_eq!(read_build_info(&with).unwrap().unwrap(), info);
        assert!(verify(&with).unwrap());
        assert_eq!(
            h.content_hash,
            Header::from_bytes(&base).unwrap().content_hash
        );
        Rete::open(&with).unwrap();
    }

    /// The contract a **streaming** rewriter needs: a plan is enough to rebuild
    /// the file from three spans — the header it hands back, the untouched
    /// `[HEADER_LEN, insert)` prefix, the new section, and the untouched
    /// `[tail_start, len)` tail — and the result is byte-identical to the
    /// in-memory splice. That is what lets a 17 GB file gain a build record
    /// with a 4 MiB buffer instead of 34 GB of RAM.
    #[test]
    fn a_plan_rebuilds_exactly_what_the_in_memory_splice_produces() {
        let card = br#"{"title":"My Dataset"}"#;
        let base = build_with_metadata(card);
        let base_hash = Header::from_bytes(&base).unwrap().content_hash;
        for start in [
            base.clone(),
            attach_build_info(&base, b"{\"a\":1}").unwrap(),
        ] {
            for info in [
                br#"{"builder":"rete-cli 0.3.2","query_costs":{}}"#.as_slice(), // longer
                b"{}".as_slice(),                                               // shorter
                b"".as_slice(),                                                 // removed
            ] {
                let plan = plan_build_info(&start, start.len() as u64, info.len() as u64).unwrap();
                let mut streamed = Vec::new();
                streamed.extend_from_slice(&plan.header);
                streamed.extend_from_slice(&start[HEADER_LEN..plan.insert as usize]);
                streamed.extend_from_slice(info);
                streamed.extend_from_slice(&start[plan.tail_start as usize..]);
                assert_eq!(streamed.len() as u64, plan.new_len);
                assert_eq!(
                    streamed,
                    attach_build_info(&start, info).unwrap(),
                    "a {}-byte section streamed must equal the same section spliced",
                    info.len()
                );
                // The point of the exercise: the file's identity is untouched.
                assert!(verify(&streamed).unwrap());
                let h = Header::from_bytes(&streamed).unwrap();
                assert_eq!(h.content_hash, base_hash);
                assert_eq!(h.expected_file_len(), Some(plan.new_len));
                let rete = Rete::open(&streamed).unwrap();
                assert_eq!(rete.metadata(), Some(card.as_slice()));
                assert_eq!(
                    rete.query(Some("Bob"), Some("knows"), Some("Carol")).len(),
                    1
                );
            }
        }
    }

    /// A plan is refused rather than trusted when the header's own numbers put
    /// the section outside the file — the header is attacker-controlled input.
    #[test]
    fn a_plan_refuses_a_header_that_overruns_the_file() {
        let base = build_with_metadata(br#"{"title":"x"}"#);
        assert!(plan_build_info(&base, 8, 16).is_err());
        assert!(plan_build_info(&base[..HEADER_LEN], base.len() as u64, 16).is_ok());
    }

    #[test]
    fn card_and_build_info_ranged_is_one_header_plus_one_range() {
        use crate::reader::{CountingReader, SliceReader};
        let card = vec![0xCDu8; 384];
        let info = vec![0xEFu8; 200];
        let bytes = attach_build_info(&build_with_metadata(&card), &info).unwrap();

        // Both sections in ONE coalesced range after the header — the CARD
        // tier's 1 header + 1 range budget holds with build info included.
        let r = CountingReader::new(SliceReader::new(&bytes));
        let (m, b) = read_card_and_build_info_ranged(&r).unwrap();
        assert_eq!(m.unwrap(), card);
        assert_eq!(b.unwrap(), info);
        assert_eq!(r.requests(), 2, "header + one coalesced range");
        assert_eq!(
            r.bytes_read(),
            HEADER_LEN as u64 + card.len() as u64 + info.len() as u64
        );

        // Card only: same two requests, no build info.
        let plain = build_with_metadata(&card);
        let rp = CountingReader::new(SliceReader::new(&plain));
        let (m, b) = read_card_and_build_info_ranged(&rp).unwrap();
        assert_eq!(m.unwrap(), card);
        assert!(b.is_none());
        assert_eq!(rp.requests(), 2);
        // Stated as the comparison every client depends on: carrying a build
        // record costs a reader NOTHING in requests. Any client that shows the
        // build record — the CLI, the browser card modal — can therefore do it
        // in the card's own budget, and does not need a second call.
        assert_eq!(
            r.requests(),
            rp.requests(),
            "build info must not cost an extra request",
        );

        // Neither: the header read alone answers.
        let none = build_image();
        let rn = CountingReader::new(SliceReader::new(&none));
        let (m, b) = read_card_and_build_info_ranged(&rn).unwrap();
        assert!(m.is_none() && b.is_none());
        assert_eq!(rn.requests(), 1);
    }

    #[test]
    fn schema_summary_groups_by_type() {
        let rt = RDF_TYPE;
        let bytes = build_from(&[
            ("<Alice>", rt, "<Person>"),
            ("<Bob>", rt, "<Person>"),
            ("<NYC>", rt, "<City>"),
            ("<Alice>", "<knows>", "<Bob>"),
            ("<Alice>", "<livesIn>", "<NYC>"),
            ("<Alice>", "<name>", "\"Alice\""),
        ]);
        let rete = Rete::open(&bytes).unwrap();
        let summary = schema_summary(&rete);
        // Expect class-level relations, rdf:type excluded.
        assert!(summary.contains(&("<Person>".into(), "<knows>".into(), "<Person>".into(), 1)));
        assert!(summary.contains(&("<Person>".into(), "<livesIn>".into(), "<City>".into(), 1)));
        assert!(summary.contains(&("<Person>".into(), "<name>".into(), "(literal)".into(), 1)));
        // No rdf:type relations in the summary.
        assert!(!summary.iter().any(|(_, p, _, _)| p == RDF_TYPE));

        // Class populations: 2 People, 1 City, sorted by count desc.
        let classes = schema_classes(&rete);
        assert_eq!(
            classes,
            vec![("<Person>".into(), 2u32), ("<City>".into(), 1u32)]
        );
    }

    #[test]
    fn schema_profile_streams_a_legacy_0x05_file_to_the_same_answer() {
        let rt = RDF_TYPE;
        let triples = [
            ("<http://ex/a>", rt, "<http://ex/P>"),
            ("<http://ex/b>", rt, "<http://ex/P>"),
            ("<http://ex/b>", rt, "<http://ex/Q>"),
            ("<http://ex/a>", "<http://ex/knows>", "<http://ex/b>"),
            ("<http://ex/a>", "<http://ex/name>", "\"A\""),
            ("<http://ex/a>", "<http://ex/seeAlso>", "<http://ex/z>"),
        ];
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new();
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_dataset_v05(&dict, &ib.build(), &[], false, &[], 0);
        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(schema_profile(&rete), schema_profile_dump(&rete));
        assert_eq!(schema_profile(&rete).0.len(), 2);
    }

    fn build_from(triples: &[(&str, &str, &str)]) -> Vec<u8> {
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new();
        for (s, p, o) in triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        write_file(&dict, &ib.build(), false, &[], 0)
    }

    /// Build a file WITH a pyramid (so the schema pyramid + coherence axioms ship).
    fn build_with_pyramid(triples: &[(&str, &str, &str)]) -> Vec<u8> {
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let encoded: Vec<_> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let mut ib = GraphIndexBuilder::new();
        for t in &encoded {
            ib.push(*t);
        }
        let (meta, levels) = build_pyramid_meta(&dict, &encoded, DEFAULT_TILE_BUDGET);
        write_dataset(&dict, &ib.build(), &[], false, &meta, levels)
    }

    #[test]
    fn tbox_coherence_flags_unsatisfiable_class_index_free() {
        use crate::reader::{CountingReader, SliceReader};
        let rt = RDF_TYPE;
        let sub = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";
        let disj = "<http://www.w3.org/2002/07/owl#disjointWith>";
        // C ⊑ D, C ⊑ E, D disjointWith E ⇒ C unsatisfiable — schema-only, with one
        // instance present just so the schema pyramid gets built.
        let bytes = build_with_pyramid(&[
            ("<http://ex/C>", sub, "<http://ex/D>"),
            ("<http://ex/C>", sub, "<http://ex/E>"),
            ("<http://ex/D>", disj, "<http://ex/E>"),
            ("<http://ex/x>", rt, "<http://ex/C>"),
        ]);

        let r = CountingReader::new(SliceReader::new(&bytes));
        let view = SummaryView::open_ranged(&r).unwrap().unwrap();
        let points = view.tbox_coherence();
        assert!(
            points
                .iter()
                .any(|i| i.kind == "unsatisfiable-class" && i.detail.contains("http://ex/C>")),
            "expected C unsatisfiable from the schema alone, got {points:?}"
        );

        // Proven index-free: bytes read never reach the (root_dir) index section,
        // mirroring `schema_pyramid_round_trips_through_file_index_free`.
        let header = Header::from_bytes(&bytes[..HEADER_LEN]).unwrap();
        assert!(
            r.bytes_read() <= bytes.len() as u64 - header.root_dir_len,
            "tbox_coherence must not read the triple index"
        );
    }

    #[test]
    fn schema_coherence_reads_only_the_schema_block() {
        use crate::reader::{CountingReader, SliceReader};
        let rt = RDF_TYPE;
        let sub = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";
        let disj = "<http://www.w3.org/2002/07/owl#disjointWith>";
        // 500 instances with unique literals → a sizable dictionary + community
        // summary, so a whole-pyramid-meta read would be large; the schema block
        // (bounded by the tiny ontology) stays small.
        let mut triples: Vec<(String, String, String)> = vec![
            ("<http://ex/C>".into(), sub.into(), "<http://ex/D>".into()),
            ("<http://ex/C>".into(), sub.into(), "<http://ex/E>".into()),
            ("<http://ex/D>".into(), disj.into(), "<http://ex/E>".into()),
        ];
        for i in 0..500 {
            let s = format!("<http://ex/x{i}>");
            triples.push((s.clone(), rt.into(), "<http://ex/C>".into()));
            triples.push((
                s,
                "<http://ex/label>".into(),
                format!("\"unique label {i}\""),
            ));
        }
        let trefs: Vec<(&str, &str, &str)> = triples
            .iter()
            .map(|(s, p, o)| (s.as_str(), p.as_str(), o.as_str()))
            .collect();
        let bytes = build_with_pyramid(&trefs);

        let header = Header::from_bytes(&bytes[..HEADER_LEN]).unwrap();
        assert!(
            header.schema_meta_len > 0,
            "the writer recorded a schema-block length"
        );
        assert!(
            (header.schema_meta_len as u64) < header.pyramid_meta_len,
            "schema block ({}) should be far smaller than the whole pyramid-meta ({})",
            header.schema_meta_len,
            header.pyramid_meta_len
        );

        let r = CountingReader::new(SliceReader::new(&bytes));
        let points = read_schema_coherence_ranged(&r).unwrap().unwrap();
        assert!(points.iter().any(|i| i.kind == "unsatisfiable-class"));
        // It read only the header + the schema block — not the summary or dictionary.
        assert!(
            r.bytes_read() <= HEADER_LEN as u64 + header.schema_meta_len as u64,
            "read {} bytes; expected <= header + schema block ({})",
            r.bytes_read(),
            HEADER_LEN as u64 + header.schema_meta_len as u64
        );
    }

    #[test]
    fn tbox_coherence_clean_schema_is_coherent() {
        use crate::reader::SliceReader;
        let rt = RDF_TYPE;
        let sub = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";
        let bytes = build_with_pyramid(&[
            ("<http://ex/Dog>", sub, "<http://ex/Animal>"),
            ("<http://ex/x>", rt, "<http://ex/Dog>"),
        ]);
        let view = SummaryView::open_ranged(&SliceReader::new(&bytes))
            .unwrap()
            .unwrap();
        assert!(view.tbox_is_coherent(), "a plain hierarchy is coherent");
    }

    /// A quad-index file must be **refused** by every reader that predates it —
    /// an old reader ignores flag bit 3 and the unknown kind 10, so it would
    /// otherwise open the file as one without named graphs and answer `GRAPH`
    /// queries with nothing. The seal makes each of their open paths fail on the
    /// index container's section count, before any payload is read; their
    /// `verify` still passes, because the part list it hashes is unchanged.
    /// (Checked against real 0.3.x binaries too: QUAD-INDEX-DESIGN.md §9.)
    #[test]
    fn readers_before_the_quad_index_refuse_its_files() {
        for perms in [PermSet::ALL, PermSet::CORE] {
            let quads: Vec<crate::ingest::RawQuad> = (0..50)
                .map(|i| {
                    (
                        format!("<http://ex/s{i}>"),
                        "<http://ex/p>".to_string(),
                        format!("\"{i}\""),
                        Some(format!("<http://ex/g{}>", i % 7)),
                    )
                })
                .collect();
            let (bytes, _) = crate::ingest::assemble_dataset_with_layout(
                quads,
                false,
                false,
                None,
                crate::PyramidAlgo::Louvain,
                perms,
                crate::ingest::GraphLayout::Quad,
                |_, _| Vec::<u8>::new(),
            );
            let h = Header::from_bytes(&bytes).unwrap();
            assert!(h.has_quad_index());
            let root =
                &bytes[h.root_dir_offset as usize..(h.root_dir_offset + h.root_dir_len) as usize];
            // 0.3.4–0.3.7, resident (`Rete::open`, `open_ranged`): count != mask.
            assert!(decode_index_container(root, h.block_codec, h.perms).is_err());
            assert!(
                container_section_payload_ranges(root, h.root_dir_offset, h.perms.len()).is_err()
            );
            // 0.3.0–0.3.3 expected exactly six sections, whatever the mask.
            assert_ne!(decode_container(root, CODEC_NONE).unwrap().len(), NUM_PERMS);
            assert_ne!(
                decode_container(root, CODEC_NONE).unwrap().len(),
                h.perms.len()
            );
            // Every lazy / remote open (`open_ranged_lazy`, `query_ranged`).
            let r = crate::reader::SliceReader::new(&bytes);
            for expect in [h.perms.len(), NUM_PERMS] {
                assert!(locate_container_section_ranged(
                    &r,
                    h.root_dir_offset,
                    h.root_dir_len,
                    0,
                    expect as u64
                )
                .is_err());
            }
            // Their `verify` hashes the same parts the writer hashed.
            assert_eq!(hash_of_sections(&h, &bytes).unwrap(), h.content_hash);
            // And a current reader reads the file.
            let rete = Rete::open(&bytes).unwrap();
            assert_eq!(rete.named_graph_count(), 7);
            assert_eq!(rete.dump(Some("<http://ex/g3>")).len(), 7);
        }
    }

    #[test]
    fn named_graphs_round_trip() {
        // One shared dictionary; default graph + a named graph "g1".
        let all = [
            ("Alice", "knows", "Bob"), // default
            ("Bob", "age", "30"),      // named g1
        ];
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in all {
            db.observe(s, p, o);
        }
        let dict = db.build();

        let mut def = GraphIndexBuilder::new();
        def.push(dict.encode("Alice", "knows", "Bob").unwrap());
        let mut g1 = GraphIndexBuilder::new();
        g1.push(dict.encode("Bob", "age", "30").unwrap());

        let named = vec![("http://ex/g1".to_string(), g1.build())];
        let bytes = write_dataset(&dict, &def.build(), &named, true, &[], 0);

        assert!(verify(&bytes).unwrap());
        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(rete.graph_names(), vec!["http://ex/g1"]);
        // The named graph contains Bob age 30, not the default-graph triple.
        let gi = rete.graph_index("http://ex/g1").unwrap();
        assert_eq!(gi.triple_count(), 1);
        assert!(rete.graph_index("http://ex/missing").is_none());

        // quad_count counts ALL quads — default graph + named graphs (1 + 1),
        // not just the default index (which would report 1).
        assert_eq!(rete.header().quad_count, 2);

        // Default-graph query path is unchanged.
        assert_eq!(rete.query(Some("Alice"), None, None).len(), 1);

        // dump() round-trips each graph back to terms.
        assert_eq!(
            rete.dump(None),
            vec![("Alice".into(), "knows".into(), "Bob".into())]
        );
        assert_eq!(
            rete.dump(Some("http://ex/g1")),
            vec![("Bob".into(), "age".into(), "30".into())]
        );
    }

    /// A named graph whose container exceeds [`NAMED_GRAPH_RESIDENT_MAX`]
    /// opens through [`open_index_container_lazy`] — the default graph's own
    /// machinery, at the container's offset. Drive that helper directly over a
    /// named graph's container range (the threshold itself is too large to
    /// cross cheaply in a unit test) and require identical matches.
    #[test]
    fn named_graph_container_opens_tile_lazily_like_the_root() {
        let mut db = DictionaryBuilder::new();
        let node = |n: u32| format!("<http://ex/n{n}>");
        let p = "<http://ex/p>".to_string();
        db.observe(&node(0), &p, &node(1));
        for i in 0..500u32 {
            db.observe(&node(1000 + i), &p, &node(2000 + i));
        }
        let dict = db.build();
        let mut def = GraphIndexBuilder::new();
        def.push(dict.encode(&node(0), &p, &node(1)).unwrap());
        let mut g = GraphIndexBuilder::new().with_tile_budget(256); // many tiles
        for i in 0..500u32 {
            g.push(dict.encode(&node(1000 + i), &p, &node(2000 + i)).unwrap());
        }
        let named = vec![("<http://ex/g>".to_string(), g.build())];
        let bytes = write_dataset(&dict, &def.build(), &named, true, &[], 0);
        let rete = Rete::open(&bytes).unwrap();
        let header = rete.header();

        // The single entry's container range: count varint, iri_len varint,
        // iri, container_len varint, then the container.
        let soff = header.named_graphs_offset as usize;
        let send = soff + header.named_graphs_len as usize;
        let sec = &bytes[soff..send];
        let (n, mut pos) = read_uvarint(sec).unwrap();
        assert_eq!(n, 1);
        let (ilen, u1) = read_uvarint(&sec[pos..]).unwrap();
        pos += u1 + ilen as usize;
        let (clen, u2) = read_uvarint(&sec[pos..]).unwrap();
        pos += u2;
        let container = ByteRange {
            offset: (soff + pos) as u64,
            len: clen,
        };

        use crate::reader::SliceReader;
        let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
        let reader: std::sync::Arc<dyn RangeReader + Send + Sync> =
            std::sync::Arc::new(SliceReader::new(leaked));
        let (lazy_idx, _, _) = open_index_container_lazy(
            &reader,
            container,
            header.block_codec,
            header.has_tile_synopsis(),
            1,
            header.perms,
            header.perms.len(),
        )
        .unwrap();
        let mut want = rete
            .graph_index("<http://ex/g>")
            .unwrap()
            .match_pattern((None, None, None));
        let mut got = lazy_idx.match_pattern((None, None, None));
        want.sort_unstable();
        got.sort_unstable();
        assert_eq!(got.len(), 500);
        assert_eq!(got, want);
        assert!(!lazy_idx.load_incomplete());
    }

    /// `dump_iter` must agree with `dump` exactly — and must be *lazy*: taking
    /// the first triple of a lazily range-read file may not drag the whole
    /// index across the reader, or the JS client's streaming quad cursor (which
    /// is this iterator, suspended between wasm calls) would be a materializing
    /// dump wearing a cursor's clothes.
    #[test]
    fn dump_iter_matches_dump_and_stops_early() {
        use crate::reader::{CountingReader, SliceReader};

        // Enough triples over tiny tiles to force many tiles per permutation.
        let triples: Vec<(String, String, String)> = (0..2000u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{i:04}>"),
                    "<http://ex/p>".to_string(),
                    format!("<http://ex/o/{i:04}>"),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(256);
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);

        // Same triples, same order, as the eager dump.
        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(rete.dump_iter(None).collect::<Vec<_>>(), rete.dump(None));
        // A missing named graph yields nothing rather than the default graph.
        assert_eq!(rete.dump_iter(Some("http://ex/nope")).count(), 0);

        // Lazily: taking one triple must cost far fewer bytes than draining.
        let read_bytes = |take: usize| -> u64 {
            let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
            let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
            let rete = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
            let before = reader.bytes_read();
            let n = rete.dump_iter(None).take(take).count();
            assert_eq!(n, take.min(triples.len()));
            assert!(!rete.index_incomplete());
            reader.bytes_read() - before
        };
        let first_only = read_bytes(1);
        let everything = read_bytes(triples.len());
        // Always true: stopping after one triple cannot cost a full scan.
        assert!(
            first_only < everything,
            "dump_iter is not lazy: one triple read {first_only} B, a full scan {everything} B"
        );
        // The STRONG claim — under half — only holds once the payload dwarfs the
        // fixed open cost. This fixture is ~32 KB, and with `compression` off the
        // dictionary is essentially the whole file, so opening it at all already
        // pays most of `everything` (21 KB of 33 KB) and the ratio says nothing
        // about laziness. Asserting it unconditionally is how this test failed on
        // `--no-default-features` while passing everywhere else.
        #[cfg(feature = "compression")]
        assert!(
            first_only * 2 < everything,
            "dump_iter is not lazy: one triple read {first_only} B of the {everything} B a full scan reads"
        );

        // A FRESH open: these assertions fault tiles and the dictionary in,
        // and the laziness measurement above counts bytes on a COLD reader —
        // sharing one `rete` makes first_only and everything both ~0, so the
        // comparison silently stops testing anything.
        let fresh = Rete::open(&bytes).unwrap();
        // `dump_batch` is the resumable form the language clients pull through.
        // Driven to exhaustion it must reproduce the eager dump EXACTLY — same
        // triples, same order — for any batch size, including one so small that
        // every call ends on a subject boundary before reaching it.
        let drain = |max_quads: usize| {
            let (mut out, mut cursor, mut calls) = (Vec::new(), 0u32, 0);
            loop {
                let (batch, next, done) = fresh.dump_batch(None, cursor, max_quads);
                out.extend(batch);
                cursor = next;
                calls += 1;
                assert!(calls < 10_000, "cursor failed to advance");
                if done {
                    break out;
                }
            }
        };
        let eager = fresh.dump(None);
        for max in [1usize, 7, 128, 100_000] {
            assert_eq!(drain(max), eager, "batch size {max} changed the dump");
        }
        // An unknown graph is an empty, already-finished dump — not an error and
        // not the default graph leaking through.
        let (t, _, done) = fresh.dump_batch(Some("http://ex/nope"), 0, 16);
        assert!(t.is_empty() && done);
    }

    /// `query_batch` is `dump_batch` generalized to a PATTERN — the primitive the
    /// Java client's RDF4J cursor pulls through, one bounded batch per wasm call.
    /// Three things have to hold or the cursor is a materializing scan wearing a
    /// cursor's clothes: driven to exhaustion it must reproduce the eager
    /// `query_in_graph` for every pattern shape and every batch size; taking one
    /// row must cost far fewer bytes than draining; and every call must either
    /// yield a row or say `done`, so the caller can never spin.
    #[test]
    fn query_batch_matches_query_in_graph_and_stops_early() {
        use crate::reader::{CountingReader, SliceReader};

        // Enough triples over tiny tiles that a scan spans many tiles, with two
        // predicates and a repeated subject so bound patterns have real fanout.
        let triples: Vec<(String, String, String)> = (0..2000u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{:04}>", i / 2),
                    format!("<http://ex/p/{}>", i % 2),
                    format!("<http://ex/o/{i:04}>"),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(256);
        for (s, p, o) in &triples {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let bytes = write_file(&dict, &ib.build(), false, &[], 0);
        let rete = Rete::open(&bytes).unwrap();

        let drain = |s: Option<&str>, p: Option<&str>, o: Option<&str>, max: usize| {
            let (mut out, mut cursor, mut calls) = (Vec::new(), 0u64, 0);
            loop {
                let (batch, next, done) = rete.query_batch(None, s, p, o, cursor, max);
                // The contract the client relies on: rows, or done. Never
                // "nothing yet, call again" — that is an unbounded spin.
                assert!(!batch.is_empty() || done, "empty non-final batch");
                out.extend(batch);
                cursor = next;
                calls += 1;
                assert!(calls < 20_000, "cursor failed to advance");
                if done {
                    break out;
                }
            }
        };
        let shapes: [(Option<&str>, Option<&str>, Option<&str>); 6] = [
            (None, None, None),
            (Some("<http://ex/s/0007>"), None, None),
            (None, Some("<http://ex/p/1>"), None),
            (None, None, Some("<http://ex/o/0042>")),
            (Some("<http://ex/s/0007>"), Some("<http://ex/p/0>"), None),
            (
                Some("<http://ex/s/0007>"),
                Some("<http://ex/p/0>"),
                Some("<http://ex/o/0014>"),
            ),
        ];
        for (s, p, o) in shapes {
            let eager = rete.query_in_graph(None, s, p, o);
            assert!(
                !eager.is_empty(),
                "fixture shape {s:?} {p:?} {o:?} matches nothing"
            );
            // The lazy pull form agrees exactly, order included.
            assert_eq!(
                rete.query_iter(None, s, p, o).collect::<Vec<_>>(),
                eager,
                "query_iter disagrees for {s:?} {p:?} {o:?}"
            );
            for max in [1usize, 3, 64, 100_000] {
                let mut got = drain(s, p, o, max);
                let mut want = eager.clone();
                // A batch is re-sorted canonically per batch, not globally, so
                // a bound pattern's batches can arrive in permutation order.
                got.sort();
                want.sort();
                assert_eq!(got, want, "batch size {max} changed {s:?} {p:?} {o:?}");
            }
            // The fully unbound scan routes to SPO, so batching is order-exact.
            if s.is_none() && p.is_none() && o.is_none() {
                assert_eq!(drain(s, p, o, 7), eager, "unbound batching reordered rows");
            }
        }

        // A bound term the dictionary has never seen, and an unknown graph, are
        // both finished-and-empty rather than errors or a leak of everything.
        let (t, _, done) = rete.query_batch(None, Some("<http://ex/nope>"), None, None, 0, 16);
        assert!(t.is_empty() && done);
        let (t, _, done) = rete.query_batch(Some("http://ex/nope"), None, None, None, 0, 16);
        assert!(t.is_empty() && done);
        assert_eq!(
            rete.query_iter(None, Some("<http://ex/nope>"), None, None)
                .count(),
            0
        );

        // Lazily: one row must not drag the whole scan across the reader. This
        // is the property that makes `LIMIT 1` bounded on a 48 GiB file.
        let read_bytes = |take: usize| -> u64 {
            let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
            let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
            let rete = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
            let before = reader.bytes_read();
            let (mut n, mut cursor) = (0usize, 0u64);
            loop {
                let (batch, next, done) = rete.query_batch(None, None, None, None, cursor, 1);
                n += batch.len();
                cursor = next;
                if done || n >= take {
                    break;
                }
            }
            assert!(n >= take.min(triples.len()));
            assert!(!rete.index_incomplete());
            reader.bytes_read() - before
        };
        let first_only = read_bytes(1);
        let everything = read_bytes(triples.len());
        assert!(
            first_only < everything,
            "query_batch is not lazy: one row read {first_only} B, a full scan {everything} B"
        );
        #[cfg(feature = "compression")]
        assert!(
            first_only * 2 < everything,
            "query_batch is not lazy: one row read {first_only} B of the {everything} B a full scan reads"
        );
    }

    /// A batched cursor over a QUADS file must stay inside the graph it was
    /// given: the default graph and each named graph resume independently.
    #[test]
    fn query_batch_is_graph_scoped() {
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in [
            ("Alice", "knows", "Bob"),
            ("Alice", "knows", "Carol"),
            ("Alice", "knows", "Dave"),
            ("Erin", "knows", "Frank"),
            ("Alice", "knows", "Zoe"),
        ] {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut def = GraphIndexBuilder::new();
        def.push(dict.encode("Alice", "knows", "Bob").unwrap());
        def.push(dict.encode("Alice", "knows", "Carol").unwrap());
        let mut g1 = GraphIndexBuilder::new();
        g1.push(dict.encode("Alice", "knows", "Dave").unwrap());
        g1.push(dict.encode("Erin", "knows", "Frank").unwrap());
        let mut g2 = GraphIndexBuilder::new();
        g2.push(dict.encode("Alice", "knows", "Zoe").unwrap());
        let named = vec![
            ("http://ex/g1".to_string(), g1.build()),
            ("http://ex/g2".to_string(), g2.build()),
        ];
        let bytes = write_dataset(&dict, &def.build(), &named, true, &[], 0);
        let rete = Rete::open(&bytes).unwrap();
        for graph in [None, Some("http://ex/g1"), Some("http://ex/g2")] {
            let eager = rete.query_in_graph(graph, None, None, None);
            let (mut out, mut cursor) = (Vec::new(), 0u64);
            loop {
                let (batch, next, done) = rete.query_batch(graph, None, None, None, cursor, 1);
                out.extend(batch);
                cursor = next;
                if done {
                    break;
                }
            }
            assert_eq!(out, eager, "graph {graph:?} batched differently");
        }
    }

    #[test]
    fn query_in_graph_is_graph_scoped() {
        // Default graph: Alice knows Bob, Alice knows Carol.
        // Named g1: Alice knows Dave (same predicate, different graph).
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in [
            ("Alice", "knows", "Bob"),
            ("Alice", "knows", "Carol"),
            ("Alice", "knows", "Dave"),
        ] {
            db.observe(s, p, o);
        }
        let dict = db.build();

        let mut def = GraphIndexBuilder::new();
        def.push(dict.encode("Alice", "knows", "Bob").unwrap());
        def.push(dict.encode("Alice", "knows", "Carol").unwrap());
        let mut g1 = GraphIndexBuilder::new();
        g1.push(dict.encode("Alice", "knows", "Dave").unwrap());

        let named = vec![("http://ex/g1".to_string(), g1.build())];
        let bytes = write_dataset(&dict, &def.build(), &named, true, &[], 0);
        let rete = Rete::open(&bytes).unwrap();

        // Default graph only: the two default-graph objects, not Dave.
        let mut def_objs: Vec<String> = rete
            .query_in_graph(None, Some("Alice"), Some("knows"), None)
            .into_iter()
            .map(|(_, _, o)| o)
            .collect();
        def_objs.sort();
        assert_eq!(def_objs, vec!["Bob".to_string(), "Carol".to_string()]);

        // Named graph only: just Dave.
        assert_eq!(
            rete.query_in_graph(Some("http://ex/g1"), Some("Alice"), None, None),
            vec![("Alice".into(), "knows".into(), "Dave".into())]
        );

        // A wildcard-everything scan is scoped to its graph.
        assert_eq!(rete.query_in_graph(None, None, None, None).len(), 2);
        assert_eq!(
            rete.query_in_graph(Some("http://ex/g1"), None, None, None)
                .len(),
            1
        );

        // An unknown graph IRI is empty, not an error.
        assert!(rete
            .query_in_graph(Some("http://ex/missing"), None, None, None)
            .is_empty());
    }

    /// A **bounded** `query_in_graph` — and a dump of one named graph — must not
    /// fault the whole dictionary on a lazily range-read file.
    ///
    /// Both used to call `Dictionary::prefetch_all`, so the graph-scoped pattern
    /// primitive an RDF4J `Sail` calls once per named graph paid for every term
    /// in the file to answer a handful of rows. Measured on `cordis.rete`
    /// (801 MB, a 417 MB dictionary) before the fix: a 15-row answer read
    /// 416 MB and peaked at 2.5 GB RSS. The fixture below is the same shape in
    /// miniature — long literals so the dictionary dominates the file — and the
    /// assertion is the invariant that regressed: bytes read must stay well
    /// under the dictionary section. Lazy answers are compared against eager
    /// throughout: cheaper is only interesting if it is also correct.
    #[test]
    fn bounded_query_in_graph_does_not_fault_the_whole_dictionary() {
        use crate::reader::{CountingReader, SliceReader};

        // Long, distinct, poorly-compressible object literals: the dictionary is
        // the payload here, exactly as on a graph that stores abstracts or
        // embedded media. Repeating one filler string would not do — front
        // coding plus zstd shrink 2000 near-identical literals to ~6 KB, which
        // is smaller than the index and makes the measurement meaningless.
        let payload = |i: u32| -> String {
            let mut s = String::with_capacity(800);
            let mut x = i as u64 ^ 0x9e37_79b9_7f4a_7c15;
            while s.len() < 800 {
                x = x
                    .wrapping_mul(6364136223846793005)
                    .wrapping_add(1442695040888963407);
                s.push_str(&format!("{:016x}", x ^ (x >> 29)));
            }
            s
        };
        // Half the quads go to the named graph, and the two halves are kept
        // lexically apart (`a…` / `b…`) so each lands in its own dictionary
        // chunks — the real layout on a quads file whose graphs use different
        // IRI namespaces, e.g. `cordis.rete`. Interleaving them instead would
        // put a term of both graphs in every chunk, and then no per-graph
        // access pattern could avoid faulting the whole dictionary.
        let quads: Vec<(String, String, String, bool)> = (0..2000u32)
            .map(|i| {
                let named = i % 2 == 0;
                let ns = if named { 'a' } else { 'b' };
                (
                    format!("<http://ex/{ns}/s/{i:04}>"),
                    "<http://ex/abstract>".to_string(),
                    format!("\"{ns}{} number {i}\"", payload(i)),
                    named,
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o, _) in &quads {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut def = GraphIndexBuilder::new().with_tile_budget(256);
        let mut g1 = GraphIndexBuilder::new().with_tile_budget(256);
        for (s, p, o, named) in &quads {
            let t = dict.encode(s, p, o).unwrap();
            if *named {
                g1.push(t);
            } else {
                def.push(t);
            }
        }
        let named = vec![("http://ex/g1".to_string(), g1.build())];
        let bytes = write_dataset(&dict, &def.build(), &named, true, &[], 0);

        let eager = Rete::open(&bytes).unwrap();
        let dict_len = eager.header().dictionary_len;

        // `probe` runs one closure against a COLD lazy open and reports the
        // bytes it faulted beyond the open itself.
        let leaked: &'static [u8] = Box::leak(bytes.clone().into_boxed_slice());
        let probe = |f: &dyn Fn(&Rete) -> Vec<TermTriple>| -> (Vec<TermTriple>, u64) {
            let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
            let lazy = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
            let before = reader.bytes_read();
            let out = f(&lazy);
            assert!(!lazy.index_incomplete(), "a chunk fetch failed");
            (out, reader.bytes_read() - before)
        };

        // 1. One bound subject in the named graph.
        let want = eager.query_in_graph(
            Some("http://ex/g1"),
            Some("<http://ex/a/s/0100>"),
            None,
            None,
        );
        assert_eq!(want.len(), 1, "fixture: expected exactly one match");
        let (got, pulled) = probe(&|r| {
            r.query_in_graph(
                Some("http://ex/g1"),
                Some("<http://ex/a/s/0100>"),
                None,
                None,
            )
        });
        assert_eq!(got, want, "lazy query_in_graph disagrees with eager");
        assert!(
            pulled * 4 < dict_len,
            "a 1-row query_in_graph faulted {pulled} B of a {dict_len} B dictionary — \
             it is prefetching the whole thing again"
        );

        // 2. A graph with NOTHING to resolve must not fault the dictionary.
        //    Both shapes below used to pull every chunk before returning an
        //    empty answer, and `rete export` hits the second one first on a
        //    quads file whose default graph is empty — on `cordis.rete` that
        //    was 415 MB read and 2.5 GB of peak RSS to emit zero triples. What
        //    is left is the named-graph directory walk it takes to learn the
        //    graph is absent at all; that is index, not dictionary.
        let (empty, q_pulled) =
            probe(&|r| r.query_in_graph(Some("http://ex/nope"), None, None, None));
        assert!(empty.is_empty());
        let (_, d_pulled) = probe(&|r| {
            let mut n = 0usize;
            r.dump_each(Some("http://ex/nope"), |_, _, _| n += 1);
            assert_eq!(n, 0, "an absent graph yielded triples");
            Vec::new()
        });
        assert_eq!(
            q_pulled, d_pulled,
            "query_in_graph and dump_each disagree on what an absent graph costs"
        );
        assert!(
            q_pulled * 4 < dict_len,
            "an absent graph faulted {q_pulled} B of a {dict_len} B dictionary"
        );

        // 3. Dumping ONE named graph costs that graph, not the whole file: the
        //    default graph's half of the dictionary must stay unfaulted.
        let want: Vec<TermTriple> = eager.dump(Some("http://ex/g1"));
        assert_eq!(want.len(), 1000);
        let (got, pulled) = probe(&|r| {
            let mut out = Vec::new();
            r.dump_each(Some("http://ex/g1"), |s, p, o| {
                out.push((s.to_string(), p.to_string(), o.to_string()))
            });
            out
        });
        assert_eq!(got, want, "lazy dump_each disagrees with eager dump");
        assert!(
            pulled * 3 < dict_len * 2,
            "dumping half the graph faulted {pulled} B of a {dict_len} B dictionary — \
             the other graph's chunks are being pulled in too"
        );
    }

    /// Build a multi-chunk single-graph ranged file image for the eviction
    /// tests: 4000 distinct ~70-byte object literals overflow the 64 KiB
    /// dictionary chunk budget into several chunks, and one multi-KiB literal
    /// forces a large run/chunk boundary — the shape a tiny budget must survive.
    #[cfg(test)]
    fn build_multichunk_image() -> Vec<u8> {
        use crate::index::PermSet;
        let mut db = DictionaryBuilder::new();
        let mut triples: Vec<(String, String, String)> = (0..4000u32)
            .map(|i| {
                (
                    format!("<http://ex/s/{i:07}>"),
                    format!("<http://ex/p/{}>", i % 8),
                    format!("\"object literal number {i:07} with padding text to widen the term\""),
                )
            })
            .collect();
        triples.push((
            "<http://ex/s/big>".to_string(),
            "<http://ex/p/big>".to_string(),
            format!("\"{}\"", "Z".repeat(8000)),
        ));
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut idx = GraphIndexBuilder::new()
            .with_tile_budget(64)
            .with_perms(PermSet::ALL);
        for (s, p, o) in &triples {
            idx.push(dict.encode(s, p, o).unwrap());
        }
        write_dataset(&dict, &idx.build(), &[], true, &[], 0)
    }

    /// **Bounded-export phase 2: eviction is byte-transparent, and progress is
    /// guaranteed at any cap.** A cap far below the decompressed dictionary
    /// forces the chunk cache to evict during a full dump, yet the dump is
    /// byte-for-byte the unlimited-cap dump — the `Arc` handout keeps every
    /// chunk alive across its one decode, so eviction never drops bytes in use.
    /// A 1-byte cap (smaller than any single chunk, so every insert evicts
    /// itself immediately) still completes with identical output: it is the
    /// handout invariant, not residency, that makes a window make progress.
    #[test]
    fn tiny_dict_cache_evicts_yet_dump_is_byte_identical() {
        use crate::reader::SliceReader;
        let leaked: &'static [u8] = Box::leak(build_multichunk_image().into_boxed_slice());
        let dump = |cap: u64| -> (
            Vec<(String, String, String)>,
            crate::chunk_cache::CacheStats,
        ) {
            let rete =
                Rete::open_ranged_lazy_with(SliceReader::new(leaked), HEADER_LEN as u64).unwrap();
            rete.dict.set_cache_cap(cap);
            let mut out = Vec::new();
            rete.dump_filtered_each(None, None, None, None, |s, p, o| {
                out.push((s.to_string(), p.to_string(), o.to_string()))
            });
            assert!(
                !rete.index_incomplete(),
                "no lazy fault should fail at cap {cap}"
            );
            let stats = rete.dict_cache_stats();
            (out, stats)
        };

        let (unlimited, us) = dump(u64::MAX);
        assert_eq!(unlimited.len(), 4001, "every triple dumped");
        assert_eq!(us.evictions, 0, "unlimited cap evicts nothing");

        // A cap far below the decompressed dictionary: eviction happens, output
        // unchanged.
        let (tiny, ts) = dump(128 * 1024);
        assert_eq!(tiny, unlimited, "128 KiB-cap dump differs from unlimited");
        assert!(ts.evictions > 0, "a tiny cap must evict (stats {ts:?})");

        // Progress guarantee: a 1-byte cap still completes, byte-identical.
        let (starved, ss) = dump(1);
        assert_eq!(starved, unlimited, "1-byte-cap dump differs from unlimited");
        assert!(
            ss.evictions > 0,
            "1-byte cap evicts every insert (stats {ss:?})"
        );
    }

    /// **The budget pays for the open's fixed directories.** A ranged open holds
    /// one descriptor per dictionary chunk and per index tile for its whole
    /// life, outside every cache — 88 MB on the 14.75 GiB openaire-relation,
    /// 224 MB on epfl-infoscience. `set_memory_budget` used to give the caches
    /// the whole budget on top of that; it now measures the directories
    /// ([`Rete::fixed_overhead`]) and takes them out of the dictionary share, so
    /// caps + directories stay within the total. This checks the arithmetic on
    /// a many-chunk file, the 64 MiB floor, the unlimited pass-through, and that
    /// a dump under the capped budget keeps the dictionary cache within its
    /// (net) share.
    #[test]
    fn memory_budget_charges_the_fixed_directories() {
        use crate::reader::SliceReader;
        let leaked: &'static [u8] = Box::leak(build_multichunk_image().into_boxed_slice());
        let rete =
            Rete::open_ranged_lazy_with(SliceReader::new(leaked), HEADER_LEN as u64).unwrap();

        let fixed = rete.fixed_overhead();
        // Every chunk and every tile has a descriptor; a multi-chunk dictionary
        // and a 64-triple tile budget make both directories non-trivial.
        assert!(
            fixed.dict_directory > 0 && fixed.index_directory > 0,
            "{fixed:?}"
        );
        assert_eq!(fixed.named_graphs, 0, "no named graphs in this file");
        assert_eq!(
            fixed.total(),
            fixed.dict_directory + fixed.index_directory + fixed.named_graphs
        );

        // A budget well above the floor: the dictionary share is the plain
        // split less the directories, exactly.
        let total: u64 = 512 << 20;
        let applied = rete.set_memory_budget(Some(total));
        let plain = split_memory_budget(total);
        assert_eq!(applied.dict_cache, plain.dict_cache - fixed.total());
        assert_eq!(rete.dict_cache_cap(), applied.dict_cache);
        assert_eq!(applied.tile_cache, plain.tile_cache);
        assert_eq!(applied.block_cache, plain.block_cache);
        assert!(
            applied.dict_cache + applied.tile_cache + applied.block_cache + fixed.total() <= total,
            "caps + fixed directories exceed the budget: {applied:?} + {fixed:?} > {total}"
        );

        // A budget whose share would fall under the floor keeps the floor.
        let applied = rete.set_memory_budget(Some(1 << 20));
        assert_eq!(applied.dict_cache, MIN_DICT_CACHE_CAP);

        // Unlimited stays unlimited: nothing is subtracted from u64::MAX.
        let applied = rete.set_memory_budget(None);
        assert_eq!(applied.dict_cache, u64::MAX);
        assert_eq!(rete.dict_cache_cap(), u64::MAX);

        // Under a cap smaller than the decompressed dictionary, a full dump
        // keeps the cache within it.
        let rete =
            Rete::open_ranged_lazy_with(SliceReader::new(leaked), HEADER_LEN as u64).unwrap();
        rete.dict.set_cache_cap(128 * 1024);
        let mut rows = 0usize;
        rete.dump_filtered_each(None, None, None, None, |_, _, _| rows += 1);
        assert_eq!(rows, 4001);
        let s = rete.dict_cache_stats();
        assert!(s.evictions > 0, "the cap must bind: {s:?}");
        // One oversized chunk may sit alone above the cap (the handout
        // invariant); otherwise residency is within it.
        assert!(
            s.entries <= 1 || s.resident_bytes <= 128 * 1024,
            "dictionary cache over its cap after the dump: {s:?}"
        );
    }

    /// **Bounded-export phase 2: per-graph index release.** After a named
    /// graph's slot is exported, [`Rete::release_named_graph`] drops its decoded
    /// index (and its tiles) so a many-graph dump holds one graph's index at a
    /// time, not all of them. The graph re-opens lazily if touched again.
    #[test]
    fn releasing_a_named_graph_drops_and_reopens_its_index() {
        use crate::index::PermSet;
        use crate::reader::SliceReader;
        let mut db = DictionaryBuilder::new();
        let all: Vec<(String, String, String)> = (0..40u32)
            .map(|i| {
                (
                    format!("<http://ex/s{}>", i % 7),
                    format!("<http://ex/p{}>", i % 3),
                    format!("<http://ex/o{}>", i % 5),
                )
            })
            .collect();
        for (s, p, o) in &all {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mk = |take: fn(u32) -> bool| {
            let mut g = GraphIndexBuilder::new()
                .with_tile_budget(16)
                .with_perms(PermSet::ALL);
            for (i, (s, p, o)) in all.iter().enumerate() {
                if take(i as u32) {
                    g.push(dict.encode(s, p, o).unwrap());
                }
            }
            g.build()
        };
        let def = mk(|_| true);
        let g1 = mk(|i| i % 2 == 0);
        let g2 = mk(|i| i % 3 == 0);
        let image = write_dataset(
            &dict,
            &def,
            &[
                ("<http://ex/g1>".to_string(), g1),
                ("<http://ex/g2>".to_string(), g2),
            ],
            true,
            &[],
            0,
        );
        let leaked: &'static [u8] = Box::leak(image.into_boxed_slice());
        let mut rete =
            Rete::open_ranged_lazy_with(SliceReader::new(leaked), HEADER_LEN as u64).unwrap();

        let opened = |r: &Rete| -> usize {
            match &r.named_graphs {
                NamedGraphsSlot::Lazy(l) => {
                    let mut n = 0;
                    l.for_each_opened(|_| n += 1);
                    n
                }
                _ => 0,
            }
        };

        assert_eq!(opened(&rete), 0, "nothing opened before first touch");
        // Touching g1 opens its index.
        assert!(rete.graph_index("<http://ex/g1>").is_some());
        assert_eq!(opened(&rete), 1, "g1 opened");
        // Release it: the index is dropped.
        rete.release_named_graph("<http://ex/g1>");
        assert_eq!(opened(&rete), 0, "g1 released");
        // Releasing an unknown / already-released graph is a no-op.
        rete.release_named_graph("<http://ex/absent>");
        rete.release_named_graph("<http://ex/g1>");
        assert_eq!(opened(&rete), 0);
        // The graph re-opens lazily on the next access.
        assert!(rete.graph_index("<http://ex/g1>").is_some());
        assert_eq!(opened(&rete), 1, "g1 re-opened after release");
    }

    /// **The filtered-dump correctness invariant** (#117 point 1): for every
    /// graph and every one of the eight bound/unbound shapes,
    /// `dump_filtered_each` must return *exactly* the quads `dump_each` returns,
    /// filtered — no more, and above all no fewer.
    ///
    /// "No fewer" is the whole risk. The speedup comes from *not fetching* tiles
    /// a synopsis says cannot match, and a pruning bug does not crash, it
    /// silently returns a shorter answer. So the oracle here is the unfiltered
    /// dump with a plain Rust `retain` over it — the thing the filter is meant
    /// to be a cheaper spelling of — and it is checked on every open path, since
    /// the eager path prunes with a different code path than the lazy one.
    ///
    /// It runs on a `PermSet::CORE` (`--permutations 3`) file as well as a
    /// six-permutation one. Every shape routes inside CORE — `perm_routing_never_leaves_core`
    /// proves the routing table does — so the two must agree row for row, and if
    /// a future shape ever routed outside CORE this test fails on the three-perm
    /// build rather than silently returning nothing from an absent section.
    #[test]
    fn filtered_dump_is_exactly_the_unfiltered_dump_filtered() {
        use crate::index::PermSet;
        use crate::reader::SliceReader;

        let terms = |i: u32| {
            (
                format!("<http://ex/s{}>", i % 11),
                format!("<http://ex/p{}>", i % 3),
                // Mix IRIs and literals in the object column: a literal lives in
                // a different dictionary section than a node, and the object
                // filter has to resolve through the right one.
                if i.is_multiple_of(4) {
                    format!("\"lit {}\"@en", i % 5)
                } else {
                    format!("<http://ex/o{}>", i % 7)
                },
            )
        };
        let build = |perms: PermSet| {
            let mut db = DictionaryBuilder::new();
            let all: Vec<_> = (0..90u32).map(terms).collect();
            for (s, p, o) in &all {
                db.observe(s, p, o);
            }
            let dict = db.build();
            let mut def = GraphIndexBuilder::new()
                .with_tile_budget(16)
                .with_perms(perms);
            let mut g1 = GraphIndexBuilder::new()
                .with_tile_budget(16)
                .with_perms(perms);
            for (i, (s, p, o)) in all.iter().enumerate() {
                let t = dict.encode(s, p, o).unwrap();
                // Deliberately overlapping, not disjoint: every second triple is
                // in both graphs, so a filter that leaked across graphs would
                // still look plausible on counts alone.
                if i % 2 == 0 {
                    g1.push(t);
                }
                def.push(t);
            }
            write_dataset(
                &dict,
                &def.build(),
                &[("<http://ex/g1>".to_string(), g1.build())],
                true,
                &[],
                0,
            )
        };

        let shapes: Vec<(Option<&str>, Option<&str>, Option<&str>)> = vec![
            (None, None, None),
            (Some("<http://ex/s3>"), None, None),
            (None, Some("<http://ex/p1>"), None),
            (None, None, Some("<http://ex/o5>")),
            (None, None, Some("\"lit 0\"@en")),
            (Some("<http://ex/s3>"), Some("<http://ex/p0>"), None),
            (Some("<http://ex/s4>"), None, Some("<http://ex/o4>")),
            (None, Some("<http://ex/p1>"), Some("<http://ex/o5>")),
            (
                Some("<http://ex/s3>"),
                Some("<http://ex/p0>"),
                Some("<http://ex/o3>"),
            ),
            // Terms the dictionary has never seen, in each position: these must
            // return nothing, not everything (an unresolvable bound term must
            // not silently degrade to "unbound").
            (Some("<http://ex/nope>"), None, None),
            (None, Some("<http://ex/nope>"), None),
            (None, None, Some("<http://ex/nope>")),
        ];

        let mut any_pruned = false;
        for perms in [PermSet::ALL, PermSet::CORE] {
            let image = build(perms);
            let leaked: &'static [u8] = Box::leak(image.clone().into_boxed_slice());
            let opens: Vec<(&str, Rete)> = vec![
                ("resident", Rete::open(&image).unwrap()),
                (
                    "ranged",
                    Rete::open_ranged(&SliceReader::new(leaked)).unwrap(),
                ),
                (
                    "lazy",
                    Rete::open_ranged_lazy_with(SliceReader::new(leaked), HEADER_LEN as u64)
                        .unwrap(),
                ),
            ];
            for graph in [None, Some("<http://ex/g1>"), Some("<http://ex/absent>")] {
                // The oracle: the unfiltered dump, filtered in Rust.
                let full: Vec<TermTriple> = {
                    let mut v = Vec::new();
                    Rete::open(&image).unwrap().dump_each(graph, |s, p, o| {
                        v.push((s.to_string(), p.to_string(), o.to_string()))
                    });
                    v.sort();
                    v
                };
                for &(s, p, o) in &shapes {
                    let mut want = full.clone();
                    want.retain(|(ts, tp, to)| {
                        s.is_none_or(|x| x == ts)
                            && p.is_none_or(|x| x == tp)
                            && o.is_none_or(|x| x == to)
                    });
                    for (path, rete) in &opens {
                        let mut got = Vec::new();
                        rete.dump_filtered_each(graph, s, p, o, |s, p, o| {
                            got.push((s.to_string(), p.to_string(), o.to_string()))
                        });
                        got.sort();
                        assert_eq!(
                            got,
                            want,
                            "{path}/{perms:?} graph={graph:?} pattern={:?} — filtered dump \
                             is not the unfiltered dump filtered",
                            (s, p, o)
                        );
                        assert!(!rete.index_incomplete(), "{path}: a fetch failed");
                    }
                    // …and the plan must agree with what the dump actually did:
                    // an empty answer means either no scan at all, or a scan
                    // whose admitted tiles simply held nothing.
                    let plan = opens[2].1.dump_plan(graph, s, p, o);
                    if graph == Some("<http://ex/absent>")
                        || [s, p, o].contains(&Some("<http://ex/nope>"))
                    {
                        assert!(
                            plan.scan.is_none(),
                            "an unmatchable dump still planned a scan: {:?}",
                            (graph, s, p, o)
                        );
                    } else {
                        let scan = plan.scan.expect("a matchable dump plans a scan");
                        assert!(
                            PermSet::CORE.contains(scan.permutation),
                            "a dump routed to {:?}, outside PermSet::CORE — a \
                             --permutations 3 file has no such section",
                            scan.permutation
                        );
                        assert!(scan.tiles_admitted <= scan.tiles_routed);
                        assert!(scan.tiles_routed <= scan.tiles_total);
                        assert!(scan.tile_bytes <= scan.section_bytes);
                        if scan.tiles_admitted < scan.tiles_total {
                            any_pruned = true;
                        }
                    }
                }
            }
        }
        assert!(
            any_pruned,
            "no shape pruned a single tile — the fixture is too small to be \
             measuring anything"
        );
    }

    /// The point of the filter: a predicate-scoped dump of a lazily range-read
    /// file must **fetch less** than the same graph's full dump, not merely
    /// return less.
    ///
    /// The fixture is the shape the win shows on — many tiles, and a predicate
    /// whose triples live in a minority of them — so the assertion can be about
    /// bytes rather than about the code path being taken on faith. Measured on
    /// the real thing (`cordis.rete`, 801 MB): one predicate of one named graph
    /// read 16.0 MB where the graph's full dump read 375.8 MB.
    #[test]
    fn a_predicate_scoped_dump_fetches_less_than_the_graph() {
        use crate::reader::{CountingReader, SliceReader};

        // 200 subjects × 20 predicates, tiled small so there are many tiles, and
        // one distinct object per cell so that a predicate slice needs a
        // twentieth of the object dictionary rather than all of it — otherwise
        // the dictionary, which this change does not prune, swamps the index
        // saving the test is about.
        let mut db = DictionaryBuilder::new();
        let mut all = Vec::new();
        for s in 0..200u32 {
            for p in 0..20u32 {
                let t = (
                    format!("<http://ex/s/{s:04}>"),
                    format!("<http://ex/p/{p:02}>"),
                    format!("\"object {s:04}/{p:02}\""),
                );
                db.observe(&t.0, &t.1, &t.2);
                all.push(t);
            }
        }
        let dict = db.build();
        let mut ib = GraphIndexBuilder::new().with_tile_budget(64);
        for (s, p, o) in &all {
            ib.push(dict.encode(s, p, o).unwrap());
        }
        let image = write_dataset(&dict, &ib.build(), &[], false, &[], 0);
        let leaked: &'static [u8] = Box::leak(image.clone().into_boxed_slice());

        // Bytes faulted past the open, for one dump.
        let probe = |s: Option<&str>, p: Option<&str>, o: Option<&str>| -> (usize, u64) {
            let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
            let lazy = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
            let before = reader.bytes_read();
            let mut n = 0usize;
            lazy.dump_filtered_each(None, s, p, o, |_, _, _| n += 1);
            assert!(!lazy.index_incomplete());
            (n, reader.bytes_read() - before)
        };

        let (full_rows, full_bytes) = probe(None, None, None);
        let (pred_rows, pred_bytes) = probe(None, Some("<http://ex/p/07>"), None);
        let (subj_rows, subj_bytes) = probe(Some("<http://ex/s/0021>"), None, None);
        assert_eq!(full_rows, 4000);
        assert_eq!(pred_rows, 200, "one predicate covers every subject once");
        assert_eq!(subj_rows, 20);
        // True in any build: a slice fetches strictly less than the graph.
        assert!(
            pred_bytes < full_bytes && subj_bytes < full_bytes,
            "a slice fetched {pred_bytes} / {subj_bytes} B where the whole graph fetched \
             {full_bytes} B — the scan is not being pruned at all"
        );
        // The SIZE of the win is a property of the FILE, not of this change: it is
        // the index share of what a dump reads, and the dictionary — which no
        // filter prunes — is the rest. With the default `compression` feature the
        // dictionary chunk bodies are zstd-compressed and the slice costs about a
        // tenth of the graph (measured here: 1,565 B for the predicate and 864 B
        // for the subject, against 15,714 B). Built `--no-default-features` those
        // same chunks are stored RAW, so resolving 200 rows' terms dominates and
        // the identical, identically-pruned scan costs 22,225 B of 40,165 — 55%.
        // Asserting the strong ratio unconditionally would be asserting that zstd
        // is enabled; the index-side prune is checked below and holds either way.
        #[cfg(feature = "compression")]
        assert!(
            pred_bytes * 4 < full_bytes && subj_bytes * 4 < full_bytes,
            "a 1-in-20 predicate slice fetched {pred_bytes} B and one subject \
             {subj_bytes} B where the whole graph fetched {full_bytes} B"
        );

        // And the plan predicted the index side of it without fetching a tile.
        let reader = std::sync::Arc::new(CountingReader::new(SliceReader::new(leaked)));
        let lazy = Rete::open_ranged_lazy_with(reader.clone(), HEADER_LEN as u64).unwrap();
        let before = reader.bytes_read();
        let plan = lazy
            .dump_plan(None, None, Some("<http://ex/p/07>"), None)
            .scan
            .expect("a known predicate plans a scan");
        assert!(
            reader.bytes_read() - before < 64 * 1024,
            "planning fetched {} B — it is supposed to read directories, not tiles",
            reader.bytes_read() - before
        );
        assert!(plan.tiles_admitted < plan.tiles_total);
        // The index side on its own, with the dictionary's share taken out: one
        // predicate of twenty routes to a handful of POS tiles. (Measured here:
        // the whole dump faults 15,714 B, the predicate slice 1,565 B and one
        // subject 864 B — a 10x and an 18x, most of what is left being the
        // dictionary this change does not prune.)
        assert!(
            plan.tile_bytes * 5 < plan.section_bytes,
            "one predicate of twenty planned {} B of a {} B section",
            plan.tile_bytes,
            plan.section_bytes
        );
    }

    #[test]
    fn query_quads_tags_every_graph() {
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in [("Alice", "knows", "Bob"), ("Alice", "knows", "Dave")] {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut def = GraphIndexBuilder::new();
        def.push(dict.encode("Alice", "knows", "Bob").unwrap());
        let mut g1 = GraphIndexBuilder::new();
        g1.push(dict.encode("Alice", "knows", "Dave").unwrap());
        let named = vec![("http://ex/g1".to_string(), g1.build())];
        let bytes = write_dataset(&dict, &def.build(), &named, true, &[], 0);
        let rete = Rete::open(&bytes).unwrap();

        // `Alice knows ?` spans both graphs; each match carries its graph tag.
        let quads = rete.query_quads(Some("Alice"), Some("knows"), None);
        assert_eq!(quads.len(), 2);
        assert_eq!(
            quads[0],
            (("Alice".into(), "knows".into(), "Bob".into()), None)
        );
        assert_eq!(
            quads[1],
            (
                ("Alice".into(), "knows".into(), "Dave".into()),
                Some("http://ex/g1".to_string())
            )
        );

        // A bound term absent from the dictionary yields nothing, in any graph.
        assert!(rete.query_quads(Some("Nobody"), None, None).is_empty());
    }

    #[test]
    fn pyramid_meta_round_trips_in_file() {
        let rete = Rete::open(&build_image()).unwrap();
        let pyr = rete.pyramid().expect("file has a pyramid");
        // Summary covers all 3 triples by count; tiles are not stored in v0.
        let total: u32 = pyr.summary.iter().map(|e| e.count).sum();
        assert_eq!(total, 3);
        assert!(!pyr.summary.is_empty());
        assert!(pyr.tiles.is_empty());
    }

    #[test]
    fn schema_pyramid_round_trips_through_file_index_free() {
        use crate::reader::{CountingReader, SliceReader};
        let sub = "<http://www.w3.org/2000/01/rdf-schema#subClassOf>";
        let q = |s: &str, p: &str, o: &str| {
            (s.to_string(), p.to_string(), o.to_string(), None::<String>)
        };
        // Astronomer ⊑ Scientist ⊑ Person ⊑ Agent, instances at the leaves.
        let quads = vec![
            q("<a>", RDF_TYPE, "<Astronomer>"),
            q("<b>", RDF_TYPE, "<Astronomer>"),
            q("<c>", RDF_TYPE, "<Person>"),
            q("<Astronomer>", sub, "<Scientist>"),
            q("<Scientist>", sub, "<Person>"),
            q("<Person>", sub, "<Agent>"),
            q("<a>", "<knows>", "<b>"),
            q("<b>", "<knows>", "<c>"),
        ];
        let (bytes, _) =
            crate::ingest::assemble_dataset_with_opts(quads, true, false, None, |_, _| Vec::new());

        // The v2 schema pyramid round-trips through the built file.
        let rete = Rete::open(&bytes).unwrap();
        let pyr = rete.pyramid().expect("pyramid present");
        assert!(!pyr.level_rollups.is_empty(), "schema pyramid shipped");
        assert!(pyr
            .class_hierarchy
            .iter()
            .any(|n| n.class == "<Agent>" && n.depth == 0));

        // It reads index-free: a SummaryView open never touches the index section.
        let r = CountingReader::new(SliceReader::new(&bytes));
        let view = SummaryView::open_ranged(&r).unwrap().unwrap();
        assert!(view.level_count() >= 2, "multi-level pyramid");
        let coarse = view.level_rollup(0).unwrap();
        assert!(
            coarse.classes.iter().any(|(c, _)| c == "<Agent>"),
            "coarsest level rolls up to the root Agent"
        );
        let h = Header::from_bytes(&bytes).unwrap();
        assert!(
            r.bytes_read() <= bytes.len() as u64 - h.root_dir_len,
            "summary read {} bytes; the {}-byte index section must be skipped",
            r.bytes_read(),
            h.root_dir_len
        );
    }

    #[test]
    fn predicate_totals_from_summary_only() {
        use crate::reader::SliceReader;
        // build_image: 2 `knows` triples + 1 `age` triple.
        let bytes = build_image();
        let reader = SliceReader::new(&bytes);
        let view = SummaryView::open_ranged(&reader).unwrap().unwrap();
        assert_eq!(view.predicate_total("knows"), 2);
        assert_eq!(view.predicate_total("age"), 1);
        assert_eq!(view.predicate_total("missing"), 0);
        let totals = view.predicate_totals();
        assert_eq!(totals[0], ("knows".to_string(), 2)); // sorted by count desc
    }

    #[test]
    fn query_patterns_resolve_to_terms() {
        let rete = Rete::open(&build_image()).unwrap();

        // All triples.
        assert_eq!(rete.query(None, None, None).len(), 3);

        // Subject bound.
        let mut alice = rete.query(Some("Alice"), None, None);
        alice.sort();
        assert_eq!(
            alice,
            vec![
                ("Alice".into(), "age".into(), "30".into()),
                ("Alice".into(), "knows".into(), "Bob".into()),
            ]
        );

        // Predicate bound.
        assert_eq!(rete.query(None, Some("knows"), None).len(), 2);

        // Full triple, present and absent.
        assert_eq!(
            rete.query(Some("Bob"), Some("knows"), Some("Carol")),
            vec![("Bob".into(), "knows".into(), "Carol".into())]
        );
        assert!(rete.query(Some("Nobody"), None, None).is_empty());
        assert!(rete.query(None, Some("likes"), None).is_empty());
    }

    #[test]
    fn query_provenance_reports_terms_ids_sections_and_index_choice() {
        let bytes = build_image();
        let rete = Rete::open(&bytes).unwrap();

        let mut matches = rete.query_with_provenance(None, Some("knows"), None);
        matches.sort_by(|a, b| a.terms.cmp(&b.terms));

        assert_eq!(matches.len(), 2);
        assert_eq!(
            matches[0].terms,
            ("Alice".into(), "knows".into(), "Bob".into())
        );
        assert_eq!(
            matches[0].ids,
            rete.dictionary().encode("Alice", "knows", "Bob").unwrap()
        );
        assert_eq!(matches[0].graph.as_deref(), None);
        assert_eq!(
            matches[0].matched_pattern,
            (None, Some(matches[0].ids.1), None)
        );
        assert_eq!(
            matches[0].index_permutation,
            crate::index::IndexPermutation::Pos
        );

        let h = rete.header();
        assert_eq!(matches[0].dictionary_range.offset, h.dictionary_offset);
        assert_eq!(matches[0].dictionary_range.len, h.dictionary_len);
        assert_eq!(matches[0].index_range.offset, h.root_dir_offset);
        assert_eq!(matches[0].index_range.len, h.root_dir_len);
        assert!(
            matches[0].index_section_range.offset > h.root_dir_offset,
            "POS is section 1, so its payload starts after the container header and SPO payload"
        );
        assert!(matches[0].index_section_range.len > 0);
        assert!(matches[0].index_section_range.end() <= matches[0].index_range.end());
        assert!(matches[0].index_section_range.len < matches[0].index_range.len);
        assert_eq!(
            matches[0].pyramid_range.as_ref().map(|r| (r.offset, r.len)),
            Some((h.pyramid_meta_offset, h.pyramid_meta_len))
        );
        // Tiled (v0.2) files report the physical tile holding the match; its
        // compressed byte range nests inside the selected section payload.
        let tile_range = matches[0].tile_range.expect("tiled file reports a tile");
        assert!(matches[0]
            .tile
            .as_deref()
            .unwrap()
            .starts_with(matches[0].index_permutation.name()));
        assert!(matches[0].index_section_range.offset <= tile_range.offset);
        assert!(tile_range.end() <= matches[0].index_section_range.end());
    }

    /// Build an in-memory `.rete` with `n` labeled subjects: each carries an
    /// `rdfs:label` literal drawn from `WORDS` (a word prefix selects ~1/|WORDS|
    /// of them) plus one extra edge so the subject has a degree to rank by.
    fn build_labeled(n: usize) -> Vec<u8> {
        const LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";
        const WORDS: &[&str] = &[
            "alanine",
            "benzene",
            "glucose",
            "dextrose",
            "ethanol",
            "formate",
            "heptane",
            "isoleucine",
        ];
        let triples: Vec<(String, String, String)> = (0..n)
            .flat_map(|i| {
                let s = format!("<http://ex/e{i}>");
                let w = WORDS[i % WORDS.len()];
                [
                    (s.clone(), LABEL.to_string(), format!("\"{w}-{i:06}\"")),
                    (
                        s,
                        "<http://ex/p>".to_string(),
                        format!("<http://ex/c{}>", i % 64),
                    ),
                ]
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let ids: Vec<(u32, u32, u32)> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let mut ib = GraphIndexBuilder::new();
        for &t in &ids {
            ib.push(t);
        }
        let (meta, levels) = build_pyramid_meta(&dict, &ids, DEFAULT_TILE_BUDGET);
        write_file(&dict, &ib.build(), false, &meta, levels)
    }

    #[test]
    fn prefix_search_matches_a_filter_scan() {
        // 800 < the 8192 label-index cap, so the index is COMPLETE — every label
        // is present and the two paths must return the exact same subject set.
        let bytes = build_labeled(800);
        let rete = Rete::open(&bytes).unwrap();
        let idx_subjects: std::collections::BTreeSet<String> = rete
            .prefix_search("glucose", 10_000)
            .into_iter()
            .map(|(_label, subject)| subject)
            .collect();
        // The same selection via a SPARQL FILTER scan over every label literal.
        let q = "SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l \
                 FILTER(STRSTARTS(LCASE(?l), \"glucose\")) }";
        let crate::QueryOutput::Select(_, rows) = crate::eval_query(&rete, q).unwrap() else {
            panic!("expected SELECT");
        };
        let scan_subjects: std::collections::BTreeSet<String> =
            rows.iter().map(|r| r.get("s").cloned().unwrap()).collect();
        assert_eq!(idx_subjects, scan_subjects, "index agrees with the scan");
        assert_eq!(
            idx_subjects.len(),
            100,
            "800/8 words = 100 glucose-* labels"
        );
    }

    /// A legacy (pyramid-block) label search resolves its hits' subjects in one
    /// batched dictionary read on a lazy open — the label-search twin of the
    /// full-text hits' batch — instead of one dependent read per chunk.
    #[test]
    fn legacy_label_hits_resolve_in_one_batched_read() {
        use std::sync::{Arc, Mutex};
        type CallLog = Arc<Mutex<Vec<Vec<(u64, u64)>>>>;
        #[derive(Clone)]
        struct Calls(Arc<Vec<u8>>, CallLog);
        impl crate::RangeReader for Calls {
            fn len(&self) -> u64 {
                self.0.len() as u64
            }
            fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
                self.1.lock().unwrap().push(vec![(offset, len)]);
                crate::SliceReader::new(&self.0).read_at(offset, len)
            }
            fn read_many(&self, ranges: &[(u64, u64)]) -> std::io::Result<Vec<Vec<u8>>> {
                self.1.lock().unwrap().push(ranges.to_vec());
                let r = crate::SliceReader::new(&self.0);
                ranges.iter().map(|&(o, l)| r.read_at(o, l)).collect()
            }
        }
        let bytes = build_labeled(20_000);
        let h = Header::from_bytes(&bytes).unwrap();
        let (d0, dl) = (h.dictionary_offset, h.dictionary_len);
        let want = Rete::open(&bytes).unwrap().prefix_search("glucose", 1000);
        assert_eq!(want.len(), 1000);
        for search_view in [false, true] {
            let calls = Calls(Arc::new(bytes.clone()), Arc::new(Mutex::new(Vec::new())));
            let got = if search_view {
                let view = SearchView::open_ranged_with(calls.clone(), HEADER_LEN as u64).unwrap();
                calls.1.lock().unwrap().clear();
                view.prefix_search("glucose", 1000)
            } else {
                let rete = Rete::open_ranged_lazy_with(calls.clone(), HEADER_LEN as u64).unwrap();
                calls.1.lock().unwrap().clear();
                rete.prefix_search("glucose", 1000)
            };
            assert_eq!(got, want, "search view = {search_view}");
            let dict_reads = calls
                .1
                .lock()
                .unwrap()
                .iter()
                .filter(|c| c.iter().any(|&(o, l)| o < d0 + dl && d0 < o + l))
                .count();
            assert_eq!(dict_reads, 1, "search view = {search_view}");
        }
    }

    /// Latency: the binary-search label index vs the FILTER scan it replaces.
    /// Ignored by default (timing-sensitive); run with
    /// `cargo test -p rete-core -- --ignored --nocapture bench_prefix_search`.
    #[test]
    #[ignore]
    fn bench_prefix_search_vs_filter_scan() {
        use std::time::Instant;
        let n = 6000; // < the 8192 cap, so both paths return identical sets
        let bytes = build_labeled(n);
        let rete = Rete::open(&bytes).unwrap();
        let q = "SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l \
                 FILTER(STRSTARTS(LCASE(?l), \"glucose\")) }";
        let reps = 200;
        let idx_n = rete.prefix_search("glucose", 100_000).len();
        let t = Instant::now();
        for _ in 0..reps {
            std::hint::black_box(rete.prefix_search("glucose", 100_000));
        }
        let idx_ms = t.elapsed().as_secs_f64() * 1000.0 / reps as f64;
        let t = Instant::now();
        for _ in 0..reps {
            let _ = std::hint::black_box(crate::eval_query(&rete, q).unwrap());
        }
        let scan_ms = t.elapsed().as_secs_f64() * 1000.0 / reps as f64;
        println!(
            "label prefix search over {n} labeled subjects ({idx_n} matches): \
             index {idx_ms:.4} ms vs FILTER scan {scan_ms:.3} ms ({:.0}× faster)",
            scan_ms / idx_ms
        );
    }

    /// Latency: the TEXT_INDEX word search vs the `FILTER(CONTAINS(?l, …))` scan
    /// it replaces. Ignored by default (timing-sensitive); run with
    /// `cargo test -p rete-core -- --ignored --nocapture bench_text_search`.
    #[test]
    #[ignore]
    fn bench_text_search_vs_contains_scan() {
        use std::time::Instant;
        const LABEL: &str = "<http://www.w3.org/2000/01/rdf-schema#label>";
        const WORDS: &[&str] = &[
            "alanine",
            "benzene",
            "glucose",
            "dextrose",
            "ethanol",
            "formate",
            "heptane",
            "isoleucine",
        ];
        let n = 6000;
        let triples: Vec<(String, String, String)> = (0..n)
            .map(|i| {
                (
                    format!("<http://ex/e{i}>"),
                    LABEL.to_string(),
                    format!("\"{} sample number {i:06}\"", WORDS[i % WORDS.len()]),
                )
            })
            .collect();
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in &triples {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let ids: Vec<(u32, u32, u32)> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let mut ib = GraphIndexBuilder::new();
        for &t in &ids {
            ib.push(t);
        }
        let ti = compute_text_index(&dict, &ids);
        let bytes = write_dataset_with_metadata(&dict, &ib.build(), &[], false, &[], 0, &[], &ti);
        let rete = Rete::open(&bytes).unwrap();

        let q = "SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l \
                 FILTER(CONTAINS(LCASE(?l), \"glucose\")) }";
        let reps = 200;
        let idx_n = rete.text_search(&["glucose"], None, 100_000).len();
        let t = Instant::now();
        for _ in 0..reps {
            std::hint::black_box(rete.text_search(&["glucose"], None, 100_000));
        }
        let idx_ms = t.elapsed().as_secs_f64() * 1000.0 / reps as f64;
        let t = Instant::now();
        for _ in 0..reps {
            let _ = std::hint::black_box(crate::eval_query(&rete, q).unwrap());
        }
        let scan_ms = t.elapsed().as_secs_f64() * 1000.0 / reps as f64;
        println!(
            "text search over {n} literals ({idx_n} matches): \
             index {idx_ms:.4} ms vs FILTER(CONTAINS) scan {scan_ms:.3} ms ({:.0}× faster)",
            scan_ms / idx_ms
        );
    }

    /// Operational debugging harness for a REAL on-disk file (ignored; driven
    /// by env vars): step-by-step dump of a bound (p, o) POS routing.
    ///   RETE_DEBUG_FILE=<path.rete> RETE_DEBUG_P=<iri> RETE_DEBUG_O=<iri>
    #[cfg(unix)]
    #[test]
    #[ignore = "operational tool, driven by RETE_DEBUG_* env vars"]
    fn debug_bound_po_routing() {
        struct FR(std::fs::File);
        impl crate::RangeReader for FR {
            fn len(&self) -> u64 {
                self.0.metadata().map(|m| m.len()).unwrap_or(0)
            }
            fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::FileExt;
                    let mut buf = vec![0u8; len as usize];
                    self.0.read_exact_at(&mut buf, offset)?;
                    Ok(buf)
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::FileExt;
                    let mut buf = vec![0u8; len as usize];
                    let mut done = 0usize;
                    while done < buf.len() {
                        let n = self.0.seek_read(&mut buf[done..], offset + done as u64)?;
                        if n == 0 {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "eof",
                            ));
                        }
                        done += n;
                    }
                    Ok(buf)
                }
                #[cfg(not(any(unix, windows)))]
                {
                    let _ = (offset, len);
                    Err(std::io::Error::new(
                        std::io::ErrorKind::Unsupported,
                        "unsupported platform",
                    ))
                }
            }
        }
        let path = std::env::var("RETE_DEBUG_FILE").expect("RETE_DEBUG_FILE");
        let p_iri = std::env::var("RETE_DEBUG_P").expect("RETE_DEBUG_P");
        let o_iri = std::env::var("RETE_DEBUG_O").expect("RETE_DEBUG_O");
        let rete = Rete::open_ranged_lazy_with(
            std::sync::Arc::new(FR(std::fs::File::open(&path).unwrap())),
            HEADER_LEN as u64,
        )
        .unwrap();
        let pid = rete.dict.predicate_id(&p_iri).expect("p resolves");
        let oid = rete.dict.object_id(&o_iri).expect("o resolves");
        eprintln!("pid={pid} oid={oid}");
        let pattern = (None, Some(pid), Some(oid));
        let perm = GraphIndex::best_permutation(pattern);
        eprintln!("best_permutation = {}", perm.name());
        let si = perm.section_index();
        let tiles = &rete.index.sections[si];
        eprintln!("section {} tiles = {}", perm.name(), tiles.len());
        let [pa, pb, pc] = perm.order_pattern(pattern);
        eprintln!("permuted pattern pa={pa:?} pb={pb:?} pc={pc:?}");
        let (start, end) = rete.index.tile_span(si, pa);
        eprintln!("tile_span = [{start}, {end}) -> {} tiles", end - start);
        let mut admitted = 0usize;
        for (ti, t) in tiles.iter().enumerate().take(end).skip(start) {
            if t.syn_admits(pb, pc) {
                admitted += 1;
                if admitted <= 10 {
                    let (lo, hi) = t.leading_range();
                    eprintln!("  admit tile {ti}: a=[{lo},{hi}] syn={:?}", t.syn);
                }
            }
        }
        eprintln!("admitted {admitted} tile(s) by synopsis");
        let n = rete.index.scan_iter(pattern).count();
        eprintln!("scan_iter matches = {n}");
        let hi_res = rete.query(None, Some(&p_iri), Some(&o_iri));
        eprintln!("high-level query matches = {}", hi_res.len());
    }

    /// The header segment's LABEL and the span it describes must agree. They
    /// did not from v0.3 (which grew the header to 1 KiB) until this test: the
    /// label still said "fixed 128 bytes", the pre-v0.3 size, while the segment
    /// covered `HEADER_LEN` = 1024 — and that label is exactly what the file
    /// explorer shows someone inspecting a real file. Reading the size back out
    /// of the string is the point: it fails if anyone retypes the number
    /// instead of deriving it from `HEADER_LEN`.
    #[test]
    fn layout_header_label_matches_its_span() {
        let mut db = DictionaryBuilder::new();
        let mut triples = Vec::new();
        for i in 0..24u32 {
            let (s, p, o) = (
                format!("<http://ex/s{}>", i % 5),
                format!("<http://ex/p{}>", i % 3),
                format!("<http://ex/o{i}>"),
            );
            db.observe(&s, &p, &o);
            triples.push((s, p, o));
        }
        let dict = db.build();
        let ids: Vec<(u32, u32, u32)> = triples
            .iter()
            .map(|(s, p, o)| dict.encode(s, p, o).unwrap())
            .collect();
        let index = GraphIndexBuilder::from_triples(ids).build();
        let image = write_dataset_with_metadata(
            &dict,
            &index,
            &[],
            false,
            &[],
            0,
            br#"{"name":"layout-label-fixture"}"#,
            &[],
        );
        let rete = Rete::open(&image).unwrap();

        let layout = rete.file_layout();
        let header = layout
            .iter()
            .find(|s| s.kind == "header")
            .expect("every layout starts with a header segment");

        assert_eq!(
            header.offset, 0,
            "the header is the first thing in the file"
        );
        assert_eq!(
            header.len, HEADER_LEN as u64,
            "the header segment must span exactly HEADER_LEN"
        );

        // Pull the number back out of the human-readable label and hold it to
        // the span. A hard-coded literal that drifts from HEADER_LEN dies here.
        let digits: String = header
            .label
            .chars()
            .skip_while(|c| !c.is_ascii_digit())
            .take_while(|c| c.is_ascii_digit())
            .collect();
        assert!(
            !digits.is_empty(),
            "header label {:?} states no size at all",
            header.label
        );
        assert_eq!(
            digits.parse::<u64>().unwrap(),
            header.len,
            "header label {:?} disagrees with the {}-byte span it describes",
            header.label,
            header.len
        );

        // The layout must also stay sorted and start at byte zero, which is
        // what makes "the first segment is the header" meaningful.
        assert!(
            layout.windows(2).all(|w| w[0].offset <= w[1].offset),
            "file_layout must return segments sorted by offset"
        );
    }
}
