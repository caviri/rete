//! The id-level edge projection ([`rete_core::edges`]) must give exactly what
//! the string path gives, after decoding: the same edges as `SELECT ?s ?o`,
//! on files with named graphs, blank nodes, literal objects and quoted triples,
//! in either graph layout and over a lazy ranged open.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use rete_core::edges::{
    csr, edge_nodes, edges, for_each_edge_chunk, node_terms, predicate_terms, query_edges, CsrOpts,
    Direction, EdgeCursor, EdgeError, EdgeSpec, GraphScope, IdSpace, NullReason, Nulls, NO_NODE,
};
use rete_core::ingest::{
    assemble_dataset_with_layout, assemble_dataset_with_opts, parse_statements, GraphLayout,
    RawQuad,
};
use rete_core::{
    eval_query_with, BlockCacheReader, Budget, BytesReader, CountingReader, PermSet, PyramidAlgo,
    QueryLimits, QueryOpts, QueryOutput, Rete,
};

const NT: &str = r#"<http://ex/a> <http://ex/knows> <http://ex/b> .
<http://ex/b> <http://ex/knows> <http://ex/c> .
<http://ex/a> <http://ex/likes> <http://ex/c> .
<http://ex/a> <http://ex/likes> <http://ex/b> .
<http://ex/a> <http://ex/name> "Alice" .
<http://ex/a> <http://ex/age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .
<http://ex/a> <http://ex/label> "Alicia"@es .
_:x <http://ex/knows> _:y .
_:y <http://ex/knows> <http://ex/a> .
<http://ex/c> <http://ex/knows> _:x .
<http://ex/snap> <http://ex/inserted> <<( <http://ex/w> <http://ex/title> "T" )>> .
<< <http://ex/a> <http://ex/knows> <http://ex/b> >> <http://ex/certainty> "0.9" .
<< <http://ex/a> <http://ex/knows> <http://ex/b> >> <http://ex/source> <http://ex/wiki> .
<http://ex/d> <http://ex/knows> <http://ex/e> .
<http://ex/e> <http://ex/only> <http://ex/a> .
<http://ex/knows> <http://ex/type> <http://ex/Property> .
"#;

fn iri(s: &str) -> String {
    format!("<http://ex/{s}>")
}

fn quads() -> Vec<RawQuad> {
    let mut q = parse_statements(NT, "nt").unwrap();
    let g = |n: &str| Some(iri(n));
    q.push((iri("a"), iri("knows"), iri("z"), g("g1")));
    q.push((iri("z"), iri("name"), "\"Zed\"".into(), g("g1")));
    // The same triple as the default graph's: once in a union.
    q.push((iri("a"), iri("knows"), iri("b"), g("g1")));
    q.push((iri("z"), iri("knows"), iri("a"), g("g2")));
    q
}

fn image(layout: GraphLayout) -> Vec<u8> {
    assemble_dataset_with_layout(
        quads(),
        false,
        false,
        None,
        PyramidAlgo::Louvain,
        PermSet::ALL,
        layout,
        |_, _| Vec::<u8>::new(),
    )
    .0
}

fn per_graph() -> Rete {
    Rete::open(&image(GraphLayout::PerGraph)).unwrap()
}

fn quad() -> Rete {
    Rete::open(&image(GraphLayout::Quad)).unwrap()
}

fn both() -> Vec<(&'static str, Rete)> {
    vec![("per-graph", per_graph()), ("quad", quad())]
}

/// The string path: `(source, target)` for every row of `query`, sorted.
fn pairs_of(rete: &Rete, query: &str, opts: QueryOpts, a: &str, b: &str) -> Vec<(String, String)> {
    let QueryOutput::Select(_, rows) = eval_query_with(rete, query, opts).unwrap() else {
        panic!("not a select");
    };
    let mut v: Vec<(String, String)> = rows.iter().map(|r| (r[a].clone(), r[b].clone())).collect();
    v.sort();
    v
}

fn decode_pairs(rete: &Rete, src: &[u32], dst: &[u32], nodes: &[u32]) -> Vec<(String, String)> {
    let file = |v: u32| {
        if nodes.is_empty() {
            v
        } else {
            nodes[v as usize]
        }
    };
    let s: Vec<u32> = src.iter().map(|&v| file(v)).collect();
    let d: Vec<u32> = dst.iter().map(|&v| file(v)).collect();
    let ts = node_terms(rete, &s, QueryLimits::NONE).unwrap();
    let td = node_terms(rete, &d, QueryLimits::NONE).unwrap();
    let mut v: Vec<(String, String)> = ts
        .into_iter()
        .zip(td)
        .map(|(a, b)| (a.unwrap(), b.unwrap()))
        .collect();
    v.sort();
    v
}

fn decoded(rete: &Rete, e: &rete_core::edges::Edges) -> Vec<(String, String)> {
    decode_pairs(rete, &e.src, &e.dst, &e.nodes)
}

const ALL_EDGES: &str = "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }";
const UNION: QueryOpts = QueryOpts {
    limits: QueryLimits::NONE,
    reason: false,
    union_default_graph: true,
    quoted_triple_syntax: rete_core::ingest::QuotedTripleSurface::Rdf12,
};
const PLAIN: QueryOpts = QueryOpts {
    limits: QueryLimits::NONE,
    reason: false,
    union_default_graph: false,
    quoted_triple_syntax: rete_core::ingest::QuotedTripleSurface::Rdf12,
};

#[test]
fn the_default_graph_edges_are_the_string_projection() {
    for (layout, rete) in both() {
        let want = pairs_of(&rete, ALL_EDGES, PLAIN, "s", "o");
        assert!(want.len() >= 12, "{layout}: the fixture has edges");
        for ids in [IdSpace::Dense, IdSpace::Dictionary] {
            let e = edges(&rete, &EdgeSpec::new(), ids).unwrap();
            assert_eq!(decoded(&rete, &e), want, "{layout} {ids:?}");
            assert_eq!(e.len(), want.len());
            assert!(e.pred.is_empty());
        }
    }
}

#[test]
fn literal_objects_are_not_edges_and_quoted_triples_are_nodes() {
    let rete = per_graph();
    let e = edges(&rete, &EdgeSpec::new(), IdSpace::Dense).unwrap();
    let pairs = decoded(&rete, &e);
    assert!(pairs.iter().all(|(_, o)| !o.starts_with('"')));
    // A quoted triple as an object is an edge to a node; as a subject too.
    assert!(pairs.iter().any(|(_, o)| o.starts_with("<<")), "{pairs:?}");
    assert!(
        pairs.iter().any(|(s, _)| s.starts_with("<<")),
        "a quoted subject"
    );
    // Blank nodes are nodes.
    assert!(pairs.iter().any(|(s, _)| s.starts_with("_:")));
}

#[test]
fn a_predicate_or_a_set_of_them_selects_its_edges() {
    for (layout, rete) in both() {
        let q = |p: &str| {
            pairs_of(
                &rete,
                &format!("SELECT ?s ?o WHERE {{ ?s <http://ex/{p}> ?o FILTER(!isLiteral(?o)) }}"),
                PLAIN,
                "s",
                "o",
            )
        };
        let e = edges(
            &rete,
            &EdgeSpec::new().predicate("http://ex/knows"),
            IdSpace::Dense,
        )
        .unwrap();
        assert_eq!(decoded(&rete, &e), q("knows"), "{layout}");
        // Bare and in angle brackets are the same predicate.
        let e2 = edges(
            &rete,
            &EdgeSpec::new().predicate("<http://ex/knows>"),
            IdSpace::Dense,
        )
        .unwrap();
        assert_eq!(decoded(&rete, &e2), q("knows"));

        let set = EdgeSpec::new()
            .predicate("http://ex/knows")
            .predicate("http://ex/likes")
            .predicate("http://ex/knows")
            .predicate("http://ex/missing");
        let e = edges(&rete, &set, IdSpace::Dense).unwrap();
        let mut want = q("knows");
        want.extend(q("likes"));
        want.sort();
        assert_eq!(decoded(&rete, &e), want, "{layout}");
        assert_eq!(e.missing_predicates, vec!["http://ex/missing".to_string()]);

        let none = edges(
            &rete,
            &EdgeSpec::new().predicate("http://ex/missing"),
            IdSpace::Dense,
        )
        .unwrap();
        assert!(none.is_empty() && none.nodes.is_empty() && none.node_count == 0);
    }
}

#[test]
fn the_predicate_column_matches_the_predicates_of_the_rows() {
    let rete = per_graph();
    let e = edges(&rete, &EdgeSpec::new().with_predicate(true), IdSpace::Dense).unwrap();
    assert_eq!(e.pred.len(), e.len());
    let terms = predicate_terms(&rete, &e.pred);
    let mut got: Vec<(String, String, String)> = {
        let s: Vec<u32> = e.src.iter().map(|&v| e.nodes[v as usize]).collect();
        let d: Vec<u32> = e.dst.iter().map(|&v| e.nodes[v as usize]).collect();
        let ts = node_terms(&rete, &s, QueryLimits::NONE).unwrap();
        let td = node_terms(&rete, &d, QueryLimits::NONE).unwrap();
        ts.into_iter()
            .zip(terms)
            .zip(td)
            .map(|((s, p), o)| (s.unwrap(), p.unwrap(), o.unwrap()))
            .collect()
    };
    got.sort();
    let QueryOutput::Select(_, rows) = eval_query_with(
        &rete,
        "SELECT ?s ?p ?o WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }",
        PLAIN,
    )
    .unwrap() else {
        panic!()
    };
    let mut want: Vec<(String, String, String)> = rows
        .iter()
        .map(|r| (r["s"].clone(), r["p"].clone(), r["o"].clone()))
        .collect();
    want.sort();
    assert_eq!(got, want);
}

#[test]
fn graph_scopes_follow_the_query_engine() {
    for (layout, rete) in both() {
        let spec = |g| EdgeSpec::new().graph(g);
        // Default graph: not the named graphs' edges.
        let def = edges(&rete, &spec(GraphScope::Default), IdSpace::Dense).unwrap();
        assert_eq!(
            decoded(&rete, &def),
            pairs_of(&rete, ALL_EDGES, PLAIN, "s", "o"),
            "{layout}"
        );
        // Union: the default graph merged with every named graph, a triple once.
        let uni = edges(&rete, &spec(GraphScope::Union), IdSpace::Dense).unwrap();
        assert_eq!(
            decoded(&rete, &uni),
            pairs_of(&rete, ALL_EDGES, UNION, "s", "o"),
            "{layout} union"
        );
        assert!(uni.len() > def.len());
        // One named graph, with and without the brackets.
        for g in ["http://ex/g1", "<http://ex/g1>"] {
            let one = edges(
                &rete,
                &spec(GraphScope::Named(vec![g.to_string()])),
                IdSpace::Dense,
            )
            .unwrap();
            let want = pairs_of(
                &rete,
                "SELECT ?s ?o FROM <http://ex/g1> WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }",
                PLAIN,
                "s",
                "o",
            );
            assert_eq!(decoded(&rete, &one), want, "{layout} {g}");
            assert_eq!(one.len(), 2);
        }
        // Several named graphs merge; a missing one adds nothing.
        let many = edges(
            &rete,
            &spec(GraphScope::Named(vec![
                "http://ex/g1".into(),
                "http://ex/g2".into(),
                "http://ex/nope".into(),
            ])),
            IdSpace::Dense,
        )
        .unwrap();
        let want = pairs_of(
            &rete,
            "SELECT ?s ?o FROM <http://ex/g1> FROM <http://ex/g2> \
             WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }",
            PLAIN,
            "s",
            "o",
        );
        assert_eq!(decoded(&rete, &many), want, "{layout}");
        let nothing = edges(
            &rete,
            &spec(GraphScope::Named(vec!["http://ex/nope".into()])),
            IdSpace::Dense,
        )
        .unwrap();
        assert!(nothing.is_empty());
    }
}

#[test]
fn dense_ids_are_the_ranks_of_the_files_ids() {
    let rete = quad();
    let spec = EdgeSpec::new().graph(GraphScope::Union);
    let dict = edges(&rete, &spec, IdSpace::Dictionary).unwrap();
    let dense = edges(&rete, &spec, IdSpace::Dense).unwrap();
    assert_eq!(dict.len(), dense.len());
    let universe = rete.dictionary().node_count();
    assert_eq!(dict.node_count, universe);
    // The map is strictly ascending, covers exactly the endpoints, and
    // sends every dense id back to the file's id the other column holds.
    assert!(dense.nodes.windows(2).all(|w| w[0] < w[1]));
    assert_eq!(dense.node_count as usize, dense.nodes.len());
    assert!(
        (dense.node_count) < universe,
        "literals are not nodes of the set"
    );
    let mut ends: Vec<u32> = dict.src.iter().chain(&dict.dst).copied().collect();
    ends.sort_unstable();
    ends.dedup();
    assert_eq!(ends, dense.nodes);
    for i in 0..dict.len() {
        assert_eq!(dense.nodes[dense.src[i] as usize], dict.src[i]);
        assert_eq!(dense.nodes[dense.dst[i] as usize], dict.dst[i]);
    }
    assert!(dense
        .src
        .iter()
        .chain(&dense.dst)
        .all(|&v| v < dense.node_count));
    // A whole-graph scan comes in source order, in both spaces.
    assert!(dict.sorted_by_source && dense.sorted_by_source);
    assert!(dense.src.windows(2).all(|w| w[0] <= w[1]));
}

#[test]
fn the_dictionary_space_ids_are_the_files_node_ids() {
    let rete = per_graph();
    let dict = rete.dictionary();
    let e = edges(&rete, &EdgeSpec::new(), IdSpace::Dictionary).unwrap();
    for (&s, &o) in e.src.iter().zip(&e.dst) {
        assert!(s < dict.node_count() && o < dict.node_count());
        assert_eq!(
            dict.node_of_term(&dict.node_term(s).unwrap()),
            Some(s),
            "round trip"
        );
        // Never a literal, in either position.
        assert!(!dict.node_term(o).unwrap().starts_with('"'));
    }
    // Ids past the file's nodes decode to nothing, not to garbage.
    let t = node_terms(&rete, &[dict.node_count(), u32::MAX], QueryLimits::NONE).unwrap();
    assert_eq!(t, vec![None, None]);
}

#[test]
fn a_streamed_read_is_the_collected_one() {
    let rete = quad();
    let spec = EdgeSpec::new()
        .graph(GraphScope::Union)
        .with_predicate(true);
    let whole = edges(&rete, &spec, IdSpace::Dictionary).unwrap();
    let mut want: Vec<(u32, u32, u32)> = (0..whole.len())
        .map(|i| (whole.src[i], whole.dst[i], whole.pred[i]))
        .collect();
    want.sort_unstable();

    // The callback form, chunks of 3.
    let mut got = Vec::new();
    let mut sizes = Vec::new();
    for_each_edge_chunk(&rete, &spec, 3, &mut |c| {
        sizes.push(c.len());
        got.extend((0..c.len()).map(|i| (c.src[i], c.dst[i], c.pred[i])));
        Ok(())
    })
    .unwrap();
    assert!(
        sizes.iter().all(|&n| n <= 3) && sizes.len() > 1,
        "{sizes:?}"
    );
    got.sort_unstable();
    assert_eq!(got, want);

    // The pull form, with a chunk size that splits groups.
    for max in [1usize, 2, 5, 1000] {
        let mut cur = EdgeCursor::new(&rete, &spec).unwrap();
        let mut got = Vec::new();
        while let Some(c) = cur.next_chunk(&rete, max).unwrap() {
            assert!(!c.is_empty());
            got.extend((0..c.len()).map(|i| (c.src[i], c.dst[i], c.pred[i])));
        }
        assert!(cur.next_chunk(&rete, max).unwrap().is_none(), "stays done");
        got.sort_unstable();
        assert_eq!(got, want, "max {max}");
    }

    // A streamed dense numbering: the node set first, then the ranks.
    let set = edge_nodes(&rete, &spec).unwrap();
    let dense = edges(&rete, &spec, IdSpace::Dense).unwrap();
    assert_eq!(set.nodes(), dense.nodes);
    assert_eq!(set.len(), dense.node_count);
    for (&file, i) in dense.nodes.iter().zip(0u32..) {
        assert_eq!(set.rank(file), Some(i));
        assert!(set.contains(file));
    }
    assert_eq!(set.rank(rete.dictionary().node_count()), None);
}

#[test]
fn a_csr_has_the_rows_of_the_edges() {
    for (layout, rete) in both() {
        let spec = EdgeSpec::new().graph(GraphScope::Union);
        let e = edges(&rete, &spec, IdSpace::Dense).unwrap();
        let mut adj: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
        let mut radj: BTreeMap<u32, Vec<u32>> = BTreeMap::new();
        for (&s, &o) in e.src.iter().zip(&e.dst) {
            adj.entry(s).or_default().push(o);
            radj.entry(o).or_default().push(s);
        }
        let check = |c: &rete_core::edges::Csr, want: &BTreeMap<u32, Vec<u32>>| {
            assert_eq!(c.indptr.len(), c.node_count as usize + 1);
            assert_eq!(*c.indptr.last().unwrap() as usize, c.indices.len());
            assert_eq!(c.node_count, e.node_count);
            assert_eq!(c.nodes, e.nodes);
            assert!(c.indptr.windows(2).all(|w| w[0] <= w[1]));
            for r in 0..c.node_count {
                let mut got = c.indices
                    [c.indptr[r as usize] as usize..c.indptr[r as usize + 1] as usize]
                    .to_vec();
                got.sort_unstable();
                let mut w = want.get(&r).cloned().unwrap_or_default();
                w.sort_unstable();
                assert_eq!(got, w, "{layout} row {r}");
            }
        };
        let out = csr(&rete, &spec, CsrOpts::default()).unwrap();
        check(&out, &adj);
        assert!(out.rows_in_index_order, "a whole-graph scan needs no sort");
        let inn = csr(
            &rete,
            &spec,
            CsrOpts {
                direction: Direction::In,
                ..CsrOpts::default()
            },
        )
        .unwrap();
        check(&inn, &radj);
        assert!(inn.rows_in_index_order);
        // The transpose of one is the other, from memory.
        check(&out.transpose(), &radj);
        check(&inn.transpose(), &adj);

        // One predicate: the permutation that has it sorted, still in order.
        let one = EdgeSpec::new().predicate("http://ex/knows");
        let c1 = csr(&rete, &one, CsrOpts::default()).unwrap();
        assert!(c1.rows_in_index_order);
        // Several predicates scatter, and still agree.
        let two = EdgeSpec::new()
            .predicate("http://ex/likes")
            .predicate("http://ex/knows");
        let c2 = csr(&rete, &two, CsrOpts::default()).unwrap();
        assert!(!c2.rows_in_index_order, "two scans are not one order");
        let e2 = edges(&rete, &two, IdSpace::Dense).unwrap();
        assert_eq!(c2.indices.len(), e2.len());
        assert_eq!(c2.nodes, e2.nodes);
    }
}

#[test]
fn a_simple_csr_has_sorted_rows_without_repeats() {
    let rete = per_graph();
    // `a` likes `b` and `knows` `b`: two parallel edges.
    let spec = EdgeSpec::new();
    let multi = csr(&rete, &spec, CsrOpts::default()).unwrap();
    let simple = csr(
        &rete,
        &spec,
        CsrOpts {
            simple: true,
            ..CsrOpts::default()
        },
    )
    .unwrap();
    assert!(simple.indices.len() < multi.indices.len());
    assert_eq!(
        *simple.indptr.last().unwrap() as usize,
        simple.indices.len()
    );
    for r in 0..simple.node_count as usize {
        let row = &simple.indices[simple.indptr[r] as usize..simple.indptr[r + 1] as usize];
        assert!(row.windows(2).all(|w| w[0] < w[1]), "row {r}: {row:?}");
    }
    let mut a: Vec<(usize, u32)> = Vec::new();
    for r in 0..multi.node_count as usize {
        for &c in &multi.indices[multi.indptr[r] as usize..multi.indptr[r + 1] as usize] {
            a.push((r, c));
        }
    }
    a.sort_unstable();
    a.dedup();
    let mut b: Vec<(usize, u32)> = Vec::new();
    for r in 0..simple.node_count as usize {
        for &c in &simple.indices[simple.indptr[r] as usize..simple.indptr[r + 1] as usize] {
            b.push((r, c));
        }
    }
    assert_eq!(a, b);
}

#[test]
fn a_csr_in_the_dictionary_space_has_a_row_for_every_node() {
    let rete = per_graph();
    let c = csr(
        &rete,
        &EdgeSpec::new(),
        CsrOpts {
            ids: IdSpace::Dictionary,
            ..CsrOpts::default()
        },
    )
    .unwrap();
    assert_eq!(c.node_count, rete.dictionary().node_count());
    assert!(c.nodes.is_empty());
    assert_eq!(c.indptr.len(), c.node_count as usize + 1);
    let e = edges(&rete, &EdgeSpec::new(), IdSpace::Dictionary).unwrap();
    assert_eq!(c.indices.len(), e.len());
    assert!(matches!(
        csr(
            &rete,
            &EdgeSpec::new().with_predicate(true),
            CsrOpts::default()
        ),
        Err(EdgeError::Unsupported(_))
    ));
}

#[test]
fn a_query_gives_node_columns_equal_to_its_decoded_rows() {
    for (layout, rete) in both() {
        let q = "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }";
        let want = pairs_of(&rete, q, PLAIN, "s", "o");
        for ids in [IdSpace::Dense, IdSpace::Dictionary] {
            let r = query_edges(&rete, q, PLAIN, &[], Nulls::Error, ids).unwrap();
            assert_eq!(r.vars, ["s", "o"]);
            assert_eq!(r.columns.len(), 2);
            assert_eq!(
                decode_pairs(&rete, &r.columns[0], &r.columns[1], &r.nodes),
                want,
                "{layout} {ids:?}"
            );
            assert_eq!(r.nulls, 0);
            if ids == IdSpace::Dense {
                assert_eq!(r.node_count as usize, r.nodes.len());
            }
        }
        // Names with a sigil, in another order, and three columns.
        let q3 = "SELECT ?s ?p ?o WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }";
        let r = query_edges(
            &rete,
            q3,
            UNION,
            &["?o", "$s", "p"],
            Nulls::Error,
            IdSpace::Dictionary,
        );
        // `?p` is a term the file also uses as a subject for `knows`, but
        // other predicates only ever sit in the predicate position.
        assert!(
            matches!(
                r,
                Err(EdgeError::NotANode {
                    reason: NullReason::PredicateOnly,
                    ..
                })
            ),
            "{layout}: {r:?}"
        );
        let r = query_edges(&rete, q3, UNION, &["o", "s"], Nulls::Error, IdSpace::Dense).unwrap();
        assert_eq!(r.vars, ["o", "s"]);
        assert_eq!(
            decode_pairs(&rete, &r.columns[1], &r.columns[0], &r.nodes),
            pairs_of(&rete, q3, UNION, "s", "o"),
            "{layout}"
        );
        // The query's own FROM and union opt-in apply.
        let from = "SELECT ?s ?o FROM <http://ex/g2> WHERE { ?s ?p ?o }";
        let r = query_edges(&rete, from, PLAIN, &[], Nulls::Error, IdSpace::Dense).unwrap();
        assert_eq!(r.columns[0].len(), 1);
        // An unknown variable is named.
        assert!(matches!(
            query_edges(&rete, q, PLAIN, &["nope"], Nulls::Error, IdSpace::Dense),
            Err(EdgeError::UnknownVariable(v)) if v == "nope"
        ));
    }
}

#[test]
fn rows_that_are_not_nodes_are_refused_kept_as_nulls_or_dropped() {
    let rete = per_graph();
    let why = |q: &str| -> EdgeError {
        query_edges(&rete, q, PLAIN, &[], Nulls::Error, IdSpace::Dense).unwrap_err()
    };
    // A literal.
    match why("SELECT ?s ?o WHERE { ?s <http://ex/name> ?o }") {
        EdgeError::NotANode { var, reason, .. } => {
            assert_eq!((var.as_str(), reason), ("o", NullReason::Literal));
        }
        e => panic!("{e}"),
    }
    // A value the query computed.
    match why("SELECT ?s ?o WHERE { ?s <http://ex/knows> ?x FILTER(isIRI(?x)) BIND(IRI(CONCAT(\"http://nowhere/\", STR(?x))) AS ?o) }")
    {
        EdgeError::NotANode { var, reason, .. } => {
            assert_eq!((var.as_str(), reason), ("o", NullReason::Computed));
        }
        e => panic!("{e}"),
    }
    // Unbound by an OPTIONAL.
    let opt = "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?x OPTIONAL { ?x <http://ex/likes> ?o } }";
    match why(opt) {
        EdgeError::NotANode { var, reason, row } => {
            assert_eq!((var.as_str(), reason), ("o", NullReason::Unbound));
            assert!(row < 10);
            assert!(why(opt).to_string().contains("?o is unbound"));
        }
        e => panic!("{e}"),
    }
    // Keep: the sentinel, same row count as the query.
    let QueryOutput::Select(_, rows) = eval_query_with(&rete, opt, PLAIN).unwrap() else {
        panic!()
    };
    let all = rows.len();
    let kept = query_edges(&rete, opt, PLAIN, &[], Nulls::Keep, IdSpace::Dense).unwrap();
    assert_eq!(kept.columns[0].len(), all);
    let nulls = kept.columns[1].iter().filter(|&&v| v == NO_NODE).count();
    assert!(nulls > 0 && nulls == kept.nulls);
    assert!(kept.columns[0].iter().all(|&v| v != NO_NODE));
    // Drop: those rows are gone.
    let dropped = query_edges(&rete, opt, PLAIN, &[], Nulls::Drop, IdSpace::Dense).unwrap();
    assert_eq!(dropped.columns[0].len(), all - nulls);
    assert_eq!(dropped.columns[1].len(), dropped.columns[0].len());
    assert!(dropped.columns[1].iter().all(|&v| v != NO_NODE));
    assert_eq!(dropped.query_rows, all);
    // A BIND that yields a term the file has is that term's id.
    let same = "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?x BIND(?x AS ?o) }";
    let r = query_edges(&rete, same, PLAIN, &[], Nulls::Error, IdSpace::Dense).unwrap();
    assert_eq!(
        r.columns[0].len(),
        pairs_of(&rete, same, PLAIN, "s", "o").len()
    );
}

#[test]
fn a_predicate_only_term_is_not_a_node_but_a_predicate_that_is_a_subject_is() {
    let rete = per_graph();
    // `knows` is a subject of `type`, so it is a node; `likes` is only a predicate.
    let q = "SELECT ?p WHERE { <http://ex/a> ?p <http://ex/c> }";
    let r = query_edges(&rete, q, PLAIN, &["p"], Nulls::Keep, IdSpace::Dictionary).unwrap();
    assert_eq!(r.columns[0].len(), 1);
    assert_eq!(r.columns[0][0], NO_NODE, "likes is only a predicate");
    let q = "SELECT ?p WHERE { <http://ex/b> ?p <http://ex/c> }";
    let r = query_edges(&rete, q, PLAIN, &["p"], Nulls::Error, IdSpace::Dictionary).unwrap();
    let t = node_terms(&rete, &r.columns[0], QueryLimits::NONE).unwrap();
    assert_eq!(t, vec![Some(iri("knows"))]);
}

#[test]
fn limits_stop_a_projection_with_a_named_budget() {
    let rete = per_graph();
    let n = edges(&rete, &EdgeSpec::new(), IdSpace::Dense)
        .unwrap()
        .len() as u64;
    let with = |limits: QueryLimits| EdgeSpec::new().limits(limits);
    let budget = |r: Result<rete_core::edges::Edges, EdgeError>| match r {
        Err(EdgeError::Budget(b)) => b,
        Err(e) => panic!("another error: {e}"),
        Ok(_) => panic!("finished inside its limit"),
    };

    // Result rows: the edges returned in all.
    let b = budget(edges(
        &rete,
        &with(QueryLimits {
            max_result_rows: Some(n - 1),
            ..QueryLimits::NONE
        }),
        IdSpace::Dense,
    ));
    assert_eq!((b.budget, b.limit), (Budget::ResultRows, n - 1));
    // Exactly the count is allowed.
    edges(
        &rete,
        &with(QueryLimits {
            max_result_rows: Some(n),
            ..QueryLimits::NONE
        }),
        IdSpace::Dense,
    )
    .unwrap();
    // A zero timeout stops at the first poll.
    let b = budget(edges(
        &rete,
        &with(QueryLimits {
            timeout: Some(Duration::ZERO),
            ..QueryLimits::NONE
        }),
        IdSpace::Dense,
    ));
    assert_eq!(b.budget, Budget::ElapsedMs);
    // Streaming: rows held bounds the chunk, not the total.
    let held = QueryLimits {
        max_rows_held: Some(4),
        ..QueryLimits::NONE
    };
    let mut total = 0;
    for_each_edge_chunk(&rete, &with(held), 4, &mut |c| {
        total += c.len();
        Ok(())
    })
    .unwrap();
    assert_eq!(total as u64, n);
    let over = for_each_edge_chunk(&rete, &with(held), 5, &mut |_| Ok(()));
    assert!(matches!(over, Err(EdgeError::Budget(b)) if b.budget == Budget::IntermediateRows));
    // The cursor counts the result rows across calls.
    let spec = with(QueryLimits {
        max_result_rows: Some(n - 1),
        ..QueryLimits::NONE
    });
    let mut cur = EdgeCursor::new(&rete, &spec).unwrap();
    let mut res = Ok(());
    loop {
        match cur.next_chunk(&rete, 3) {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(e) => {
                res = Err(e);
                break;
            }
        }
    }
    assert!(matches!(res, Err(EdgeError::Budget(b)) if b.budget == Budget::ResultRows));
    // Terms: the ids asked for are rows too.
    let r = node_terms(
        &rete,
        &[0, 1, 2],
        QueryLimits {
            max_result_rows: Some(2),
            ..QueryLimits::NONE
        },
    );
    assert!(matches!(r, Err(EdgeError::Budget(_))));
    // A query's own limits come through as a budget.
    let r = query_edges(
        &rete,
        ALL_EDGES,
        QueryOpts {
            limits: QueryLimits {
                max_result_rows: Some(1),
                ..QueryLimits::NONE
            },
            ..PLAIN
        },
        &[],
        Nulls::Error,
        IdSpace::Dense,
    );
    assert!(matches!(r, Err(EdgeError::Budget(_))), "{r:?}");
}

/// A bigger file, so a lazy read has more than the first block to fetch.
fn chain(n: usize) -> Vec<RawQuad> {
    let mut q = Vec::new();
    for i in 0..n {
        q.push((
            iri(&format!("n{i}")),
            iri("next"),
            iri(&format!("n{}", (i + 1) % n)),
            None,
        ));
        q.push((
            iri(&format!("n{i}")),
            iri("skip"),
            iri(&format!("n{}", (i * 7 + 3) % n)),
            None,
        ));
        q.push((
            iri(&format!("n{i}")),
            iri("label"),
            format!("\"node {i}\""),
            None,
        ));
    }
    q
}

fn lazy(bytes: &[u8]) -> (Rete, Arc<CountingReader<BytesReader>>) {
    let counting = Arc::new(CountingReader::new(BytesReader(Arc::from(bytes))));
    let rete = Rete::open_ranged_lazy_with(
        BlockCacheReader::new(counting.clone(), 4096),
        rete_core::HEADER_LEN as u64,
    )
    .unwrap();
    (rete, counting)
}

#[test]
fn a_lazily_opened_file_gives_the_same_edges_and_counts_its_reads() {
    let (bytes, _) =
        assemble_dataset_with_opts(chain(3_000), false, false, None, |_, _| Vec::new());
    let local = Rete::open(&bytes).unwrap();
    let (rete, counting) = lazy(&bytes);
    let after_open = counting.bytes_read();

    let spec = EdgeSpec::new().predicate("http://ex/skip");
    let want = edges(&local, &spec, IdSpace::Dense).unwrap();
    let got = edges(&rete, &spec, IdSpace::Dense).unwrap();
    assert_eq!(got.src, want.src);
    assert_eq!(got.dst, want.dst);
    assert_eq!(got.nodes, want.nodes);
    // It read the one predicate's tiles, not the file.
    let read = counting.bytes_read() - after_open;
    assert!(
        read > 0 && read < bytes.len() as u64,
        "{read} of {}",
        bytes.len()
    );
    assert!(counting.requests() > 1);

    // Only the ids asked for are decoded: a few chunks, not the dictionary.
    let before = counting.bytes_read();
    let top: Vec<u32> = got.nodes[..3].to_vec();
    let t = node_terms(&rete, &top, QueryLimits::NONE).unwrap();
    assert!(t
        .iter()
        .all(|x| x.as_ref().is_some_and(|s| s.starts_with("<http://ex/n"))));
    assert_eq!(t, node_terms(&local, &top, QueryLimits::NONE).unwrap());
    assert!(counting.bytes_read() - before < bytes.len() as u64 / 2);

    // The whole graph and a CSR agree with the local file too.
    let all_l = csr(&local, &EdgeSpec::new(), CsrOpts::default()).unwrap();
    let all_r = csr(&rete, &EdgeSpec::new(), CsrOpts::default()).unwrap();
    assert_eq!(all_l.indptr, all_r.indptr);
    assert_eq!(all_l.indices, all_r.indices);
}

#[test]
fn a_fetch_limit_stops_a_cold_remote_read() {
    let (bytes, _) =
        assemble_dataset_with_opts(chain(3_000), false, false, None, |_, _| Vec::new());
    let (cold, _) = lazy(&bytes);
    let spec = EdgeSpec::new().limits(QueryLimits {
        max_fetch_bytes: Some(2_048),
        ..QueryLimits::NONE
    });
    match edges(&cold, &spec, IdSpace::Dense) {
        Err(EdgeError::Budget(b)) => {
            assert_eq!((b.budget, b.limit), (Budget::FetchedBytes, 2_048));
            assert!(b.reached > 2_048);
        }
        other => panic!("{other:?}"),
    }
    // The same read with room to spare succeeds.
    let (cold, _) = lazy(&bytes);
    let roomy = EdgeSpec::new().limits(QueryLimits {
        max_fetch_bytes: Some(bytes.len() as u64 * 2),
        ..QueryLimits::NONE
    });
    assert!(!edges(&cold, &roomy, IdSpace::Dense).unwrap().is_empty());
    // And through the cursor, which counts across its calls.
    let (cold, _) = lazy(&bytes);
    let mut cur = EdgeCursor::new(&cold, &spec).unwrap();
    let mut stopped = false;
    for _ in 0..100_000 {
        match cur.next_chunk(&cold, 500) {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(EdgeError::Budget(b)) => {
                assert_eq!(b.budget, Budget::FetchedBytes);
                stopped = true;
                break;
            }
            Err(e) => panic!("{e}"),
        }
    }
    assert!(stopped, "the cursor never hit its fetch limit");
}

#[test]
fn a_csr_of_a_big_file_in_order_equals_the_scattered_one() {
    let (bytes, _) =
        assemble_dataset_with_opts(chain(2_000), false, false, None, |_, _| Vec::new());
    let rete = Rete::open(&bytes).unwrap();
    let one = EdgeSpec::new().predicate("http://ex/skip");
    let c = csr(&rete, &one, CsrOpts::default()).unwrap();
    assert!(c.rows_in_index_order);
    // Rows of a single predicate come sorted (PSO), so `simple` changes only
    // nothing: no repeats exist in this graph.
    let mut s = c.clone();
    s.make_simple();
    assert_eq!(s.indices.len(), c.indices.len());
    for r in 0..c.node_count as usize {
        let row = &c.indices[c.indptr[r] as usize..c.indptr[r + 1] as usize];
        assert!(row.windows(2).all(|w| w[0] <= w[1]));
    }
    // The in-direction of one predicate comes from POS in order too.
    let inn = csr(
        &rete,
        &one,
        CsrOpts {
            direction: Direction::In,
            ..CsrOpts::default()
        },
    )
    .unwrap();
    assert!(inn.rows_in_index_order);
    assert_eq!(inn.indices.len(), c.indices.len());
}
