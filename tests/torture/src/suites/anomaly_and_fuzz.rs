use std::collections::BTreeSet;
use std::io;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use oxigraph::io::RdfFormat;
use oxigraph::sparql::{QueryResults, SparqlEvaluator};
use oxigraph::store::Store;
use rand::rngs::StdRng;
use rand::{Rng, SeedableRng};
use rete_core::build_record::finish_in_ram_with;
use rete_core::csr_section::CsrBuildOpts;
use rete_core::guard::{set_clock, Budget, QueryLimits};
use rete_core::index::PermSet;
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions, RawQuad};
use rete_core::reader::{CountingReader, RangeReader, SliceReader};
use rete_core::sparql::{eval_query, eval_query_with, QueryOpts, QueryOutput, SparqlError};
use rete_core::v06::write::WriteOpts;
use rete_core::v06::{Header06, Root06, HEADER_LEN as HEADER06_LEN};
use rete_core::vector_index::VectorIndexOptions;
use rete_core::write_opts::{test_overrides, DictCodec, ShapeOpts};
use rete_core::{verify, verify_ranged, Binding, Rete};

use crate::harness::{RunMode, SuiteCtx, SuiteReport};

// ---------------------------------------------------------------------------
// Readers for Lazy & Fault-Injection Testing
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct RemoteMemReader(Arc<[u8]>);

impl RangeReader for RemoteMemReader {
    fn is_local(&self) -> bool {
        false
    }

    fn len(&self) -> u64 {
        self.0.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> io::Result<Vec<u8>> {
        let end = offset
            .checked_add(len)
            .filter(|&e| e <= self.0.len() as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "range out of bounds"))?;
        Ok(self.0[offset as usize..end as usize].to_vec())
    }
}

struct FaultyRangeReader {
    data: Arc<[u8]>,
    fail_on_call: u64,
    calls: AtomicU64,
    kind: io::ErrorKind,
}

impl FaultyRangeReader {
    fn new(data: Arc<[u8]>, fail_on_call: u64, kind: io::ErrorKind) -> Self {
        Self {
            data,
            fail_on_call,
            calls: AtomicU64::new(0),
            kind,
        }
    }

    fn call_count(&self) -> u64 {
        self.calls.load(Ordering::Relaxed)
    }
}

impl RangeReader for FaultyRangeReader {
    fn is_local(&self) -> bool {
        false
    }

    fn len(&self) -> u64 {
        self.data.len() as u64
    }

    fn read_at(&self, offset: u64, len: u64) -> io::Result<Vec<u8>> {
        let n = self.calls.fetch_add(1, Ordering::Relaxed) + 1;
        if n == self.fail_on_call {
            return Err(io::Error::new(
                self.kind,
                format!("injected I/O failure ({:?}) on read_at #{n}", self.kind),
            ));
        }
        let end = offset
            .checked_add(len)
            .filter(|&e| e <= self.data.len() as u64)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "range out of bounds"))?;
        Ok(self.data[offset as usize..end as usize].to_vec())
    }
}

// ---------------------------------------------------------------------------
// 1. Seeded Metamorphic Graph & Query Fuzzer + Oxigraph Oracle
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
enum FuzzFormat {
    V08Perm6,
    V08Perm3,
    V09Shape2,
    V08TypedFsst,
    V09ShapeTypedFsstLazy,
}

impl FuzzFormat {
    const ALL: [Self; 5] = [
        Self::V08Perm6,
        Self::V08Perm3,
        Self::V09Shape2,
        Self::V08TypedFsst,
        Self::V09ShapeTypedFsstLazy,
    ];

    fn label(self) -> &'static str {
        match self {
            Self::V08Perm6 => "0x08-6perm",
            Self::V08Perm3 => "0x08-3perm",
            Self::V09Shape2 => "0x09-shape-2perm",
            Self::V08TypedFsst => "0x08-typed-fsst",
            Self::V09ShapeTypedFsstLazy => "0x09-shape-typed-fsst-lazy",
        }
    }
}

fn build_fuzz_variant(quads: &[RawQuad], fmt: FuzzFormat) -> Result<Rete> {
    let small_shapes = ShapeOpts {
        tile_budget: 384,
        group_cap: 2048,
        block_ids: 32,
        leaf_target: 512,
        layout: 1,
        drop_merge_perms: true,
        omit_spo: true,
    };

    let bytes = match fmt {
        FuzzFormat::V08Perm6 => {
            let mut o = AssembleOptions::bindings();
            o.with_pyramid = false;
            o.perms = PermSet::ALL;
            let (v5, _) = assemble_dataset_opts(quads.to_vec(), &o, |_, _| Vec::new());
            finish_in_ram_with(v5, None, WriteOpts::default())?
        }
        FuzzFormat::V08Perm3 => {
            let mut o = AssembleOptions::bindings();
            o.with_pyramid = false;
            o.perms = PermSet::CORE;
            let (v5, _) = assemble_dataset_opts(quads.to_vec(), &o, |_, _| Vec::new());
            finish_in_ram_with(v5, None, WriteOpts::default())?
        }
        FuzzFormat::V09Shape2 => {
            let mut o = AssembleOptions::bindings();
            o.with_pyramid = false;
            o.perms = PermSet::POS_OSP;
            let (v5, _) = assemble_dataset_opts(quads.to_vec(), &o, |_, _| Vec::new());
            finish_in_ram_with(
                v5,
                None,
                WriteOpts::default().with_shapes(Some(small_shapes)),
            )?
        }
        FuzzFormat::V08TypedFsst => test_overrides::with_local_opts(
            Some(DictCodec::Fsst),
            Some(4096),
            Some(true),
            || -> Result<Vec<u8>> {
                let mut o = AssembleOptions::bindings();
                o.with_pyramid = false;
                o.perms = PermSet::ALL;
                let (v5, _) = assemble_dataset_opts(quads.to_vec(), &o, |_, _| Vec::new());
                Ok(finish_in_ram_with(
                    v5,
                    None,
                    WriteOpts::default().with_typed_values(true),
                )?)
            },
        )?,
        FuzzFormat::V09ShapeTypedFsstLazy => {
            let b = test_overrides::with_local_opts(
                Some(DictCodec::Fsst),
                Some(4096),
                Some(true),
                || -> Result<Vec<u8>> {
                    let mut o = AssembleOptions::bindings();
                    o.with_pyramid = false;
                    o.perms = PermSet::POS_OSP;
                    let (v5, _) = assemble_dataset_opts(quads.to_vec(), &o, |_, _| Vec::new());
                    Ok(finish_in_ram_with(
                        v5,
                        None,
                        WriteOpts::default()
                            .with_shapes(Some(small_shapes))
                            .with_typed_values(true)
                            .with_elide_triple_term_strings(true),
                    )?)
                },
            )?;
            let reader = CountingReader::new(RemoteMemReader(Arc::from(b)));
            return Ok(Rete::open_ranged_lazy_with(reader, 1024)?);
        }
    };
    Ok(Rete::open(&bytes)?)
}

fn generate_seeded_dataset(rng: &mut StdRng, idx: usize) -> Vec<RawQuad> {
    let n_nodes = rng.gen_range(10..=26);
    let n_bnodes = rng.gen_range(2..=6);
    let n_stmts = rng.gen_range(35..=95);

    let classes = [
        "<http://ex/Person>",
        "<http://ex/Sensor>",
        "<http://ex/Item>",
    ];
    let unicode_samples = [
        "Zürich",
        "東京グラフ",
        "مرحبا",
        "Ελλάδα",
        "café-naïve",
        "🦀rete",
        "plain_ascii",
    ];
    let dates = ["2020-01-01", "2023-06-15", "2025-12-31", "1999-11-09"];

    let pick_subject = |rng: &mut StdRng| -> String {
        if rng.gen_ratio(1, 6) {
            format!("_:b{}", rng.gen_range(0..n_bnodes))
        } else {
            format!("<http://ex/s{}_{}>", idx % 4, rng.gen_range(0..n_nodes))
        }
    };
    let pick_iri_node = |rng: &mut StdRng| -> String {
        format!("<http://ex/s{}_{}>", idx % 4, rng.gen_range(0..n_nodes))
    };

    let mut set: BTreeSet<RawQuad> = BTreeSet::new();

    // Ensure every graph has numeric, non-numeric, and NaN values on `<http://ex/num>`
    // so the Partition Law exercises all 3 branches non-vacuously!
    set.insert((
        pick_iri_node(rng),
        "<http://ex/num>".into(),
        "\"0\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
        None,
    ));
    set.insert((
        pick_iri_node(rng),
        "<http://ex/num>".into(),
        "\"-42\"^^<http://www.w3.org/2001/XMLSchema#integer>".into(),
        None,
    ));
    set.insert((
        pick_iri_node(rng),
        "<http://ex/num>".into(),
        "\"NaN\"^^<http://www.w3.org/2001/XMLSchema#double>".into(),
        None,
    ));
    set.insert((
        pick_iri_node(rng),
        "<http://ex/num>".into(),
        "\"not-numeric\"".into(),
        None,
    ));

    for _ in 0..n_stmts {
        let graph = if rng.gen_ratio(1, 5) {
            Some(format!("<http://ex/g{}>", rng.gen_range(0..2)))
        } else {
            None
        };
        let s = pick_subject(rng);
        let kind = rng.gen_range(0..9);
        let (p, o) = match kind {
            0 => (
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".to_string(),
                classes[rng.gen_range(0..classes.len())].to_string(),
            ),
            1 => ("<http://ex/edge>".to_string(), pick_subject(rng)),
            2 => {
                // Integer on `:num`
                let v = rng.gen_range(-200..=200);
                (
                    "<http://ex/num>".to_string(),
                    format!("\"{v}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                )
            }
            3 => {
                // Decimal on `:num`
                let whole = rng.gen_range(-99..=99);
                let frac = rng.gen_range(0..100);
                (
                    "<http://ex/num>".to_string(),
                    format!("\"{whole}.{frac:02}\"^^<http://www.w3.org/2001/XMLSchema#decimal>"),
                )
            }
            4 => {
                // Double (including occasional NaN / -0.0 / finite) on `:num`
                let tok = if rng.gen_ratio(1, 10) {
                    "\"NaN\"^^<http://www.w3.org/2001/XMLSchema#double>".to_string()
                } else {
                    let f = (rng.gen_range(-500..=500) as f64) * 0.25;
                    format!("\"{f:.2}\"^^<http://www.w3.org/2001/XMLSchema#double>")
                };
                ("<http://ex/num>".to_string(), tok)
            }
            5 => {
                // Unicode literal (sometimes on `:num` to test mixed-type predicates!)
                let u = unicode_samples[rng.gen_range(0..unicode_samples.len())];
                let pred = if rng.gen_ratio(1, 4) {
                    "<http://ex/num>"
                } else {
                    "<http://ex/label>"
                };
                let obj = if rng.gen_bool(0.5) {
                    format!("\"{u}\"")
                } else {
                    format!("\"{u}\"@en")
                };
                (pred.to_string(), obj)
            }
            6 => {
                let d = dates[rng.gen_range(0..dates.len())];
                (
                    "<http://ex/created>".to_string(),
                    format!("\"{d}\"^^<http://www.w3.org/2001/XMLSchema#date>"),
                )
            }
            7 => {
                let lon = (rng.gen_range(-170..=170) as f64) + 0.5;
                let lat = (rng.gen_range(-80..=80) as f64) + 0.25;
                (
                    "<http://www.opengis.net/ont/geosparql#asWKT>".to_string(),
                    format!(
                        "\"POINT({lon:.2} {lat:.2})\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>"
                    ),
                )
            }
            _ => {
                let a = pick_iri_node(rng);
                let b = pick_iri_node(rng);
                (
                    "<http://ex/about>".to_string(),
                    format!("<<{a} <http://ex/edge> {b}>>"),
                )
            }
        };
        set.insert((s, p, o, graph));
    }

    set.into_iter().collect()
}

fn quads_to_nquads_12(quads: &[RawQuad]) -> String {
    fn render_term(t: &str) -> String {
        if let Some(inner) = t.strip_prefix("<<").and_then(|s| s.strip_suffix(">>")) {
            // Convert `<<s p o>>` into RDF 1.2 N-Quads `<<( s p o )>>` for Oxigraph 0.5 (`rdf-12`)
            format!("<<( {inner} )>>")
        } else {
            t.to_string()
        }
    }
    let mut out = String::new();
    for (s, p, o, g) in quads {
        let rs = render_term(s);
        let ro = render_term(o);
        match g {
            Some(gn) => out.push_str(&format!("{rs} {p} {ro} {gn} .\n")),
            None => out.push_str(&format!("{rs} {p} {ro} .\n")),
        }
    }
    out
}

fn select_count_scalar(rete: &Rete, q: &str) -> Result<usize> {
    match eval_query(rete, q)? {
        QueryOutput::Select(_, solutions) => {
            let c_tok = solutions
                .first()
                .and_then(|b| b.get("c"))
                .context("missing ?c binding in COUNT(*)")?;
            let lex = c_tok
                .strip_prefix('"')
                .and_then(|s| s.split('"').next())
                .unwrap_or("0");
            Ok(lex.parse::<usize>()?)
        }
        other => anyhow::bail!("expected SELECT output for COUNT(*), got {other:?}"),
    }
}

fn select_rows_len(rete: &Rete, q: &str) -> Result<usize> {
    match eval_query(rete, q)? {
        QueryOutput::Select(_, solutions) => Ok(solutions.len()),
        other => anyhow::bail!("expected SELECT output, got {other:?}"),
    }
}

fn ask_bool(rete: &Rete, q: &str) -> Result<bool> {
    match eval_query(rete, q)? {
        QueryOutput::Ask(b) => Ok(b),
        other => anyhow::bail!("expected ASK output, got {other:?}"),
    }
}

fn canonical_nonblank_rows(vars: &[String], sols: &[Binding]) -> Vec<Vec<Option<String>>> {
    let mut rows: Vec<Vec<Option<String>>> = sols
        .iter()
        .map(|b| {
            vars.iter()
                .map(|v| {
                    b.get(v).map(|tok| {
                        if tok.starts_with("_:") {
                            "_:BNODE".to_string()
                        } else {
                            tok.clone()
                        }
                    })
                })
                .collect()
        })
        .collect();
    rows.sort();
    rows
}

fn oxigraph_count(store: &Store, q: &str) -> Result<usize> {
    let res = SparqlEvaluator::new()
        .parse_query(q)?
        .on_store(store)
        .execute()?;
    match res {
        QueryResults::Solutions(sols) => {
            let mut n = 0usize;
            for s in sols {
                let _ = s?;
                n += 1;
            }
            Ok(n)
        }
        other => anyhow::bail!("expected Oxigraph Solutions, got {}", other_kind(&other)),
    }
}

fn oxigraph_ask(store: &Store, q: &str) -> Result<bool> {
    let res = SparqlEvaluator::new()
        .parse_query(q)?
        .on_store(store)
        .execute()?;
    match res {
        QueryResults::Boolean(b) => Ok(b),
        other => anyhow::bail!("expected Oxigraph Boolean, got {}", other_kind(&other)),
    }
}

fn other_kind(r: &QueryResults<'_>) -> &'static str {
    match r {
        QueryResults::Solutions(_) => "Solutions",
        QueryResults::Boolean(_) => "Boolean",
        QueryResults::Graph(_) => "Graph",
    }
}

fn dump_all_quads(rete: &Rete) -> BTreeSet<RawQuad> {
    let mut out: BTreeSet<RawQuad> = rete
        .dump(None)
        .into_iter()
        .map(|(s, p, o)| (s, p, o, None))
        .collect();
    for g in ["<http://ex/g0>", "<http://ex/g1>"] {
        for (s, p, o) in rete.dump(Some(g)) {
            out.insert((s, p, o, Some(g.to_string())));
        }
    }
    out
}

fn run_seeded_metamorphic_fuzzer(ctx: &SuiteCtx, rep: &mut SuiteReport) -> Result<()> {
    let n_graphs = match ctx.mode {
        RunMode::Fast => 15,
        RunMode::Standard => 50,
        RunMode::Soak => 250,
    };
    let mut rng = StdRng::seed_from_u64(ctx.seed);

    let patterns = [
        "?s <http://ex/num> ?v",
        "?s <http://ex/edge> ?o . ?o <http://ex/num> ?v",
        "?s a <http://ex/Person> . OPTIONAL { ?s <http://ex/label> ?l }",
        "GRAPH ?g { ?s ?p ?o }",
        "?s <http://ex/about> ?qt",
    ];

    for g_idx in 0..n_graphs {
        rep.cases += 1;
        let quads = generate_seeded_dataset(&mut rng, g_idx);
        let input_set: BTreeSet<RawQuad> = quads.iter().cloned().collect();

        // Load into Oxigraph 0.5 as independent reference oracle
        let store = Store::new()?;
        let nq_text = quads_to_nquads_12(&quads);
        store
            .load_from_reader(RdfFormat::NQuads, nq_text.as_bytes())
            .with_context(|| format!("Oxigraph N-Quads load failed on graph #{g_idx}"))?;

        let mut built: Vec<(&'static str, Rete)> = Vec::with_capacity(FuzzFormat::ALL.len());
        for fmt in FuzzFormat::ALL {
            let r = build_fuzz_variant(&quads, fmt)
                .with_context(|| format!("build failed on graph #{g_idx} ({})", fmt.label()))?;
            built.push((fmt.label(), r));
        }
        rep.matrix_runs += built.len();

        // Law 1: `dump` quad set == input set across all built formats
        for (flabel, rete) in &built {
            let dumped = dump_all_quads(rete);
            rep.check_eq(
                dumped,
                input_set.clone(),
                &format!("graph#{g_idx} Law1 dump==input [{flabel}]"),
            );
        }

        // Laws 2, 3 & 6 across patterns:
        // - Law 2: `SELECT (COUNT(*) AS ?c) WHERE { P }` == `|SELECT * WHERE { P }|`
        // - Law 3: `ASK WHERE { P }` == (`row_count > 0`)
        // - Law 6: Cross-format exact agreement + Oxigraph agreement
        for pat in patterns {
            let sel_q = format!("SELECT * WHERE {{ {pat} }}");
            let cnt_q = format!("SELECT (COUNT(*) AS ?c) WHERE {{ {pat} }}");
            let ask_q = format!("ASK WHERE {{ {pat} }}");

            let oxi_n = oxigraph_count(&store, &sel_q)?;
            let oxi_b = oxigraph_ask(&store, &ask_q)?;

            let mut baseline_rows: Option<Vec<Vec<Option<String>>>> = None;
            for (flabel, rete) in &built {
                let out = eval_query(rete, &sel_q)?;
                let (vars, sols) = match &out {
                    QueryOutput::Select(vars, solutions) => (vars, solutions),
                    _ => unreachable!(),
                };
                let n = sols.len();
                let c = select_count_scalar(rete, &cnt_q)?;
                let a = ask_bool(rete, &ask_q)?;

                // Law 2
                rep.check_eq(
                    c,
                    n,
                    &format!("graph#{g_idx} Law2 COUNT==len ({pat}) [{flabel}]"),
                );
                // Law 3
                rep.check_eq(
                    a,
                    n > 0,
                    &format!("graph#{g_idx} Law3 ASK==(len>0) ({pat}) [{flabel}]"),
                );
                // Law 6a: Oxigraph row count & ASK agreement
                rep.check_eq(
                    n,
                    oxi_n,
                    &format!("graph#{g_idx} Law6 Oxigraph count ({pat}) [{flabel}]"),
                );
                rep.check_eq(
                    a,
                    oxi_b,
                    &format!("graph#{g_idx} Law6 Oxigraph ASK ({pat}) [{flabel}]"),
                );

                // Law 6b: Cross-format exact row agreement
                let canon = canonical_nonblank_rows(vars, sols);
                if let Some(base) = &baseline_rows {
                    rep.check_eq(
                        &canon,
                        base,
                        &format!("graph#{g_idx} Law6 cross-format rows ({pat}) [{flabel}]"),
                    );
                } else {
                    baseline_rows = Some(canon);
                }
            }
        }

        // Law 4: Partition Law on `?s <http://ex/num> ?v`:
        // rows(FILTER(?v >= 0)) + rows(FILTER(?v < 0)) + rows(FILTER(!isNumeric(?v) || ?v != ?v)) == total!
        let q_total = "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v }";
        let q_ge0 = "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v . FILTER(?v >= 0) }";
        let q_lt0 = "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v . FILTER(?v < 0) }";
        let q_nan_or_nonnum =
            "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v . FILTER(!isNumeric(?v) || ?v != ?v) }";

        let oxi_ge0 = oxigraph_count(&store, q_ge0)?;
        let oxi_lt0 = oxigraph_count(&store, q_lt0)?;
        let oxi_other = oxigraph_count(&store, q_nan_or_nonnum)?;

        for (flabel, rete) in &built {
            let n_tot = select_rows_len(rete, q_total)?;
            let n_ge0 = select_rows_len(rete, q_ge0)?;
            let n_lt0 = select_rows_len(rete, q_lt0)?;
            let n_other = select_rows_len(rete, q_nan_or_nonnum)?;
            rep.check_eq(
                n_ge0 + n_lt0 + n_other,
                n_tot,
                &format!("graph#{g_idx} Law4 numeric partition sum [{flabel}]"),
            );
            rep.check_eq(
                n_ge0,
                oxi_ge0,
                &format!("graph#{g_idx} Law4 >=0 Oxigraph [{flabel}]"),
            );
            rep.check_eq(
                n_lt0,
                oxi_lt0,
                &format!("graph#{g_idx} Law4 <0 Oxigraph [{flabel}]"),
            );
            rep.check_eq(
                n_other,
                oxi_other,
                &format!("graph#{g_idx} Law4 NaN/non-numeric Oxigraph [{flabel}]"),
            );
        }

        // Law 5: Monotonicity
        // (a) Filter conjunction monotonicity: `|Q(P FILTER(C1 && C2))| <= |Q(P FILTER(C1))| <= |Q(P)|`
        // (b) Join restriction on distinct subject projection: `|DISTINCT ?s (P1 . P2)| <= |DISTINCT ?s (P1)|`
        // (c) Union sub-additivity: `|Q(P1 UNION P2)| == |Q(P1)| + |Q(P2)|` and
        //     `|DISTINCT ?s (P1 UNION P2)| <= |DISTINCT ?s (P1)| + |DISTINCT ?s (P2)|`
        let q_f0 = "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v }";
        let q_f1 = "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v . FILTER(?v >= -50) }";
        let q_f12 = "SELECT ?s ?v WHERE { ?s <http://ex/num> ?v . FILTER(?v >= -50 && ?v <= 50) }";

        let q_p1 = "SELECT DISTINCT ?s WHERE { ?s <http://ex/num> ?v }";
        let q_p12 = "SELECT DISTINCT ?s WHERE { ?s <http://ex/num> ?v . ?s <http://ex/edge> ?o }";

        let q_u1 = "SELECT DISTINCT ?s WHERE { ?s a <http://ex/Person> }";
        let q_u2 = "SELECT DISTINCT ?s WHERE { ?s <http://ex/edge> ?o }";
        let q_u12 = "SELECT DISTINCT ?s WHERE { { ?s a <http://ex/Person> } UNION { ?s <http://ex/edge> ?o } }";

        for (flabel, rete) in &built {
            let nf0 = select_rows_len(rete, q_f0)?;
            let nf1 = select_rows_len(rete, q_f1)?;
            let nf12 = select_rows_len(rete, q_f12)?;
            rep.check(
                nf12 <= nf1 && nf1 <= nf0,
                || format!("graph#{g_idx} Law5 filter monotonicity violated: {nf12} <= {nf1} <= {nf0} [{flabel}]"),
            );

            let np1 = select_rows_len(rete, q_p1)?;
            let np12 = select_rows_len(rete, q_p12)?;
            rep.check(np12 <= np1, || {
                format!("graph#{g_idx} Law5 join monotonicity violated: {np12} <= {np1} [{flabel}]")
            });

            let nu1 = select_rows_len(rete, q_u1)?;
            let nu2 = select_rows_len(rete, q_u2)?;
            let nu12 = select_rows_len(rete, q_u12)?;
            rep.check(
                nu12 <= nu1 + nu2 && nu12 >= nu1.max(nu2),
                || format!("graph#{g_idx} Law5 union bound violated: max({nu1},{nu2}) <= {nu12} <= {} [{flabel}]", nu1 + nu2),
            );
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// 2. Hostile Byte-Corruption, Truncation & `FaultyRangeReader` Torture
// ---------------------------------------------------------------------------

fn encode_base64(bytes: &[u8]) -> String {
    const LUT: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = chunk.get(1).copied().unwrap_or(0) as u32;
        let b2 = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(LUT[((n >> 18) & 63) as usize] as char);
        out.push(LUT[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(LUT[((n >> 6) & 63) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(LUT[(n & 63) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Build a maximally rich `.rete` carrying typed values, FSST, spatial WKB/R-tree,
/// quantized IVF vectors, paged CSR, blobs, triple terms, text index, label index,
/// schema, pyramid, and (for `v09`) shape-columnar order + Group 4 string elision!
fn build_rich_multimodal_rete(v09: bool) -> Result<Vec<u8>> {
    let mut quads: Vec<RawQuad> = Vec::new();
    // Valid PNG header + payload >= 256 bytes so `--blobs=128` stores it in `BLOB_DATA`
    let mut png_blob = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    for i in 0..320u16 {
        png_blob.extend_from_slice(&i.to_le_bytes());
    }
    let b64 = encode_base64(&png_blob);

    for i in 0..48usize {
        let s = format!("<http://ex/entity_{i}>");
        let next = format!("<http://ex/entity_{}>", (i + 1) % 48);
        quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            "<http://ex/Node>".into(),
            None,
        ));
        quads.push((
            s.clone(),
            "<http://www.w3.org/2000/01/rdf-schema#label>".into(),
            format!("\"Entity number {i} search token alpha beta\"@en"),
            None,
        ));
        quads.push((s.clone(), "<http://ex/linksTo>".into(), next.clone(), None));
        quads.push((
            s.clone(),
            "<http://ex/metric>".into(),
            format!(
                "\"{}\"^^<http://www.w3.org/2001/XMLSchema#integer>",
                (i as i64) * 13 - 200
            ),
            None,
        ));
        quads.push((
            s.clone(),
            "<http://ex/ratio>".into(),
            format!("\"{}.25\"^^<http://www.w3.org/2001/XMLSchema#decimal>", i),
            None,
        ));
        // Spatial WKT point
        let lon = -20.0 + (i as f64) * 0.75;
        let lat = 40.0 + (i as f64) * 0.25;
        quads.push((
            s.clone(),
            "<http://www.opengis.net/ont/geosparql#asWKT>".into(),
            format!(
                "\"POINT({lon:.3} {lat:.3})\"^^<http://www.opengis.net/ont/geosparql#wktLiteral>"
            ),
            None,
        ));
        // 4D embedding vector
        let v0 = ((i % 7) as f32 + 1.0) * 0.1;
        let v1 = ((i % 5) as f32 + 1.0) * 0.2;
        let v2 = ((i % 3) as f32 + 1.0) * 0.3;
        let v3 = 0.5_f32;
        quads.push((
            s.clone(),
            "<http://ex/embedding>".into(),
            format!("\"[{v0:.2}, {v1:.2}, {v2:.2}, {v3:.2}]\"^^<https://w3id.org/rete/ns#vector>"),
            None,
        ));
        // Structured triple term
        quads.push((
            s.clone(),
            "<http://ex/provenance>".into(),
            format!("<<{s} <http://ex/linksTo> {next}>>"),
            None,
        ));
        if i % 8 == 0 {
            quads.push((
                s.clone(),
                "<http://ex/icon>".into(),
                format!("\"{b64}\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>"),
                None,
            ));
        }
        if i % 4 == 0 {
            quads.push((
                s,
                "<http://ex/inNamed>".into(),
                "\"named-payload\"".into(),
                Some("<http://ex/g_named>".into()),
            ));
        }
    }

    let vec_opts = VectorIndexOptions::default();
    let csr_opts = CsrBuildOpts {
        reverse: true,
        page_bytes: 512,
    };

    test_overrides::with_local_opts(
        Some(DictCodec::Fsst),
        Some(4096),
        Some(true),
        || -> Result<Vec<u8>> {
            let mut ao = AssembleOptions::bindings();
            ao.with_pyramid = true;
            ao.with_text_index = true;
            ao.label_index = true;
            ao.schema = true;
            ao.blobs = Some(128);
            ao.spatial_index = true;
            ao.vector_index = Some(&vec_opts);
            ao.csr = Some(csr_opts);
            ao.perms = if v09 { PermSet::POS_OSP } else { PermSet::ALL };

            let card_json = br#"{"title":"Hostile Anomaly Target","triple_count":390,"quad_count":402,"named_graph_count":1,"term_count":300}"#;
            let (v5, _) = assemble_dataset_opts(quads, &ao, |_, _| card_json.to_vec());

            let mut wo = WriteOpts::default()
                .with_typed_values(true)
                .with_csr(Some(csr_opts));
            if v09 {
                let shape_opts = ShapeOpts {
                    tile_budget: 384,
                    group_cap: 2048,
                    block_ids: 16,
                    leaf_target: 512,
                    layout: 1,
                    drop_merge_perms: true,
                    omit_spo: true,
                };
                wo = wo
                    .with_shapes(Some(shape_opts))
                    .with_elide_triple_term_strings(true);
            }
            Ok(finish_in_ram_with(v5, Some(br#"{"torture":true}"#), wo)?)
        },
    )
}

/// Probe a possibly-corrupted image via resident + lazy open, `verify`, `verify_ranged`,
/// and sample SPARQL queries touching every major subsystem. Must NEVER panic!
fn exercise_untrusted_bytes(bytes: &[u8]) {
    let _ = verify(bytes);
    let slice = SliceReader::new(bytes);
    let _ = verify_ranged(&slice);

    let sample_queries = [
        "SELECT ?s ?o WHERE { ?s <http://ex/linksTo> ?o } LIMIT 10",
        "SELECT ?s ?v WHERE { ?s <http://ex/metric> ?v . FILTER(?v > 0) }",
        "SELECT ?s ?p WHERE { ?s <http://ex/provenance> ?p } LIMIT 8",
        "SELECT ?s WHERE { GRAPH <http://ex/g_named> { ?s ?p ?o } }",
        "SELECT ?s ?ic WHERE { ?s <http://ex/icon> ?ic } LIMIT 2",
    ];

    if let Ok(r) = Rete::open(bytes) {
        let _ = r.dump(None);
        let _ = r.predicate_stats();
        for q in sample_queries {
            let _ = eval_query(&r, q);
        }
    }

    let shared: Arc<[u8]> = Arc::from(bytes.to_vec());
    let reader = CountingReader::new(RemoteMemReader(shared));
    if let Ok(lazy) = Rete::open_ranged_lazy_with(reader, 1024) {
        let _ = lazy.dump(None);
        for q in sample_queries {
            let _ = eval_query(&lazy, q);
        }
    }
}

/// Returns hashed byte intervals `(start, end, region_name)` where ANY modification MUST
/// cause `verify` and `verify_ranged` to reject the file (`Err` or `Ok(false)`).
fn hashed_intervals(bytes: &[u8]) -> Result<Vec<(usize, usize, String)>> {
    let h = Header06::from_bytes(&bytes[..HEADER06_LEN])?;
    let root_start = HEADER06_LEN;
    let root_end = root_start + (h.root_len as usize);
    let root = Root06::decode(&bytes[root_start..root_end], h.internal_codec)?;

    let mut spans = Vec::new();
    // Header magic/version/content_hash/root_digest/card_digest/offsets (bytes 0..128)
    // Note: bytes 0..120 in Header06 are all covered by Header06::from_bytes or content_hash(&h);
    // let's check reserved bytes or exact active header ranges + root + card + every section + footer!
    spans.push((0, 80, "header-core".to_string()));
    spans.push((root_start, root_end, "root-unit-tags".to_string()));
    let cr = h.card_range();
    if cr.len > 0 {
        spans.push((
            cr.offset as usize,
            (cr.offset + cr.len) as usize,
            "card".to_string(),
        ));
    }
    for sec in &root.sections {
        let range = sec.abs(&h)?;
        spans.push((
            range.offset as usize,
            (range.offset + range.len) as usize,
            format!("sec-{}", rete_core::v06::kind::name(sec.kind)),
        ));
    }
    spans.push((bytes.len() - 8, bytes.len(), "footer".to_string()));
    Ok(spans)
}

fn run_hostile_corruption_and_faulty_io(ctx: &SuiteCtx, rep: &mut SuiteReport) -> Result<()> {
    let trunc_step = match ctx.mode {
        RunMode::Fast => 64,
        RunMode::Standard => 17,
        RunMode::Soak => 4,
    };
    let mutations_per_section = match ctx.mode {
        RunMode::Fast => 4,
        RunMode::Standard => 10,
        RunMode::Soak => 30,
    };

    let mut rng = StdRng::seed_from_u64(ctx.seed ^ 0xBAD0_C0DE_55AA);

    for (tag_name, is_v09) in [("rich-0x08", false), ("rich-0x09", true)] {
        rep.matrix_runs += 1;
        let clean = build_rich_multimodal_rete(is_v09)
            .with_context(|| format!("build_rich_multimodal_rete failed for {tag_name}"))?;
        rep.check(verify(&clean).unwrap_or(false), || {
            format!("clean {tag_name} failed verify")
        });
        rep.check(
            verify_ranged(&SliceReader::new(&clean)).unwrap_or(false),
            || format!("clean {tag_name} failed verify_ranged"),
        );

        let intervals = hashed_intervals(&clean)?;
        rep.check(intervals.len() >= 14, || {
            format!(
                "expected >=14 active sections in {tag_name}, got {}",
                intervals.len()
            )
        });

        // --- A. Systematic Prefix Truncations ---
        let mut cut_points: BTreeSet<usize> = (0..clean.len()).step_by(trunc_step).collect();
        for boundary in [
            0,
            1,
            3,
            4,
            7,
            8,
            63,
            64,
            127,
            128,
            129,
            clean.len().saturating_sub(9),
            clean.len().saturating_sub(8),
            clean.len().saturating_sub(7),
            clean.len().saturating_sub(1),
        ] {
            if boundary < clean.len() {
                cut_points.insert(boundary);
            }
        }

        for cut in cut_points {
            rep.cases += 1;
            let prefix = &clean[..cut];
            let outcome = catch_unwind(AssertUnwindSafe(|| {
                let v1 = verify(prefix);
                let sr = SliceReader::new(prefix);
                let v2 = verify_ranged(&sr);
                exercise_untrusted_bytes(prefix);
                (v1, v2)
            }));
            match outcome {
                Err(_) => {
                    rep.check(false, || {
                        format!(
                            "PANIC on prefix truncation len={cut}/{} [{tag_name}]",
                            clean.len()
                        )
                    });
                }
                Ok((v1, v2)) => {
                    rep.check(
                        !matches!(v1, Ok(true)) && !matches!(v2, Ok(true)),
                        || {
                            format!(
                                "truncated prefix len={cut}/{} falsely passed verify! ({v1:?}, {v2:?}) [{tag_name}]",
                                clean.len()
                            )
                        },
                    );
                }
            }
        }

        // --- B. Targeted & Seeded Corruptions Across Every Section ---
        // Modes:
        // 0 = single-byte bitflip (`^= 0xA5`)
        // 1 = 4-byte LE hostile length (`0xFFFF_FFFF`)
        // 2 = 10-byte varint-0xFF overflow run (`[0xFF; 10]`)
        // 3 = 8-byte u64 offset overflow (`0xFFFF_FFFF_FFFF_FFF8`)
        for (start, end, sec_label) in &intervals {
            let span = end.saturating_sub(*start);
            if span == 0 {
                continue;
            }
            for m in 0..mutations_per_section {
                rep.cases += 1;
                let pos = if m == 0 {
                    *start // exact start of section/header/footer
                } else if m == 1 {
                    end - 1 // exact final byte of section
                } else {
                    start + rng.gen_range(0..span)
                };

                let mode = (m + pos) % 4;
                let mut mutated = clean.clone();
                match mode {
                    0 => {
                        mutated[pos] ^= 0xA5;
                    }
                    1 => {
                        let patch = 0xFFFF_FFFF_u32.to_le_bytes();
                        for (k, &b) in patch.iter().enumerate() {
                            if pos + k < *end {
                                mutated[pos + k] =
                                    b ^ if mutated[pos + k] == b { 0x01 } else { 0x00 };
                            }
                        }
                    }
                    2 => {
                        for k in 0..10 {
                            if pos + k < *end {
                                mutated[pos + k] =
                                    if mutated[pos + k] == 0xFF { 0xFE } else { 0xFF };
                            }
                        }
                    }
                    _ => {
                        let patch = 0xFFFF_FFFF_FFFF_FFF8_u64.to_le_bytes();
                        for (k, &b) in patch.iter().enumerate() {
                            if pos + k < *end {
                                mutated[pos + k] =
                                    b ^ if mutated[pos + k] == b { 0x01 } else { 0x00 };
                            }
                        }
                    }
                }
                if mutated == clean {
                    mutated[pos] ^= 0x01;
                }

                let outcome = catch_unwind(AssertUnwindSafe(|| {
                    let v1 = verify(&mutated);
                    let sr = SliceReader::new(&mutated);
                    let v2 = verify_ranged(&sr);
                    exercise_untrusted_bytes(&mutated);
                    (v1, v2)
                }));
                match outcome {
                    Err(_) => {
                        rep.check(false, || {
                            format!(
                                "PANIC on corrupted {tag_name} section `{sec_label}` at offset {pos} (mode {mode})"
                            )
                        });
                    }
                    Ok((v1, v2)) => {
                        rep.check(
                            !matches!(v1, Ok(true)) && !matches!(v2, Ok(true)),
                            || {
                                format!(
                                    "corrupted content in `{sec_label}` at offset {pos} (mode {mode}) falsely passed verify ({v1:?}, {v2:?}) [{tag_name}]"
                                )
                            },
                        );
                    }
                }
            }
        }

        // Also mutate unhashed slack/reserved bytes (bytes 80..128 of header & card_region slack)
        // to assert ZERO panics anywhere in the entire byte range!
        for extra_pos in (80..clean.len()).step_by(257) {
            rep.cases += 1;
            let mut mutated = clean.clone();
            mutated[extra_pos] ^= 0xFF;
            let ok = catch_unwind(AssertUnwindSafe(|| {
                exercise_untrusted_bytes(&mutated);
            }))
            .is_ok();
            rep.check(ok, || {
                format!("PANIC on full-file sweep byte {extra_pos} [{tag_name}]")
            });
        }

        // --- C. `FaultyRangeReader` I/O Injection (`k = 1..=25`) ---
        let shared_clean: Arc<[u8]> = Arc::from(clean);
        let clean_ref = Rete::open(&shared_clean)?;
        let faulty_queries = [
            "SELECT ?s ?v WHERE { ?s <http://ex/metric> ?v . FILTER(?v > 10) }",
            "SELECT ?s ?o WHERE { ?s <http://ex/linksTo> ?o }",
            "SELECT ?s ?p WHERE { ?s <http://ex/provenance> ?p }",
            "SELECT ?s WHERE { GRAPH <http://ex/g_named> { ?s ?p ?o } }",
        ];
        let expected_counts: Vec<usize> = faulty_queries
            .iter()
            .map(|q| select_rows_len(&clean_ref, q))
            .collect::<Result<_>>()?;

        let error_kinds = [
            io::ErrorKind::UnexpectedEof,
            io::ErrorKind::Interrupted,
            io::ErrorKind::TimedOut,
        ];
        for (ek_idx, &ek) in error_kinds.iter().enumerate() {
            for k in 1..=25u64 {
                // In Fast mode run all k=1..=25 on UnexpectedEof and sampled k on the other 2 kinds;
                // in Standard & Soak run all 3 * 25 = 75 combinations per format!
                if ctx.mode == RunMode::Fast && ek_idx > 0 && k % 3 != 1 {
                    continue;
                }
                rep.cases += 1;

                // 1) `verify_ranged` must strictly surface `Err` whenever it reaches injected fault `k`!
                let vf = FaultyRangeReader::new(Arc::clone(&shared_clean), k, ek);
                let vf_outcome = catch_unwind(AssertUnwindSafe(|| {
                    let r = verify_ranged(&vf);
                    (r.is_err(), vf.call_count())
                }));
                match vf_outcome {
                    Err(_) => rep.check(false, || {
                        format!(
                            "PANIC in verify_ranged FaultyRangeReader k={k} kind={ek:?} [{tag_name}]"
                        )
                    }),
                    Ok((vf_err, vf_calls)) => {
                        if vf_calls >= k {
                            rep.check(vf_err, || {
                                format!(
                                    "verify_ranged FaultyRangeReader k={k} (calls={vf_calls}) did not return Err [{tag_name}]"
                                )
                            });
                        }
                    }
                }

                // 2) `open_ranged_lazy_with` + `eval_query` + `index_incomplete()` contract:
                //    - `k = 1` (initial header/root fetch) MUST fail `open_ranged_lazy_with` with `Err`.
                //    - Later `k` either returns `Err`, sets `lazy.index_incomplete() == true` (after which
                //      `reset_load_failures()` + retry must recover 100% clean answers!), OR (if `k` hit
                //      an optional accelerator probe that fell back to base sections) returns exact ground-truth
                //      row counts — NEVER panicking and NEVER silently returning partial/corrupt results!
                let faulty = Arc::new(FaultyRangeReader::new(Arc::clone(&shared_clean), k, ek));
                let outcome = catch_unwind(AssertUnwindSafe(
                    || -> Result<(bool, Vec<usize>), String> {
                        let lazy = Rete::open_ranged_lazy_with(Arc::clone(&faulty), 128)
                            .map_err(|e| e.to_string())?;
                        let mut got_counts = Vec::with_capacity(faulty_queries.len());
                        let mut saw_incomplete = false;
                        for q in &faulty_queries {
                            let n = select_rows_len(&lazy, q).map_err(|e| e.to_string())?;
                            if lazy.index_incomplete() {
                                saw_incomplete = true;
                                // Verify sticky failure recovery via `reset_load_failures()`:
                                lazy.reset_load_failures();
                                let recovered_n =
                                    select_rows_len(&lazy, q).map_err(|e| e.to_string())?;
                                if lazy.index_incomplete() {
                                    return Err("still incomplete after reset_load_failures".into());
                                }
                                got_counts.push(recovered_n);
                            } else {
                                got_counts.push(n);
                            }
                        }
                        Ok((saw_incomplete, got_counts))
                    },
                ));

                match outcome {
                    Err(_) => {
                        rep.check(false, || {
                            format!("PANIC in FaultyRangeReader k={k} kind={ek:?} [{tag_name}]")
                        });
                    }
                    Ok(Err(_clean_err)) => {
                        rep.check(true, String::new);
                    }
                    Ok(Ok((_saw_incomplete, got_counts))) => {
                        if k == 1 {
                            rep.check(false, || {
                                format!(
                                    "FaultyRangeReader k=1 (first read) must fail open_ranged_lazy_with [{tag_name}]"
                                )
                            });
                        } else {
                            rep.check_eq(
                                got_counts,
                                expected_counts.clone(),
                                &format!(
                                    "FaultyRangeReader k={k} kind={ek:?} exact answers (no silent partial rows) [{tag_name}]"
                                ),
                            );
                        }
                    }
                }
            }
        }
    }

    Ok(())
}

// ---------------------------------------------------------------------------
// 3. `QueryLimits` (`guard.rs` / `QueryOpts`) Resource Budget Torture
// ---------------------------------------------------------------------------

static FAKE_CLOCK_TICKS: AtomicU64 = AtomicU64::new(0);

fn fake_advancing_clock_ms() -> f64 {
    // Advance 50 ms on every clock read so `timeout` trips deterministically mid-query!
    (FAKE_CLOCK_TICKS.fetch_add(1, Ordering::Relaxed) * 50) as f64
}

fn run_query_limits_budget_torture(rep: &mut SuiteReport) -> Result<()> {
    let mut quads = Vec::new();
    for i in 0..150usize {
        let s = format!("<http://ex/item_{i}>");
        let t = format!("<http://ex/item_{}>", (i + 7) % 150);
        quads.push((s.clone(), "<http://ex/p1>".into(), t, None));
        quads.push((
            s.clone(),
            "<http://ex/p2>".into(),
            format!("\"payload-string-value-{i:04}\""),
            None,
        ));
        quads.push((
            s,
            "<http://ex/val>".into(),
            format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            None,
        ));
    }

    let mut ao = AssembleOptions::bindings();
    ao.with_pyramid = false;
    let (v5, _) = assemble_dataset_opts(quads, &ao, |_, _| Vec::new());
    let bytes = finish_in_ram_with(v5, None, WriteOpts::default())?;

    let health_query = "SELECT ?v WHERE { <http://ex/item_42> <http://ex/val> ?v }";
    let check_instance_healthy = |rete: &Rete, rep: &mut SuiteReport, after: &str| -> Result<()> {
        let out = eval_query(rete, health_query)
            .with_context(|| format!("Rete instance poisoned after {after}"))?;
        match out {
            QueryOutput::Select(_, solutions) => {
                rep.check_eq(
                    solutions.len(),
                    1,
                    &format!("healthy 1-row lookup after {after}"),
                );
                rep.check_eq(
                    solutions[0].get("v").map(String::as_str),
                    Some("\"42\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                    &format!("healthy value lookup after {after}"),
                );
            }
            other => rep.check(false, || {
                format!("unexpected output after {after}: {other:?}")
            }),
        }
        Ok(())
    };

    let resident = Rete::open(&bytes)?;
    let lazy =
        Rete::open_ranged_lazy_with(CountingReader::new(RemoteMemReader(Arc::from(bytes))), 128)?;

    // 1. `max_rows_held`: Cartesian product `{ ?a :p1 ?b . ?c :p2 ?d . ?e :p1 ?f }` (150^3 = 3.375M rows!)
    //    must stop immediately at `max_rows_held = Some(30)` with `Budget::IntermediateRows`!
    rep.cases += 1;
    let cartesian_q = "SELECT ?a ?c ?e WHERE { ?a <http://ex/p1> ?b . ?c <http://ex/p2> ?d . ?e <http://ex/p1> ?f } ORDER BY ?a";
    let res_held = eval_query_with(
        &resident,
        cartesian_q,
        QueryOpts {
            limits: QueryLimits {
                max_rows_held: Some(30),
                ..QueryLimits::NONE
            },
            ..QueryOpts::default()
        },
    );
    rep.check(
        matches!(
            res_held,
            Err(SparqlError::Budget(b)) if b.budget == Budget::IntermediateRows && b.limit == 30 && b.reached > 30
        ),
        || format!("expected SparqlError::Budget(IntermediateRows), got {res_held:?}"),
    );
    check_instance_healthy(&resident, rep, "max_rows_held")?;

    // 2. `max_result_rows`: streaming scan capped at 12 result rows
    rep.cases += 1;
    let res_rows = eval_query_with(
        &resident,
        "SELECT ?s ?o WHERE { ?s <http://ex/p2> ?o }",
        QueryOpts {
            limits: QueryLimits {
                max_result_rows: Some(12),
                ..QueryLimits::NONE
            },
            ..QueryOpts::default()
        },
    );
    rep.check(
        matches!(
            res_rows,
            Err(SparqlError::Budget(b)) if b.budget == Budget::ResultRows && b.limit == 12 && b.reached > 12
        ),
        || format!("expected SparqlError::Budget(ResultRows), got {res_rows:?}"),
    );
    check_instance_healthy(&resident, rep, "max_result_rows")?;

    // 3. `max_fetch_bytes` on lazy non-local `CountingReader`
    rep.cases += 1;
    let res_fetch = eval_query_with(
        &lazy,
        "SELECT ?s ?o WHERE { ?s <http://ex/p2> ?o }",
        QueryOpts {
            limits: QueryLimits {
                max_fetch_bytes: Some(32),
                ..QueryLimits::NONE
            },
            ..QueryOpts::default()
        },
    );
    rep.check(
        matches!(
            res_fetch,
            Err(SparqlError::Budget(b)) if b.budget == Budget::FetchedBytes && b.limit == 32 && b.reached > 32
        ),
        || format!("expected SparqlError::Budget(FetchedBytes), got {res_fetch:?}"),
    );
    check_instance_healthy(&lazy, rep, "max_fetch_bytes")?;

    // 4. `timeout` / deadline cancellation (both real wall-clock `Duration::ZERO` and deterministic advancing clock)
    rep.cases += 1;
    let res_zero_timeout = eval_query_with(
        &resident,
        cartesian_q,
        QueryOpts {
            limits: QueryLimits {
                timeout: Some(Duration::ZERO),
                ..QueryLimits::NONE
            },
            ..QueryOpts::default()
        },
    );
    rep.check(
        matches!(
            res_zero_timeout,
            Err(SparqlError::Budget(b)) if b.budget == Budget::ElapsedMs
        ),
        || {
            format!(
                "expected SparqlError::Budget(ElapsedMs) on zero timeout, got {res_zero_timeout:?}"
            )
        },
    );
    check_instance_healthy(&resident, rep, "zero timeout")?;

    rep.cases += 1;
    struct ClockResetGuard;
    impl Drop for ClockResetGuard {
        fn drop(&mut self) {
            set_clock(None);
        }
    }
    FAKE_CLOCK_TICKS.store(0, Ordering::Relaxed);
    set_clock(Some(fake_advancing_clock_ms));
    let _clock_guard = ClockResetGuard;
    let res_mid_timeout = eval_query_with(
        &resident,
        cartesian_q,
        QueryOpts {
            limits: QueryLimits {
                timeout: Some(Duration::from_millis(75)),
                ..QueryLimits::NONE
            },
            ..QueryOpts::default()
        },
    );
    drop(_clock_guard);
    rep.check(
        matches!(
            res_mid_timeout,
            Err(SparqlError::Budget(b)) if b.budget == Budget::ElapsedMs && b.limit == 75
        ),
        || format!("expected SparqlError::Budget(ElapsedMs, 75ms), got {res_mid_timeout:?}"),
    );
    check_instance_healthy(&resident, rep, "mid-query advancing clock timeout")?;

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("anomaly_and_fuzz");

    run_seeded_metamorphic_fuzzer(ctx, &mut rep)?;
    run_hostile_corruption_and_faulty_io(ctx, &mut rep)?;
    run_query_limits_budget_torture(&mut rep)?;

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "Verified 6 metamorphic laws + Oxigraph oracle, prefix truncations + multi-mode section byte corruptions + FaultyRangeReader (0 panics), and QueryLimits budgets across {} matrix runs",
        rep.matrix_runs
    ));
    Ok(rep)
}
