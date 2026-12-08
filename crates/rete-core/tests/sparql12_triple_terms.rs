//! SPARQL 1.2 against data written in RDF 1.2 and in RDF-star.
//!
//! `<<( … )>>` is a triple-term pattern, and by default `<< … >>`, `~ r` and
//! `{| … |}` are the SPARQL 1.2 reifier forms: sugar for `?r rdf:reifies
//! <<( … )>>`. `VERSION "1.1"` (or `QueryOpts::quoted_triple_syntax = RdfStar`)
//! reads `<< … >>` as the SPARQL-star quoted triple a file built the RDF-star
//! way stores.

use rete_core::ingest::QuotedTripleSurface;
use rete_core::ingest::{assemble_dataset, parse_statements};
use rete_core::{
    eval_query, eval_query_with, eval_sparql, QueryOpts, QueryOutput, Rete, SparqlError,
};

const DATA: &str = r#"<http://ex/snap> <http://ex/inserted> <<( <http://ex/w> <http://ex/title> "T" )>> .
<http://ex/snap> <http://ex/inserted> <<( <http://ex/w> <http://ex/page> "7" )>> .
_:r <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> <<( <http://ex/a> <http://ex/b> <http://ex/c> )>> .
_:r <http://ex/source> <http://ex/wiki> .
<< <http://ex/a> <http://ex/b> <http://ex/c> >> <http://ex/certainty> "0.9" .
<http://ex/a> <http://ex/b> <http://ex/c> .
"#;

fn rete() -> Rete {
    let quads = parse_statements(DATA, "nt").unwrap();
    let (bytes, _) = assemble_dataset(quads, &[]);
    Rete::open(&bytes).unwrap()
}

fn col(rete: &Rete, q: &str, var: &str) -> Vec<String> {
    let (_, sols) = eval_sparql(rete, q).unwrap();
    let mut v: Vec<String> = sols.iter().filter_map(|b| b.get(var).cloned()).collect();
    v.sort();
    v
}

#[test]
fn a_triple_term_pattern_matches_both_spellings_of_the_data() {
    let rete = rete();
    // `<<( )>>` everywhere; `<< >>` in the RDF-star reading, where it is the
    // same token.
    for (version, open, close) in [("", "<<(", ")>>"), ("VERSION \"1.1\"", "<<", ">>")] {
        let q = format!(
            "{version} SELECT ?p ?o WHERE {{ <http://ex/snap> <http://ex/inserted> \
             {open} <http://ex/w> ?p ?o {close} }}"
        );
        assert_eq!(
            col(&rete, &q, "o"),
            vec!["\"7\"".to_string(), "\"T\"".to_string()],
            "{open}"
        );
    }
    // Ground, nested in a VERSION "1.2" query, in VALUES, BIND and CONSTRUCT.
    let ground = "VERSION \"1.2\" SELECT ?s WHERE { ?s <http://ex/inserted> \
                  <<( <http://ex/w> <http://ex/title> \"T\" )>> }";
    assert_eq!(col(&rete, ground, "s"), vec!["<http://ex/snap>"]);
    let values = "SELECT ?s WHERE { VALUES ?t { <<( <http://ex/w> <http://ex/page> \"7\" )>> } \
                  ?s <http://ex/inserted> ?t }";
    assert_eq!(col(&rete, values, "s"), vec!["<http://ex/snap>"]);
    let bind = "SELECT ?s WHERE { BIND(<<( <http://ex/w> <http://ex/page> \"7\" )>> AS ?t) \
                ?s <http://ex/inserted> ?t }";
    assert_eq!(col(&rete, bind, "s"), vec!["<http://ex/snap>"]);
    let construct = "CONSTRUCT { ?w ?p ?o } WHERE { <http://ex/snap> <http://ex/inserted> \
                     <<( ?w ?p ?o )>> }";
    match eval_query(&rete, construct).unwrap() {
        QueryOutput::Construct(t) => assert_eq!(t.len(), 2),
        other => panic!("{other:?}"),
    }
}

const REIFIED: &str = "SELECT ?src WHERE { << <http://ex/a> <http://ex/b> <http://ex/c> >> \
                       <http://ex/source> ?src }";
const QUOTED_SUBJECT: &str = "SELECT ?c WHERE { << <http://ex/a> <http://ex/b> <http://ex/c> >> \
                              <http://ex/certainty> ?c }";

#[test]
fn a_reified_triple_is_the_default_reading() {
    let rete = rete();
    // SPARQL 1.2: `<< a b c >> :source ?src` is `?r rdf:reifies <<( a b c )>>
    // . ?r :source ?src` — the reifier `_:r` carries the source. With or
    // without the declaration.
    assert_eq!(col(&rete, REIFIED, "src"), vec!["<http://ex/wiki>"]);
    assert_eq!(
        col(&rete, &format!("VERSION \"1.2\" {REIFIED}"), "src"),
        vec!["<http://ex/wiki>"]
    );
    // The RDF-star data (a quoted triple as a subject) is not what a 1.2
    // reifier pattern finds.
    assert!(col(&rete, QUOTED_SUBJECT, "c").is_empty());
    // Inner variables, and a reifier in object position.
    let inner = "SELECT ?o ?src WHERE { << <http://ex/a> <http://ex/b> ?o >> \
                 <http://ex/source> ?src }";
    assert_eq!(col(&rete, inner, "o"), vec!["<http://ex/c>"]);
    // SELECT * does not show the reifier (a blank node, not a variable), and
    // keeps the variables in the order they are written.
    let star12 = "SELECT * WHERE { << <http://ex/a> <http://ex/b> ?o >> <http://ex/source> ?src }";
    let (vars, sols) = eval_sparql(&rete, star12).unwrap();
    assert_eq!(sols.len(), 1);
    assert_eq!(vars, vec!["o", "src"]);
    assert!(
        sols[0].keys().all(|k| k == "o" || k == "src"),
        "{:?}",
        sols[0]
    );
}

#[test]
fn rdf_star_data_is_read_with_version_1_1_or_the_option() {
    let rete = rete();
    // A quoted triple as a subject, the way a file built with
    // `--quoted-triple-syntax rdf-star` stores it.
    assert_eq!(
        col(&rete, &format!("VERSION \"1.1\" {QUOTED_SUBJECT}"), "c"),
        vec!["\"0.9\""]
    );
    let opts = QueryOpts {
        quoted_triple_syntax: QuotedTripleSurface::RdfStar,
        ..QueryOpts::default()
    };
    let run = |q: &str| match eval_query_with(&rete, q, opts).unwrap() {
        QueryOutput::Select(_, rows) => rows.len(),
        other => panic!("{other:?}"),
    };
    assert_eq!(run(QUOTED_SUBJECT), 1);
    // ... which the 1.2 reading does not see, and the other way round.
    assert_eq!(run(REIFIED), 0);
    assert_eq!(run(&format!("VERSION \"1.2\" {REIFIED}")), 1);
    assert!(col(&rete, &format!("VERSION \"1.1\" {REIFIED}"), "src").is_empty());
}

#[test]
fn named_reifiers_and_annotations_are_sugar_for_reifies() {
    let rete = rete();
    // `~ ?r` names the reifier.
    let named = "SELECT ?r ?s WHERE { << <http://ex/a> <http://ex/b> <http://ex/c> ~ ?r >> \
                 <http://ex/source> ?s }";
    let (vars, sols) = eval_sparql(&rete, named).unwrap();
    assert_eq!(vars, vec!["r", "s"]);
    assert_eq!(sols.len(), 1);
    assert!(sols[0]["r"].starts_with("_:"));
    assert_eq!(sols[0]["s"], "<http://ex/wiki>");
    // An annotation is the triple plus a reifier carrying the annotation.
    let annotation = "SELECT ?s WHERE { <http://ex/a> <http://ex/b> <http://ex/c> \
                      {| <http://ex/source> ?s |} }";
    assert_eq!(col(&rete, annotation, "s"), vec!["<http://ex/wiki>"]);
    // The annotated triple has to exist.
    let missing = "SELECT ?s WHERE { <http://ex/a> <http://ex/b> <http://ex/zzz> \
                   {| <http://ex/source> ?s |} }";
    assert!(col(&rete, missing, "s").is_empty());
    // `s p o ~ ?r` with the reifier used elsewhere.
    let joined = "SELECT ?s WHERE { ?x ?y ?z ~ ?r . ?r <http://ex/source> ?s }";
    assert_eq!(col(&rete, joined, "s"), vec!["<http://ex/wiki>"]);
}

#[test]
fn what_sparql12_forbids_is_refused() {
    let rete = rete();
    // A reified triple is not an expression in SPARQL 1.2.
    let expr = "SELECT ?t WHERE { BIND(<< <http://ex/a> <http://ex/b> <http://ex/c> >> AS ?t) }";
    assert!(matches!(
        eval_sparql(&rete, expr),
        Err(SparqlError::Parse(_))
    ));
}

/// An annotation and the same pattern written out agree row for row, on a file
/// big enough that the plan matters (the annotation form used to be lowered to a
/// cross product of every reifier with every triple).
#[test]
fn an_annotation_equals_its_expansion_and_scales() {
    let mut nt = String::new();
    for i in 0..300 {
        nt.push_str(&format!(
            "<http://ex/s{i}> <http://ex/p> <http://ex/o{}> .\n\
             _:r{i} <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> \
             <<( <http://ex/s{i}> <http://ex/p> <http://ex/o{}> )>> .\n\
             _:r{i} <http://ex/src> <http://ex/w{}> .\n",
            i % 7,
            i % 7,
            i % 5
        ));
    }
    // A reified statement that is not asserted, and an annotation-less one.
    nt.push_str(
        "_:u <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> \
         <<( <http://ex/x> <http://ex/p> <http://ex/y> )>> .\n\
         _:u <http://ex/src> <http://ex/wu> .\n",
    );
    let quads = parse_statements(&nt, "nt").unwrap();
    let (bytes, _) = assemble_dataset(quads, &[]);
    let rete = Rete::open(&bytes).unwrap();
    let rows = |q: &str| {
        let (_, sols) = eval_sparql(&rete, q).unwrap();
        let mut v: Vec<String> = sols
            .iter()
            .map(|b| {
                let mut kv: Vec<_> = b.iter().map(|(k, v)| format!("{k}={v}")).collect();
                kv.sort();
                kv.join(" ")
            })
            .collect();
        v.sort();
        v
    };
    let ann = rows("SELECT ?a ?c ?w WHERE { ?a <http://ex/p> ?c {| <http://ex/src> ?w |} }");
    let expanded = rows(
        "SELECT ?a ?c ?w WHERE { ?a <http://ex/p> ?c . ?r <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> \
         <<( ?a <http://ex/p> ?c )>> . ?r <http://ex/src> ?w }",
    );
    // 300 annotated triples; the same triple (s_i, o_{i%7}) repeats only by i, so
    // each is one row. The unasserted `x p y` is not an annotation of anything.
    assert_eq!(ann.len(), 300);
    assert_eq!(ann, expanded);
    // The reifier form alone sees the unasserted statement too.
    let reified = rows("SELECT ?a ?w WHERE { << ?a <http://ex/p> ?c >> <http://ex/src> ?w }");
    assert_eq!(reified.len(), 301);
    // Two annotation blocks on one triple are two reifiers: both rows.
    let two = rows(
        "SELECT ?w ?w2 WHERE { <http://ex/s0> <http://ex/p> <http://ex/o0> \
         {| <http://ex/src> ?w |} {| <http://ex/src> ?w2 |} }",
    );
    assert_eq!(two, vec!["w2=<http://ex/w0> w=<http://ex/w0>"]);
}
