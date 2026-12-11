//! The shape order (format `0x09`, `--subject-layout shape`): a columnar,
//! shape-clustered subject layout of the default graph.
//!
//! A subject's **shape** is its sorted predicate set with one bit per
//! predicate: single (one object) or multi (two or more). Subjects are ordered
//! by `(shape rank, subject id)`; a tile holds runs of subjects of one shape,
//! stored as columns: the subject ids (`S`), then per predicate the objects
//! (single) or the object counts and the objects (multi). Shapes used by too
//! few subjects, and subjects too big for a tile, stay row-wise in the
//! **escape** region (ordinary SPO tiles). A **map** gives every subject id
//! its shape.
//!
//! Layout (all offsets relative to the section they point into):
//!
//! ```text
//! unit root (tag 14) counts, the table's place, map and tile leaf lists
//! shape-leaves (13)  table | map leaves | tile leaves      (internal codec)
//! shape (30)         map blocks | shape groups | escape tiles (block codec)
//! ```
//!
//! Two frame placements, named by the unit root's first byte:
//!
//! - **Layout 1, column-major groups.** Inside a group (consecutive tiles, up
//!   to a few MiB stored) the frames are column-major per shape: every tile's
//!   `S` frame of shape `r`, then every tile's frames of `r`'s first
//!   predicate, and so on. A column over a group is one range; a bound
//!   subject reads its `S` and column frames in one batch of ranges. Data:
//!   map blocks | groups | escape tiles.
//! - **Layout 2, runs.** One tile per group, frames run by run (`S`, then the
//!   columns), each frame prefixed with its stored length, so a run is one
//!   self-delimiting range. A map block lists the runs its subjects are in
//!   (`RunPtr`: rank, place, subjects) and gives each id an index into that
//!   list: a bound subject is the map block, then its run, in two reads.
//!   Escape tiles are prefixed the same way. Data: groups | escape tiles |
//!   map blocks.
//!
//! [`build`] writes the section (a derive pass of the assembler, like class
//! clustering), [`read`] reads it lazily, [`check`] compares it with the
//! file's own SPO (or POS when SPO is omitted in `--permutations 2`).

mod build;
mod check;
mod read;

pub(crate) use build::{derive, needed};
pub use check::check_shapes;
pub use read::{
    AsRangeReader, ColumnScan, LayoutBytes, Part, ShapeOrder, ShapeScan, SharedShapeOrder,
    StarItem, StarScan, SubjectShape, STAR_FIRST_BATCH,
};

use std::collections::BTreeMap;

use super::Cur;
use crate::file::{FileError, CODEC_NONE};
use crate::varint::write_uvarint;

/// Layout 1, column-major groups: the unit root's first byte.
pub const LAYOUT_COLUMNS: u8 = 1;
/// Layout 2, self-delimiting runs and run pointers in the map.
pub const LAYOUT_RUNS: u8 = 2;
/// The most values one column frame holds. A reader refuses a frame (and a
/// root) that claims more: it bounds what a hostile file makes it allocate.
pub const MAX_FRAME_VALUES: u64 = 1 << 24;

pub(crate) fn bad(w: &'static str) -> FileError {
    FileError::Container(w)
}

fn put(out: &mut Vec<u8>, v: u64) {
    write_uvarint(out, v);
}

// ---------------------------------------------------------------------------
// Column codec
// ---------------------------------------------------------------------------

/// Column encodings (the first byte of a frame).
pub mod mode {
    /// One varint per value.
    pub const RAW: u8 = 0;
    /// Zigzag varint of the difference to the previous value.
    pub const ZIGZAG: u8 = 1;
    /// Local dictionary: distinct values (delta coded), then one index each.
    pub const DICT: u8 = 2;
    /// Multi values: per subject, deltas from 0 within its own objects.
    pub const GROUP: u8 = 3;
    /// One value, repeated.
    pub const CONST: u8 = 4;
    /// Non-decreasing values: unsigned delta to the previous.
    pub const UDELTA: u8 = 5;
    /// Frame-of-Reference bitpacking:
    /// `[mode::BITPACK, varint min_v, u8 bit_width, packed LE bitstream]`.
    pub const BITPACK: u8 = 6;
}

fn zig(d: i64) -> u64 {
    ((d << 1) ^ (d >> 63)) as u64
}

fn unzig(z: u64) -> i64 {
    ((z >> 1) as i64) ^ -((z & 1) as i64)
}

/// Encode `vals` as a Frame-of-Reference bitpacked column frame:
/// `[mode::BITPACK, varint min_v, u8 bit_width, packed LE bitstream]`,
/// with `bit_width` in `1..=32` chosen from `max_v - min_v`.
pub fn encode_bitpack(vals: &[u32]) -> Vec<u8> {
    let Some(&first) = vals.first() else {
        let mut out = vec![mode::BITPACK];
        put(&mut out, 0);
        out.push(1);
        return out;
    };
    let (mut min_v, mut max_v) = (first, first);
    for &v in &vals[1..] {
        min_v = min_v.min(v);
        max_v = max_v.max(v);
    }
    let max_delta = (max_v - min_v) as u64;
    let bit_width = ((64 - max_delta.leading_zeros()) as u8).max(1);
    encode_bitpack_with_width(vals, min_v, bit_width)
}

/// Encode `vals` with an explicit Frame-of-Reference `min_v` and `bit_width`
/// (`1..=32`), packing `vals.len() * bit_width` bits little-endian padded to
/// whole bytes.
pub fn encode_bitpack_with_width(vals: &[u32], min_v: u32, bit_width: u8) -> Vec<u8> {
    debug_assert!((1..=32).contains(&bit_width));
    let total_bits = (vals.len() as u64) * (bit_width as u64);
    let n_bytes = total_bits.div_ceil(8) as usize;
    let mut out = Vec::with_capacity(7 + n_bytes);
    out.push(mode::BITPACK);
    put(&mut out, min_v as u64);
    out.push(bit_width);
    let bw = bit_width as u32;
    let mut acc: u128 = 0;
    let mut bits: u32 = 0;
    for &v in vals {
        let d = (v - min_v) as u128;
        acc |= d << bits;
        bits += bw;
        if bits >= 64 {
            out.extend_from_slice(&(acc as u64).to_le_bytes());
            acc >>= 64;
            bits -= 64;
        }
    }
    while bits > 0 {
        out.push(acc as u8);
        acc >>= 8;
        bits = bits.saturating_sub(8);
    }
    out
}

/// Decode `n` values from a [`mode::BITPACK`] body cursor (right after the
/// mode byte). Processes 8 values (`bit_width <= 15`) or 4 values
/// (`16 <= bit_width <= 30`) per unrolled 16-byte load with full bounds checks
/// and zero `unsafe`.
fn decode_bitpack_cur(c: &mut Cur<'_>, n: usize) -> Result<Vec<u32>, FileError> {
    let min_v = c.u32v()?;
    let bw = c.u8()?;
    if !(1..=32).contains(&bw) {
        return Err(bad("0x09 shape bitpack: invalid bit width"));
    }
    let total_bits = (n as u64)
        .checked_mul(bw as u64)
        .ok_or(bad("0x09 shape column holds too many values"))?;
    let n_bytes =
        usize::try_from(total_bits.div_ceil(8)).map_err(|_| bad("0x09 shape frame too long"))?;
    let packed = c.bytes(n_bytes)?;
    let rem_bits = (total_bits & 7) as u32;
    if rem_bits != 0 && (packed[n_bytes - 1] >> rem_bits) != 0 {
        return Err(bad("0x09 shape bitpack: non-zero padding bits"));
    }
    let mut out = Vec::with_capacity(n);
    if n == 0 {
        return Ok(out);
    }
    let bwu = bw as usize;
    let bw32 = bw as u32;
    let max_possible = (min_v as u64) + ((1u64 << bw32) - 1);
    let no_overflow = max_possible <= (u32::MAX as u64);
    let mask: u128 = (1u128 << bw32) - 1;
    let mut i = 0usize;

    if no_overflow && bw <= 15 {
        // 8 values * 15 bits + 7 shift bits <= 127 bits <= one 16-byte load.
        while i + 8 <= n {
            let bit_pos = i * bwu;
            let byte_pos = bit_pos >> 3;
            let Some(slice) = packed.get(byte_pos..byte_pos + 16) else {
                break;
            };
            let chunk: [u8; 16] = slice.try_into().unwrap();
            let w = u128::from_le_bytes(chunk) >> ((bit_pos & 7) as u32);
            out.extend_from_slice(&[
                min_v + ((w & mask) as u32),
                min_v + (((w >> bw32) & mask) as u32),
                min_v + (((w >> (2 * bw32)) & mask) as u32),
                min_v + (((w >> (3 * bw32)) & mask) as u32),
                min_v + (((w >> (4 * bw32)) & mask) as u32),
                min_v + (((w >> (5 * bw32)) & mask) as u32),
                min_v + (((w >> (6 * bw32)) & mask) as u32),
                min_v + (((w >> (7 * bw32)) & mask) as u32),
            ]);
            i += 8;
        }
    } else if no_overflow && bw <= 30 {
        // 4 values * 30 bits + 7 shift bits <= 127 bits <= one 16-byte load.
        while i + 4 <= n {
            let bit_pos = i * bwu;
            let byte_pos = bit_pos >> 3;
            let Some(slice) = packed.get(byte_pos..byte_pos + 16) else {
                break;
            };
            let chunk: [u8; 16] = slice.try_into().unwrap();
            let w = u128::from_le_bytes(chunk) >> ((bit_pos & 7) as u32);
            out.extend_from_slice(&[
                min_v + ((w & mask) as u32),
                min_v + (((w >> bw32) & mask) as u32),
                min_v + (((w >> (2 * bw32)) & mask) as u32),
                min_v + (((w >> (3 * bw32)) & mask) as u32),
            ]);
            i += 4;
        }
    }

    // Scalar tail (at most <16 trailing bytes, or bw in 31..=32, or near u32::MAX).
    while i < n {
        let bit_pos = i * bwu;
        let byte_pos = bit_pos >> 3;
        let shift = (bit_pos & 7) as u32;
        let avail = &packed[byte_pos..];
        let w = if let Some(s8) = avail.get(..8) {
            let mut b8 = [0u8; 8];
            b8.copy_from_slice(s8);
            u64::from_le_bytes(b8) as u128
        } else {
            let mut b8 = [0u8; 8];
            b8[..avail.len()].copy_from_slice(avail);
            u64::from_le_bytes(b8) as u128
        };
        // When shift + bw > 64 (only possible for bw >= 26 at shift >= 39? No:
        // shift <= 7, bw <= 32 => shift + bw <= 39 <= 64, so 8 bytes ALWAYS suffice!).
        let delta = ((w >> shift) & mask) as u32;
        let val = min_v
            .checked_add(delta)
            .ok_or(bad("0x09 shape column value out of range"))?;
        out.push(val);
        i += 1;
    }
    Ok(out)
}

/// One stored frame: its bytes, whether the block codec was applied, and its
/// decoded length.
#[derive(Debug, Clone)]
pub struct Frame {
    /// Stored frame bytes (compressed when `z` is true, raw otherwise).
    pub bytes: Vec<u8>,
    /// Whether the block codec was applied to `bytes`.
    pub z: bool,
    /// Uncompressed frame byte length.
    pub raw_len: usize,
}

/// `raw` stored with the block codec when that is smaller, else as it is.
pub(crate) fn frame_of(codec: u8, raw: Vec<u8>) -> Frame {
    if codec != CODEC_NONE {
        let c = crate::file::compress(codec, &raw);
        if c.len() < raw.len() {
            return Frame {
                bytes: c,
                z: true,
                raw_len: raw.len(),
            };
        }
    }
    Frame {
        raw_len: raw.len(),
        bytes: raw,
        z: false,
    }
}

/// Every encoding of a column that applies to `vals`, mode byte first.
/// `counts` (multi values): the objects of each subject, ascending.
fn col_candidates(vals: &[u32], counts: Option<&[u32]>) -> Vec<Vec<u8>> {
    let mut out = Vec::with_capacity(7);
    let mut raw = vec![mode::RAW];
    for &v in vals {
        put(&mut raw, v as u64);
    }
    out.push(raw);
    let mut d = vec![mode::ZIGZAG];
    let mut prev = 0i64;
    for &v in vals {
        put(&mut d, zig(v as i64 - prev));
        prev = v as i64;
    }
    out.push(d);
    if vals.windows(2).all(|w| w[0] <= w[1]) {
        let mut d = vec![mode::UDELTA];
        let mut prev = 0u32;
        for &v in vals {
            put(&mut d, (v - prev) as u64);
            prev = v;
        }
        out.push(d);
    }
    if let Some(&first) = vals.first() {
        if vals.iter().all(|&v| v == first) {
            let mut c = vec![mode::CONST];
            put(&mut c, first as u64);
            out.push(c);
        } else {
            out.push(encode_bitpack(vals));
        }
    }
    let mut u = vals.to_vec();
    u.sort_unstable();
    u.dedup();
    if u.len() < vals.len() {
        let mut b = vec![mode::DICT];
        put(&mut b, u.len() as u64);
        let mut pv = 0u32;
        for &x in &u {
            put(&mut b, (x - pv) as u64);
            pv = x;
        }
        for &v in vals {
            put(&mut b, u.partition_point(|&x| x < v) as u64);
        }
        out.push(b);
    }
    if let Some(cn) = counts {
        let mut b = vec![mode::GROUP];
        let mut at = 0usize;
        let mut ascending = true;
        for &c in cn {
            let mut pv = 0u32;
            for &v in &vals[at..at + c as usize] {
                ascending &= v >= pv;
                put(&mut b, v.wrapping_sub(pv) as u64);
                pv = v;
            }
            at += c as usize;
        }
        if ascending {
            out.push(b);
        }
    }
    out
}

/// The column frame of `vals` whose stored size is smallest.
pub fn encode_col(codec: u8, vals: &[u32], counts: Option<&[u32]>) -> Frame {
    let mut best: Option<Frame> = None;
    for cand in col_candidates(vals, counts) {
        let f = frame_of(codec, cand);
        if best.as_ref().is_none_or(|b| f.bytes.len() < b.bytes.len()) {
            best = Some(f);
        }
    }
    // RAW always applies.
    best.unwrap_or_else(|| frame_of(codec, vec![mode::RAW]))
}

/// Decode a column of `n` values (`counts`: the per-subject object counts of
/// a multi column, which [`mode::GROUP`] needs). Every byte must be used.
pub fn decode_col(b: &[u8], n: usize, counts: Option<&[u32]>) -> Result<Vec<u32>, FileError> {
    if n as u64 > MAX_FRAME_VALUES {
        return Err(bad("0x09 shape column holds too many values"));
    }
    let mut c = Cur::new(b);
    let m = c.u8()?;
    if m == mode::BITPACK {
        let out = decode_bitpack_cur(&mut c, n)?;
        if !c.done() {
            return Err(bad("0x09 shape column has trailing bytes"));
        }
        return Ok(out);
    }
    // Every varint mode except CONST spends at least a byte a value: never
    // trust `n` further than the bytes can back it.
    let cap = if m == mode::CONST { n } else { n.min(b.len()) };
    let mut out = Vec::with_capacity(cap);
    let overflow = || bad("0x09 shape column value out of range");
    match m {
        mode::RAW => {
            for _ in 0..n {
                out.push(c.u32v()?);
            }
        }
        mode::ZIGZAG => {
            let mut prev = 0i64;
            for _ in 0..n {
                prev = prev.checked_add(unzig(c.uv()?)).ok_or_else(overflow)?;
                out.push(u32::try_from(prev).map_err(|_| overflow())?);
            }
        }
        mode::UDELTA => {
            let mut prev = 0u32;
            for _ in 0..n {
                prev = prev.checked_add(c.u32v()?).ok_or_else(overflow)?;
                out.push(prev);
            }
        }
        mode::CONST => {
            let v = c.u32v()?;
            out.resize(n, v);
        }
        mode::DICT => {
            let nu = c.count(n as u64)?;
            let mut u = Vec::with_capacity(nu.min(b.len()));
            let mut pv = 0u32;
            for _ in 0..nu {
                pv = pv.checked_add(c.u32v()?).ok_or_else(overflow)?;
                u.push(pv);
            }
            for _ in 0..n {
                let i = c.uv()?;
                out.push(*u.get(i as usize).ok_or_else(overflow)?);
            }
        }
        mode::GROUP => {
            let cn = counts.ok_or(bad("0x09 group-delta column outside a multi column"))?;
            if cn.iter().map(|&x| x as u64).sum::<u64>() != n as u64 {
                return Err(bad("0x09 group-delta column does not match its counts"));
            }
            for &k in cn {
                let mut pv = 0u32;
                for _ in 0..k {
                    pv = pv.checked_add(c.u32v()?).ok_or_else(overflow)?;
                    out.push(pv);
                }
            }
        }
        _ => return Err(bad("0x09 shape column: unknown encoding")),
    }
    if !c.done() {
        return Err(bad("0x09 shape column has trailing bytes"));
    }
    Ok(out)
}

/// The decoded bytes of a stored frame (`z`: the block codec was applied),
/// bounded by `max`.
pub(crate) fn open_frame(
    codec: u8,
    stored: &[u8],
    z: bool,
    max: u64,
) -> Result<Vec<u8>, FileError> {
    if z {
        crate::file::decompress_bounded(codec, stored, max)
    } else if stored.len() as u64 > max {
        Err(bad("0x09 shape frame exceeds its section's largest block"))
    } else {
        Ok(stored.to_vec())
    }
}

/// A layout-2 frame as stored: `varint(len << 1 | z)`, then its bytes.
pub(crate) fn prefixed(f: &Frame) -> Vec<u8> {
    let mut o = Vec::with_capacity(f.bytes.len() + 4);
    put(&mut o, ((f.bytes.len() as u64) << 1) | f.z as u64);
    o.extend_from_slice(&f.bytes);
    o
}

/// The next layout-2 frame of `c`: its stored bytes and `z`.
pub(crate) fn next_prefixed<'a>(c: &mut Cur<'a>) -> Result<(&'a [u8], bool), FileError> {
    let v = c.uv()?;
    let len = usize::try_from(v >> 1).map_err(|_| bad("0x09 shape frame too long"))?;
    Ok((c.bytes(len)?, v & 1 == 1))
}

/// One layout-2 frame exactly: the prefix must give the rest's length.
pub(crate) fn split_prefixed(stored: &[u8]) -> Result<(&[u8], bool), FileError> {
    let mut c = Cur::new(stored);
    let f = next_prefixed(&mut c)?;
    if !c.done() {
        return Err(bad("0x09 shape frame prefix does not match its length"));
    }
    Ok(f)
}

// ---------------------------------------------------------------------------
// Run pointers (layout 2)
// ---------------------------------------------------------------------------

/// Where a layout-2 subject's rows are: a run of one shape in one tile (`S`
/// and every column, one range), or for an escaped subject the escape tiles
/// holding its rows (`count` 0).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunPtr {
    /// Shape rank, or the escape value.
    pub rank: u32,
    /// Offset in the data section.
    pub off: u64,
    /// Stored bytes.
    pub len: u64,
    /// Subjects in the run (0 for escape tiles).
    pub count: u32,
}

/// A layout-2 map block: the runs (ascending by offset), then per id an index
/// into them plus one (0 = no row), coded like a layout-1 block.
pub(crate) fn encode_run_block(runs: &[RunPtr], idx: &[u32]) -> Vec<u8> {
    let mut o = Vec::new();
    put(&mut o, runs.len() as u64);
    let (mut pr, mut po) = (0u32, 0u64);
    for r in runs {
        put(&mut o, (r.rank - pr) as u64);
        put(&mut o, r.off - po);
        put(&mut o, r.len);
        put(&mut o, r.count as u64);
        pr = r.rank;
        po = r.off;
    }
    o.extend_from_slice(&encode_map_block(idx));
    o
}

/// Decode a layout-2 map block of `n` ids. Ranks are at most `escape`, runs
/// ascend and do not overlap, every run is named by some id.
pub(crate) fn decode_run_block(
    raw: &[u8],
    n: usize,
    escape: u32,
) -> Result<(Vec<RunPtr>, Vec<u32>), FileError> {
    let mut c = Cur::new(raw);
    let k = c.count(n as u64)?;
    let mut runs: Vec<RunPtr> = Vec::with_capacity(k);
    let (mut rank, mut off) = (0u32, 0u64);
    let wrong = || bad("0x09 shape run pointers out of order");
    for _ in 0..k {
        rank = rank.checked_add(c.u32v()?).ok_or_else(wrong)?;
        off = off.checked_add(c.uv()?).ok_or_else(wrong)?;
        let len = c.uv()?;
        let count = c.u32v()?;
        // Ascending by (offset, length), no two alike: escape ranges of two
        // subjects may share tiles, shape runs never do.
        if rank == 0
            || rank > escape
            || len == 0
            || off.checked_add(len).is_none()
            || runs.last().is_some_and(|p| (p.off, p.len) >= (off, len))
        {
            return Err(wrong());
        }
        if (rank == escape) != (count == 0) || count as u64 > MAX_FRAME_VALUES {
            return Err(bad("0x09 shape run pointer: bad subject count"));
        }
        runs.push(RunPtr {
            rank,
            off,
            len,
            count,
        });
    }
    let idx = decode_map_block(&raw[c.pos..], n, k as u32)?;
    let mut used = vec![false; k];
    for &v in &idx {
        if v > 0 {
            used[v as usize - 1] = true;
        }
    }
    if used.iter().any(|&u| !u) {
        return Err(bad("0x09 shape map block lists a run no id is in"));
    }
    Ok((runs, idx))
}

// ---------------------------------------------------------------------------
// Shape table
// ---------------------------------------------------------------------------

/// One shape of the table (rank = index + 1).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Shape {
    /// Subjects of this shape (outside the escape region).
    pub subjects: u64,
    /// `(predicate id, multi)`, ascending by predicate.
    pub preds: Vec<(u32, bool)>,
}

impl Shape {
    /// Column index of predicate `p`, if the shape has it.
    pub fn column_of(&self, p: u32) -> Option<usize> {
        self.preds.binary_search_by_key(&p, |&(q, _)| q).ok()
    }

    /// Frames one run of this shape has: `S`, then one per single and two
    /// per multi predicate.
    pub(crate) fn frames(&self) -> usize {
        1 + self
            .preds
            .iter()
            .map(|&(_, m)| 1 + m as usize)
            .sum::<usize>()
    }
}

pub(crate) fn encode_table(shapes: &[Shape]) -> Vec<u8> {
    let mut o = Vec::new();
    put(&mut o, shapes.len() as u64);
    for s in shapes {
        put(&mut o, s.subjects);
        put(&mut o, s.preds.len() as u64);
        let mut prev = 0u32;
        for &(p, m) in &s.preds {
            put(&mut o, (((p - prev) as u64) << 1) | m as u64);
            prev = p;
        }
    }
    o
}

pub(crate) fn decode_table(raw: &[u8]) -> Result<Vec<Shape>, FileError> {
    let mut c = Cur::new(raw);
    let n = c.count(raw.len() as u64)?;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let subjects = c.uv()?;
        let k = c.count(raw.len() as u64)?;
        if k == 0 {
            return Err(bad("0x09 shape table: a shape without predicates"));
        }
        let mut preds = Vec::with_capacity(k);
        let mut prev = 0u32;
        for i in 0..k {
            let d = c.uv()?;
            let step = u32::try_from(d >> 1).map_err(|_| bad("0x09 shape table: bad predicate"))?;
            if i > 0 && step == 0 {
                return Err(bad("0x09 shape table: predicates not ascending"));
            }
            prev = prev
                .checked_add(step)
                .ok_or(bad("0x09 shape table: bad predicate"))?;
            preds.push((prev, d & 1 == 1));
        }
        out.push(Shape { subjects, preds });
    }
    if !c.done() {
        return Err(bad("0x09 shape table has trailing bytes"));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Map blocks
// ---------------------------------------------------------------------------

/// One map block: raw varints (mode 0) or `(value, run)` pairs (mode 1),
/// whichever is shorter.
pub(crate) fn encode_map_block(vals: &[u32]) -> Vec<u8> {
    let mut raw = vec![0u8];
    for &v in vals {
        put(&mut raw, v as u64);
    }
    let mut runs: Vec<(u32, u64)> = Vec::new();
    for &v in vals {
        match runs.last_mut() {
            Some(r) if r.0 == v => r.1 += 1,
            _ => runs.push((v, 1)),
        }
    }
    let mut rl = vec![1u8];
    put(&mut rl, runs.len() as u64);
    for (v, n) in runs {
        put(&mut rl, v as u64);
        put(&mut rl, n);
    }
    if rl.len() < raw.len() {
        rl
    } else {
        raw
    }
}

/// Decode a map block of `n` ids, every value at most `max_v`.
pub(crate) fn decode_map_block(raw: &[u8], n: usize, max_v: u32) -> Result<Vec<u32>, FileError> {
    let mut c = Cur::new(raw);
    let mut out = Vec::with_capacity(n.min(1 << 20));
    let too_big = || bad("0x09 shape map value out of range");
    match c.u8()? {
        0 => {
            for _ in 0..n {
                let v = c.u32v()?;
                if v > max_v {
                    return Err(too_big());
                }
                out.push(v);
            }
        }
        1 => {
            let runs = c.count(n as u64)?;
            for _ in 0..runs {
                let v = c.u32v()?;
                let len = c.uv()?;
                if v > max_v {
                    return Err(too_big());
                }
                if len == 0 || out.len() as u64 + len > n as u64 {
                    return Err(bad("0x09 shape map runs do not cover the block"));
                }
                out.resize(out.len() + len as usize, v);
            }
            if out.len() != n {
                return Err(bad("0x09 shape map runs do not cover the block"));
            }
        }
        _ => return Err(bad("0x09 shape map block: unknown encoding")),
    }
    if !c.done() {
        return Err(bad("0x09 shape map block has trailing bytes"));
    }
    Ok(out)
}

pub(crate) fn encode_lens(out: &mut Vec<u8>, frames: &[(u32, bool)]) {
    for &(len, z) in frames {
        put(out, ((len as u64) << 1) | z as u64);
    }
}

fn read_lenz(c: &mut Cur) -> Result<(u32, bool), FileError> {
    let v = c.uv()?;
    let len = u32::try_from(v >> 1).map_err(|_| bad("0x09 shape frame too long"))?;
    Ok((len, v & 1 == 1))
}

/// A map leaf: the stored length of each of its blocks.
pub(crate) fn decode_map_leaf(raw: &[u8], n: usize) -> Result<Vec<(u32, bool)>, FileError> {
    let mut c = Cur::new(raw);
    let k = c.count(raw.len() as u64)?;
    if k != n {
        return Err(bad("0x09 shape map leaf does not match its root"));
    }
    let mut out = Vec::with_capacity(k);
    for _ in 0..k {
        out.push(read_lenz(&mut c)?);
    }
    if !c.done() {
        return Err(bad("0x09 shape map leaf has trailing bytes"));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Tile directory
// ---------------------------------------------------------------------------

/// One shape tile: its first subject and its runs `(rank, subjects)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct TileDir {
    pub first_s: u32,
    pub runs: Vec<(u32, u32)>,
}

/// One entry of a tile leaf.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum GroupDir {
    /// Consecutive shape tiles; `frames` in physical order.
    Shape {
        tiles: Vec<TileDir>,
        frames: Vec<(u32, bool)>,
    },
    /// One row-wise escape tile, subjects `first_s..=last_s`.
    Escape {
        first_s: u32,
        last_s: u32,
        len: u32,
        z: bool,
    },
}

impl GroupDir {
    /// Stored bytes of the group.
    pub(crate) fn stored(&self) -> u64 {
        match self {
            GroupDir::Shape { frames, .. } => frames.iter().map(|f| f.0 as u64).sum(),
            GroupDir::Escape { len, .. } => *len as u64,
        }
    }

    /// The `(rank or escape value, first subject)` key of its first tile.
    pub(crate) fn key(&self, escape: u32) -> (u32, u32) {
        match self {
            GroupDir::Shape { tiles, .. } => (
                tiles
                    .first()
                    .and_then(|t| t.runs.first())
                    .map_or(0, |r| r.0),
                tiles.first().map_or(0, |t| t.first_s),
            ),
            GroupDir::Escape { first_s, .. } => (escape, *first_s),
        }
    }
}

/// The ranks of a shape group with their `(tile, run)` pairs, in tile order:
/// the order frames are laid out in (ranks ascending; per rank every tile's
/// `S`, then per predicate every tile's counts and values).
pub(crate) fn rank_blocks(tiles: &[TileDir]) -> Vec<(u32, Vec<(usize, usize)>)> {
    let mut by: BTreeMap<u32, Vec<(usize, usize)>> = BTreeMap::new();
    for (ti, t) in tiles.iter().enumerate() {
        for (ri, &(r, _)) in t.runs.iter().enumerate() {
            by.entry(r).or_default().push((ti, ri));
        }
    }
    by.into_iter().collect()
}

pub(crate) fn encode_tile_leaf(groups: &[GroupDir]) -> Vec<u8> {
    let mut o = Vec::new();
    put(&mut o, groups.len() as u64);
    for g in groups {
        match g {
            GroupDir::Escape {
                first_s,
                last_s,
                len,
                z,
            } => {
                o.push(1);
                put(&mut o, *first_s as u64);
                put(&mut o, (last_s - first_s) as u64);
                encode_lens(&mut o, &[(*len, *z)]);
            }
            GroupDir::Shape { tiles, frames } => {
                o.push(0);
                put(&mut o, tiles.len() as u64);
                let mut prev = 0u32;
                for t in tiles {
                    put(&mut o, t.first_s as u64);
                    put(&mut o, t.runs.len() as u64);
                    for &(r, n) in &t.runs {
                        put(&mut o, (r - prev) as u64);
                        put(&mut o, n as u64);
                        prev = r;
                    }
                }
                encode_lens(&mut o, frames);
            }
        }
    }
    o
}

/// Decode a tile leaf of `n` groups against the shape table (which says how
/// many frames each run has). Ranks ascend through a group, strictly inside a
/// tile; every rank is in the table.
pub(crate) fn decode_tile_leaf(
    raw: &[u8],
    n: usize,
    table: &[Shape],
) -> Result<Vec<GroupDir>, FileError> {
    let mut c = Cur::new(raw);
    let k = c.count(raw.len() as u64)?;
    if k != n {
        return Err(bad("0x09 shape tile leaf does not match its root"));
    }
    let mut out = Vec::with_capacity(k);
    for _ in 0..k {
        match c.u8()? {
            1 => {
                let first_s = c.u32v()?;
                let span = c.u32v()?;
                let last_s = first_s
                    .checked_add(span)
                    .ok_or(bad("0x09 shape escape tile: bad subject range"))?;
                let (len, z) = read_lenz(&mut c)?;
                out.push(GroupDir::Escape {
                    first_s,
                    last_s,
                    len,
                    z,
                });
            }
            0 => {
                let nt = c.count(raw.len() as u64)?;
                if nt == 0 {
                    return Err(bad("0x09 shape group without tiles"));
                }
                let mut tiles = Vec::with_capacity(nt);
                let mut prev = 0u32;
                let mut n_frames = 0usize;
                for _ in 0..nt {
                    let first_s = c.u32v()?;
                    let nr = c.count(raw.len() as u64)?;
                    if nr == 0 {
                        return Err(bad("0x09 shape tile without runs"));
                    }
                    let mut runs = Vec::with_capacity(nr);
                    for i in 0..nr {
                        let d = c.u32v()?;
                        if i > 0 && d == 0 {
                            return Err(bad("0x09 shape tile: ranks not ascending"));
                        }
                        let r = prev
                            .checked_add(d)
                            .ok_or(bad("0x09 shape tile: bad rank"))?;
                        let count = c.u32v()?;
                        if count == 0 || count as u64 > MAX_FRAME_VALUES {
                            return Err(bad("0x09 shape tile: bad run length"));
                        }
                        let shape = r
                            .checked_sub(1)
                            .and_then(|i| table.get(i as usize))
                            .ok_or(bad("0x09 shape tile: rank not in the table"))?;
                        n_frames += shape.frames();
                        runs.push((r, count));
                        prev = r;
                    }
                    tiles.push(TileDir { first_s, runs });
                }
                if n_frames > raw.len() {
                    return Err(bad("0x09 shape group: frame table truncated"));
                }
                let mut frames = Vec::with_capacity(n_frames);
                for _ in 0..n_frames {
                    frames.push(read_lenz(&mut c)?);
                }
                out.push(GroupDir::Shape { tiles, frames });
            }
            _ => return Err(bad("0x09 shape tile leaf: unknown entry")),
        }
    }
    if !c.done() {
        return Err(bad("0x09 shape tile leaf has trailing bytes"));
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Unit root
// ---------------------------------------------------------------------------

/// One map leaf, as the root lists it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MapLeafRef {
    /// Blocks in the leaf.
    pub n: u32,
    /// Leaf offset and stored length in `shape-leaves`.
    pub off: u64,
    /// Stored length.
    pub len: u64,
    /// Offset of its first block in `shape`.
    pub data: u64,
}

/// One tile leaf, as the root lists it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TileLeafRef {
    /// Groups (shape groups and escape tiles) in the leaf.
    pub n: u32,
    /// Leaf offset in `shape-leaves`.
    pub off: u64,
    /// Stored length.
    pub len: u64,
    /// Offset of its first group in `shape`.
    pub data: u64,
    /// `(rank, subject)` of its first tile (escape: rank `n_shapes + 1`).
    pub key: (u32, u32),
}

/// The decoded unit root ([`super::tag::SHAPES`]).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ShapeRoot {
    /// Frame placement: [`LAYOUT_COLUMNS`] or [`LAYOUT_RUNS`].
    pub layout: u8,
    /// Shapes in the table.
    pub n_shapes: u32,
    /// Subject ids the map covers (`1..=n_ids`).
    pub n_ids: u32,
    /// Subjects with a default-graph row.
    pub subjects: u64,
    /// Default-graph triples.
    pub triples: u64,
    /// Subjects in the escape region.
    pub esc_subjects: u64,
    /// Triples in the escape region.
    pub esc_triples: u64,
    /// Fewest subjects a shape needed to enter the table.
    pub min_uses: u32,
    /// The row budget tiles were cut at; a subject over it is escaped.
    pub tile_budget: u64,
    /// The most values a frame of this file holds.
    pub max_values: u64,
    /// The table blob: offset, stored length, decoded length.
    pub table: (u64, u64, u64),
    /// Subject ids per map block.
    pub block_ids: u32,
    /// Map blocks.
    pub n_blocks: u32,
    /// Map leaves.
    pub map_leaves: Vec<MapLeafRef>,
    /// Shape tiles.
    pub n_tiles: u64,
    /// Shape groups.
    pub n_groups: u64,
    /// Escape tiles.
    pub n_escape: u64,
    /// Tile leaves.
    pub tile_leaves: Vec<TileLeafRef>,
}

impl ShapeRoot {
    /// The map value of an escaped subject.
    pub fn escape(&self) -> u32 {
        self.n_shapes + 1
    }

    pub(crate) fn encode(&self) -> Vec<u8> {
        let mut o = vec![self.layout];
        for v in [
            self.n_shapes as u64,
            self.n_ids as u64,
            self.subjects,
            self.triples,
            self.esc_subjects,
            self.esc_triples,
            self.min_uses as u64,
            self.tile_budget,
            self.max_values,
            self.table.0,
            self.table.1,
            self.table.2,
            self.block_ids as u64,
            self.n_blocks as u64,
            self.map_leaves.len() as u64,
        ] {
            put(&mut o, v);
        }
        for l in &self.map_leaves {
            for v in [l.n as u64, l.off, l.len, l.data] {
                put(&mut o, v);
            }
        }
        for v in [
            self.n_tiles,
            self.n_groups,
            self.n_escape,
            self.tile_leaves.len() as u64,
        ] {
            put(&mut o, v);
        }
        for l in &self.tile_leaves {
            for v in [
                l.n as u64,
                l.off,
                l.len,
                l.data,
                l.key.0 as u64,
                l.key.1 as u64,
            ] {
                put(&mut o, v);
            }
        }
        o
    }

    /// Parse and check a unit root. Every number is untrusted.
    pub fn decode(b: &[u8]) -> Result<Self, FileError> {
        let mut c = Cur::new(b);
        let layout = c.u8()?;
        if layout != LAYOUT_COLUMNS && layout != LAYOUT_RUNS {
            return Err(bad("0x09 shape root: unknown layout version"));
        }
        let mut r = ShapeRoot {
            layout,
            n_shapes: c.u32v()?,
            n_ids: c.u32v()?,
            subjects: c.uv()?,
            triples: c.uv()?,
            esc_subjects: c.uv()?,
            esc_triples: c.uv()?,
            min_uses: c.u32v()?,
            tile_budget: c.uv()?,
            max_values: c.uv()?,
            table: (c.uv()?, c.uv()?, c.uv()?),
            block_ids: c.u32v()?,
            n_blocks: c.u32v()?,
            ..Default::default()
        };
        if r.n_shapes == u32::MAX {
            return Err(bad("0x09 shape root: too many shapes"));
        }
        if r.max_values > MAX_FRAME_VALUES {
            return Err(bad("0x09 shape root: frames too large for this reader"));
        }
        if r.subjects > r.n_ids as u64 || r.esc_subjects > r.subjects || r.esc_triples > r.triples {
            return Err(bad("0x09 shape root: counts do not add up"));
        }
        let want_blocks = if r.n_ids == 0 {
            0
        } else if r.block_ids == 0 {
            return Err(bad("0x09 shape root: empty map blocks"));
        } else {
            (r.n_ids as u64).div_ceil(r.block_ids as u64)
        };
        if r.n_blocks as u64 != want_blocks {
            return Err(bad(
                "0x09 shape root: map blocks do not cover the subject ids",
            ));
        }
        let nl = c.count(b.len() as u64)?;
        let mut blocks = 0u64;
        for _ in 0..nl {
            let l = MapLeafRef {
                n: c.u32v()?,
                off: c.uv()?,
                len: c.uv()?,
                data: c.uv()?,
            };
            if l.n == 0 {
                return Err(bad("0x09 shape root: empty map leaf"));
            }
            blocks += l.n as u64;
            r.map_leaves.push(l);
        }
        if blocks != r.n_blocks as u64 {
            return Err(bad("0x09 shape root: map leaves do not cover the blocks"));
        }
        r.n_tiles = c.uv()?;
        r.n_groups = c.uv()?;
        r.n_escape = c.uv()?;
        let nl = c.count(b.len() as u64)?;
        let mut groups = 0u64;
        let mut prev_key = (0u32, 0u32);
        for _ in 0..nl {
            let l = TileLeafRef {
                n: c.u32v()?,
                off: c.uv()?,
                len: c.uv()?,
                data: c.uv()?,
                key: (c.u32v()?, c.u32v()?),
            };
            if l.n == 0 || l.key < prev_key || l.key.0 == 0 || l.key.0 > r.escape() {
                return Err(bad("0x09 shape root: tile leaves out of order"));
            }
            prev_key = l.key;
            groups += l.n as u64;
            r.tile_leaves.push(l);
        }
        if groups != r.n_groups + r.n_escape {
            return Err(bad("0x09 shape root: tile leaves do not cover the groups"));
        }
        if !c.done() {
            return Err(bad("0x09 shape root has trailing bytes"));
        }
        Ok(r)
    }
}
