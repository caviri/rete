//! Reading the shape order lazily: the table at open, then per query the map
//! block and tile leaf it needs (cached for the session) and only the frames
//! of the columns asked for. A failed or short read is an error, never an
//! empty answer.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use super::super::open::{section_bound, V06File};
use super::super::{kind, tag, Header06, Root06, F_SHAPES, VERSION_09};
use super::*;
use crate::file::{decompress_bounded, ByteRange};
use crate::reader::RangeReader;
use crate::triples::TripleBlock;

type Row = (u32, u32, u32);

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

/// The shape order of an open `0x09` file.
pub struct ShapeOrder<'r> {
    reader: &'r dyn RangeReader,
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
    map_block: Mutex<HashMap<u32, Arc<Vec<u32>>>>,
    tile_leaf: Mutex<HashMap<usize, Arc<LeafDir>>>,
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
        let flagged = h.flags & F_SHAPES != 0;
        let Some(unit) = root.unit(tag::SHAPE) else {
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
            root: sr,
        };
        let mut b = 0u32;
        for l in &so.root.map_leaves {
            so.map_first.push(b);
            b += l.n;
        }
        let (off, len, raw_len) = so.root.table;
        let raw = so.leaf_raw(off, len, raw_len.min(so.leaves_max))?;
        if raw.len() as u64 != raw_len {
            return Err(bad("0x09 shape table length does not match its root"));
        }
        so.table = decode_table(&raw)?;
        if so.table.len() != so.root.n_shapes as usize {
            return Err(bad("0x09 shape table does not match its root"));
        }
        Ok(Some(so))
    }

    /// [`open`](Self::open) over an open file.
    pub fn from_file(v: &'r V06File) -> Result<Option<Self>, FileError> {
        Self::open(&*v.reader, &v.h, &v.root)
    }

    /// The unit root: counts and geometry.
    pub fn root(&self) -> &ShapeRoot {
        &self.root
    }

    /// The shape table; rank `r` is `shapes()[r - 1]`.
    pub fn shapes(&self) -> &[Shape] {
        &self.table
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
        let out = self.reader.read_many(ranges)?;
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

    fn map_leaf(&self, li: usize) -> Result<Arc<Vec<Fr>>, FileError> {
        if let Some(l) = lock(&self.map_leaf).get(&li) {
            return Ok(l.clone());
        }
        let lr = self.root.map_leaves[li];
        let raw = self.leaf_raw(lr.off, lr.len, self.leaves_max)?;
        let lens = decode_map_leaf(&raw, lr.n as usize)?;
        let mut at = lr.data;
        let mut out = Vec::with_capacity(lens.len());
        for (len, z) in lens {
            let off = self.in_data(at, len as u64)?;
            out.push(Fr { off, len, z });
            at += len as u64;
        }
        let out = Arc::new(out);
        lock(&self.map_leaf).insert(li, out.clone());
        Ok(out)
    }

    /// Ids in map block `b`.
    fn block_len(&self, b: u32) -> usize {
        let lo = b as u64 * self.root.block_ids as u64;
        (self.root.n_ids as u64 - lo).min(self.root.block_ids as u64) as usize
    }

    fn map_block(&self, b: u32, cache: bool) -> Result<Arc<Vec<u32>>, FileError> {
        if let Some(v) = lock(&self.map_block).get(&b) {
            return Ok(v.clone());
        }
        let li = self.map_first.partition_point(|&f| f <= b) - 1;
        let leaf = self.map_leaf(li)?;
        let fr = *leaf
            .get((b - self.map_first[li]) as usize)
            .ok_or(bad("0x09 shape map block outside its leaf"))?;
        let stored = self.read(&[(fr.off, fr.len as u64)])?;
        let raw = open_frame(self.block_codec, &stored[0], fr.z, self.data_max)?;
        let v = Arc::new(decode_map_block(
            &raw,
            self.block_len(b),
            self.root.escape(),
        )?);
        if cache {
            lock(&self.map_block).insert(b, v.clone());
        }
        Ok(v)
    }

    /// Where subject `s`'s rows are (one map block, cached).
    pub fn shape_of(&self, s: u32) -> Result<SubjectShape, FileError> {
        if s == 0 || s > self.root.n_ids {
            return Ok(SubjectShape::Absent);
        }
        let b = (s - 1) / self.root.block_ids;
        let block = self.map_block(b, true)?;
        let v = *block
            .get(((s - 1) % self.root.block_ids) as usize)
            .ok_or(bad("0x09 shape map block too short"))?;
        Ok(match v {
            0 => SubjectShape::Absent,
            v if v == self.root.escape() => SubjectShape::Escape,
            v => SubjectShape::Shape(v),
        })
    }

    /// The map value of every subject id (`[0]` unused), block by block,
    /// without caching: what `verify` walks.
    pub fn map_values(&self) -> Result<Vec<u32>, FileError> {
        let mut out = Vec::with_capacity(self.root.n_ids as usize + 1);
        out.push(0);
        for b in 0..self.root.n_blocks {
            out.extend_from_slice(&self.map_block(b, false)?);
        }
        Ok(out)
    }

    fn load_tile_leaf(&self, li: usize) -> Result<LeafDir, FileError> {
        let lr = self.root.tile_leaves[li];
        let raw = self.leaf_raw(lr.off, lr.len, self.leaves_max)?;
        let groups = decode_tile_leaf(&raw, lr.n as usize, &self.table)?;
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
        // Per frame: its range and its offset in it.
        let mut at: Vec<(usize, usize)> = Vec::with_capacity(frs.len());
        for f in frs {
            match ranges.last_mut() {
                Some(r) if r.0.checked_add(r.1) == Some(f.off) => {
                    let a = usize::try_from(r.1).map_err(|_| bad("0x09 shape frame too large"))?;
                    r.1 += f.len as u64;
                    at.push((ranges.len() - 1, a));
                }
                _ => {
                    at.push((ranges.len(), 0));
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
            out.push(open_frame(self.block_codec, stored, f.z, self.data_max)?);
        }
        Ok(out)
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
    fn shape_part(&self, r: u32, s: u32, js: &[usize]) -> Result<(PartCols, usize), FileError> {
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
        let shape = &self.table[r as usize - 1];
        let raw = self.fetch(&Self::part_frames(blk, pi, js))?;
        let part = self.decode_part(shape, blk.parts[pi].1, js, &raw)?;
        let i = part
            .s
            .binary_search(&s)
            .map_err(|_| bad("0x09 shape map and subject column disagree"))?;
        Ok((part, i))
    }

    /// The escape tiles holding subject `s`, its rows.
    fn escape_rows(&self, s: u32) -> Result<Vec<Row>, FileError> {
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
        let mut out = Vec::new();
        for raw in self.fetch(&frs)? {
            out.extend(decode_rows(&raw)?.into_iter().filter(|r| r.0 == s));
        }
        if out.is_empty() {
            return Err(bad(
                "0x09 shape map names an escaped subject no escape tile holds",
            ));
        }
        Ok(out)
    }

    /// Every `(p, o)` of subject `s` in the default graph, sorted.
    pub fn subject(&self, s: u32) -> Result<Vec<(u32, u32)>, FileError> {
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
                    open_frame(self.block_codec, stored, f.z, self.data_max)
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
    pub fn scan(&self) -> ShapeScan<'_, 'r> {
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
    pub fn column(&self, rank: u32, p: u32) -> ColumnScan<'_, 'r> {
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

fn decode_rows(raw: &[u8]) -> Result<Vec<Row>, FileError> {
    let blk = TripleBlock::parse(raw).map_err(|_| bad("0x09 shape escape tile does not decode"))?;
    let rows = blk.triples();
    if rows.len() as u64 != blk.zone().count as u64 {
        return Err(bad("0x09 shape escape tile does not decode"));
    }
    Ok(rows)
}

/// [`ShapeOrder::scan`]: rows group by group. An error ends it.
pub struct ShapeScan<'a, 'r> {
    so: &'a ShapeOrder<'r>,
    leaf: usize,
    group: usize,
    cur: Option<Arc<LeafDir>>,
    buf: std::vec::IntoIter<(u32, Row)>,
    done: bool,
}

impl ShapeScan<'_, '_> {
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

impl Iterator for ShapeScan<'_, '_> {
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
pub struct ColumnScan<'a, 'r> {
    so: &'a ShapeOrder<'r>,
    rank: u32,
    j: Option<usize>,
    leaf: usize,
    group: usize,
    cur: Option<Arc<LeafDir>>,
    buf: std::vec::IntoIter<(u32, u32)>,
    done: bool,
}

impl ColumnScan<'_, '_> {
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

impl Iterator for ColumnScan<'_, '_> {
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
