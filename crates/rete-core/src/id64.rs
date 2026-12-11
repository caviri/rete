//! 64-bit hybrid term-ID triple blocks, two-level tile directories, BGP query
//! engine, and `v06` container writer for datasets with `Header06::id_widths != 0`.
//!
//! When every per-role maximum ID (`[subjects, objects, predicates, graphs]`) fits
//! in `u32`, `Header06::id_widths == 0` and the engine stays on the zero-overhead
//! `[u32; 3]` [`crate::triples::TripleBlock`] / [`crate::index::GraphIndex`] path.
//! Whenever any role exceeds `u32::MAX` (or a file stamps a non-zero width bit in
//! header byte `77`), [`Index64`] reads the **identical** on-disk LEB128 varint
//! tile framing without truncating deltas, zone maps, or directory bounds to `u32`.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use crate::bgp::{PatternTerm, TriplePattern};
use crate::chunk_cache::ChunkCache;
use crate::dictionary::Dictionary;
use crate::file::{compress, decompress_bounded, writer_codec, FileError, TermTriple};
use crate::index::{
    ensure_leaves_across, IndexPermutation, LeafDir, LeafFetch, PermSet, NUM_PERMS,
};
use crate::reader::RangeReader;
use crate::row::{Ctx, Row, Val};

type RowIter<'q> = Box<dyn Iterator<Item = Row> + 'q>;
use crate::term_order::{GroupCounts, TermOrder};
use crate::triples::TripleError;
use crate::v06::{
    self, content_hash, decode_index_root, decode_tile_leaf, digest16, encode_chunk_leaf,
    encode_dict_root, encode_index_root, encode_tile_leaf, footer, id_widths_for, kind, tag,
    ChunkEnt, DictSecRoot, Header06, LeafRef, PermRoot, Root06, Sec06, TileEnt, HEADER_LEN,
    VERSION,
};
use crate::varint::{read_uvarint, write_uvarint};

/// A 64-bit triple of dictionary IDs in a permutation's component order.
pub type Triple64 = (u64, u64, u64);

/// A 64-bit triple pattern `(s, p, o)` (`None` = wildcard, `Some(id)` = bound).
pub type Pattern64 = (Option<u64>, Option<u64>, Option<u64>);

/// Per-block 64-bit summary statistics enabling block-skipping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZoneMap64 {
    /// Minimum leading component.
    pub min_a: u64,
    /// Maximum leading component.
    pub max_a: u64,
    /// Minimum middle component.
    pub min_b: u64,
    /// Maximum middle component.
    pub max_b: u64,
    /// Minimum trailing component.
    pub min_c: u64,
    /// Maximum trailing component.
    pub max_c: u64,
    /// Triples stored in this block.
    pub count: u64,
}

impl ZoneMap64 {
    /// Could a triple with the given bound components live in this block?
    pub fn may_contain(&self, a: Option<u64>, b: Option<u64>, c: Option<u64>) -> bool {
        let in_range = |v: Option<u64>, lo: u64, hi: u64| v.is_none_or(|x| lo <= x && x <= hi);
        in_range(a, self.min_a, self.max_a)
            && in_range(b, self.min_b, self.max_b)
            && in_range(c, self.min_c, self.max_c)
    }
}

/// Accumulates 64-bit triples and serializes a grouped delta-varint block using
/// the exact same wire grammar as [`crate::triples::TripleBlockBuilder`].
#[derive(Default)]
pub struct TripleBlock64Builder {
    triples: Vec<Triple64>,
}

impl TripleBlock64Builder {
    /// Create an empty 64-bit triple block builder.
    pub fn new() -> Self {
        Self::default()
    }

    /// Push one permuted `(a, b, c)` triple.
    pub fn push(&mut self, t: Triple64) {
        self.triples.push(t);
    }

    /// Number of staged triples.
    pub fn len(&self) -> usize {
        self.triples.len()
    }

    /// Whether no triples have been staged.
    pub fn is_empty(&self) -> bool {
        self.triples.is_empty()
    }

    /// Sort, deduplicate, and encode into the grouped delta-varint wire format.
    pub fn build(mut self) -> Vec<u8> {
        self.triples.sort_unstable();
        self.triples.dedup();
        let t = &self.triples;

        let mut out = Vec::new();
        if t.is_empty() {
            for _ in 0..8 {
                write_uvarint(&mut out, 0);
            }
            return out;
        }

        let (mut min_a, mut max_a) = (u64::MAX, 0u64);
        let (mut min_b, mut max_b) = (u64::MAX, 0u64);
        let (mut min_c, mut max_c) = (u64::MAX, 0u64);
        for &(a, b, c) in t {
            min_a = min_a.min(a);
            max_a = max_a.max(a);
            min_b = min_b.min(b);
            max_b = max_b.max(b);
            min_c = min_c.min(c);
            max_c = max_c.max(c);
        }
        for v in [min_a, max_a, min_b, max_b, min_c, max_c, t.len() as u64] {
            write_uvarint(&mut out, v);
        }

        type BGroup64 = (u64, Vec<u64>);
        type AGroup64 = (u64, Vec<BGroup64>);
        let mut i = 0;
        let mut a_groups: Vec<AGroup64> = Vec::new();
        while i < t.len() {
            let a = t[i].0;
            let mut b_groups: Vec<BGroup64> = Vec::new();
            while i < t.len() && t[i].0 == a {
                let b = t[i].1;
                let mut cs = Vec::new();
                while i < t.len() && t[i].0 == a && t[i].1 == b {
                    cs.push(t[i].2);
                    i += 1;
                }
                b_groups.push((b, cs));
            }
            a_groups.push((a, b_groups));
        }

        write_uvarint(&mut out, a_groups.len() as u64);
        let mut prev_a = 0u64;
        for (a, b_groups) in &a_groups {
            write_uvarint(&mut out, *a - prev_a);
            prev_a = *a;
            write_uvarint(&mut out, b_groups.len() as u64);
            let mut prev_b = 0u64;
            for (b, cs) in b_groups {
                write_uvarint(&mut out, *b - prev_b);
                prev_b = *b;
                write_uvarint(&mut out, cs.len() as u64);
                let mut prev_c = 0u64;
                for &c in cs {
                    write_uvarint(&mut out, c - prev_c);
                    prev_c = c;
                }
            }
        }
        out
    }
}

#[inline]
fn rd64(bytes: &[u8], pos: &mut usize) -> Option<u64> {
    let (v, n) = read_uvarint(bytes.get(*pos..)?)?;
    *pos += n;
    Some(v)
}

const B_FAT64: u64 = 64;
const B_STRIDE64: u64 = 32;

struct BCheck64 {
    b_first: u64,
    b_prev: u64,
    pos: usize,
    b_rem: u64,
}

struct DirEntry64 {
    a: u64,
    pos: usize,
    num_b: u64,
    a_rem_after: u64,
    chk_start: usize,
    chk_len: usize,
}

/// Intra-block 64-bit group directory for O(log G) point probes.
pub struct GroupDirectory64 {
    entries: Vec<DirEntry64>,
    checks: Vec<BCheck64>,
}

/// A parsed 64-bit triple block.
pub struct TripleBlock64<'a> {
    bytes: &'a [u8],
    zone: ZoneMap64,
    body_start: usize,
}

impl<'a> TripleBlock64<'a> {
    /// Parse the leading 7-varint 64-bit zone map.
    pub fn parse(bytes: &'a [u8]) -> Result<Self, TripleError> {
        let mut pos = 0;
        let take = |pos: &mut usize| -> Result<u64, TripleError> {
            rd64(bytes, pos).ok_or(TripleError::Malformed("truncated 64-bit zone map"))
        };
        let zone = ZoneMap64 {
            min_a: take(&mut pos)?,
            max_a: take(&mut pos)?,
            min_b: take(&mut pos)?,
            max_b: take(&mut pos)?,
            min_c: take(&mut pos)?,
            max_c: take(&mut pos)?,
            count: take(&mut pos)?,
        };
        Ok(Self {
            bytes,
            zone,
            body_start: pos,
        })
    }

    /// Block zone map.
    pub fn zone(&self) -> &ZoneMap64 {
        &self.zone
    }

    /// Decode all triples in ascending order (bounds-checked, panic-free).
    pub fn triples(&self) -> Vec<Triple64> {
        self.try_triples().unwrap_or_default()
    }

    fn try_triples(&self) -> Option<Vec<Triple64>> {
        let cap = usize::try_from(self.zone.count)
            .unwrap_or(self.bytes.len())
            .min(self.bytes.len());
        let mut out = Vec::with_capacity(cap);
        let mut pos = self.body_start;
        let num_a = rd64(self.bytes, &mut pos)?;
        let mut a = 0u64;
        for _ in 0..num_a {
            a = a.checked_add(rd64(self.bytes, &mut pos)?)?;
            let num_b = rd64(self.bytes, &mut pos)?;
            let mut b = 0u64;
            for _ in 0..num_b {
                b = b.checked_add(rd64(self.bytes, &mut pos)?)?;
                let num_c = rd64(self.bytes, &mut pos)?;
                let mut c = 0u64;
                for _ in 0..num_c {
                    c = c.checked_add(rd64(self.bytes, &mut pos)?)?;
                    out.push((a, b, c));
                }
            }
        }
        Some(out)
    }

    /// Build the intra-block a-group directory.
    pub fn group_directory(&self) -> GroupDirectory64 {
        let bytes = self.bytes;
        let mut entries = Vec::new();
        let mut checks = Vec::new();
        let mut p = self.body_start;
        let mut walk = || -> Option<()> {
            let num_a = rd64(bytes, &mut p)?;
            let cap = usize::try_from(num_a)
                .unwrap_or(bytes.len())
                .min(bytes.len());
            entries.reserve(cap);
            let mut a = 0u64;
            for i in 0..num_a {
                a = a.checked_add(rd64(bytes, &mut p)?)?;
                let num_b = rd64(bytes, &mut p)?;
                let fat = num_b > B_FAT64;
                entries.push(DirEntry64 {
                    a,
                    pos: p,
                    num_b,
                    a_rem_after: num_a - 1 - i,
                    chk_start: checks.len(),
                    chk_len: 0,
                });
                let mut b = 0u64;
                for j in 0..num_b {
                    let at = p;
                    let prev_b = b;
                    b = b.checked_add(rd64(bytes, &mut p)?)?;
                    if fat && j % B_STRIDE64 == 0 {
                        checks.push(BCheck64 {
                            b_first: b,
                            b_prev: prev_b,
                            pos: at,
                            b_rem: num_b - j,
                        });
                        if let Some(e) = entries.last_mut() {
                            e.chk_len += 1;
                        }
                    }
                    let nc = rd64(bytes, &mut p)?;
                    for _ in 0..nc {
                        rd64(bytes, &mut p)?;
                    }
                }
            }
            Some(())
        };
        let _ = walk();
        GroupDirectory64 { entries, checks }
    }

    /// Binary-search probe for a bound leading component `pa`.
    pub fn scan_from(
        &self,
        dir: &GroupDirectory64,
        pa: u64,
        pb: Option<u64>,
        pc: Option<u64>,
    ) -> BlockCursor64<'a> {
        let mut cursor = BlockCursor64 {
            bytes: self.bytes,
            pos: self.body_start,
            a: 0,
            b: 0,
            c: 0,
            a_rem: 0,
            b_rem: 0,
            c_rem: 0,
            started: true,
            pa: Some(pa),
            pb,
            pc,
        };
        if let Ok(i) = dir.entries.binary_search_by_key(&pa, |e| e.a) {
            let e = &dir.entries[i];
            cursor.pos = e.pos;
            cursor.a = e.a;
            cursor.a_rem = e.a_rem_after;
            cursor.b_rem = e.num_b;
            if let (Some(y), true) = (pb, e.chk_len > 0) {
                let cs = dir
                    .checks
                    .get(e.chk_start..e.chk_start.saturating_add(e.chk_len))
                    .unwrap_or(&[]);
                let k = cs.partition_point(|c| c.b_first <= y);
                match k.checked_sub(1).and_then(|k| cs.get(k)) {
                    Some(c) => {
                        cursor.pos = c.pos;
                        cursor.b = c.b_prev;
                        cursor.b_rem = c.b_rem;
                    }
                    None => cursor.b_rem = 0,
                }
            }
        }
        cursor
    }

    /// Lazy streaming cursor over matching `(a, b, c)` triples.
    pub fn scan(&self, pa: Option<u64>, pb: Option<u64>, pc: Option<u64>) -> BlockCursor64<'a> {
        BlockCursor64 {
            bytes: self.bytes,
            pos: self.body_start,
            a: 0,
            b: 0,
            c: 0,
            a_rem: 0,
            b_rem: 0,
            c_rem: 0,
            started: false,
            pa,
            pb,
            pc,
        }
    }
}

/// Streaming cursor over a [`TripleBlock64`].
pub struct BlockCursor64<'a> {
    bytes: &'a [u8],
    pos: usize,
    a: u64,
    b: u64,
    c: u64,
    a_rem: u64,
    b_rem: u64,
    c_rem: u64,
    started: bool,
    pa: Option<u64>,
    pb: Option<u64>,
    pc: Option<u64>,
}

impl Iterator for BlockCursor64<'_> {
    type Item = Triple64;

    fn next(&mut self) -> Option<Triple64> {
        let bytes = self.bytes;
        if !self.started {
            self.a_rem = rd64(bytes, &mut self.pos)?;
            self.started = true;
        }
        loop {
            while self.c_rem > 0 {
                self.c_rem -= 1;
                self.c = self.c.checked_add(rd64(bytes, &mut self.pos)?)?;
                if self.pc.is_none_or(|z| z == self.c) {
                    return Some((self.a, self.b, self.c));
                }
            }
            while self.b_rem > 0 {
                self.b_rem -= 1;
                self.b = self.b.checked_add(rd64(bytes, &mut self.pos)?)?;
                if self.pa.is_some() && self.pb.is_some_and(|y| self.b > y) {
                    return None;
                }
                let num_c = rd64(bytes, &mut self.pos)?;
                if self.pb.is_some_and(|y| y != self.b) {
                    for _ in 0..num_c {
                        rd64(bytes, &mut self.pos)?;
                    }
                    continue;
                }
                self.c = 0;
                self.c_rem = num_c;
                break;
            }
            if self.c_rem > 0 {
                continue;
            }
            if self.a_rem == 0 {
                return None;
            }
            self.a_rem -= 1;
            self.a = self.a.checked_add(rd64(bytes, &mut self.pos)?)?;
            let num_b = rd64(bytes, &mut self.pos)?;
            self.b = 0;
            if let Some(x) = self.pa {
                if self.a > x {
                    return None;
                }
                if self.a < x {
                    for _ in 0..num_b {
                        rd64(bytes, &mut self.pos)?;
                        let nc = rd64(bytes, &mut self.pos)?;
                        for _ in 0..nc {
                            rd64(bytes, &mut self.pos)?;
                        }
                    }
                    continue;
                }
            }
            self.b_rem = num_b;
        }
    }
}

/// One 64-bit tile descriptor decoded from `INDEX_LEAVES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tile64 {
    /// Minimum leading ID.
    pub min_a: u64,
    /// Maximum leading ID.
    pub max_a: u64,
    /// `(min_b, max_b, min_c, max_c)` tile synopsis.
    pub syn: (u64, u64, u64, u64),
    /// Absolute byte offset in the file.
    pub offset: u64,
    /// Compressed byte length.
    pub clen: u64,
}

impl Tile64 {
    /// Does the 64-bit synopsis admit `(pb, pc)`?
    pub fn syn_admits(&self, pb: Option<u64>, pc: Option<u64>) -> bool {
        let ok = |v: Option<u64>, lo: u64, hi: u64| v.is_none_or(|x| lo <= x && x <= hi);
        ok(pb, self.syn.0, self.syn.1) && ok(pc, self.syn.2, self.syn.3)
    }
}

/// One 64-bit tile directory leaf from `PermRoot`.
#[derive(Debug, Clone)]
pub struct TileLeaf64 {
    /// Index of the leaf's first tile in the permutation.
    pub first: usize,
    /// Number of tiles in the leaf.
    pub n: usize,
    /// First tile's `min_a`.
    pub min_a: u64,
    /// Last tile's `max_a`.
    pub max_a: u64,
    /// Stored leaf byte range `(offset, len)`.
    pub leaf: (u64, u64),
    /// Absolute offset of the leaf's first tile in `INDEX_DATA`.
    pub tile_base: u64,
}

type TileCell64 = OnceLock<Box<[Tile64]>>;

/// Two-level 64-bit tile directory for one permutation.
pub struct LeafedTiles64 {
    leaves: Vec<TileLeaf64>,
    cells: Vec<TileCell64>,
    total: usize,
    fetch: LeafFetch,
    codec: u8,
    max_block: u64,
    failed: AtomicBool,
}

impl LeafDir for LeafedTiles64 {
    fn missing_leaf(&self, li: usize) -> Option<(u64, u64)> {
        (li < self.cells.len() && self.cells[li].get().is_none()).then(|| self.leaves[li].leaf)
    }

    fn install_leaf(&self, li: usize, stored: &[u8]) {
        match self.decode_leaf(li, stored) {
            Some(v) => {
                let _ = self.cells[li].set(v);
            }
            None => self.failed.store(true, Ordering::Relaxed),
        }
    }

    fn fail_leaves(&self) {
        self.failed.store(true, Ordering::Relaxed);
    }

    fn leaf_fetch(&self) -> &LeafFetch {
        &self.fetch
    }
}

impl LeafedTiles64 {
    /// Construct a 64-bit leafed tile directory.
    pub fn new(leaves: Vec<TileLeaf64>, total: usize, fetch: LeafFetch, codec: u8) -> Self {
        let cells = leaves.iter().map(|_| OnceLock::new()).collect();
        Self {
            leaves,
            cells,
            total,
            fetch,
            codec,
            max_block: u64::MAX,
            failed: AtomicBool::new(false),
        }
    }

    /// Cap leaf decompression size.
    pub fn with_max_block(mut self, max: u64) -> Self {
        self.max_block = max;
        self
    }

    fn leaf_of(&self, ti: usize) -> usize {
        self.leaves
            .partition_point(|l| l.first <= ti)
            .saturating_sub(1)
    }

    fn decode_leaf(&self, li: usize, stored: &[u8]) -> Option<Box<[Tile64]>> {
        let l = &self.leaves[li];
        let raw = decompress_bounded(self.codec, stored, self.max_block).ok()?;
        let ents = decode_tile_leaf(&raw, l.n).ok()?;
        let mut at = l.tile_base;
        let mut out = Vec::with_capacity(ents.len());
        for e in ents {
            out.push(Tile64 {
                min_a: e.min_a,
                max_a: e.max_a,
                syn: e.syn,
                offset: at,
                clen: e.clen,
            });
            at = at.checked_add(e.clen)?;
        }
        Some(out.into_boxed_slice())
    }

    /// Fault leaves `lis` in one coalesced batch.
    pub fn ensure_leaves(&self, lis: &[usize]) {
        ensure_leaves_across(&[(self, lis)]);
    }

    /// Get tile descriptor `ti`, faulting its leaf if needed.
    pub fn get(&self, ti: usize) -> Option<Tile64> {
        if ti >= self.total {
            return None;
        }
        let li = self.leaf_of(ti);
        if self.cells[li].get().is_none() {
            self.ensure_leaves(&[li]);
        }
        self.cells[li]
            .get()?
            .get(ti - self.leaves[li].first)
            .copied()
    }

    /// Total tiles in this permutation.
    pub fn len(&self) -> usize {
        self.total
    }

    /// Whether this permutation has zero tiles.
    pub fn is_empty(&self) -> bool {
        self.total == 0
    }

    /// Candidate tile range `[start, end)` for an optional bound leading ID `pa`.
    pub fn tile_span(&self, pa: Option<u64>) -> (usize, usize) {
        let Some(a) = pa else {
            return (0, self.total);
        };
        if self.total == 0 || self.leaves.is_empty() {
            return (0, 0);
        }
        let l0 = self.leaves.partition_point(|l| l.max_a < a);
        let l1 = self.leaves.partition_point(|l| l.min_a <= a);
        if l0 >= l1 {
            return (0, 0);
        }
        self.ensure_leaves(&(l0..l1).collect::<Vec<_>>());
        let first_tile = self.leaves[l0].first;
        let end_tile = self.leaves[l1 - 1].first + self.leaves[l1 - 1].n;
        // Binary search inside faulted leaves [first_tile, end_tile).
        let (mut lo, mut hi) = (first_tile, end_tile);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            match self.get(mid) {
                Some(t) if t.max_a < a => lo = mid + 1,
                _ => hi = mid,
            }
        }
        let start = lo;
        let (mut lo2, mut hi2) = (start, end_tile);
        while lo2 < hi2 {
            let mid = lo2 + (hi2 - lo2) / 2;
            match self.get(mid) {
                Some(t) if t.min_a <= a => lo2 = mid + 1,
                _ => hi2 = mid,
            }
        }
        (start, lo2)
    }
}

/// Permute a 64-bit canonical `(s, p, o)` triple into `perm`'s stored `(a, b, c)` order.
#[inline]
pub fn permute64(perm: IndexPermutation, (s, p, o): Triple64) -> Triple64 {
    match perm {
        IndexPermutation::Spo => (s, p, o),
        IndexPermutation::Pos => (p, o, s),
        IndexPermutation::Osp => (o, s, p),
        IndexPermutation::Sop => (s, o, p),
        IndexPermutation::Pso => (p, s, o),
        IndexPermutation::Ops => (o, p, s),
    }
}

/// Restore canonical `(s, p, o)` order from `perm`'s stored `(a, b, c)` triple.
#[inline]
pub fn unpermute64(perm: IndexPermutation, (a, b, c): Triple64) -> Triple64 {
    match perm {
        IndexPermutation::Spo => (a, b, c),
        IndexPermutation::Pos => (c, a, b),
        IndexPermutation::Osp => (b, c, a),
        IndexPermutation::Sop => (a, c, b),
        IndexPermutation::Pso => (b, a, c),
        IndexPermutation::Ops => (c, b, a),
    }
}

/// Permute a 64-bit `(s, p, o)` pattern into `[pa, pb, pc]`.
#[inline]
pub fn order_pattern64(perm: IndexPermutation, (s, p, o): Pattern64) -> [Option<u64>; 3] {
    match perm {
        IndexPermutation::Spo => [s, p, o],
        IndexPermutation::Pos => [p, o, s],
        IndexPermutation::Osp => [o, s, p],
        IndexPermutation::Sop => [s, o, p],
        IndexPermutation::Pso => [p, s, o],
        IndexPermutation::Ops => [o, p, s],
    }
}

/// Choose the best stored permutation in `perms` for `pattern`.
pub fn best_permutation64(perms: PermSet, pattern: Pattern64) -> IndexPermutation {
    let dummy = (
        pattern.0.map(|_| 1u32),
        pattern.1.map(|_| 1u32),
        pattern.2.map(|_| 1u32),
    );
    crate::index::GraphIndex::best_permutation_in(perms, dummy)
}

/// 64-bit hybrid permutation index reader used whenever `Header06::id_widths != 0`.
pub struct Index64 {
    perms: PermSet,
    lists: [Option<Arc<LeafedTiles64>>; NUM_PERMS],
    reader: Arc<dyn RangeReader + Send + Sync>,
    cache: Arc<ChunkCache>,
    block_codec: u8,
    max_tile_raw: u64,
    id_widths: u8,
    failed: AtomicBool,
}

/// Alias for [`Index64`] emphasizing its role on `v06` files with hybrid `u64` term-ID widths.
pub type HybridV06Reader = Index64;

impl Index64 {
    /// Open the 64-bit default-graph permutation index of a `V06File`.
    pub fn from_v06(f: &v06::open::V06File) -> Result<Self, FileError> {
        let unit = f
            .root
            .unit(tag::INDEX)
            .ok_or(FileError::Container("0x06 file has no index"))?;
        let perms_root = decode_index_root(unit)?;
        let leaves_base = f.section(kind::INDEX_LEAVES).map_or(0, |r| r.offset);
        let data_base = f.section(kind::INDEX_DATA).map_or(0, |r| r.offset);
        let perms = f.h.perms();
        let mut lists: [Option<Arc<LeafedTiles64>>; NUM_PERMS] = Default::default();
        for p in &perms_root {
            if p.si >= NUM_PERMS {
                return Err(FileError::Container("0x06 index: bad permutation"));
            }
            let leaves: Vec<TileLeaf64> = p
                .leaves
                .iter()
                .map(|(l, mn, mx, toff)| TileLeaf64 {
                    first: l.first,
                    n: l.n,
                    min_a: *mn,
                    max_a: *mx,
                    leaf: (leaves_base + l.off, l.len),
                    tile_base: data_base + p.data_off + toff,
                })
                .collect();
            lists[p.si] = Some(Arc::new(
                LeafedTiles64::new(leaves, p.n_tiles, f.fetch(), f.h.internal_codec)
                    .with_max_block(f.bound(kind::INDEX_LEAVES)),
            ));
        }
        for perm in perms.iter() {
            if lists[perm.section_index()].is_none() {
                return Err(FileError::Container(
                    "0x06 index lacks a stored permutation",
                ));
            }
        }
        Ok(Self {
            perms,
            lists,
            reader: f.reader.clone(),
            cache: ChunkCache::unlimited_arc(),
            block_codec: f.h.block_codec,
            max_tile_raw: f.bound(kind::INDEX_DATA),
            id_widths: f.h.id_widths,
            failed: AtomicBool::new(false),
        })
    }

    /// Raw `id_widths` byte from header offset `77`.
    pub fn id_widths(&self) -> u8 {
        self.id_widths
    }

    /// Whether any tile or leaf fetch failed.
    pub fn load_incomplete(&self) -> bool {
        self.failed.load(Ordering::Relaxed)
            || self
                .lists
                .iter()
                .flatten()
                .any(|l| l.failed.load(Ordering::Relaxed))
    }

    /// Reset recorded fetch failures.
    pub fn reset_load_failure(&self) {
        self.failed.store(false, Ordering::Relaxed);
        for l in self.lists.iter().flatten() {
            l.failed.store(false, Ordering::Relaxed);
        }
    }

    fn tile_bytes(&self, si: usize, ti: usize, tile: &Tile64) -> Option<Arc<[u8]>> {
        let key = (16 + si as u8, ti as u32);
        if let Some(entry) = self.cache.get(key) {
            return Some(Arc::from(entry.body().to_vec()));
        }
        let raw = self.reader.read_at(tile.offset, tile.clen).ok()?;
        let body = decompress_bounded(self.block_codec, &raw, self.max_tile_raw).ok()?;
        let entry = self.cache.insert(key, Arc::from(body));
        Some(Arc::from(entry.body().to_vec()))
    }

    /// Estimate matching rows for `pattern` from tile span metadata.
    pub fn estimate_matches(&self, pattern: Pattern64) -> usize {
        let perm = best_permutation64(self.perms, pattern);
        let si = perm.section_index();
        let Some(list) = &self.lists[si] else {
            return 0;
        };
        let [pa, pb, pc] = order_pattern64(perm, pattern);
        let (start, end) = list.tile_span(pa);
        let mut tiles = 0usize;
        for ti in start..end {
            if let Some(t) = list.get(ti) {
                if t.syn_admits(pb, pc) {
                    tiles += 1;
                }
            }
        }
        tiles
    }

    /// Lazily scan canonical `(s_id, p_id, o_id)` 64-bit triples matching `pattern`.
    pub fn scan_iter(&self, pattern: Pattern64) -> impl Iterator<Item = Triple64> + '_ {
        let perm = best_permutation64(self.perms, pattern);
        let si = perm.section_index();
        let [pa, pb, pc] = order_pattern64(perm, pattern);
        let (start, end) = self.lists[si].as_ref().map_or((0, 0), |l| l.tile_span(pa));
        Scan64Iter {
            idx: self,
            perm,
            si,
            pa,
            pb,
            pc,
            ti: start,
            end,
            cur: std::iter::empty::<Triple64>()
                .collect::<Vec<_>>()
                .into_iter(),
        }
    }

    /// Materialize all 64-bit triples matching `pattern`.
    pub fn match_pattern(&self, pattern: Pattern64) -> Vec<Triple64> {
        self.scan_iter(pattern).collect()
    }

    /// Count 64-bit triples matching `pattern`.
    pub fn count_pattern(&self, pattern: Pattern64) -> u64 {
        self.scan_iter(pattern).count() as u64
    }

    /// Resolve a string triple pattern `(s, p, o)` against `dict` and return
    /// matching [`TermTriple`]s without truncating 64-bit IDs.
    pub fn query_terms(
        &self,
        dict: &Dictionary,
        s: Option<&str>,
        p: Option<&str>,
        o: Option<&str>,
    ) -> Vec<TermTriple> {
        let sid = match s {
            Some(t) => match dict.subject_id_u64(t) {
                Some(id) => Some(id),
                None => return Vec::new(),
            },
            None => None,
        };
        let pid = match p {
            Some(t) => match dict.predicate_id_u64(t) {
                Some(id) => Some(id),
                None => return Vec::new(),
            },
            None => None,
        };
        let oid = match o {
            Some(t) => match dict.object_id_u64(t) {
                Some(id) => Some(id),
                None => return Vec::new(),
            },
            None => None,
        };
        let ids = self.match_pattern((sid, pid, oid));
        if !ids.is_empty() {
            let mut nodes = Vec::with_capacity(ids.len() * 2);
            let mut preds = Vec::with_capacity(ids.len());
            for &(s_id, p_id, o_id) in &ids {
                nodes.push(dict.subject_id_to_node_u64(s_id));
                nodes.push(dict.object_id_to_node_u64(o_id));
                preds.push(p_id);
            }
            dict.prefetch_terms_u64(&nodes, &preds);
        }
        ids.into_iter()
            .filter_map(|(s_id, p_id, o_id)| {
                Some((
                    dict.subject_term_u64(s_id)?,
                    dict.predicate_term_u64(p_id)?,
                    dict.object_term_u64(o_id)?,
                ))
            })
            .collect()
    }
}

struct Scan64Iter<'a> {
    idx: &'a Index64,
    perm: IndexPermutation,
    si: usize,
    pa: Option<u64>,
    pb: Option<u64>,
    pc: Option<u64>,
    ti: usize,
    end: usize,
    cur: std::vec::IntoIter<Triple64>,
}

impl Iterator for Scan64Iter<'_> {
    type Item = Triple64;

    fn next(&mut self) -> Option<Triple64> {
        loop {
            if let Some(t) = self.cur.next() {
                return Some(t);
            }
            if self.ti >= self.end {
                return None;
            }
            let ti = self.ti;
            self.ti += 1;
            let Some(list) = &self.idx.lists[self.si] else {
                return None;
            };
            let Some(tile) = list.get(ti) else {
                self.idx.failed.store(true, Ordering::Relaxed);
                continue;
            };
            if !tile.syn_admits(self.pb, self.pc) {
                continue;
            }
            let Some(body) = self.idx.tile_bytes(self.si, ti, &tile) else {
                self.idx.failed.store(true, Ordering::Relaxed);
                continue;
            };
            let Ok(blk) = TripleBlock64::parse(&body) else {
                self.idx.failed.store(true, Ordering::Relaxed);
                continue;
            };
            if !blk.zone().may_contain(self.pa, self.pb, self.pc) {
                continue;
            }
            let perm = self.perm;
            let matched: Vec<Triple64> = match self.pa {
                Some(a) => {
                    let dir = blk.group_directory();
                    blk.scan_from(&dir, a, self.pb, self.pc)
                        .map(|t| unpermute64(perm, t))
                        .collect()
                }
                None => blk
                    .scan(None, self.pb, self.pc)
                    .map(|t| unpermute64(perm, t))
                    .collect(),
            };
            self.cur = matched.into_iter();
        }
    }
}

// ---------------------------------------------------------------------------
// 64-bit SPARQL BGP & DistinctUnion evaluation
// ---------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum SlotTerm64 {
    Var(usize),
    Node(u64),
    Pred(u64),
}

fn lower64(
    patterns: &[TriplePattern],
    ctx: &Ctx,
) -> Option<Vec<(SlotTerm64, SlotTerm64, SlotTerm64)>> {
    let dict = ctx.rete.dictionary();
    let node = |t: &PatternTerm| -> Option<SlotTerm64> {
        match t {
            PatternTerm::Var(v) => ctx.slots.slot(v).map(SlotTerm64::Var),
            PatternTerm::Const(c) => dict.term_to_node_u64(c).map(SlotTerm64::Node),
        }
    };
    let pred = |t: &PatternTerm| -> Option<SlotTerm64> {
        match t {
            PatternTerm::Var(v) => ctx.slots.slot(v).map(SlotTerm64::Var),
            PatternTerm::Const(c) => dict.predicate_id_u64(c).map(SlotTerm64::Pred),
        }
    };
    let mut out = Vec::with_capacity(patterns.len());
    for p in patterns {
        out.push((node(&p.s)?, pred(&p.p)?, node(&p.o)?));
    }
    Some(out)
}

fn probe_subject64(ctx: &Ctx, t: &SlotTerm64, base: &Row) -> Option<Option<u64>> {
    let dict = ctx.rete.dictionary();
    match t {
        SlotTerm64::Node(n) => dict.node_as_subject_id_u64(*n).map(Some),
        SlotTerm64::Pred(_) => None,
        SlotTerm64::Var(i) => match &base[*i] {
            None => Some(None),
            Some(Val::Id(v)) if *v >= 0 => dict.node_as_subject_id_u64(*v as u64).map(Some),
            Some(_) => None,
        },
    }
}

fn probe_object64(ctx: &Ctx, t: &SlotTerm64, base: &Row) -> Option<Option<u64>> {
    let dict = ctx.rete.dictionary();
    match t {
        SlotTerm64::Node(n) => dict.node_as_object_id_u64(*n).map(Some),
        SlotTerm64::Pred(_) => None,
        SlotTerm64::Var(i) => match &base[*i] {
            None => Some(None),
            Some(Val::Id(v)) if *v >= 0 => dict.node_as_object_id_u64(*v as u64).map(Some),
            Some(_) => None,
        },
    }
}

fn probe_predicate64(ctx: &Ctx, t: &SlotTerm64, base: &Row) -> Option<Option<u64>> {
    match t {
        SlotTerm64::Pred(p) => Some(Some(*p)),
        SlotTerm64::Node(_) => None,
        SlotTerm64::Var(i) => match &base[*i] {
            None => Some(None),
            Some(Val::Id(v)) => ctx.resolver.predicate_id_of_tag(*v).map(Some),
            Some(Val::Str(_)) => None,
        },
    }
}

fn pred_val64(ctx: &Ctx, slot: &SlotTerm64, p_id: u64) -> i64 {
    let tag = -(p_id as i64) - 1;
    match slot {
        SlotTerm64::Var(_) => ctx.resolver.canon_id(tag),
        _ => tag,
    }
}

fn extend_row64(
    ctx: &Ctx,
    base: &Row,
    t: &(SlotTerm64, SlotTerm64, SlotTerm64),
    (s_id, p_id, o_id): Triple64,
) -> Option<Row> {
    if crate::guard::check() {
        return None;
    }
    let dict = ctx.rete.dictionary();
    let s_val = dict.subject_id_to_node_u64(s_id) as i64;
    let p_val = pred_val64(ctx, &t.1, p_id);
    let o_val = dict.object_id_to_node_u64(o_id) as i64;
    let mut row = base.clone();
    for (term, val) in [(&t.0, s_val), (&t.1, p_val), (&t.2, o_val)] {
        if let SlotTerm64::Var(i) = term {
            match row[*i] {
                Some(Val::Id(existing)) if existing != val => return None,
                Some(Val::Id(_)) => {}
                Some(Val::Str(_)) => return None,
                None => row[*i] = Some(Val::Id(val)),
            }
        }
    }
    Some(row)
}

fn order_patterns64(
    ctx: &Ctx,
    idx: &Index64,
    lowered: &[(SlotTerm64, SlotTerm64, SlotTerm64)],
) -> Vec<usize> {
    let empty = ctx.slots.empty_row();
    let mut est: Vec<usize> = lowered
        .iter()
        .map(|t| {
            match (
                probe_subject64(ctx, &t.0, &empty),
                probe_predicate64(ctx, &t.1, &empty),
                probe_object64(ctx, &t.2, &empty),
            ) {
                (Some(s), Some(p), Some(o)) => {
                    let bound = usize::from(s.is_some()) * 4
                        + usize::from(o.is_some()) * 4
                        + usize::from(p.is_some());
                    idx.estimate_matches((s, p, o)).saturating_mul(16) / (1 + bound)
                }
                _ => 0,
            }
        })
        .collect();
    let mut used = vec![false; lowered.len()];
    let mut bound_vars: Vec<usize> = Vec::new();
    let mut order = Vec::with_capacity(lowered.len());
    for _ in 0..lowered.len() {
        let mut best: Option<(bool, usize, usize)> = None;
        for (i, t) in lowered.iter().enumerate() {
            if used[i] {
                continue;
            }
            let connected = bound_vars.is_empty()
                || [&t.0, &t.1, &t.2]
                    .into_iter()
                    .any(|x| matches!(x, SlotTerm64::Var(v) if bound_vars.contains(v)));
            let key = (!connected, est[i], i);
            if best.is_none_or(|b| key < b) {
                best = Some(key);
            }
        }
        let chosen = best.unwrap().2;
        used[chosen] = true;
        order.push(chosen);
        for x in [&lowered[chosen].0, &lowered[chosen].1, &lowered[chosen].2] {
            if let SlotTerm64::Var(v) = x {
                if !bound_vars.contains(v) {
                    bound_vars.push(*v);
                }
            }
        }
        est[chosen] = 0;
    }
    order
}

/// Evaluate a BGP over [`Index64`] into materialized solution rows.
pub(crate) fn eval_bgp64_rows(ctx: &Ctx, idx: &Index64, patterns: &[TriplePattern]) -> Vec<Row> {
    eval_bgp64_iter(ctx, idx, patterns).collect()
}

/// Evaluate a BGP over [`Index64`] as a lazy iterator of solution rows.
pub(crate) fn eval_bgp64_iter<'q>(
    ctx: &'q Ctx<'q>,
    idx: &'q Index64,
    patterns: &[TriplePattern],
) -> RowIter<'q> {
    if patterns.is_empty() {
        return Box::new(std::iter::once(ctx.slots.empty_row()));
    }
    let Some(lowered) = lower64(patterns, ctx) else {
        return Box::new(std::iter::empty());
    };
    let order = order_patterns64(ctx, idx, &lowered);
    let ordered: Vec<(SlotTerm64, SlotTerm64, SlotTerm64)> =
        order.into_iter().map(|i| lowered[i]).collect();

    if ordered.len() == 1 {
        let t = ordered[0];
        let base = ctx.slots.empty_row();
        let (Some(s), Some(p), Some(o)) = (
            probe_subject64(ctx, &t.0, &base),
            probe_predicate64(ctx, &t.1, &base),
            probe_object64(ctx, &t.2, &base),
        ) else {
            return Box::new(std::iter::empty());
        };
        return Box::new(
            idx.scan_iter((s, p, o))
                .filter_map(move |tr| extend_row64(ctx, &base, &t, tr)),
        );
    }

    // Depth-first index-nested-loop join across ordered 64-bit patterns:
    // fully streaming for LIMIT / ASK and exact for arbitrary multi-pattern joins.
    Box::new(ProbeJoin64::new(ctx, idx, ordered))
}

struct ProbeJoin64<'q> {
    ctx: &'q Ctx<'q>,
    idx: &'q Index64,
    pats: Vec<(SlotTerm64, SlotTerm64, SlotTerm64)>,
    stack: Vec<Box<dyn Iterator<Item = Row> + 'q>>,
}

impl<'q> ProbeJoin64<'q> {
    fn new(
        ctx: &'q Ctx<'q>,
        idx: &'q Index64,
        pats: Vec<(SlotTerm64, SlotTerm64, SlotTerm64)>,
    ) -> Self {
        let first = Self::probe_step(ctx, idx, pats[0], ctx.slots.empty_row());
        Self {
            ctx,
            idx,
            pats,
            stack: vec![first],
        }
    }

    fn probe_step(
        ctx: &'q Ctx<'q>,
        idx: &'q Index64,
        t: (SlotTerm64, SlotTerm64, SlotTerm64),
        base: Row,
    ) -> Box<dyn Iterator<Item = Row> + 'q> {
        let (Some(s), Some(p), Some(o)) = (
            probe_subject64(ctx, &t.0, &base),
            probe_predicate64(ctx, &t.1, &base),
            probe_object64(ctx, &t.2, &base),
        ) else {
            return Box::new(std::iter::empty());
        };
        Box::new(
            idx.scan_iter((s, p, o))
                .filter_map(move |tr| extend_row64(ctx, &base, &t, tr)),
        )
    }
}

impl Iterator for ProbeJoin64<'_> {
    type Item = Row;

    fn next(&mut self) -> Option<Row> {
        loop {
            let depth = self.stack.len();
            match self.stack.last_mut()?.next() {
                Some(row) => {
                    if depth == self.pats.len() {
                        return Some(row);
                    }
                    let next_it = Self::probe_step(self.ctx, self.idx, self.pats[depth], row);
                    self.stack.push(next_it);
                }
                None => {
                    self.stack.pop();
                    if self.stack.is_empty() {
                        return None;
                    }
                }
            }
        }
    }
}

/// Evaluate `Plan::DistinctUnion` over [`Index64`].
pub(crate) fn eval_distinct_union64<'q>(
    ctx: &'q Ctx<'q>,
    idx: &'q Index64,
    vars: &'q [String],
    sources: &'q [TriplePattern],
) -> RowIter<'q> {
    let Some(slots) = vars
        .iter()
        .map(|v| ctx.slots.slot(v))
        .collect::<Option<Vec<usize>>>()
    else {
        return Box::new(std::iter::empty());
    };
    let mut keys: Vec<Vec<Option<Val>>> = Vec::new();
    for src in sources {
        for row in eval_bgp64_iter(ctx, idx, std::slice::from_ref(src)) {
            let key: Vec<Option<Val>> = slots.iter().map(|&s| row[s].clone()).collect();
            keys.push(key);
        }
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for key in keys {
        if seen.insert(key.clone()) {
            let mut row = ctx.slots.empty_row();
            for (&slot, val) in slots.iter().zip(key) {
                row[slot] = val;
            }
            out.push(row);
        }
    }
    Box::new(out.into_iter())
}

// ---------------------------------------------------------------------------
// Hybrid u64 v06 container builder (supports sparse high-ID u64 chunks > 2^32)
// ---------------------------------------------------------------------------

/// One chunk run specification for building a sparse or dense 64-bit `v06`
/// dictionary section: terms starting at 1-based section-local ID
/// `first_run * restart_interval + 1`, sorted in [`TermOrder::Sparql`].
#[derive(Debug, Clone)]
pub struct SparseChunkSpec {
    /// Index of this chunk's first front-coded run (`0`-based; `id = first_run * ri + 1`).
    pub first_run: u64,
    /// Terms stored in this chunk, strictly ascending in [`TermOrder::Sparql`].
    pub terms: Vec<String>,
}

/// Encode a front-coded dictionary chunk body (no section header, `v06` raw chunk format).
fn encode_front_coded_chunk(terms: &[String], restart_interval: u32) -> Vec<u8> {
    let ri = restart_interval.max(1) as usize;
    let mut body = Vec::new();
    let mut prev = String::new();
    for (i, term) in terms.iter().enumerate() {
        let shared = if i % ri == 0 {
            0
        } else {
            prev.bytes()
                .zip(term.bytes())
                .take_while(|(a, b)| a == b)
                .count()
        };
        let suffix = &term.as_bytes()[shared..];
        write_uvarint(&mut body, shared as u64);
        write_uvarint(&mut body, suffix.len() as u64);
        body.extend_from_slice(suffix);
        prev.clear();
        prev.push_str(term);
    }
    body
}

/// Build a complete, digest-verified `0x08` `v06` `.rete` container image with
/// 64-bit / hybrid term-ID support (`Header06::id_widths` computed via
/// [`id_widths_for`], or bitwise-ORed with `min_id_widths`).
///
/// - `sections`: the four dictionary sections `[shared, subject_only, object_only, predicates]`,
///   each as `(restart_interval, sparse_or_dense_chunks)`. Each section's
///   `term_count` is derived from its last chunk (`last.first_run * ri + last.terms.len()`).
/// - `triples`: canonical `(SubjectId64, PredicateId64, ObjectId64)` triples.
///   Every stored permutation in `perms` is encoded with [`TripleBlock64Builder`].
pub fn build_hybrid_v06(
    sections: [(u32, Vec<SparseChunkSpec>); 4],
    triples: &[Triple64],
    perms: PermSet,
    min_id_widths: u8,
) -> Result<Vec<u8>, FileError> {
    let codec = writer_codec();
    let order = TermOrder::Sparql;

    // 1. Encode DICT_DATA and DICT_LEAVES + DictSecRoot.
    let mut dict_data = Vec::new();
    let mut dict_leaves = Vec::new();
    let mut dict_max_raw = 0u32;
    let mut dict_leaf_max = 0u32;
    let mut droots: [DictSecRoot; 4] = Default::default();

    for (si, (ri_in, specs)) in sections.into_iter().enumerate() {
        let ri = ri_in.max(1);
        let sec_data_off = dict_data.len() as u64;
        let mut ents = Vec::with_capacity(specs.len());
        let mut groups = GroupCounts::default();
        let mut prev_last: Option<Vec<u8>> = None;
        let mut seen = 0u64;

        for (ci, spec) in specs.iter().enumerate() {
            if spec.terms.is_empty() {
                return Err(FileError::Container("empty sparse dictionary chunk"));
            }
            let chunk_start = spec
                .first_run
                .checked_mul(ri as u64)
                .ok_or(FileError::Container("dictionary first_run overflow"))?;
            if ci > 0 && chunk_start < seen {
                return Err(FileError::Container("overlapping sparse dictionary chunks"));
            }
            let gap = chunk_start.saturating_sub(seen);
            for w in spec.terms.windows(2) {
                if order.cmp(w[0].as_bytes(), w[1].as_bytes()) != std::cmp::Ordering::Less {
                    return Err(FileError::Container(
                        "dictionary chunk terms not in SPARQL order",
                    ));
                }
            }
            let first_bytes = spec.terms[0].as_bytes();
            if let Some(pl) = &prev_last {
                if order.cmp(pl, first_bytes) != std::cmp::Ordering::Less {
                    return Err(FileError::Container(
                        "dictionary chunks not strictly ascending across chunk boundary",
                    ));
                }
            }
            if gap > 0 {
                groups.0[crate::term_order::group(first_bytes) as usize] += gap;
                seen += gap;
            }
            for t in &spec.terms {
                groups.add(t.as_bytes());
                seen += 1;
            }
            let key = match &prev_last {
                None => Vec::new(),
                Some(pl) => order.separator(pl, first_bytes),
            };
            prev_last = Some(spec.terms.last().unwrap().as_bytes().to_vec());

            let raw_body = encode_front_coded_chunk(&spec.terms, ri);
            dict_max_raw = dict_max_raw.max(raw_body.len() as u32);
            let comp = compress(codec, &raw_body);
            dict_data.extend_from_slice(&comp);
            ents.push(ChunkEnt {
                first_run: spec.first_run,
                key,
                clen: comp.len() as u64,
            });
        }

        let sec_data_len = dict_data.len() as u64 - sec_data_off;
        let mut leaves = Vec::new();
        if !ents.is_empty() {
            let raw_leaf = encode_chunk_leaf(&ents);
            dict_leaf_max = dict_leaf_max.max(raw_leaf.len() as u32);
            let comp_leaf = compress(codec, &raw_leaf);
            let loff = dict_leaves.len() as u64;
            dict_leaves.extend_from_slice(&comp_leaf);
            leaves.push((
                LeafRef {
                    first: 0,
                    n: ents.len(),
                    off: loff,
                    len: comp_leaf.len() as u64,
                },
                ents[0].first_run,
                0,
                ents[0].key.clone(),
            ));
        }

        droots[si] = DictSecRoot {
            term_count: seen,
            restart_interval: ri,
            n_chunks: ents.len(),
            data_off: sec_data_off,
            data_len: sec_data_len,
            leaves,
            groups,
        };
    }

    // 2. Compute per-role id_widths and header counts.
    let max_subj = droots[0].term_count.saturating_add(droots[1].term_count);
    let max_obj = droots[0].term_count.saturating_add(droots[2].term_count);
    let max_pred = droots[3].term_count;
    let id_widths = id_widths_for([max_subj, max_obj, max_pred, 0])? | min_id_widths;
    if !v06::id_widths_valid(id_widths) {
        return Err(FileError::Container("corrupt term-id widths"));
    }

    let mut deduped: Vec<Triple64> = triples.to_vec();
    deduped.sort_unstable();
    deduped.dedup();
    let quad_count = deduped.len() as u64;
    let total_terms = droots
        .iter()
        .fold(0u64, |acc, d| acc.saturating_add(d.term_count));

    // 3. Encode 64-bit INDEX_DATA and INDEX_LEAVES + PermRoot for each permutation.
    let mut index_data = Vec::new();
    let mut index_leaves = Vec::new();
    let mut index_max_raw = 0u32;
    let mut index_leaf_max = 0u32;
    let mut proots = Vec::new();

    for perm in perms.iter() {
        let si = perm.section_index();
        let perm_data_off = index_data.len() as u64;
        let mut permuted: Vec<Triple64> = deduped.iter().map(|&t| permute64(perm, t)).collect();
        permuted.sort_unstable();

        // Cut into tiles of whole leading-a groups (~64 KiB target, or <= 2048 rows per tile).
        let mut tile_ents = Vec::new();
        let mut i = 0usize;
        while i < permuted.len() {
            let mut b = TripleBlock64Builder::new();
            let mut rows_in_tile = 0usize;
            while i < permuted.len() {
                let a = permuted[i].0;
                let group_start = i;
                while i < permuted.len() && permuted[i].0 == a {
                    i += 1;
                }
                for &tr in &permuted[group_start..i] {
                    b.push(tr);
                }
                rows_in_tile += i - group_start;
                if rows_in_tile >= 1024 {
                    break;
                }
            }
            let raw_tile = b.build();
            index_max_raw = index_max_raw.max(raw_tile.len() as u32);
            let blk = TripleBlock64::parse(&raw_tile)
                .map_err(|_| FileError::Container("malformed 64-bit tile"))?;
            let z = *blk.zone();
            let comp_tile = compress(codec, &raw_tile);
            index_data.extend_from_slice(&comp_tile);
            tile_ents.push(TileEnt {
                min_a: z.min_a,
                max_a: z.max_a,
                clen: comp_tile.len() as u64,
                syn: (z.min_b, z.max_b, z.min_c, z.max_c),
            });
        }

        let perm_data_len = index_data.len() as u64 - perm_data_off;
        let mut leaves = Vec::new();
        if !tile_ents.is_empty() {
            let raw_leaf = encode_tile_leaf(&tile_ents);
            index_leaf_max = index_leaf_max.max(raw_leaf.len() as u32);
            let comp_leaf = compress(codec, &raw_leaf);
            let loff = index_leaves.len() as u64;
            index_leaves.extend_from_slice(&comp_leaf);
            leaves.push((
                LeafRef {
                    first: 0,
                    n: tile_ents.len(),
                    off: loff,
                    len: comp_leaf.len() as u64,
                },
                tile_ents[0].min_a,
                tile_ents.last().unwrap().max_a,
                0,
            ));
        }

        proots.push(PermRoot {
            si,
            n_tiles: tile_ents.len(),
            data_off: perm_data_off,
            data_len: perm_data_len,
            leaves,
        });
    }
    proots.sort_by_key(|p| p.si);

    // 4. Assemble Root06 sections & units.
    let mut front_secs = Vec::new();
    let mut front_bytes = Vec::new();
    if !dict_leaves.is_empty() {
        front_secs.push(Sec06 {
            kind: kind::DICT_LEAVES,
            max_block: dict_leaf_max,
            offset: front_bytes.len() as u64,
            len: dict_leaves.len() as u64,
            digest: digest16(&dict_leaves),
        });
        front_bytes.extend_from_slice(&dict_leaves);
    }
    if !index_leaves.is_empty() {
        front_secs.push(Sec06 {
            kind: kind::INDEX_LEAVES,
            max_block: index_leaf_max,
            offset: front_bytes.len() as u64,
            len: index_leaves.len() as u64,
            digest: digest16(&index_leaves),
        });
        front_bytes.extend_from_slice(&index_leaves);
    }

    let mut data_secs = Vec::new();
    let mut data_bytes = Vec::new();
    data_secs.push(Sec06 {
        kind: kind::DICT_DATA,
        max_block: dict_max_raw,
        offset: data_bytes.len() as u64,
        len: dict_data.len() as u64,
        digest: digest16(&dict_data),
    });
    data_bytes.extend_from_slice(&dict_data);
    data_secs.push(Sec06 {
        kind: kind::INDEX_DATA,
        max_block: index_max_raw,
        offset: data_bytes.len() as u64,
        len: index_data.len() as u64,
        digest: digest16(&index_data),
    });
    data_bytes.extend_from_slice(&index_data);

    let mut all_secs = front_secs;
    all_secs.extend(data_secs);

    let root = Root06 {
        sections: all_secs,
        units: vec![
            (tag::DICT, encode_dict_root(&droots, VERSION)),
            (tag::INDEX, encode_index_root(&proots)),
        ],
    };
    let root_bytes = root.encode(codec);
    let root_digest = digest16(&root_bytes);

    let has_quoted = droots[0].groups.triple_count_u64() > 0
        || droots[1].groups.triple_count_u64() > 0
        || droots[2].groups.triple_count_u64() > 0;
    let flags = if has_quoted { v06::F_QUOTED } else { 0 };

    let card_region_len = 0u32;
    let data_offset = HEADER_LEN as u64
        + root_bytes.len() as u64
        + card_region_len as u64
        + front_bytes.len() as u64;
    let foot = footer(VERSION);
    let file_len = data_offset + data_bytes.len() as u64 + foot.len() as u64;

    let mut h = Header06 {
        version: VERSION,
        flags,
        content_hash: [0; 16],
        file_len,
        root_len: root_bytes.len() as u32,
        card_region_len,
        data_offset,
        quad_count,
        term_count: total_terms,
        graph_count: 0,
        perm_mask: perms.bits(),
        dict_codec: codec,
        block_codec: codec,
        internal_codec: codec,
        pyramid_levels: 0,
        id_widths,
        presence: 0,
        card_off: 0,
        card_len: 0,
        card_digest: [0; 16],
        build_off: 0,
        build_len: 0,
        root_digest,
    };
    h.content_hash = content_hash(&h);

    let mut out = Vec::with_capacity(file_len as usize);
    out.extend_from_slice(&h.to_bytes());
    out.extend_from_slice(&root_bytes);
    out.extend_from_slice(&front_bytes);
    out.extend_from_slice(&data_bytes);
    out.extend_from_slice(&foot);
    debug_assert_eq!(out.len() as u64, file_len);
    Ok(out)
}
