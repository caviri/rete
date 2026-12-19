//! Writing the shape order: a derive pass of the `0x09` assembler.
//!
//! The default graph's SPO tiles are read through `input` (from in-RAM assembly
//! or from `extbuild`'s spilled SPO tiles), sorted when class-clustered, and
//! laid out into `shape-leaves` and `shape` (streamed into `spill_dir` when a
//! scratch directory is supplied). When `--permutations 2` (`POS + OSP`) is
//! requested (`omit_spo`), SPO is omitted from the returned `Parts` once
//! `ShapeOrder` has been derived.

use std::collections::HashMap;
use std::path::Path;

use super::super::cluster::{for_each_tile, RunTiler};
use super::super::neworders::{Extras, Sink};
use super::super::parts::{Parts, ShapePart};
use super::super::QUAD_SPOG;
use super::*;
use crate::file::{compress, ByteRange};
use crate::index::{GroupSizer, IndexPermutation, PermSet};
use crate::reader::RangeReader;
use crate::triples::TripleBlockBuilder;
use crate::write_opts::ShapeOpts;

type Row = (u32, u32, u32);

/// Does the assembler have a shape order to write for `parts` under `want`?
/// An input that already has one keeps it unless permutation pruning was asked
/// for on top of an existing shape file.
pub(crate) fn needed(parts: &Parts, want: Option<ShapeOpts>) -> bool {
    let Some(so) = want else {
        return false;
    };
    if parts.shape.is_none() {
        return true;
    }
    let omit_spo = so.omit_spo || parts.omit_spo;
    if omit_spo && parts.perm_mask != PermSet::POS_OSP.bits() {
        return true;
    }
    if so.drop_merge_perms
        && parts.perm_mask != PermSet::CORE.bits()
        && parts.perm_mask != PermSet::POS_OSP.bits()
    {
        return true;
    }
    false
}

/// The section, built: the unit root, the stored `shape-leaves`, the stored
/// `shape` data sink + length, and their largest blocks.
pub(crate) struct Built {
    pub unit: Vec<u8>,
    pub leaves: Vec<u8>,
    pub leaves_max: u64,
    pub data: Sink,
    pub data_len: u64,
    pub data_max: u64,
}

fn prune_perms(out: &mut Parts, opts: ShapeOpts) {
    let omit_spo = opts.omit_spo || out.omit_spo;
    out.omit_spo = false;
    if omit_spo {
        let keep = PermSet::POS_OSP;
        out.index.retain(|p| keep.contains_si(p.si));
        out.cluster.retain(|c| c.si == QUAD_SPOG);
        out.perm_mask = keep.bits();
    } else if opts.drop_merge_perms {
        let keep = PermSet::CORE;
        out.index.retain(|p| keep.contains_si(p.si));
        let spo_si = IndexPermutation::Spo.section_index();
        out.cluster.retain(|c| c.si == spo_si || c.si == QUAD_SPOG);
        out.perm_mask = keep.bits();
    }
}

/// Build the shape order of `parts` and lay its data out past the end of the
/// input: the returned parts carry it ([`Parts::shape`]) and prune redundant
/// permutations when requested (`omit_spo` / `drop_merge_perms`).
pub(crate) fn derive(
    parts: &Parts,
    input: &dyn RangeReader,
    opts: ShapeOpts,
    internal_codec: u8,
    spill_dir: Option<&Path>,
) -> Result<(Parts, Extras), FileError> {
    if parts.shape.is_some() {
        let mut out = parts.clone();
        prune_perms(&mut out, opts);
        return Ok((out, Extras::new(input.len())));
    }
    let b = build(parts, input, opts, internal_codec, spill_dir)?;
    let mut extras = Extras::new(input.len());
    let len = b.data_len;
    let start = if len > 0 { extras.push(len, b.data) } else { 0 };
    let mut out = parts.clone();
    out.shape = Some(ShapePart {
        unit: b.unit,
        leaves: b.leaves,
        leaves_max: b.leaves_max,
        data: ByteRange { offset: start, len },
        data_max: b.data_max,
    });
    prune_perms(&mut out, opts);
    Ok((out, extras))
}

#[cfg(feature = "parallel")]
fn par_map<T: Sync, R: Send>(v: &[T], f: impl Fn(&T) -> R + Sync + Send) -> Vec<R> {
    use rayon::prelude::*;
    v.par_iter().map(f).collect()
}
#[cfg(not(feature = "parallel"))]
fn par_map<T: Sync, R: Send>(v: &[T], f: impl Fn(&T) -> R + Sync + Send) -> Vec<R> {
    v.iter().map(f).collect()
}

#[cfg(feature = "parallel")]
fn sort_rows(v: &mut [Row]) {
    use rayon::prelude::*;
    v.par_sort_unstable();
}
#[cfg(not(feature = "parallel"))]
fn sort_rows(v: &mut [Row]) {
    v.sort_unstable();
}

/// One run of a shape tile, encoded.
struct RunOut {
    rank: u32,
    count: u32,
    s: Frame,
    /// Per predicate: counts (multi) and values.
    cols: Vec<(Option<Frame>, Frame)>,
}

/// One shape tile, encoded.
struct TileOut {
    first_s: u32,
    runs: Vec<RunOut>,
    /// The most values one of its frames holds.
    values_max: u64,
}

impl TileOut {
    fn stored(&self) -> u64 {
        self.runs
            .iter()
            .map(|r| {
                r.s.bytes.len() as u64
                    + r.cols
                        .iter()
                        .map(|(c, v)| {
                            c.as_ref().map_or(0, |c| c.bytes.len()) as u64 + v.bytes.len() as u64
                        })
                        .sum::<u64>()
            })
            .sum()
    }
}

/// The subjects of the default graph, in id order.
struct Subjects {
    /// Subject id.
    sid: Vec<u32>,
    /// First row of each subject; one more entry, the row count.
    start: Vec<usize>,
    /// Row-encoded size: the SPO tiler's measure of the subject's group,
    /// without the subject id's own delta (so `verify` can recompute it from
    /// any SPO or POS tile order).
    size: Vec<u64>,
    /// Index of the subject's key in `keys`.
    key: Vec<u32>,
    /// Every distinct key: `p << 1 | multi`, ascending.
    keys: Vec<Vec<u64>>,
}

fn subjects(rows: &[Row]) -> Subjects {
    let mut out = Subjects {
        sid: Vec::new(),
        start: Vec::new(),
        size: Vec::new(),
        key: Vec::new(),
        keys: Vec::new(),
    };
    let mut key_of: HashMap<Vec<u64>, u32> = HashMap::new();
    let mut key: Vec<u64> = Vec::new();
    let mut i = 0usize;
    while i < rows.len() {
        let s = rows[i].0;
        key.clear();
        let mut sizer = GroupSizer::start(s, s);
        let mut j = i;
        while j < rows.len() && rows[j].0 == s {
            let p = rows[j].1;
            let mut e = j;
            while e < rows.len() && rows[e].0 == s && rows[e].1 == p {
                sizer.push(p, rows[e].2);
                e += 1;
            }
            key.push(((p as u64) << 1) | u64::from(e - j > 1));
            j = e;
        }
        let k = match key_of.get(&key[..]) {
            Some(&k) => k,
            None => {
                let k = out.keys.len() as u32;
                key_of.insert(key.clone(), k);
                out.keys.push(key.clone());
                k
            }
        };
        out.sid.push(s);
        out.start.push(i);
        out.size.push(sizer.total() as u64);
        out.key.push(k);
        i = j;
    }
    out.start.push(rows.len());
    out
}

/// Cut the ranked subjects (`order`, in `(rank, s)` order) into tiles: the
/// row budget; never inside a subject; and where a new shape starts when the
/// tile is at least half full and the whole shape would not fit in what is
/// left.
fn cut_tiles(
    order: &[u32],
    rank: &[u32],
    size: &[u64],
    shape_total: &[u64],
    budget: u64,
) -> Vec<(usize, usize)> {
    let mut v = Vec::new();
    let (mut start, mut cur) = (0usize, 0u64);
    for k in 0..order.len() {
        let i = order[k] as usize;
        if k > start {
            let mut cut = cur + size[i] > budget;
            let r = rank[i];
            if !cut && r != rank[order[k - 1] as usize] {
                cut = cur * 2 >= budget && cur + shape_total[r as usize] > budget;
            }
            if cut {
                v.push((start, k));
                start = k;
                cur = 0;
            }
        }
        cur += size[i];
    }
    if start < order.len() {
        v.push((start, order.len()));
    }
    v
}

fn encode_shape_tile(
    codec: u8,
    rows: &[Row],
    subs: &Subjects,
    tile: &[u32],
    rank: &[u32],
    table: &[Shape],
) -> TileOut {
    let mut runs = Vec::new();
    let mut values_max = 0u64;
    let mut i = 0usize;
    while i < tile.len() {
        let r = rank[tile[i] as usize];
        let mut j = i;
        while j < tile.len() && rank[tile[j] as usize] == r {
            j += 1;
        }
        let run = &tile[i..j];
        let shape = &table[r as usize - 1];
        let k = shape.preds.len();
        let svals: Vec<u32> = run.iter().map(|&x| subs.sid[x as usize]).collect();
        let mut singles: Vec<Vec<u32>> = vec![Vec::new(); k];
        let mut counts: Vec<Vec<u32>> = vec![Vec::new(); k];
        let mut multis: Vec<Vec<u32>> = vec![Vec::new(); k];
        for &x in run {
            let (a, b) = (subs.start[x as usize], subs.start[x as usize + 1]);
            let (mut at, mut jj) = (a, 0usize);
            while at < b {
                let p = rows[at].1;
                let mut e = at;
                while e < b && rows[e].1 == p {
                    e += 1;
                }
                if shape.preds[jj].1 {
                    counts[jj].push((e - at - 2) as u32);
                    multis[jj].extend(rows[at..e].iter().map(|t| t.2));
                } else {
                    singles[jj].push(rows[at].2);
                }
                at = e;
                jj += 1;
            }
        }
        values_max = values_max.max(run.len() as u64);
        let mut cols = Vec::with_capacity(k);
        for jj in 0..k {
            if shape.preds[jj].1 {
                let real: Vec<u32> = counts[jj].iter().map(|c| c + 2).collect();
                values_max = values_max.max(multis[jj].len() as u64);
                cols.push((
                    Some(encode_col(codec, &counts[jj], None)),
                    encode_col(codec, &multis[jj], Some(&real)),
                ));
            } else {
                cols.push((None, encode_col(codec, &singles[jj], None)));
            }
        }
        runs.push(RunOut {
            rank: r,
            count: run.len() as u32,
            s: encode_col(codec, &svals, None),
            cols,
        });
        i = j;
    }
    TileOut {
        first_s: subs.sid[tile[0] as usize],
        runs,
        values_max,
    }
}

/// Do two consecutive tile-leaf entries share a subject (an escape subject
/// split across two escape tiles)? A leaf is never cut between them.
fn shares_subject(a: &GroupDir, b: &GroupDir) -> bool {
    matches!(
        (a, b),
        (GroupDir::Escape { last_s, .. }, GroupDir::Escape { first_s, .. }) if last_s == first_s
    )
}

fn frame_len(f: &Frame) -> Result<u32, FileError> {
    u32::try_from(f.bytes.len()).map_err(|_| bad("0x09 shape frame over 4 GiB"))
}

/// Build the section from the SPO tiles of `parts` (read through `input`).
pub(crate) fn build(
    parts: &Parts,
    input: &dyn RangeReader,
    opts: ShapeOpts,
    internal_codec: u8,
    spill_dir: Option<&Path>,
) -> Result<Built, FileError> {
    let codec = parts.block_codec;
    let n_ids = u32::try_from(
        parts.dict[0]
            .term_count
            .saturating_add(parts.dict[1].term_count),
    )
    .map_err(|_| bad("0x09 shape order: more subject ids than u32"))?;
    let spo_si = IndexPermutation::Spo.section_index();
    let mut rows: Vec<Row> = Vec::new();
    let mut spo_bytes = 0u64;
    match parts.index.iter().find(|p| p.si == spo_si) {
        Some(ps) => {
            spo_bytes = ps.tiles.iter().map(|(t, _)| t.clen).sum();
            for_each_tile(codec, input, &ps.tiles, &mut |r| {
                rows.extend(r);
                Ok(())
            })?;
        }
        None => {
            if parts.index.iter().any(|p| !p.tiles.is_empty()) {
                return Err(bad(
                    "the shape order is built from SPO, which this file does not store",
                ));
            }
        }
    }
    if parts.cluster.iter().any(|c| c.si == spo_si) || rows.windows(2).any(|w| w[0] > w[1]) {
        sort_rows(&mut rows);
    }
    if rows.windows(2).any(|w| w[0] >= w[1]) {
        return Err(bad("0x09 shape order: the SPO rows are not distinct"));
    }
    if rows.last().is_some_and(|r| r.0 > n_ids) || rows.first().is_some_and(|r| r.0 == 0) {
        return Err(bad(
            "0x09 shape order: an SPO subject id is outside the subject sections",
        ));
    }
    let budget = opts.tile_budget.max(1) as u64;
    let subs = subjects(&rows);
    let n_subj = subs.sid.len();

    // The table: shapes by subject count (oversize subjects are escaped and
    // do not count), `min_uses` the smallest of 2, 4, 8 whose table stays
    // within 0.5% of the SPO tile bytes.
    let mut cnt = vec![0u64; subs.keys.len()];
    for x in 0..n_subj {
        if subs.size[x] <= budget {
            cnt[subs.key[x] as usize] += 1;
        }
    }
    let mut cand: Vec<usize> = (0..subs.keys.len()).filter(|&t| cnt[t] >= 2).collect();
    cand.sort_by(|&a, &b| {
        cnt[b]
            .cmp(&cnt[a])
            .then_with(|| subs.keys[a].cmp(&subs.keys[b]))
    });
    let shape_of = |t: usize| Shape {
        subjects: cnt[t],
        preds: subs.keys[t]
            .iter()
            .map(|&x| ((x >> 1) as u32, x & 1 == 1))
            .collect(),
    };
    let mut min_uses = 8u64;
    for m in [2u64, 4, 8] {
        let table: Vec<Shape> = cand
            .iter()
            .filter(|&&t| cnt[t] >= m)
            .map(|&t| shape_of(t))
            .collect();
        let z = compress(internal_codec, &encode_table(&table)).len() as u64;
        if z * 200 <= spo_bytes {
            min_uses = m;
            break;
        }
    }
    let ranked: Vec<usize> = cand.into_iter().filter(|&t| cnt[t] >= min_uses).collect();
    let table: Vec<Shape> = ranked.iter().map(|&t| shape_of(t)).collect();
    let n_shapes = u32::try_from(table.len())
        .ok()
        .filter(|&n| n < u32::MAX)
        .ok_or(bad("0x09 shape order: too many shapes"))?;
    let escape = n_shapes + 1;
    let mut rank_of_key = vec![0u32; subs.keys.len()];
    for (i, &t) in ranked.iter().enumerate() {
        rank_of_key[t] = i as u32 + 1;
    }
    // Rank per subject, 0 = escape.
    let rank: Vec<u32> = (0..n_subj)
        .map(|x| {
            if subs.size[x] > budget {
                0
            } else {
                rank_of_key[subs.key[x] as usize]
            }
        })
        .collect();

    // Order (rank, s): a counting sort, subjects already in id order.
    let mut first = vec![0usize; n_shapes as usize + 2];
    for &r in &rank {
        if r > 0 {
            first[r as usize + 1] += 1;
        }
    }
    for r in 1..first.len() {
        first[r] += first[r - 1];
    }
    let n_ranked = first[n_shapes as usize + 1];
    let mut order = vec![0u32; n_ranked];
    let mut esc: Vec<u32> = Vec::new();
    {
        let mut at = first.clone();
        for (x, &r) in rank.iter().enumerate() {
            if r == 0 {
                esc.push(x as u32);
            } else {
                order[at[r as usize]] = x as u32;
                at[r as usize] += 1;
            }
        }
    }
    let mut shape_total = vec![0u64; n_shapes as usize + 1];
    for &x in &order {
        shape_total[rank[x as usize] as usize] += subs.size[x as usize];
    }
    let cuts = cut_tiles(&order, &rank, &subs.size, &shape_total, budget);
    let tiles: Vec<TileOut> = par_map(&cuts, |&(a, b)| {
        encode_shape_tile(codec, &rows, &subs, &order[a..b], &rank, &table)
    });
    let max_values = tiles.iter().map(|t| t.values_max).max().unwrap_or(0);
    if max_values > MAX_FRAME_VALUES {
        return Err(bad(
            "0x09 shape order: a tile holds more values than a reader accepts (lower the tile budget)",
        ));
    }

    // Groups of consecutive tiles, cut at `group_cap` stored bytes (layout
    // 2: one tile each).
    let runs_layout = opts.layout == LAYOUT_RUNS;
    let group_cap = if runs_layout { 0 } else { opts.group_cap };
    let mut groups: Vec<(usize, usize)> = Vec::new();
    {
        let (mut start, mut cur) = (0usize, 0u64);
        for (i, t) in tiles.iter().enumerate() {
            let b = t.stored();
            if i > start && cur + b > group_cap {
                groups.push((start, i));
                start = i;
                cur = 0;
            }
            cur += b;
        }
        if start < tiles.len() {
            groups.push((start, tiles.len()));
        }
    }

    // The data section: map blocks | groups | escape tiles (layout 2: groups
    // | escape tiles | map blocks, so the map can point into the rest).
    // Streamed into `spill_dir` when available (`extbuild` / `convert`), else in RAM.
    let mut data = match spill_dir {
        Some(dir) => Sink::new(false, dir, &crate::v06::neworders::scratch_name("shape"))?,
        None => Sink::Mem(Vec::new()),
    };
    let mut data_len = 0u64;
    let mut data_max = 0u64;
    let block_ids = opts.block_ids.max(1);
    let n_blocks = if n_ids == 0 {
        0
    } else {
        (n_ids as u64).div_ceil(block_ids as u64) as u32
    };
    let block_range = |b: u64| {
        let lo = 1 + b * block_ids as u64;
        (
            lo as usize,
            (lo + block_ids as u64 - 1).min(n_ids as u64) as usize,
        )
    };
    let mut block_lens: Vec<(u32, bool)> = Vec::with_capacity(n_blocks as usize);
    let mut map_at = 0u64;
    if !runs_layout {
        let mut map = vec![0u32; n_ids as usize + 1];
        for x in 0..n_subj {
            map[subs.sid[x] as usize] = if rank[x] == 0 { escape } else { rank[x] };
        }
        for b in 0..n_blocks as u64 {
            let (lo, hi) = block_range(b);
            let f = frame_of(codec, encode_map_block(&map[lo..=hi]));
            data_max = data_max.max(f.raw_len as u64);
            block_lens.push((frame_len(&f)?, f.z));
            data.write(&f.bytes)?;
            data_len += f.bytes.len() as u64;
        }
    }
    // Layout 2: every run's pointer, in data order, and per subject index
    // (into `subs`) the pointer it is in, plus one.
    let mut ptrs: Vec<RunPtr> = Vec::new();
    let mut ptr_of: Vec<u32> = if runs_layout {
        vec![0; n_subj]
    } else {
        Vec::new()
    };
    let mut gdirs: Vec<(GroupDir, u64)> = Vec::with_capacity(groups.len());
    for &(ga, gb) in &groups {
        let off = data_len;
        let tdirs: Vec<TileDir> = tiles[ga..gb]
            .iter()
            .map(|t| TileDir {
                first_s: t.first_s,
                runs: t.runs.iter().map(|r| (r.rank, r.count)).collect(),
            })
            .collect();
        let mut frames: Vec<(u32, bool)> = Vec::new();
        let mut push = |f: &Frame, data: &mut Sink, data_len: &mut u64| -> Result<(), FileError> {
            let stored = if runs_layout {
                prefixed(f)
            } else {
                f.bytes.clone()
            };
            frames.push((
                u32::try_from(stored.len()).map_err(|_| bad("0x09 shape frame over 4 GiB"))?,
                f.z,
            ));
            data_max = data_max.max(f.raw_len as u64);
            data.write(&stored)?;
            *data_len += stored.len() as u64;
            Ok(())
        };
        for (r, parts_) in rank_blocks(&tdirs) {
            let run_at = data_len;
            for &(ti, ri) in &parts_ {
                push(&tiles[ga + ti].runs[ri].s, &mut data, &mut data_len)?;
            }
            for jj in 0..table[r as usize - 1].preds.len() {
                for &(ti, ri) in &parts_ {
                    let (c, v) = &tiles[ga + ti].runs[ri].cols[jj];
                    if let Some(c) = c {
                        push(c, &mut data, &mut data_len)?;
                    }
                    push(v, &mut data, &mut data_len)?;
                }
            }
            if runs_layout {
                // One tile per group: this rank is one run.
                let (ti, ri) = parts_[0];
                ptrs.push(RunPtr {
                    rank: r,
                    off: run_at,
                    len: data_len - run_at,
                    count: tiles[ga + ti].runs[ri].count,
                });
            }
        }
        gdirs.push((
            GroupDir::Shape {
                tiles: tdirs,
                frames,
            },
            off,
        ));
    }
    if runs_layout {
        let mut k = 0usize;
        for (pi, p) in ptrs.iter().enumerate() {
            for &x in &order[k..k + p.count as usize] {
                ptr_of[x as usize] = pi as u32 + 1;
            }
            k += p.count as usize;
        }
    }
    let n_tiles = tiles.len() as u64;
    drop(tiles);
    // Escape: the ordinary tiler over the escaped subjects' rows.
    let mut esc_tiles: Vec<Vec<Row>> = Vec::new();
    let mut esc_triples = 0u64;
    {
        let mut tiler = RunTiler::new(opts.tile_budget.max(1));
        for &x in &esc {
            let (a, b) = (subs.start[x as usize], subs.start[x as usize + 1]);
            esc_triples += (b - a) as u64;
            for &row in &rows[a..b] {
                tiler.push(row, &mut |t| esc_tiles.push(t));
            }
        }
        tiler.finish(&mut |t| esc_tiles.push(t));
    }
    let total_triples = rows.len() as u64;
    drop(rows);
    let encoded: Vec<Frame> = par_map(&esc_tiles, |t| {
        let mut b = TripleBlockBuilder::new();
        for &row in t {
            b.push(row);
        }
        frame_of(codec, b.build())
    });
    let mut esc_at: Vec<(u64, u64)> = Vec::with_capacity(esc_tiles.len());
    for (t, f) in esc_tiles.iter().zip(&encoded) {
        let off = data_len;
        let stored = if runs_layout {
            prefixed(f)
        } else {
            f.bytes.clone()
        };
        data_max = data_max.max(f.raw_len as u64);
        gdirs.push((
            GroupDir::Escape {
                first_s: t[0].0,
                last_s: t[t.len() - 1].0,
                len: u32::try_from(stored.len()).map_err(|_| bad("0x09 shape frame over 4 GiB"))?,
                z: f.z,
            },
            off,
        ));
        esc_at.push((off, stored.len() as u64));
        data.write(&stored)?;
        data_len += stored.len() as u64;
    }
    let n_escape = esc_tiles.len() as u64;
    if runs_layout {
        let mut t = 0usize;
        let mut by_range: HashMap<(usize, usize), u32> = HashMap::new();
        for &x in &esc {
            let s = subs.sid[x as usize];
            while esc_tiles[t][esc_tiles[t].len() - 1].0 < s {
                t += 1;
            }
            let mut u = t;
            while u + 1 < esc_tiles.len() && esc_tiles[u + 1][0].0 == s {
                u += 1;
            }
            let pi = *by_range.entry((t, u)).or_insert_with(|| {
                ptrs.push(RunPtr {
                    rank: escape,
                    off: esc_at[t].0,
                    len: esc_at[u].0 + esc_at[u].1 - esc_at[t].0,
                    count: 0,
                });
                ptrs.len() as u32
            });
            ptr_of[x as usize] = pi;
        }
        // The map blocks, last.
        map_at = data_len;
        let mut gptr = vec![0u32; n_ids as usize + 1];
        for x in 0..n_subj {
            gptr[subs.sid[x] as usize] = ptr_of[x];
        }
        drop(ptr_of);
        for b in 0..n_blocks as u64 {
            let (lo, hi) = block_range(b);
            let mut used: Vec<u32> = gptr[lo..=hi].iter().copied().filter(|&v| v > 0).collect();
            used.sort_unstable_by_key(|&v| {
                let p = &ptrs[v as usize - 1];
                (p.off, p.len)
            });
            used.dedup();
            let local: HashMap<u32, u32> = used
                .iter()
                .enumerate()
                .map(|(i, &v)| (v, i as u32 + 1))
                .collect();
            let idx: Vec<u32> = gptr[lo..=hi]
                .iter()
                .map(|&v| if v == 0 { 0 } else { local[&v] })
                .collect();
            let runs: Vec<RunPtr> = used.iter().map(|&v| ptrs[v as usize - 1]).collect();
            let f = frame_of(codec, encode_run_block(&runs, &idx));
            data_max = data_max.max(f.raw_len as u64);
            block_lens.push((frame_len(&f)?, f.z));
            data.write(&f.bytes)?;
            data_len += f.bytes.len() as u64;
        }
    }
    data.flush()?;

    // The front: table | map leaves | tile leaves.
    let mut leaves: Vec<u8> = Vec::new();
    let traw = encode_table(&table);
    let tstored = compress(internal_codec, &traw);
    let mut leaves_max = traw.len() as u64;
    let table_ref = (0u64, tstored.len() as u64, traw.len() as u64);
    leaves.extend_from_slice(&tstored);
    let target = opts.leaf_target.max(1);
    let mut map_leaves = Vec::new();
    {
        let (mut b, mut data_at) = (0usize, map_at);
        while b < block_lens.len() {
            let mut e = b;
            let mut raw = Vec::new();
            while e < block_lens.len() && (e == b || raw.len() < target) {
                encode_lens(&mut raw, &block_lens[e..e + 1]);
                e += 1;
            }
            let mut leaf = Vec::with_capacity(raw.len() + 4);
            put(&mut leaf, (e - b) as u64);
            leaf.extend_from_slice(&raw);
            let stored = compress(internal_codec, &leaf);
            leaves_max = leaves_max.max(leaf.len() as u64);
            map_leaves.push(MapLeafRef {
                n: (e - b) as u32,
                off: leaves.len() as u64,
                len: stored.len() as u64,
                data: data_at,
            });
            data_at += block_lens[b..e].iter().map(|l| l.0 as u64).sum::<u64>();
            leaves.extend_from_slice(&stored);
            b = e;
        }
    }
    let mut tile_leaves = Vec::new();
    {
        let mut i = 0usize;
        while i < gdirs.len() {
            let mut j = i;
            let mut size = 0usize;
            loop {
                size += encode_tile_leaf(std::slice::from_ref(&gdirs[j].0)).len();
                j += 1;
                if j >= gdirs.len()
                    || (size >= target && !shares_subject(&gdirs[j - 1].0, &gdirs[j].0))
                {
                    break;
                }
            }
            let gs: Vec<GroupDir> = gdirs[i..j].iter().map(|g| g.0.clone()).collect();
            let raw = encode_tile_leaf(&gs);
            let stored = compress(internal_codec, &raw);
            leaves_max = leaves_max.max(raw.len() as u64);
            tile_leaves.push(TileLeafRef {
                n: (j - i) as u32,
                off: leaves.len() as u64,
                len: stored.len() as u64,
                data: gdirs[i].1,
                key: gdirs[i].0.key(escape),
            });
            leaves.extend_from_slice(&stored);
            i = j;
        }
    }
    let root = ShapeRoot {
        layout: opts.layout,
        n_shapes,
        n_ids,
        subjects: n_subj as u64,
        triples: total_triples,
        esc_subjects: esc.len() as u64,
        esc_triples,
        min_uses: min_uses as u32,
        tile_budget: budget,
        max_values,
        table: table_ref,
        block_ids,
        n_blocks,
        map_leaves,
        n_tiles,
        n_groups: groups.len() as u64,
        n_escape,
        tile_leaves,
    };
    Ok(Built {
        unit: root.encode(),
        leaves,
        leaves_max,
        data,
        data_len,
        data_max,
    })
}
