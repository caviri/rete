//! `rete edges`: a graph as integer columns, in three layouts, from a file, a
//! query and a URL, checked against the terms it stands for.

mod common;

use std::collections::BTreeSet;

use predicates::prelude::*;

const NQ: &str = concat!(
    "<http://e/a> <http://e/knows> <http://e/b> .\n",
    "<http://e/b> <http://e/knows> <http://e/c> .\n",
    "<http://e/a> <http://e/likes> <http://e/c> .\n",
    "<http://e/a> <http://e/name> \"Alice\" .\n",
    "_:x <http://e/knows> <http://e/a> .\n",
    "<http://e/c> <http://e/knows> <http://e/z> <http://e/g1> .\n",
    "<http://e/z> <http://e/name> \"Zed\" <http://e/g1> .\n",
);

fn build() -> common::Fixture {
    let dir = common::fixture();
    let src = dir.write("edges.nq", NQ);
    let out = dir.path("edges.rete");
    common::build(&src, &out, &["--no-pyramid"]);
    dir
}

fn run(dir: &common::Fixture, args: &[&str]) -> std::process::Output {
    let out = common::rete()
        .arg("edges")
        .arg(dir.path("edges.rete"))
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out
}

/// `(source term, target term)` of CSV rows, through a TSV node map.
fn decode_csv(csv: &str, map: &str) -> BTreeSet<(String, String)> {
    let terms: Vec<&str> = map
        .lines()
        .skip(1)
        .map(|l| l.split('\t').nth(2).unwrap())
        .collect();
    csv.lines()
        .skip(1)
        .map(|l| {
            let (a, b) = l.split_once(',').unwrap();
            let b = b.split(',').next().unwrap();
            (
                terms[a.parse::<usize>().unwrap()].to_string(),
                terms[b.parse::<usize>().unwrap()].to_string(),
            )
        })
        .collect()
}

fn pairs(list: &[(&str, &str)]) -> BTreeSet<(String, String)> {
    list.iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}

#[test]
fn csv_with_a_node_map_decodes_to_the_default_graphs_edges() {
    let dir = build();
    let map = dir.path("nodes.tsv");
    let out = run(&dir, &["--nodes", map.to_str().unwrap()]);
    let csv = String::from_utf8(out.stdout).unwrap();
    assert!(csv.starts_with("src,dst\n"), "{csv}");
    let got = decode_csv(&csv, &std::fs::read_to_string(&map).unwrap());
    // The default graph only: the named graph's edge and the literals are out.
    // The build renames blank nodes, so one is compared by its kind.
    let blank = |t: &String| {
        if t.starts_with("_:") {
            "_:b".to_string()
        } else {
            t.clone()
        }
    };
    let got: BTreeSet<(String, String)> = got.iter().map(|(a, b)| (blank(a), blank(b))).collect();
    assert_eq!(
        got,
        pairs(&[
            ("<http://e/a>", "<http://e/b>"),
            ("<http://e/b>", "<http://e/c>"),
            ("<http://e/a>", "<http://e/c>"),
            ("_:b", "<http://e/a>"),
        ])
    );
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(err.contains("4 edge(s), 4 node(s)"), "{err}");
}

#[test]
fn a_predicate_a_graph_and_the_union_select_edges() {
    let dir = build();
    let map = dir.path("m.tsv");
    let m = map.to_str().unwrap();
    let only = |args: &[&str]| {
        let mut a = args.to_vec();
        a.extend(["--nodes", m]);
        let out = run(&dir, &a);
        decode_csv(
            &String::from_utf8(out.stdout).unwrap(),
            &std::fs::read_to_string(&map).unwrap(),
        )
    };
    assert_eq!(
        only(&["--predicate", "http://e/likes"]),
        pairs(&[("<http://e/a>", "<http://e/c>")])
    );
    assert_eq!(
        only(&[
            "--predicate",
            "<http://e/likes>",
            "--predicate",
            "http://e/nope"
        ]),
        pairs(&[("<http://e/a>", "<http://e/c>")])
    );
    assert_eq!(
        only(&["--graph", "http://e/g1"]),
        pairs(&[("<http://e/c>", "<http://e/z>")])
    );
    assert_eq!(only(&["--union-default-graph"]).len(), 5);
}

#[test]
fn the_predicate_column_and_dictionary_ids() {
    let dir = build();
    let out = run(
        &dir,
        &[
            "--with-predicate",
            "--ids",
            "dictionary",
            "--predicate",
            "http://e/likes",
        ],
    );
    let csv = String::from_utf8(out.stdout).unwrap();
    let mut lines = csv.lines();
    assert_eq!(lines.next(), Some("src,dst,pred"));
    let row: Vec<u32> = lines
        .next()
        .unwrap()
        .split(',')
        .map(|v| v.parse().unwrap())
        .collect();
    assert_eq!(row.len(), 3);
    assert!(lines.next().is_none());
    // The file's own ids: the terms are what `--query` decodes them from.
    assert!(row[2] >= 1, "predicate ids are 1-based");
}

fn npy(path: &std::path::Path) -> (usize, usize, Vec<u32>) {
    let b = std::fs::read(path).unwrap();
    assert_eq!(&b[..6], b"\x93NUMPY");
    assert_eq!(b[6..8], [1, 0]);
    let hl = u16::from_le_bytes([b[8], b[9]]) as usize;
    let header = std::str::from_utf8(&b[10..10 + hl]).unwrap();
    assert!(header.contains("'<u4'") && header.contains("'fortran_order': False"));
    assert_eq!((10 + hl) % 64, 0, "the header is aligned");
    assert!(header.ends_with('\n'));
    let shape = header
        .split("'shape': (")
        .nth(1)
        .unwrap()
        .split(')')
        .next()
        .unwrap();
    let mut it = shape.split(',').map(|s| s.trim().parse::<usize>().unwrap());
    let (rows, cols) = (it.next().unwrap(), it.next().unwrap());
    let data: Vec<u32> = b[10 + hl..]
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    assert_eq!(data.len(), rows * cols);
    (rows, cols, data)
}

#[test]
fn npy_and_bin_hold_the_same_numbers_as_csv() {
    let dir = build();
    let csv = String::from_utf8(run(&dir, &["--with-predicate"]).stdout).unwrap();
    let want: Vec<u32> = csv
        .lines()
        .skip(1)
        .flat_map(|l| l.split(',').map(|v| v.parse::<u32>().unwrap()))
        .collect();
    let np = dir.path("e.npy");
    run(
        &dir,
        &[
            "--with-predicate",
            "--format",
            "npy",
            "-o",
            np.to_str().unwrap(),
        ],
    );
    let (rows, cols, data) = npy(&np);
    assert_eq!((rows, cols), (want.len() / 3, 3));
    assert_eq!(data, want);

    let bin = dir.path("e.bin");
    run(
        &dir,
        &[
            "--with-predicate",
            "--format",
            "bin",
            "-o",
            bin.to_str().unwrap(),
        ],
    );
    let raw: Vec<u32> = std::fs::read(&bin)
        .unwrap()
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]]))
        .collect();
    assert_eq!(raw, want);

    // The node map as npy: ascending file ids.
    let ids = dir.path("n.npy");
    run(
        &dir,
        &[
            "--format",
            "npy",
            "-o",
            np.to_str().unwrap(),
            "--nodes",
            ids.to_str().unwrap(),
        ],
    );
    let (n, c, nodes) = npy(&ids);
    assert_eq!(c, 1);
    assert_eq!(n, nodes.len());
    assert!(nodes.windows(2).all(|w| w[0] < w[1]));

    // npy needs a file to put the row count in.
    common::rete()
        .arg("edges")
        .arg(dir.path("edges.rete"))
        .args(["--format", "npy"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("--output"));
}

#[test]
fn a_chunk_size_changes_nothing() {
    let dir = build();
    let whole = run(&dir, &["--ids", "dictionary"]).stdout;
    let small = run(&dir, &["--ids", "dictionary", "--chunk", "1"]).stdout;
    let sorted = |b: &[u8]| {
        let mut l: Vec<String> = String::from_utf8_lossy(b)
            .lines()
            .map(String::from)
            .collect();
        l.sort();
        l
    };
    assert_eq!(sorted(&whole), sorted(&small));
}

#[test]
fn a_query_gives_its_columns_and_refuses_what_is_not_a_node() {
    let dir = build();
    let q = "SELECT ?s ?o WHERE { ?s <http://e/knows> ?o }";
    let out = run(&dir, &["--query", q, "--ids", "dictionary"]);
    let csv = String::from_utf8(out.stdout).unwrap();
    assert!(csv.starts_with("s,o\n"));
    assert_eq!(csv.lines().count(), 1 + 3);
    // A literal object is refused with the row and the variable.
    common::rete()
        .arg("edges")
        .arg(dir.path("edges.rete"))
        .args(["--query", "SELECT ?s ?o WHERE { ?s <http://e/name> ?o }"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("?o is a literal"));
    // Dropping them leaves a header and nothing else.
    let out = run(
        &dir,
        &[
            "--query",
            "SELECT ?s ?o WHERE { ?s <http://e/name> ?o }",
            "--nulls",
            "drop",
        ],
    );
    assert_eq!(String::from_utf8(out.stdout).unwrap(), "s,o\n");
    // Keeping them writes the sentinel.
    let out = run(
        &dir,
        &[
            "--query",
            "SELECT ?s ?o WHERE { ?s <http://e/name> ?o }",
            "--nulls",
            "keep",
        ],
    );
    assert!(String::from_utf8(out.stdout)
        .unwrap()
        .contains(",4294967295"));
}

#[test]
fn limits_stop_the_command_with_a_named_budget() {
    let dir = build();
    common::rete()
        .arg("edges")
        .arg(dir.path("edges.rete"))
        .args(["--max-result-rows", "1"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("result rows"));
}

#[test]
fn an_http_url_is_read_with_range_requests_and_counted() {
    let dir = build();
    let bytes = std::fs::read(dir.path("edges.rete")).unwrap();
    let url = common::serve(bytes, common::RangeMode::Honor);
    let local = run(&dir, &["--ids", "dictionary"]).stdout;
    let out = common::rete()
        .args(["edges", &url, "--ids", "dictionary"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.stdout, local);
    let err = String::from_utf8(out.stderr).unwrap();
    assert!(err.contains("range request(s)"), "{err}");
}

#[test]
fn a_fetch_limit_stops_a_lazily_opened_local_file() {
    // Past the first 128 KiB, which a small file is read whole in.
    let dir = common::fixture();
    let mut text = String::new();
    for i in 0..40_000 {
        text.push_str(&format!(
            "<http://e/n{i}> <http://e/next> <http://e/n{}> .
<http://e/n{i}> <http://e/skip> <http://e/n{}> .
",
            (i + 1) % 40_000,
            (i * 7 + 3) % 40_000
        ));
    }
    let src = dir.write("big.nt", text);
    let out = dir.path("big.rete");
    common::build(&src, &out, &["--no-pyramid"]);
    common::rete()
        .env("RETE_LOCAL_LAZY_ABOVE_MB", "0")
        .arg("edges")
        .arg(&out)
        .args(["--max-fetch-mb", "0"])
        .assert()
        .failure()
        .stderr(predicate::str::contains("bytes fetched"));
}

#[test]
fn build_with_csr_and_edges_csr_index_width_32_and_64() {
    let dir = common::fixture();
    let src = dir.write("edges.nq", NQ);
    let plain_out = dir.path("plain.rete");
    let csr_out = dir.path("csr.rete");
    common::build(&src, &plain_out, &["--no-pyramid"]);
    common::build(&src, &csr_out, &["--no-pyramid", "--csr"]);

    // `rete verify` succeeds on the `--csr` file and checks every section digest.
    common::rete()
        .arg("verify")
        .arg(&csr_out)
        .assert()
        .success()
        .stdout(predicate::str::contains("OK"));

    // `--csr` output matches between a file with `P_CSR` and a file without `P_CSR`,
    // across `--index-width 32` and `--index-width 64`.
    for width in ["32", "64"] {
        for direction in ["out", "in"] {
            let got_csr = common::rete()
                .arg("edges")
                .arg(&csr_out)
                .args(["--csr", "--index-width", width, "--direction", direction])
                .output()
                .unwrap();
            assert!(
                got_csr.status.success(),
                "{}",
                String::from_utf8_lossy(&got_csr.stderr)
            );
            let got_plain = common::rete()
                .arg("edges")
                .arg(&plain_out)
                .args(["--csr", "--index-width", width, "--direction", direction])
                .output()
                .unwrap();
            assert!(got_plain.status.success());
            assert_eq!(
                got_csr.stdout, got_plain.stdout,
                "width={width} dir={direction}"
            );
        }
    }

    // `--csr --format bin --index-width 64 --indptr ... -o ...` writes raw u64 arrays.
    let ptr_bin = dir.path("indptr64.bin");
    let idx_bin = dir.path("indices64.bin");
    common::rete()
        .arg("edges")
        .arg(&csr_out)
        .args([
            "--csr",
            "--format",
            "bin",
            "--index-width",
            "64",
            "--indptr",
            ptr_bin.to_str().unwrap(),
            "-o",
            idx_bin.to_str().unwrap(),
        ])
        .assert()
        .success();
    let ptr_bytes = std::fs::read(&ptr_bin).unwrap();
    let idx_bytes = std::fs::read(&idx_bin).unwrap();
    assert_eq!(
        ptr_bytes.len(),
        (4 + 1) * 8,
        "4 dense nodes + 1 u64 offsets"
    );
    assert_eq!(idx_bytes.len(), 4 * 8, "4 default-graph edges as u64");

    // `--csr --format npy --index-width 64` emits `<u8` 1-D NumPy arrays for both!
    let ptr_npy = dir.path("indptr.npy");
    let idx_npy = dir.path("indices.npy");
    common::rete()
        .arg("edges")
        .arg(&csr_out)
        .args([
            "--csr",
            "--format",
            "npy",
            "--index-width",
            "64",
            "--indptr",
            ptr_npy.to_str().unwrap(),
            "-o",
            idx_npy.to_str().unwrap(),
        ])
        .assert()
        .success();
    let idx_npy_bytes = std::fs::read(&idx_npy).unwrap();
    let hdr = std::str::from_utf8(&idx_npy_bytes[10..128]).unwrap();
    assert!(
        hdr.contains("'<u8'") && hdr.contains("'shape': (4,)"),
        "{hdr}"
    );
}
