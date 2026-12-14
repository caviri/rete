//! Structured `(SubjectId, PredicateId, ObjectId)` Triple-Terms Section
//! (`kind::TRIPLE_TERMS_DATA = 29`, `tag::TRIPLE_TERMS = 14`,
//! `P_TRIPLE_TERMS = 1 << 11`) and `0x09` Group 4 Dictionary String Elision.
//!
//! In `0x08`+, RDF 1.2 / RDF-star quoted triple terms occupy Group 4 (`G_TRIPLE`),
//! a contiguous ID suffix `[g4_local_start .. g4_local_start + g4_count)` of each
//! of the three node dictionary sections (`0 = shared`, `1 = subject-only`,
//! `2 = object-only`).
//!
//! [`TripleTerms`] stores every Group 4 triple term as a structured row
//! `(s_node: u64, p_id: u32, o_node: u64)` where `s_node` and `o_node` are unified
//! `NodeId`s (supporting arbitrarily nested triple terms `<<( <<( a b c )>> p o )>>`
//! and `<<( s p <<( a b c )>> )>>` because inner triple terms are also unified
//! `NodeId`s), compressed in ~64 KiB zstd blocks of zigzag/delta varints, paired
//! with a sorted `(s_node, p_id, o_node) -> tt_node_id` reverse index block set
//! for O(log N) `TRIPLE(?s, ?p, ?o)` lookup and integer-space SPARQL evaluation.
//!
//! When `WriteOpts::elide_triple_term_strings` (`--elide-triple-term-strings`) is
//! enabled, whole Group 4 dictionary chunks omit their redundant string payload
//! (`clen = 0`) and format version bumps to `0x09` ([`crate::v06::VERSION_09`]),
//! reconstructing `<<s p o>>` recursively on demand whenever string serialization
//! or verification runs.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use crate::chunk_cache::ChunkCache;
use crate::dict::{ChunkedSection, SectionChunk, SectionMeta};
use crate::dictionary::Dictionary;
use crate::file::{compress, decompress, decompress_bounded, ByteRange, FileError};
use crate::ingest::quoted_triple_parts;
use crate::reader::RangeReader;
use crate::row::{Resolver, Val};
use crate::term_order::{TermOrder, G_BLANK, G_IRI};
use crate::terms::{canonical_literal, is_iri, is_literal, is_quoted_triple};
use crate::v06::neworders::{Extras, Sink};
use crate::v06::parts::Parts;
use crate::v06::{ChunkEnt, Cur};
use crate::varint::{read_uvarint, write_uvarint};

/// Root format version byte inside `tag::TRIPLE_TERMS`.
const ROOT_VERSION: u8 = 1;

/// Flag bit inside `tag::TRIPLE_TERMS`: at least one Group 4 dictionary chunk has
/// `clen = 0` (`0x09` string elision mode).
pub const FLAG_ELIDED_STRINGS: u8 = 1;

/// Rows per forward/reverse zstd block (~40–64 KiB uncompressed varints).
const BLOCK_ROWS: u32 = 4096;

/// Upper bound on decompressed block size in `TRIPLE_TERMS_DATA`.
const MAX_TT_BLOCK_RAW: u64 = 16 << 20;

#[inline]
fn zigzag_encode(v: i64) -> u64 {
    ((v << 1) ^ (v >> 63)) as u64
}

#[inline]
fn zigzag_decode(u: u64) -> i64 {
    ((u >> 1) as i64) ^ (-((u & 1) as i64))
}

/// Per-section Group 4 descriptor in `tag::TRIPLE_TERMS`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SectionG4Meta {
    /// 1-based local ID where Group 4 starts in this section (`lit_end + 1`).
    pub g4_local_start: u64,
    /// Number of Group 4 terms in this section.
    pub g4_count: u64,
    /// Sorted, disjoint `(first_chunk, chunk_count)` runs of elided (`clen = 0`)
    /// Group 4 chunks in `DICT_DATA`.
    pub elided_runs: Vec<(usize, usize)>,
}

/// One reverse-index zstd block descriptor in `tag::TRIPLE_TERMS`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RevBlockMeta {
    /// First key `(s_node, p_id, o_node)` in this sorted block.
    pub first_key: (u64, u32, u64),
    /// Entries in this block.
    pub count: u32,
    /// Byte offset within `TRIPLE_TERMS_DATA`.
    pub off: u64,
    /// Compressed byte length.
    pub clen: u64,
}

/// Decoded `tag::TRIPLE_TERMS` (`14`) unit root.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TripleTermsRoot {
    /// Flags (`FLAG_ELIDED_STRINGS`).
    pub flags: u8,
    /// Base dictionary unified node count `N = S + Su + Oo`.
    pub base_node_count: u64,
    /// Base dictionary shared count `S`.
    pub shared_count: u64,
    /// Base dictionary subject-only count `Su`.
    pub subj_only_count: u64,
    /// Base dictionary predicate count `P`.
    pub base_pred_count: u32,
    /// Per node section (`0 = shared, 1 = subject-only, 2 = object-only`) metadata.
    pub sections: [SectionG4Meta; 3],
    /// Unasserted inner leaf node strings (`N .. N + n_aux_leaves`).
    pub n_aux_leaves: u32,
    /// Unasserted inner predicate strings (`P + 1 ..= P + n_aux_preds`).
    pub n_aux_preds: u32,
    /// Unasserted inner nested triple terms (`N + n_aux_leaves .. + n_aux_triples`).
    pub n_aux_triples: u32,
    /// Fixed row count per forward block (except possibly the last).
    pub block_rows: u32,
    /// Forward blocks `(off, clen)` within `TRIPLE_TERMS_DATA`.
    pub fwd_blocks: Vec<(u64, u64)>,
    /// Sorted reverse blocks within `TRIPLE_TERMS_DATA`.
    pub rev_blocks: Vec<RevBlockMeta>,
    /// Auxiliary string block `(off, clen, raw_len)` within `TRIPLE_TERMS_DATA`.
    pub aux_block: (u64, u64, u64),
}

impl TripleTermsRoot {
    /// Serialize the `tag::TRIPLE_TERMS` payload.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(ROOT_VERSION);
        out.push(self.flags);
        write_uvarint(&mut out, self.base_node_count);
        write_uvarint(&mut out, self.shared_count);
        write_uvarint(&mut out, self.subj_only_count);
        write_uvarint(&mut out, self.base_pred_count as u64);
        for s in &self.sections {
            write_uvarint(&mut out, s.g4_local_start);
            write_uvarint(&mut out, s.g4_count);
            write_uvarint(&mut out, s.elided_runs.len() as u64);
            for &(first, cnt) in &s.elided_runs {
                write_uvarint(&mut out, first as u64);
                write_uvarint(&mut out, cnt as u64);
            }
        }
        write_uvarint(&mut out, self.n_aux_leaves as u64);
        write_uvarint(&mut out, self.n_aux_preds as u64);
        write_uvarint(&mut out, self.n_aux_triples as u64);
        write_uvarint(&mut out, self.block_rows as u64);
        write_uvarint(&mut out, self.fwd_blocks.len() as u64);
        for &(off, clen) in &self.fwd_blocks {
            write_uvarint(&mut out, off);
            write_uvarint(&mut out, clen);
        }
        write_uvarint(&mut out, self.rev_blocks.len() as u64);
        for b in &self.rev_blocks {
            write_uvarint(&mut out, b.first_key.0);
            write_uvarint(&mut out, b.first_key.1 as u64);
            write_uvarint(&mut out, b.first_key.2);
            write_uvarint(&mut out, b.count as u64);
            write_uvarint(&mut out, b.off);
            write_uvarint(&mut out, b.clen);
        }
        write_uvarint(&mut out, self.aux_block.0);
        write_uvarint(&mut out, self.aux_block.1);
        write_uvarint(&mut out, self.aux_block.2);
        out
    }

    /// Parse the `tag::TRIPLE_TERMS` payload.
    pub fn decode(bytes: &[u8]) -> Result<Self, FileError> {
        let mut c = Cur::new(bytes);
        let ver = c.u8()?;
        if ver != ROOT_VERSION {
            return Err(FileError::Container(
                "unsupported triple-terms root version",
            ));
        }
        let flags = c.u8()?;
        let base_node_count = c.uv()?;
        let shared_count = c.uv()?;
        let subj_only_count = c.uv()?;
        let base_pred_count = c.u32v()?;
        let mut sections: [SectionG4Meta; 3] = Default::default();
        for s in &mut sections {
            s.g4_local_start = c.uv()?;
            s.g4_count = c.uv()?;
            let nr = c.count(u32::MAX as u64)?;
            let mut runs = Vec::with_capacity(nr.min(bytes.len() / 2));
            for _ in 0..nr {
                let first = c.count(u32::MAX as u64)?;
                let cnt = c.count(u32::MAX as u64)?;
                runs.push((first, cnt));
            }
            s.elided_runs = runs;
        }
        let n_aux_leaves = c.u32v()?;
        let n_aux_preds = c.u32v()?;
        let n_aux_triples = c.u32v()?;
        let block_rows = c.u32v()?;
        if block_rows == 0 {
            return Err(FileError::Container("triple-terms zero block_rows"));
        }
        let nf = c.count(u32::MAX as u64)?;
        let mut fwd_blocks = Vec::with_capacity(nf.min(bytes.len() / 2));
        for _ in 0..nf {
            fwd_blocks.push((c.uv()?, c.uv()?));
        }
        let nr = c.count(u32::MAX as u64)?;
        let mut rev_blocks = Vec::with_capacity(nr.min(bytes.len() / 6));
        for _ in 0..nr {
            let s0 = c.uv()?;
            let p0 = c.u32v()?;
            let o0 = c.uv()?;
            let count = c.u32v()?;
            let off = c.uv()?;
            let clen = c.uv()?;
            rev_blocks.push(RevBlockMeta {
                first_key: (s0, p0, o0),
                count,
                off,
                clen,
            });
        }
        let aux_block = (c.uv()?, c.uv()?, c.uv()?);
        Ok(Self {
            flags,
            base_node_count,
            shared_count,
            subj_only_count,
            base_pred_count,
            sections,
            n_aux_leaves,
            n_aux_preds,
            n_aux_triples,
            block_rows,
            fwd_blocks,
            rev_blocks,
            aux_block,
        })
    }

    /// Total Group 4 terms across the 3 base dictionary node sections.
    pub fn total_base_g4(&self) -> u64 {
        self.sections
            .iter()
            .fold(0u64, |acc, s| acc.saturating_add(s.g4_count))
    }

    /// Total structured triple rows (`base_g4 + n_aux_triples`).
    pub fn total_rows(&self) -> u64 {
        self.total_base_g4()
            .saturating_add(self.n_aux_triples as u64)
    }

    /// Whether any section has elided Group 4 dictionary chunks.
    pub fn has_any_elided(&self) -> bool {
        (self.flags & FLAG_ELIDED_STRINGS) != 0
            || self.sections.iter().any(|s| !s.elided_runs.is_empty())
    }
}

#[derive(Default)]
struct AuxStore {
    leaves: Vec<String>,
    leaf_by_str: HashMap<String, u32>,
    preds: Vec<String>,
    pred_by_str: HashMap<String, u32>,
}

type FwdRows = Box<[(u64, u32, u64)]>;
type RevEntry = ((u64, u32, u64), u64);
type RevRows = Box<[RevEntry]>;

/// Lazy, block-cached reader over `TRIPLE_TERMS_DATA` + `tag::TRIPLE_TERMS`.
pub struct TripleTerms {
    root: TripleTermsRoot,
    /// Unified node start of each node section (`[0, S, S + Su]`).
    sec_node_base: [u64; 3],
    /// `[g4_node_start, g4_node_end)` per node section in unified `NodeId` space.
    sec_g4_nodes: [(u64, u64); 3],
    /// Prefix sum of `g4_count` before section `si` (`[0, g4_0, g4_0 + g4_1]`).
    sec_ord_base: [u64; 3],
    reader: Arc<dyn RangeReader + Send + Sync>,
    data_range: ByteRange,
    codec: u8,
    fwd_cache: Mutex<HashMap<usize, Arc<FwdRows>>>,
    rev_cache: Mutex<HashMap<usize, Arc<RevRows>>>,
    aux: OnceLock<Option<AuxStore>>,
}

impl TripleTerms {
    /// Open from a decoded unit root and the `TRIPLE_TERMS_DATA` byte range.
    pub fn open(
        unit_bytes: &[u8],
        data_range: ByteRange,
        reader: Arc<dyn RangeReader + Send + Sync>,
        codec: u8,
    ) -> Result<Self, FileError> {
        let root = TripleTermsRoot::decode(unit_bytes)?;
        let sec_node_base = [
            0,
            root.shared_count,
            root.shared_count.saturating_add(root.subj_only_count),
        ];
        let mut sec_g4_nodes = [(0u64, 0u64); 3];
        let mut sec_ord_base = [0u64; 3];
        let mut ord = 0u64;
        for si in 0..3 {
            sec_ord_base[si] = ord;
            let meta = &root.sections[si];
            if meta.g4_count > 0 && meta.g4_local_start > 0 {
                let start = sec_node_base[si].saturating_add(meta.g4_local_start - 1);
                sec_g4_nodes[si] = (start, start.saturating_add(meta.g4_count));
            }
            ord = ord.saturating_add(meta.g4_count);
        }
        Ok(Self {
            root,
            sec_node_base,
            sec_g4_nodes,
            sec_ord_base,
            reader,
            data_range,
            codec,
            fwd_cache: Mutex::new(HashMap::new()),
            rev_cache: Mutex::new(HashMap::new()),
            aux: OnceLock::new(),
        })
    }

    /// Underlying root metadata.
    pub fn root(&self) -> &TripleTermsRoot {
        &self.root
    }

    /// Elided `(first_chunk, chunk_count)` runs for node section `si` (`0..3`).
    pub fn elided_runs(&self, si: usize) -> &[(usize, usize)] {
        self.root
            .sections
            .get(si)
            .map_or(&[], |s| s.elided_runs.as_slice())
    }

    /// Is chunk `ci` of node section `si` elided by `TripleTerms`?
    pub fn is_chunk_elided(&self, si: usize, ci: usize) -> bool {
        let runs = self.elided_runs(si);
        let at = runs.partition_point(|&(first, _)| first <= ci);
        at > 0 && ci < runs[at - 1].0 + runs[at - 1].1
    }

    /// O(1) check whether unified `node` (`0..base_node_count`, or an aux triple
    /// node) is a Group 4 quoted triple term.
    #[inline]
    pub fn is_triple_node(&self, node: u64) -> bool {
        if node < self.root.base_node_count {
            self.sec_g4_nodes
                .iter()
                .any(|&(lo, hi)| lo < hi && node >= lo && node < hi)
        } else {
            let aux_tt_start = self
                .root
                .base_node_count
                .saturating_add(self.root.n_aux_leaves as u64);
            let aux_tt_end = aux_tt_start.saturating_add(self.root.n_aux_triples as u64);
            node >= aux_tt_start && node < aux_tt_end
        }
    }

    /// Map a triple-term `node` to its dense 0-based forward row index `tt_idx`.
    fn node_to_row_idx(&self, node: u64) -> Option<u64> {
        if node < self.root.base_node_count {
            for si in 0..3 {
                let (lo, hi) = self.sec_g4_nodes[si];
                if lo < hi && node >= lo && node < hi {
                    return Some(self.sec_ord_base[si] + (node - lo));
                }
            }
            None
        } else {
            let aux_tt_start = self
                .root
                .base_node_count
                .saturating_add(self.root.n_aux_leaves as u64);
            let aux_tt_end = aux_tt_start.saturating_add(self.root.n_aux_triples as u64);
            if node >= aux_tt_start && node < aux_tt_end {
                Some(self.root.total_base_g4() + (node - aux_tt_start))
            } else {
                None
            }
        }
    }

    fn load_fwd_block(&self, bi: usize) -> Option<Arc<FwdRows>> {
        if let Ok(guard) = self.fwd_cache.lock() {
            if let Some(b) = guard.get(&bi) {
                return Some(b.clone());
            }
        }
        let &(off, clen) = self.root.fwd_blocks.get(bi)?;
        if off.checked_add(clen)? > self.data_range.len {
            return None;
        }
        let stored = self
            .reader
            .read_at(self.data_range.offset + off, clen)
            .ok()?;
        let raw = decompress_bounded(self.codec, &stored, MAX_TT_BLOCK_RAW).ok()?;
        let rows = decode_fwd_block(&raw)?;
        let arc: Arc<FwdRows> = Arc::new(rows.into_boxed_slice());
        if let Ok(mut guard) = self.fwd_cache.lock() {
            guard.insert(bi, arc.clone());
        }
        Some(arc)
    }

    fn load_rev_block(&self, bi: usize) -> Option<Arc<RevRows>> {
        if let Ok(guard) = self.rev_cache.lock() {
            if let Some(b) = guard.get(&bi) {
                return Some(b.clone());
            }
        }
        let meta = self.root.rev_blocks.get(bi)?;
        if meta.off.checked_add(meta.clen)? > self.data_range.len {
            return None;
        }
        let stored = self
            .reader
            .read_at(self.data_range.offset + meta.off, meta.clen)
            .ok()?;
        let raw = decompress_bounded(self.codec, &stored, MAX_TT_BLOCK_RAW).ok()?;
        let rows = decode_rev_block(&raw, meta.count as usize)?;
        let arc: Arc<RevRows> = Arc::new(rows.into_boxed_slice());
        if let Ok(mut guard) = self.rev_cache.lock() {
            guard.insert(bi, arc.clone());
        }
        Some(arc)
    }

    fn aux_store(&self) -> Option<&AuxStore> {
        self.aux
            .get_or_init(|| {
                let (off, clen, raw_len) = self.root.aux_block;
                if self.root.n_aux_leaves == 0 && self.root.n_aux_preds == 0 {
                    return Some(AuxStore::default());
                }
                if clen == 0 || off.checked_add(clen)? > self.data_range.len {
                    return None;
                }
                let stored = self
                    .reader
                    .read_at(self.data_range.offset + off, clen)
                    .ok()?;
                let bound = raw_len.max(MAX_TT_BLOCK_RAW);
                let raw = decompress_bounded(self.codec, &stored, bound).ok()?;
                decode_aux_block(
                    &raw,
                    self.root.n_aux_leaves as usize,
                    self.root.n_aux_preds as usize,
                )
            })
            .as_ref()
    }

    /// Look up structured `(s_node: u64, p_id: u32, o_node: u64)` components for
    /// a triple-term unified `node` in O(1) block arithmetic.
    pub fn components_of_node(&self, node: u64) -> Option<(u64, u32, u64)> {
        let row_idx = self.node_to_row_idx(node)?;
        let br = self.root.block_rows as u64;
        let bi = usize::try_from(row_idx / br).ok()?;
        let in_block = (row_idx % br) as usize;
        let blk = self.load_fwd_block(bi)?;
        blk.get(in_block).copied()
    }

    /// O(log N) reverse lookup `(s_node, p_id, o_node) -> tt_node_id` (returns
    /// `< base_node_count` for a Group 4 dictionary node, or `>= base_node_count`
    /// for an unasserted inner nested triple term).
    pub fn find_triple_node(&self, s_node: u64, p_id: u32, o_node: u64) -> Option<u64> {
        let key = (s_node, p_id, o_node);
        let at = self.root.rev_blocks.partition_point(|b| b.first_key <= key);
        if at == 0 {
            return None;
        }
        let blk = self.load_rev_block(at - 1)?;
        let idx = blk.binary_search_by_key(&key, |&(k, _)| k).ok()?;
        Some(blk[idx].1)
    }

    /// Recursively reconstruct the exact N-Triples token (`<<s p o>>` or leaf)
    /// for any node ID (`0..base_node_count` or auxiliary leaf/triple ID).
    pub fn reconstruct_node(&self, dict: &Dictionary, node: u64) -> Option<String> {
        if self.is_triple_node(node) {
            let (s_node, p_id, o_node) = self.components_of_node(node)?;
            let s = self.reconstruct_node(dict, s_node)?;
            let p = self.reconstruct_pred(dict, p_id)?;
            let o = self.reconstruct_node(dict, o_node)?;
            return Some(format!("<<{s} {p} {o}>>"));
        }
        if node < self.root.base_node_count {
            dict.node_to_term_u64(node)
        } else {
            let aux_idx = usize::try_from(node - self.root.base_node_count).ok()?;
            self.aux_store()?.leaves.get(aux_idx).cloned()
        }
    }

    /// Reconstruct a predicate token (`1..=P` from `dict`, `> P` from `aux_preds`).
    pub fn reconstruct_pred(&self, dict: &Dictionary, p_id: u32) -> Option<String> {
        if p_id == 0 {
            return None;
        }
        if p_id <= self.root.base_pred_count {
            dict.predicate_term_u64(p_id as u64)
        } else {
            let aux_idx = (p_id - self.root.base_pred_count - 1) as usize;
            self.aux_store()?.preds.get(aux_idx).cloned()
        }
    }

    /// Reconstruct the term for `(section, 1-based local_id)` when its chunk was
    /// elided (`clen = 0` in `0x09` mode).
    pub fn term_in_section(&self, dict: &Dictionary, si: usize, local_id: u64) -> Option<String> {
        if si >= 3 || local_id == 0 {
            return None;
        }
        let meta = &self.root.sections[si];
        if meta.g4_count == 0
            || local_id < meta.g4_local_start
            || local_id >= meta.g4_local_start + meta.g4_count
        {
            return None;
        }
        let node = self.sec_node_base[si] + (local_id - 1);
        self.reconstruct_node(dict, node)
    }

    /// Resolve a term string to its internal node ID (`0..N` or aux leaf/triple)
    /// for O(log N) lookup of elided Group 4 triple terms without linear scanning.
    fn resolve_term_to_any_node(&self, dict: &Dictionary, term: &str) -> Option<u64> {
        if is_quoted_triple(term) {
            let (s_tok, p_tok, o_tok) = quoted_triple_parts(term)?;
            let s_node = self.resolve_term_to_any_node(dict, &s_tok)?;
            let p_id = self.resolve_term_to_any_pred(dict, &p_tok)?;
            let o_node = self.resolve_term_to_any_node(dict, &o_tok)?;
            return self.find_triple_node(s_node, p_id, o_node);
        }
        // Exact match in base node sections 0, 1, 2 (avoiding string-literal alias
        // cross-matching when an unasserted typed spelling lives in aux_leaves),
        // then aux_leaves, then string-literal alias fallback.
        if let Some(n) = dict.exact_base_node_u64(term) {
            return Some(n);
        }
        if let Some(aux) = self.aux_store() {
            if let Some(&idx) = aux.leaf_by_str.get(term) {
                return Some(self.root.base_node_count + idx as u64);
            }
        }
        dict.term_to_node_u64(term)
            .filter(|&n| n < self.root.base_node_count)
    }

    fn resolve_term_to_any_pred(&self, dict: &Dictionary, term: &str) -> Option<u32> {
        if let Some(pid) = dict.predicate_id_u64(term) {
            if pid <= self.root.base_pred_count as u64 {
                return Some(pid as u32);
            }
        }
        let aux = self.aux_store()?;
        aux.pred_by_str
            .get(term)
            .map(|&idx| self.root.base_pred_count + 1 + idx)
    }

    /// O(log N) lookup of `term` inside an elided Group 4 chunk `[first, last]`
    /// of node section `si` (`0..3`), returning its 1-based section-local ID.
    pub fn lookup_in_section(
        &self,
        dict: &Dictionary,
        si: usize,
        term: &str,
        first: u64,
        last: u64,
    ) -> Option<u64> {
        if si >= 3 || !is_quoted_triple(term) {
            return None;
        }
        let node = self.resolve_term_to_any_node(dict, term)?;
        let (lo, hi) = self.sec_g4_nodes[si];
        if lo >= hi || node < lo || node >= hi {
            return None;
        }
        let local = (node - self.sec_node_base[si]) + 1;
        (local >= first && local <= last).then_some(local)
    }

    // -----------------------------------------------------------------------
    // Integer-space SPARQL 1.2 / RDF-star expression acceleration
    // -----------------------------------------------------------------------

    fn node_to_sparql_val(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        node: u64,
    ) -> Option<Val> {
        if node < self.root.base_node_count {
            Some(Val::Id(node as i64))
        } else {
            let s = self.reconstruct_node(dict, node)?;
            let canon = canonical_literal(&s);
            Some(resolver.canon_term(&canon))
        }
    }

    fn pred_to_sparql_val(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        p_id: u32,
    ) -> Option<Val> {
        if p_id > 0 && p_id <= self.root.base_pred_count {
            Some(Val::Id(resolver.canon_id(-(p_id as i64) - 1)))
        } else {
            let s = self.reconstruct_pred(dict, p_id)?;
            Some(resolver.canon_term(&s))
        }
    }

    /// Evaluate `SUBJECT(t)` directly in `Val::Id` space when `t` is a dictionary
    /// triple-term ID. Returns `None` if `t` is not a triple term (or is a `Val::Str`
    /// that must take the string fallback).
    pub(crate) fn eval_subject(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        t: &Val,
    ) -> Option<Option<Val>> {
        match t {
            Val::Id(id) if *id >= 0 => {
                let node = *id as u64;
                if node >= self.root.base_node_count {
                    return None; // overlay edit term -> fall back
                }
                if !self.is_triple_node(node) {
                    return Some(None); // non-triple dictionary node -> type error (unbound)
                }
                let (s_node, _, _) = self.components_of_node(node)?;
                Some(self.node_to_sparql_val(resolver, dict, s_node))
            }
            Val::Id(_) => Some(None), // predicate-only IRI is never a triple term
            Val::Str(_) => None,      // computed string triple term -> string fallback
        }
    }

    /// Evaluate `PREDICATE(t)` directly in `Val::Id` space.
    pub(crate) fn eval_predicate(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        t: &Val,
    ) -> Option<Option<Val>> {
        match t {
            Val::Id(id) if *id >= 0 => {
                let node = *id as u64;
                if node >= self.root.base_node_count {
                    return None;
                }
                if !self.is_triple_node(node) {
                    return Some(None);
                }
                let (_, p_id, _) = self.components_of_node(node)?;
                Some(self.pred_to_sparql_val(resolver, dict, p_id))
            }
            Val::Id(_) => Some(None),
            Val::Str(_) => None,
        }
    }

    /// Evaluate `OBJECT(t)` directly in `Val::Id` space.
    pub(crate) fn eval_object(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        t: &Val,
    ) -> Option<Option<Val>> {
        match t {
            Val::Id(id) if *id >= 0 => {
                let node = *id as u64;
                if node >= self.root.base_node_count {
                    return None;
                }
                if !self.is_triple_node(node) {
                    return Some(None);
                }
                let (_, _, o_node) = self.components_of_node(node)?;
                Some(self.node_to_sparql_val(resolver, dict, o_node))
            }
            Val::Id(_) => Some(None),
            Val::Str(_) => None,
        }
    }

    /// Check in O(1) via `GroupCounts` whether a base dictionary node `node < N`
    /// is an IRI or blank node (valid RDF 1.2 `TRIPLE` subject), a quoted triple
    /// (valid only for `QuotedToken` / RDF-star), or a literal (invalid subject).
    /// Returns `Some((is_iri_or_blank, is_triple, is_iri_only))`.
    fn classify_base_node(&self, dict: &Dictionary, node: u64) -> Option<(bool, bool, bool)> {
        let (si, local) = dict.node_section_id_u64(node)?;
        let g = dict.section_groups(si)?;
        let blank_end = g.0[G_BLANK as usize];
        let iri_end = blank_end + g.0[G_IRI as usize];
        let is_iri_only = local > blank_end && local <= iri_end;
        let is_iri_or_blank = local <= iri_end;
        let is_triple = self.is_triple_node(node);
        Some((is_iri_or_blank, is_triple, is_iri_only))
    }

    /// Map a SPARQL `Val` to our internal `(s/o)` node space (`0..N` or aux ID)
    /// without decoding `Val::Id(node < N)` to a string!
    /// Also validates subject kind when `check_subject` is `Some(allow_triple_subj)`:
    /// returns `Err(true)` on a definitive SPARQL 1.2 `TRIPLE()` type error
    /// (literal subject or triple subject when `!allow_triple_subj`), or `Err(false)`
    /// when the term is not in `TripleTerms` (so the caller either knows no
    /// stored triple term matches or falls back to formatting a fresh `Val::Str`).
    fn val_to_internal_node(
        &self,
        dict: &Dictionary,
        v: &Val,
        check_subject: Option<bool>,
    ) -> Result<u64, bool> {
        match v {
            Val::Id(id) if *id >= 0 => {
                let node = *id as u64;
                if node >= self.root.base_node_count {
                    return Err(false);
                }
                if let Some(allow_triple) = check_subject {
                    if let Some((iri_or_blank, is_tt, _)) = self.classify_base_node(dict, node) {
                        if !(iri_or_blank || (allow_triple && is_tt)) {
                            return Err(true); // definitive type error!
                        }
                    } else {
                        return Err(false);
                    }
                }
                Ok(node)
            }
            Val::Id(_) => {
                // A negative Val::Id is a predicate-only IRI! It is always a valid
                // IRI, and since it is predicate-only it can only appear inside a
                // stored triple term if it was recorded in `aux_leaves`.
                Err(false)
            }
            Val::Str(s) => {
                if let Some(allow_triple) = check_subject {
                    if is_literal(s) || (!allow_triple && is_quoted_triple(s)) {
                        return Err(true);
                    }
                }
                self.resolve_term_to_any_node(dict, s).ok_or(false)
            }
        }
    }

    fn val_to_internal_pred(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        v: &Val,
        require_iri: bool,
    ) -> Result<u32, bool> {
        match v {
            Val::Id(id) if *id < 0 => {
                let pid = (-id - 1) as u64;
                if require_iri {
                    // Check section 3 GroupCounts if available: predicates in RDF
                    // are IRIs (`G_IRI`).
                    if let Some(g) = dict.section_groups(3) {
                        let blank_end = g.0[G_BLANK as usize];
                        let iri_end = blank_end + g.0[G_IRI as usize];
                        if !(pid > blank_end && pid <= iri_end) {
                            return Err(true);
                        }
                    }
                }
                u32::try_from(pid)
                    .ok()
                    .filter(|&p| p <= self.root.base_pred_count)
                    .ok_or(false)
            }
            Val::Id(id) => {
                let node = *id as u64;
                if node >= self.root.base_node_count {
                    return Err(false);
                }
                if require_iri {
                    match self.classify_base_node(dict, node) {
                        Some((_, _, true)) => {}
                        Some(_) => return Err(true),
                        None => return Err(false),
                    }
                }
                if let Some(pid) = resolver.predicate_id_of_tag(*id) {
                    if let Ok(p32) = u32::try_from(pid) {
                        if p32 <= self.root.base_pred_count {
                            return Ok(p32);
                        }
                    }
                }
                // Unasserted predicate that only appeared as a subject/object node:
                // check `aux_preds` if `aux_preds` is non-empty.
                if self.root.n_aux_preds > 0 {
                    if let Some(t) = resolver.term(*id) {
                        if let Some(aux) = self.aux_store() {
                            if let Some(&idx) = aux.pred_by_str.get(&*t) {
                                return Ok(self.root.base_pred_count + 1 + idx);
                            }
                        }
                    }
                }
                Err(false)
            }
            Val::Str(s) => {
                if require_iri && !is_iri(s) {
                    return Err(true);
                }
                self.resolve_term_to_any_pred(dict, s).ok_or(false)
            }
        }
    }

    /// Evaluate `TRIPLE(s, p, o)` (`checked = true`) or internal `QuotedToken(s, p, o)`
    /// (`checked = false`) directly in `Val::Id` space via the O(log N) reverse index!
    ///
    /// Returns:
    /// - `Some(Ok(Val::Id(tt_node)))` when `(s, p, o)` matches a stored Group 4
    ///   triple term in `0..base_node_count` (zero string formatting, zero term decode!).
    /// - `Some(Err(()))` when `checked` (`Builtin::TripleTerm`) detects an invalid
    ///   argument kind (literal/triple subject or non-IRI predicate).
    /// - `None` when `(s, p, o)` is valid (or needs string fallback) and is NOT one
    ///   of the file's stored Group 4 triple terms (e.g. constructing a fresh
    ///   `Val::Str` triple term in `BIND(TRIPLE(...) AS ?t)`).
    pub(crate) fn eval_construct(
        &self,
        resolver: &Resolver<'_>,
        dict: &Dictionary,
        s: &Val,
        p: &Val,
        o: &Val,
        checked: bool,
    ) -> Option<Result<Val, ()>> {
        let s_res = self.val_to_internal_node(dict, s, Some(!checked));
        if let Err(true) = s_res {
            return Some(Err(()));
        }
        let p_res = self.val_to_internal_pred(resolver, dict, p, checked);
        if let Err(true) = p_res {
            return Some(Err(()));
        }
        let (Ok(s_node), Ok(p_id)) = (s_res, p_res) else {
            return None;
        };
        let Ok(o_node) = self.val_to_internal_node(dict, o, None) else {
            return None;
        };
        let tt_node = self.find_triple_node(s_node, p_id, o_node)?;
        if tt_node < self.root.base_node_count {
            Some(Ok(Val::Id(tt_node as i64)))
        } else {
            None
        }
    }
}

// ---------------------------------------------------------------------------
// Block codecs (forward zigzag-delta rows, reverse sorted rows, aux strings)
// ---------------------------------------------------------------------------

fn encode_fwd_block(rows: &[(u64, u32, u64)]) -> Vec<u8> {
    let mut out = Vec::new();
    write_uvarint(&mut out, rows.len() as u64);
    let mut ps = 0i64;
    let mut pp = 0i64;
    let mut po = 0i64;
    for (i, &(s, p, o)) in rows.iter().enumerate() {
        if i == 0 {
            write_uvarint(&mut out, s);
            write_uvarint(&mut out, p as u64);
            write_uvarint(&mut out, o);
        } else {
            write_uvarint(&mut out, zigzag_encode((s as i64).wrapping_sub(ps)));
            write_uvarint(&mut out, zigzag_encode((p as i64).wrapping_sub(pp)));
            write_uvarint(&mut out, zigzag_encode((o as i64).wrapping_sub(po)));
        }
        ps = s as i64;
        pp = p as i64;
        po = o as i64;
    }
    out
}

fn decode_fwd_block(bytes: &[u8]) -> Option<Vec<(u64, u32, u64)>> {
    let mut pos = 0usize;
    let rd = |pos: &mut usize| -> Option<u64> {
        let (v, n) = read_uvarint(bytes.get(*pos..)?)?;
        *pos += n;
        Some(v)
    };
    let count = usize::try_from(rd(&mut pos)?).ok()?;
    let mut out = Vec::with_capacity(count.min(bytes.len() / 3));
    let mut ps = 0i64;
    let mut pp = 0i64;
    let mut po = 0i64;
    for i in 0..count {
        let (s, p, o) = if i == 0 {
            let s = rd(&mut pos)?;
            let p = u32::try_from(rd(&mut pos)?).ok()?;
            let o = rd(&mut pos)?;
            (s, p, o)
        } else {
            let ds = zigzag_decode(rd(&mut pos)?);
            let dp = zigzag_decode(rd(&mut pos)?);
            let do_ = zigzag_decode(rd(&mut pos)?);
            let s = ps.wrapping_add(ds) as u64;
            let p = u32::try_from(pp.wrapping_add(dp)).ok()?;
            let o = po.wrapping_add(do_) as u64;
            (s, p, o)
        };
        ps = s as i64;
        pp = p as i64;
        po = o as i64;
        out.push((s, p, o));
    }
    Some(out)
}

fn encode_rev_block(rows: &[RevEntry]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut prev_s = 0u64;
    let mut prev_p = 0u32;
    let mut prev_o = 0u64;
    let mut prev_tt = 0i64;
    for (i, &((s, p, o), tt)) in rows.iter().enumerate() {
        if i == 0 {
            write_uvarint(&mut out, s);
            write_uvarint(&mut out, p as u64);
            write_uvarint(&mut out, o);
            write_uvarint(&mut out, tt);
        } else {
            let ds = s - prev_s;
            write_uvarint(&mut out, ds);
            let dp = if ds == 0 { p - prev_p } else { p };
            write_uvarint(&mut out, dp as u64);
            let do_ = if ds == 0 && dp == 0 { o - prev_o } else { o };
            write_uvarint(&mut out, do_);
            write_uvarint(&mut out, zigzag_encode((tt as i64).wrapping_sub(prev_tt)));
        }
        prev_s = s;
        prev_p = p;
        prev_o = o;
        prev_tt = tt as i64;
    }
    out
}

fn decode_rev_block(bytes: &[u8], count: usize) -> Option<Vec<RevEntry>> {
    let mut pos = 0usize;
    let rd = |pos: &mut usize| -> Option<u64> {
        let (v, n) = read_uvarint(bytes.get(*pos..)?)?;
        *pos += n;
        Some(v)
    };
    let mut out = Vec::with_capacity(count.min(bytes.len() / 4));
    let mut prev_s = 0u64;
    let mut prev_p = 0u32;
    let mut prev_o = 0u64;
    let mut prev_tt = 0i64;
    for i in 0..count {
        let (s, p, o, tt) = if i == 0 {
            let s = rd(&mut pos)?;
            let p = u32::try_from(rd(&mut pos)?).ok()?;
            let o = rd(&mut pos)?;
            let tt = rd(&mut pos)?;
            (s, p, o, tt)
        } else {
            let ds = rd(&mut pos)?;
            let s = prev_s.checked_add(ds)?;
            let dp = u32::try_from(rd(&mut pos)?).ok()?;
            let p = if ds == 0 { prev_p.checked_add(dp)? } else { dp };
            let do_ = rd(&mut pos)?;
            let o = if ds == 0 && dp == 0 {
                prev_o.checked_add(do_)?
            } else {
                do_
            };
            let dtt = zigzag_decode(rd(&mut pos)?);
            let tt = prev_tt.wrapping_add(dtt) as u64;
            (s, p, o, tt)
        };
        prev_s = s;
        prev_p = p;
        prev_o = o;
        prev_tt = tt as i64;
        out.push(((s, p, o), tt));
    }
    Some(out)
}

fn encode_aux_block(leaves: &[String], preds: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    for s in leaves.iter().chain(preds.iter()) {
        write_uvarint(&mut out, s.len() as u64);
        out.extend_from_slice(s.as_bytes());
    }
    out
}

fn decode_aux_block(bytes: &[u8], n_leaves: usize, n_preds: usize) -> Option<AuxStore> {
    let mut pos = 0usize;
    let mut take_str = || -> Option<String> {
        let (len, n) = read_uvarint(bytes.get(pos..)?)?;
        pos += n;
        let len = usize::try_from(len).ok()?;
        let s = std::str::from_utf8(bytes.get(pos..pos.checked_add(len)?)?)
            .ok()?
            .to_string();
        pos += len;
        Some(s)
    };
    let mut leaves = Vec::with_capacity(n_leaves.min(bytes.len()));
    let mut leaf_by_str = HashMap::with_capacity(n_leaves.min(bytes.len()));
    for i in 0..n_leaves {
        let s = take_str()?;
        leaf_by_str.insert(s.clone(), i as u32);
        leaves.push(s);
    }
    let mut preds = Vec::with_capacity(n_preds.min(bytes.len()));
    let mut pred_by_str = HashMap::with_capacity(n_preds.min(bytes.len()));
    for i in 0..n_preds {
        let s = take_str()?;
        pred_by_str.insert(s.clone(), i as u32);
        preds.push(s);
    }
    Some(AuxStore {
        leaves,
        leaf_by_str,
        preds,
        pred_by_str,
    })
}

// ---------------------------------------------------------------------------
// Writer-side builder from `Parts` + `RangeReader` (including `0x09` elision)
// ---------------------------------------------------------------------------

fn encode_front_coded(terms: &[Vec<u8>], ri: u32) -> Vec<u8> {
    let ri = ri.max(1) as usize;
    let mut out = Vec::new();
    let mut prev: &[u8] = &[];
    for (i, t) in terms.iter().enumerate() {
        let shared = if i % ri == 0 {
            0
        } else {
            prev.iter()
                .zip(t.iter())
                .take_while(|(a, b)| a == b)
                .count()
        };
        let suf = &t[shared..];
        write_uvarint(&mut out, shared as u64);
        write_uvarint(&mut out, suf.len() as u64);
        out.extend_from_slice(suf);
        prev = t;
    }
    out
}

fn decode_chunk_terms(body: &[u8]) -> Option<Vec<Vec<u8>>> {
    let mut pos = 0usize;
    let mut buf = Vec::new();
    let mut out = Vec::new();
    while pos < body.len() {
        let (shared, n1) = read_uvarint(body.get(pos..)?)?;
        let p = pos + n1;
        let (suf, n2) = read_uvarint(body.get(p..)?)?;
        let start = p + n2;
        let end = start.checked_add(suf as usize)?;
        let s = body.get(start..end)?;
        if shared as usize > buf.len() {
            return None;
        }
        buf.truncate(shared as usize);
        buf.extend_from_slice(s);
        out.push(buf.clone());
        pos = end;
    }
    Some(out)
}

/// Build lightweight `ChunkedSection`s over `parts.dict` + `input` for exact
/// byte-match lookup of inner quoted-triple components.
pub(crate) fn sections_from_parts(parts: &Parts, input: &dyn RangeReader) -> [ChunkedSection; 4] {
    let cache = ChunkCache::unlimited_arc();
    let codec = parts.dict_codec;
    let order = parts.order;
    std::array::from_fn(|si| {
        let d = &parts.dict[si];
        let meta = SectionMeta {
            term_count: u32::try_from(d.term_count).unwrap_or(u32::MAX),
            restart_interval: d.restart_interval.max(1),
            restart_offsets: Vec::new(),
        };
        let mut chunks = Vec::with_capacity(d.chunks.len());
        for (ci, (c, off)) in d.chunks.iter().enumerate() {
            if c.clen > 0 {
                if let Ok(stored) = input.read_at(*off, c.clen) {
                    if let Ok(raw) = decompress(codec, &stored) {
                        cache.insert((si as u8, ci as u32), Arc::from(raw));
                    }
                }
            }
            chunks.push(SectionChunk::new_u64(c.first_run, c.key.clone(), 0));
        }
        let mut sec = ChunkedSection::from_parts(meta, chunks, None, cache.clone(), si as u8)
            .with_term_count_u64(d.term_count)
            .with_order(order);
        if order == TermOrder::Sparql {
            sec = sec.with_groups(d.groups);
        }
        sec
    })
}

/// Does `parts` need a structured `TRIPLE_TERMS_DATA` build (or Group 4 elision pass)?
pub(crate) fn needed(parts: &Parts, structured: bool, elide_strings: bool) -> bool {
    if !structured || !parts.quoted || parts.order != TermOrder::Sparql {
        return false;
    }
    let total_g4: u64 = (0..3)
        .map(|si| parts.dict[si].groups.triple_count_u64())
        .sum();
    if total_g4 == 0 {
        return false;
    }
    match &parts.triple_terms_root {
        None => true,
        Some(root_bytes) => {
            if !elide_strings {
                return false;
            }
            // Already has TRIPLE_TERMS, but caller asked to elide strings and it wasn't elided yet.
            TripleTermsRoot::decode(root_bytes)
                .map(|r| !r.has_any_elided())
                .unwrap_or(false)
        }
    }
}

/// Build `TRIPLE_TERMS_DATA` + `tag::TRIPLE_TERMS` (and optionally elide Group 4
/// dictionary chunks in `0x09` mode, placing any split prefix chunks and
/// `TRIPLE_TERMS_DATA` into `Extras`).
///
/// Returns `Ok(Some((new_parts, extras, did_elide, max_raw_block)))`.
pub(crate) fn build_for_parts(
    parts: &Parts,
    input: &dyn RangeReader,
    internal_codec: u8,
    elide_strings: bool,
    spill_dir: &std::path::Path,
) -> Result<Option<(Parts, Extras, bool, u64)>, FileError> {
    if !needed(parts, true, elide_strings) {
        return Ok(None);
    }

    let secs = sections_from_parts(parts, input);
    let s_cnt = parts.dict[0].term_count;
    let su_cnt = parts.dict[1].term_count;
    let oo_cnt = parts.dict[2].term_count;
    let p_cnt = u32::try_from(parts.dict[3].term_count)
        .map_err(|_| FileError::Container("triple-terms predicate count exceeds u32"))?;
    let base_node_count = s_cnt.saturating_add(su_cnt).saturating_add(oo_cnt);
    let sec_node_base = [0u64, s_cnt, s_cnt.saturating_add(su_cnt)];

    // Exact byte-match lookup in `parts.dict[0..4]`.
    let lookup_base_node = |tok: &str| -> Option<u64> {
        if let Some(id) = secs[0].id_u64(tok) {
            return Some(id - 1);
        }
        if let Some(id) = secs[1].id_u64(tok) {
            return Some(s_cnt + id - 1);
        }
        if let Some(id) = secs[2].id_u64(tok) {
            return Some(s_cnt + su_cnt + id - 1);
        }
        None
    };
    let lookup_base_pred =
        |tok: &str| -> Option<u32> { secs[3].id_u64(tok).and_then(|id| u32::try_from(id).ok()) };

    // Collect all Group 4 strings from sections 0, 1, 2 in local-ID order.
    let mut base_g4_strings: [Vec<String>; 3] = Default::default();
    let mut sec_meta: [SectionG4Meta; 3] = Default::default();
    for si in 0..3 {
        let d = &parts.dict[si];
        let g4_count = d.groups.triple_count_u64();
        let g4_start = d.groups.lit_end_u64() + 1;
        sec_meta[si] = SectionG4Meta {
            g4_local_start: g4_start,
            g4_count,
            elided_runs: Vec::new(),
        };
        if g4_count == 0 {
            continue;
        }
        let mut list = Vec::with_capacity(g4_count as usize);
        for local_id in g4_start..g4_start + g4_count {
            let s = secs[si]
                .term_u64(local_id)
                .ok_or(FileError::Container("unable to read Group 4 triple term"))?;
            list.push(s);
        }
        base_g4_strings[si] = list;
    }

    // Auxiliary pools for unasserted inner leaf nodes, inner predicates, and
    // unasserted inner nested triple terms (`<<a b c>>` not present at top level).
    let mut aux_leaves: Vec<String> = Vec::new();
    let mut aux_leaf_map: HashMap<String, u32> = HashMap::new();
    let mut aux_preds: Vec<String> = Vec::new();
    let mut aux_pred_map: HashMap<String, u32> = HashMap::new();
    // Staged aux nested triples before `n_aux_leaves` is finalized:
    // tagged temporarily with high bit `AUX_TT_TAG | idx`, remapped once all
    // `aux_leaves` are collected!
    const AUX_TT_TAG: u64 = 1u64 << 62;
    let mut aux_triples_raw: Vec<(u64, u32, u64)> = Vec::new();
    let mut aux_triple_map: HashMap<String, u32> = HashMap::new();

    struct Interner<'a, FN, FP> {
        base_node_count: u64,
        p_cnt: u32,
        lookup_base_node: &'a FN,
        lookup_base_pred: &'a FP,
        aux_leaves: &'a mut Vec<String>,
        aux_leaf_map: &'a mut HashMap<String, u32>,
        aux_preds: &'a mut Vec<String>,
        aux_pred_map: &'a mut HashMap<String, u32>,
        aux_triples_raw: &'a mut Vec<(u64, u32, u64)>,
        aux_triple_map: &'a mut HashMap<String, u32>,
    }

    impl<FN: Fn(&str) -> Option<u64>, FP: Fn(&str) -> Option<u32>> Interner<'_, FN, FP> {
        fn intern_pred(&mut self, tok: &str) -> Result<u32, FileError> {
            if let Some(pid) = (self.lookup_base_pred)(tok) {
                return Ok(pid);
            }
            if let Some(&idx) = self.aux_pred_map.get(tok) {
                return Ok(self.p_cnt + 1 + idx);
            }
            let idx = u32::try_from(self.aux_preds.len())
                .map_err(|_| FileError::Container("too many aux predicates"))?;
            self.aux_preds.push(tok.to_string());
            self.aux_pred_map.insert(tok.to_string(), idx);
            Ok(self.p_cnt + 1 + idx)
        }

        fn intern_node(&mut self, tok: &str) -> Result<u64, FileError> {
            if let Some(n) = (self.lookup_base_node)(tok) {
                return Ok(n);
            }
            if is_quoted_triple(tok) {
                if let Some(&idx) = self.aux_triple_map.get(tok) {
                    return Ok(AUX_TT_TAG | (idx as u64));
                }
                let (s_tok, p_tok, o_tok) = quoted_triple_parts(tok)
                    .ok_or(FileError::Container("malformed nested quoted triple"))?;
                if format!("<<{s_tok} {p_tok} {o_tok}>>") != tok {
                    return Err(FileError::Container("non-canonical nested quoted triple"));
                }
                let s_n = self.intern_node(&s_tok)?;
                let p_n = self.intern_pred(&p_tok)?;
                let o_n = self.intern_node(&o_tok)?;
                let idx = u32::try_from(self.aux_triples_raw.len())
                    .map_err(|_| FileError::Container("too many aux nested triples"))?;
                self.aux_triples_raw.push((s_n, p_n, o_n));
                self.aux_triple_map.insert(tok.to_string(), idx);
                return Ok(AUX_TT_TAG | (idx as u64));
            }
            if let Some(&idx) = self.aux_leaf_map.get(tok) {
                return Ok(self.base_node_count + idx as u64);
            }
            let idx = u32::try_from(self.aux_leaves.len())
                .map_err(|_| FileError::Container("too many aux leaf nodes"))?;
            self.aux_leaves.push(tok.to_string());
            self.aux_leaf_map.insert(tok.to_string(), idx);
            Ok(self.base_node_count + idx as u64)
        }
    }

    let total_base_g4 = base_g4_strings.iter().map(Vec::len).sum::<usize>();
    let mut base_rows: Vec<(u64, u32, u64)> = Vec::with_capacity(total_base_g4);
    let mut base_tt_nodes: Vec<u64> = Vec::with_capacity(total_base_g4);
    let mut all_canonical = true;

    {
        let mut interner = Interner {
            base_node_count,
            p_cnt,
            lookup_base_node: &lookup_base_node,
            lookup_base_pred: &lookup_base_pred,
            aux_leaves: &mut aux_leaves,
            aux_leaf_map: &mut aux_leaf_map,
            aux_preds: &mut aux_preds,
            aux_pred_map: &mut aux_pred_map,
            aux_triples_raw: &mut aux_triples_raw,
            aux_triple_map: &mut aux_triple_map,
        };

        for si in 0..3 {
            let g4_start = sec_meta[si].g4_local_start;
            for (k, tok) in base_g4_strings[si].iter().enumerate() {
                let (s_tok, p_tok, o_tok) = quoted_triple_parts(tok)
                    .ok_or(FileError::Container("malformed Group 4 quoted triple"))?;
                if format!("<<{s_tok} {p_tok} {o_tok}>>") != *tok {
                    all_canonical = false;
                }
                let s_n = interner.intern_node(&s_tok)?;
                let p_n = interner.intern_pred(&p_tok)?;
                let o_n = interner.intern_node(&o_tok)?;
                let node_id = sec_node_base[si] + (g4_start - 1) + k as u64;
                base_rows.push((s_n, p_n, o_n));
                base_tt_nodes.push(node_id);
            }
        }
    }

    // Remap any `AUX_TT_TAG | idx` references to their final ID
    // `base_node_count + n_aux_leaves + idx`.
    let n_aux_leaves = aux_leaves.len() as u32;
    let n_aux_preds = aux_preds.len() as u32;
    let n_aux_triples = aux_triples_raw.len() as u32;
    let aux_tt_base = base_node_count + n_aux_leaves as u64;
    let remap_node = |n: u64| -> u64 {
        if (n & AUX_TT_TAG) != 0 {
            aux_tt_base + (n & !AUX_TT_TAG)
        } else {
            n
        }
    };
    for r in &mut base_rows {
        r.0 = remap_node(r.0);
        r.2 = remap_node(r.2);
    }
    for r in &mut aux_triples_raw {
        r.0 = remap_node(r.0);
        r.2 = remap_node(r.2);
    }

    let mut all_rows = base_rows;
    let mut all_tt_nodes = base_tt_nodes;
    for (idx, r) in aux_triples_raw.into_iter().enumerate() {
        all_rows.push(r);
        all_tt_nodes.push(aux_tt_base + idx as u64);
    }

    // Encode forward zstd blocks + reverse sorted zstd blocks + aux string block.
    let mut section_bytes = Vec::new();
    let mut max_raw_block = 0u64;
    let mut fwd_blocks = Vec::new();
    for chunk in all_rows.chunks(BLOCK_ROWS as usize) {
        let raw = encode_fwd_block(chunk);
        max_raw_block = max_raw_block.max(raw.len() as u64);
        let comp = compress(internal_codec, &raw);
        let off = section_bytes.len() as u64;
        section_bytes.extend_from_slice(&comp);
        fwd_blocks.push((off, comp.len() as u64));
    }

    let mut rev_entries: Vec<((u64, u32, u64), u64)> =
        all_rows.into_iter().zip(all_tt_nodes).collect();
    rev_entries.sort_unstable_by_key(|&(k, _)| k);

    let mut rev_blocks = Vec::new();
    for chunk in rev_entries.chunks(BLOCK_ROWS as usize) {
        let raw = encode_rev_block(chunk);
        max_raw_block = max_raw_block.max(raw.len() as u64);
        let comp = compress(internal_codec, &raw);
        let off = section_bytes.len() as u64;
        section_bytes.extend_from_slice(&comp);
        rev_blocks.push(RevBlockMeta {
            first_key: chunk[0].0,
            count: chunk.len() as u32,
            off,
            clen: comp.len() as u64,
        });
    }

    let aux_block = if n_aux_leaves > 0 || n_aux_preds > 0 {
        let raw = encode_aux_block(&aux_leaves, &aux_preds);
        let raw_len = raw.len() as u64;
        max_raw_block = max_raw_block.max(raw_len);
        let comp = compress(internal_codec, &raw);
        let off = section_bytes.len() as u64;
        section_bytes.extend_from_slice(&comp);
        (off, comp.len() as u64, raw_len)
    } else {
        (0, 0, 0)
    };

    let mut out_parts = parts.clone();
    let mut extras = Extras::new(input.len());
    let mut did_elide = false;

    // Optional `0x09` Group 4 dictionary string elision: omit Group 4 chunk bodies
    // (`clen = 0`), splitting any straddling chunk at `first_pure_g4_run` (or
    // lowering `restart_interval` to 1 on a tiny `< ri`-term mixed section).
    if elide_strings && all_canonical {
        for si in 0..3 {
            let g4_count = sec_meta[si].g4_count;
            if g4_count == 0 {
                continue;
            }
            let d = &out_parts.dict[si];
            let lit_end = d.groups.lit_end_u64();
            let mut ri = d.restart_interval.max(1);
            let total_runs = d.term_count.div_ceil(ri as u64);
            let mut first_g4_run = lit_end.div_ceil(ri as u64);

            let mut new_chunks: Vec<(ChunkEnt, u64)> = Vec::new();
            let mut elided_indices: Vec<usize> = Vec::new();
            let mut new_max_raw = d.max_raw;

            if lit_end > 0 && first_g4_run >= total_runs && d.term_count <= 256 {
                // Tiny mixed section (< 1 run): re-encode non-Group-4 prefix at
                // `ri = 1` as chunk 0 and emit chunk 1 (`first_run = lit_end`)
                // with `clen = 0` covering all Group 4 terms!
                ri = 1;
                let mut prefix_terms = Vec::with_capacity(lit_end as usize);
                for local_id in 1..=lit_end {
                    let t = secs[si]
                        .term_u64(local_id)
                        .ok_or(FileError::Container("unable to read prefix term"))?;
                    prefix_terms.push(t.into_bytes());
                }
                let raw_prefix = encode_front_coded(&prefix_terms, 1);
                new_max_raw = new_max_raw.max(raw_prefix.len() as u64);
                let comp_prefix = compress(out_parts.dict_codec, &raw_prefix);
                let mut sink = Sink::new(true, spill_dir, "tt-prefix")?;
                sink.write(&comp_prefix)?;
                sink.flush()?;
                let clen = comp_prefix.len() as u64;
                let off = extras.push(clen, sink);
                new_chunks.push((
                    ChunkEnt {
                        first_run: 0,
                        key: Vec::new(),
                        clen,
                    },
                    off,
                ));
                let sep = TermOrder::Sparql.separator(
                    prefix_terms.last().unwrap(),
                    base_g4_strings[si][0].as_bytes(),
                );
                elided_indices.push(1);
                new_chunks.push((
                    ChunkEnt {
                        first_run: lit_end,
                        key: sep,
                        clen: 0,
                    },
                    off + clen,
                ));
            } else {
                first_g4_run = lit_end.div_ceil(ri as u64);
                for (ci, (c, off)) in d.chunks.iter().enumerate() {
                    let next_run = d
                        .chunks
                        .get(ci + 1)
                        .map_or(total_runs, |(nc, _)| nc.first_run);
                    if c.first_run >= first_g4_run {
                        let new_ci = new_chunks.len();
                        elided_indices.push(new_ci);
                        new_chunks.push((
                            ChunkEnt {
                                first_run: c.first_run,
                                key: c.key.clone(),
                                clen: 0,
                            },
                            *off,
                        ));
                    } else if next_run > first_g4_run && c.clen > 0 {
                        // Straddling chunk: split at `first_g4_run`.
                        let stored = input.read_at(*off, c.clen)?;
                        let body = decompress(out_parts.dict_codec, &stored)?;
                        let terms = decode_chunk_terms(&body)
                            .ok_or(FileError::Container("malformed straddling chunk"))?;
                        let keep_runs = (first_g4_run - c.first_run) as usize;
                        let keep_terms = keep_runs.saturating_mul(ri as usize);
                        if keep_terms > 0 && keep_terms < terms.len() {
                            let prefix = &terms[..keep_terms];
                            let g4_first = &terms[keep_terms];
                            let raw_prefix = encode_front_coded(prefix, ri);
                            new_max_raw = new_max_raw.max(raw_prefix.len() as u64);
                            let comp_prefix = compress(out_parts.dict_codec, &raw_prefix);
                            let mut sink = Sink::new(true, spill_dir, "tt-split")?;
                            sink.write(&comp_prefix)?;
                            sink.flush()?;
                            let clen = comp_prefix.len() as u64;
                            let extra_off = extras.push(clen, sink);
                            new_chunks.push((
                                ChunkEnt {
                                    first_run: c.first_run,
                                    key: c.key.clone(),
                                    clen,
                                },
                                extra_off,
                            ));
                            let sep = TermOrder::Sparql.separator(prefix.last().unwrap(), g4_first);
                            let new_ci = new_chunks.len();
                            elided_indices.push(new_ci);
                            new_chunks.push((
                                ChunkEnt {
                                    first_run: first_g4_run,
                                    key: sep,
                                    clen: 0,
                                },
                                extra_off + clen,
                            ));
                        } else {
                            new_chunks.push((c.clone(), *off));
                        }
                    } else {
                        new_chunks.push((c.clone(), *off));
                    }
                }
            }

            if !elided_indices.is_empty() {
                did_elide = true;
                let mut runs: Vec<(usize, usize)> = Vec::new();
                for ci in elided_indices {
                    match runs.last_mut() {
                        Some(r) if r.0 + r.1 == ci => r.1 += 1,
                        _ => runs.push((ci, 1)),
                    }
                }
                sec_meta[si].elided_runs = runs;
                out_parts.dict[si].restart_interval = ri;
                out_parts.dict[si].chunks = new_chunks;
                out_parts.dict[si].max_raw = new_max_raw;
            }
        }
    }

    // Store `section_bytes` into `extras` so `Parts::triple_terms_data` points
    // to a clean `ByteRange` just like `blob` / `pyramid`.
    let tt_len = section_bytes.len() as u64;
    let mut tt_sink = Sink::new(true, spill_dir, "triple-terms")?;
    tt_sink.write(&section_bytes)?;
    tt_sink.flush()?;
    let tt_off = extras.push(tt_len, tt_sink);

    let root = TripleTermsRoot {
        flags: if did_elide { FLAG_ELIDED_STRINGS } else { 0 },
        base_node_count,
        shared_count: s_cnt,
        subj_only_count: su_cnt,
        base_pred_count: p_cnt,
        sections: sec_meta,
        n_aux_leaves,
        n_aux_preds,
        n_aux_triples,
        block_rows: BLOCK_ROWS,
        fwd_blocks,
        rev_blocks,
        aux_block,
    };
    out_parts.triple_terms_root = Some(root.encode());
    out_parts.triple_terms_data = Some(ByteRange {
        offset: tt_off,
        len: tt_len,
    });
    out_parts.triple_terms_max_block = max_raw_block;

    Ok(Some((out_parts, extras, did_elide, max_raw_block)))
}

/// On-demand non-elided base dictionary term reader for `check_dictionary`
/// (`rete verify`), operating directly over `(Parts, &dyn RangeReader)` without
/// requiring a `'static` `Arc<dyn RangeReader>`.
pub(crate) struct VerifyReconstructor<'a> {
    parts: &'a Parts,
    input: &'a dyn RangeReader,
    tt: TripleTerms,
    chunk_cache: HashMap<(usize, usize), Vec<Vec<u8>>>,
    derived_sec1: HashMap<usize, Vec<Vec<u8>>>,
}

impl<'a> VerifyReconstructor<'a> {
    /// Open from `parts` + `input` if `P_TRIPLE_TERMS` is present.
    pub fn new(
        parts: &'a Parts,
        input: &'a dyn RangeReader,
        internal_codec: u8,
    ) -> Result<Option<(Self, Vec<String>)>, FileError> {
        let Some(unit) = &parts.triple_terms_root else {
            return Ok(None);
        };
        let Some(range) = parts.triple_terms_data else {
            return Ok(Some((
                Self {
                    parts,
                    input,
                    tt: TripleTerms::open(
                        unit,
                        ByteRange { offset: 0, len: 0 },
                        Arc::new(crate::reader::BytesReader(Arc::from(&[][..]))),
                        internal_codec,
                    )?,
                    chunk_cache: HashMap::new(),
                    derived_sec1: HashMap::new(),
                },
                vec!["triple-terms root unit without triple-terms data section".to_string()],
            )));
        };
        let data_bytes = input.read_at(range.offset, range.len)?;
        let reader: Arc<dyn RangeReader + Send + Sync> =
            Arc::new(crate::reader::BytesReader(Arc::from(data_bytes)));
        let tt = TripleTerms::open(
            unit,
            ByteRange {
                offset: 0,
                len: range.len,
            },
            reader,
            internal_codec,
        )?;
        let mut problems = Vec::new();
        for si in 0..3 {
            let expected_g4 = parts.dict[si].groups.triple_count_u64();
            let got_g4 = tt.root().sections[si].g4_count;
            if expected_g4 != got_g4 {
                problems.push(format!(
                    "triple-terms section {si}: g4_count {got_g4} != dictionary Group 4 count {expected_g4}"
                ));
            }
        }
        Ok(Some((
            Self {
                parts,
                input,
                tt,
                chunk_cache: HashMap::new(),
                derived_sec1: HashMap::new(),
            },
            problems,
        )))
    }

    /// Record a chunk of section `1` already rebuilt by `derived::Walk` in case a
    /// Group 4 triple term references a derived subject-only IRI.
    pub fn record_derived_chunk(&mut self, ci: usize, terms: Vec<Vec<u8>>) {
        self.derived_sec1.insert(ci, terms);
    }

    /// Is chunk `ci` of dictionary section `si` elided by `TripleTerms`?
    pub fn is_chunk_elided(&self, si: usize, ci: usize) -> bool {
        self.tt.is_chunk_elided(si, ci)
    }

    fn base_section_term(&mut self, si: usize, local_1based: u64) -> Option<String> {
        let d = self.parts.dict.get(si)?;
        if local_1based == 0 || local_1based > d.term_count {
            return None;
        }
        let ri = d.restart_interval.max(1) as u64;
        let run = (local_1based - 1) / ri;
        let at = d.chunks.partition_point(|(c, _)| c.first_run <= run);
        if at == 0 {
            return None;
        }
        let ci = at - 1;
        let (c, off) = &d.chunks[ci];
        let in_chunk = usize::try_from((local_1based - 1) - c.first_run * ri).ok()?;
        if si == 1 && c.clen == 0 && !self.tt.is_chunk_elided(1, ci) {
            let bytes = self.derived_sec1.get(&ci)?.get(in_chunk)?;
            return std::str::from_utf8(bytes).ok().map(str::to_string);
        }
        if !self.chunk_cache.contains_key(&(si, ci)) {
            if c.clen == 0 {
                return None;
            }
            let stored = self.input.read_at(*off, c.clen).ok()?;
            let body = decompress(self.parts.dict_codec, &stored).ok()?;
            let terms = decode_chunk_terms(&body)?;
            self.chunk_cache.insert((si, ci), terms);
        }
        let bytes = self.chunk_cache.get(&(si, ci))?.get(in_chunk)?;
        std::str::from_utf8(bytes).ok().map(str::to_string)
    }

    fn reconstruct_node(&mut self, node: u64) -> Option<String> {
        if self.tt.is_triple_node(node) {
            let (s_node, p_id, o_node) = self.tt.components_of_node(node)?;
            let s = self.reconstruct_node(s_node)?;
            let p = self.reconstruct_pred(p_id)?;
            let o = self.reconstruct_node(o_node)?;
            return Some(format!("<<{s} {p} {o}>>"));
        }
        if node < self.tt.root.base_node_count {
            let s_cnt = self.tt.root.shared_count;
            let su_cnt = self.tt.root.subj_only_count;
            let (si, local) = if node < s_cnt {
                (0usize, node + 1)
            } else if node < s_cnt + su_cnt {
                (1usize, node - s_cnt + 1)
            } else {
                (2usize, node - s_cnt - su_cnt + 1)
            };
            self.base_section_term(si, local)
        } else {
            let aux_idx = usize::try_from(node - self.tt.root.base_node_count).ok()?;
            self.tt.aux_store()?.leaves.get(aux_idx).cloned()
        }
    }

    fn reconstruct_pred(&mut self, p_id: u32) -> Option<String> {
        if p_id == 0 {
            return None;
        }
        if p_id <= self.tt.root.base_pred_count {
            self.base_section_term(3, p_id as u64)
        } else {
            let aux_idx = (p_id - self.tt.root.base_pred_count - 1) as usize;
            self.tt.aux_store()?.preds.get(aux_idx).cloned()
        }
    }

    /// Reconstruct all UTF-8 terms of elided Group 4 chunk `(si, ci)`.
    pub fn reconstruct_chunk(&mut self, si: usize, ci: usize) -> Option<Vec<Vec<u8>>> {
        if !self.tt.is_chunk_elided(si, ci) {
            return None;
        }
        let d = self.parts.dict.get(si)?;
        let ri = d.restart_interval.max(1) as u64;
        let first_run = d.chunks.get(ci)?.0.first_run;
        let start_0 = first_run.checked_mul(ri)?;
        let end_0 = match d.chunks.get(ci + 1) {
            Some((next, _)) => next.first_run.saturating_mul(ri).min(d.term_count),
            None => d.term_count,
        };
        if end_0 < start_0 {
            return None;
        }
        let mut out = Vec::with_capacity((end_0 - start_0) as usize);
        for idx0 in start_0..end_0 {
            let node = self.tt.sec_node_base[si] + idx0;
            out.push(self.reconstruct_node(node)?.into_bytes());
        }
        Some(out)
    }
}
