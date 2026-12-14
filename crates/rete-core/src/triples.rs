//! Integer triple blocks: grouped, delta-coded adjacency with a zone map
//! (SPEC.md §6.1).
//!
//! A block stores triples `(a, b, c)` of dictionary IDs for one permutation,
//! sorted ascending. `a`/`b`/`c` are the permuted roles — for an SPO block
//! `a=subject, b=predicate, c=object`; for POS, `a=predicate, b=object,
//! c=subject`; and so on. The encoding is role-agnostic.

use crate::varint::{read_uvarint, write_uvarint};

/// A triple of dictionary IDs in some permutation's component order.
pub type Triple = (u32, u32, u32);

/// Per-block summary statistics enabling block-skipping.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ZoneMap {
    pub min_a: u32,
    pub max_a: u32,
    pub min_b: u32,
    pub max_b: u32,
    pub min_c: u32,
    pub max_c: u32,
    pub count: u32,
}

impl ZoneMap {
    /// Could a triple with the given bound components possibly live in this
    /// block? `None` means "unbound — don't constrain on this component".
    pub fn may_contain(&self, a: Option<u32>, b: Option<u32>, c: Option<u32>) -> bool {
        let in_range = |v: Option<u32>, lo: u32, hi: u32| v.is_none_or(|x| lo <= x && x <= hi);
        in_range(a, self.min_a, self.max_a)
            && in_range(b, self.min_b, self.max_b)
            && in_range(c, self.min_c, self.max_c)
    }
}

#[derive(Debug, thiserror::Error)]
pub enum TripleError {
    #[error("malformed triple block: {0}")]
    Malformed(&'static str),
}

/// Accumulates triples and serializes a block.
#[derive(Default)]
pub struct TripleBlockBuilder {
    triples: Vec<Triple>,
}

impl TripleBlockBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, t: Triple) {
        self.triples.push(t);
    }

    pub fn len(&self) -> usize {
        self.triples.len()
    }

    pub fn is_empty(&self) -> bool {
        self.triples.is_empty()
    }

    /// Sort, dedup, and encode. Returns an empty body for zero triples.
    pub fn build(mut self) -> Vec<u8> {
        self.triples.sort_unstable();
        self.triples.dedup();
        let t = &self.triples;

        let mut out = Vec::new();
        if t.is_empty() {
            // zone map of zeros + count 0, no body.
            for _ in 0..7 {
                write_uvarint(&mut out, 0);
            }
            write_uvarint(&mut out, 0); // num_a
            return out;
        }

        // Zone map.
        let (mut min_a, mut max_a) = (u32::MAX, 0u32);
        let (mut min_b, mut max_b) = (u32::MAX, 0u32);
        let (mut min_c, mut max_c) = (u32::MAX, 0u32);
        for &(a, b, c) in t {
            min_a = min_a.min(a);
            max_a = max_a.max(a);
            min_b = min_b.min(b);
            max_b = max_b.max(b);
            min_c = min_c.min(c);
            max_c = max_c.max(c);
        }
        for v in [min_a, max_a, min_b, max_b, min_c, max_c, t.len() as u32] {
            write_uvarint(&mut out, v as u64);
        }

        // Body: grouped delta adjacency.
        // First pass: collect a-groups -> b-groups -> c-list.
        // (b, c-list) for one b under an a; and (a, its b-groups).
        type BGroup = (u32, Vec<u32>);
        type AGroup = (u32, Vec<BGroup>);
        let mut i = 0;
        let mut a_groups: Vec<AGroup> = Vec::new();
        while i < t.len() {
            let a = t[i].0;
            let mut b_groups: Vec<(u32, Vec<u32>)> = Vec::new();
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
        let mut prev_a = 0u32;
        for (a, b_groups) in &a_groups {
            write_uvarint(&mut out, (a - prev_a) as u64);
            prev_a = *a;
            write_uvarint(&mut out, b_groups.len() as u64);
            let mut prev_b = 0u32;
            for (b, cs) in b_groups {
                write_uvarint(&mut out, (b - prev_b) as u64);
                prev_b = *b;
                write_uvarint(&mut out, cs.len() as u64);
                let mut prev_c = 0u32;
                for c in cs {
                    write_uvarint(&mut out, (c - prev_c) as u64);
                    prev_c = *c;
                }
            }
        }
        out
    }
}

/// A parsed triple block.
pub struct TripleBlock<'a> {
    bytes: &'a [u8],
    zone: ZoneMap,
    body_start: usize,
}

impl<'a> TripleBlock<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, TripleError> {
        let mut pos = 0;
        let take = |pos: &mut usize| -> Result<u32, TripleError> {
            rd(bytes, pos).ok_or(TripleError::Malformed("truncated or out-of-range zone map"))
        };
        let zone = ZoneMap {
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

    pub fn zone(&self) -> &ZoneMap {
        &self.zone
    }

    /// Decode all triples in ascending order. The bytes may be corrupt (a block
    /// from an untrusted file), so decoding is bounds-safe and stops gracefully
    /// at the first malformed varint rather than panicking — returning whatever
    /// prefix decoded cleanly.
    pub fn triples(&self) -> Vec<Triple> {
        self.try_triples().unwrap_or_default()
    }

    fn try_triples(&self) -> Option<Vec<Triple>> {
        // `zone.count` is untrusted; each pushed triple consumes ≥1 byte, so the
        // buffer length is a safe capacity ceiling (avoids an OOM on a bogus count).
        let mut out = Vec::with_capacity((self.zone.count as usize).min(self.bytes.len()));
        self.try_for_each(|a, b, c| {
            out.push((a, b, c));
            Ok::<(), ()>(())
        })
        .ok()?;
        Some(out)
    }

    /// Stream every `(a, b, c)` triple in ascending order without allocating a
    /// `Vec<Triple>`. Returns the number of triples visited, or `Err(None)` on
    /// malformed bytes, or `Err(Some(e))` when `f` stops with an error.
    pub(crate) fn try_for_each<E>(
        &self,
        mut f: impl FnMut(u32, u32, u32) -> Result<(), E>,
    ) -> Result<u64, Option<E>> {
        let mut pos = self.body_start;
        let g = |pos: &mut usize| rd(self.bytes, pos).ok_or(None);
        let num_a = g(&mut pos)?;
        let mut count = 0u64;
        let mut a = 0u32;
        for _ in 0..num_a {
            // checked_add: a delta chain that leaves the u32 id space is
            // corrupt; stop rather than wrap around to some other id.
            a = a.checked_add(g(&mut pos)?).ok_or(None)?;
            let num_b = g(&mut pos)?;
            let mut b = 0u32;
            for _ in 0..num_b {
                b = b.checked_add(g(&mut pos)?).ok_or(None)?;
                let num_c = g(&mut pos)?;
                let mut c = 0u32;
                for _ in 0..num_c {
                    c = c.checked_add(g(&mut pos)?).ok_or(None)?;
                    f(a, b, c).map_err(Some)?;
                    count += 1;
                }
            }
        }
        Ok(count)
    }

    /// Build the byte-offset directory of this block's a-groups (one header
    /// walk), enabling binary-search probes via [`scan_from`](Self::scan_from).
    /// On corrupt bytes the walk stops early — the directory is a prefix, and
    /// the bounds-checked cursor degrades gracefully like every other reader.
    pub fn group_directory(&self) -> GroupDirectory {
        let bytes = self.bytes;
        let mut entries = Vec::new();
        let mut checks: Vec<BCheck> = Vec::new();
        let mut p = self.body_start;
        let mut walk = || -> Option<()> {
            let num_a = rd(bytes, &mut p)?;
            // `num_a` is untrusted; each group consumes ≥2 bytes, so the buffer
            // length caps the allocation.
            entries.reserve((num_a as usize).min(bytes.len()));
            let mut a = 0u32;
            for i in 0..num_a {
                a = a.checked_add(rd(bytes, &mut p)?)?;
                let num_b = rd(bytes, &mut p)?;
                // A fat group (a predicate in POS) also gets checkpoints every
                // `B_STRIDE` b-groups, so a bound second component can seek
                // instead of walking the whole group.
                let fat = num_b > B_FAT;
                entries.push(DirEntry {
                    a,
                    pos: p,
                    num_b,
                    a_rem_after: num_a - 1 - i,
                    chk_start: checks.len(),
                    chk_len: 0,
                });
                let mut b = 0u32;
                for j in 0..num_b {
                    let at = p;
                    let prev_b = b;
                    b = b.checked_add(rd(bytes, &mut p)?)?; // delta_b
                    if fat && j % B_STRIDE == 0 {
                        checks.push(BCheck {
                            b_first: b,
                            b_prev: prev_b,
                            pos: at,
                            b_rem: num_b - j,
                        });
                        if let Some(e) = entries.last_mut() {
                            e.chk_len += 1;
                        }
                    }
                    let nc = rd(bytes, &mut p)?;
                    for _ in 0..nc {
                        rd(bytes, &mut p)?;
                    }
                }
            }
            Some(())
        };
        let _ = walk();
        GroupDirectory { entries, checks }
    }

    /// Probe the block for a **bound leading component** `pa`, jumping straight
    /// to its a-group through the directory (binary search) instead of walking
    /// every preceding group header. Yields exactly what
    /// `scan(Some(pa), pb, pc)` would.
    pub fn scan_from(
        &self,
        dir: &GroupDirectory,
        pa: u32,
        pb: Option<u32>,
        pc: Option<u32>,
    ) -> BlockCursor<'a> {
        let mut cursor = BlockCursor {
            bytes: self.bytes,
            pos: self.body_start,
            a: 0,
            b: 0,
            c: 0,
            a_rem: 0,
            b_rem: 0,
            c_rem: 0,
            started: true, // a dead cursor unless the probe below arms it
            pa: Some(pa),
            pb,
            pc,
        };
        if let Ok(i) = dir.entries.binary_search_by_key(&pa, |e| e.a) {
            let e = &dir.entries[i];
            // State as if the main cursor had just consumed this group's
            // delta_a + num_b header: positioned at the first b-group.
            cursor.pos = e.pos;
            cursor.a = e.a;
            cursor.a_rem = e.a_rem_after;
            cursor.b_rem = e.num_b;
            if let (Some(y), true) = (pb, e.chk_len > 0) {
                // b-groups ascend, so the last checkpoint whose first b is
                // `<= y` is where `y` can start; none = `y` is below the group.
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
                    None => cursor.b_rem = 0, // below the first b: no match
                }
            }
        }
        cursor
    }

    /// **Resume** a leading-*unbound* scan at the first a-group whose leading id
    /// is `>= from_a`, jumping there through the directory instead of re-walking
    /// the groups already consumed. Yields exactly the tail of
    /// `scan(None, pb, pc)` that begins at that group; `from_a = 0` is the whole
    /// block.
    ///
    /// This is what lets a *batched* cursor stop in the middle of a block and
    /// pick up where it left off without rescanning — the difference between an
    /// O(n) resumable scan and an O(n²/batch) skip-and-take. Its bound-leading
    /// twin is [`scan_from`](Self::scan_from), which pins `pa` to one group;
    /// here `pa` stays unbound and `from_a` is only a starting point, so the
    /// cursor runs on through every later group.
    pub fn scan_resume(
        &self,
        dir: &GroupDirectory,
        from_a: u32,
        pb: Option<u32>,
        pc: Option<u32>,
    ) -> BlockCursor<'a> {
        let mut cursor = BlockCursor {
            bytes: self.bytes,
            pos: self.body_start,
            a: 0,
            b: 0,
            c: 0,
            a_rem: 0,
            b_rem: 0,
            c_rem: 0,
            started: true, // a dead cursor unless the probe below arms it
            pa: None,
            pb,
            pc,
        };
        // Groups are stored ascending by `a`, so the first entry not less than
        // `from_a` is the resume point (and `Err`/`Ok` of a binary search are the
        // same answer here — unlike `scan_from`, a miss is not "no matches").
        let i = dir.entries.partition_point(|e| e.a < from_a);
        if let Some(e) = dir.entries.get(i) {
            // State as if the main cursor had just consumed this group's
            // delta_a + num_b header: positioned at the first b-group.
            cursor.pos = e.pos;
            cursor.a = e.a;
            cursor.a_rem = e.a_rem_after;
            cursor.b_rem = e.num_b;
        }
        cursor
    }

    /// Probe the block for a **bound leading component** `target_a` without
    /// building a [`GroupDirectory`]: walks `a`-groups from the start of the
    /// block and **stops immediately** once `cur_a > target_a` (avoiding
    /// decoding the remaining tail of a 64 KiB tile on one-shot point lookups).
    /// Yields the exact same triples as `scan(Some(target_a), None, None)`.
    pub fn find_a(&self, target_a: u32) -> BlockCursor<'a> {
        self.probe_ab(target_a, None, None)
    }

    /// One-shot point/prefix probe for `(target_a, pb, pc)` without building a
    /// [`GroupDirectory`]: skips `a < target_a` groups, stops immediately when
    /// `cur_a > target_a`, and when `cur_a == target_a` positions a
    /// [`BlockCursor`] at its first `b`-group (which in turn range-stops as
    /// soon as `cur_b` passes a bound `pb`). Yields the exact same triples as
    /// `scan(Some(target_a), pb, pc)`.
    pub fn probe_ab(&self, target_a: u32, pb: Option<u32>, pc: Option<u32>) -> BlockCursor<'a> {
        let mut cursor = BlockCursor {
            bytes: self.bytes,
            pos: self.body_start,
            a: 0,
            b: 0,
            c: 0,
            a_rem: 0,
            b_rem: 0,
            c_rem: 0,
            started: true, // dead cursor unless `target_a` is found below
            pa: Some(target_a),
            pb,
            pc,
        };
        let bytes = self.bytes;
        let mut p = self.body_start;
        let Some(num_a) = rd(bytes, &mut p) else {
            return cursor;
        };
        let mut cur_a = 0u32;
        for i in 0..num_a {
            let Some(da) = rd(bytes, &mut p) else {
                return cursor;
            };
            let Some(next_a) = cur_a.checked_add(da) else {
                return cursor;
            };
            cur_a = next_a;
            let Some(num_b) = rd(bytes, &mut p) else {
                return cursor;
            };
            if cur_a > target_a {
                return cursor;
            }
            if cur_a == target_a {
                cursor.pos = p;
                cursor.a = cur_a;
                cursor.a_rem = num_a - 1 - i;
                cursor.b_rem = num_b;
                return cursor;
            }
            for _ in 0..num_b {
                if rd(bytes, &mut p).is_none() {
                    return cursor;
                }
                let Some(nc) = rd(bytes, &mut p) else {
                    return cursor;
                };
                for _ in 0..nc {
                    if rd(bytes, &mut p).is_none() {
                        return cursor;
                    }
                }
            }
        }
        cursor
    }

    /// Stream the triples matching a (permuted) pattern, *without* decoding the
    /// whole block. `pa`/`pb`/`pc` are the bound components in this block's stored
    /// order (`None` = wildcard). The cursor walks the grouped body and:
    ///
    /// * **range-stops** once the leading component `a` exceeds a bound `pa` — the
    ///   a-groups are stored ascending, so nothing later can match (the early-out
    ///   that makes a leading-bound lookup `O(matches + preceding groups)` instead
    ///   of `O(whole block)`);
    /// * **group-skips** a/b groups that can't match (decoding their headers to
    ///   advance, but never building or emitting their triples);
    /// * **equality-filters** `pb`/`pc` without ever early-breaking inside a
    ///   c-list, so on a *valid* block the yielded set equals what
    ///   [`triples`](Self::triples) would yield filtered — even on corrupt bytes
    ///   it only ever yields fewer, never panics (every read is bounds-checked).
    ///
    /// Yields triples in this block's stored `(a, b, c)` order; callers map back
    /// to canonical `(s, p, o)` themselves.
    pub fn scan(&self, pa: Option<u32>, pb: Option<u32>, pc: Option<u32>) -> BlockCursor<'a> {
        BlockCursor {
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

/// Read one uvarint at `*pos`, advancing it; `None` if truncated or if the
/// value does not fit a `u32` (every id, count and delta in a block does).
/// Panic-free, and the one decoder every block reader uses. Before, `v as u32`
/// kept the low 32 bits, so a corrupt tile decoded to wrong ids instead of
/// failing.
#[inline]
fn rd(bytes: &[u8], pos: &mut usize) -> Option<u32> {
    let &b0 = bytes.get(*pos)?;
    if b0 < 0x80 {
        *pos += 1;
        return Some(b0 as u32);
    }
    let (v, n) = read_uvarint(bytes.get(*pos..)?)?;
    let v = u32::try_from(v).ok()?;
    *pos += n;
    Some(v)
}

/// A byte-offset directory of a block's a-groups: one entry per group, sorted
/// by leading id (the storage order). Built once per block with
/// [`TripleBlock::group_directory`]; [`TripleBlock::scan_from`] then
/// binary-searches it to jump a probe straight to its group.
pub struct GroupDirectory {
    entries: Vec<DirEntry>,
    checks: Vec<BCheck>,
}

/// An a-group with more b-groups than this is given b-checkpoints.
const B_FAT: u32 = 64;
/// One checkpoint per this many b-groups of a fat a-group.
const B_STRIDE: u32 = 32;

/// A seek point inside a fat a-group: the header of one b-group, with the
/// delta-decode state the cursor needs to resume there.
struct BCheck {
    /// The b id of this group.
    b_first: u32,
    /// The b accumulator before this group's delta.
    b_prev: u32,
    /// Byte offset of this group's `delta_b`.
    pos: usize,
    /// b-groups left in the a-group, this one included.
    b_rem: u32,
}

impl GroupDirectory {
    /// Number of a-groups indexed.
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Heap bytes held by the directory.
    pub fn heap_bytes(&self) -> u64 {
        (self.entries.capacity() * std::mem::size_of::<DirEntry>()
            + self.checks.capacity() * std::mem::size_of::<BCheck>()) as u64
    }

    /// The smallest leading id `>= a` this block holds, if any.
    pub fn first_at_or_after(&self, a: u32) -> Option<u32> {
        let i = self.entries.partition_point(|e| e.a < a);
        self.entries.get(i).map(|e| e.a)
    }

    /// An empty directory, for cache tests that need one without a block.
    #[cfg(test)]
    pub(crate) fn empty_for_tests() -> Self {
        GroupDirectory {
            entries: Vec::new(),
            checks: Vec::new(),
        }
    }
}

/// One a-group: its leading id, the byte offset of its first b-group header
/// (right after `num_b`), its b-group count, and how many a-groups follow it.
struct DirEntry {
    a: u32,
    pos: usize,
    num_b: u32,
    a_rem_after: u32,
    /// This group's checkpoints are `checks[chk_start..chk_start + chk_len]`
    /// (none unless the group is fat).
    chk_start: usize,
    chk_len: usize,
}

/// A lazy cursor over a [`TripleBlock`] body produced by [`TripleBlock::scan`].
/// Holds only the block bytes and the delta-decode accumulators, so it borrows
/// the block's bytes but allocates nothing.
pub struct BlockCursor<'a> {
    bytes: &'a [u8],
    pos: usize,
    // Running delta accumulators for the current (a, b, c).
    a: u32,
    b: u32,
    c: u32,
    // Groups/items not yet consumed at each level.
    a_rem: u32,
    b_rem: u32,
    c_rem: u32,
    started: bool,
    pa: Option<u32>,
    pb: Option<u32>,
    pc: Option<u32>,
}

impl Iterator for BlockCursor<'_> {
    type Item = Triple;

    fn next(&mut self) -> Option<Triple> {
        let bytes = self.bytes;
        if !self.started {
            self.a_rem = rd(bytes, &mut self.pos)?; // num_a
            self.started = true;
        }
        loop {
            // (1) Drain the c-list of the current matched (a, b) group. Every c is
            // decoded to keep the delta chain correct; only matches are emitted.
            while self.c_rem > 0 {
                self.c_rem -= 1;
                self.c = self.c.checked_add(rd(bytes, &mut self.pos)?)?;
                if self.pc.is_none_or(|z| z == self.c) {
                    return Some((self.a, self.b, self.c));
                }
            }
            // (2) Advance to the next b-group within the current a-group.
            while self.b_rem > 0 {
                self.b_rem -= 1;
                self.b = self.b.checked_add(rd(bytes, &mut self.pos)?)?;
                // With the leading id bound this is the only a-group that can
                // match and its b ids ascend: past `pb`, nothing more does.
                if self.pa.is_some() && self.pb.is_some_and(|y| self.b > y) {
                    return None;
                }
                let num_c = rd(bytes, &mut self.pos)?;
                if self.pb.is_some_and(|y| y != self.b) {
                    for _ in 0..num_c {
                        rd(bytes, &mut self.pos)?; // group-skip: advance, never emit
                    }
                    continue;
                }
                self.c = 0; // the encoder resets prev_c per b-group
                self.c_rem = num_c;
                break;
            }
            if self.c_rem > 0 {
                continue; // re-enter (1) to drain the matched c-list
            }
            // (3) Advance to the next a-group.
            if self.a_rem == 0 {
                return None;
            }
            self.a_rem -= 1;
            self.a = self.a.checked_add(rd(bytes, &mut self.pos)?)?;
            let num_b = rd(bytes, &mut self.pos)?;
            self.b = 0; // the encoder resets prev_b per a-group
            if let Some(x) = self.pa {
                if self.a > x {
                    return None; // range-stop: a-groups are ascending
                }
                if self.a < x {
                    // skip this whole a-group (b-group headers + c-lists)
                    for _ in 0..num_b {
                        rd(bytes, &mut self.pos)?; // delta_b
                        let nc = rd(bytes, &mut self.pos)?;
                        for _ in 0..nc {
                            rd(bytes, &mut self.pos)?;
                        }
                    }
                    continue;
                }
            }
            self.b_rem = num_b;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Vec<Triple> {
        // Unsorted, with a duplicate, multiple b's per a and c's per b.
        vec![
            (5, 2, 9),
            (1, 1, 1),
            (1, 1, 4),
            (1, 3, 2),
            (5, 2, 7),
            (1, 1, 1), // dup
            (2, 9, 9),
        ]
    }

    #[test]
    fn round_trip_sorted_dedup() {
        let mut b = TripleBlockBuilder::new();
        for t in sample() {
            b.push(t);
        }
        let bytes = b.build();
        let blk = TripleBlock::parse(&bytes).unwrap();

        let mut expected = sample();
        expected.sort_unstable();
        expected.dedup();
        assert_eq!(blk.zone().count as usize, expected.len());
        assert_eq!(blk.triples(), expected);
    }

    #[test]
    fn zone_map_bounds_and_skipping() {
        let mut b = TripleBlockBuilder::new();
        for t in sample() {
            b.push(t);
        }
        let bytes = b.build();
        let blk = TripleBlock::parse(&bytes).unwrap();
        let z = blk.zone();
        assert_eq!((z.min_a, z.max_a), (1, 5));
        assert_eq!((z.min_b, z.max_b), (1, 9));
        assert_eq!((z.min_c, z.max_c), (1, 9));
        // a=3 is within [1,5] so "maybe"; a=99 is out so skippable.
        assert!(z.may_contain(Some(3), None, None));
        assert!(!z.may_contain(Some(99), None, None));
        assert!(z.may_contain(None, None, None)); // fully unbound
    }

    #[test]
    fn empty_block() {
        let blk_bytes = TripleBlockBuilder::new().build();
        let blk = TripleBlock::parse(&blk_bytes).unwrap();
        assert_eq!(blk.zone().count, 0);
        assert!(blk.triples().is_empty());
        assert!(blk.scan(None, None, None).next().is_none());
        assert!(blk.scan(Some(1), None, None).next().is_none());
    }

    /// The streaming `scan` cursor must, for every bound/unbound shape, yield
    /// exactly the full-decode result filtered by the same bounds.
    #[test]
    fn scan_matches_full_decode_every_shape() {
        let mut b = TripleBlockBuilder::new();
        for t in sample() {
            b.push(t);
        }
        let bytes = b.build();
        let blk = TripleBlock::parse(&bytes).unwrap();
        let all = blk.triples(); // sorted, deduped, ascending (a, b, c)

        let opt = |v: u32| [None, Some(v)];
        // Probe present values and an absent one in each position.
        for pa in opt(1).into_iter().chain([Some(5), Some(99)]) {
            for pb in opt(1).into_iter().chain([Some(2), Some(99)]) {
                for pc in opt(1).into_iter().chain([Some(9), Some(99)]) {
                    let want: Vec<Triple> = all
                        .iter()
                        .copied()
                        .filter(|&(a, bb, c)| {
                            pa.is_none_or(|x| x == a)
                                && pb.is_none_or(|x| x == bb)
                                && pc.is_none_or(|x| x == c)
                        })
                        .collect();
                    // The cursor preserves stored ascending order, so no re-sort.
                    let got: Vec<Triple> = blk.scan(pa, pb, pc).collect();
                    assert_eq!(got, want, "scan({pa:?},{pb:?},{pc:?})");
                }
            }
        }
    }

    /// A range-stop on a bound leading component must not over-read: once `a`
    /// passes the bound the cursor returns `None` and stops decoding.
    #[test]
    fn scan_range_stops_on_leading_bound() {
        let mut b = TripleBlockBuilder::new();
        for t in [(1, 1, 1), (1, 2, 2), (3, 1, 1), (5, 1, 1)] {
            b.push(t);
        }
        let bytes = b.build();
        let blk = TripleBlock::parse(&bytes).unwrap();
        let got: Vec<Triple> = blk.scan(Some(1), None, None).collect();
        assert_eq!(got, vec![(1, 1, 1), (1, 2, 2)]);
        // A bound `a` between stored groups yields nothing (and stops early).
        assert!(blk.scan(Some(2), None, None).next().is_none());
        assert!(blk.scan(Some(99), None, None).next().is_none());
    }

    /// `find_a` / `probe_ab` stop as soon as `cur_a > target_a` without reading
    /// trailing bytes of the block, and agree with `scan` and `scan_from` on
    /// every bound/unbound `(pb, pc)` combination.
    #[test]
    fn find_a_and_probe_ab_stop_early_without_decoding_tail() {
        let mut b = TripleBlockBuilder::new();
        for a in (2..=200u32).step_by(2) {
            for p in 1..=4u32 {
                b.push((a, p, a * 10 + p));
                b.push((a, p, a * 10 + p + 1000));
            }
        }
        let mut bytes = b.build();
        let dir = TripleBlock::parse(&bytes).unwrap().group_directory();
        for target_a in [1u32, 2, 3, 4, 50, 51, 200, 201] {
            for pb in [None, Some(1), Some(3), Some(9)] {
                for pc in [None, Some(target_a * 10 + 3)] {
                    let blk = TripleBlock::parse(&bytes).unwrap();
                    let want: Vec<Triple> = blk.scan(Some(target_a), pb, pc).collect();
                    let via_dir: Vec<Triple> = blk.scan_from(&dir, target_a, pb, pc).collect();
                    let via_probe: Vec<Triple> = blk.probe_ab(target_a, pb, pc).collect();
                    assert_eq!(via_dir, want);
                    assert_eq!(via_probe, want);
                }
            }
        }
        // Corrupt the entire second half of the block body with invalid 10-byte
        // varint continuations (`0xFF`): early probes for `a <= 10` must still
        // succeed and stop before reaching the corrupted tail.
        let mid = bytes.len() / 2;
        for byte in &mut bytes[mid..] {
            *byte = 0xFF;
        }
        let blk = TripleBlock::parse(&bytes).unwrap();
        let got_present: Vec<Triple> = blk.find_a(4).collect();
        assert_eq!(got_present.len(), 8);
        assert_eq!(
            blk.probe_ab(4, Some(2), None).collect::<Vec<_>>(),
            vec![(4, 2, 42), (4, 2, 1042)]
        );
        // `target_a = 5` lies between `a = 4` and `a = 6`, so `find_a(5)` stops
        // at `cur_a = 6` well before `mid`.
        assert!(blk.find_a(5).next().is_none());
    }

    /// Truncations and byte corruptions must never panic the cursor — it only
    /// ever yields a clean prefix (every read is bounds-checked).
    #[test]
    fn scan_never_panics_on_bad_bytes() {
        let mut b = TripleBlockBuilder::new();
        for t in sample() {
            b.push(t);
        }
        let bytes = b.build();
        for len in 0..bytes.len() {
            if let Ok(blk) = TripleBlock::parse(&bytes[..len]) {
                for pat in [(None, None, None), (Some(1u32), Some(1u32), Some(1u32))] {
                    let _ = blk.scan(pat.0, pat.1, pat.2).count();
                }
            }
        }
        for i in 0..bytes.len() {
            for v in [0x00u8, 0xff, 0x80, 0x7f] {
                let mut bad = bytes.clone();
                bad[i] = v;
                if let Ok(blk) = TripleBlock::parse(&bad) {
                    let _ = blk.scan(None, None, None).count();
                    let _ = blk.scan(Some(1), None, None).count();
                }
            }
        }
    }
}
