//! Reading the shape order lazily: the table at open, then per query the map
//! block and tile leaf it needs (cached for the session) and only the frames
//! of the columns asked for. A failed or short read is an error, never an
//! empty answer.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::super::open::{section_bound, V06File};
use super::super::{kind, tag, Header06, Root06, P_SHAPES, VERSION_09};
use super::*;
use crate::file::{decompress_bounded, ByteRange};
use crate::reader::RangeReader;
use crate::triples::TripleBlock;

type Row = (u32, u32, u32);

#[doc(hidden)]
pub trait AsRangeReader {
    fn as_range_reader(&self) -> &dyn RangeReader;
}

impl AsRangeReader for dyn RangeReader + '_ {
    fn as_range_reader(&self) -> &dyn RangeReader {
        self
    }
}

impl AsRangeReader for dyn RangeReader + Send + Sync + '_ {
    fn as_range_reader(&self) -> &dyn RangeReader {
        self
    }
}

enum ReaderRef<'r, R: ?Sized = dyn RangeReader + 'r> {
    Borrowed(&'r R),
    Shared(Arc<dyn RangeReader + Send + Sync>),
}

impl<R: AsRangeReader + ?Sized> ReaderRef<'_, R> {
    fn as_reader(&self) -> &dyn RangeReader {
        match self {
            ReaderRef::Borrowed(r) => r.as_range_reader(),
            ReaderRef::Shared(r) => &**r,
        }
    }
}

/// A thread-safe owned [`ShapeOrder`] backed by an `Arc<dyn RangeReader + Send + Sync>`.
pub type SharedShapeOrder = ShapeOrder<'static, dyn RangeReader + Send + Sync>;

/// Stored bytes of the parts of the shape order ([`ShapeOrder::layout_bytes`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct LayoutBytes {
    /// Map blocks (data section).
    pub map: u64,
    /// Shape groups (data section).
    pub groups: u64,
    /// Escape tiles (data section).
    pub escape: u64,
    /// The shape table (leaves section).
    pub table: u64,
    /// Map leaves (leaves section).
    pub map_leaves: u64,
    /// Tile leaves (leaves section).
    pub tile_leaves: u64,
}

/// Where a subject's default-graph rows are.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SubjectShape {
    /// No default-graph row.
    Absent,
    /// In the shape region, under this rank (1-based index into the table).
    Shape(u32),
    /// In the escape region (row-wise).
    Escape,
}

/// One stored frame, at its absolute offset.
#[derive(Debug, Clone, Copy)]
struct Fr {
    off: u64,
    len: u32,
    z: bool,
}

/// One rank of a shape group: its parts `(tile in group, subjects)` and their
/// frames, `cols[j][part] = (counts, values)`.
struct RankBlock {
    rank: u32,
    parts: Vec<(usize, u32)>,
    s: Vec<Fr>,
    cols: Vec<Vec<(Option<Fr>, Fr)>>,
}

enum Located {
    Shape {
        off: u64,
        len: u64,
        blocks: Vec<RankBlock>,
    },
    Escape {
        fr: Fr,
        first_s: u32,
        last_s: u32,
    },
}

/// A decoded tile leaf: every tile's `(key, group, tile)`, ascending.
struct LeafDir {
    keys: Vec<((u32, u32), usize, usize)>,
    groups: Vec<Located>,
}

/// The decoded columns of one part: subject ids, and per requested
/// predicate the values and, for a multi column, where each subject's
/// objects start (one more entry, the total).
struct PartCols {
    s: Vec<u32>,
    cols: Vec<(Option<Vec<usize>>, Vec<u32>)>,
}

impl PartCols {
    /// Objects of subject row `i` in requested column `c`.
    fn objects(&self, c: usize, i: usize) -> Result<&[u32], FileError> {
        let (starts, vals) = &self.cols[c];
        let (a, b) = match starts {
            None => (i, i + 1),
            Some(st) => (st[i], st[i + 1]),
        };
        vals.get(a..b)
            .ok_or(bad("0x09 shape column shorter than its subjects"))
    }
}

/// One decoded column of a part, kept between lookups: the values and, for a
/// multi column, where each subject's start (one more entry, the total).
struct Col {
    starts: Option<Vec<usize>>,
    vals: Vec<u32>,
}

impl Col {
    fn bytes(&self) -> u64 {
        (self.vals.len() * 4 + self.starts.as_ref().map_or(0, |s| s.len() * 8)) as u64
    }
}

/// The columns a lookup asked for, shared with the session's cache.
struct LookupPart(Vec<Arc<Col>>);

impl LookupPart {
    /// Objects of subject row `i` in requested column `c`.
    fn objects(&self, c: usize, i: usize) -> Result<&[u32], FileError> {
        let col = &self.0[c];
        let (a, b) = match &col.starts {
            None => (i, i + 1),
            Some(st) => (st[i], st[i + 1]),
        };
        col.vals
            .get(a..b)
            .ok_or(bad("0x09 shape column shorter than its subjects"))
    }
}

/// The shape order of an open `0x09` file.
pub struct ShapeOrder<'r, R: ?Sized = dyn RangeReader + 'r> {
    reader: ReaderRef<'r, R>,
    root: ShapeRoot,
    table: Vec<Shape>,
    block_codec: u8,
    internal_codec: u8,
    leaves: ByteRange,
    data: ByteRange,
    leaves_max: u64,
    data_max: u64,
    /// First block of each map leaf.
    map_first: Vec<u32>,
    map_leaf: Mutex<HashMap<usize, Arc<Vec<Fr>>>>,
    map_block: Mutex<HashMap<u32, Arc<MapBlock>>>,
    tile_leaf: Mutex<HashMap<usize, Arc<LeafDir>>>,
    /// Lookups' data, as stored (layout 1: frames; layout 2: runs and escape
    /// ranges), by absolute offset: a session's working set, dropped whole
    /// past [`LOOKUP_CACHE`] bytes. Scans do not use it.
    hot: Mutex<Hot>,
    /// Layout 1: the columns lookups decoded, by the absolute offset of their
    /// first frame. A part holds thousands of subjects and a join probes many of
    /// them, so decoding it per probe is most of the probe. Dropped whole past
    /// [`DECODED_CACHE`] bytes.
    decoded: Mutex<(u64, HashMap<u64, Arc<Col>>)>,
}

/// Bytes held, and the stored pieces by absolute offset.
type Hot = (u64, HashMap<u64, Arc<Vec<u8>>>);

/// Bytes of stored data the lookups of one session keep.
pub const LOOKUP_CACHE: u64 = 64 << 20;

/// Bytes of decoded columns the lookups of one session keep.
pub const DECODED_CACHE: u64 = 32 << 20;

/// A decoded map block: the map value of each id; layout 2 also its runs and
/// each id's index into them plus one.
struct MapBlock {
    vals: Vec<u32>,
    runs: Vec<RunPtr>,
    idx: Vec<u32>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl<'r> ShapeOrder<'r> {
    /// The shape order of the file whose header and root are `h` and `root`,
    /// read through `reader`; `Ok(None)` when it has none. Reads the shape
    /// table (one range, often inside the first read).
    pub fn open(
        reader: &'r dyn RangeReader,
        h: &Header06,
        root: &Root06,
    ) -> Result<Option<Self>, FileError> {
        Self::open_inner(ReaderRef::Borrowed(reader), h, root)
    }

    /// [`open`](Self::open) over an open file.
    pub fn from_file(v: &'r V06File) -> Result<Option<Self>, FileError> {
        Self::open(&*v.reader, &v.h, &v.root)
    }
}

impl<'r, R: AsRangeReader + ?Sized> ShapeOrder<'r, R> {
    fn open_inner(
        reader: ReaderRef<'r, R>,
        h: &Header06,
        root: &Root06,
    ) -> Result<Option<Self>, FileError> {
        let flagged = h.presence & P_SHAPES != 0;
        let Some(unit) = root.unit(tag::SHAPES) else {
            if flagged || root.sections.iter().any(|s| kind::is_v09_only(s.kind)) {
                return Err(bad("0x09 shape flag or section without a shape root"));
            }
            return Ok(None);
        };
        if !flagged || h.version < VERSION_09 {
            return Err(bad("0x09 shape root without the shape flag"));
        }
        let sr = ShapeRoot::decode(unit)?;
        let leaves = root
            .section(kind::SHAPE_LEAVES)
            .ok_or(bad("0x09 file without its shape-leaves section"))?
            .abs(h)?;
        let data = match root.section(kind::SHAPE_DATA) {
            Some(s) => s.abs(h)?,
            None => ByteRange { offset: 0, len: 0 },
        };
        let mut so = ShapeOrder {
            reader,
            table: Vec::new(),
            block_codec: h.block_codec,
            internal_codec: h.internal_codec,
            leaves,
            data,
            leaves_max: section_bound(root, kind::SHAPE_LEAVES),
            data_max: section_bound(root, kind::SHAPE_DATA),
            map_first: Vec::with_capacity(sr.map_leaves.len()),
            map_leaf: Mutex::new(HashMap::new()),
            map_block: Mutex::new(HashMap::new()),
            tile_leaf: Mutex::new(HashMap::new()),
            hot: Mutex::new((0, HashMap::new())),
            decoded: Mutex::new((0, HashMap::new())),
            root: sr,
        };
        let mut b = 0u32;
        for l in &so.root.map_leaves {
            so.map_first.push(b);
            b += l.n;
        }
        // The table and the map leaves, written next to each other: one read
        // (often inside the first read), so a cold lookup starts at the map
        // block.
        let (off, len, raw_len) = so.root.table;
        let mut parts: Vec<(u64, u64)> = vec![(off, len)];
        parts.extend(so.root.map_leaves.iter().map(|l| (l.off, l.len)));
        let lo = parts.iter().map(|p| p.0).min().unwrap_or(0);
        let hi = parts
            .iter()
            .map(|p| p.0.saturating_add(p.1))
            .max()
            .unwrap_or(0);
        let want: u64 = parts.iter().map(|p| p.1).sum();
        let blobs: Vec<Vec<u8>> = if hi > lo && hi - lo <= want.saturating_add(4096) {
            if hi > so.leaves.len {
                return Err(bad("0x09 shape leaf outside its section"));
            }
            let all = so.read(&[(so.leaves.offset + lo, hi - lo)])?.remove(0);
            parts
                .iter()
                .map(|&(o, l)| all[(o - lo) as usize..(o - lo + l) as usize].to_vec())
                .collect()
        } else {
            let mut v = Vec::with_capacity(parts.len());
            for &(o, l) in &parts {
                o.checked_add(l)
                    .filter(|&e| e <= so.leaves.len)
                    .ok_or(bad("0x09 shape leaf outside its section"))?;
                v.push(so.read(&[(so.leaves.offset + o, l)])?.remove(0));
            }
            v
        };
        let raw = decompress_bounded(so.internal_codec, &blobs[0], raw_len.min(so.leaves_max))?;
        if raw.len() as u64 != raw_len {
            return Err(bad("0x09 shape table length does not match its root"));
        }
        so.table = decode_table(&raw)?;
        for (li, blob) in blobs[1..].iter().enumerate() {
            let leaf = so.decode_map_leaf_blob(li, blob)?;
            lock(&so.map_leaf).insert(li, Arc::new(leaf));
        }
        if so.table.len() != so.root.n_shapes as usize {
            return Err(bad("0x09 shape table does not match its root"));
        }
        Ok(Some(so))
    }

    /// The unit root: counts and geometry.
    pub fn root(&self) -> &ShapeRoot {
        &self.root
    }

    /// The shape table; rank `r` is `shapes()[r - 1]`.
    pub fn shapes(&self) -> &[Shape] {
        &self.table
    }

    /// Stored byte length of the `shape` data section.
    pub fn data_len(&self) -> u64 {
        self.data.len
    }

    /// Stored bytes of each part of the section. Reads every tile leaf.
    pub fn layout_bytes(&self) -> Result<LayoutBytes, FileError> {
        let mut out = LayoutBytes {
            table: self.root.table.1,
            map_leaves: self.root.map_leaves.iter().map(|l| l.len).sum(),
            tile_leaves: self.root.tile_leaves.iter().map(|l| l.len).sum(),
            ..LayoutBytes::default()
        };
        for li in 0..self.root.tile_leaves.len() {
            for g in &self.load_tile_leaf(li)?.groups {
                match g {
                    Located::Shape { len, .. } => out.groups += len,
                    Located::Escape { fr, .. } => out.escape += fr.len as u64,
                }
            }
        }
        out.map = self
            .data
            .len
            .checked_sub(out.groups + out.escape)
            .ok_or(bad("0x09 shape groups overrun their section"))?;
        Ok(out)
    }

    fn read(&self, ranges: &[(u64, u64)]) -> Result<Vec<Vec<u8>>, FileError> {
        if ranges.is_empty() {
            return Ok(Vec::new());
        }
        let out = self.reader.as_reader().read_many(ranges)?;
        if out.len() != ranges.len() || out.iter().zip(ranges).any(|(b, r)| b.len() as u64 != r.1) {
            return Err(bad("0x09 shape read came back short"));
        }
        Ok(out)
    }

    /// A leaf (or the table) of `shape-leaves`, decompressed.
    fn leaf_raw(&self, off: u64, len: u64, max: u64) -> Result<Vec<u8>, FileError> {
        off.checked_add(len)
            .filter(|&e| e <= self.leaves.len)
            .ok_or(bad("0x09 shape leaf outside its section"))?;
        let b = self.read(&[(self.leaves.offset + off, len)])?;
        decompress_bounded(self.internal_codec, &b[0], max)
    }

    /// The absolute range `data_off..+len` of the data section, checked.
    fn in_data(&self, rel: u64, len: u64) -> Result<u64, FileError> {
        rel.checked_add(len)
            .filter(|&e| e <= self.data.len)
            .ok_or(bad("0x09 shape frame outside its section"))?;
        Ok(self.data.offset + rel)
    }

    fn decode_map_leaf_blob(&self, li: usize, stored: &[u8]) -> Result<Vec<Fr>, FileError> {
        let lr = self.root.map_leaves[li];
        let raw = decompress_bounded(self.internal_codec, stored, self.leaves_max)?;
        let lens = decode_map_leaf(&raw, lr.n as usize)?;
        let mut at = lr.data;
        let mut out = Vec::with_capacity(lens.len());
        for (len, z) in lens {
            let off = self.in_data(at, len as u64)?;
            out.push(Fr { off, len, z });
            at += len as u64;
        }
        Ok(out)
    }

    fn map_leaf(&self, li: usize) -> Result<Arc<Vec<Fr>>, FileError> {
        if let Some(l) = lock(&self.map_leaf).get(&li) {
            return Ok(l.clone());
        }
        let lr = self.root.map_leaves[li];
        lr.off
            .checked_add(lr.len)
            .filter(|&e| e <= self.leaves.len)
            .ok_or(bad("0x09 shape leaf outside its section"))?;
        let stored = self.read(&[(self.leaves.offset + lr.off, lr.len)])?;
        let out = Arc::new(self.decode_map_leaf_blob(li, &stored[0])?);
        lock(&self.map_leaf).insert(li, out.clone());
        Ok(out)
    }

    /// Ids in map block `b`.
    fn block_len(&self, b: u32) -> usize {
        let lo = b as u64 * self.root.block_ids as u64;
        (self.root.n_ids as u64 - lo).min(self.root.block_ids as u64) as usize
    }

    fn map_block(&self, b: u32, cache: bool) -> Result<Arc<MapBlock>, FileError> {
        if let Some(v) = lock(&self.map_block).get(&b) {
            return Ok(v.clone());
        }
        let li = self.map_first.partition_point(|&f| f <= b) - 1;
        let leaf = self.map_leaf(li)?;
        let fr = *leaf
            .get((b - self.map_first[li]) as usize)
            .ok_or(bad("0x09 shape map block outside its leaf"))?;
        let stored = self.read(&[(fr.off, fr.len as u64)])?;
        let v = self.decode_map(b, &stored[0], fr.z)?;
        if cache {
            lock(&self.map_block).insert(b, v.clone());
        }
        Ok(v)
    }

    fn decode_map(&self, b: u32, stored: &[u8], z: bool) -> Result<Arc<MapBlock>, FileError> {
        let raw = open_frame(self.block_codec, stored, z, self.data_max)?;
        let n = self.block_len(b);
        Ok(Arc::new(if self.root.layout == LAYOUT_RUNS {
            let (runs, idx) = decode_run_block(&raw, n, self.root.escape())?;
            for r in &runs {
                self.in_data(r.off, r.len)?;
            }
            MapBlock {
                vals: idx
                    .iter()
                    .map(|&i| if i == 0 { 0 } else { runs[i as usize - 1].rank })
                    .collect(),
                runs,
                idx,
            }
        } else {
            MapBlock {
                vals: decode_map_block(&raw, n, self.root.escape())?,
                runs: Vec::new(),
                idx: Vec::new(),
            }
        }))
    }

    /// Layout 2: the run pointer of subject `s` (`None`: no row).
    fn run_of(&self, s: u32) -> Result<Option<RunPtr>, FileError> {
        if s == 0 || s > self.root.n_ids {
            return Ok(None);
        }
        let block = self.map_block((s - 1) / self.root.block_ids, true)?;
        let i = *block
            .idx
            .get(((s - 1) % self.root.block_ids) as usize)
            .ok_or(bad("0x09 shape map block too short"))?;
        Ok((i > 0).then(|| block.runs[i as usize - 1]))
    }

    /// Where subject `s`'s rows are (one map block, cached).
    pub fn shape_of(&self, s: u32) -> Result<SubjectShape, FileError> {
        if s == 0 || s > self.root.n_ids {
            return Ok(SubjectShape::Absent);
        }
        let b = (s - 1) / self.root.block_ids;
        let block = self.map_block(b, true)?;
        let v = *block
            .vals
            .get(((s - 1) % self.root.block_ids) as usize)
            .ok_or(bad("0x09 shape map block too short"))?;
        Ok(match v {
            0 => SubjectShape::Absent,
            v if v == self.root.escape() => SubjectShape::Escape,
            v => SubjectShape::Shape(v),
        })
    }

    /// Smallest subject id `>= from_s` that has at least one default-graph row,
    /// from the map blocks alone.
    pub fn next_subject_at_or_after(&self, from_s: u32) -> Result<Option<u32>, FileError> {
        let start = from_s.max(1);
        if start > self.root.n_ids || self.root.block_ids == 0 {
            return Ok(None);
        }
        let mut b = (start - 1) / self.root.block_ids;
        let mut off = ((start - 1) % self.root.block_ids) as usize;
        while b < self.root.n_blocks {
            let blk = self.map_block(b, true)?;
            if let Some(pos) = blk
                .vals
                .get(off..)
                .and_then(|s| s.iter().position(|&v| v != 0))
            {
                return Ok(Some(b * self.root.block_ids + (off + pos) as u32 + 1));
            }
            b += 1;
            off = 0;
        }
        Ok(None)
    }

    /// The map value of every subject id (`[0]` unused), block by block,
    /// without caching: what `verify` walks.
    pub fn map_values(&self) -> Result<Vec<u32>, FileError> {
        let mut out = Vec::with_capacity(self.root.n_ids as usize + 1);
        out.push(0);
        for b in 0..self.root.n_blocks {
            out.extend_from_slice(&self.map_block(b, false)?.vals);
        }
        Ok(out)
    }

    fn load_tile_leaf(&self, li: usize) -> Result<LeafDir, FileError> {
        let lr = self.root.tile_leaves[li];
        let raw = self.leaf_raw(lr.off, lr.len, self.leaves_max)?;
        self.decode_tile_leaf_raw(li, &raw)
    }

    fn decode_tile_leaf_raw(&self, li: usize, raw: &[u8]) -> Result<LeafDir, FileError> {
        let lr = self.root.tile_leaves[li];
        let groups = decode_tile_leaf(raw, lr.n as usize, &self.table)?;
        let escape = self.root.escape();
        let mut keys: Vec<((u32, u32), usize, usize)> = Vec::new();
        let mut located = Vec::with_capacity(groups.len());
        let mut at = lr.data;
        for (gi, g) in groups.into_iter().enumerate() {
            let stored = g.stored();
            let off = self.in_data(at, stored)?;
            match g {
                GroupDir::Escape {
                    first_s,
                    last_s,
                    len,
                    z,
                } => {
                    keys.push(((escape, first_s), gi, 0));
                    located.push(Located::Escape {
                        fr: Fr { off, len, z },
                        first_s,
                        last_s,
                    });
                }
                GroupDir::Shape { tiles, frames } => {
                    if self.root.layout == LAYOUT_RUNS && tiles.len() != 1 {
                        return Err(bad("0x09 shape layout 2 group of more than one tile"));
                    }
                    for (ti, t) in tiles.iter().enumerate() {
                        keys.push(((t.runs[0].0, t.first_s), gi, ti));
                    }
                    let mut f = frames.into_iter();
                    let mut cur = off;
                    let mut next = || -> Result<Fr, FileError> {
                        let (len, z) = f.next().ok_or(bad("0x09 shape group: frames missing"))?;
                        let fr = Fr { off: cur, len, z };
                        cur += len as u64;
                        Ok(fr)
                    };
                    let mut blocks = Vec::new();
                    for (r, parts) in rank_blocks(&tiles) {
                        let shape = &self.table[r as usize - 1];
                        let mut s = Vec::with_capacity(parts.len());
                        for _ in &parts {
                            s.push(next()?);
                        }
                        let mut cols = Vec::with_capacity(shape.preds.len());
                        for &(_, multi) in &shape.preds {
                            let mut col = Vec::with_capacity(parts.len());
                            for _ in &parts {
                                let c = if multi { Some(next()?) } else { None };
                                col.push((c, next()?));
                            }
                            cols.push(col);
                        }
                        blocks.push(RankBlock {
                            rank: r,
                            parts: parts
                                .iter()
                                .map(|&(ti, ri)| (ti, tiles[ti].runs[ri].1))
                                .collect(),
                            s,
                            cols,
                        });
                    }
                    located.push(Located::Shape {
                        off,
                        len: stored,
                        blocks,
                    });
                }
            }
            at += stored;
        }
        if keys.windows(2).any(|w| w[1].0 < w[0].0) || keys.first().map(|k| k.0) != Some(lr.key) {
            return Err(bad("0x09 shape tile leaf: keys out of order"));
        }
        Ok(LeafDir {
            keys,
            groups: located,
        })
    }

    fn tile_leaf(&self, li: usize) -> Result<Arc<LeafDir>, FileError> {
        if let Some(l) = lock(&self.tile_leaf).get(&li) {
            return Ok(l.clone());
        }
        let l = Arc::new(self.load_tile_leaf(li)?);
        lock(&self.tile_leaf).insert(li, l.clone());
        Ok(l)
    }

    /// The tile holding key `(rank, s)`: its leaf and index in the leaf.
    fn locate(&self, key: (u32, u32)) -> Result<(Arc<LeafDir>, usize), FileError> {
        let li = self.root.tile_leaves.partition_point(|l| l.key <= key);
        if li == 0 {
            return Err(bad("0x09 shape map names a subject no tile holds"));
        }
        let leaf = self.tile_leaf(li - 1)?;
        let ki = leaf.keys.partition_point(|k| k.0 <= key);
        if ki == 0 {
            return Err(bad("0x09 shape map names a subject no tile holds"));
        }
        Ok((leaf, ki - 1))
    }

    /// Fetch `frs` in one batch, merging each frame into the range before it
    /// when they touch; each frame decoded.
    fn fetch(&self, frs: &[Fr]) -> Result<Vec<Vec<u8>>, FileError> {
        let mut ranges: Vec<(u64, u64)> = Vec::new();
        let mut at: Vec<(usize, usize)> = vec![(0, 0); frs.len()];
        let mut order: Vec<usize> = (0..frs.len()).collect();
        order.sort_by_key(|&i| (frs[i].off, frs[i].len));
        for &i in &order {
            let f = frs[i];
            let end = f
                .off
                .checked_add(f.len as u64)
                .ok_or(bad("0x09 shape frame outside its section"))?;
            let last = ranges.len().wrapping_sub(1);
            match ranges.last_mut() {
                Some(r) if f.off >= r.0 && end <= r.0 + r.1 => {
                    at[i] = (last, (f.off - r.0) as usize);
                }
                Some(r) if r.0 + r.1 == f.off => {
                    let a = usize::try_from(r.1).map_err(|_| bad("0x09 shape frame too large"))?;
                    r.1 += f.len as u64;
                    at[i] = (last, a);
                }
                _ => {
                    at[i] = (ranges.len(), 0);
                    ranges.push((f.off, f.len as u64));
                }
            }
        }
        let blobs = self.read(&ranges)?;
        let mut out = Vec::with_capacity(frs.len());
        for (f, &(ri, a)) in frs.iter().zip(&at) {
            let stored = blobs[ri]
                .get(a..a + f.len as usize)
                .ok_or(bad("0x09 shape frame outside its range"))?;
            out.push(self.open_stored(stored, f.z)?);
        }
        Ok(out)
    }

    /// One stored range for a lookup, through the session cache.
    fn read_hot(&self, at: u64, len: u64) -> Result<Arc<Vec<u8>>, FileError> {
        if let Some(b) = lock(&self.hot).1.get(&at).filter(|b| b.len() as u64 == len) {
            return Ok(b.clone());
        }
        let b = Arc::new(self.read(&[(at, len)])?.remove(0));
        self.keep_hot(at, &b);
        Ok(b)
    }

    fn keep_hot(&self, at: u64, b: &Arc<Vec<u8>>) {
        let mut h = lock(&self.hot);
        if h.0 + b.len() as u64 > LOOKUP_CACHE {
            h.0 = 0;
            h.1.clear();
        }
        h.0 += b.len() as u64;
        h.1.insert(at, b.clone());
    }

    /// [`fetch`](Self::fetch) for a lookup: frames already in the session
    /// cache are not read again.
    fn fetch_hot(&self, frs: &[Fr]) -> Result<Vec<Vec<u8>>, FileError> {
        let mut stored: Vec<Option<Arc<Vec<u8>>>> = {
            let h = lock(&self.hot);
            frs.iter()
                .map(|f| {
                    h.1.get(&f.off)
                        .filter(|b| b.len() == f.len as usize)
                        .cloned()
                })
                .collect()
        };
        let mut missing: Vec<Fr> = frs
            .iter()
            .zip(&stored)
            .filter(|(_, b)| b.is_none())
            .map(|(f, _)| *f)
            .collect();
        missing.sort_by_key(|f| f.off);
        missing.dedup_by_key(|f| f.off);
        if !missing.is_empty() {
            let mut ranges: Vec<(u64, u64)> = Vec::new();
            for f in &missing {
                match ranges.last_mut() {
                    Some(r) if r.0 + r.1 == f.off => r.1 += f.len as u64,
                    _ => ranges.push((f.off, f.len as u64)),
                }
            }
            let blobs = self.read(&ranges)?;
            for (&(o, _), b) in ranges.iter().zip(blobs) {
                let mut at = 0usize;
                for f in missing
                    .iter()
                    .filter(|f| f.off >= o && f.off < o + b.len() as u64)
                {
                    let piece = Arc::new(
                        b.get(at..at + f.len as usize)
                            .ok_or(bad("0x09 shape frame outside its range"))?
                            .to_vec(),
                    );
                    at += f.len as usize;
                    self.keep_hot(f.off, &piece);
                    for (g, slot) in frs.iter().zip(stored.iter_mut()) {
                        if g.off == f.off && slot.is_none() {
                            *slot = Some(piece.clone());
                        }
                    }
                }
            }
        }
        frs.iter()
            .zip(stored)
            .map(|(f, b)| {
                let b = b.ok_or(bad("0x09 shape frame missing from its read"))?;
                self.open_stored(&b, f.z)
            })
            .collect()
    }

    /// A frame's decoded bytes from what is stored for it (layout 2: the
    /// prefix, which must agree with the directory's `z`).
    fn open_stored(&self, stored: &[u8], z: bool) -> Result<Vec<u8>, FileError> {
        if self.root.layout == LAYOUT_RUNS {
            let (inner, pz) = split_prefixed(stored)?;
            if pz != z {
                return Err(bad("0x09 shape frame prefix disagrees with its directory"));
            }
            open_frame(self.block_codec, inner, z, self.data_max)
        } else {
            open_frame(self.block_codec, stored, z, self.data_max)
        }
    }

    /// Decode a part's subject column and the columns `js` from their raw frames
    /// (`raw`: `S`, then per column `[counts]`, values).
    fn decode_part(
        &self,
        shape: &Shape,
        count: u32,
        js: &[usize],
        raw: &[Vec<u8>],
    ) -> Result<PartCols, FileError> {
        let n = count as usize;
        let s = decode_col(&raw[0], n, None)?;
        if s.windows(2).any(|w| w[0] >= w[1]) {
            return Err(bad("0x09 shape subject column not ascending"));
        }
        let mut cols = Vec::with_capacity(js.len());
        let mut at = 1usize;
        for &j in js {
            if shape.preds[j].1 {
                let counts: Vec<u32> = decode_col(&raw[at], n, None)?
                    .into_iter()
                    .map(|c| c.checked_add(2))
                    .collect::<Option<_>>()
                    .ok_or(bad("0x09 shape count out of range"))?;
                let total: u64 = counts.iter().map(|&c| c as u64).sum();
                if total > self.root.max_values {
                    return Err(bad("0x09 shape column holds too many values"));
                }
                let vals = decode_col(&raw[at + 1], total as usize, Some(&counts))?;
                let mut starts = Vec::with_capacity(n + 1);
                let mut acc = 0usize;
                starts.push(0);
                for &c in &counts {
                    acc += c as usize;
                    starts.push(acc);
                }
                cols.push((Some(starts), vals));
                at += 2;
            } else {
                cols.push((None, decode_col(&raw[at], n, None)?));
                at += 1;
            }
        }
        Ok(PartCols { s, cols })
    }

    /// The frames of part `pi` of `blk`: `S`, then the columns `js`.
    fn part_frames(blk: &RankBlock, pi: usize, js: &[usize]) -> Vec<Fr> {
        let mut frs = vec![blk.s[pi]];
        for &j in js {
            let (c, v) = blk.cols[j][pi];
            if let Some(c) = c {
                frs.push(c);
            }
            frs.push(v);
        }
        frs
    }

    /// The shape-region part holding `(r, s)`, its columns `js` decoded, and
    /// the subject's row in it.
    fn shape_part(&self, r: u32, s: u32, js: &[usize]) -> Result<(LookupPart, usize), FileError> {
        let (leaf, ki) = self.locate((r, s))?;
        let (_, gi, ti) = leaf.keys[ki];
        let Located::Shape { blocks, .. } = &leaf.groups[gi] else {
            return Err(bad(
                "0x09 shape map names a shape, the tile is an escape tile",
            ));
        };
        let blk = blocks
            .iter()
            .find(|b| b.rank == r)
            .ok_or(bad("0x09 shape map and tile directory disagree"))?;
        let pi = blk
            .parts
            .iter()
            .position(|p| p.0 == ti)
            .ok_or(bad("0x09 shape map and tile directory disagree"))?;
        let n = blk.parts[pi].1 as usize;
        // `S`, then each column: its frames and the key it is kept under.
        let mut specs: Vec<(Option<Fr>, Fr)> = Vec::with_capacity(js.len() + 1);
        specs.push((None, blk.s[pi]));
        specs.extend(js.iter().map(|&j| blk.cols[j][pi]));
        let key = |c: &(Option<Fr>, Fr)| c.0.map_or(c.1.off, |f| f.off);
        let mut cols: Vec<Option<Arc<Col>>> = {
            let d = lock(&self.decoded);
            specs.iter().map(|c| d.1.get(&key(c)).cloned()).collect()
        };
        let frs: Vec<Fr> = specs
            .iter()
            .zip(&cols)
            .filter(|(_, have)| have.is_none())
            .flat_map(|(c, _)| c.0.into_iter().chain([c.1]))
            .collect();
        if !frs.is_empty() {
            let mut raw = self.fetch_hot(&frs)?.into_iter();
            let mut next = || {
                raw.next()
                    .ok_or(bad("0x09 shape frame missing from its read"))
            };
            for (k, slot) in cols.iter_mut().enumerate() {
                if slot.is_some() {
                    continue;
                }
                let col = if specs[k].0.is_some() {
                    self.decode_multi(&next()?, &next()?, n)?
                } else {
                    Col {
                        starts: None,
                        vals: decode_col(&next()?, n, None)?,
                    }
                };
                if k == 0 && col.vals.windows(2).any(|w| w[0] >= w[1]) {
                    return Err(bad("0x09 shape subject column not ascending"));
                }
                let col = Arc::new(col);
                let mut d = lock(&self.decoded);
                if d.0 + col.bytes() > DECODED_CACHE {
                    d.0 = 0;
                    d.1.clear();
                }
                d.0 += col.bytes();
                d.1.insert(key(&specs[k]), col.clone());
                *slot = Some(col);
            }
        }
        let mut cols: Vec<Arc<Col>> = cols.into_iter().flatten().collect();
        let i = cols
            .remove(0)
            .vals
            .binary_search(&s)
            .map_err(|_| bad("0x09 shape map and subject column disagree"))?;
        Ok((LookupPart(cols), i))
    }

    /// A multi column: the counts frame (stored less two) and the values.
    fn decode_multi(&self, counts: &[u8], vals: &[u8], n: usize) -> Result<Col, FileError> {
        let counts: Vec<u32> = decode_col(counts, n, None)?
            .into_iter()
            .map(|c| c.checked_add(2))
            .collect::<Option<_>>()
            .ok_or(bad("0x09 shape count out of range"))?;
        let total: u64 = counts.iter().map(|&c| c as u64).sum();
        if total > self.root.max_values {
            return Err(bad("0x09 shape column holds too many values"));
        }
        let vals = decode_col(vals, total as usize, Some(&counts))?;
        let mut starts = Vec::with_capacity(n + 1);
        let mut acc = 0usize;
        starts.push(0);
        for &c in &counts {
            acc += c as usize;
            starts.push(acc);
        }
        Ok(Col {
            starts: Some(starts),
            vals,
        })
    }

    /// Read what the lookups `want` (a subject and its predicate, `None` for
    /// all of them) will ask for, so each then runs without a round trip: the
    /// map blocks in one batch, the tile leaves in one, the frames in one. `also`
    /// names predicates the same subjects are looked up under next. At most
    /// `cap` stored bytes of frames; a lookup past them reads its own.
    pub fn prefetch(
        &self,
        want: &[(u32, Option<u32>)],
        also: &[u32],
        cap: u64,
    ) -> Result<(), FileError> {
        if self.root.layout == LAYOUT_RUNS {
            return Ok(());
        }
        let blocks: std::collections::BTreeSet<u32> = {
            let have = lock(&self.map_block);
            want.iter()
                .filter(|w| w.0 > 0 && w.0 <= self.root.n_ids)
                .map(|w| (w.0 - 1) / self.root.block_ids)
                .filter(|b| !have.contains_key(b))
                .collect()
        };
        if !blocks.is_empty() {
            let mut frs = Vec::with_capacity(blocks.len());
            for &b in &blocks {
                let li = self.map_first.partition_point(|&f| f <= b) - 1;
                frs.push(
                    *self
                        .map_leaf(li)?
                        .get((b - self.map_first[li]) as usize)
                        .ok_or(bad("0x09 shape map block outside its leaf"))?,
                );
            }
            let ranges: Vec<(u64, u64)> = frs.iter().map(|f| (f.off, f.len as u64)).collect();
            let blobs = self.read(&ranges)?;
            for ((&b, f), blob) in blocks.iter().zip(&frs).zip(&blobs) {
                let v = self.decode_map(b, blob, f.z)?;
                lock(&self.map_block).insert(b, v);
            }
        }
        let mut keys: Vec<((u32, u32), Option<u32>)> = Vec::with_capacity(want.len());
        for &(s, p) in want {
            match self.shape_of(s)? {
                SubjectShape::Absent => {}
                SubjectShape::Escape => keys.push(((self.root.escape(), s), p)),
                SubjectShape::Shape(r) => {
                    let sh = &self.table[r as usize - 1];
                    if p.is_none_or(|p| sh.column_of(p).is_some()) {
                        keys.push(((r, s), p));
                    }
                }
            }
        }
        let mut lis: Vec<usize> = keys
            .iter()
            .filter_map(|(k, _)| {
                self.root
                    .tile_leaves
                    .partition_point(|l| l.key <= *k)
                    .checked_sub(1)
            })
            .collect();
        lis.sort_unstable();
        lis.dedup();
        self.tile_leaves(&lis)?;
        let mut frs: Vec<Fr> = Vec::new();
        let mut seen: std::collections::HashSet<(u64, Option<u32>)> = Default::default();
        for &((r, s), p) in &keys {
            if r == self.root.escape() {
                frs.extend(self.escape_frames(s)?);
                continue;
            }
            let (leaf, ki) = self.locate((r, s))?;
            let (_, gi, ti) = leaf.keys[ki];
            let Located::Shape { blocks, .. } = &leaf.groups[gi] else {
                continue; // the lookup reports it
            };
            let Some(blk) = blocks.iter().find(|b| b.rank == r) else {
                continue;
            };
            let Some(pi) = blk.parts.iter().position(|q| q.0 == ti) else {
                continue;
            };
            if !seen.insert((blk.s[pi].off, p)) {
                continue;
            }
            let sh = &self.table[r as usize - 1];
            let js: Vec<usize> = match p {
                None => (0..sh.preds.len()).collect(),
                Some(p) => [p]
                    .iter()
                    .chain(also)
                    .filter_map(|&p| sh.column_of(p))
                    .collect(),
            };
            frs.extend(Self::part_frames(blk, pi, &js));
        }
        self.warm(frs, cap)
    }

    /// Read `frs` into the session cache in one batch, those not held already
    /// (as stored or decoded), up to `cap` bytes.
    fn warm(&self, mut frs: Vec<Fr>, cap: u64) -> Result<(), FileError> {
        frs.sort_by_key(|f| f.off);
        frs.dedup_by_key(|f| f.off);
        {
            let h = lock(&self.hot);
            let d = lock(&self.decoded);
            frs.retain(|f| !h.1.contains_key(&f.off) && !d.1.contains_key(&f.off));
        }
        let mut total = 0u64;
        frs.retain(|f| {
            let fits = total + f.len as u64 <= cap;
            if fits {
                total += f.len as u64;
            }
            fits
        });
        if frs.is_empty() {
            return Ok(());
        }
        let mut ranges: Vec<(u64, u64)> = Vec::new();
        for f in &frs {
            match ranges.last_mut() {
                Some(r) if r.0 + r.1 == f.off => r.1 += f.len as u64,
                _ => ranges.push((f.off, f.len as u64)),
            }
        }
        let blobs = self.read(&ranges)?;
        {
            // Room for the batch as a whole: making it frame by frame could
            // drop the batch's own first frames.
            let mut h = lock(&self.hot);
            if h.0 + total > LOOKUP_CACHE {
                h.0 = 0;
                h.1.clear();
            }
        }
        let mut at = frs.iter().peekable();
        for (&(off, len), blob) in ranges.iter().zip(&blobs) {
            while let Some(f) = at.next_if(|f| f.off < off + len) {
                let a = (f.off - off) as usize;
                let piece = blob
                    .get(a..a + f.len as usize)
                    .ok_or(bad("0x09 shape frame outside its range"))?;
                self.keep_hot(f.off, &Arc::new(piece.to_vec()));
            }
        }
        Ok(())
    }

    /// The escape tiles holding subject `s`, its rows.
    fn escape_rows(&self, s: u32) -> Result<Vec<Row>, FileError> {
        let mut out = Vec::new();
        for raw in self.fetch_hot(&self.escape_frames(s)?)? {
            out.extend(decode_rows(&raw)?.into_iter().filter(|r| r.0 == s));
        }
        if out.is_empty() {
            return Err(bad(
                "0x09 shape map names an escaped subject no escape tile holds",
            ));
        }
        Ok(out)
    }

    /// The escape tiles subject `s` is in.
    fn escape_frames(&self, s: u32) -> Result<Vec<Fr>, FileError> {
        let escape = self.root.escape();
        let (leaf, ki) = self.locate((escape, s))?;
        let mut frs = Vec::new();
        let mut k = ki + 1;
        while k > 0 {
            k -= 1;
            let (key, gi, _) = leaf.keys[k];
            match &leaf.groups[gi] {
                Located::Escape {
                    fr,
                    first_s,
                    last_s,
                } if key.0 == escape => {
                    if *last_s < s {
                        break;
                    }
                    if *first_s <= s {
                        frs.push(*fr);
                    }
                }
                _ => break,
            }
        }
        frs.reverse();
        Ok(frs)
    }

    /// Layout 2: the rows of escaped subject `s` from the escape tiles its
    /// pointer names.
    fn escape_run_rows(&self, s: u32, ptr: RunPtr) -> Result<Vec<Row>, FileError> {
        let at = self.in_data(ptr.off, ptr.len)?;
        let blob = self.read_hot(at, ptr.len)?;
        let mut c = Cur::new(&blob);
        let mut out = Vec::new();
        while !c.done() {
            let (stored, z) = next_prefixed(&mut c)?;
            let raw = open_frame(self.block_codec, stored, z, self.data_max)?;
            out.extend(decode_rows(&raw)?.into_iter().filter(|r| r.0 == s));
        }
        if out.is_empty() {
            return Err(bad(
                "0x09 shape map names an escaped subject no escape tile holds",
            ));
        }
        Ok(out)
    }

    /// Layout 2: the run `ptr` (one range), its columns `js` decoded, and the
    /// row of subject `s` in it.
    fn run_part(&self, ptr: RunPtr, s: u32, js: &[usize]) -> Result<(PartCols, usize), FileError> {
        let shape = &self.table[ptr.rank as usize - 1];
        let at = self.in_data(ptr.off, ptr.len)?;
        let blob = self.read_hot(at, ptr.len)?;
        let mut c = Cur::new(&blob);
        let mut frames = Vec::with_capacity(shape.frames());
        for _ in 0..shape.frames() {
            frames.push(next_prefixed(&mut c)?);
        }
        if !c.done() {
            return Err(bad("0x09 shape run longer than its frames"));
        }
        let mut starts = Vec::with_capacity(shape.preds.len());
        let mut k = 1usize;
        for &(_, m) in &shape.preds {
            starts.push(k);
            k += 1 + m as usize;
        }
        let mut raw = vec![open_frame(
            self.block_codec,
            frames[0].0,
            frames[0].1,
            self.data_max,
        )?];
        for &j in js {
            let w = 1 + shape.preds[j].1 as usize;
            for f in &frames[starts[j]..starts[j] + w] {
                raw.push(open_frame(self.block_codec, f.0, f.1, self.data_max)?);
            }
        }
        let part = self.decode_part(shape, ptr.count, js, &raw)?;
        let i = part
            .s
            .binary_search(&s)
            .map_err(|_| bad("0x09 shape map and subject column disagree"))?;
        Ok((part, i))
    }

    /// Layout 2: the pointer the directory gives subject `s` of map value
    /// `rank`: its run, or the escape tiles holding its rows.
    fn expected_ptr(&self, rank: u32, s: u32) -> Result<RunPtr, FileError> {
        let rel = |off: u64| off - self.data.offset;
        let escape = self.root.escape();
        let (leaf, ki) = self.locate((rank, s))?;
        if rank == escape {
            let mut frs = Vec::new();
            let mut k = ki + 1;
            while k > 0 {
                k -= 1;
                let (key, gi, _) = leaf.keys[k];
                match &leaf.groups[gi] {
                    Located::Escape {
                        fr,
                        first_s,
                        last_s,
                    } if key.0 == escape && *last_s >= s => {
                        if *first_s <= s {
                            frs.push(*fr);
                        }
                    }
                    _ => break,
                }
            }
            let (first, last) = match (frs.last(), frs.first()) {
                (Some(a), Some(b)) => (*a, *b),
                _ => return Err(bad("0x09 shape escaped subject in no escape tile")),
            };
            return Ok(RunPtr {
                rank,
                off: rel(first.off),
                len: last.off + last.len as u64 - first.off,
                count: 0,
            });
        }
        let (_, gi, _) = leaf.keys[ki];
        let Located::Shape { blocks, .. } = &leaf.groups[gi] else {
            return Err(bad("0x09 shape subject's tile is an escape tile"));
        };
        let blk = blocks
            .iter()
            .find(|b| b.rank == rank)
            .ok_or(bad("0x09 shape subject's tile has no run of its shape"))?;
        let last = blk.cols.last().map_or(blk.s[0], |c| c[0].1);
        Ok(RunPtr {
            rank,
            off: rel(blk.s[0].off),
            len: last.off + last.len as u64 - blk.s[0].off,
            count: blk.parts[0].1,
        })
    }

    /// Layout 2 (`verify`): every subject's run pointer is the one the
    /// directory gives it. Problems, at most `max`.
    pub fn check_run_pointers(&self, max: usize) -> Result<Vec<String>, FileError> {
        let mut out = Vec::new();
        if self.root.layout != LAYOUT_RUNS {
            return Ok(out);
        }
        for b in 0..self.root.n_blocks {
            let block = self.map_block(b, false)?;
            for (i, &v) in block.idx.iter().enumerate() {
                if v == 0 {
                    continue;
                }
                let s = b * self.root.block_ids + i as u32 + 1;
                let got = block.runs[v as usize - 1];
                match self.expected_ptr(got.rank, s) {
                    Ok(want) if want == got => {}
                    Ok(want) => out.push(format!(
                        "subject {s}: the map points at {got:?}, the directory gives {want:?}"
                    )),
                    Err(e) => out.push(format!("subject {s}: {e}")),
                }
                if out.len() >= max {
                    return Ok(out);
                }
            }
        }
        Ok(out)
    }

    /// Every `(p, o)` of subject `s` in the default graph, sorted.
    pub fn subject(&self, s: u32) -> Result<Vec<(u32, u32)>, FileError> {
        if self.root.layout == LAYOUT_RUNS {
            let Some(ptr) = self.run_of(s)? else {
                return Ok(Vec::new());
            };
            if ptr.rank == self.root.escape() {
                return Ok(self
                    .escape_run_rows(s, ptr)?
                    .into_iter()
                    .map(|(_, p, o)| (p, o))
                    .collect());
            }
            let shape = &self.table[ptr.rank as usize - 1];
            let js: Vec<usize> = (0..shape.preds.len()).collect();
            let (part, i) = self.run_part(ptr, s, &js)?;
            let mut out = Vec::new();
            for (c, &(p, _)) in shape.preds.iter().enumerate() {
                out.extend(part.objects(c, i)?.iter().map(|&o| (p, o)));
            }
            return Ok(out);
        }
        match self.shape_of(s)? {
            SubjectShape::Absent => Ok(Vec::new()),
            SubjectShape::Escape => Ok(self
                .escape_rows(s)?
                .into_iter()
                .map(|(_, p, o)| (p, o))
                .collect()),
            SubjectShape::Shape(r) => {
                let shape = &self.table[r as usize - 1];
                let js: Vec<usize> = (0..shape.preds.len()).collect();
                let (part, i) = self.shape_part(r, s, &js)?;
                let mut out = Vec::new();
                for (c, &(p, _)) in shape.preds.iter().enumerate() {
                    out.extend(part.objects(c, i)?.iter().map(|&o| (p, o)));
                }
                Ok(out)
            }
        }
    }

    /// The objects of `(s, p)` in the default graph, ascending.
    pub fn objects(&self, s: u32, p: u32) -> Result<Vec<u32>, FileError> {
        if self.root.layout == LAYOUT_RUNS {
            let Some(ptr) = self.run_of(s)? else {
                return Ok(Vec::new());
            };
            if ptr.rank == self.root.escape() {
                return Ok(self
                    .escape_run_rows(s, ptr)?
                    .into_iter()
                    .filter(|r| r.1 == p)
                    .map(|r| r.2)
                    .collect());
            }
            let Some(j) = self.table[ptr.rank as usize - 1].column_of(p) else {
                return Ok(Vec::new());
            };
            let (part, i) = self.run_part(ptr, s, &[j])?;
            return Ok(part.objects(0, i)?.to_vec());
        }
        match self.shape_of(s)? {
            SubjectShape::Absent => Ok(Vec::new()),
            SubjectShape::Escape => Ok(self
                .escape_rows(s)?
                .into_iter()
                .filter(|r| r.1 == p)
                .map(|r| r.2)
                .collect()),
            SubjectShape::Shape(r) => {
                let Some(j) = self.table[r as usize - 1].column_of(p) else {
                    return Ok(Vec::new());
                };
                let (part, i) = self.shape_part(r, s, &[j])?;
                Ok(part.objects(0, i)?.to_vec())
            }
        }
    }

    /// Is `(s, p, o)` in the default graph?
    pub fn contains(&self, s: u32, p: u32, o: u32) -> Result<bool, FileError> {
        Ok(self.objects(s, p)?.binary_search(&o).is_ok())
    }

    /// Every row of a group, as `(rank or escape value, (s, p, o))`, in
    /// `(rank, s, p, o)` order.
    fn group_rows(&self, g: &Located) -> Result<Vec<(u32, Row)>, FileError> {
        match g {
            Located::Escape { fr, .. } => {
                let raw = self.fetch(std::slice::from_ref(fr))?;
                let escape = self.root.escape();
                Ok(decode_rows(&raw[0])?
                    .into_iter()
                    .map(|r| (escape, r))
                    .collect())
            }
            Located::Shape { off, len, blocks } => {
                let bytes = self.read(&[(*off, *len)])?;
                let bytes = &bytes[0];
                let frame = |f: &Fr| -> Result<Vec<u8>, FileError> {
                    let a = (f.off - off) as usize;
                    let stored = bytes
                        .get(a..a + f.len as usize)
                        .ok_or(bad("0x09 shape frame outside its group"))?;
                    self.open_stored(stored, f.z)
                };
                let mut out = Vec::new();
                for blk in blocks {
                    let shape = &self.table[blk.rank as usize - 1];
                    let js: Vec<usize> = (0..shape.preds.len()).collect();
                    for (pi, &(_, count)) in blk.parts.iter().enumerate() {
                        let raw: Vec<Vec<u8>> = Self::part_frames(blk, pi, &js)
                            .iter()
                            .map(frame)
                            .collect::<Result<_, _>>()?;
                        let part = self.decode_part(shape, count, &js, &raw)?;
                        for (i, &s) in part.s.iter().enumerate() {
                            for (c, &(p, _)) in shape.preds.iter().enumerate() {
                                for &o in part.objects(c, i)? {
                                    out.push((blk.rank, (s, p, o)));
                                }
                            }
                        }
                    }
                }
                Ok(out)
            }
        }
    }

    /// Every default-graph row in `(shape, s, p, o)` order, as `(rank, row)`
    /// (escaped rows last, under `root().escape()`). Reads one range per
    /// group or escape tile, a leaf at a time.
    pub fn scan(&self) -> ShapeScan<'_, 'r, R> {
        ShapeScan {
            so: self,
            leaf: 0,
            group: 0,
            cur: None,
            buf: Vec::new().into_iter(),
            done: false,
        }
    }

    /// The `(s, o)` rows of predicate `p` among the subjects of shape `rank`,
    /// in `(s, o)` order (escaped subjects are not in any shape). Per group
    /// holding the shape: two ranges, its `S` frames and the column's frames.
    pub fn column(&self, rank: u32, p: u32) -> ColumnScan<'_, 'r, R> {
        let j = rank
            .checked_sub(1)
            .and_then(|i| self.table.get(i as usize))
            .and_then(|s| s.column_of(p));
        let leaf = self
            .root
            .tile_leaves
            .partition_point(|l| l.key < (rank, 0))
            .saturating_sub(1);
        ColumnScan {
            so: self,
            rank,
            j,
            leaf,
            group: 0,
            cur: None,
            buf: Vec::new().into_iter(),
            done: j.is_none(),
        }
    }
}

impl SharedShapeOrder {
    /// Open an owned [`SharedShapeOrder`] backed by `v.reader` (session-cached
    /// inside [`crate::index::GraphIndex`]).
    pub fn from_file_shared(v: &V06File) -> Result<Option<Arc<Self>>, FileError> {
        Self::open_inner(ReaderRef::Shared(v.reader.clone()), &v.h, &v.root)
            .map(|o| o.map(Arc::new))
    }
}

// ---------------------------------------------------------------------------
// Batched scans: stars, one predicate, everything
// ---------------------------------------------------------------------------

/// One run of a shape (its subjects in one tile), with the columns a
/// [`StarScan`] asked for.
pub struct Part {
    /// Shape rank.
    pub rank: u32,
    cols: PartCols,
}

impl Part {
    /// Subject ids, ascending.
    pub fn subjects(&self) -> &[u32] {
        &self.cols.s
    }

    /// Objects of subject row `i` in the `c`-th column asked for, ascending.
    pub fn objects(&self, c: usize, i: usize) -> Result<&[u32], FileError> {
        self.cols.objects(c, i)
    }
}

/// What a [`StarScan`] yields, in `(shape, subject)` order.
pub enum StarItem {
    /// A run of a shape holding every predicate asked for.
    Part(Part),
    /// Every row of one escape tile (the caller filters); a subject's rows
    /// can continue in the next escape tile.
    Escape(Vec<Row>),
}

/// One unit of a scan plan.
enum Unit {
    Run {
        rank: u32,
        count: u32,
        js: Arc<Vec<usize>>,
        frs: Vec<Fr>,
    },
    Escape(Fr),
}

impl Unit {
    fn bytes(&self) -> u64 {
        match self {
            Unit::Run { frs, .. } => frs.iter().map(|f| f.len as u64).sum(),
            Unit::Escape(f) => f.len as u64,
        }
    }
}

impl<'r, R: AsRangeReader + ?Sized> ShapeOrder<'r, R> {
    /// The shapes holding every predicate of `preds`, with the column of each
    /// (in `preds` order). Empty `preds`: every shape, every column.
    pub fn shapes_with(&self, preds: &[u32]) -> Vec<(u32, Vec<usize>)> {
        self.table
            .iter()
            .enumerate()
            .filter_map(|(i, sh)| {
                let js: Option<Vec<usize>> = if preds.is_empty() {
                    Some((0..sh.preds.len()).collect())
                } else {
                    preds.iter().map(|&p| sh.column_of(p)).collect()
                };
                js.map(|js| (i as u32 + 1, js))
            })
            .collect()
    }

    /// Decode tile leaves `lis` (one batch for those not cached yet).
    fn tile_leaves(&self, lis: &[usize]) -> Result<Vec<Arc<LeafDir>>, FileError> {
        let missing: Vec<usize> = {
            let c = lock(&self.tile_leaf);
            lis.iter()
                .copied()
                .filter(|li| !c.contains_key(li))
                .collect()
        };
        if !missing.is_empty() {
            let mut ranges = Vec::with_capacity(missing.len());
            for &li in &missing {
                let lr = self.root.tile_leaves[li];
                lr.off
                    .checked_add(lr.len)
                    .filter(|&e| e <= self.leaves.len)
                    .ok_or(bad("0x09 shape leaf outside its section"))?;
                ranges.push((self.leaves.offset + lr.off, lr.len));
            }
            let blobs = self.read(&ranges)?;
            for (&li, blob) in missing.iter().zip(&blobs) {
                let raw = decompress_bounded(self.internal_codec, blob, self.leaves_max)?;
                let l = Arc::new(self.decode_tile_leaf_raw(li, &raw)?);
                lock(&self.tile_leaf).insert(li, l);
            }
        }
        let c = lock(&self.tile_leaf);
        Ok(lis.iter().map(|li| c[li].clone()).collect())
    }

    /// Scan the runs of the shapes holding every predicate of `preds` (their
    /// `S` and those columns only) and every escape tile, in batches of
    /// ranges: the first [`STAR_FIRST_BATCH`] stored bytes, each next one
    /// twice the last, up to `batch` (a scan stopped early has read little).
    /// Empty `preds`: every column of every shape, the whole default graph.
    /// The tile leaves it needs are read in one batch first.
    pub fn star(&self, preds: &[u32], batch: u64) -> Result<StarScan<'_, 'r, R>, FileError> {
        let want: Vec<(u32, Arc<Vec<usize>>)> = self
            .shapes_with(preds)
            .into_iter()
            .map(|(r, js)| (r, Arc::new(js)))
            .collect();
        let escape = self.root.escape();
        let n = self.root.tile_leaves.len();
        let mut lis = Vec::new();
        for li in 0..n {
            let lo = self.root.tile_leaves[li].key.0;
            let hi = self
                .root
                .tile_leaves
                .get(li + 1)
                .map_or(escape, |l| l.key.0);
            let i = want.partition_point(|w| w.0 < lo);
            if hi == escape || want.get(i).is_some_and(|w| w.0 <= hi) {
                lis.push(li);
            }
        }
        let mut units = Vec::new();
        for leaf in self.tile_leaves(&lis)? {
            for g in &leaf.groups {
                match g {
                    Located::Escape { fr, .. } => units.push(Unit::Escape(*fr)),
                    Located::Shape { blocks, .. } => {
                        for blk in blocks {
                            let Ok(w) = want.binary_search_by_key(&blk.rank, |w| w.0) else {
                                continue;
                            };
                            let js = &want[w].1;
                            for (pi, &(_, count)) in blk.parts.iter().enumerate() {
                                units.push(Unit::Run {
                                    rank: blk.rank,
                                    count,
                                    js: js.clone(),
                                    frs: Self::part_frames(blk, pi, js),
                                });
                            }
                        }
                    }
                }
            }
        }
        Ok(StarScan {
            so: self,
            units: units.into_iter(),
            now: STAR_FIRST_BATCH.min(batch.max(1)),
            batch: batch.max(1),
            buf: Vec::new().into_iter(),
            done: false,
        })
    }

    fn run_batch(&self, units: Vec<Unit>) -> Result<Vec<StarItem>, FileError> {
        let mut frs = Vec::new();
        for u in &units {
            match u {
                Unit::Run { frs: f, .. } => frs.extend_from_slice(f),
                Unit::Escape(f) => frs.push(*f),
            }
        }
        let raw = self.fetch(&frs)?;
        let mut at = 0usize;
        let mut out = Vec::with_capacity(units.len());
        for u in units {
            match u {
                Unit::Escape(_) => {
                    out.push(StarItem::Escape(decode_rows(&raw[at])?));
                    at += 1;
                }
                Unit::Run {
                    rank,
                    count,
                    js,
                    frs,
                } => {
                    let shape = &self.table[rank as usize - 1];
                    let cols = self.decode_part(shape, count, &js, &raw[at..at + frs.len()])?;
                    at += frs.len();
                    out.push(StarItem::Part(Part { rank, cols }));
                }
            }
        }
        Ok(out)
    }
}

/// [`ShapeOrder::star`]: runs and escape tiles in batches. An error ends it.
pub struct StarScan<'a, 'r, R: ?Sized = dyn RangeReader + 'r> {
    so: &'a ShapeOrder<'r, R>,
    units: std::vec::IntoIter<Unit>,
    now: u64,
    batch: u64,
    buf: std::vec::IntoIter<StarItem>,
    done: bool,
}

/// The first batch of a [`StarScan`], in stored bytes.
pub const STAR_FIRST_BATCH: u64 = 256 << 10;

impl<R: AsRangeReader + ?Sized> Iterator for StarScan<'_, '_, R> {
    type Item = Result<StarItem, FileError>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(x) = self.buf.next() {
                return Some(Ok(x));
            }
            if self.done {
                return None;
            }
            let mut take = Vec::new();
            let mut bytes = 0u64;
            while bytes < self.now {
                let Some(u) = self.units.next() else {
                    break;
                };
                bytes += u.bytes();
                take.push(u);
            }
            self.now = self.now.saturating_mul(2).min(self.batch);
            if take.is_empty() {
                self.done = true;
                return None;
            }
            match self.so.run_batch(take) {
                Ok(v) => self.buf = v.into_iter(),
                Err(e) => {
                    self.done = true;
                    return Some(Err(e));
                }
            }
        }
    }
}

fn decode_rows(raw: &[u8]) -> Result<Vec<Row>, FileError> {
    let blk = TripleBlock::parse(raw).map_err(|_| bad("0x09 shape escape tile does not decode"))?;
    let rows = blk.triples();
    if rows.len() as u64 != blk.zone().count as u64 {
        return Err(bad("0x09 shape escape tile does not decode"));
    }
    Ok(rows)
}

/// [`ShapeOrder::scan`]: rows group by group. An error ends it.
pub struct ShapeScan<'a, 'r, R: ?Sized = dyn RangeReader + 'r> {
    so: &'a ShapeOrder<'r, R>,
    leaf: usize,
    group: usize,
    cur: Option<Arc<LeafDir>>,
    buf: std::vec::IntoIter<(u32, Row)>,
    done: bool,
}

impl<R: AsRangeReader + ?Sized> ShapeScan<'_, '_, R> {
    fn fill(&mut self) -> Result<bool, FileError> {
        loop {
            if self.leaf >= self.so.root.tile_leaves.len() {
                return Ok(false);
            }
            let leaf = match &self.cur {
                Some(l) => l.clone(),
                None => {
                    let l = Arc::new(self.so.load_tile_leaf(self.leaf)?);
                    self.cur = Some(l.clone());
                    l
                }
            };
            if self.group >= leaf.groups.len() {
                self.leaf += 1;
                self.group = 0;
                self.cur = None;
                continue;
            }
            let rows = self.so.group_rows(&leaf.groups[self.group])?;
            self.group += 1;
            self.buf = rows.into_iter();
            return Ok(true);
        }
    }
}

impl<R: AsRangeReader + ?Sized> Iterator for ShapeScan<'_, '_, R> {
    type Item = Result<(u32, Row), FileError>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(x) = self.buf.next() {
                return Some(Ok(x));
            }
            if self.done {
                return None;
            }
            match self.fill() {
                Ok(true) => {}
                Ok(false) => {
                    self.done = true;
                    return None;
                }
                Err(e) => {
                    self.done = true;
                    return Some(Err(e));
                }
            }
        }
    }
}

/// [`ShapeOrder::column`]: `(s, o)` group by group. An error ends it.
pub struct ColumnScan<'a, 'r, R: ?Sized = dyn RangeReader + 'r> {
    so: &'a ShapeOrder<'r, R>,
    rank: u32,
    j: Option<usize>,
    leaf: usize,
    group: usize,
    cur: Option<Arc<LeafDir>>,
    buf: std::vec::IntoIter<(u32, u32)>,
    done: bool,
}

impl<R: AsRangeReader + ?Sized> ColumnScan<'_, '_, R> {
    /// The next group's rows; `Ok(false)` past the shape.
    fn fill(&mut self) -> Result<bool, FileError> {
        let so = self.so;
        let Some(j) = self.j else {
            return Ok(false);
        };
        loop {
            if self.leaf >= so.root.tile_leaves.len()
                || so.root.tile_leaves[self.leaf].key.0 > self.rank
            {
                return Ok(false);
            }
            let leaf = match &self.cur {
                Some(l) => l.clone(),
                None => {
                    let l = Arc::new(so.load_tile_leaf(self.leaf)?);
                    self.cur = Some(l.clone());
                    l
                }
            };
            if self.group >= leaf.groups.len() {
                self.leaf += 1;
                self.group = 0;
                self.cur = None;
                continue;
            }
            let gi = self.group;
            self.group += 1;
            let Located::Shape { blocks, .. } = &leaf.groups[gi] else {
                // Escape tiles come after every shape.
                return Ok(false);
            };
            let Some(blk) = blocks.iter().find(|b| b.rank == self.rank) else {
                if blocks.first().is_some_and(|b| b.rank > self.rank) {
                    return Ok(false);
                }
                continue;
            };
            let shape = &so.table[self.rank as usize - 1];
            // Two ranges: every part's S frame, then every part's column frames.
            let mut frs: Vec<Fr> = blk.s.clone();
            let n_s = frs.len();
            for &(c, v) in &blk.cols[j] {
                if let Some(c) = c {
                    frs.push(c);
                }
                frs.push(v);
            }
            let raw = so.fetch(&frs)?;
            let multi = shape.preds[j].1;
            let mut out = Vec::new();
            let mut at = n_s;
            for (pi, &(_, count)) in blk.parts.iter().enumerate() {
                let mut part_raw = vec![raw[pi].clone()];
                let w = if multi { 2 } else { 1 };
                part_raw.extend(raw[at..at + w].iter().cloned());
                at += w;
                let part = so.decode_part(shape, count, &[j], &part_raw)?;
                for (i, &s) in part.s.iter().enumerate() {
                    for &o in part.objects(0, i)? {
                        out.push((s, o));
                    }
                }
            }
            self.buf = out.into_iter();
            return Ok(true);
        }
    }
}

impl<R: AsRangeReader + ?Sized> Iterator for ColumnScan<'_, '_, R> {
    type Item = Result<(u32, u32), FileError>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(x) = self.buf.next() {
                return Some(Ok(x));
            }
            if self.done {
                return None;
            }
            match self.fill() {
                Ok(true) => {}
                Ok(false) => {
                    self.done = true;
                    return None;
                }
                Err(e) => {
                    self.done = true;
                    return Some(Err(e));
                }
            }
        }
    }
}
