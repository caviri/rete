//! The shape order (format `0x09`, experimental) against the file's own SPO.
//!
//! [`harness`] is the exact check, in RAM: the full scan holds SPO's triples in
//! `(shape, s, p, o)` order; every subject's rows, every `(s, p)` and
//! `(s, p, o)` answer (present and absent) and every column scan agree with
//! SPO; the table and the escape rule are what the writer says they are; and
//! `check_shapes` (what `rete verify` runs) finds nothing. The fixtures push
//! the layout's edges, the random round trips (fixed seeds) the rest. A
//! corrupted, truncated or short-read section gives errors, never a panic and
//! never a partial answer passed off as whole.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use super::open::read_front;
use super::shape::{check_shapes, Shape, ShapeOrder, ShapeRoot, StarItem, SubjectShape};
use super::write::{convert_image, rewrite, WriteOpts};
use super::{kind, tag, Header06, Root06, P_SHAPES, VERSION, VERSION_09};
use crate::file::{FileError, Rete};
use crate::index::GroupSizer;
use crate::ingest::{assemble_dataset_opts, AssembleOptions, GraphLayout, RawQuad};
use crate::reader::{RangeReader, SliceReader};
use crate::sparql::{eval_query, QueryOutput};
use crate::write_opts::ShapeOpts;

const TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const INT: &str = "<http://www.w3.org/2001/XMLSchema#integer>";

type Row = (u32, u32, u32);

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn lit(s: &str) -> String {
    format!("\"{s}\"")
}

fn int(i: u64) -> String {
    format!("\"{i}\"^^{INT}")
}

fn quad(s: &str, p: &str, o: &str) -> RawQuad {
    (s.to_string(), p.to_string(), o.to_string(), None)
}

/// Small geometry: many tiles, groups, map blocks and leaves from a small
/// graph.
fn small() -> ShapeOpts {
    ShapeOpts {
        tile_budget: 300,
        group_cap: 2048,
        block_ids: 64,
        leaf_target: 512,
        layout: 1,
        ..ShapeOpts::default()
    }
}

/// `small()` in layout 2 (runs and run pointers).
fn small2() -> ShapeOpts {
    ShapeOpts {
        layout: 2,
        ..small()
    }
}

fn v5_image(quads: Vec<RawQuad>) -> Vec<u8> {
    let mut o = AssembleOptions::sectioned();
    if quads.iter().any(|q| q.3.is_some()) {
        o.graph_layout = GraphLayout::Quad;
    }
    assemble_dataset_opts(quads, &o, |_, _| Vec::new()).0
}

fn build(quads: Vec<RawQuad>, shapes: Option<ShapeOpts>) -> Vec<u8> {
    convert_image(&v5_image(quads), WriteOpts::default().with_shapes(shapes)).unwrap()
}

/// splitmix64: a fixed-seed source for the fixtures and probes.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        if n == 0 {
            0
        } else {
            self.next() % n
        }
    }
}

// ---------------------------------------------------------------------------
// The harness
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone, Copy)]
struct Report {
    subjects: usize,
    triples: usize,
    shapes: u32,
    escaped: u64,
    tiles: u64,
    groups: u64,
    escape_tiles: u64,
    map_blocks: u32,
    tile_leaves: usize,
    multi_columns: usize,
    probes: usize,
}

fn by_subject(spo: &[Row]) -> BTreeMap<u32, Vec<(u32, u32)>> {
    let mut m: BTreeMap<u32, Vec<(u32, u32)>> = BTreeMap::new();
    for &(s, p, o) in spo {
        m.entry(s).or_default().push((p, o));
    }
    m
}

/// `(p, objects)` of one subject's sorted rows.
fn by_predicate(rows: &[(u32, u32)]) -> Vec<(u32, Vec<u32>)> {
    let mut out: Vec<(u32, Vec<u32>)> = Vec::new();
    for &(p, o) in rows {
        match out.last_mut() {
            Some((q, v)) if *q == p => v.push(o),
            _ => out.push((p, vec![o])),
        }
    }
    out
}

/// A subject's shape key and its row-encoded size: the writer's rule,
/// computed here on its own.
fn key_size(s: u32, rows: &[(u32, u32)]) -> (Vec<(u32, bool)>, u64) {
    let mut sizer = GroupSizer::start(s, s);
    let mut key = Vec::new();
    for (p, objs) in by_predicate(rows) {
        for &o in &objs {
            sizer.push(p, o);
        }
        key.push((p, objs.len() > 1));
    }
    (key, sizer.total() as u64)
}

/// The exact check of a `0x09` file's shape order against its own SPO.
fn harness(file: &[u8], seed: u64) -> Report {
    assert_eq!(file[4], VERSION_09, "a shape order makes the file 0x09");
    let rete = Rete::open(file).unwrap();
    let so = rete
        .shape_order()
        .expect("the file has a shape order")
        .unwrap();
    let sr = so.root().clone();
    let esc = sr.escape();
    let mut spo = rete.default_index().match_pattern((None, None, None));
    spo.sort_unstable();
    assert!(
        spo.windows(2).all(|w| w[0] < w[1]),
        "SPO holds a triple twice"
    );
    let subjects = by_subject(&spo);

    // 1. The full scan: SPO's triples, in (shape, s, p, o) order.
    let scan: Vec<(u32, Row)> = so.scan().collect::<Result<_, _>>().unwrap();
    assert!(
        scan.windows(2).all(|w| w[0] < w[1]),
        "the scan is not in (shape, s, p, o) order"
    );
    let mut set: Vec<Row> = scan.iter().map(|x| x.1).collect();
    set.sort_unstable();
    assert_eq!(set, spo, "the shape order does not hold SPO's triples");
    assert_eq!(sr.subjects as usize, subjects.len());
    assert_eq!(sr.triples as usize, spo.len());
    let mut rank: HashMap<u32, u32> = HashMap::new();
    for &(r, (s, _, _)) in &scan {
        assert_eq!(
            *rank.entry(s).or_insert(r),
            r,
            "subject {s} under two shapes"
        );
    }

    // 2. The table and the escape rule.
    let table = so.shapes();
    assert_eq!(table.len() as u32, sr.n_shapes);
    let pos: HashMap<&[(u32, bool)], u32> = table
        .iter()
        .enumerate()
        .map(|(i, s)| (s.preds.as_slice(), i as u32 + 1))
        .collect();
    assert_eq!(pos.len(), table.len(), "a shape is in the table twice");
    assert!(
        table
            .windows(2)
            .all(|w| (std::cmp::Reverse(w[0].subjects), &w[0].preds)
                < (std::cmp::Reverse(w[1].subjects), &w[1].preds)),
        "the table is not ranked by use"
    );
    let mut per_rank = vec![0u64; esc as usize + 1];
    let mut esc_triples = 0u64;
    let mut uses: HashMap<Vec<(u32, bool)>, u64> = HashMap::new();
    for (&s, rows) in &subjects {
        let (key, size) = key_size(s, rows);
        let r = rank[&s];
        let want = if size > sr.tile_budget {
            esc
        } else {
            pos.get(key.as_slice()).copied().unwrap_or(esc)
        };
        assert_eq!(r, want, "subject {s} is under {r}, the rule gives {want}");
        per_rank[r as usize] += 1;
        if r == esc {
            esc_triples += rows.len() as u64;
        }
        if size <= sr.tile_budget {
            *uses.entry(key).or_default() += 1;
        }
    }
    for (i, sh) in table.iter().enumerate() {
        assert_eq!(per_rank[i + 1], sh.subjects, "shape {} count", i + 1);
    }
    for (k, &n) in &uses {
        assert_eq!(
            pos.contains_key(k.as_slice()),
            n >= sr.min_uses as u64,
            "a shape of {n} subjects against min_uses {}",
            sr.min_uses
        );
    }
    assert_eq!(per_rank[esc as usize], sr.esc_subjects);
    assert_eq!(esc_triples, sr.esc_triples);

    // 3. Every subject, every predicate of it.
    for (&s, rows) in &subjects {
        let r = rank[&s];
        let want = if r == esc {
            SubjectShape::Escape
        } else {
            SubjectShape::Shape(r)
        };
        assert_eq!(so.shape_of(s).unwrap(), want, "subject {s}");
        assert_eq!(&so.subject(s).unwrap(), rows, "rows of subject {s}");
        for (p, objs) in by_predicate(rows) {
            assert_eq!(so.objects(s, p).unwrap(), objs, "objects of ({s}, {p})");
            for &o in &objs {
                assert!(so.contains(s, p, o).unwrap(), "({s}, {p}, {o})");
            }
        }
    }
    // Ids without a default-graph row, and past the map.
    for s in 0..=sr.n_ids + 2 {
        if !subjects.contains_key(&s) {
            assert_eq!(so.shape_of(s).unwrap(), SubjectShape::Absent, "id {s}");
            assert!(so.subject(s).unwrap().is_empty(), "id {s}");
        }
    }

    // 4. Random probes, present and absent.
    let mut preds: Vec<u32> = spo.iter().map(|t| t.1).collect();
    preds.sort_unstable();
    preds.dedup();
    let max_p = preds.last().copied().unwrap_or(0);
    preds.extend([0, max_p + 1]);
    let max_o = spo.iter().map(|t| t.2).max().unwrap_or(0);
    let objects_of = |s: u32, p: u32| -> Vec<u32> {
        subjects.get(&s).map_or(Vec::new(), |rows| {
            rows.iter().filter(|r| r.0 == p).map(|r| r.1).collect()
        })
    };
    let mut rng = Rng(seed);
    let probes = 3000;
    for _ in 0..probes {
        let s = rng.below(sr.n_ids as u64 + 3) as u32;
        let p = preds[rng.below(preds.len() as u64) as usize];
        let want = objects_of(s, p);
        assert_eq!(so.objects(s, p).unwrap(), want, "probe ({s}, {p})");
        let o = if !want.is_empty() && rng.below(2) == 0 {
            want[rng.below(want.len() as u64) as usize]
        } else {
            rng.below(max_o as u64 + 2) as u32
        };
        assert_eq!(
            so.contains(s, p, o).unwrap(),
            want.contains(&o),
            "probe ({s}, {p}, {o})"
        );
    }

    // 5. Column scans: every predicate of every shape.
    let mut cols: HashMap<(u32, u32), Vec<(u32, u32)>> = HashMap::new();
    for &(r, (s, p, o)) in &scan {
        if r != esc {
            cols.entry((r, p)).or_default().push((s, o));
        }
    }
    let mut multi_columns = 0;
    for (i, sh) in table.iter().enumerate() {
        let r = i as u32 + 1;
        for &(p, multi) in &sh.preds {
            let got: Vec<(u32, u32)> = so.column(r, p).collect::<Result<_, _>>().unwrap();
            assert_eq!(got, cols[&(r, p)], "column ({r}, {p})");
            multi_columns += multi as usize;
        }
        let absent = (0..=max_p + 1)
            .find(|&p| sh.column_of(p).is_none())
            .unwrap();
        assert_eq!(so.column(r, absent).count(), 0, "column ({r}, {absent})");
    }
    for r in [0, esc, esc + 1, u32::MAX] {
        assert_eq!(so.column(r, preds[0]).count(), 0, "column of rank {r}");
    }

    // 6. What `rete verify` runs.
    let (n, problems) = check_shapes(&SliceReader::new(file)).unwrap();
    assert!(problems.is_empty(), "check_shapes: {problems:?}");
    assert_eq!(n, subjects.len());

    // 7. The parts add up to the sections.
    let lb = so.layout_bytes().unwrap();
    let (_, front) = read_front(&SliceReader::new(file)).unwrap();
    let len = |k| front.section(k).map_or(0, |s| s.len);
    assert_eq!(lb.map + lb.groups + lb.escape, len(kind::SHAPE_DATA));
    assert_eq!(
        lb.table + lb.map_leaves + lb.tile_leaves,
        len(kind::SHAPE_LEAVES)
    );

    // 8. Batched star scans: everything, each predicate, the first two and
    //    three predicates of the most used shapes, a predicate no one has.
    let mut sets: Vec<Vec<u32>> = vec![Vec::new()];
    sets.extend(
        preds
            .iter()
            .filter(|&&p| p > 0 && p <= max_p)
            .take(40)
            .map(|&p| vec![p]),
    );
    for sh in table.iter().take(4) {
        for k in [2usize, 3] {
            if sh.preds.len() >= k {
                sets.push(sh.preds.iter().rev().take(k).map(|x| x.0).collect());
            }
        }
    }
    sets.push(vec![max_p + 1]);
    for (n, set) in sets.iter().enumerate() {
        let batch = 1 + rng.below(if n % 2 == 0 { 64 } else { 1 << 16 });
        let mut got: Vec<(u32, Vec<Vec<u32>>)> = Vec::new();
        let mut esc_rows: BTreeMap<u32, Vec<(u32, u32)>> = BTreeMap::new();
        let mut prev_rank = 0u32;
        for item in so.star(set, batch).unwrap() {
            match item.unwrap() {
                StarItem::Part(part) => {
                    assert!(part.rank >= prev_rank, "star parts out of shape order");
                    prev_rank = part.rank;
                    let shape = &table[part.rank as usize - 1];
                    for (i, &s) in part.subjects().iter().enumerate() {
                        let cols: Vec<Vec<u32>> = if set.is_empty() {
                            (0..shape.preds.len())
                                .map(|c| part.objects(c, i).unwrap().to_vec())
                                .collect()
                        } else {
                            (0..set.len())
                                .map(|c| part.objects(c, i).unwrap().to_vec())
                                .collect()
                        };
                        if set.is_empty() {
                            let mut rows = Vec::new();
                            for (c, objs) in cols.iter().enumerate() {
                                rows.extend(objs.iter().map(|&o| (shape.preds[c].0, o)));
                            }
                            got.push((s, vec![rows.iter().flat_map(|r| [r.0, r.1]).collect()]));
                        } else {
                            got.push((s, cols));
                        }
                    }
                }
                StarItem::Escape(rows) => {
                    for (s, p, o) in rows {
                        esc_rows.entry(s).or_default().push((p, o));
                    }
                }
            }
        }
        let shape_of_rows = |s: u32, rows: &[(u32, u32)]| -> Option<(u32, Vec<Vec<u32>>)> {
            if set.is_empty() {
                return Some((s, vec![rows.iter().flat_map(|r| [r.0, r.1]).collect()]));
            }
            let cols: Vec<Vec<u32>> = set
                .iter()
                .map(|&p| rows.iter().filter(|r| r.0 == p).map(|r| r.1).collect())
                .collect();
            cols.iter().all(|c| !c.is_empty()).then_some((s, cols))
        };
        for (s, rows) in &esc_rows {
            assert_eq!(rank[s], esc, "escape rows of a subject in a shape");
            got.extend(shape_of_rows(*s, rows));
        }
        let mut want: Vec<(u32, Vec<Vec<u32>>)> = subjects
            .iter()
            .filter_map(|(&s, rows)| shape_of_rows(s, rows))
            .collect();
        got.sort();
        want.sort();
        assert_eq!(got, want, "star scan of {set:?}");
    }

    Report {
        subjects: subjects.len(),
        triples: spo.len(),
        shapes: sr.n_shapes,
        escaped: sr.esc_subjects,
        tiles: sr.n_tiles,
        groups: sr.n_groups,
        escape_tiles: sr.n_escape,
        map_blocks: sr.n_blocks,
        tile_leaves: sr.tile_leaves.len(),
        multi_columns,
        probes,
    }
}

/// Build `quads` with and without the shape order: the shaped file passes the
/// harness, and answers every SPARQL query in `queries` as the plain one does
/// (the engine does not read the shape order yet; nothing else changed).
fn round_trip(quads: Vec<RawQuad>, opts: ShapeOpts, seed: u64) -> Report {
    let v5 = v5_image(quads);
    let plain = convert_image(&v5, WriteOpts::default().with_shapes(None)).unwrap();
    let shaped = convert_image(&v5, WriteOpts::default().with_shapes(Some(opts))).unwrap();
    assert_eq!(plain[4], VERSION, "no switch, no 0x09");
    let rep = harness(&shaped, seed);
    // The other layout holds the same rows.
    let other = ShapeOpts {
        layout: 3 - opts.layout,
        ..opts
    };
    let shaped2 = convert_image(&v5, WriteOpts::default().with_shapes(Some(other))).unwrap();
    let rep2 = harness(&shaped2, seed + 1);
    assert_eq!(
        (rep2.subjects, rep2.triples, rep2.shapes, rep2.escaped),
        (rep.subjects, rep.triples, rep.shapes, rep.escaped)
    );
    let (a, b) = (Rete::open(&plain).unwrap(), Rete::open(&shaped).unwrap());
    for q in [
        "SELECT ?s ?p ?o WHERE { ?s ?p ?o }",
        "SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }",
        "SELECT ?p (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?p",
    ] {
        assert_eq!(rows(&a, q), rows(&b, q), "{q}");
    }
    rep
}

fn rows(rete: &Rete, q: &str) -> Vec<String> {
    match eval_query(rete, q).unwrap_or_else(|e| panic!("{q}: {e}")) {
        QueryOutput::Select(_, rows) => {
            let mut v: Vec<String> = rows.into_iter().map(|b| format!("{b:?}")).collect();
            v.sort();
            v
        }
        other => panic!("unexpected output {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

#[test]
fn one_shape_cut_into_many_tiles_groups_and_blocks() {
    let mut q = Vec::new();
    for i in 0..600u64 {
        let s = iri(&format!("s/{i:04}"));
        q.push(quad(&s, TYPE, &iri("C")));
        q.push(quad(&s, &iri("name"), &lit(&format!("name {i}"))));
        q.push(quad(&s, &iri("n"), &int(i * 7919 % 1000)));
    }
    let opts = ShapeOpts {
        group_cap: 200,
        leaf_target: 64,
        ..small()
    };
    let r = round_trip(q, opts, 1);
    eprintln!("{r:?}");
    assert_eq!((r.shapes, r.escaped), (1, 0));
    assert!(r.tiles > 1 && r.groups > 1 && r.map_blocks > 1 && r.tile_leaves > 1);
}

#[test]
fn thousands_of_shapes() {
    // 2,048 predicate sets (11 optional predicates), 9 subjects each.
    let mut q = Vec::new();
    for i in 0..2048u64 * 9 {
        let s = iri(&format!("s/{i:06}"));
        let k = i % 2048;
        q.push(quad(&s, TYPE, &iri(&format!("C{}", i % 3))));
        for b in 0..11 {
            if k >> b & 1 == 1 {
                q.push(quad(&s, &iri(&format!("p{b:02}")), &int(i % 97 + b)));
            }
        }
    }
    let r = round_trip(q, ShapeOpts::default(), 2);
    eprintln!("{r:?}");
    assert_eq!((r.shapes, r.escaped), (2048, 0));
}

#[test]
fn every_subject_escaped() {
    // Every subject its own predicate set: nothing enters the table.
    let mut q = Vec::new();
    for i in 0..300u64 {
        let s = iri(&format!("s/{i:04}"));
        q.push(quad(&s, &iri(&format!("only/{i}")), &int(i)));
        q.push(quad(&s, &iri("name"), &lit(&format!("n{i}"))));
    }
    let r = round_trip(q, small(), 3);
    assert_eq!((r.shapes, r.escaped, r.tiles), (0, 300, 0));

    // One shape, every subject over the tile budget.
    let mut q = Vec::new();
    for i in 0..60u64 {
        let s = iri(&format!("s/{i:04}"));
        for k in 0..60 {
            q.push(quad(
                &s,
                &iri("item"),
                &iri(&format!("o/{}", (i * 31 + k * 97) % 5000)),
            ));
        }
    }
    let opts = ShapeOpts {
        tile_budget: 24,
        ..small()
    };
    let r = round_trip(q, opts, 4);
    assert_eq!((r.shapes, r.escaped), (0, 60));
    assert!(r.escape_tiles > 60, "big subjects span escape tiles: {r:?}");
}

#[test]
fn multi_valued_predicates_share_objects() {
    // Objects repeat across a subject's predicates and across subjects; the
    // same predicate is single for some subjects and multi for others.
    let mut q = Vec::new();
    for i in 0..800u64 {
        let s = iri(&format!("s/{i:04}"));
        let k = 1 + i % 4;
        for j in 0..k {
            let o = iri(&format!("o/{}", (i + j) % 13));
            q.push(quad(&s, &iri("a"), &o));
            if j % 2 == 0 {
                q.push(quad(&s, &iri("b"), &o));
            }
            if i % 5 == 0 {
                q.push(quad(&s, &iri("c"), &o));
            }
        }
        q.push(quad(
            &s,
            &iri("d"),
            &lit(if i % 2 == 0 { "x" } else { "y" }),
        ));
        if i % 7 == 0 {
            // The subject as its own object.
            q.push(quad(&s, &iri("a"), &s));
        }
    }
    let r = round_trip(q, small(), 5);
    eprintln!("{r:?}");
    assert!(r.shapes >= 4 && r.multi_columns > 0, "{r:?}");
}

#[test]
fn subjects_at_tile_boundaries_and_oversize_subjects() {
    // One shape with sizes from a few bytes to near the budget, so tiles cut
    // at every place a subject can end; three subjects many times the budget.
    let mut q = Vec::new();
    for i in 0..400u64 {
        let s = iri(&format!("s/{i:04}"));
        q.push(quad(&s, TYPE, &iri("C")));
        for k in 0..(2 + i % 30) {
            q.push(quad(
                &s,
                &iri("item"),
                &iri(&format!("o/{}", (i * 7 + k * 101) % 9000)),
            ));
        }
    }
    for i in 0..3u64 {
        let s = iri(&format!("big/{i}"));
        q.push(quad(&s, TYPE, &iri("C")));
        for k in 0..3000u64 {
            q.push(quad(
                &s,
                &iri("item"),
                &iri(&format!("o/{}", (k * 3 + i) % 9000)),
            ));
        }
    }
    let r = round_trip(q, small(), 6);
    eprintln!("{r:?}");
    assert!(
        r.tiles > 20 && r.escaped >= 3 && r.escape_tiles > 3,
        "{r:?}"
    );
}

#[test]
fn blank_nodes_and_quoted_triples_as_subjects_and_objects() {
    let mut q = Vec::new();
    for i in 0..500u64 {
        let s = match i % 3 {
            0 => format!("_:b{i}"),
            1 => format!("<<<http://ex/s/{i}> <http://ex/says> \"{i}\">>"),
            _ => iri(&format!("s/{i}")),
        };
        q.push(quad(&s, TYPE, &iri(&format!("C{}", i % 2))));
        let o = match i % 4 {
            0 => format!("_:b{}", (i + 3) % 500),
            1 => format!("<<<http://ex/s/{}> <http://ex/p> <http://ex/o>>>", i % 50),
            2 => format!("\"{i}\"@en"),
            _ => int(i),
        };
        q.push(quad(&s, &iri("v"), &o));
        if i % 2 == 0 {
            q.push(quad(&s, &iri("w"), &format!("_:b{}", i % 17)));
        }
    }
    let r = round_trip(q, small(), 7);
    assert!(r.shapes >= 2, "{r:?}");
}

#[test]
fn named_graphs_are_left_to_the_quad_index() {
    // Shape order covers the default graph only; the named graphs answer as
    // before (round_trip compares GRAPH queries with the plain file).
    let mut q = Vec::new();
    for i in 0..600u64 {
        let s = iri(&format!("s/{i:04}"));
        let g = match i % 3 {
            0 => None,
            1 => Some(iri("g/1")),
            _ => Some(iri(&format!("g/{}", i % 11))),
        };
        q.push((s.clone(), TYPE.to_string(), iri("C"), g.clone()));
        q.push((s, iri("name"), lit(&format!("{i}")), g));
    }
    let defaults = q.iter().filter(|x| x.3.is_none()).count();
    let r = round_trip(q, small(), 8);
    assert_eq!(r.triples, defaults);
}

#[test]
fn an_empty_default_graph() {
    let mut q = Vec::new();
    for i in 0..100u64 {
        let s = iri(&format!("s/{i}"));
        q.push((s, iri("p"), int(i), Some(iri("g"))));
    }
    let r = round_trip(q, small(), 9);
    assert_eq!((r.subjects, r.triples, r.shapes, r.tiles), (0, 0, 0, 0));
}

/// Random graphs, random geometry, fixed seeds.
#[test]
fn random_round_trips() {
    let mut total = Report::default();
    for seed in 0..40u64 {
        let mut rng = Rng(seed * 7 + 11);
        let n_subjects = 1 + rng.below(400);
        let n_preds = 1 + rng.below(10);
        let templates: Vec<Vec<u64>> = (0..1 + rng.below(8))
            .map(|_| (0..n_preds).filter(|_| rng.below(2) == 0).collect())
            .collect();
        let graphs = rng.below(3) == 0;
        let mut q = Vec::new();
        for i in 0..n_subjects {
            let s = match rng.below(10) {
                0 => format!("_:b{i}"),
                1 => format!("<<<http://ex/s/{i}> <http://ex/p0> <http://ex/o/1>>>"),
                _ => iri(&format!("s/{i}")),
            };
            let preds: Vec<u64> = if rng.below(5) == 0 {
                (0..n_preds).filter(|_| rng.below(3) == 0).collect()
            } else {
                templates[rng.below(templates.len() as u64) as usize].clone()
            };
            let preds = if preds.is_empty() { vec![0] } else { preds };
            for p in preds {
                let k = match rng.below(6) {
                    0 => 2 + rng.below(5),
                    1 if rng.below(20) == 0 => 50 + rng.below(400),
                    _ => 1,
                };
                for _ in 0..k {
                    let o = match rng.below(5) {
                        0 => int(rng.below(30)),
                        1 => lit(&format!("v{}", rng.below(200))),
                        2 => format!("_:b{}", rng.below(n_subjects)),
                        _ => iri(&format!("o/{}", rng.below(60))),
                    };
                    let g =
                        (graphs && rng.below(4) == 0).then(|| iri(&format!("g/{}", rng.below(3))));
                    q.push((s.clone(), iri(&format!("p{p}")), o, g));
                }
            }
        }
        let opts = ShapeOpts {
            tile_budget: 16 + rng.below(4000) as usize,
            group_cap: 64 + rng.below(1 << 16),
            block_ids: 1 + rng.below(300) as u32,
            leaf_target: 32 + rng.below(1 << 14) as usize,
            layout: 1 + (seed % 2) as u8,
            ..ShapeOpts::default()
        };
        let r = round_trip(q, opts, seed);
        total.subjects += r.subjects;
        total.triples += r.triples;
        total.shapes += r.shapes;
        total.escaped += r.escaped;
        total.tiles += r.tiles;
        total.groups += r.groups;
        total.escape_tiles += r.escape_tiles;
        total.probes += r.probes;
    }
    eprintln!("40 random round trips: {total:?}");
    assert!(total.shapes > 40 && total.escaped > 0 && total.tiles > 40);
}

// ---------------------------------------------------------------------------
// The writer's paths and the file
// ---------------------------------------------------------------------------

fn fixture() -> Vec<RawQuad> {
    let mut q = Vec::new();
    for i in 0..1500u64 {
        let s = iri(&format!("s/{i:05}"));
        q.push(quad(&s, TYPE, &iri(&format!("C{}", i % 3))));
        q.push(quad(&s, &iri("name"), &lit(&format!("name {i}"))));
        if i % 2 == 0 {
            q.push(quad(&s, &iri("year"), &int(1990 + i % 30)));
        }
        for k in 0..(i % 3) {
            q.push(quad(
                &s,
                &iri("cites"),
                &iri(&format!("s/{:05}", (i * 31 + k) % 1500)),
            ));
        }
        if i % 400 == 0 {
            for k in 0..500u64 {
                q.push(quad(&s, &iri("item"), &int(k)));
            }
        }
        if i % 100 == 1 {
            q.push(quad(&s, &iri(&format!("rare/{i}")), &int(i)));
        }
    }
    q
}

#[test]
fn the_rewrite_path_writes_the_same_file_and_keeps_an_order() {
    let v5 = v5_image(fixture());
    let plain = convert_image(&v5, WriteOpts::default().with_shapes(None)).unwrap();
    let shaped = convert_image(&v5, WriteOpts::default().with_shapes(Some(small()))).unwrap();
    // 0x08 in, shape order out (what `rete convert --subject-layout shape` does).
    let mut out = std::io::Cursor::new(Vec::new());
    rewrite(
        &SliceReader::new(&plain),
        &mut out,
        WriteOpts::default().with_shapes(Some(small())),
    )
    .unwrap();
    assert!(out.get_ref() == &shaped, "rewrite and convert disagree");
    // 0x09 in: the order is carried whatever the switch says.
    for s in [None, Some(ShapeOpts::default())] {
        let mut again = std::io::Cursor::new(Vec::new());
        rewrite(
            &SliceReader::new(&shaped),
            &mut again,
            WriteOpts::default().with_shapes(s),
        )
        .unwrap();
        assert!(
            again.get_ref() == &shaped,
            "a rewrite of a 0x09 file changed it"
        );
    }
    harness(&shaped, 10);
}

#[test]
fn the_header_the_card_and_the_footer_say_0x09() {
    let v5 = assemble_dataset_opts(fixture(), &AssembleOptions::sectioned(), |_, _| {
        br#"{"format_version":5,"name":"t"}"#.to_vec()
    })
    .0;
    let plain = convert_image(&v5, WriteOpts::default().with_shapes(None)).unwrap();
    let shaped = convert_image(&v5, WriteOpts::default().with_shapes(Some(small()))).unwrap();
    let (hp, rp) = read_front(&SliceReader::new(&plain)).unwrap();
    let (hs, rs) = read_front(&SliceReader::new(&shaped)).unwrap();
    assert_eq!((hp.version, hs.version), (VERSION, VERSION_09));
    assert!(!hp.has(P_SHAPES));
    assert!(hs.has(P_SHAPES));
    assert_eq!(hs.flags, hp.flags, "no header flag changes");
    assert_eq!(
        hs.presence & !P_SHAPES,
        hp.presence,
        "no other presence bit changes"
    );
    assert_eq!(
        &shaped[shaped.len() - 8..],
        &[VERSION_09, 0, 0, 0, b'R', b'E', b'T', b'E']
    );
    assert!(rp.unit(tag::SHAPES).is_none() && rs.unit(tag::SHAPES).is_some());
    assert!(rp.section(kind::SHAPE_LEAVES).is_none());
    assert!(rs.section(kind::SHAPE_LEAVES).is_some() && rs.section(kind::SHAPE_DATA).is_some());
    // Every other section is the plain file's, byte for byte.
    for sp in &rp.sections {
        let ss = rs.section(sp.kind).unwrap();
        assert_eq!(ss.digest, sp.digest, "section {}", kind::name(sp.kind));
    }
    assert_ne!(hs.content_hash, hp.content_hash);
    let card = |b: &[u8]| {
        let r = Rete::open(b).unwrap();
        String::from_utf8(r.v06().unwrap().card().unwrap().unwrap()).unwrap()
    };
    assert!(card(&plain).contains("\"format_version\":8"));
    assert!(card(&shaped).contains("\"format_version\":9"));
}

#[test]
fn headers_that_lie_about_the_shape_order_are_refused() {
    let v5 = v5_image(fixture());
    let plain = convert_image(&v5, WriteOpts::default().with_shapes(None)).unwrap();
    let shaped = convert_image(&v5, WriteOpts::default().with_shapes(Some(small()))).unwrap();
    let refused = |b: &[u8], what: &str| {
        let e = Rete::open(b)
            .err()
            .unwrap_or_else(|| panic!("{what}: opened"));
        e.to_string()
    };
    // The presence bit on an older version.
    let mut m = shaped.clone();
    m[4] = VERSION;
    assert!(Header06::from_bytes(&m[..128]).is_err());
    refused(&m, "presence bit on 0x08");
    // The presence bit without a shape root.
    let mut m = plain.clone();
    m[4] = VERSION_09;
    let p = u16::from_le_bytes([m[78], m[79]]) | P_SHAPES;
    m[78..80].copy_from_slice(&p.to_le_bytes());
    refused(&m, "presence bit without a root");
    // A shape root without the presence bit.
    let mut m = shaped.clone();
    let p = u16::from_le_bytes([m[78], m[79]]) & !P_SHAPES;
    m[78..80].copy_from_slice(&p.to_le_bytes());
    refused(&m, "root without the presence bit");
    // A newer generation is refused by name.
    let mut m = shaped.clone();
    m[4] = 0x0a;
    let e = refused(&m, "0x0a");
    assert!(e.contains("0x0a") && e.contains("0x05..=0x09"), "{e}");
}

// ---------------------------------------------------------------------------
// Lazy reads
// ---------------------------------------------------------------------------

/// A reader over bytes that counts reads, and can refuse or shorten every
/// read that reaches past `cut`.
struct Rec {
    data: Vec<u8>,
    reads: AtomicU64,
    bytes: AtomicU64,
    cut: AtomicU64,
    /// 0 serve, 1 error, 2 serve short.
    mode: AtomicU64,
}

impl Rec {
    fn new(data: &[u8]) -> Arc<Rec> {
        Arc::new(Rec {
            data: data.to_vec(),
            reads: AtomicU64::new(0),
            bytes: AtomicU64::new(0),
            cut: AtomicU64::new(u64::MAX),
            mode: AtomicU64::new(0),
        })
    }
    fn counts(&self) -> (u64, u64) {
        (
            self.reads.swap(0, Ordering::Relaxed),
            self.bytes.swap(0, Ordering::Relaxed),
        )
    }
}

impl RangeReader for Rec {
    fn len(&self) -> u64 {
        self.data.len() as u64
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        self.bytes.fetch_add(len, Ordering::Relaxed);
        let cut = self.cut.load(Ordering::Relaxed);
        let end = offset + len;
        let mode = self.mode.load(Ordering::Relaxed);
        let end = if end > cut && mode != 0 {
            if mode == 1 {
                return Err(std::io::Error::other("refused"));
            }
            cut.max(offset)
        } else {
            end
        };
        self.data
            .get(offset as usize..end as usize)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "oob"))
    }
    fn is_local(&self) -> bool {
        true
    }
}

fn spo_rows(file: &[u8]) -> BTreeMap<u32, Vec<(u32, u32)>> {
    let r = Rete::open(file).unwrap();
    let mut spo = r.default_index().match_pattern((None, None, None));
    spo.sort_unstable();
    by_subject(&spo)
}

/// A bound subject on a lazy open reads its map block, its tile leaf (both
/// cached for the session) and its frames in one batch: at most `S` plus one
/// range per predicate, fewer when frames are adjacent.
#[test]
fn a_bound_subject_reads_a_few_ranges() {
    for layout in [1u8, 2] {
        bound_subject_reads(layout);
    }
}

fn bound_subject_reads(layout: u8) {
    let file = build(
        fixture(),
        Some(ShapeOpts {
            layout,
            ..ShapeOpts::default()
        }),
    );
    let truth = spo_rows(&file);
    let rec = Rec::new(&file);
    let rete = Rete::open_ranged_lazy_with(rec.clone(), 4096).unwrap();
    let so = rete.shape_order().unwrap().unwrap();
    let keys: Vec<u32> = truth.keys().copied().collect();
    // Cold: the first lookups also read the leaves and the map block.
    rec.counts();
    let mut rng = Rng(12);
    let (mut cold, mut warm) = ((0u64, 0u64), (0u64, 0u64));
    for i in 0..200 {
        let s = keys[rng.below(keys.len() as u64) as usize];
        let got = so.subject(s).unwrap();
        assert_eq!(&got, &truth[&s]);
        let (n, b) = rec.counts();
        let k = by_predicate(&got).len() as u64;
        let bound = match so.shape_of(s).unwrap() {
            // Layout 2: the run is one range.
            _ if layout == 2 => 1,
            SubjectShape::Shape(_) => 1 + k,
            _ => 4,
        };
        rec.counts();
        if i < 20 {
            cold = (cold.0 + n, cold.1 + b);
        } else if i == 20 {
            // Warm every leaf and map block, then measure.
            for &s in &keys {
                so.subject(s).unwrap();
            }
            rec.counts();
        } else {
            assert!(n <= bound, "subject {s}: {n} reads for {k} predicates");
            warm = (warm.0 + n, warm.1 + b);
        }
    }
    eprintln!("layout {layout}: cold: {cold:?} (20 lookups), warm: {warm:?} (179 lookups)");
}

/// Counts round trips: a batch of ranges is one.
struct Trips(Arc<Rec>, AtomicU64);

impl Trips {
    fn new(file: &[u8]) -> Arc<Trips> {
        Arc::new(Trips(Rec::new(file), AtomicU64::new(0)))
    }
    fn take(&self) -> u64 {
        self.1.swap(0, Ordering::Relaxed)
    }
}

impl RangeReader for Trips {
    fn len(&self) -> u64 {
        self.0.len()
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        self.1.fetch_add(1, Ordering::Relaxed);
        self.0.read_at(offset, len)
    }
    fn read_many(&self, ranges: &[(u64, u64)]) -> std::io::Result<Vec<Vec<u8>>> {
        self.1.fetch_add(1, Ordering::Relaxed);
        ranges.iter().map(|&(o, l)| self.0.read_at(o, l)).collect()
    }
}

/// `prefetch` takes the round trips of a batch of lookups: at most one for the
/// map blocks' leaves each, one for the blocks, one for the tile leaves, one for
/// the frames, and then the lookups read nothing. Their answers are the file's
/// own, whatever the batch held, and a batch that failed or that the cap cut
/// short only leaves more for the lookups to read.
#[test]
fn a_prefetched_batch_of_lookups_reads_once() {
    let file = build(
        fixture(),
        Some(ShapeOpts {
            leaf_target: 1 << 16,
            ..small()
        }),
    );
    let truth = spo_rows(&file);
    let n_ids = truth.keys().last().unwrap() + 50;
    let preds: BTreeSet<u32> = truth.values().flatten().map(|r| r.0).collect();
    let preds: Vec<u32> = preds.into_iter().take(4).collect();
    let open = || {
        let t = Trips::new(&file);
        let so = Rete::open_ranged_lazy_with(t.clone(), 4096).unwrap();
        t.take();
        (t, so)
    };
    let objects = |s: u32, p: u32| -> Vec<u32> {
        let mut v: Vec<u32> = truth
            .get(&s)
            .into_iter()
            .flatten()
            .filter(|r| r.0 == p)
            .map(|r| r.1)
            .collect();
        v.sort_unstable();
        v
    };
    // Every id, some past the last: absent, escaped and shaped subjects.
    let want: Vec<(u32, Option<u32>)> = (1..=n_ids).map(|s| (s, Some(preds[0]))).collect();
    let ask = |so: &ShapeOrder<'_>, ps: &[u32]| {
        for s in 1..=n_ids {
            for &p in ps {
                let mut got = so.objects(s, p).unwrap();
                got.sort_unstable();
                assert_eq!(got, objects(s, p), "subject {s}, predicate {p}");
            }
        }
    };

    // One by one, as it was, for comparison.
    let (t, r) = open();
    ask(&r.shape_order().unwrap().unwrap(), &preds);
    let alone = t.take();

    // As a join asks: the other predicates only for the subjects the first one
    // kept. A subject without it is gone from the join, so the batch skips it.
    let (t, r) = open();
    let so = r.shape_order().unwrap().unwrap();
    so.prefetch(&want, &preds[1..], u64::MAX).unwrap();
    let batch = t.take();
    assert!(batch <= 6, "{batch} round trips for one batch");
    assert!(alone > 10 * batch, "{alone} alone, {batch} together");
    let mut kept = 0;
    for s in 1..=n_ids {
        let mut first = so.objects(s, preds[0]).unwrap();
        first.sort_unstable();
        assert_eq!(first, objects(s, preds[0]), "subject {s}");
        if first.is_empty() {
            continue;
        }
        kept += 1;
        for &p in &preds[1..] {
            let mut got = so.objects(s, p).unwrap();
            got.sort_unstable();
            assert_eq!(got, objects(s, p), "subject {s}, predicate {p}");
        }
    }
    assert!(kept > 100, "{kept} subjects have the first predicate");
    assert_eq!(t.take(), 0, "a lookup read what the batch had");

    // Whole subjects.
    let (t, r) = open();
    let so = r.shape_order().unwrap().unwrap();
    let whole: Vec<_> = (1..=n_ids).map(|s| (s, None)).collect();
    so.prefetch(&whole, &[], u64::MAX).unwrap();
    t.take();
    for s in 1..=n_ids {
        let want = truth.get(&s).cloned().unwrap_or_default();
        assert_eq!(so.subject(s).unwrap(), want);
    }
    assert_eq!(t.take(), 0);

    // Cut short by the cap, and refused: the lookups read the rest themselves.
    let (_, r) = open();
    let so = r.shape_order().unwrap().unwrap();
    so.prefetch(&want, &preds[1..], 2000).unwrap();
    ask(&so, &preds);
    let (t, r) = open();
    let so = r.shape_order().unwrap().unwrap();
    t.0.cut.store(0, Ordering::Relaxed);
    for mode in [1, 2] {
        t.0.mode.store(mode, Ordering::Relaxed);
        assert!(so.prefetch(&want, &preds[1..], u64::MAX).is_err());
    }
    t.0.mode.store(0, Ordering::Relaxed);
    ask(&so, &preds);
}

/// The join's probe window reaches `prefetch`: the probes it was told about
/// read nothing.
#[test]
fn a_probe_window_reads_the_shape_order_in_one_go() {
    let file = build(fixture(), Some(small()));
    let truth = spo_rows(&file);
    let t = Trips::new(&file);
    let rete = Rete::open_ranged_lazy_with(t.clone(), 4096).unwrap();
    let index = rete.default_index();
    let pats: Vec<crate::index::Pattern> = truth
        .iter()
        .map(|(&s, rows)| (Some(s), Some(rows[0].0), None))
        .collect();
    index.prefetch_probe_tiles(&pats);
    assert!(t.take() > 0);
    for &pat in &pats {
        let got = index.match_pattern(pat).len();
        let rows = &truth[&pat.0.unwrap()];
        assert_eq!(got, rows.iter().filter(|r| Some(r.0) == pat.1).count());
    }
    assert_eq!(t.take(), 0);
}

/// Conversions that share a scratch folder do not share a scratch file: each
/// writes what it writes alone. They did, and one could end well with another's
/// bytes in its output.
#[test]
fn conversions_sharing_a_scratch_folder_keep_apart() {
    let dir = std::env::temp_dir().join(format!("rete-shape-scratch-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let images: Vec<Vec<u8>> = (0..4usize)
        .map(|k| v5_image(fixture().into_iter().skip(k * 700).collect()))
        .collect();
    let alone: Vec<Vec<u8>> = images
        .iter()
        .map(|i| convert_image(i, WriteOpts::default().with_shapes(Some(small()))).unwrap())
        .collect();
    // A round starts when every thread is at the barrier, so a thread never
    // leaves early: it counts what went wrong and the test fails at the end.
    let start = std::sync::Barrier::new(images.len());
    let wrong = AtomicU64::new(0);
    std::thread::scope(|sc| {
        for (image, alone) in images.iter().zip(&alone) {
            let (dir, start, wrong) = (&dir, &start, &wrong);
            sc.spawn(move || {
                for _ in 0..8 {
                    start.wait();
                    let opts = WriteOpts::default()
                        .with_shapes(Some(small()))
                        .with_spill_dir(Some(dir.clone()));
                    if convert_image(image, opts).ok().as_ref() != Some(alone) {
                        wrong.fetch_add(1, Ordering::Relaxed);
                    }
                }
            });
        }
    });
    let wrong = wrong.load(Ordering::Relaxed);
    assert_eq!(wrong, 0, "{wrong} of 32 conversions failed or differ");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0, "scratch left");
    std::fs::remove_dir_all(&dir).unwrap();
}

/// A read that fails or comes back short is an error, never fewer rows.
#[test]
fn failed_and_short_reads_are_errors() {
    for opts in [small(), small2()] {
        failed_and_short_reads(opts);
    }
}

fn failed_and_short_reads(opts: ShapeOpts) {
    let file = build(fixture(), Some(opts));
    let truth = spo_rows(&file);
    let (h, root) = read_front(&SliceReader::new(&file)).unwrap();
    let data = root.section(kind::SHAPE_DATA).unwrap().abs(&h).unwrap();
    let scan_truth: Vec<(u32, Row)> = {
        let r = SliceReader::new(&file);
        let so = ShapeOrder::open(&r, &h, &root).unwrap().unwrap();
        so.scan().collect::<Result<_, _>>().unwrap()
    };
    let mut rng = Rng(13);
    for mode in [1u64, 2] {
        for step in 0..24u64 {
            let cut = data.offset + data.len * step / 24;
            let rec = Rec::new(&file);
            rec.cut.store(cut, Ordering::Relaxed);
            rec.mode.store(mode, Ordering::Relaxed);
            let so = ShapeOrder::open(&*rec, &h, &root).unwrap().unwrap();
            // Lookups: the whole answer or an error.
            for _ in 0..60 {
                let s = *truth
                    .keys()
                    .nth(rng.below(truth.len() as u64) as usize)
                    .unwrap();
                if let Ok(rows) = so.subject(s) {
                    assert_eq!(rows, truth[&s], "mode {mode} cut {cut}: subject {s}");
                }
            }
            // The scan: a prefix of the truth, then an error if it stopped early.
            let mut got = Vec::new();
            let mut failed = false;
            for x in so.scan() {
                match x {
                    Ok(x) => got.push(x),
                    Err(_) => failed = true,
                }
            }
            assert!(
                scan_truth.starts_with(&got),
                "mode {mode} cut {cut}: the scan strayed"
            );
            assert!(
                failed || got.len() == scan_truth.len(),
                "mode {mode} cut {cut}: a short scan without an error"
            );
            if step == 0 {
                assert!(failed, "the whole section refused, the scan must fail");
            }
            // A star: an error, or all of it.
            if let Some(p) = so.shapes().first().map(|s| s.preds[0].0) {
                let all = |r: &dyn RangeReader| -> Result<usize, FileError> {
                    let so = ShapeOrder::open(r, &h, &root)?.unwrap();
                    let mut n = 0usize;
                    for x in so.star(&[p], 4096)? {
                        n += match x? {
                            StarItem::Part(part) => part.subjects().len(),
                            StarItem::Escape(rows) => rows.len(),
                        };
                    }
                    Ok(n)
                };
                let want = all(&SliceReader::new(&file)).unwrap();
                if let Ok(n) = all(&*rec) {
                    assert_eq!(n, want, "mode {mode} cut {cut}: star");
                }
            }
            // A column: an error, or all of it.
            if let Some((r, p)) = so.shapes().first().map(|s| (1, s.preds[0].0)) {
                let want: Vec<(u32, u32)> = scan_truth
                    .iter()
                    .filter(|x| x.0 == r && x.1 .1 == p)
                    .map(|x| (x.1 .0, x.1 .2))
                    .collect();
                let got: Result<Vec<(u32, u32)>, FileError> = so.column(r, p).collect();
                if let Ok(got) = got {
                    assert_eq!(got, want, "mode {mode} cut {cut}: column");
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Corruption
// ---------------------------------------------------------------------------

/// Everything a reader does with the shape order, results ignored: the point
/// is that it returns.
fn exercise(r: &dyn RangeReader, h: &Header06, root: &Root06, subjects: &[u32]) -> usize {
    let so = match ShapeOrder::open(r, h, root) {
        Ok(Some(so)) => so,
        Ok(None) => return 1,
        Err(_) => return 1,
    };
    let mut errors = 0usize;
    for x in so.scan().take(200_000) {
        errors += x.is_err() as usize;
    }
    for &s in subjects {
        errors += so.subject(s).is_err() as usize;
        errors += so.objects(s, 1).is_err() as usize;
        let _ = so.shape_of(s);
    }
    let shapes: Vec<Shape> = so.shapes().iter().take(4).cloned().collect();
    for (i, sh) in shapes.iter().enumerate() {
        for &(p, _) in sh.preds.iter().take(3) {
            for x in so.column(i as u32 + 1, p).take(100_000) {
                errors += x.is_err() as usize;
            }
        }
    }
    let _ = so.map_values();
    for set in [
        Vec::new(),
        shapes.first().map_or(vec![1], |s| vec![s.preds[0].0]),
    ] {
        match so.star(&set, 1 << 12) {
            Ok(scan) => {
                for x in scan.take(10_000) {
                    errors += x.is_err() as usize;
                }
            }
            Err(_) => errors += 1,
        }
    }
    errors += so.check_run_pointers(8).map_or(1, |v| v.len());
    errors
}

/// Everything the shape order decodes to: the table, the map, the full scan;
/// `None` when any of it fails.
type Content = (Vec<Shape>, Vec<u32>, Vec<(u32, Row)>);

fn content(r: &dyn RangeReader, h: &Header06, root: &Root06) -> Option<Content> {
    let so = ShapeOrder::open(r, h, root).ok()??;
    let scan = so.scan().collect::<Result<Vec<_>, _>>().ok()?;
    Some((so.shapes().to_vec(), so.map_values().ok()?, scan))
}

/// Flip bits across both shape sections: the digests catch every flip, and
/// reading the flipped file through the shape order returns (an error, or
/// an answer the digest marks as wrong): no panic, no out-of-bounds read.
/// `check_shapes` on its own (no digests) catches every flip that changes
/// what the section decodes to.
#[test]
fn flipped_bits_in_the_shape_sections_never_panic() {
    for (opts, seed) in [(small(), 14), (small2(), 16)] {
        flipped_bits_in_the_shape_sections(opts, seed);
    }
}

fn flipped_bits_in_the_shape_sections(opts: ShapeOpts, seed: u64) {
    let file = build(fixture(), Some(opts));
    let (h, root) = read_front(&SliceReader::new(&file)).unwrap();
    let subjects: Vec<u32> = spo_rows(&file).keys().copied().step_by(37).collect();
    let original = content(&SliceReader::new(&file), &h, &root).unwrap();
    let mut rng = Rng(seed);
    let mut flips = 0usize;
    let mut caught_by_check = 0usize;
    let mut benign = 0usize;
    let mut checked = 0usize;
    for k in [kind::SHAPE_LEAVES, kind::SHAPE_DATA] {
        let sec = root.section(k).unwrap().abs(&h).unwrap();
        for i in 0..300u64 {
            let at = (sec.offset + rng.below(sec.len)) as usize;
            let bit = 1u8 << rng.below(8);
            let mut m = file.clone();
            m[at] ^= bit;
            flips += 1;
            let r = SliceReader::new(&m);
            let bad =
                crate::file::verify_ranged_v06(&r, &m[..crate::HEADER_LEN.min(m.len())], None)
                    .unwrap();
            assert!(!bad.is_empty(), "flip at {at} not caught by the digests");
            let run = catch_unwind(AssertUnwindSafe(|| exercise(&r, &h, &root, &subjects)));
            assert!(
                run.is_ok(),
                "panic after flipping bit {bit:#x} at {at} ({})",
                kind::name(k)
            );
            if i % 2 == 0 {
                checked += 1;
                let c = catch_unwind(AssertUnwindSafe(|| check_shapes(&r)));
                let caught = match c {
                    Err(_) => panic!("check_shapes panicked on a flip at {at}"),
                    Ok(Err(_)) => true,
                    Ok(Ok((_, p))) => !p.is_empty(),
                };
                if caught {
                    caught_by_check += 1;
                } else {
                    assert!(
                        content(&r, &h, &root).as_ref() == Some(&original),
                        "a flip of bit {bit:#x} at {at} ({}) changes the content and check_shapes misses it",
                        kind::name(k)
                    );
                    benign += 1;
                }
            }
        }
    }
    eprintln!(
        "layout {}: {flips} flips; check_shapes alone caught {caught_by_check} of {checked}, the other {benign} decode to the same content",
        opts.layout
    );
}

/// A truncated file: every read past the end fails; lookups answer whole or
/// fail.
#[test]
fn a_truncated_file_never_answers_partly() {
    for opts in [small(), small2()] {
        truncated_file(opts);
    }
}

fn truncated_file(opts: ShapeOpts) {
    let file = build(fixture(), Some(opts));
    let truth = spo_rows(&file);
    let (h, root) = read_front(&SliceReader::new(&file)).unwrap();
    let subjects: Vec<u32> = truth.keys().copied().step_by(7).collect();
    for k in [kind::SHAPE_LEAVES, kind::SHAPE_DATA] {
        let sec = root.section(k).unwrap().abs(&h).unwrap();
        for step in 0..=16u64 {
            let cut = (sec.offset + sec.len * step / 16) as usize;
            let m = &file[..cut];
            let r = SliceReader::new(m);
            let run = catch_unwind(AssertUnwindSafe(|| {
                let Ok(Some(so)) = ShapeOrder::open(&r, &h, &root) else {
                    return;
                };
                for &s in &subjects {
                    if let Ok(rows) = so.subject(s) {
                        assert_eq!(rows, truth[&s], "cut {cut}: subject {s}");
                    }
                }
                let _ = check_shapes(&r);
            }));
            assert!(run.is_ok(), "cut at {cut} ({})", kind::name(k));
        }
    }
}

/// The unit root, every bit flipped: decoded or refused, and a decoded one
/// never takes the reader out of bounds.
#[test]
fn flipped_bits_in_the_unit_root_never_panic() {
    for opts in [small(), small2()] {
        flipped_bits_in_the_unit_root(opts);
    }
}

fn flipped_bits_in_the_unit_root(opts: ShapeOpts) {
    let file = build(fixture(), Some(opts));
    let r = SliceReader::new(&file);
    let (h, root) = read_front(&r).unwrap();
    let unit = root.unit(tag::SHAPES).unwrap().to_vec();
    let subjects: Vec<u32> = spo_rows(&file).keys().copied().step_by(97).collect();
    let mut decoded = 0usize;
    for at in 0..unit.len() {
        for bit in 0..8 {
            let mut u = unit.clone();
            u[at] ^= 1 << bit;
            let dec = catch_unwind(|| ShapeRoot::decode(&u));
            let Ok(dec) = dec else {
                panic!("decode panicked with bit {bit} flipped at {at}");
            };
            if dec.is_err() {
                continue;
            }
            decoded += 1;
            if bit % 4 != 0 {
                continue;
            }
            let mut root2 = root.clone();
            for x in root2.units.iter_mut() {
                if x.0 == tag::SHAPES {
                    x.1 = u.clone();
                }
            }
            let run = catch_unwind(AssertUnwindSafe(|| exercise(&r, &h, &root2, &subjects)));
            assert!(run.is_ok(), "panic with root bit {bit} flipped at {at}");
        }
    }
    eprintln!("{} root mutations, {decoded} decoded", unit.len() * 8);
}

/// The decoders on random and truncated input: an error or a value, no panic.
#[test]
fn the_decoders_take_any_bytes() {
    use super::shape::{
        decode_col, decode_map_block, decode_map_leaf, decode_run_block, decode_table,
        decode_tile_leaf, split_prefixed,
    };
    let file = build(fixture(), Some(small()));
    let rete = Rete::open(&file).unwrap();
    let so = rete.shape_order().unwrap().unwrap();
    let table = so.shapes().to_vec();
    let mut rng = Rng(15);
    for i in 0..20_000u64 {
        let len = rng.below(48) as usize;
        let mut b: Vec<u8> = (0..len).map(|_| rng.below(256) as u8).collect();
        if i % 3 == 0 && !b.is_empty() {
            // Small varints: the shapes a decoder's checks are written for.
            b.iter_mut().for_each(|x| *x &= 0x07);
        }
        let n = rng.below(20) as usize;
        let counts: Vec<u32> = (0..n).map(|_| 2 + rng.below(3) as u32).collect();
        let ok = catch_unwind(AssertUnwindSafe(|| {
            let _ = decode_table(&b);
            let _ = decode_map_block(&b, n, 1 + (i % 7) as u32);
            let _ = decode_map_leaf(&b, n);
            let _ = decode_tile_leaf(&b, n, &table);
            let _ = decode_tile_leaf(&b, n, &[]);
            let _ = decode_col(&b, n, None);
            let _ = decode_col(&b, counts.iter().map(|&c| c as usize).sum(), Some(&counts));
            let _ = ShapeRoot::decode(&b);
            let _ = decode_run_block(&b, n, 1 + (i % 5) as u32);
            let _ = split_prefixed(&b);
        }));
        assert!(ok.is_ok(), "a decoder panicked on {b:?} (n {n})");
    }
}

/// `FileError` is what every failure above comes back as; a panic would not.
#[test]
fn a_missing_section_is_an_error() {
    let file = build(fixture(), Some(small()));
    let r = SliceReader::new(&file);
    let (h, mut root) = read_front(&r).unwrap();
    root.sections.retain(|s| s.kind != kind::SHAPE_LEAVES);
    assert!(ShapeOrder::open(&r, &h, &root).is_err());
    let (h, mut root) = read_front(&r).unwrap();
    root.units.retain(|u| u.0 != tag::SHAPES);
    assert!(
        ShapeOrder::open(&r, &h, &root).is_err(),
        "a flagged file without its root"
    );
}
