use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use crate::harness::{RunMode, SuiteCtx, SuiteReport};
use rete_core::build_record::{finish_in_ram, finish_in_ram_with};
use rete_core::csr_section::{for_each_csr_page, CsrBuildOpts};
use rete_core::derived::DeriveOpts;
use rete_core::edges::{
    self, Csr, Csr64, CsrOpts, Direction, EdgeError, EdgeSpec, GraphScope, IdSpace,
};
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::format::{verify, GraphLayout, RawQuad, Rete};
use rete_core::ingest::{assemble_dataset_opts, AssembleOptions};
use rete_core::query::{eval_query, Budget, QueryLimits, QueryOutput};
use rete_core::range::{BytesReader, CountingReader};
use rete_core::v06::open::read_front;
use rete_core::v06::write::WriteOpts;
use rete_core::v06::{kind, tag, P_CSR, P_VECTORS};
use rete_core::vector_index::{
    l2_normalize, VectorIndexOptions, VectorMetric, VectorQuant, RETE_VECTOR_DT,
};
use rete_core::{verify_ranged, PermSet, SliceReader, TextIndexScope};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const SCHEMA_NAME: &str = "<https://schema.org/name>";
const SCHEMA_DESC: &str = "<https://schema.org/description>";
const SCHEMA_NOTE: &str = "<https://schema.org/abstract>";
const XSD_INTEGER: &str = "http://www.w3.org/2001/XMLSchema#integer";

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("rete-torture-mm-{tag}-{}-{id}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Rng64(u64);

impl Rng64 {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn unit(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    fn range(&mut self, lo: f64, hi: f64) -> f64 {
        lo + (hi - lo) * self.unit()
    }
}

fn should_run(ctx: &SuiteCtx, case_name: &str) -> bool {
    match &ctx.filter {
        Some(f) if !f.is_empty() => {
            case_name.contains(f.as_str()) || "multimodal".contains(f.as_str())
        }
        _ => true,
    }
}

fn unquote_lex(tok: &str) -> &str {
    if let Some(rest) = tok.strip_prefix('"') {
        if let Some(end) = rest.rfind('"') {
            return &rest[..end];
        }
    }
    tok
}

fn parse_double_tok(tok: &str) -> Option<f64> {
    unquote_lex(tok).parse::<f64>().ok()
}

fn select_rows(rete: &Rete, sparql: &str) -> anyhow::Result<Vec<BTreeMap<String, String>>> {
    match eval_query(rete, sparql)? {
        QueryOutput::Select(_, rows) => Ok(rows),
        other => anyhow::bail!("expected Select, got {other:?}"),
    }
}

fn select_subjects_set(rete: &Rete, sparql: &str) -> anyhow::Result<BTreeSet<String>> {
    let rows = select_rows(rete, sparql)?;
    Ok(rows.into_iter().filter_map(|mut r| r.remove("s")).collect())
}

/// Case 1: Full-Text BM25 (`--text-index`):
/// - Positional phrase search (`"quantum tensor"` matches adjacent words in order, rejects reversed
///   `"tensor quantum"`, distant `"quantum mechanics uses tensor"`, and split-across-literals!)
/// - Accent folding (`"cafe"` <-> `"café"`, `"zurich"` <-> `"Zürich"`, `"naive"` <-> `"naïve"`)
///   vs unfolded index control
/// - Property-scoped `text:query` (`(schema:name "...")` vs `(schema:description "...")` and
///   `TextIndexPredicates::Only`)
/// - BM25 ranking order (higher TF ranks strictly above lower TF, shorter doc above longer doc) & top-k limit
/// - In-RAM vs `extbuild` parity AND resident vs lazy `CountingReader` parity!
fn case_full_text_bm25(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;

    let filler_count = match ctx.mode {
        RunMode::Fast => 80usize,
        RunMode::Standard => 240usize,
        RunMode::Soak => 800usize,
    };

    let vocab = [
        "astronomy",
        "biology",
        "catalyst",
        "dynamics",
        "electron",
        "topology",
        "lattice",
        "manifold",
        "optics",
        "photon",
        "spectrum",
        "thermodynamics",
    ];
    let mut rng = Rng64::new(ctx.seed ^ 0xB250_7E87);
    let mut quads: Vec<RawQuad> = Vec::new();

    for i in 0..filler_count {
        let s = format!("<http://ex/paper/{i:04}>");
        let w1 = vocab[(rng.next_u64() as usize) % vocab.len()];
        let w2 = vocab[(rng.next_u64() as usize) % vocab.len()];
        let w3 = vocab[(rng.next_u64() as usize) % vocab.len()];
        quads.push((s.clone(), RDF_TYPE.into(), "<http://ex/Paper>".into(), None));
        quads.push((
            s.clone(),
            SCHEMA_NAME.into(),
            format!("\"Study {i:04} on {w1} {w2}\""),
            None,
        ));
        quads.push((
            s,
            SCHEMA_DESC.into(),
            format!("\"Experimental analysis of {w2} and {w3} systems\""),
            None,
        ));
    }

    let mut add_doc = |id: &str, name: &str, desc: &str| {
        let s = format!("<http://ex/special/{id}>");
        quads.push((s.clone(), RDF_TYPE.into(), "<http://ex/Paper>".into(), None));
        quads.push((s.clone(), SCHEMA_NAME.into(), format!("\"{name}\""), None));
        quads.push((s, SCHEMA_DESC.into(), format!("\"{desc}\""), None));
    };

    // 1. Positional phrase search fixtures for `"quantum tensor"`:
    add_doc(
        "phrase_exact_1",
        "Advances in Quantum Tensor Networks",
        "baseline notes",
    );
    add_doc(
        "phrase_exact_2",
        "General Review",
        "A modern quantum tensor Contraction algorithm",
    );
    add_doc(
        "phrase_reversed",
        "Tensor Quantum Inversion",
        "reversed adjacency must not match forward phrase",
    );
    add_doc(
        "phrase_distant",
        "Quantum Mechanics Uses Tensor Calculus",
        "intervening words break exact adjacency",
    );
    add_doc(
        "phrase_split_props",
        "Quantum Foundations",
        "Tensor algebra applications",
    );

    // 2. Accent folding fixtures (`café`, `Zürich`, `naïve`, `Andalucía`):
    add_doc(
        "accent_cafe_zurich",
        "Café Research Colloquium in Zürich",
        "Held near Andalucía with naïve Bayes workshops",
    );
    add_doc(
        "plain_cafe_ascii",
        "Cafe Espresso Notes",
        "Plain ASCII spelling in Zurich",
    );

    // 3. Property-scoping fixtures:
    add_doc(
        "prop_name_only",
        "Hypergraph Isomorphism Kernel",
        "routine benchmark",
    );
    add_doc(
        "prop_desc_only",
        "Routine Benchmark",
        "uses a hypergraph isomorphism kernel internally",
    );

    // 4. BM25 TF & length ranking fixtures for token `"Soliton"`:
    add_doc(
        "bm25_tf4",
        "soliton soliton soliton soliton",
        "unrelated summary",
    );
    add_doc("bm25_tf2", "soliton soliton wave", "unrelated summary");
    add_doc(
        "bm25_tf1_long",
        "soliton",
        "soliton mentioned once amidst many extra padding words alpha beta gamma delta epsilon zeta eta theta iota kappa lambda",
    );
    add_doc(
        "bm25_tf3",
        "soliton soliton soliton dynamics",
        "unrelated summary",
    );

    let scope_pos_fold = TextIndexScope::default()
        .with_positions(true)
        .with_fold_accents(true);

    let ram_bytes = {
        let opts = AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            with_text_index: true,
            text_index_scope: Some(&scope_pos_fold),
            ..AssembleOptions::sectioned()
        };
        let (v05, _) = assemble_dataset_opts(quads.clone(), &opts, |_, _| Vec::new());
        finish_in_ram(v05, None)?
    };

    let ext_bytes = {
        let tmp = TempDir::new("bm25-ext");
        let out = tmp.path().join("bm25.rete");
        build_external(
            |visit| {
                for q in quads.iter().cloned() {
                    visit(q)?;
                }
                Ok(())
            },
            &out,
            ExternalBuildOptions {
                memory_budget: 64 << 20,
                tmp_dir: Some(tmp.path().to_path_buf()),
                schema: true,
                graphs: GraphLayout::Quad,
                text_index: Some(scope_pos_fold.clone()),
                ..Default::default()
            },
        )?;
        std::fs::read(&out)?
    };
    rep.matrix_runs += 2;

    rep.check(ram_bytes == ext_bytes, || {
        "BM25 text-index (positions+fold): in-RAM and extbuild must be byte-identical".into()
    });
    rep.check(verify(&ram_bytes)?, || "BM25 verify".into());
    rep.check(verify_ranged(&SliceReader::new(&ram_bytes))?, || {
        "BM25 verify_ranged".into()
    });

    // Also build an unfolded control index (`fold_accents = false`) to prove accent folding!
    let scope_unfolded = TextIndexScope::default()
        .with_positions(true)
        .with_fold_accents(false);
    let unfolded_bytes = {
        let opts = AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            with_text_index: true,
            text_index_scope: Some(&scope_unfolded),
            ..AssembleOptions::sectioned()
        };
        let (v05, _) = assemble_dataset_opts(quads.clone(), &opts, |_, _| Vec::new());
        finish_in_ram(v05, None)?
    };
    // And a predicate-restricted index (`TextIndexPredicates::Only([SCHEMA_NAME])`)!
    let mut scope_name_only = TextIndexScope::from_options(
        rete_core::TextIndexGraphs::Default,
        ["https://schema.org/name"],
        std::iter::empty::<&str>(),
    )
    .map_err(|e| anyhow::anyhow!(e))?;
    scope_name_only.positions = true;
    scope_name_only.fold_accents = true;
    let name_only_bytes = {
        let opts = AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            with_text_index: true,
            text_index_scope: Some(&scope_name_only),
            ..AssembleOptions::sectioned()
        };
        let (v05, _) = assemble_dataset_opts(quads, &opts, |_, _| Vec::new());
        finish_in_ram(v05, None)?
    };
    rep.matrix_runs += 2;

    let r_unfolded = Rete::open(&unfolded_bytes)?;
    let r_name_only = Rete::open(&name_only_bytes)?;

    let handles = [
        ("ram_resident", Rete::open(&ram_bytes)?),
        (
            "ram_lazy",
            Rete::open_ranged_lazy_with(
                Arc::new(CountingReader::new(BytesReader(Arc::from(
                    ram_bytes.as_slice(),
                )))),
                4096,
            )?,
        ),
        ("ext_resident", Rete::open(&ext_bytes)?),
        (
            "ext_lazy",
            Rete::open_ranged_lazy_with(
                Arc::new(CountingReader::new(BytesReader(Arc::from(
                    ext_bytes.as_slice(),
                )))),
                4096,
            )?,
        ),
    ];
    rep.matrix_runs += 4;

    let pfx = "PREFIX text: <http://jena.apache.org/text#> PREFIX schema: <https://schema.org/> ";

    for (hname, rete) in &handles {
        // 1. Positional phrase search: `"quantum tensor"` matches ONLY `phrase_exact_1` and `phrase_exact_2`!
        let got_phrase = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"\\\"quantum tensor\\\"\" }}"),
        )?;
        let want_phrase: BTreeSet<String> = [
            "<http://ex/special/phrase_exact_1>".to_string(),
            "<http://ex/special/phrase_exact_2>".to_string(),
        ]
        .into_iter()
        .collect();
        rep.check_eq(
            &got_phrase,
            &want_phrase,
            &format!("{hname}: exact phrase `\"quantum tensor\"`"),
        );

        // Reversed phrase `"tensor quantum"` matches ONLY `phrase_reversed`!
        let got_rev = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"\\\"tensor quantum\\\"\" }}"),
        )?;
        let want_rev: BTreeSet<String> = ["<http://ex/special/phrase_reversed>".to_string()]
            .into_iter()
            .collect();
        rep.check_eq(
            &got_rev,
            &want_rev,
            &format!("{hname}: reversed phrase `\"tensor quantum\"`"),
        );

        // Boolean `quantum AND tensor` matches `exact_1`, `exact_2`, `reversed`, `distant`,
        // while STILL rejecting `phrase_split_props` (literal-scoped AND)!
        let got_and = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"quantum AND tensor\" }}"),
        )?;
        let want_and: BTreeSet<String> = [
            "<http://ex/special/phrase_exact_1>".to_string(),
            "<http://ex/special/phrase_exact_2>".to_string(),
            "<http://ex/special/phrase_reversed>".to_string(),
            "<http://ex/special/phrase_distant>".to_string(),
        ]
        .into_iter()
        .collect();
        rep.check_eq(
            &got_and,
            &want_and,
            &format!("{hname}: literal-level `quantum AND tensor`"),
        );

        // 2. Accent folding: `"cafe"`, `"zurich"`, `"naive"`, `"andalucia"` AND accented `"café"`!
        let got_cafe = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"cafe\" }}"),
        )?;
        let want_both_cafes: BTreeSet<String> = [
            "<http://ex/special/accent_cafe_zurich>".to_string(),
            "<http://ex/special/plain_cafe_ascii>".to_string(),
        ]
        .into_iter()
        .collect();
        rep.check_eq(
            &got_cafe,
            &want_both_cafes,
            &format!("{hname}: accent-folded `cafe` matches both Café and Cafe"),
        );

        let got_cafe_accent_q = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"café\" }}"),
        )?;
        rep.check_eq(
            &got_cafe_accent_q,
            &want_both_cafes,
            &format!("{hname}: accented query `café` matches both Café and Cafe"),
        );

        let got_zurich = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"zurich\" }}"),
        )?;
        rep.check_eq(
            &got_zurich,
            &want_both_cafes,
            &format!("{hname}: accent-folded `zurich` matches Zürich and Zurich"),
        );

        let got_naive = select_subjects_set(
            rete,
            &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"naive AND andalucia\" }}"),
        )?;
        rep.check_eq(
            got_naive,
            ["<http://ex/special/accent_cafe_zurich>".to_string()]
                .into_iter()
                .collect(),
            &format!("{hname}: accent-folded `naive AND andalucia`"),
        );

        // 3. Property-scoped `text:query`:
        let got_name_prop = select_subjects_set(
            rete,
            &format!(
                "{pfx} SELECT ?s WHERE {{ ?s text:query (schema:name \"\\\"hypergraph isomorphism\\\"\") }}"
            ),
        )?;
        rep.check_eq(
            got_name_prop,
            ["<http://ex/special/prop_name_only>".to_string()]
                .into_iter()
                .collect(),
            &format!("{hname}: property-scoped schema:name phrase"),
        );
        let got_desc_prop = select_subjects_set(
            rete,
            &format!(
                "{pfx} SELECT ?s WHERE {{ ?s text:query (schema:description \"\\\"hypergraph isomorphism\\\"\") }}"
            ),
        )?;
        rep.check_eq(
            got_desc_prop,
            ["<http://ex/special/prop_desc_only>".to_string()]
                .into_iter()
                .collect(),
            &format!("{hname}: property-scoped schema:description phrase"),
        );

        // 4. BM25 ranking order (`tf4` > `tf3` > `tf2` > `tf1_long`) & top-k limit (`limit = 3`)!
        let ranked_all = select_rows(
            rete,
            &format!(
                "{pfx} SELECT ?s ?score WHERE {{ (?s ?score) text:query (schema:name \"soliton\") }}"
            ),
        )?;
        rep.check_eq(
            ranked_all.len(),
            4,
            &format!("{hname}: BM25 soliton match count"),
        );
        if ranked_all.len() == 4 {
            let subjs: Vec<&str> = ranked_all.iter().map(|r| r["s"].as_str()).collect();
            rep.check_eq(
                subjs,
                vec![
                    "<http://ex/special/bm25_tf4>",
                    "<http://ex/special/bm25_tf3>",
                    "<http://ex/special/bm25_tf2>",
                    "<http://ex/special/bm25_tf1_long>",
                ],
                &format!("{hname}: BM25 TF/length ranking order"),
            );
            let scores: Vec<f64> = ranked_all
                .iter()
                .map(|r| parse_double_tok(&r["score"]).unwrap_or(-1.0))
                .collect();
            rep.check(
                scores[0] > scores[1]
                    && scores[1] > scores[2]
                    && scores[2] > scores[3]
                    && scores[3] > 0.0,
                || format!("{hname}: BM25 scores must strictly descend: {scores:?}"),
            );
        }

        let top3 = select_rows(
            rete,
            &format!(
                "{pfx} SELECT ?s ?score WHERE {{ (?s ?score) text:query (schema:name \"soliton\" 3) }}"
            ),
        )?;
        rep.check_eq(top3.len(), 3, &format!("{hname}: BM25 top-3 limit"));
        if top3.len() == 3 && ranked_all.len() == 4 {
            rep.check_eq(
                &top3[..],
                &ranked_all[..3],
                &format!("{hname}: BM25 top-3 matches prefix of full ranking"),
            );
        }
    }

    // Unfolded index control: `"cafe"` matches ONLY ASCII `"Cafe"`, NOT `"Café"`!
    let unfolded_cafe = select_subjects_set(
        &r_unfolded,
        &format!("{pfx} SELECT ?s WHERE {{ ?s text:query \"cafe\" }}"),
    )?;
    rep.check_eq(
        unfolded_cafe,
        ["<http://ex/special/plain_cafe_ascii>".to_string()]
            .into_iter()
            .collect(),
        "unfolded control index must not fold Café to cafe",
    );

    // Predicate-restricted index: querying included `schema:name` succeeds, querying unindexed `schema:abstract` errors cleanly!
    let name_only_hits = select_subjects_set(
        &r_name_only,
        &format!("{pfx} SELECT ?s WHERE {{ ?s text:query (schema:name \"hypergraph\") }}"),
    )?;
    rep.check_eq(
        name_only_hits.len(),
        1,
        "TextIndexPredicates::Only included predicate",
    );
    let unindexed_pred_err = eval_query(
        &r_name_only,
        &format!("{pfx} SELECT ?s WHERE {{ ?s text:query (<{SCHEMA_NOTE}> \"hypergraph\") }}"),
    );
    rep.check(unindexed_pred_err.is_err(), || {
        "querying predicate excluded from TextIndexScope must error cleanly".into()
    });

    Ok(())
}

struct ClusteredVectors {
    quads: Vec<RawQuad>,
    docs: Vec<(String, [f32; 32])>,
    queries: Vec<[f32; 32]>,
}

/// Generate `n_clusters * per_cluster` 32-D vectors tightly clustered around well-separated
/// L2-normalized centroids so `Cosine`, `L2`, and `Dot` all have crisp cluster geometry and
/// non-degenerate intra-cluster rankings.
fn generate_clustered_vectors(
    n_clusters: usize,
    per_cluster: usize,
    seed: u64,
) -> ClusteredVectors {
    const DIM: usize = 32;
    let mut rng = Rng64::new(seed ^ 0x7EC7_0032_2026);

    // Build well-separated unit cluster centroids in 32-D: each cluster `c` has strong
    // orthogonal support on dimensions `(2*c % 32)` and `(2*c + 1) % 32` (with sign flip for c >= 16)
    // plus small random background so every pair of centroids is far apart in Cosine, L2, and Dot!
    let mut centers = vec![[0.0f32; DIM]; n_clusters];
    for (ci, center) in centers.iter_mut().enumerate() {
        for slot in center.iter_mut() {
            *slot = rng.range(-0.08, 0.08) as f32;
        }
        let sign = if ci < 16 { 1.0f32 } else { -1.0f32 };
        let d0 = (ci * 2) % DIM;
        let d1 = (ci * 2 + 1) % DIM;
        center[d0] = 1.0 * sign;
        center[d1] = 0.75 * sign;
        l2_normalize(center);
    }

    let total = n_clusters * per_cluster;
    let mut quads = Vec::with_capacity(total * 3);
    let mut docs = Vec::with_capacity(total);

    for (ci, center) in centers.iter().enumerate() {
        for j in 0..per_cluster {
            let idx = ci * per_cluster + j;
            let subj = format!("<http://ex/vec/{idx:04}>");
            let mut v = [0.0f32; DIM];
            // Graded radial perturbation so intra-cluster distances are well-spaced (avoids near-ties at k=10).
            let scale = 0.015 + (j as f64) * 0.006;
            for d in 0..DIM {
                v[d] = center[d] + (rng.range(-scale, scale) as f32);
            }
            // Keep vectors near unit norm (`0.95..1.05` modulation) so Dot, Cosine, and L2 are all well-behaved
            // while Dot != Cosine (distinct norms!).
            l2_normalize(&mut v);
            let mag = 0.96f32 + ((j % 7) as f32) * 0.012f32;
            for x in &mut v {
                *x *= mag;
            }

            // Quantize the JSON string first and parse back the exact `f32` values stored in RDF
            // so the brute-force oracle scores the exact same lexical floats!
            let elems: Vec<String> = v.iter().map(|x| format!("{x:.6}")).collect();
            for (slot, s_val) in v.iter_mut().zip(elems.iter()) {
                *slot = s_val.parse::<f32>().unwrap();
            }
            let lit = format!("\"[{}]\"^^<{RETE_VECTOR_DT}>", elems.join(", "));

            quads.push((
                subj.clone(),
                RDF_TYPE.into(),
                "<http://ex/Item>".into(),
                None,
            ));
            quads.push((
                subj.clone(),
                SCHEMA_NAME.into(),
                format!("\"Embedding Item {idx:04} cluster {ci:02}\""),
                None,
            ));
            quads.push((subj.clone(), "<http://ex/embedding>".into(), lit, None));
            docs.push((subj, v));
        }
    }

    let mut queries = Vec::with_capacity(n_clusters);
    for center in &centers {
        let mut q = [0.0f32; DIM];
        for d in 0..DIM {
            q[d] = center[d] + (rng.range(-0.03, 0.03) as f32);
        }
        l2_normalize(&mut q);
        for slot in &mut q {
            *slot = format!("{slot:.6}").parse::<f32>().unwrap();
        }
        queries.push(q);
    }

    ClusteredVectors {
        quads,
        docs,
        queries,
    }
}

fn brute_force_top_k(
    docs: &[(String, [f32; 32])],
    query: &[f32; 32],
    metric: VectorMetric,
    k: usize,
) -> Vec<String> {
    let mut q = *query;
    if metric == VectorMetric::Cosine {
        l2_normalize(&mut q);
    }
    let mut scored: Vec<(f64, &str)> = docs
        .iter()
        .map(|(s, v)| {
            let mut dv = *v;
            if metric == VectorMetric::Cosine {
                l2_normalize(&mut dv);
            }
            let score = match metric {
                VectorMetric::Cosine | VectorMetric::Dot => {
                    let dot: f32 = q.iter().zip(dv.iter()).map(|(a, b)| a * b).sum();
                    dot as f64
                }
                VectorMetric::L2 => {
                    let d2: f32 = q
                        .iter()
                        .zip(dv.iter())
                        .map(|(a, b)| {
                            let d = a - b;
                            d * d
                        })
                        .sum();
                    -(d2 as f64)
                }
            };
            (score, s.as_str())
        })
        .collect();
    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(b.1)));
    scored
        .into_iter()
        .take(k)
        .map(|(_, s)| s.to_string())
        .collect()
}

fn fmt_vec32(v: &[f32; 32]) -> String {
    let parts: Vec<String> = v.iter().map(|x| format!("{x:.6}")).collect();
    format!("[{}]", parts.join(", "))
}

/// Case 2: Vector ANN (`--vector-index`, `P_VECTORS`):
/// Tests `VectorQuant::Sq8` and `VectorQuant::F32` across `VectorMetric::Cosine`, `VectorMetric::L2`,
/// and `VectorMetric::Dot` (all 6 combinations!) on 32-dim clustered embeddings (`256` vectors / `8`
/// clusters in Fast, `512` / `16` in Standard, `1024` / `16` in Soak), comparing `fn#nearest`
/// (and `vec:nearest`) against exact brute-force top-10 (`recall@10 >= 0.9` with default IVF,
/// `1.0` with full probe on F32 and `>= 0.95` on SQ8), resident vs lazy `CountingReader`,
/// and in-RAM vs `extbuild`!
fn case_vector_ann_ivf(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;

    let (n_clusters, per_cluster) = match ctx.mode {
        RunMode::Fast => (8usize, 32usize),      // 256 vectors, dim 32
        RunMode::Standard => (16usize, 32usize), // 512 vectors, dim 32
        RunMode::Soak => (16usize, 64usize),     // 1024 vectors, dim 32
    };
    let fx = generate_clustered_vectors(n_clusters, per_cluster, ctx.seed);
    let total_vecs = (n_clusters * per_cluster) as u64;

    let matrix = [
        ("sq8_cosine", VectorQuant::Sq8, VectorMetric::Cosine),
        ("sq8_l2", VectorQuant::Sq8, VectorMetric::L2),
        ("sq8_dot", VectorQuant::Sq8, VectorMetric::Dot),
        ("f32_cosine", VectorQuant::F32, VectorMetric::Cosine),
        ("f32_l2", VectorQuant::F32, VectorMetric::L2),
        ("f32_dot", VectorQuant::F32, VectorMetric::Dot),
    ];

    for (cfg_name, quant, metric) in matrix {
        let vopts = VectorIndexOptions {
            metric,
            quant,
            predicates: Vec::new(),
        };

        let ram_bytes = {
            let aopts = AssembleOptions {
                with_pyramid: false,
                graph_layout: GraphLayout::Quad,
                vector_index: Some(&vopts),
                ..AssembleOptions::sectioned()
            };
            let (v05, _) = assemble_dataset_opts(fx.quads.clone(), &aopts, |_, _| Vec::new());
            finish_in_ram_with(
                v05,
                None,
                WriteOpts::default().with_derive(Some(DeriveOpts::default())),
            )?
        };

        let ext_bytes = {
            let tmp = TempDir::new(&format!("vec-{cfg_name}"));
            let out = tmp.path().join("vec.rete");
            build_external(
                |visit| {
                    for q in fx.quads.iter().cloned() {
                        visit(q)?;
                    }
                    Ok(())
                },
                &out,
                ExternalBuildOptions {
                    memory_budget: 64 << 20,
                    tmp_dir: Some(tmp.path().to_path_buf()),
                    perms: PermSet::ALL,
                    schema: true,
                    graphs: GraphLayout::Quad,
                    vector_index: Some(vopts.clone()),
                    ..Default::default()
                },
            )?;
            std::fs::read(&out)?
        };
        rep.matrix_runs += 2;

        rep.check(verify(&ram_bytes)?, || format!("{cfg_name}: verify ram"));
        rep.check(verify(&ext_bytes)?, || format!("{cfg_name}: verify ext"));
        rep.check(verify_ranged(&SliceReader::new(&ram_bytes))?, || {
            format!("{cfg_name}: verify_ranged ram")
        });

        let (h_ram, root_ram) = read_front(&SliceReader::new(&ram_bytes))?;
        let (_, root_ext) = read_front(&SliceReader::new(&ext_bytes))?;
        rep.check(h_ram.has(P_VECTORS), || {
            format!("{cfg_name}: P_VECTORS bit")
        });
        rep.check(root_ram.unit(tag::VECTORS).is_some(), || {
            format!("{cfg_name}: tag::VECTORS unit")
        });
        // Deterministic reservoir + k-means: VECTOR_LEAVES & VECTOR_DATA digests match across in-RAM and extbuild!
        rep.check_eq(
            root_ram.section(kind::VECTOR_LEAVES).map(|s| s.digest),
            root_ext.section(kind::VECTOR_LEAVES).map(|s| s.digest),
            &format!("{cfg_name}: VECTOR_LEAVES digest in-RAM vs extbuild"),
        );
        rep.check_eq(
            root_ram.section(kind::VECTOR_DATA).map(|s| s.digest),
            root_ext.section(kind::VECTOR_DATA).map(|s| s.digest),
            &format!("{cfg_name}: VECTOR_DATA digest in-RAM vs extbuild"),
        );

        let res_rete = Rete::open(&ram_bytes)?;
        let ext_rete = Rete::open(&ext_bytes)?;
        let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
            ram_bytes.as_slice(),
        ))));
        let lazy_rete = Rete::open_ranged_lazy_with(cr.clone(), 4096)?;
        rep.matrix_runs += 3;

        let vi = res_rete.vector_index().expect("VectorIndex handle");
        rep.check_eq(vi.root().dim, 32, &format!("{cfg_name}: dim == 32"));
        rep.check_eq(
            vi.root().total_vectors,
            total_vecs,
            &format!("{cfg_name}: total_vectors"),
        );
        let k_parts = vi.root().n_partitions as usize;
        rep.check(k_parts >= 8, || {
            format!("{cfg_name}: expected >= 8 IVF partitions, got {k_parts}")
        });

        let mut ivf_hits = 0usize;
        let mut full_hits = 0usize;
        let total_possible = fx.queries.len() * 10;

        for (qi, qvec) in fx.queries.iter().enumerate() {
            let truth = brute_force_top_k(&fx.docs, qvec, metric, 10);
            let truth_set: BTreeSet<&str> = truth.iter().map(String::as_str).collect();
            let q_json = fmt_vec32(qvec);
            let pred = if qi % 2 == 0 {
                "<https://w3id.org/rete/fn#nearest>"
            } else {
                "<http://jena.apache.org/vec#nearest>"
            };

            // (1) Default IVF probe (`nprobe` omitted)
            let q_ivf = format!(
                "SELECT ?s ?score ?name WHERE {{
                     (?s ?score) {pred} (\"{q_json}\" 10) .
                     ?s <https://schema.org/name> ?name .
                 }}"
            );
            let rows_res = select_rows(&res_rete, &q_ivf)?;
            let rows_ext = select_rows(&ext_rete, &q_ivf)?;
            let rows_lazy = select_rows(&lazy_rete, &q_ivf)?;
            rep.check_eq(rows_res.len(), 10, &format!("{cfg_name} q{qi}: top-10 len"));
            rep.check_eq(
                &rows_res,
                &rows_ext,
                &format!("{cfg_name} q{qi}: in-RAM vs extbuild ANN rows"),
            );
            rep.check_eq(
                &rows_res,
                &rows_lazy,
                &format!("{cfg_name} q{qi}: resident vs lazy ANN rows"),
            );

            for r in &rows_res {
                if truth_set.contains(r["s"].as_str()) {
                    ivf_hits += 1;
                }
            }

            // Verify score monotonic ordering (`Cosine`/`Dot` descending, `L2` ascending distance)!
            let scores: Vec<f64> = rows_res
                .iter()
                .map(|r| parse_double_tok(&r["score"]).unwrap_or(f64::NAN))
                .collect();
            for w in scores.windows(2) {
                let ordered = if metric.higher_is_better() {
                    w[0] >= w[1] - 1e-6
                } else {
                    w[0] <= w[1] + 1e-6 && w[0] >= 0.0
                };
                rep.check(ordered, || {
                    format!("{cfg_name} q{qi}: score order violated: {scores:?}")
                });
            }

            // (2) Full probe (`nprobe = k_parts`)
            let q_full = format!(
                "SELECT ?s ?score WHERE {{
                     (?s ?score) <https://w3id.org/rete/fn#nearest> (\"{q_json}\" 10 {k_parts}) .
                 }}"
            );
            let full_rows = select_rows(&res_rete, &q_full)?;
            rep.check_eq(
                full_rows.len(),
                10,
                &format!("{cfg_name} q{qi}: full-probe top-10 len"),
            );
            for r in &full_rows {
                if truth_set.contains(r["s"].as_str()) {
                    full_hits += 1;
                }
            }
        }

        let recall_ivf = (ivf_hits as f64) / (total_possible as f64);
        let recall_full = (full_hits as f64) / (total_possible as f64);

        rep.check(recall_ivf >= 0.90, || {
            format!("{cfg_name}: expected IVF recall@10 >= 0.90, got {recall_ivf:.4}")
        });
        match quant {
            VectorQuant::F32 => {
                rep.check(
                    (recall_full - 1.0).abs() < 1e-9,
                    || format!("{cfg_name}: expected F32 full-probe recall@10 == 1.0, got {recall_full:.4}"),
                );
            }
            VectorQuant::Sq8 => {
                rep.check(
                    recall_full >= 0.95,
                    || format!("{cfg_name}: expected SQ8 full-probe recall@10 >= 0.95, got {recall_full:.4}"),
                );
            }
        }

        // Cold lazy `CountingReader`: explicit `nprobe = 2` must fetch only a small fraction of the file!
        let cold_cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
            ram_bytes.as_slice(),
        ))));
        let cold_lazy = Rete::open_ranged_lazy_with(cold_cr.clone(), 4096)?;
        let before_bytes = cold_cr.bytes_read();
        let q0_json = fmt_vec32(&fx.queries[0]);
        let cold_rows = select_rows(
            &cold_lazy,
            &format!(
                "SELECT ?s WHERE {{ ?s <https://w3id.org/rete/fn#nearest> (\"{q0_json}\" 5 2) }}"
            ),
        )?;
        let fetched = cold_cr.bytes_read() - before_bytes;
        rep.check_eq(cold_rows.len(), 5, &format!("{cfg_name}: cold lazy top-5"));
        let vec_sec_len = root_ram
            .section(kind::VECTOR_DATA)
            .expect("VECTOR_DATA")
            .abs(&h_ram)?
            .len;
        rep.check(fetched < vec_sec_len + 12 * 1024, || {
            format!("{cfg_name}: cold lazy nprobe=2 fetched {fetched} B (vec_sec={vec_sec_len} B)")
        });
    }

    Ok(())
}

fn check_csr_eq(rep: &mut SuiteReport, got: &Csr, want: &Csr, label: &str) {
    rep.check_eq(got.ids, want.ids, &format!("{label}: ids"));
    rep.check_eq(
        got.direction,
        want.direction,
        &format!("{label}: direction"),
    );
    rep.check_eq(
        got.node_count,
        want.node_count,
        &format!("{label}: node_count"),
    );
    rep.check_eq(&got.nodes, &want.nodes, &format!("{label}: nodes"));
    rep.check_eq(&got.indptr, &want.indptr, &format!("{label}: indptr"));
    let mut row_mismatch = None;
    for r in 0..want.node_count as usize {
        let mut a = got.indices[got.indptr[r] as usize..got.indptr[r + 1] as usize].to_vec();
        let mut b = want.indices[want.indptr[r] as usize..want.indptr[r + 1] as usize].to_vec();
        a.sort_unstable();
        b.sort_unstable();
        if a != b {
            row_mismatch = Some((r, a, b));
            break;
        }
    }
    rep.check(row_mismatch.is_none(), || {
        format!("{label}: neighbor row mismatch: {row_mismatch:?}")
    });
}

fn check_csr64_matches_32(rep: &mut SuiteReport, c64: &Csr64, c32: &Csr, label: &str) {
    rep.check_eq(c64.ids, c32.ids, &format!("{label}: c64 ids"));
    rep.check_eq(
        c64.direction,
        c32.direction,
        &format!("{label}: c64 direction"),
    );
    rep.check_eq(
        c64.node_count,
        c32.node_count,
        &format!("{label}: c64 node_count"),
    );
    rep.check_eq(&c64.indptr, &c32.indptr, &format!("{label}: c64 indptr"));
    match c32.ids {
        IdSpace::Dense => rep.check_eq(
            c64.nodes.as_deref(),
            Some(c32.nodes.as_slice()),
            &format!("{label}: c64 dense nodes"),
        ),
        IdSpace::Dictionary => rep.check(c64.nodes.is_none(), || {
            format!("{label}: c64 dictionary nodes must be None")
        }),
    }
    let mut bad_row = None;
    for r in 0..c32.node_count as usize {
        let mut a = c64.indices[c64.indptr[r] as usize..c64.indptr[r + 1] as usize].to_vec();
        let mut b: Vec<u64> = c32.indices[c32.indptr[r] as usize..c32.indptr[r + 1] as usize]
            .iter()
            .map(|&v| u64::from(v))
            .collect();
        a.sort_unstable();
        b.sort_unstable();
        if a != b {
            bad_row = Some(r);
            break;
        }
    }
    rep.check(bad_row.is_none(), || {
        format!("{label}: c64 vs c32 row mismatch at {bad_row:?}")
    });
}

/// Case 3: Paged CSR (`--csr`, `P_CSR`) & `Edges`:
/// - `CsrBuildOpts::forward()` (`Direction::Out`) AND `CsrBuildOpts::both()` (`Direction::Out` + `Direction::In`,
///   with small `page_bytes = 512` to force multi-page CSR streaming!)
/// - Compares `Rete::paged_csr()` single-page streaming (`neighbors`, `for_each_page`, `for_each_page_in`
///   per-vertex degree), `edges::csr_u64` (`Csr64`), `edges::csr` (`Csr`), `transpose()`, and SPARQL BGP
///   neighbor counts (`COUNT(?v)` and `COUNT(DISTINCT ?v)`) across:
///   * isolated literal-only vertices (degree 0 in both Out and In!)
///   * source-only (in-degree 0) and sink-only (out-degree 0) vertices
///   * high-degree super-hubs (out-degree > 120, in-degree > 120)
///   * single & multi-predicate self-loops (`u -> u`)
///   * multi-predicate parallel edges (`simple = false` vs `simple = true`) and named-graph isolation!
fn case_paged_csr_and_graph_analytics(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;

    let n_core = match ctx.mode {
        RunMode::Fast => 240usize,
        RunMode::Standard => 600usize,
        RunMode::Soak => 1_800usize,
    };

    let mut quads: Vec<RawQuad> = Vec::new();

    // 1. Isolated vertices (degree 0: subjects with ONLY literal attributes, zero node-to-node edges!).
    for iso in 0..8usize {
        let s = format!("<http://ex/isolated/{iso:02}>");
        quads.push((
            s.clone(),
            SCHEMA_NAME.into(),
            format!("\"Isolated Vertex {iso}\""),
            None,
        ));
        quads.push((
            s,
            "<http://ex/score>".into(),
            format!("\"{iso}\"^^<{XSD_INTEGER}>"),
            None,
        ));
    }

    // 2. Source-only vertices (`in-degree == 0`, `out-degree == 3`) and Sink-only vertices (`out-degree == 0`, `in-degree >= 1`).
    for k in 0..6usize {
        let src = format!("<http://ex/source_only/{k:02}>");
        let sink = format!("<http://ex/sink_only/{k:02}>");
        quads.push((src.clone(), "<http://ex/links>".into(), sink, None));
        quads.push((
            src.clone(),
            "<http://ex/links>".into(),
            format!("<http://ex/node/{:04}>", k * 3),
            None,
        ));
        quads.push((
            src,
            "<http://ex/cites>".into(),
            format!("<http://ex/node/{:04}>", k * 3 + 1),
            None,
        ));
    }

    // 3. High-degree out-hub (`<http://ex/hub/out_star>`) & high-degree in-hub (`<http://ex/hub/in_authority>`).
    let hub_fan = (n_core / 2).max(120);
    let out_hub = "<http://ex/hub/out_star>".to_string();
    let in_hub = "<http://ex/hub/in_authority>".to_string();
    for t in 0..hub_fan {
        let target = format!("<http://ex/node/{:04}>", t % n_core);
        let p = if t % 2 == 0 {
            "<http://ex/links>"
        } else {
            "<http://ex/cites>"
        };
        quads.push((out_hub.clone(), p.into(), target.clone(), None));
        quads.push((target, "<http://ex/endorses>".into(), in_hub.clone(), None));
    }

    // 4. Self-loops: single self-loop & multi-predicate parallel self-loop!
    let self0 = "<http://ex/self_loop/single>".to_string();
    quads.push((self0.clone(), "<http://ex/links>".into(), self0, None));
    let self1 = "<http://ex/self_loop/multi>".to_string();
    quads.push((
        self1.clone(),
        "<http://ex/links>".into(),
        self1.clone(),
        None,
    ));
    quads.push((
        self1.clone(),
        "<http://ex/cites>".into(),
        self1.clone(),
        None,
    ));
    quads.push((self1.clone(), "<http://ex/mentions>".into(), self1, None));

    // 5. Core ring + deterministic multi-predicate web + blank nodes + named-graph edges (must NOT leak into default P_CSR!).
    for u in 0..n_core {
        let s = if u % 23 == 0 {
            format!("_:bnode{u}")
        } else {
            format!("<http://ex/node/{u:04}>")
        };
        quads.push((
            s.clone(),
            SCHEMA_NAME.into(),
            format!("\"Vertex {u:04}\""),
            None,
        ));
        let deg = (u % 5) + 1;
        for k in 0..deg {
            let v = (u * 37 + k * 19 + 1) % n_core;
            let o = if v % 23 == 0 {
                format!("_:bnode{v}")
            } else {
                format!("<http://ex/node/{v:04}>")
            };
            let pred = match k % 3 {
                0 => "<http://ex/links>",
                1 => "<http://ex/cites>",
                _ => "<http://ex/mentions>",
            };
            quads.push((s.clone(), pred.into(), o.clone(), None));
            // Parallel edge under a second predicate on every 9th vertex!
            if u % 9 == 0 && k == 0 {
                quads.push((s.clone(), "<http://ex/parallel_also>".into(), o, None));
            }
        }
        if u % 13 == 0 {
            quads.push((
                s,
                "<http://ex/links>".into(),
                format!("<http://ex/named_graph_only/{u:04}>"),
                Some("<http://ex/graph/g_extra>".into()),
            ));
        }
    }

    // Build unindexed baseline (no `P_CSR`) for ground-truth comparison!
    let baseline_bytes = {
        let aopts = AssembleOptions {
            with_pyramid: false,
            graph_layout: GraphLayout::Quad,
            csr: None,
            ..AssembleOptions::sectioned()
        };
        let (v05, _) = assemble_dataset_opts(quads.clone(), &aopts, |_, _| Vec::new());
        finish_in_ram(v05, None)?
    };
    let baseline = Rete::open(&baseline_bytes)?;
    rep.check(!baseline.has_csr(), || "baseline has no P_CSR".into());

    // Compute exact ground-truth out-degrees & in-degrees via SPARQL BGP over the default graph!
    let sparql_out_rows = select_rows(
        &baseline,
        "SELECT ?u (COUNT(?v) AS ?deg) (COUNT(DISTINCT ?v) AS ?simpleDeg) \
         WHERE { ?u ?p ?v . FILTER(!isLITERAL(?v)) } GROUP BY ?u",
    )?;
    let sparql_in_rows = select_rows(
        &baseline,
        "SELECT ?v (COUNT(?u) AS ?deg) (COUNT(DISTINCT ?u) AS ?simpleDeg) \
         WHERE { ?u ?p ?v . FILTER(!isLITERAL(?v)) } GROUP BY ?v",
    )?;

    let mut bgp_out_deg: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    for r in sparql_out_rows {
        let d: u64 = unquote_lex(&r["deg"]).parse()?;
        let sd: u64 = unquote_lex(&r["simpleDeg"]).parse()?;
        bgp_out_deg.insert(r["u"].clone(), (d, sd));
    }
    let mut bgp_in_deg: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    for r in sparql_in_rows {
        let d: u64 = unquote_lex(&r["deg"]).parse()?;
        let sd: u64 = unquote_lex(&r["simpleDeg"]).parse()?;
        bgp_in_deg.insert(r["v"].clone(), (d, sd));
    }

    // Sanity check topological edge cases in SPARQL ground truth:
    rep.check(
        !bgp_out_deg.contains_key("<http://ex/isolated/00>")
            && !bgp_in_deg.contains_key("<http://ex/isolated/00>"),
        || "isolated literal-only vertex must have 0 out-edges and 0 in-edges".into(),
    );
    rep.check_eq(
        bgp_out_deg.get("<http://ex/self_loop/single>").copied(),
        Some((1, 1)),
        "single self-loop BGP degree",
    );
    rep.check_eq(
        bgp_out_deg.get("<http://ex/self_loop/multi>").copied(),
        Some((3, 1)),
        "multi-predicate self-loop BGP multigraph vs simple degree",
    );
    rep.check(
        bgp_out_deg
            .get(&out_hub)
            .is_some_and(|&(d, _)| d >= hub_fan as u64),
        || "out_star hub high out-degree".into(),
    );
    rep.check(
        bgp_in_deg
            .get(&in_hub)
            .is_some_and(|&(d, _)| d >= hub_fan as u64),
        || "in_authority hub high in-degree".into(),
    );

    // Test BOTH `CsrBuildOpts::forward()` (`Direction::Out` only) and `CsrBuildOpts` with
    // `reverse: true` (`Direction::Out` + `Direction::In`) and `page_bytes: 512` (forces many ~512B pages!).
    let csr_configs = [
        ("csr_forward", CsrBuildOpts::forward()),
        (
            "csr_both_paged512",
            CsrBuildOpts {
                reverse: true,
                page_bytes: 512,
            },
        ),
    ];

    for (cfg_label, csr_opt) in csr_configs {
        let ram_bytes = {
            let aopts = AssembleOptions {
                with_pyramid: false,
                graph_layout: GraphLayout::Quad,
                csr: Some(csr_opt),
                ..AssembleOptions::sectioned()
            };
            let (v05, _) = assemble_dataset_opts(quads.clone(), &aopts, |_, _| Vec::new());
            finish_in_ram(v05, None)?
        };
        let ext_bytes = {
            let tmp = TempDir::new(cfg_label);
            let out = tmp.path().join("csr.rete");
            build_external(
                |visit| {
                    for q in quads.iter().cloned() {
                        visit(q)?;
                    }
                    Ok(())
                },
                &out,
                ExternalBuildOptions {
                    memory_budget: 64 << 20,
                    tmp_dir: Some(tmp.path().to_path_buf()),
                    schema: true,
                    graphs: GraphLayout::Quad,
                    csr: Some(csr_opt),
                    ..Default::default()
                },
            )?;
            std::fs::read(&out)?
        };
        rep.matrix_runs += 2;

        rep.check(ram_bytes == ext_bytes, || {
            format!("{cfg_label}: in-RAM and extbuild CSR files must be byte-identical")
        });
        rep.check(verify(&ram_bytes)?, || format!("{cfg_label}: verify"));
        rep.check(verify_ranged(&SliceReader::new(&ram_bytes))?, || {
            format!("{cfg_label}: verify_ranged")
        });

        let (h, root) = read_front(&SliceReader::new(&ram_bytes))?;
        rep.check(h.has(P_CSR), || format!("{cfg_label}: P_CSR presence bit"));
        rep.check(
            root.unit(tag::CSR).is_some()
                && root.section(kind::CSR_LEAVES).is_some()
                && root.section(kind::CSR_DATA).is_some(),
            || format!("{cfg_label}: CSR unit & sections present"),
        );

        let res_rete = Rete::open(&ram_bytes)?;
        let cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
            ram_bytes.as_slice(),
        ))));
        let lazy_rete = Rete::open_ranged_lazy_with(cr.clone(), 4096)?;
        rep.matrix_runs += 2;

        for (mode_name, rete) in [("resident", &res_rete), ("lazy", &lazy_rete)] {
            let pcsr = rete.paged_csr().expect("PagedCsr present");
            rep.check_eq(
                pcsr.has_reverse(),
                csr_opt.reverse,
                &format!("{cfg_label}/{mode_name}: has_reverse"),
            );

            // Compare `edges::csr` & `edges::csr_u64` against unindexed tile baseline across
            // `{Dense, Dictionary} x {Out, In} x {multigraph, simple}` + `transpose()`!
            for ids in [IdSpace::Dense, IdSpace::Dictionary] {
                for direction in [Direction::Out, Direction::In] {
                    for simple in [false, true] {
                        let copts = CsrOpts {
                            ids,
                            direction,
                            simple,
                        };
                        let tag_str = format!(
                            "{cfg_label}/{mode_name}/{ids:?}/{direction:?}/simple={simple}"
                        );
                        let want32 = edges::csr(&baseline, &EdgeSpec::new(), copts)?;
                        let got32 = edges::csr(rete, &EdgeSpec::new(), copts)?;
                        check_csr_eq(rep, &got32, &want32, &tag_str);

                        let got64 = edges::csr_u64(rete, &EdgeSpec::new(), copts)?;
                        let base64 = edges::csr_u64(&baseline, &EdgeSpec::new(), copts)?;
                        check_csr64_matches_32(rep, &got64, &want32, &tag_str);
                        check_csr64_matches_32(rep, &base64, &want32, &format!("{tag_str}/base"));

                        // Check `transpose()` on `Csr` and `Csr64`!
                        if !simple && ids == IdSpace::Dense && direction == Direction::Out {
                            let tr32 = got32.transpose();
                            let want_in = edges::csr(
                                &baseline,
                                &EdgeSpec::new(),
                                CsrOpts {
                                    ids: IdSpace::Dense,
                                    direction: Direction::In,
                                    simple: false,
                                },
                            )?;
                            check_csr_eq(rep, &tr32, &want_in, &format!("{tag_str}/transpose32"));
                            let tr64 = got64.transpose();
                            check_csr64_matches_32(
                                rep,
                                &tr64,
                                &want_in,
                                &format!("{tag_str}/transpose64"),
                            );
                        }
                    }
                }
            }

            // Cross-check EVERY vertex's CSR degree (including isolated degree-0 vertices in
            // `IdSpace::Dictionary`, sink degree-0 in `Out`, source degree-0 in `In`, self-loops,
            // hubs, and multi-predicate edges) against SPARQL BGP `COUNT` & `COUNT(DISTINCT)`!
            let dict = rete.dictionary();
            for (dir, bgp_map) in [(Direction::Out, &bgp_out_deg), (Direction::In, &bgp_in_deg)] {
                let csr_multi = edges::csr_u64(
                    rete,
                    &EdgeSpec::new(),
                    CsrOpts {
                        ids: IdSpace::Dictionary,
                        direction: dir,
                        simple: false,
                    },
                )?;
                let csr_simple = edges::csr_u64(
                    rete,
                    &EdgeSpec::new(),
                    CsrOpts {
                        ids: IdSpace::Dictionary,
                        direction: dir,
                        simple: true,
                    },
                )?;

                // Explicitly verify isolated vertex `<http://ex/isolated/00>` has degree 0 in Dictionary space!
                let iso_node = dict
                    .term_to_node_u64("<http://ex/isolated/00>")
                    .expect("isolated node in dictionary") as usize;
                let iso_deg = csr_multi.indptr[iso_node + 1] - csr_multi.indptr[iso_node];
                rep.check_eq(
                    iso_deg,
                    0,
                    &format!("{cfg_label}/{mode_name}/{dir:?}: isolated vertex degree == 0"),
                );

                // Verify every node with edges in `bgp_map` matches CSR multigraph & simple degrees 100%!
                let mut mismatch_cnt = 0usize;
                for (term, &(want_deg, want_simple_deg)) in bgp_map {
                    let nid = dict
                        .term_to_node_u64(term)
                        .unwrap_or_else(|| panic!("missing term {term}"))
                        as usize;
                    let got_d = csr_multi.indptr[nid + 1] - csr_multi.indptr[nid];
                    let got_sd = csr_simple.indptr[nid + 1] - csr_simple.indptr[nid];
                    if got_d != want_deg || got_sd != want_simple_deg {
                        mismatch_cnt += 1;
                    }
                }
                rep.check_eq(
                    mismatch_cnt,
                    0,
                    &format!("{cfg_label}/{mode_name}/{dir:?}: CSR64 vs SPARQL BGP degree parity across all {} vertices", bgp_map.len()),
                );
            }

            // Predicate-filtered CSR (`<http://ex/cites>` only) vs SPARQL BGP on `<http://ex/cites>`!
            let cites_spec = EdgeSpec::new()
                .predicate("<http://ex/cites>")
                .graph(GraphScope::Default);
            let cites_csr = edges::csr_u64(
                rete,
                &cites_spec,
                CsrOpts {
                    ids: IdSpace::Dense,
                    direction: Direction::Out,
                    simple: false,
                },
            )?;
            let cites_rows = select_rows(
                rete,
                "SELECT (COUNT(*) AS ?c) WHERE { ?u <http://ex/cites> ?v . FILTER(!isLITERAL(?v)) }",
            )?;
            let want_cites: usize = unquote_lex(&cites_rows[0]["c"]).parse()?;
            rep.check_eq(
                cites_csr.indices.len(),
                want_cites,
                &format!("{cfg_label}/{mode_name}: single-predicate CSR edge count vs SPARQL"),
            );

            // `PagedCsr` single-page streaming (`for_each_csr_page`, `for_each_page_in`, `neighbors`):
            let dirs_available: &[Direction] = if csr_opt.reverse {
                &[Direction::Out, Direction::In]
            } else {
                &[Direction::Out]
            };
            if !csr_opt.reverse {
                rep.check(pcsr.page_count(Direction::In).is_none(), || {
                    "forward-only CSR must report None for Direction::In page_count".into()
                });
            }

            for &dir in dirs_available {
                let dense_want = edges::csr(
                    &baseline,
                    &EdgeSpec::new(),
                    CsrOpts {
                        ids: IdSpace::Dense,
                        direction: dir,
                        simple: false,
                    },
                )?;
                let mut streamed_vertices = 0u32;
                let mut streamed_edges = 0u64;
                let mut row_bad = false;
                for_each_csr_page(rete, dir, QueryLimits::NONE, |vr, ptr, idx| {
                    for local in 0..(vr.end - vr.start) as usize {
                        let v = vr.start as usize + local;
                        let page_deg = ptr[local + 1] - ptr[local];
                        let want_deg = dense_want.indptr[v + 1] - dense_want.indptr[v];
                        if page_deg != want_deg {
                            row_bad = true;
                        }
                        let got_nb = &idx[ptr[local] as usize..ptr[local + 1] as usize];
                        let want_nb = &dense_want.indices
                            [dense_want.indptr[v] as usize..dense_want.indptr[v + 1] as usize];
                        if got_nb != want_nb {
                            row_bad = true;
                        }
                    }
                    streamed_vertices += vr.end - vr.start;
                    streamed_edges += idx.len() as u64;
                    Ok(())
                })?;
                rep.check(!row_bad, || {
                    format!("{cfg_label}/{mode_name}/{dir:?}: for_each_csr_page row/degree parity")
                });
                rep.check_eq(
                    streamed_vertices,
                    pcsr.n_nodes(),
                    &format!("{cfg_label}/{mode_name}/{dir:?}: streamed vertex count"),
                );
                rep.check_eq(
                    streamed_edges,
                    pcsr.n_edges(),
                    &format!("{cfg_label}/{mode_name}/{dir:?}: streamed edge count"),
                );

                // Probe `pcsr.neighbors` on vertex 0, a degree-0 sink/source in this direction,
                // a high-degree hub, a self-loop, and the last dense vertex!
                let nodes_map = pcsr.decode_nodes(QueryLimits::NONE)?;
                let mut zero_deg_v = None;
                for v in 0..pcsr.n_nodes() as usize {
                    if dense_want.indptr[v + 1] == dense_want.indptr[v] {
                        zero_deg_v = Some(v as u32);
                        break;
                    }
                }
                rep.check(
                    zero_deg_v.is_some(),
                    || format!("{cfg_label}/{mode_name}/{dir:?}: expected degree-0 vertex (sink in Out / source in In)"),
                );
                let mut probes = vec![0u32, pcsr.n_nodes() / 2, pcsr.n_nodes() - 1];
                if let Some(zv) = zero_deg_v {
                    probes.push(zv);
                }
                rep.check_eq(
                    nodes_map.len() as u32,
                    pcsr.n_nodes(),
                    &format!("{cfg_label}/{mode_name}: decode_nodes len"),
                );
                for pv in probes {
                    let got_nb = pcsr.neighbors(dir, pv, QueryLimits::NONE)?;
                    let want_nb = &dense_want.indices[dense_want.indptr[pv as usize] as usize
                        ..dense_want.indptr[pv as usize + 1] as usize];
                    rep.check_eq(
                        got_nb.as_slice(),
                        want_nb,
                        &format!("{cfg_label}/{mode_name}/{dir:?}: pcsr.neighbors({pv})"),
                    );
                }
            }
        }

        // On multi-page `csr_both_paged512`, verify single-vertex cold lazy `neighbors` read
        // touches ONLY 1 page (never the entire `CSR_DATA` section) and `QueryLimits::max_fetch_bytes` trips!
        if csr_opt.page_bytes == 512 {
            let cold_cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
                ram_bytes.as_slice(),
            ))));
            // Use uncached `Rete::open_ranged_lazy_with(..., 256)` or check page_count >= 6!
            let cold_lazy = Rete::open_ranged_lazy_with(cold_cr.clone(), 512)?;
            let pcsr = cold_lazy.paged_csr().unwrap();
            let n_pages = pcsr.page_count(Direction::Out).unwrap_or(0);
            rep.check(n_pages >= 6, || {
                format!("expected >= 6 CSR pages with page_bytes=512, got {n_pages}")
            });
            let before = cold_cr.bytes_read();
            let _ = pcsr.neighbors(Direction::Out, pcsr.n_nodes() / 2, QueryLimits::NONE)?;
            let delta = cold_cr.bytes_read() - before;
            let csr_sec_len = root.section(kind::CSR_DATA).unwrap().abs(&h)?.len;
            rep.check(delta < csr_sec_len, || {
                format!("single-vertex neighbors fetched {delta} B >= CSR_DATA {csr_sec_len} B")
            });

            let tight = QueryLimits {
                max_fetch_bytes: Some(8),
                ..QueryLimits::NONE
            };
            let lim_res = for_each_csr_page(&cold_lazy, Direction::In, tight, |_, _, _| Ok(()));
            rep.check(
                matches!(lim_res, Err(EdgeError::Budget(ref b)) if b.budget == Budget::FetchedBytes),
                || format!("expected FetchedBytes budget error, got {lim_res:?}"),
            );
        }
    }

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> anyhow::Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("multimodal");

    if should_run(ctx, "full_text_bm25") {
        case_full_text_bm25(ctx, &mut rep)?;
    }
    if should_run(ctx, "vector_ann_ivf") {
        case_vector_ann_ivf(ctx, &mut rep)?;
    }
    if should_run(ctx, "paged_csr_and_graph_analytics") {
        case_paged_csr_and_graph_analytics(ctx, &mut rep)?;
    }

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "multimodal torture completed in {:?} mode (seed={:#x})",
        ctx.mode, ctx.seed
    ));
    Ok(rep)
}
