//! The format 0x09 shape order (experimental), measured on a real file.
//!
//! ```text
//! shape09 <plain.rete> <shaped.rete> [lookups=1000] [seed=9]
//! ```
//!
//! `plain` is a 0x08 file, `shaped` the same file after `rete convert
//! --subject-layout shape`. Prints the shape order's bytes, part by part,
//! beside the file's SPO tile bytes; then `lookups` random bound subjects
//! (every subject with a default-graph row equally likely, fixed seed) read
//! over the local files with every range counted, four ways: SPO through the
//! lazy reader and the shape order, each cold (a fresh open per lookup, its
//! open not counted) and warm (one open for all lookups); and whether every
//! lookup answered the same. The last line is the whole report as JSON.

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use anyhow::{anyhow, Result};
use rete_core::index::IndexPermutation;
use rete_core::v06::open::read_front;
use rete_core::v06::parts::from_v06;
use rete_core::v06::shape::{ShapeOrder, SubjectShape};
use rete_core::v06::{kind, tag};
use rete_core::{RangeReader, Rete};

/// A local file read with positioned reads, every range and batch counted.
struct Counted {
    file: Mutex<File>,
    len: u64,
    batches: AtomicU64,
    ranges: AtomicU64,
    bytes: AtomicU64,
}

impl Counted {
    fn open(path: &str) -> Result<Arc<Counted>> {
        let file = File::open(path)?;
        let len = file.metadata()?.len();
        Ok(Arc::new(Counted {
            file: Mutex::new(file),
            len,
            batches: AtomicU64::new(0),
            ranges: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
        }))
    }

    /// `(batches, ranges, bytes)` since the last call.
    fn take(&self) -> (u64, u64, u64) {
        (
            self.batches.swap(0, Ordering::Relaxed),
            self.ranges.swap(0, Ordering::Relaxed),
            self.bytes.swap(0, Ordering::Relaxed),
        )
    }

    fn raw(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let mut f = self.file.lock().unwrap();
        f.seek(SeekFrom::Start(offset))?;
        let mut b = vec![0u8; len as usize];
        f.read_exact(&mut b)?;
        Ok(b)
    }
}

impl RangeReader for Counted {
    fn len(&self) -> u64 {
        self.len
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.batches.fetch_add(1, Ordering::Relaxed);
        self.ranges.fetch_add(1, Ordering::Relaxed);
        self.bytes.fetch_add(len, Ordering::Relaxed);
        self.raw(offset, len)
    }
    fn read_many(&self, ranges: &[(u64, u64)]) -> std::io::Result<Vec<Vec<u8>>> {
        self.batches.fetch_add(1, Ordering::Relaxed);
        self.ranges
            .fetch_add(ranges.len() as u64, Ordering::Relaxed);
        self.bytes
            .fetch_add(ranges.iter().map(|r| r.1).sum(), Ordering::Relaxed);
        ranges.iter().map(|&(o, l)| self.raw(o, l)).collect()
    }
    fn read_many_scattered(&self, ranges: &[(u64, u64)]) -> std::io::Result<Vec<Vec<u8>>> {
        self.read_many(ranges)
    }
    fn is_local(&self) -> bool {
        true
    }
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

/// Per-mode totals over the lookups.
#[derive(Default)]
struct Tally {
    batches: u64,
    ranges: u64,
    bytes: u64,
    max_batches: u64,
    max_ranges: u64,
    micros: Vec<u64>,
    each: Vec<u64>,
}

impl Tally {
    fn add(&mut self, (b, r, n): (u64, u64, u64), t: Instant) {
        self.batches += b;
        self.ranges += r;
        self.bytes += n;
        self.max_batches = self.max_batches.max(b);
        self.max_ranges = self.max_ranges.max(r);
        self.micros.push(t.elapsed().as_micros() as u64);
        self.each.push(n);
    }

    fn json(&mut self, n: usize) -> serde_json::Value {
        self.micros.sort_unstable();
        self.each.sort_unstable();
        let q = |f: f64| self.micros[((self.micros.len() - 1) as f64 * f) as usize];
        let b = |f: f64| self.each[((self.each.len() - 1) as f64 * f) as usize];
        let n = n as f64;
        serde_json::json!({
            "batches_per_lookup": self.batches as f64 / n,
            "ranges_per_lookup": self.ranges as f64 / n,
            "bytes_per_lookup": self.bytes as f64 / n,
            "max_batches": self.max_batches,
            "max_ranges": self.max_ranges,
            "total_bytes": self.bytes,
            "median_bytes": b(0.5),
            "p90_bytes": b(0.9),
            "max_bytes": b(1.0),
            "median_us": q(0.5),
            "p90_us": q(0.9),
        })
    }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [plain_path, shaped_path, rest @ ..] = args.as_slice() else {
        return Err(anyhow!(
            "usage: shape09 <plain.rete> <shaped.rete> [lookups] [seed]"
        ));
    };
    let lookups: usize = rest.first().map_or(Ok(1000), |s| s.parse())?;
    let seed: u64 = rest.get(1).map_or(Ok(9), |s| s.parse())?;

    // Bytes.
    let plain = Counted::open(plain_path)?;
    let shaped = Counted::open(shaped_path)?;
    let parts = from_v06(&*plain)?;
    let spo_si = IndexPermutation::Spo.section_index();
    let spo_tiles = parts
        .index
        .iter()
        .find(|p| p.si == spo_si)
        .map_or((0, 0), |p| {
            (p.tiles.len(), p.tiles.iter().map(|t| t.0.clen).sum::<u64>())
        });
    let (h, root) = read_front(&*shaped)?;
    if h.version != rete_core::v06::VERSION_09 {
        return Err(anyhow!("{shaped_path} is not a 0x09 file"));
    }
    let sec = |k: u8| root.section(k).map_or(0, |s| s.len);
    let unit = root.unit(tag::SHAPE).map_or(0, <[u8]>::len) as u64;
    let so = ShapeOrder::open(&*shaped, &h, &root)?.ok_or(anyhow!("no shape order"))?;
    let lb = so.layout_bytes()?;
    let sr = so.root().clone();
    let total = sec(kind::SHAPE_DATA) + sec(kind::SHAPE_LEAVES) + unit;
    let bytes = serde_json::json!({
        "plain_file": plain.len,
        "shaped_file": shaped.len,
        "file_delta": shaped.len as i64 - plain.len as i64,
        "spo_tiles": spo_tiles.0,
        "spo_tile_bytes": spo_tiles.1,
        "shape_data": sec(kind::SHAPE_DATA),
        "shape_leaves": sec(kind::SHAPE_LEAVES),
        "unit_root": unit,
        "shape_total": total,
        "shape_over_spo": total as f64 / spo_tiles.1.max(1) as f64,
        "map": lb.map,
        "groups": lb.groups,
        "escape": lb.escape,
        "table": lb.table,
        "map_leaves": lb.map_leaves,
        "tile_leaves": lb.tile_leaves,
        "groups_over_spo": lb.groups as f64 / spo_tiles.1.max(1) as f64,
        "subjects": sr.subjects,
        "triples": sr.triples,
        "shapes": sr.n_shapes,
        "min_uses": sr.min_uses,
        "escaped_subjects": sr.esc_subjects,
        "escaped_triples": sr.esc_triples,
        "tiles": sr.n_tiles,
        "groups_n": sr.n_groups,
        "escape_tiles": sr.n_escape,
        "map_blocks": sr.n_blocks,
        "tile_leaves_n": sr.tile_leaves.len(),
    });
    println!("bytes {bytes}");

    // The subjects: every id the map gives a value.
    let map = so.map_values()?;
    let present: Vec<u32> = (1..map.len() as u32)
        .filter(|&s| map[s as usize] != 0)
        .collect();
    drop(so);
    let mut rng = Rng(seed);
    let picks: Vec<u32> = (0..lookups)
        .map(|_| present[(rng.next() % present.len() as u64) as usize])
        .collect();
    let escaped = picks
        .iter()
        .filter(|&&s| map[s as usize] == sr.escape())
        .count();
    plain.take();
    shaped.take();

    // SPO, warm: one lazy open for every lookup.
    let mut answers: Vec<Vec<(u32, u32)>> = Vec::with_capacity(lookups);
    let mut spo_warm = Tally::default();
    {
        let rete = Rete::open_ranged_lazy(plain.clone())?;
        plain.take();
        for &s in &picks {
            let t = Instant::now();
            let mut rows: Vec<(u32, u32)> = rete
                .default_index()
                .match_pattern((Some(s), None, None))
                .into_iter()
                .map(|(_, p, o)| (p, o))
                .collect();
            rows.sort_unstable();
            spo_warm.add(plain.take(), t);
            answers.push(rows);
        }
        if rete.index_incomplete() {
            return Err(anyhow!("a tile fetch failed"));
        }
    }
    // SPO, cold: a fresh open per lookup.
    let mut spo_cold = Tally::default();
    for &s in &picks {
        let rete = Rete::open_ranged_lazy(plain.clone())?;
        plain.take();
        let t = Instant::now();
        let n = rete
            .default_index()
            .match_pattern((Some(s), None, None))
            .len();
        spo_cold.add(plain.take(), t);
        std::hint::black_box(n);
    }
    // The shape order, warm (one session) and cold (a fresh open per lookup,
    // the table read at open not counted).
    let mut same = 0usize;
    let mut shape_warm = Tally::default();
    {
        let so = ShapeOrder::open(&*shaped, &h, &root)?.ok_or(anyhow!("no shape order"))?;
        shaped.take();
        for (i, &s) in picks.iter().enumerate() {
            let t = Instant::now();
            let rows = so.subject(s)?;
            shape_warm.add(shaped.take(), t);
            same += (rows == answers[i]) as usize;
        }
    }
    let mut shape_cold = Tally::default();
    let mut by_kind = [(0u64, 0u64, 0u64); 2];
    for &s in &picks {
        let so = ShapeOrder::open(&*shaped, &h, &root)?.ok_or(anyhow!("no shape order"))?;
        shaped.take();
        let t = Instant::now();
        let kind = matches!(so.shape_of(s)?, SubjectShape::Escape) as usize;
        std::hint::black_box(so.subject(s)?);
        let c = shaped.take();
        by_kind[kind].0 += c.0;
        by_kind[kind].1 += c.1;
        by_kind[kind].2 += c.2;
        shape_cold.add(c, t);
    }
    let shaped_n = (lookups - escaped).max(1) as f64;
    let escaped_n = escaped.max(1) as f64;
    let report = serde_json::json!({
        "plain": plain_path,
        "shaped": shaped_path,
        "lookups": lookups,
        "seed": seed,
        "escaped_lookups": escaped,
        "same_answers": same,
        "bytes": bytes,
        "spo_warm": spo_warm.json(lookups),
        "spo_cold": spo_cold.json(lookups),
        "shape_warm": shape_warm.json(lookups),
        "shape_cold": shape_cold.json(lookups),
        "shape_cold_in_a_shape": {
            "batches": by_kind[0].0 as f64 / shaped_n,
            "ranges": by_kind[0].1 as f64 / shaped_n,
            "bytes": by_kind[0].2 as f64 / shaped_n,
        },
        "shape_cold_escaped": {
            "batches": by_kind[1].0 as f64 / escaped_n,
            "ranges": by_kind[1].1 as f64 / escaped_n,
            "bytes": by_kind[1].2 as f64 / escaped_n,
        },
    });
    for k in ["spo_warm", "spo_cold", "shape_warm", "shape_cold"] {
        println!("{k} {}", report[k]);
    }
    println!(
        "answers: {same} of {lookups} the same ({escaped} escaped subjects among the lookups)"
    );
    println!("{report}");
    if same != lookups {
        return Err(anyhow!("{} lookups differ", lookups - same));
    }
    Ok(())
}
