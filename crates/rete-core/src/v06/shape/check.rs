//! `rete verify` for the shape order: cross-checks the section against the
//! file's own SPO when SPO is stored (`3` or `6` permutations), or against POS
//! when SPO is omitted (`--permutations 2`, `POS + OSP`).
//!
//! Memory-bounded: one 64-bit hash per subject id and the map, never the rows.
//!
//! 1. Reference index streamed tile by tile:
//!    - When SPO is present: per subject a hash of its `(p, o)` rows and the
//!      map value the writer's rule gives it.
//!    - When SPO is omitted (`POS + OSP`): POS is streamed in `(p, o, s)`
//!      order, which visits each subject `s`'s `(p, o)` pairs in strictly
//!      ascending `(p, o)` order, folding the exact same per-subject hash!
//! 2. The shape order's full scan, `(shape, s, p, o)` ascending: each
//!    subject's rows hash identically to the reference index, under the rank
//!    the map and writer rule give, once; every subject is seen; counts match
//!    the root and the table.
//! 3. Probes through the lookups (`subject`, `objects`, `contains`) for a
//!    sample of subjects, present and absent values, and absent subjects.
//! 4. The column scans of the most used shapes, against what the full scan saw.
//!
//! Layout 2 adds: every subject's run pointer names the run (or the escape
//! tiles) the directory places it in.

use std::collections::HashMap;

use super::super::cluster::for_each_tile;
use super::super::open::read_front;
use super::super::parts::from_v06;
use super::*;
use crate::index::{GroupSizer, IndexPermutation};
use crate::reader::RangeReader;

/// Subjects probed through the lookups.
const PROBES: usize = 2000;
/// Shapes whose column scans are checked (the most used).
const COLUMN_SHAPES: u32 = 8;
/// Problems reported before the rest are only counted.
const MAX_PROBLEMS: usize = 20;

fn mix(h: u64, x: u64) -> u64 {
    let mut z = h ^ x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// A hash of a sequence of id pairs; never 0 once `| 1` is applied.
fn pair_hash(h: u64, a: u32, b: u32) -> u64 {
    mix(h, ((a as u64) << 32) | b as u64)
}

fn rows_hash(rows: &[(u32, u32)]) -> u64 {
    rows.iter().fold(0x5eed, |h, &(p, o)| pair_hash(h, p, o)) | 1
}

/// The shape key of a subject's sorted rows, and its row-encoded size.
fn key_and_size(s: u32, rows: &[(u32, u32)]) -> (Vec<(u32, bool)>, u64) {
    let mut key: Vec<(u32, bool)> = Vec::new();
    let mut sizer = GroupSizer::start(s, s);
    let mut i = 0usize;
    while i < rows.len() {
        let p = rows[i].0;
        let mut e = i;
        while e < rows.len() && rows[e].0 == p {
            sizer.push(p, rows[e].1);
            e += 1;
        }
        key.push((p, e - i > 1));
        i = e;
    }
    (key, sizer.total() as u64)
}

struct Problems {
    list: Vec<String>,
    more: usize,
}

impl Problems {
    fn add(&mut self, m: String) {
        if self.list.len() < MAX_PROBLEMS {
            self.list.push(m);
        } else {
            self.more += 1;
        }
    }
}

/// Check the shape order of the file read through `input` against its SPO (or
/// against POS when SPO is omitted in a 2-permutation `POS + OSP` file).
/// Returns how many subjects were checked and what is wrong (empty when
/// sound); `(0, [])` for a file without a shape order.
pub fn check_shapes(input: &dyn RangeReader) -> Result<(usize, Vec<String>), FileError> {
    let (h, root) = read_front(input)?;
    let Some(so) = ShapeOrder::open(input, &h, &root)? else {
        return Ok((0, Vec::new()));
    };
    let sr = so.root().clone();
    let escape = sr.escape();
    let n_ids = sr.n_ids as usize;
    let mut bad_ = Problems {
        list: Vec::new(),
        more: 0,
    };
    let rank_of: HashMap<&[(u32, bool)], u32> = so
        .shapes()
        .iter()
        .enumerate()
        .map(|(i, s)| (s.preds.as_slice(), i as u32 + 1))
        .collect();
    let map = so.map_values()?;
    if map.len() != n_ids + 1 {
        bad_.add(format!(
            "the map covers {} ids, the root says {n_ids}",
            map.len().saturating_sub(1)
        ));
    }

    // 1. Reference index: SPO when stored, POS when SPO is omitted.
    let parts = from_v06(input)?;
    let spo_si = IndexPermutation::Spo.section_index();
    let pos_si = IndexPermutation::Pos.section_index();
    let has_spo = parts.index.iter().any(|p| p.si == spo_si);
    let ref_name = if has_spo { "SPO" } else { "POS" };
    let mut ref_hash = vec![0u64; n_ids + 1];
    let (mut subjects, mut triples) = (0u64, 0u64);
    let mut probes: Vec<(u32, Vec<(u32, u32)>)> = Vec::new();
    let mut esc_probes = 0usize;

    if let Some(ps) = parts.index.iter().find(|p| p.si == spo_si) {
        let mut cur: Vec<(u32, u32)> = Vec::new();
        let mut cur_s = 0u32;
        let mut flush = |s: u32, rows: &mut Vec<(u32, u32)>, bad_: &mut Problems| {
            if rows.is_empty() {
                return;
            }
            subjects += 1;
            triples += rows.len() as u64;
            let Some(slot) = ref_hash.get_mut(s as usize).filter(|_| s > 0) else {
                bad_.add(format!("SPO subject {s} is outside the map"));
                rows.clear();
                return;
            };
            if *slot != 0 {
                bad_.add(format!("SPO holds subject {s} in two places"));
            }
            *slot = rows_hash(rows);
            let (key, size) = key_and_size(s, rows);
            let want = if size > sr.tile_budget {
                escape
            } else {
                rank_of.get(key.as_slice()).copied().unwrap_or(escape)
            };
            let got = map.get(s as usize).copied().unwrap_or(0);
            if got != want {
                bad_.add(format!(
                    "subject {s}: the map says {got}, its shape gives {want}"
                ));
            }
            let pick = mix(7, s as u64) & 63 == 0 || (want == escape && esc_probes < 200);
            if pick && probes.len() < PROBES {
                esc_probes += (want == escape) as usize;
                probes.push((s, rows.clone()));
            }
            rows.clear();
        };
        for_each_tile(parts.block_codec, input, &ps.tiles, &mut |rows| {
            for (s, p, o) in rows {
                if s != cur_s {
                    flush(cur_s, &mut cur, &mut bad_);
                    cur_s = s;
                }
                cur.push((p, o));
            }
            Ok(())
        })?;
        flush(cur_s, &mut cur, &mut bad_);
    } else if let Some(ps) = parts.index.iter().find(|p| p.si == pos_si) {
        // POS stores `(p, o, s)` globally sorted, so for each subject `s` its
        // `(p, o)` pairs arrive in strictly ascending `(p, o)` order.
        let mut seen = vec![false; n_ids + 1];
        ref_hash.fill(0x5eed);
        let mut prev_pos: Option<(u32, u32, u32)> = None;
        for_each_tile(parts.block_codec, input, &ps.tiles, &mut |rows| {
            for (p, o, s) in rows {
                if prev_pos.is_some_and(|prev| prev >= (p, o, s)) {
                    bad_.add(format!(
                        "POS rows out of order or duplicated at ({p}, {o}, {s})"
                    ));
                }
                prev_pos = Some((p, o, s));
                triples += 1;
                let idx = s as usize;
                if s == 0 || idx > n_ids {
                    bad_.add(format!("POS subject {s} is outside the map"));
                    continue;
                }
                if !seen[idx] {
                    seen[idx] = true;
                    subjects += 1;
                }
                ref_hash[idx] = pair_hash(ref_hash[idx], p, o);
            }
            Ok(())
        })?;
        ref_hash[0] = 0;
        for s in 1..=n_ids {
            ref_hash[s] = if seen[s] { ref_hash[s] | 1 } else { 0 };
        }
    } else if sr.triples > 0 {
        bad_.add("the file stores neither SPO nor POS to check the shape order against".into());
    }

    let mut absent = Vec::new();
    for (s, &hash) in ref_hash.iter().enumerate().skip(1) {
        if hash == 0 {
            if map.get(s).is_some_and(|&v| v != 0) {
                bad_.add(format!(
                    "the map names subject {s}, which has no {ref_name} row"
                ));
            }
            if absent.len() < 50 {
                absent.push(s as u32);
            }
        }
    }
    if subjects != sr.subjects || triples != sr.triples {
        bad_.add(format!(
            "the root counts {} subjects and {} triples, {ref_name} has {subjects} and {triples}",
            sr.subjects, sr.triples
        ));
    }

    // 2. The full scan.
    let mut per_rank = vec![0u64; escape as usize + 1];
    let (mut esc_triples, mut scanned) = (0u64, 0u64);
    let mut col_hash: HashMap<(u32, u32), (u64, u64)> = HashMap::new();
    {
        let mut cur: Vec<(u32, u32)> = Vec::new();
        let mut cur_key = (0u32, 0u32);
        let mut prev_row: Option<(u32, u32)> = None;
        let mut done = |key: (u32, u32), rows: &mut Vec<(u32, u32)>, bad_: &mut Problems| {
            if rows.is_empty() {
                return;
            }
            let (r, s) = key;
            scanned += 1;
            if let Some(c) = per_rank.get_mut(r as usize) {
                *c += 1;
            }
            if r == escape {
                esc_triples += rows.len() as u64;
            }
            if map.get(s as usize).copied() != Some(r) {
                bad_.add(format!("subject {s} is under shape {r}, the map disagrees"));
            }
            if !has_spo {
                let (skey, size) = key_and_size(s, rows);
                let want = if size > sr.tile_budget {
                    escape
                } else {
                    rank_of.get(skey.as_slice()).copied().unwrap_or(escape)
                };
                if r != want {
                    bad_.add(format!(
                        "subject {s}: placed under {r}, its shape rule gives {want}"
                    ));
                }
                let pick = mix(7, s as u64) & 63 == 0 || (r == escape && esc_probes < 200);
                if pick && probes.len() < PROBES {
                    esc_probes += (r == escape) as usize;
                    probes.push((s, rows.clone()));
                }
            }
            match ref_hash.get_mut(s as usize) {
                Some(hh) if *hh == rows_hash(rows) => *hh = 0,
                Some(0) => bad_.add(format!(
                    "subject {s} appears twice, or {ref_name} has no row of it"
                )),
                _ => bad_.add(format!("subject {s}: its rows differ from {ref_name}")),
            }
            rows.clear();
        };
        for item in so.scan() {
            let (r, (s, p, o)) = item?;
            if (r, s) != cur_key {
                if (r, s) < cur_key {
                    bad_.add(format!(
                        "the scan is out of order at shape {r}, subject {s}"
                    ));
                }
                done(cur_key, &mut cur, &mut bad_);
                cur_key = (r, s);
                prev_row = None;
            }
            if prev_row.is_some_and(|x| x >= (p, o)) {
                bad_.add(format!("subject {s}: rows out of order"));
            }
            prev_row = Some((p, o));
            if r <= COLUMN_SHAPES && r != escape {
                let e = col_hash.entry((r, p)).or_insert((0x5eed, 0));
                e.0 = pair_hash(e.0, s, o);
                e.1 += 1;
            }
            cur.push((p, o));
        }
        done(cur_key, &mut cur, &mut bad_);
    }
    let missing = ref_hash.iter().filter(|&&x| x != 0).count();
    if missing > 0 {
        bad_.add(format!(
            "{missing} {ref_name} subjects are not in the shape order"
        ));
    }
    if scanned != sr.subjects {
        bad_.add(format!(
            "the scan holds {scanned} subjects, the root {}",
            sr.subjects
        ));
    }
    for (i, shape) in so.shapes().iter().enumerate() {
        if per_rank[i + 1] != shape.subjects {
            bad_.add(format!(
                "shape {} holds {} subjects, the table says {}",
                i + 1,
                per_rank[i + 1],
                shape.subjects
            ));
        }
    }
    if per_rank[escape as usize] != sr.esc_subjects || esc_triples != sr.esc_triples {
        bad_.add(format!(
            "the escape region holds {} subjects and {esc_triples} triples, the root {} and {}",
            per_rank[escape as usize], sr.esc_subjects, sr.esc_triples
        ));
    }

    // 2b. Layout 2: the run pointers.
    for m in so.check_run_pointers(MAX_PROBLEMS)? {
        bad_.add(m);
    }

    // 3. Probes.
    for (s, rows) in &probes {
        match so.subject(*s) {
            Ok(got) if &got == rows => {}
            Ok(_) => bad_.add(format!("lookup of subject {s} differs from {ref_name}")),
            Err(e) => bad_.add(format!("lookup of subject {s}: {e}")),
        }
        let mut i = 0usize;
        while i < rows.len() {
            let p = rows[i].0;
            let mut e = i;
            while e < rows.len() && rows[e].0 == p {
                e += 1;
            }
            let want: Vec<u32> = rows[i..e].iter().map(|r| r.1).collect();
            match so.objects(*s, p) {
                Ok(got) if got == want => {}
                Ok(_) => bad_.add(format!("objects of ({s}, {p}) differ from {ref_name}")),
                Err(e) => bad_.add(format!("objects of ({s}, {p}): {e}")),
            }
            let absent_o = (want[0]..=u32::MAX).find(|o| want.binary_search(o).is_err());
            let ok = so.contains(*s, p, want[0]).ok() == Some(true)
                && absent_o.is_none_or(|o| so.contains(*s, p, o).ok() == Some(false));
            if !ok {
                bad_.add(format!("membership in ({s}, {p}) is wrong"));
            }
            i = e;
        }
        let no_p = rows.last().map_or(1, |r| r.0.saturating_add(1));
        if !rows.iter().any(|r| r.0 == no_p) && so.objects(*s, no_p).ok() != Some(Vec::new()) {
            bad_.add(format!(
                "subject {s} answers for a predicate it does not have"
            ));
        }
    }
    for &s in &absent {
        if so.subject(s).ok() != Some(Vec::new()) {
            bad_.add(format!(
                "subject {s} has no row, the lookup answers otherwise"
            ));
        }
    }

    // 4. Column scans of the most used shapes.
    for r in 1..=sr.n_shapes.min(COLUMN_SHAPES) {
        for &(p, _) in &so.shapes()[r as usize - 1].preds {
            let mut hh = (0x5eed_u64, 0u64);
            for item in so.column(r, p) {
                let (s, o) = item?;
                hh.0 = pair_hash(hh.0, s, o);
                hh.1 += 1;
            }
            let want = col_hash.get(&(r, p)).copied().unwrap_or((0x5eed, 0));
            if hh != want {
                bad_.add(format!(
                    "the column scan of shape {r}, predicate {p} differs from the full scan"
                ));
            }
        }
    }
    let mut out = bad_.list;
    if bad_.more > 0 {
        out.push(format!("and {} more", bad_.more));
    }
    Ok((subjects as usize, out))
}
