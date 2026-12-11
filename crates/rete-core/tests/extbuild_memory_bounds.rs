#![cfg(not(target_arch = "wasm32"))]

//! Integration tests for `rete-core`'s memory-bounded external builder:
//! - Compact byte-arena `Chunker` byte-for-byte parity with in-RAM assembly
//!   across triples, quads, `xsd:string` canonicalization, blank nodes,
//!   RDF 1.2 triple terms / quoted triples, `--frequent-objects`,
//!   `--label-index`, `--schema`, and `--text-index` (v1 words & v2 postings).
//! - Multi-pass merge fan-in cap (`> 256` runs) for both triples and quads
//!   alongside active `ExtSchema` / `ExtLabels` tees and tight-budget
//!   `StreamingTiler` batching.
//! - Incremental write-time spill hashing in `state.json` verified byte-for-byte
//!   against on-disk BLAKE3 digests across resumable build checkpoints.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rete_core::extbuild::{
    build_external, reference_chunk_oracle, ExtBuildError, ExternalBuildOptions,
};
use rete_core::extbuild_resume::{spill_dir_for, InputSig, ResumeOptions};
use rete_core::format::{verify, Rete};
use rete_core::ingest::{
    self, AssembleOptions, BuildStats, GraphLayout, QuotedTripleSurface, RawQuad,
};
use rete_core::text_index::{TextIndexGraphs, TextIndexScope};
use rete_core::write_opts::{set_write_options, WriteOptions};

/// Process-wide lock for tests that touch process-wide writer options or
/// `RETE_TEST_*` environment knobs.
static ENV_LOCK: Mutex<()> = Mutex::new(());

struct TempScratch {
    dir: PathBuf,
}

impl TempScratch {
    fn new(tag: &str) -> Self {
        static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("rete-membounds-{tag}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        TempScratch { dir }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }
}

impl Drop for TempScratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

struct EnvReset;

impl Drop for EnvReset {
    fn drop(&mut self) {
        std::env::remove_var("RETE_TEST_CHUNK_BYTES");
        std::env::remove_var("RETE_TEST_RUN_ROWS");
        std::env::remove_var("RETE_TEST_FAILPOINT");
        set_write_options(WriteOptions::default());
    }
}

fn content_hash(bytes: &[u8]) -> [u8; 16] {
    rete_core::v06::Header06::from_bytes(bytes)
        .expect("valid v06+ header")
        .content_hash
}

fn build_in_ram_v06(
    quads: &[RawQuad],
    label_index: bool,
    schema: bool,
    text_scope: Option<&TextIndexScope>,
) -> Vec<u8> {
    let opts = AssembleOptions {
        with_pyramid: false,
        with_text_index: text_scope.is_some(),
        text_index_scope: text_scope,
        label_index,
        schema,
        graph_layout: GraphLayout::Quad,
        ..AssembleOptions::sectioned()
    };
    let (legacy, _) = ingest::assemble_dataset_streaming_opts(
        |visit: &mut dyn FnMut(RawQuad)| {
            for q in quads.iter().cloned() {
                visit(q);
            }
            Ok(())
        },
        &opts,
        |_, _, _| Vec::new(),
    )
    .expect("in-RAM reference build");
    rete_core::v06::write::convert_image(&legacy, rete_core::v06::write::WriteOpts::default())
        .expect("convert reference to v06+")
}

#[allow(clippy::too_many_arguments)]
fn run_extbuild(
    quads: &[RawQuad],
    out: &Path,
    tmp_dir: &Path,
    budget: u64,
    label_index: bool,
    schema: bool,
    text_index: Option<TextIndexScope>,
    resume: Option<ResumeOptions>,
) -> Result<BuildStats, ExtBuildError> {
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        out,
        ExternalBuildOptions {
            memory_budget: budget,
            tmp_dir: Some(tmp_dir.to_path_buf()),
            label_index,
            schema,
            text_index,
            graphs: GraphLayout::Quad,
            resume,
            ..Default::default()
        },
    )
}

/// Build an N-Quads source corpus exercising `xsd:string` canonicalization,
/// blank nodes across roles, RDF 1.2 triple terms & RDF-star quoted triples,
/// language/directional literals, typed numbers, named graphs, labels, schema
/// hierarchy, and cross-chunk duplicates.
fn rich_nq_corpus(n: usize) -> String {
    let mut s = String::new();
    s.push_str("<http://ex/Article> <http://www.w3.org/2000/01/rdf-schema#subClassOf> <http://ex/Work> .\n");
    s.push_str("<http://ex/Person> <http://www.w3.org/2000/01/rdf-schema#subClassOf> <http://ex/Agent> .\n");
    s.push_str(
        "<http://ex/Work> <http://www.w3.org/2002/07/owl#disjointWith> <http://ex/Agent> .\n",
    );

    for i in 0..n {
        let subj = format!("<http://ex/entity/{}>", i % (n / 4 + 1));
        // Explicit xsd:string vs plain literal for the same lexical text:
        // must canonicalize to a single dictionary entry.
        if i % 2 == 0 {
            s.push_str(&format!(
                "{subj} <http://ex/tag> \"canon-{}\"^^<http://www.w3.org/2001/XMLSchema#string> .\n",
                i % 37
            ));
        } else {
            s.push_str(&format!("{subj} <http://ex/tag> \"canon-{}\" .\n", i % 37));
        }

        // Blank nodes in subject and object positions across chunks.
        let bnode = format!("_:bn{}", i % 41);
        s.push_str(&format!("{subj} <http://ex/blankRef> {bnode} .\n"));
        s.push_str(&format!(
            "{bnode} <http://ex/note> \"Étude numéro {i} sur café et glucose\"@fr .\n"
        ));

        // RDF 1.2 triple terms `<<( s p o )>>` and quoted triples `<< s p o >>`.
        if i % 5 == 0 {
            s.push_str(&format!(
                "{subj} <http://ex/asserts> <<( <http://ex/entity/{}> <http://ex/score> \"{}\"^^<http://www.w3.org/2001/XMLSchema#integer> )>> .\n",
                (i + 3) % (n / 4 + 1),
                i % 100
            ));
            s.push_str(&format!(
                "<< <http://ex/entity/{}> <http://ex/p> _:bn{} >> <http://ex/source> <http://ex/prov/{}> .\n",
                i % 19,
                i % 11,
                i % 7
            ));
        }

        // Labels and types for LABEL_INDEX and SCHEMA sections.
        s.push_str(&format!(
            "{subj} <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://ex/{}> .\n",
            if i % 3 == 0 { "Person" } else { "Article" }
        ));
        s.push_str(&format!(
            "{subj} <http://www.w3.org/2000/01/rdf-schema#label> \"Entity {} label\"@en .\n",
            i % (n / 4 + 1)
        ));

        // Named graphs (out-of-order graph IRIs, plus blank-node graph names).
        let graph = if i % 13 == 0 {
            format!("_:g{}", i % 5)
        } else {
            format!("<http://ex/graph/{:03}>", (i * 17) % 23)
        };
        s.push_str(&format!(
            "{subj} <http://purl.org/dc/terms/description> \"Named graph observation {i} with Andalucía accents\" {graph} .\n"
        ));

        // Duplicates spaced apart so they cross chunk and sort-run boundaries.
        if i % 11 == 0 {
            s.push_str(&format!("{subj} <http://ex/tag> \"canon-{}\" .\n", i % 37));
        }
    }
    s
}

#[test]
fn byte_arena_chunker_reproduces_in_ram_across_rdf_features() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _reset = EnvReset;

    let nq = rich_nq_corpus(320);
    let quads =
        ingest::parse_statements_audited_surface(&nq, "nq", None, QuotedTripleSurface::Rdf12)
            .expect("parse rich N-Quads corpus");

    let scratch = TempScratch::new("rdf-features");

    // Verify single-chunk oracle parity directly (`DictionaryBuilder::build_counted` + `TextSpill`).
    let tok_path = scratch.path("oracle.tok");
    let (oracle_dict, oracle_counts, (entries, bytes)) = reference_chunk_oracle(
        &quads,
        true,
        Some(TextIndexScope::default()),
        Some(&tok_path),
    )
    .unwrap();
    assert!(oracle_dict.has_quoted_triples());
    assert_eq!(
        oracle_counts.len(),
        oracle_dict.object_only_count() as usize
    );
    assert!(entries > 0 && bytes > 0);
    assert!(tok_path.exists());

    let none: [&str; 0] = [];
    let scopes = [
        None,
        Some(
            TextIndexScope::from_options(TextIndexGraphs::All, none, none)
                .unwrap()
                .with_positions(true)
                .with_fold_accents(true),
        ),
        Some(
            TextIndexScope::from_options(TextIndexGraphs::All, none, none)
                .unwrap()
                .words(),
        ),
    ];

    for (idx, scope) in scopes.iter().enumerate() {
        let reference = build_in_ram_v06(&quads, true, true, scope.as_ref());

        // 1. Single-chunk tight 64 MiB budget build.
        std::env::remove_var("RETE_TEST_CHUNK_BYTES");
        std::env::remove_var("RETE_TEST_RUN_ROWS");
        let out_single = scratch.path(&format!("single_{idx}.rete"));
        let tmp_single = scratch.path(&format!("tmp_single_{idx}"));
        std::fs::create_dir_all(&tmp_single).unwrap();
        run_extbuild(
            &quads,
            &out_single,
            &tmp_single,
            64 << 20,
            true,
            true,
            scope.clone(),
            None,
        )
        .unwrap();
        let single_bytes = std::fs::read(&out_single).unwrap();
        assert_eq!(content_hash(&single_bytes), content_hash(&reference));
        assert_eq!(
            single_bytes, reference,
            "single-chunk parity failed for scope {idx}"
        );

        // 2. Forced multi-chunk + multi-run build.
        std::env::set_var("RETE_TEST_CHUNK_BYTES", "3500");
        std::env::set_var("RETE_TEST_RUN_ROWS", "110");
        let out_multi = scratch.path(&format!("multi_{idx}.rete"));
        let tmp_multi = scratch.path(&format!("tmp_multi_{idx}"));
        std::fs::create_dir_all(&tmp_multi).unwrap();
        let collector = rete_core::build_trace::Collector::start();
        run_extbuild(
            &quads,
            &out_multi,
            &tmp_multi,
            64 << 20,
            true,
            true,
            scope.clone(),
            None,
        )
        .unwrap();
        let trace = collector.snapshot();
        drop(collector);
        assert!(
            trace.counter("chunks").unwrap_or(0) >= 6,
            "expected multi-chunk split"
        );
        let multi_bytes = std::fs::read(&out_multi).unwrap();
        assert_eq!(content_hash(&multi_bytes), content_hash(&reference));
        assert_eq!(
            multi_bytes, reference,
            "multi-chunk parity failed for scope {idx}"
        );
        assert!(verify(&multi_bytes).unwrap());

        // Confirm xsd:string canonicalization folded both spellings into one term.
        let rete = Rete::open(&multi_bytes).unwrap();
        let plain_id = rete.dictionary().object_id("\"canon-0\"").unwrap();
        let typed_id = rete
            .dictionary()
            .object_id("\"canon-0\"^^<http://www.w3.org/2001/XMLSchema#string>")
            .unwrap();
        assert_eq!(plain_id, typed_id);
        assert!(rete.header().has_quoted_triples());
    }
}

#[test]
fn frequent_objects_promotion_matches_in_ram_across_multi_chunk_splits() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _reset = EnvReset;

    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..900usize {
        let s = format!("<http://ex/item/{i:04}>");
        // Frequent object-only classes with ties.
        quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            format!("<http://ex/Class{}>", i % 6),
            None,
        ));
        quads.push((
            s.clone(),
            "<http://ex/status>".into(),
            format!("\"status-{}\"", i % 20),
            None,
        ));
        // Frequent object that becomes a subject only in the final chunk
        // (must NOT be treated as object-only!).
        quads.push((
            s.clone(),
            "<http://ex/hub>".into(),
            "<http://ex/globalHub>".into(),
            None,
        ));
        if i % 3 == 0 {
            let g = format!("<http://ex/g{}>", i % 4);
            quads.push((s, "<http://ex/seenIn>".into(), g.clone(), Some(g)));
        }
    }
    quads.push((
        "<http://ex/globalHub>".into(),
        "<http://ex/title>".into(),
        "\"The Hub\"".into(),
        None,
    ));

    let scratch = TempScratch::new("freq-obj");
    std::env::set_var("RETE_TEST_CHUNK_BYTES", "4096");
    std::env::set_var("RETE_TEST_RUN_ROWS", "200");

    for promote in [1usize, 6, 16, 10_000] {
        set_write_options(WriteOptions {
            frequent_objects: promote,
            ..WriteOptions::default()
        });
        let reference = build_in_ram_v06(&quads, false, false, None);
        let out = scratch.path(&format!("freq_{promote}.rete"));
        let tmp = scratch.path(&format!("tmp_{promote}"));
        std::fs::create_dir_all(&tmp).unwrap();
        let collector = rete_core::build_trace::Collector::start();
        run_extbuild(&quads, &out, &tmp, 64 << 20, false, false, None, None).unwrap();
        let chunks = collector.snapshot().counter("chunks").unwrap_or(0);
        drop(collector);
        assert!(chunks >= 5, "expected multi-chunk build, got {chunks}");
        let got = std::fs::read(&out).unwrap();
        assert_eq!(content_hash(&got), content_hash(&reference));
        assert_eq!(got, reference, "frequent_objects={promote} drifted");
    }
}

#[test]
fn fanin_cap_over_256_runs_and_active_tees_produce_identical_output() {
    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _reset = EnvReset;

    // ~3,600 default triples and ~3,600 named quads; with RETE_TEST_RUN_ROWS=20
    // (halved to 10 rows per spiller in remap_chunks because `has_named` is true!),
    // both the default-triple sort and the named-quad sort spill > 300 runs (> 256),
    // exercising multi-pass merge reduction alongside active label + schema tees!
    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..1800usize {
        let s = format!("<http://ex/n{}>", (i * 37) % 450);
        quads.push((
            s.clone(),
            "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>".into(),
            format!("<http://ex/Type{}>", i % 5),
            None,
        ));
        quads.push((
            s.clone(),
            "<http://www.w3.org/2000/01/rdf-schema#label>".into(),
            format!("\"Node label {}\"@en", i % 450),
            None,
        ));
        quads.push((
            s.clone(),
            format!("<http://ex/rel{}>", i % 7),
            format!("<http://ex/n{}>", (i * 13 + 5) % 450),
            Some(format!("<http://ex/ng{}>", i % 9)),
        ));
        quads.push((
            s,
            "<http://ex/val>".into(),
            format!("\"{i}\""),
            Some(format!("<http://ex/ng{}>", (i + 1) % 9)),
        ));
    }

    let reference = build_in_ram_v06(&quads, true, true, None);

    std::env::set_var("RETE_TEST_CHUNK_BYTES", "8192");
    std::env::set_var("RETE_TEST_RUN_ROWS", "20");

    let scratch = TempScratch::new("fanin-256");
    let out = scratch.path("fanin.rete");
    let tmp = scratch.path("tmp");
    std::fs::create_dir_all(&tmp).unwrap();

    run_extbuild(&quads, &out, &tmp, 64 << 20, true, true, None, None).unwrap();

    let got = std::fs::read(&out).unwrap();
    assert_eq!(content_hash(&got), content_hash(&reference));
    assert_eq!(
        got, reference,
        ">256-run multi-pass merge with tees drifted"
    );
    assert!(
        std::fs::read_dir(&tmp).unwrap().next().is_none(),
        "spill directory must be completely cleaned up"
    );
}

#[test]
fn incremental_checkpoint_hashes_match_on_disk_blake3_and_resume_identically() {
    // Subprocess entry point so `RETE_TEST_FAILPOINT` (read once via `OnceLock`
    // per process) fires freshly for every stage in the matrix below.
    if let (Ok(out), Ok(tmp)) = (
        std::env::var("RETE_MEMBOUNDS_CHILD_OUT"),
        std::env::var("RETE_MEMBOUNDS_CHILD_TMP"),
    ) {
        let nq = rich_nq_corpus(180);
        let quads =
            ingest::parse_statements_audited_surface(&nq, "nq", None, QuotedTripleSurface::Rdf12)
                .unwrap();
        let mut r = ResumeOptions::new(false);
        r.inputs = vec![InputSig {
            path: "synthetic.nq".into(),
            size: nq.len() as u64,
            mtime_ns: Some(123_456_789),
        }];
        let err = run_extbuild(
            &quads,
            Path::new(&out),
            Path::new(&tmp),
            64 << 20,
            true,
            true,
            Some(TextIndexScope::default()),
            Some(r),
        )
        .expect_err("child build must stop at failpoint");
        assert!(
            matches!(err, ExtBuildError::Stopped(_)),
            "unexpected {err:?}"
        );
        return;
    }

    let _guard = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _reset = EnvReset;

    let nq = rich_nq_corpus(180);
    let quads =
        ingest::parse_statements_audited_surface(&nq, "nq", None, QuotedTripleSurface::Rdf12)
            .unwrap();
    let text_scope = Some(TextIndexScope::default());
    let reference = build_in_ram_v06(&quads, true, true, text_scope.as_ref());

    let failpoints = [
        "after:chunking@2",
        "after:chunked",
        "after:merged",
        "after:remapped",
        "after:text-index",
        "after:permutations@2",
        "after:quad-index",
        "after:label-schema",
    ];

    let exe = std::env::current_exe().expect("test binary path");
    for (idx, fp) in failpoints.iter().enumerate() {
        let scratch = TempScratch::new(&format!("ckpt-{idx}"));
        let out = scratch.path("out.rete");
        let tmp = scratch.path("tmp");
        std::fs::create_dir_all(&tmp).unwrap();

        let status = std::process::Command::new(&exe)
            .args([
                "--exact",
                "incremental_checkpoint_hashes_match_on_disk_blake3_and_resume_identically",
                "--nocapture",
            ])
            .env("RETE_MEMBOUNDS_CHILD_OUT", &out)
            .env("RETE_MEMBOUNDS_CHILD_TMP", &tmp)
            .env("RETE_TEST_CHUNK_BYTES", "3500")
            .env("RETE_TEST_RUN_ROWS", "90")
            .env("RETE_TEST_FAILPOINT", fp)
            .output()
            .expect("spawn child failpoint process");
        assert!(
            status.status.success(),
            "{fp}: child failed: {}",
            String::from_utf8_lossy(&status.stderr)
        );

        // Inspect state.json and assert every recorded file hash matches an
        // independent on-disk BLAKE3 read of the file byte-for-byte.
        let sdir = spill_dir_for(&tmp, &out);
        let state_raw =
            std::fs::read_to_string(sdir.join("state.json")).expect("checkpoint state.json exists");
        let state_json: serde_json::Value = serde_json::from_str(&state_raw).unwrap();
        let files = state_json["files"]
            .as_object()
            .expect("state.json files map");
        assert!(
            !files.is_empty(),
            "{fp}: checkpoint recorded no spill files"
        );
        for (name, entry) in files {
            let expected_size = entry["size"].as_u64().unwrap();
            let expected_hash = entry["blake3"].as_str().unwrap();
            let keep_file = sdir.join("keep").join(name);
            assert!(keep_file.exists(), "{fp}: keep/{name} missing");
            let data = std::fs::read(&keep_file).unwrap();
            assert_eq!(
                data.len() as u64,
                expected_size,
                "{fp}: size mismatch on {name}"
            );
            let actual_hash = blake3::hash(&data).to_hex().to_string();
            assert_eq!(
                actual_hash, expected_hash,
                "{fp}: incremental write-time BLAKE3 mismatch on {name}"
            );
        }

        // Now resume in-process and verify byte-for-byte `.rete` output.
        std::env::set_var("RETE_TEST_CHUNK_BYTES", "3500");
        std::env::set_var("RETE_TEST_RUN_ROWS", "90");
        let mut resume_opts = ResumeOptions::new(true);
        resume_opts.inputs = vec![InputSig {
            path: "synthetic.nq".into(),
            size: nq.len() as u64,
            mtime_ns: Some(123_456_789),
        }];
        run_extbuild(
            &quads,
            &out,
            &tmp,
            64 << 20,
            true,
            true,
            text_scope.clone(),
            Some(resume_opts),
        )
        .unwrap_or_else(|e| panic!("{fp}: resume failed: {e}"));

        let got = std::fs::read(&out).unwrap();
        assert_eq!(
            content_hash(&got),
            content_hash(&reference),
            "{fp}: content_hash"
        );
        assert_eq!(got, reference, "{fp}: resumed file bytes differ");
        assert!(
            !sdir.exists(),
            "{fp}: resume spill dir must be removed on success"
        );
    }
}
