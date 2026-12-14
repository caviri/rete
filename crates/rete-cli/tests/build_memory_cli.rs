//! Streaming reader ingestion, automatic memory-bounded build fallback, and
//! starter-query cache budget enforcement (`rete build`).

mod common;

use std::io::Write as _;
use std::path::Path;

use common::{fixture, json, rete};
use predicates::prelude::*;
use serde_json::Value;

fn gzip_with(bytes: &[u8], level: flate2::Compression) -> Vec<u8> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), level);
    enc.write_all(bytes).unwrap();
    enc.finish().unwrap()
}

fn card_json(file: &Path) -> Value {
    json(rete().arg("card").arg("--json").arg(file))
}

#[test]
fn streaming_ttl_and_ttl_gz_with_blank_nodes_and_card_produce_valid_files() {
    let f = fixture();
    let ttl = concat!(
        "@prefix ex: <http://example.test/> .\n",
        "@prefix rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#> .\n",
        "@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .\n",
        "ex:alice a ex:Person ;\n",
        "    rdfs:label \"Alice\"@en ;\n",
        "    ex:affiliation [ a ex:Org ; rdfs:label \"Lab A\" ] ;\n",
        "    ex:topics ( \"graphs\" \"sparql\" ) .\n",
        "ex:bob a ex:Person ;\n",
        "    rdfs:label \"Bob\"@en ;\n",
        "    ex:knows ex:alice .\n",
    );
    // Statements in `ttl`:
    // ex:alice: a Person (1), label (2), affiliation _:b0 (3), topics _:l1 (4)
    // _:b0: a Org (5), label "Lab A" (6)
    // collection ( "graphs" "sparql" ): _:l1 rdf:first "graphs" (7),
    //   _:l1 rdf:rest _:l2 (8), _:l2 rdf:first "sparql" (9), _:l2 rdf:rest rdf:nil (10)
    // ex:bob: a Person (11), label (12), knows alice (13)
    // Total = 13 unique triples.
    let ttl_path = f.write("people.ttl", ttl);
    let gz_bytes = gzip_with(ttl.as_bytes(), flate2::Compression::default());
    let gz_path = f.write("people.ttl.gz", &gz_bytes);

    let out_ttl = f.path("from_ttl.rete");
    let out_gz = f.path("from_gz.rete");

    for (src, out, expected_bytes) in [
        (&ttl_path, &out_ttl, ttl.as_bytes()),
        (&gz_path, &out_gz, gz_bytes.as_slice()),
    ] {
        rete()
            .args(["build"])
            .arg(src)
            .args(["--card", "-o"])
            .arg(out)
            .assert()
            .success()
            .stdout(predicate::str::contains("13 triples"));

        rete().arg("verify").arg(out).assert().success();

        let doc = card_json(out);
        assert_eq!(doc["triple_count"], 13);
        assert_eq!(doc["build"]["counts"]["default_graph_triples"], 13);
        assert_eq!(doc["build"]["counts"]["statements_read"], 13);
        assert_eq!(doc["build"]["counts"]["statements_unique"], 13);
        assert_eq!(
            doc["build"]["inputs"][0]["bytes"],
            expected_bytes.len() as u64
        );
        assert_eq!(
            doc["build"]["inputs"][0]["blake3"],
            blake3::hash(expected_bytes).to_hex().as_str()
        );

        let q = "PREFIX ex: <http://example.test/> \
                 PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#> \
                 SELECT ?org_name WHERE { ex:alice ex:affiliation ?o . ?o rdfs:label ?org_name }";
        rete()
            .args(["sparql"])
            .arg(out)
            .arg(q)
            .assert()
            .success()
            .stdout(predicate::str::contains("\"Lab A\""));
    }

    // Also verify RDF/XML streaming with trailing whitespace preserves exact file digest.
    let rdfxml = concat!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n",
        "<rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\" ",
        "xmlns:ex=\"http://example.test/\">\n",
        "  <rdf:Description rdf:about=\"http://example.test/s\">\n",
        "    <ex:p>hello</ex:p>\n",
        "  </rdf:Description>\n",
        "</rdf:RDF>\n\n   \n",
    );
    let rdf_path = f.write("trailing.rdf", rdfxml);
    let rdf_out = f.path("trailing.rete");
    rete()
        .args(["build"])
        .arg(&rdf_path)
        .args(["--card", "-o"])
        .arg(&rdf_out)
        .assert()
        .success()
        .stdout(predicate::str::contains("1 triples"));
    let rdf_doc = card_json(&rdf_out);
    assert_eq!(
        rdf_doc["build"]["inputs"][0]["blake3"],
        blake3::hash(rdfxml.as_bytes()).to_hex().as_str()
    );
}

#[test]
fn auto_memory_bounded_fallback_triggers_on_large_input_and_in_memory_overrides() {
    let f = fixture();
    // Build a ~2.6 MiB `.nt.gz` (stored uncompressed in valid RFC 1952 gzip so
    // ~24,000 triples weigh ~2.6 MiB on disk: `2.6 MiB * 5 * 6 = ~78 MiB`, which
    // exceeds `128 MiB / 2 = 64 MiB` under `RETE_AVAILABLE_MEMORY_MB=128` while
    // executing quickly in debug builds).
    let mut nt = String::with_capacity(2_800_000);
    for i in 0..24_000u32 {
        nt.push_str(&format!(
            "<http://example.test/entity/{i:06}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.test/Record> .\n"
        ));
    }
    let gz = gzip_with(nt.as_bytes(), flate2::Compression::none());
    assert!(
        gz.len() > 2_300_000,
        "expected > 2.2 MiB .nt.gz, got {} bytes",
        gz.len()
    );
    let src = f.write("large.nt.gz", &gz);

    // 1. Auto-fallback under RETE_AVAILABLE_MEMORY_MB=128.
    let auto_out = f.path("auto.rete");
    let run = rete()
        .env("RETE_AVAILABLE_MEMORY_MB", "128")
        .args(["build"])
        .arg(&src)
        .args(["--card", "-o"])
        .arg(&auto_out)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(run.status.success(), "auto build failed:\n{stderr}");
    assert!(
        stderr.contains("rete build: estimated in-RAM working set (~")
            && stderr.contains(
                "exceeds half of available memory (128 MiB); switching to --memory-budget-mb 64 (pass --in-memory to force in-RAM)"
            ),
        "missing expected auto-fallback notice in stderr:\n{stderr}"
    );
    rete().arg("verify").arg(&auto_out).assert().success();

    let auto_doc = card_json(&auto_out);
    assert_eq!(auto_doc["triple_count"], 24_000);
    assert_eq!(auto_doc["build"]["counts"]["statements_unique"], 24_000);
    assert_eq!(
        auto_doc["build"]["params"]["command"],
        "build --memory-budget-mb"
    );
    assert_eq!(auto_doc["build"]["params"]["memory_budget_mb"], 64);
    assert_eq!(auto_doc["build"]["params"]["no_pyramid"], true);
    assert!(
        auto_doc["build"]["spill"]["chunks"].as_u64().unwrap_or(0) >= 1,
        "expected spill record in auto-bounded build: {}",
        auto_doc["build"]
    );

    // 2. `--in-memory` overrides auto-fallback and runs in-RAM.
    let ram_out = f.path("forced_ram.rete");
    let ram_run = rete()
        .env("RETE_AVAILABLE_MEMORY_MB", "128")
        .args(["build"])
        .arg(&src)
        .args(["--in-memory", "--no-pyramid", "--card", "-o"])
        .arg(&ram_out)
        .output()
        .unwrap();
    let ram_stderr = String::from_utf8_lossy(&ram_run.stderr);
    assert!(
        ram_run.status.success(),
        "in-memory build failed:\n{ram_stderr}"
    );
    assert!(
        !ram_stderr.contains("switching to --memory-budget-mb"),
        "--in-memory must suppress auto-fallback:\n{ram_stderr}"
    );
    let ram_doc = card_json(&ram_out);
    assert_eq!(ram_doc["build"]["params"]["command"], "build");
    assert!(ram_doc["build"]["params"]["memory_budget_mb"].is_null());
    assert!(
        ram_doc["build"].get("spill").is_none(),
        "in-RAM build must have no spill record: {}",
        ram_doc["build"]
    );

    // 3. Explicit `--pyramid-algo louvain` also stays in-RAM rather than
    // silently dropping the requested Louvain pyramid.
    let louvain_out = f.path("explicit_louvain.rete");
    let louvain_run = rete()
        .env("RETE_AVAILABLE_MEMORY_MB", "128")
        .args(["build"])
        .arg(&src)
        .args([
            "--pyramid-algo",
            "louvain",
            "--no-card-costs",
            "--card",
            "-o",
        ])
        .arg(&louvain_out)
        .output()
        .unwrap();
    let louvain_stderr = String::from_utf8_lossy(&louvain_run.stderr);
    assert!(
        louvain_run.status.success(),
        "explicit louvain build failed:\n{louvain_stderr}"
    );
    assert!(
        !louvain_stderr.contains("switching to --memory-budget-mb"),
        "explicit --pyramid-algo louvain must not auto-switch:\n{louvain_stderr}"
    );
    let louvain_doc = card_json(&louvain_out);
    assert_eq!(louvain_doc["build"]["params"]["command"], "build");
    assert!(louvain_doc["build"].get("spill").is_none());
}

#[test]
fn small_inputs_under_1024_mb_available_stay_in_ram_with_default_pyramid() {
    let f = fixture();
    let mut nt = String::new();
    for i in 0..40u32 {
        nt.push_str(&format!(
            "<http://example.test/n{i}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.test/Node> .\n\
             <http://example.test/n{i}> <http://example.test/links> <http://example.test/n{}> .\n",
            (i + 1) % 40
        ));
    }
    let src = f.write("small.nt", &nt);
    let out = f.path("small.rete");

    let run = rete()
        .env("RETE_AVAILABLE_MEMORY_MB", "1024")
        .args(["build"])
        .arg(&src)
        .args(["--card", "-o"])
        .arg(&out)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(run.status.success(), "small build failed:\n{stderr}");
    assert!(
        !stderr.contains("switching to --memory-budget-mb"),
        "small input must stay in-RAM:\n{stderr}"
    );

    let doc = card_json(&out);
    assert_eq!(doc["build"]["params"]["command"], "build");
    assert!(doc["build"].get("spill").is_none());
    assert_eq!(doc["build"]["params"]["pyramid_algo"], "louvain");

    let bytes = std::fs::read(&out).unwrap();
    let header = rete_core::v06::Header06::from_bytes(&bytes).unwrap();
    assert!(
        header.pyramid_levels >= 1,
        "default Louvain pyramid must be preserved on small in-RAM builds"
    );
}

#[test]
fn in_memory_and_memory_budget_mb_conflict_cleanly() {
    let f = fixture();
    let out = f.path("conflict.rete");
    rete()
        .args(["build"])
        .arg(&f.source)
        .arg("-o")
        .arg(&out)
        .args(["--in-memory", "--memory-budget-mb", "64"])
        .assert()
        .code(2)
        .stderr(
            predicate::str::contains("--in-memory")
                .and(predicate::str::contains("--memory-budget-mb")),
        );
}

#[test]
fn starter_queries_enforce_memory_budget_and_account_for_spill_directories() {
    let f = fixture();
    let mut nt = String::new();
    for i in 0..200u32 {
        nt.push_str(&format!(
            "<http://example.test/s{i}> <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://example.test/Thing> .\n\
             <http://example.test/s{i}> <http://www.w3.org/2000/01/rdf-schema#label> \"Thing {i}\"@en .\n\
             <http://example.test/s{i}> <http://example.test/next> <http://example.test/s{}> .\n",
            (i + 1) % 200
        ));
    }
    let src = f.write("budgeted.nt", &nt);
    let out = f.path("budgeted.rete");

    // Set `RETE_QUERY_BUDGET_MB=2048` so `Rete::open_ranged_lazy`'s default
    // cache cap is unmistakably 2048 MiB; every `measure_starter` handle must
    // then immediately re-cap itself to `--memory-budget-mb 128` (or 127 MiB
    // after deducting `SpillImage`'s resident 0x05 directories).
    let run = rete()
        .env("RETE_OPEN_DEBUG", "1")
        .env("RETE_QUERY_BUDGET_MB", "2048")
        .args(["build"])
        .arg(&src)
        .args(["--memory-budget-mb", "128", "--card", "-o"])
        .arg(&out)
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&run.stderr);
    assert!(
        run.status.success(),
        "budgeted card build failed:\n{stderr}"
    );
    assert!(
        stderr.contains("resident 0x05 directories"),
        "expected SpillImage 0x05 directory accounting in stderr:\n{stderr}"
    );

    let doc = card_json(&out);
    let starter_count = doc["build"]["query_costs"]["queries"]
        .as_array()
        .unwrap()
        .len();
    assert!(starter_count > 0);

    // Every starter query runs twice (once on `CardSource::Image` to filter
    // empty queries, once on the final written file to record layout costs).
    // Each `open_ranged_lazy` initially logs `total=2048MiB` and must be
    // followed immediately by `set_memory_budget` logging `total<=128MiB`.
    let budget_caps: Vec<u64> = stderr
        .lines()
        .filter_map(|line| {
            let rest = line.strip_prefix("[memory-budget] total=")?;
            let mib_str = rest.split("MiB").next()?;
            mib_str.parse::<u64>().ok()
        })
        .collect();
    let enforced_count = budget_caps.iter().filter(|&&mb| mb <= 128).count();
    assert!(
        enforced_count >= starter_count * 2,
        "expected at least {} starter-query budget caps <= 128 MiB, saw {enforced_count} in {budget_caps:?}",
        starter_count * 2
    );
    // And the last budget line of every open pair must be <= 128 MiB.
    assert!(
        budget_caps.last().copied().unwrap_or(u64::MAX) <= 128,
        "last memory-budget log was not capped: {budget_caps:?}"
    );
}
