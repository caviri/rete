use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use crate::harness::{RunMode, SuiteCtx, SuiteReport};
use md5::{Digest as _, Md5};
use oxigraph::model::Term as OxiTerm;
use oxigraph::sparql::{QueryResults as OxiQueryResults, SparqlEvaluator};
use oxigraph::store::Store as OxiStore;
use rete_core::age::{self, AgeError, AgeReader, Detect, Identities, Recipients};
use rete_core::blob::{
    b64_decode, b64_encode_into, sniff, stored_blobs, FILE_DT, FN_REF, FN_SIZE, FN_TYPE, XSD_BASE64,
};
use rete_core::build_record::finish_in_ram_with;
use rete_core::columnar::{
    infer_predicate_type, scan_class_columns, ColData, ColFilter, ColFilterOp, ColType,
    ProjectedCol, TextMode,
};
use rete_core::derived::DeriveOpts;
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::format::{
    parse_turtle_surface, verify, GraphLayout, QuotedTripleSurface, RawQuad, Rete, CODEC_FSST_ZSTD,
};
use rete_core::id64::{
    build_hybrid_v06, SparseChunkSpec, Tile64, TripleBlock64, TripleBlock64Builder,
};
use rete_core::ingest::{assemble_dataset_opts, try_assemble_dataset_opts, AssembleOptions};
use rete_core::query::{eval_query, QueryOutput};
use rete_core::range::{BytesReader, CountingReader};
use rete_core::seal::{self, SealKey, SealedRef, FN_IS_SEALED, SEALED_DT};
use rete_core::typed_values::{TypedVal, VALUE_TILE_ROWS};
use rete_core::v06::open::read_front;
use rete_core::v06::write::{convert_image, WriteOpts};
use rete_core::v06::{
    self, check_dictionary, id_widths_for, id_widths_valid, kind, role_is_u64, tag, Header06,
    F_BLOBS, F_DERIVED, F_FEATURES, F_QUOTED, P_SHAPES, P_SPATIAL, P_TRIPLE_TERMS, P_VALUES,
    P_VECTORS, VERSION, VERSION_09,
};
use rete_core::vector_index::{VectorIndexOptions, VectorMetric, VectorQuant};
use rete_core::write_opts::{self, DictCodec, ShapeOpts, WriteOptions};
use rete_core::{verify_ranged, PermSet, RangeReader, SliceReader, TextIndexScope};
use sha1::Sha1;
use sha2::{Sha256, Sha384, Sha512};

static GLOBAL_WRITE_LOCK: Mutex<()> = Mutex::new(());
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

const XSD: &str = "http://www.w3.org/2001/XMLSchema#";
const RDF_TYPE: &str = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>";
const AES_GCM_DT: &str = "urn:sec:aes256gcm-v1";

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "rete-torture-crypto-{tag}-{}-{id}",
            std::process::id()
        ));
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

/// RAII guard serializing and restoring all process-wide `write_opts` mutations.
struct ProcessWriteGuard {
    prev_opts: WriteOptions,
    prev_codec: DictCodec,
    prev_typed: bool,
    prev_shapes: Option<ShapeOpts>,
    prev_elide_tt: bool,
}

impl ProcessWriteGuard {
    fn new(
        tile_budget: usize,
        dict_chunk_bytes: usize,
        dict_codec: DictCodec,
        typed_values: bool,
        shapes: Option<ShapeOpts>,
        elide_tt: bool,
    ) -> Self {
        let prev_opts = write_opts::write_options();
        let prev_codec = write_opts::dict_codec();
        let prev_typed = write_opts::typed_values();
        let prev_shapes = write_opts::shapes();
        let prev_elide_tt = write_opts::elide_triple_term_strings();

        let mut next = prev_opts;
        next.tile_budget = tile_budget;
        next.dict_chunk_budget = dict_chunk_bytes;
        write_opts::set_write_options(next);
        write_opts::set_dict_codec(dict_codec);
        write_opts::set_typed_values(typed_values);
        write_opts::set_shapes(shapes);
        write_opts::set_elide_triple_term_strings(elide_tt);

        Self {
            prev_opts,
            prev_codec,
            prev_typed,
            prev_shapes,
            prev_elide_tt,
        }
    }
}

impl Drop for ProcessWriteGuard {
    fn drop(&mut self) {
        write_opts::set_write_options(self.prev_opts);
        write_opts::set_dict_codec(self.prev_codec);
        write_opts::set_typed_values(self.prev_typed);
        write_opts::set_shapes(self.prev_shapes);
        write_opts::set_elide_triple_term_strings(self.prev_elide_tt);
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

    fn fill_bytes(&mut self, dst: &mut [u8]) {
        for chunk in dst.chunks_mut(8) {
            let v = self.next_u64().to_le_bytes();
            chunk.copy_from_slice(&v[..chunk.len()]);
        }
    }
}

fn should_run(ctx: &SuiteCtx, case_name: &str) -> bool {
    match &ctx.filter {
        Some(f) if !f.is_empty() => {
            case_name.contains(f.as_str()) || "crypto_and_encodings".contains(f.as_str())
        }
        _ => true,
    }
}

fn hex_encode_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    out
}

fn hex_encode_upper(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02X}");
    }
    out
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok())
        .collect()
}

fn unquote_lex(tok: &str) -> &str {
    if let Some(rest) = tok.strip_prefix('"') {
        if let Some(end) = rest.rfind('"') {
            return &rest[..end];
        }
    }
    tok
}

fn select_sorted_vec(rete: &Rete, sparql: &str) -> anyhow::Result<Vec<Vec<(String, String)>>> {
    match eval_query(rete, sparql)? {
        QueryOutput::Select(vars, rows) => {
            let mut out: Vec<Vec<(String, String)>> = rows
                .into_iter()
                .map(|b| {
                    vars.iter()
                        .filter_map(|v| b.get(v).map(|val| (v.clone(), val.clone())))
                        .collect()
                })
                .collect();
            out.sort();
            Ok(out)
        }
        other => anyhow::bail!("expected Select, got {other:?}"),
    }
}

fn select_ordered_vec(rete: &Rete, sparql: &str) -> anyhow::Result<Vec<Vec<(String, String)>>> {
    match eval_query(rete, sparql)? {
        QueryOutput::Select(vars, rows) => Ok(rows
            .into_iter()
            .map(|b| {
                vars.iter()
                    .filter_map(|v| b.get(v).map(|val| (v.clone(), val.clone())))
                    .collect()
            })
            .collect()),
        other => anyhow::bail!("expected Select, got {other:?}"),
    }
}

fn select_rows_map(rete: &Rete, sparql: &str) -> anyhow::Result<Vec<BTreeMap<String, String>>> {
    match eval_query(rete, sparql)? {
        QueryOutput::Select(_, rows) => Ok(rows),
        other => anyhow::bail!("expected Select, got {other:?}"),
    }
}

fn rustcrypto_hashes(input: &[u8]) -> [String; 5] {
    let md5 = hex_encode_lower(&Md5::digest(input));
    let sha1 = hex_encode_lower(&Sha1::digest(input));
    let sha256 = hex_encode_lower(&Sha256::digest(input));
    let sha384 = hex_encode_lower(&Sha384::digest(input));
    let sha512 = hex_encode_lower(&Sha512::digest(input));
    [md5, sha1, sha256, sha384, sha512]
}

fn oxigraph_eval_hashes(store: &OxiStore, term_expr: &str) -> anyhow::Result<[Option<String>; 5]> {
    let q = format!(
        "SELECT (MD5({term_expr}) AS ?h0) \
                (SHA1({term_expr}) AS ?h1) \
                (SHA256({term_expr}) AS ?h2) \
                (SHA384({term_expr}) AS ?h3) \
                (SHA512({term_expr}) AS ?h4) \
         WHERE {{}}"
    );
    let results = SparqlEvaluator::new()
        .parse_query(&q)?
        .on_store(store)
        .execute()?;
    let OxiQueryResults::Solutions(mut sols) = results else {
        anyhow::bail!("expected Oxigraph Solutions");
    };
    let Some(sol) = sols.next() else {
        return Ok([None, None, None, None, None]);
    };
    let sol = sol?;
    let mut out: [Option<String>; 5] = Default::default();
    for (idx, var) in ["h0", "h1", "h2", "h3", "h4"].into_iter().enumerate() {
        out[idx] = match sol.get(var) {
            Some(OxiTerm::Literal(l)) => Some(l.value().to_string()),
            Some(other) => Some(other.to_string()),
            None => None,
        };
    }
    Ok(out)
}

/// Case 1: Cryptographic Hash Functions (`MD5`, `SHA1`, `SHA256`, `SHA384`, `SHA512`)
/// against NIST FIPS 180-4 / RFC 1321 known-answer vectors, 55/56/64/111/112/128-byte
/// Merkle-Damgard block boundaries, multi-byte UTF-8 `"αβγ🦀"`, `xsd:string` vs simple
/// literal vs non-string type errors -> unbound, verified against RustCrypto AND Oxigraph!
fn case_cryptographic_hash_functions(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;

    // Known NIST FIPS 180-4 (56-byte & 112-byte) & RFC 1321 golden constants!
    let nist_56 = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    let nist_112 =
        "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";

    let golden_kat: &[(&str, &str, &str, &str, &str, &str)] = &[
        (
            "",
            "d41d8cd98f00b204e9800998ecf8427e",
            "da39a3ee5e6b4b0d3255bfef95601890afd80709",
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            "38b060a751ac96384cd9327eb1b1e36a21fdb71114be07434c0cc7bf63f6e1da274edebfe76f65fbd51ad2f14898b95b",
            "cf83e1357eefb8bdf1542850d66d8007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e",
        ),
        (
            "abc",
            "900150983cd24fb0d6963f7d28e17f72",
            "a9993e364706816aba3e25717850c26c9cd0d89d",
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            "cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7",
            "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
        ),
        (
            nist_56,
            "8215ef0796a20bcaaae116d3876c664a",
            "84983e441c3bd26ebaae4aa1f95129e5e54670f1",
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
            "3391fdddfc8dc7393707a65b1b4709397cf8b1d162af05abfe8f450de5f36bc6b0455a8520bc4e6f5fe95b1fe3c8452b",
            "204a8fc6dda82f0a0ced7beb8e08a41657c16ef468b228a8279be331a703c33596fd15c13b1b07f9aa1d3bea57789ca031ad85c7a71dd70354ec631238ca3445",
        ),
        (
            nist_112,
            "03dd8807a93175fb062dfb55dc7d359c",
            "a49b2446a02c645bf419f995b67091253a04a259",
            "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1",
            "09330c33f71147e83d192fc782cd1b4753111b173b3b05d22fa08086e3b0f712fcc7c71a557e2db966c3e9fa91746039",
            "8e959b75dae313da8cf4f72814fc143f8f7779c6eb9f7fa17299aeadb6889018501d289e4900f7e4331b99dec4b5433ac7d329eeb6dd26545e96e55b874be909",
        ),
    ];

    for &(msg, w_md5, w_sha1, w_sha256, w_sha384, w_sha512) in golden_kat {
        let rc = rustcrypto_hashes(msg.as_bytes());
        rep.check_eq(rc[0].as_str(), w_md5, "NIST/RFC golden MD5 vs RustCrypto");
        rep.check_eq(rc[1].as_str(), w_sha1, "NIST/RFC golden SHA1 vs RustCrypto");
        rep.check_eq(
            rc[2].as_str(),
            w_sha256,
            "NIST/RFC golden SHA256 vs RustCrypto",
        );
        rep.check_eq(
            rc[3].as_str(),
            w_sha384,
            "NIST/RFC golden SHA384 vs RustCrypto",
        );
        rep.check_eq(
            rc[4].as_str(),
            w_sha512,
            "NIST/RFC golden SHA512 vs RustCrypto",
        );
    }

    let mut vectors: Vec<(String, String)> = vec![
        ("empty".into(), String::new()),
        ("a".into(), "a".into()),
        ("abc".into(), "abc".into()),
        ("message_digest".into(), "message digest".into()),
        ("alpha26".into(), "abcdefghijklmnopqrstuvwxyz".into()),
        (
            "alnum62".into(),
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789".into(),
        ),
        ("digits80".into(), "1234567890".repeat(8)),
        ("block_55b".into(), "a".repeat(55)),
        ("block_56b".into(), "a".repeat(56)),
        ("block_56b_nist".into(), nist_56.into()),
        ("block_63b".into(), "b".repeat(63)),
        ("block_64b".into(), "b".repeat(64)),
        ("block_65b".into(), "b".repeat(65)),
        ("block_111b".into(), "c".repeat(111)),
        ("block_112b_nist".into(), nist_112.into()),
        ("block_119b".into(), "d".repeat(119)),
        ("block_120b".into(), "d".repeat(120)),
        ("block_127b".into(), "e".repeat(127)),
        ("block_128b".into(), "e".repeat(128)),
        ("block_129b".into(), "e".repeat(129)),
        ("block_256b".into(), "f".repeat(256)),
        ("utf8_multibyte".into(), "αβγ🦀".into()),
        ("utf8_combining_cjk".into(), "Café Zürich 東京 🧬🚀".into()),
        (
            "escaped_chars".into(),
            "line1\nline2\r\ntab\t\"quoted\"\\backslash".into(),
        ),
    ];

    if matches!(ctx.mode, RunMode::Standard | RunMode::Soak) {
        vectors.push(("block_1024b".into(), "0123456789abcdef".repeat(64)));
    }

    // Store all test strings BOTH as simple literals AND explicit `^^xsd:string` literals in `.rete`
    // alongside non-string terms (integer, decimal, double, boolean, date, base64Binary, IRI, blank node, lang-tagged).
    let mut quads: Vec<RawQuad> = Vec::new();
    for (idx, (_label, text)) in vectors.iter().enumerate() {
        let esc = rete_core::terms::escape_literal(text);
        quads.push((
            format!("<http://ex/hash/simple/{idx:03}>"),
            "<http://ex/val>".into(),
            format!("\"{esc}\""),
            None,
        ));
        quads.push((
            format!("<http://ex/hash/xsdstr/{idx:03}>"),
            "<http://ex/val>".into(),
            format!("\"{esc}\"^^<{XSD}string>"),
            None,
        ));
    }

    // Type-error terms (must produce UNBOUND in both `rete-core` and `Oxigraph`!).
    let strict_error_terms: &[(&str, &str)] = &[
        (
            "err_int",
            "\"42\"^^<http://www.w3.org/2001/XMLSchema#integer>",
        ),
        (
            "err_dec",
            "\"3.14\"^^<http://www.w3.org/2001/XMLSchema#decimal>",
        ),
        (
            "err_dbl",
            "\"1.5e2\"^^<http://www.w3.org/2001/XMLSchema#double>",
        ),
        (
            "err_bool",
            "\"true\"^^<http://www.w3.org/2001/XMLSchema#boolean>",
        ),
        (
            "err_date",
            "\"2026-12-13\"^^<http://www.w3.org/2001/XMLSchema#date>",
        ),
        (
            "err_b64",
            "\"YWJj\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>",
        ),
        ("err_iri", "<http://ex/not_a_string>"),
        ("err_bnode", "_:blank_hash_err"),
    ];
    for &(ename, tok) in strict_error_terms {
        quads.push((
            format!("<http://ex/hash/typeerr/{ename}>"),
            "<http://ex/val>".into(),
            tok.into(),
            None,
        ));
    }
    quads.push((
        "<http://ex/hash/lang/en>".into(),
        "<http://ex/val>".into(),
        "\"abc\"@en".into(),
        None,
    ));

    let bytes = {
        let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _g =
            ProcessWriteGuard::new(64 * 1024, 64 * 1024, DictCodec::Default, false, None, false);
        let (v05, _) = assemble_dataset_opts(
            quads,
            &AssembleOptions {
                with_pyramid: false,
                ..AssembleOptions::sectioned()
            },
            |_, _| Vec::new(),
        );
        finish_in_ram_with(v05, None, WriteOpts::default())?
    };
    rep.matrix_runs += 1;
    let rete = Rete::open(&bytes)?;
    let oxi = OxiStore::new()?;

    let q_all = "SELECT ?s (MD5(?v) AS ?h0) (SHA1(?v) AS ?h1) (SHA256(?v) AS ?h2) \
                        (SHA384(?v) AS ?h3) (SHA512(?v) AS ?h4) \
                        (DATATYPE(SHA256(?v)) AS ?dt) \
                 WHERE { ?s <http://ex/val> ?v }";
    let rows = select_rows_map(&rete, q_all)?;
    let by_subj: BTreeMap<String, BTreeMap<String, String>> = rows
        .into_iter()
        .map(|mut m| {
            let s = m.remove("s").unwrap_or_default();
            (s, m)
        })
        .collect();

    let fn_names = ["MD5", "SHA1", "SHA256", "SHA384", "SHA512"];
    for (idx, (label, text)) in vectors.iter().enumerate() {
        let want_rc = rustcrypto_hashes(text.as_bytes());
        let esc = rete_core::terms::escape_literal(text);
        let want_oxi_simple = oxigraph_eval_hashes(&oxi, &format!("\"{esc}\""))?;
        let want_oxi_xsd = oxigraph_eval_hashes(&oxi, &format!("\"{esc}\"^^<{XSD}string>"))?;

        for kind_tag in ["simple", "xsdstr"] {
            let subj = format!("<http://ex/hash/{kind_tag}/{idx:03}>");
            let row = by_subj
                .get(&subj)
                .ok_or_else(|| anyhow::anyhow!("missing subject {subj}"))?;

            // Result of SPARQL hash functions is always a simple literal (`xsd:string` datatype).
            rep.check_eq(
                row.get("dt").map(String::as_str),
                Some(&format!("<{XSD}string>")),
                &format!("hash({label}/{kind_tag}) result datatype is xsd:string"),
            );

            for (h_i, fn_name) in fn_names.iter().enumerate() {
                let var = format!("h{h_i}");
                let got_tok = row.get(&var).map(String::as_str);
                // Simple literal token `"<hex>"` (no `^^` suffix in N-Triples simple literal form).
                let want_tok = format!("\"{}\"", want_rc[h_i]);
                rep.check_eq(
                    got_tok,
                    Some(want_tok.as_str()),
                    &format!("{fn_name}({label}/{kind_tag}) vs RustCrypto"),
                );
                rep.check_eq(
                    want_oxi_simple[h_i].as_deref(),
                    Some(want_rc[h_i].as_str()),
                    &format!("{fn_name}({label}) Oxigraph simple vs RustCrypto"),
                );
                rep.check_eq(
                    want_oxi_xsd[h_i].as_deref(),
                    Some(want_rc[h_i].as_str()),
                    &format!("{fn_name}({label}) Oxigraph xsd:string vs RustCrypto"),
                );
            }
        }
    }

    // Strict non-string type errors -> unbound in BOTH `rete-core` and `Oxigraph`!
    for &(ename, tok) in strict_error_terms {
        let subj = format!("<http://ex/hash/typeerr/{ename}>");
        let row = &by_subj[&subj];
        for (h_i, fn_name) in fn_names.iter().enumerate() {
            let var = format!("h{h_i}");
            rep.check(!row.contains_key(&var), || {
                format!(
                    "{fn_name}({ename}) must be type-error unbound, got {:?}",
                    row.get(&var)
                )
            });
        }
        if !tok.starts_with("_:") {
            let oxi_res = oxigraph_eval_hashes(&oxi, tok)?;
            for (h_i, oxi_val) in oxi_res.iter().enumerate() {
                rep.check(oxi_val.is_none(), || {
                    format!(
                        "Oxigraph {}({ename}) expected unbound, got {oxi_val:?}",
                        fn_names[h_i]
                    )
                });
            }
        }
    }

    // Check lang-tagged literal behavior (`"abc"@en`) and note `string_arg` vs W3C `simple_arg` if bound:
    let lang_row = &by_subj["<http://ex/hash/lang/en>"];
    let oxi_lang = oxigraph_eval_hashes(&oxi, "\"abc\"@en")?;
    rep.check(oxi_lang[0].is_none(), || {
        "Oxigraph MD5(\"abc\"@en) is unbound".into()
    });
    if let Some(got_lang_md5) = lang_row.get("h0") {
        rep.check_eq(
            unquote_lex(got_lang_md5),
            "900150983cd24fb0d6963f7d28e17f72",
            "lang-tagged literal hash lexical value",
        );
        rep.notes.push(
            "note: rete-core MD5/SHA* uses `string_arg` (accepting rdf:langString) whereas Oxigraph rejects rdf:langString".into(),
        );
    }

    Ok(())
}

/// Case 2: Pre-Encrypted / High-Entropy Ciphertext Envelopes (`nonce || ciphertext || tag`):
/// All 256 byte values (`0x00..=0xFF`), NULs, invalid UTF-8 sequences, and fake MP3/JPEG/GZIP
/// prefix decoys encoded as `xsd:base64Binary`, `xsd:hexBinary`, custom `<urn:sec:aes256gcm-v1>`
/// datatype literals, and externalized `--blobs` / `--blobs-dir`, verified for bit-exact
/// round-trip, exact BLAKE3 digests, `SAMETERM`/equality filtering, and safe
/// `application/octet-stream` classification across `0x08`, `0x09`, `FSST`, and `--typed-values`!
fn case_pre_encrypted_ciphertext_envelopes(
    ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;
    let ws = TempDir::new("cipher");
    let blobs_dir = ws.path().join("vault");
    std::fs::create_dir_all(&blobs_dir)?;

    let mut rng = Rng64::new(ctx.seed ^ 0xAE52_566C_9001);

    // Build deterministic AEAD-shaped envelopes (`12B nonce || ciphertext || 16B tag`):
    // 1. `env_all256`: contains every byte 0x00..=0xFF + invalid UTF-8 sequences (`0xC0 0xAF`, `0xED 0xA0 0x80`, `0xFE`, `0xFF`, embedded `0x00`).
    let mut env_all256 = Vec::with_capacity(12 + 300 + 16);
    let mut nonce0 = [0u8; 12];
    rng.fill_bytes(&mut nonce0);
    env_all256.extend_from_slice(&nonce0);
    for b in 0u8..=255 {
        env_all256.push(b);
    }
    env_all256.extend_from_slice(&[0x00, 0xC0, 0xAF, 0xED, 0xA0, 0x80, 0xFE, 0xFF, 0x00]);
    let mut tag0 = [0u8; 16];
    rng.fill_bytes(&mut tag0);
    env_all256.extend_from_slice(&tag0);

    // 2. `env_mp3_decoy`: starts with fake MPEG-1 Layer III sync `FF FB 90 00` followed by high-entropy ciphertext!
    let mut env_mp3_decoy = vec![0u8; 6_000];
    rng.fill_bytes(&mut env_mp3_decoy);
    env_mp3_decoy[..4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
    env_mp3_decoy[417] = 0x4A; // guarantee no accidental 2nd sync

    // 3. `env_jpeg_decoy`: starts with near-miss `FF D8 FE E0` + high-entropy ciphertext!
    let mut env_jpeg_decoy = vec![0u8; 5_120];
    rng.fill_bytes(&mut env_jpeg_decoy);
    env_jpeg_decoy[..4].copy_from_slice(&[0xFF, 0xD8, 0xFE, 0xE0]);

    // 4. `env_large_blob`: 24 KiB high-entropy AEAD envelope (stored both via `--blobs` base64 and `--blobs-dir` raw `.enc` file!).
    let mut env_large_blob = vec![0u8; 24 * 1024];
    rng.fill_bytes(&mut env_large_blob);
    // Ensure first 16 bytes match no magic header.
    env_large_blob[..4].copy_from_slice(&[0xA7, 0x3E, 0x91, 0x05]);
    std::fs::write(blobs_dir.join("envelope.enc"), &env_large_blob)?;

    let envelopes: &[(&str, &[u8])] = &[
        ("all256_invalid_utf8", &env_all256),
        ("fake_mp3_decoy", &env_mp3_decoy),
        ("fake_jpeg_decoy", &env_jpeg_decoy),
        ("large_24k_aead", &env_large_blob),
    ];

    for &(ename, raw) in envelopes {
        rep.check_eq(
            sniff(raw),
            "application/octet-stream",
            &format!("ciphertext `{ename}` must sniff as application/octet-stream"),
        );
    }

    let mut quads: Vec<RawQuad> = Vec::new();
    let mut expected_digests: BTreeMap<String, (&str, blake3::Hash, usize)> = BTreeMap::new();

    for (idx, &(ename, raw)) in envelopes.iter().enumerate() {
        let digest = blake3::hash(raw);

        // (a) `xsd:base64Binary`
        let mut b64 = String::new();
        b64_encode_into(raw, &mut b64);
        let s_b64 = format!("<http://ex/sec/b64/{idx}_{ename}>");
        quads.push((
            s_b64.clone(),
            "<http://ex/ciphertext>".into(),
            format!("\"{b64}\"^^<{XSD_BASE64}>"),
            None,
        ));
        expected_digests.insert(s_b64, ("b64", digest, raw.len()));

        // (b) `xsd:hexBinary` (lowercase) & uppercase variant on idx == 0 for `sameTerm` test!
        let hex_lo = hex_encode_lower(raw);
        let s_hex = format!("<http://ex/sec/hex/{idx}_{ename}>");
        quads.push((
            s_hex.clone(),
            "<http://ex/ciphertext>".into(),
            format!("\"{hex_lo}\"^^<{XSD}hexBinary>"),
            None,
        ));
        expected_digests.insert(s_hex, ("hex", digest, raw.len()));

        // (c) Custom `<urn:sec:aes256gcm-v1>` datatype literal (`v1:<b64>`).
        let s_aes = format!("<http://ex/sec/aes/{idx}_{ename}>");
        quads.push((
            s_aes.clone(),
            "<http://ex/ciphertext>".into(),
            format!("\"v1:{b64}\"^^<{AES_GCM_DT}>"),
            None,
        ));
        expected_digests.insert(s_aes, ("aes", digest, raw.len()));
    }

    // Add uppercase hex twin of `env_all256` + identical `aes256gcm-v1` twin for `sameTerm` & `=` filtering!
    let hex_up_0 = hex_encode_upper(&env_all256);
    quads.push((
        "<http://ex/sec/hex_upper_0>".into(),
        "<http://ex/ciphertext_alt>".into(),
        format!("\"{hex_up_0}\"^^<{XSD}hexBinary>"),
        None,
    ));
    let mut b64_0 = String::new();
    b64_encode_into(&env_all256, &mut b64_0);
    quads.push((
        "<http://ex/sec/aes_twin_0>".into(),
        "<http://ex/ciphertext_alt>".into(),
        format!("\"v1:{b64_0}\"^^<{AES_GCM_DT}>"),
        None,
    ));

    // Attach raw `.enc` file via `--blobs-dir`!
    let s_file = "<http://ex/sec/file/large_24k_aead>".to_string();
    quads.push((
        s_file.clone(),
        "<http://ex/ciphertext>".into(),
        format!("\"envelope.enc\"^^<{FILE_DT}>"),
        None,
    ));
    expected_digests.insert(
        s_file,
        ("b64", blake3::hash(&env_large_blob), env_large_blob.len()),
    );

    // Test across 4 physical encodings:
    // 1) `0x08` Default
    // 2) `0x08` FSST 4 KiB micro-chunks
    // 3) `0x08` `--typed-values`
    // 4) `0x09` Shape 2-perm + FSST 4 KiB + `--typed-values`
    let shape_2p = ShapeOpts::default().with_omit_spo(true);
    let configs = [
        ("0x08_plain", DictCodec::Default, 64 * 1024, false, None),
        ("0x08_fsst_4k", DictCodec::Fsst, 4 * 1024, false, None),
        (
            "0x08_typed_values",
            DictCodec::Default,
            64 * 1024,
            true,
            None,
        ),
        (
            "0x09_shape_fsst_typed",
            DictCodec::Fsst,
            4 * 1024,
            true,
            Some(shape_2p),
        ),
    ];

    for (cfg_name, codec, chunk_bytes, typed_on, shapes_opt) in configs {
        let bytes = {
            let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let _g =
                ProcessWriteGuard::new(16 * 1024, chunk_bytes, codec, typed_on, shapes_opt, false);
            let aopts = AssembleOptions {
                with_pyramid: false,
                perms: if shapes_opt.is_some() {
                    PermSet::POS_OSP
                } else {
                    PermSet::ALL
                },
                graph_layout: GraphLayout::Quad,
                blobs: Some(4096),
                blobs_dir: Some(&blobs_dir),
                ..AssembleOptions::sectioned()
            };
            let (v05, _) = try_assemble_dataset_opts(quads.clone(), &aopts, |_, _| Vec::new())?;
            finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_shapes(shapes_opt)
                    .with_typed_values(typed_on),
            )?
        };
        rep.matrix_runs += 1;

        rep.check(verify(&bytes)?, || format!("{cfg_name}: verify failed"));
        rep.check(verify_ranged(&SliceReader::new(&bytes))?, || {
            format!("{cfg_name}: verify_ranged failed")
        });

        let rete = Rete::open(&bytes)?;

        // Every stored blob (`>= 4096 B` ciphertext) MUST be classified as `application/octet-stream`!
        for br in stored_blobs(&rete) {
            rep.check_eq(
                br.mime.as_str(),
                "application/octet-stream",
                &format!("{cfg_name}: stored ciphertext BlobRef.mime"),
            );
        }

        let q = format!(
            "SELECT ?s ?c (<{FN_TYPE}>(?c) AS ?mime) WHERE {{ ?s <http://ex/ciphertext> ?c }}"
        );
        let rows = select_rows_map(&rete, &q)?;
        rep.check_eq(
            rows.len(),
            expected_digests.len(),
            &format!("{cfg_name}: ciphertext row count"),
        );

        for row in &rows {
            let s = &row["s"];
            let c_tok = &row["c"];
            let (encoding, want_hash, want_len) = expected_digests[s];
            let lex = unquote_lex(c_tok);

            let recovered: Vec<u8> = match encoding {
                "b64" => {
                    rep.check_eq(
                        row.get("mime").map(|m| unquote_lex(m)),
                        Some("application/octet-stream"),
                        &format!("{cfg_name}: SPARQL fn#blobType on {s}"),
                    );
                    b64_decode(lex).ok_or_else(|| anyhow::anyhow!("bad b64 on {s}"))?
                }
                "hex" => hex_decode(lex).ok_or_else(|| anyhow::anyhow!("bad hex on {s}"))?,
                "aes" => {
                    let body = lex
                        .strip_prefix("v1:")
                        .ok_or_else(|| anyhow::anyhow!("missing v1: prefix on {s}"))?;
                    b64_decode(body).ok_or_else(|| anyhow::anyhow!("bad aes b64 on {s}"))?
                }
                other => anyhow::bail!("unknown encoding {other}"),
            };

            rep.check_eq(
                recovered.len(),
                want_len,
                &format!("{cfg_name}: recovered length for {s}"),
            );
            rep.check_eq(
                blake3::hash(&recovered),
                want_hash,
                &format!("{cfg_name}: bit-exact BLAKE3 digest for {s}"),
            );
        }

        // `sameTerm` & `=` filtering on custom `<urn:sec:aes256gcm-v1>` and `xsd:hexBinary`!
        let q_sameterm_aes = "SELECT ?s WHERE {
            <http://ex/sec/aes_twin_0> <http://ex/ciphertext_alt> ?target .
            ?s <http://ex/ciphertext> ?c .
            FILTER(sameTerm(?c, ?target) && ?c = ?target)
        }";
        let aes_matches = select_rows_map(&rete, q_sameterm_aes)?;
        rep.check_eq(
            aes_matches.len(),
            1,
            &format!("{cfg_name}: sameTerm + `=` on custom <{AES_GCM_DT}>"),
        );
        if let Some(m) = aes_matches.first() {
            rep.check_eq(
                m.get("s").map(String::as_str),
                Some("<http://ex/sec/aes/0_all256_invalid_utf8>"),
                &format!("{cfg_name}: matched exact AES-GCM envelope subject"),
            );
        }

        // Different lexical case `"0001..."^^xsd:hexBinary` vs `"0001..."` uppercase is NOT `sameTerm`!
        let q_hex_case = "SELECT (sameTerm(?lo, ?hi) AS ?same) WHERE {
            <http://ex/sec/hex/0_all256_invalid_utf8> <http://ex/ciphertext> ?lo .
            <http://ex/sec/hex_upper_0> <http://ex/ciphertext_alt> ?hi .
        }";
        let hex_case_rows = select_rows_map(&rete, q_hex_case)?;
        rep.check_eq(
            hex_case_rows[0].get("same").map(String::as_str),
            Some(&format!("\"false\"^^<{XSD}boolean>")),
            &format!("{cfg_name}: distinct hex case is not sameTerm"),
        );
    }

    Ok(())
}

/// Case 3: Typed Physical Values & Zone Maps (`--typed-values`, `P_VALUES`):
/// Multi-block dataset (`>= 2,400` rows > `2 * VALUE_TILE_ROWS` + 4 KiB index tile budget ->
/// at least 3 value zone-map blocks!) covering `i64`/`i128` extremes, 38-digit decimals, floats
/// (`-0.0`, `+0.0`, subnormals, `±INF`, `NaN`), dates/dateTimes across centuries & timezones,
/// booleans, and mixed-datatype predicates. Tests `<`, `<=`, `=`, `!=`, `>=`, `>` landing
/// EXACTLY on block min/max boundaries, `MIN`/`MAX`/`SUM`/`AVG`, `ORDER BY`, and
/// `columnar::scan_class_columns` with `ColFilter` pushdown — asserting 100% parity with untyped `0x08`!
fn case_typed_values_and_zone_map_boundaries(
    ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;

    // Ensure at least 3 `VALUE_TILE_ROWS` (1024) zone-map blocks in ALL modes!
    let n_rows: usize = match ctx.mode {
        RunMode::Fast => VALUE_TILE_ROWS * 2 + 352, // 2,400 rows -> 3 zone-map tiles
        RunMode::Standard => VALUE_TILE_ROWS * 3 + 528, // 3,600 rows -> 4 zone-map tiles
        RunMode::Soak => VALUE_TILE_ROWS * 6 + 256, // 6,400 rows -> 7 zone-map tiles
    };

    let mut quads: Vec<RawQuad> = Vec::with_capacity(n_rows * 6 + 100);
    for i in 0..n_rows {
        let s = format!("<http://ex/row/{i:05}>");
        quads.push((
            s.clone(),
            RDF_TYPE.into(),
            "<http://ex/Record>".into(),
            None,
        ));

        // 1. Monotonic `:seqVal` (`0, 10, 20, ..., (n_rows-1)*10`):
        //    - Block 0 min = `0`, max = `10230` (`(VALUE_TILE_ROWS - 1) * 10`)
        //    - Block 1 min = `10240` (`VALUE_TILE_ROWS * 10`), max = `20470` (`(2 * VALUE_TILE_ROWS - 1) * 10`)
        //    - Block 2 min = `20480` (`2 * VALUE_TILE_ROWS * 10`), max = `(n_rows - 1) * 10`
        let seq_val = (i as i64) * 10;
        quads.push((
            s.clone(),
            "<http://ex/seqVal>".into(),
            format!("\"{seq_val}\"^^<{XSD}integer>"),
            None,
        ));

        // 2. High-precision decimal `:amount`
        let sign = if i % 3 == 0 { "-" } else { "" };
        quads.push((
            s.clone(),
            "<http://ex/amount>".into(),
            format!(
                "\"{sign}{}.{:04}\"^^<{XSD}decimal>",
                i / 4,
                (i * 37) % 10000
            ),
            None,
        ));

        // 3. Dates across 18th..22nd centuries (`1750..2150`)
        let yr = 1750 + ((i * 7) % 401);
        let mo = (i % 12) + 1;
        let dy = (i % 28) + 1;
        quads.push((
            s.clone(),
            "<http://ex/civilDate>".into(),
            format!("\"{yr:04}-{mo:02}-{dy:02}\"^^<{XSD}date>"),
            None,
        ));

        // 4. Timestamps across centuries & timezones (`Z`, `+05:30`, `-08:00`, `+14:00`, `-14:00`, and unzoned!)
        let tz = match i % 6 {
            0 => "Z",
            1 => "+05:30",
            2 => "-08:00",
            3 => "+14:00",
            4 => "-14:00",
            _ => "", // unzoned -> 14-hour XSD timezone indeterminacy!
        };
        let hr = i % 24;
        let mn = (i * 3) % 60;
        quads.push((
            s.clone(),
            "<http://ex/eventTs>".into(),
            format!("\"{yr:04}-{mo:02}-{dy:02}T{hr:02}:{mn:02}:00{tz}\"^^<{XSD}dateTime>"),
            None,
        ));

        // 5. Booleans
        quads.push((
            s.clone(),
            "<http://ex/active>".into(),
            format!(
                "\"{}\"^^<{XSD}boolean>",
                if i % 2 == 0 { "true" } else { "false" }
            ),
            None,
        ));

        // 6. Mixed-datatype predicate: first 80 rows are `xsd:integer`, row 80 is `"legacy-1999"^^xsd:string`,
        //    row 81 is `"1999"^^xsd:gYear` (tests row-65+ deterministic `ColType::Utf8` promotion!).
        let mixed_obj = if i == 80 {
            format!("\"legacy-1999\"^^<{XSD}string>")
        } else if i == 81 {
            format!("\"1999\"^^<{XSD}gYear>")
        } else {
            format!("\"{i}\"^^<{XSD}integer>")
        };
        quads.push((s, "<http://ex/mixedCol>".into(), mixed_obj, None));
    }

    // Extreme numeric edge-case subjects on `:extremeNum`:
    // `i64` extremes, `i128` extremes, 38-digit decimals, `-0.0`, `+0.0`, subnormals, `±INF`, `NaN`, integer subtypes.
    let extreme_literals: &[(&str, String)] = &[
        ("i64_min", format!("\"{}\"^^<{XSD}integer>", i64::MIN)),
        (
            "i64_min_plus1",
            format!("\"{}\"^^<{XSD}long>", i64::MIN + 1),
        ),
        (
            "i64_max_minus1",
            format!("\"{}\"^^<{XSD}integer>", i64::MAX - 1),
        ),
        ("i64_max", format!("\"{}\"^^<{XSD}integer>", i64::MAX)),
        ("u64_max", format!("\"{}\"^^<{XSD}unsignedLong>", u64::MAX)),
        (
            "i128_min_near",
            format!("\"{}\"^^<{XSD}integer>", i128::MIN + 1),
        ),
        ("i128_max", format!("\"{}\"^^<{XSD}integer>", i128::MAX)),
        (
            "i128_huge_a",
            format!("\"100000000000000000000000000001\"^^<{XSD}integer>"),
        ),
        (
            "i128_huge_b",
            format!("\"100000000000000000000000000002\"^^<{XSD}integer>"),
        ),
        (
            "dec_38_pos",
            format!("\"12345678901234567890.123456789012345678\"^^<{XSD}decimal>"),
        ),
        (
            "dec_38_next",
            format!("\"12345678901234567890.123456789012345679\"^^<{XSD}decimal>"),
        ),
        (
            "dec_38_neg",
            format!("\"-99999999999999999999.999999999999999999\"^^<{XSD}decimal>"),
        ),
        ("f64_neg_zero", format!("\"-0.0\"^^<{XSD}double>")),
        ("f64_pos_zero", format!("\"0.0\"^^<{XSD}double>")),
        ("f32_neg_zero", format!("\"-0.0\"^^<{XSD}float>")),
        ("f64_subnormal", format!("\"5e-324\"^^<{XSD}double>")),
        ("f32_subnormal", format!("\"1.4e-45\"^^<{XSD}float>")),
        ("f64_inf", format!("\"INF\"^^<{XSD}double>")),
        ("f64_ninf", format!("\"-INF\"^^<{XSD}double>")),
        ("f64_nan", format!("\"NaN\"^^<{XSD}double>")),
        ("f32_nan", format!("\"NaN\"^^<{XSD}float>")),
    ];
    for (tag_name, lit) in extreme_literals {
        quads.push((
            format!("<http://ex/extreme/{tag_name}>"),
            "<http://ex/extremeNum>".into(),
            lit.clone(),
            None,
        ));
    }

    let (untyped_bytes, typed_ram_bytes, typed_ext_bytes) = {
        let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        // Small 4 KiB index tile budget so index permutations also span multiple blocks!
        let plain = {
            let _g =
                ProcessWriteGuard::new(4 * 1024, 16 * 1024, DictCodec::Default, false, None, false);
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            convert_image(&v05, WriteOpts::default().with_typed_values(false))?
        };

        let typed_ram = {
            let _g =
                ProcessWriteGuard::new(4 * 1024, 16 * 1024, DictCodec::Default, true, None, false);
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            convert_image(&v05, WriteOpts::default().with_typed_values(true))?
        };

        let typed_ext = {
            let _g =
                ProcessWriteGuard::new(4 * 1024, 16 * 1024, DictCodec::Default, true, None, false);
            let tmp = TempDir::new("typed-ext");
            let out = tmp.path().join("typed.rete");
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
                    derive: None,
                    ..Default::default()
                },
            )?;
            std::fs::read(&out)?
        };

        (plain, typed_ram, typed_ext)
    };
    rep.matrix_runs += 3;

    rep.check(verify(&untyped_bytes)?, || "untyped 0x08 verify".into());
    rep.check(verify(&typed_ram_bytes)?, || {
        "typed in-RAM 0x08 verify".into()
    });
    rep.check(verify(&typed_ext_bytes)?, || {
        "typed extbuild 0x08 verify".into()
    });

    let (h_plain, _) = read_front(&SliceReader::new(&untyped_bytes))?;
    let (h_typed, r_typed_root) = read_front(&SliceReader::new(&typed_ram_bytes))?;
    rep.check(!h_plain.has(P_VALUES), || "plain omits P_VALUES".into());
    rep.check(h_typed.has(P_VALUES), || "typed sets P_VALUES".into());
    rep.check(
        r_typed_root.section(kind::VALUES_LEAVES).is_some()
            && r_typed_root.section(kind::VALUES_DATA).is_some()
            && r_typed_root.unit(tag::VALUES).is_some(),
        || "typed must carry VALUES_LEAVES, VALUES_DATA, and tag::VALUES".into(),
    );

    let r_untyped = Rete::open(&untyped_bytes)?;
    let r_typed_ram = Rete::open(&typed_ram_bytes)?;
    let r_typed_ext = Rete::open(&typed_ext_bytes)?;
    let cr_lazy = Arc::new(CountingReader::new(BytesReader(Arc::from(
        typed_ram_bytes.as_slice(),
    ))));
    let r_typed_lazy = Rete::open_ranged_lazy_with(cr_lazy, 4096)?;
    rep.matrix_runs += 4;

    // Exact block boundary values for `:seqVal` (`VALUE_TILE_ROWS = 1024`, step = 10):
    let b0_min = 0i64;
    let b0_max = (VALUE_TILE_ROWS as i64 - 1) * 10; // 10_230
    let gap_0_1 = b0_max + 5; // 10_235 (strictly between block 0 max and block 1 min!)
    let b1_min = (VALUE_TILE_ROWS as i64) * 10; // 10_240
    let b1_max = (2 * VALUE_TILE_ROWS as i64 - 1) * 10; // 20_470
    let b2_min = (2 * VALUE_TILE_ROWS as i64) * 10; // 20_480
    let last_max = (n_rows as i64 - 1) * 10;

    let mut boundary_queries: Vec<(String, String)> = Vec::new();
    for &(bname, bound) in &[
        ("b0_min", b0_min),
        ("b0_max", b0_max),
        ("gap_0_1", gap_0_1),
        ("b1_min", b1_min),
        ("b1_max", b1_max),
        ("b2_min", b2_min),
        ("last_max", last_max),
    ] {
        for &(op_tag, op_sym) in &[
            ("lt", "<"),
            ("le", "<="),
            ("eq", "="),
            ("ne", "!="),
            ("ge", ">="),
            ("gt", ">"),
        ] {
            // Use COUNT for broad `<`/`<=`/`!=`/`>=`/`>` over thousands of rows + full `?s ?v` for selective windows
            let q = if matches!(op_sym, "=")
                || bound == b0_min && matches!(op_sym, "<" | "<=")
                || bound == last_max && matches!(op_sym, ">" | ">=")
            {
                format!(
                    "SELECT ?s ?v WHERE {{ ?s <http://ex/seqVal> ?v . FILTER(?v {op_sym} {bound}) }}"
                )
            } else {
                format!(
                    "SELECT (COUNT(?s) AS ?c) (MIN(?v) AS ?mn) (MAX(?v) AS ?mx) \
                     WHERE {{ ?s <http://ex/seqVal> ?v . FILTER(?v {op_sym} {bound}) }}"
                )
            };
            boundary_queries.push((format!("seq_{bname}_{op_tag}"), q));
        }
    }

    // Add closed range spanning exact block 1 `[b1_min ..= b1_max]` + extreme numeric, float, decimal, temporal & boolean queries!
    let extra_queries: Vec<(&str, String)> = vec![
        (
            "exact_block1_window",
            format!(
                "SELECT (COUNT(?s) AS ?c) (SUM(?v) AS ?sum) (AVG(?v) AS ?avg) (MIN(?v) AS ?mn) (MAX(?v) AS ?mx) \
                 WHERE {{ ?s <http://ex/seqVal> ?v . FILTER(?v >= {b1_min} && ?v <= {b1_max}) }}"
            ),
        ),
        (
            "agg_all_seq",
            "SELECT (COUNT(?v) AS ?c) (SUM(?v) AS ?sum) (AVG(?v) AS ?avg) (MIN(?v) AS ?mn) (MAX(?v) AS ?mx) \
             WHERE { ?s <http://ex/seqVal> ?v }"
                .into(),
        ),
        (
            "agg_decimal_amount",
            "SELECT (MIN(?a) AS ?mn) (MAX(?a) AS ?mx) (SUM(?a) AS ?sum) WHERE { ?s <http://ex/amount> ?a }".into(),
        ),
        (
            "extreme_neg_pos_zero_eq",
            "SELECT ?s ?n WHERE { ?s <http://ex/extremeNum> ?n . FILTER(?n = 0.0e0) }".into(),
        ),
        (
            "extreme_subnormal_gt_zero",
            "SELECT ?s ?n WHERE { ?s <http://ex/extremeNum> ?n . FILTER(?n > 0.0e0 && ?n < 1.0e-30) }".into(),
        ),
        (
            "extreme_inf_gt_i128_max",
            format!(
                "SELECT ?s ?n WHERE {{ ?s <http://ex/extremeNum> ?n . FILTER(?n > {}) }}",
                i128::MAX
            ),
        ),
        (
            "extreme_ninf_lt_i128_min",
            format!(
                "SELECT ?s ?n WHERE {{ ?s <http://ex/extremeNum> ?n . FILTER(?n < {}) }}",
                i128::MIN + 1
            ),
        ),
        (
            "extreme_nan_eq_false",
            format!(
                "SELECT ?s ?n WHERE {{ ?s <http://ex/extremeNum> ?n . FILTER(?n = \"NaN\"^^<{XSD}double>) }}"
            ),
        ),
        (
            "extreme_nan_ne",
            format!(
                "SELECT ?s ?n WHERE {{ ?s <http://ex/extremeNum> ?n . FILTER(?n != \"NaN\"^^<{XSD}double>) }}"
            ),
        ),
        (
            "extreme_i128_30digit_cmp",
            "SELECT ?s ?n WHERE { ?s <http://ex/extremeNum> ?n . FILTER(?n > 100000000000000000000000000001 && ?n <= 100000000000000000000000000002) }".into(),
        ),
        (
            "extreme_dec_38digit_cmp",
            "SELECT ?s ?n WHERE { ?s <http://ex/extremeNum> ?n . FILTER(?n > 12345678901234567890.123456789012345678 && ?n < 12345678901234567891.0) }".into(),
        ),
        (
            "dates_18th_century",
            format!(
                "SELECT ?s ?d WHERE {{ ?s <http://ex/civilDate> ?d . FILTER(?d < \"1760-01-01\"^^<{XSD}date>) }}"
            ),
        ),
        (
            "dates_22nd_century",
            format!(
                "SELECT ?s ?d WHERE {{ ?s <http://ex/civilDate> ?d . FILTER(?d >= \"2145-06-15\"^^<{XSD}date>) }}"
            ),
        ),
        (
            "datetime_cross_tz_and_unzoned_14h",
            format!(
                "SELECT ?s ?t WHERE {{ ?s <http://ex/eventTs> ?t . FILTER(?t >= \"2025-01-01T00:00:00Z\"^^<{XSD}dateTime> && ?t <= \"2026-12-31T23:59:59Z\"^^<{XSD}dateTime>) }}"
            ),
        ),
        (
            "boolean_filter_and_seq",
            format!(
                "SELECT ?s ?v WHERE {{ ?s <http://ex/seqVal> ?v ; <http://ex/active> true . FILTER(?v >= {}) }}",
                last_max - 50
            ),
        ),
        (
            "mixed_col_numeric_filter",
            "SELECT ?s ?m WHERE { ?s <http://ex/mixedCol> ?m . FILTER(?m >= 78 && ?m <= 85) }".into(),
        ),
    ];
    for (k, v) in extra_queries {
        boundary_queries.push((k.into(), v));
    }

    for (q_label, sparql) in &boundary_queries {
        let want = select_sorted_vec(&r_untyped, sparql)?;
        for (tname, trete) in [
            ("typed_ram", &r_typed_ram),
            ("typed_ext", &r_typed_ext),
            ("typed_lazy", &r_typed_lazy),
        ] {
            let got = select_sorted_vec(trete, sparql)?;
            rep.check_eq(
                &got,
                &want,
                &format!("P_VALUES parity `{q_label}` on {tname}"),
            );
        }
    }

    // `ORDER BY` parity across integers, decimals, dates, timestamps, and IEEE-754 extremes (`-INF`, `-0.0`, `+0.0`, `INF`, `NaN`)!
    let order_queries = [
        "SELECT ?s ?v WHERE { ?s <http://ex/seqVal> ?v } ORDER BY DESC(?v) ?s LIMIT 30",
        "SELECT ?s ?a WHERE { ?s <http://ex/amount> ?a } ORDER BY ?a ?s LIMIT 30",
        "SELECT ?s ?d WHERE { ?s <http://ex/civilDate> ?d } ORDER BY ?d ?s LIMIT 30",
        "SELECT ?s ?n WHERE { ?s <http://ex/extremeNum> ?n } ORDER BY ?n ?s",
    ];
    for oq in order_queries {
        let want = select_ordered_vec(&r_untyped, oq)?;
        for (tname, trete) in [
            ("typed_ram", &r_typed_ram),
            ("typed_ext", &r_typed_ext),
            ("typed_lazy", &r_typed_lazy),
        ] {
            let got = select_ordered_vec(trete, oq)?;
            rep.check_eq(&got, &want, &format!("ORDER BY parity on {tname}: {oq}"));
        }
    }

    // `columnar::infer_predicate_type` & `columnar::scan_class_columns` with `ColFilter` pushdown
    // landing on exact block min/max boundaries — asserting 100% parity with untyped `0x08`!
    let check_columnar = |rete: &Rete, label: &str, rep: &mut SuiteReport| {
        let dict = rete.dictionary();
        let rec_cid = dict.object_id("<http://ex/Record>").expect("Record class");
        let seq_pid = dict.predicate_id("<http://ex/seqVal>").expect("seqVal");
        let mixed_pid = dict.predicate_id("<http://ex/mixedCol>").expect("mixedCol");
        let active_pid = dict.predicate_id("<http://ex/active>").expect("active");

        rep.check_eq(
            infer_predicate_type(rete, seq_pid),
            ColType::Int64,
            &format!("{label}: infer_predicate_type(seqVal)"),
        );
        // Mixed predicate with string/gYear at rows 80-81 MUST deterministically infer `ColType::Utf8`!
        rep.check_eq(
            infer_predicate_type(rete, mixed_pid),
            ColType::Utf8,
            &format!("{label}: infer_predicate_type(mixedCol) deterministic Utf8 promotion"),
        );
        rep.check_eq(
            infer_predicate_type(rete, active_pid),
            ColType::Bool,
            &format!("{label}: infer_predicate_type(active)"),
        );

        rec_cid
    };

    let cid_plain = check_columnar(&r_untyped, "untyped", rep);
    let cid_typed = check_columnar(&r_typed_ram, "typed_ram", rep);
    let _ = check_columnar(&r_typed_lazy, "typed_lazy", rep);

    let collect_seq_col = |rete: &Rete, cid: u32, filters: &[ColFilter]| -> Vec<(String, i64)> {
        let dict = rete.dictionary();
        let seq_pid = dict.predicate_id("<http://ex/seqVal>").unwrap();
        let mixed_pid = dict.predicate_id("<http://ex/mixedCol>").unwrap();
        let cols = [
            ProjectedCol::Subject,
            ProjectedCol::Predicate {
                pred_id: seq_pid,
                col_type: ColType::Int64,
                required: true,
            },
            ProjectedCol::Predicate {
                pred_id: mixed_pid,
                col_type: ColType::Utf8,
                required: true,
            },
        ];
        let mut rows = Vec::new();
        for batch in scan_class_columns(rete, Some(cid), &cols, filters, None, TextMode::Token) {
            let ColData::Utf8(ref subjs) = batch.columns[0].data else {
                panic!("expected Utf8 subject col");
            };
            let ColData::Int64(ref vals) = batch.columns[1].data else {
                panic!("expected Int64 seqVal col");
            };
            let ColData::Utf8(ref mix_vals) = batch.columns[2].data else {
                panic!("expected Utf8 mixedCol");
            };
            for r in 0..batch.num_rows {
                assert!(batch.columns[1].valid[r] && !mix_vals[r].is_empty());
                rows.push((subjs[r].clone(), vals[r]));
            }
        }
        rows.sort();
        rows
    };

    let seq_pid_plain = r_untyped
        .dictionary()
        .predicate_id("<http://ex/seqVal>")
        .unwrap();
    let seq_pid_typed = r_typed_ram
        .dictionary()
        .predicate_id("<http://ex/seqVal>")
        .unwrap();

    for (fname, op, rhs) in [
        ("eq_b1_min", ColFilterOp::Eq, b1_min),
        ("eq_b1_max", ColFilterOp::Eq, b1_max),
        ("eq_gap_empty", ColFilterOp::Eq, gap_0_1),
        ("lt_b0_max", ColFilterOp::Lt, b0_max),
        ("le_b0_max", ColFilterOp::Le, b0_max),
        ("gt_b1_max", ColFilterOp::Gt, b1_max),
        ("ge_b2_min", ColFilterOp::Ge, b2_min),
    ] {
        let f_plain = [ColFilter::int(seq_pid_plain, op, rhs)];
        let f_typed = [ColFilter::int(seq_pid_typed, op, rhs)];
        let want = collect_seq_col(&r_untyped, cid_plain, &f_plain);
        let got_ram = collect_seq_col(&r_typed_ram, cid_typed, &f_typed);
        let got_lazy = collect_seq_col(&r_typed_lazy, cid_typed, &f_typed);
        rep.check_eq(
            &got_ram,
            &want,
            &format!("columnar ColFilter `{fname}` typed_ram vs untyped"),
        );
        rep.check_eq(
            &got_lazy,
            &want,
            &format!("columnar ColFilter `{fname}` typed_lazy vs untyped"),
        );
    }

    // Also test a 2-bound `ColFilter` (`>= b1_min` AND `<= b1_min + 30`) directly using `TypedVal::Int`:
    let f2_plain = [
        ColFilter {
            pred_id: seq_pid_plain,
            op: ColFilterOp::Ge,
            value: TypedVal::Int(i128::from(b1_min)),
            is_date: false,
        },
        ColFilter {
            pred_id: seq_pid_plain,
            op: ColFilterOp::Le,
            value: TypedVal::Int(i128::from(b1_min + 30)),
            is_date: false,
        },
    ];
    let f2_typed = [
        ColFilter::int(seq_pid_typed, ColFilterOp::Ge, b1_min),
        ColFilter::int(seq_pid_typed, ColFilterOp::Le, b1_min + 30),
    ];
    let want_w = collect_seq_col(&r_untyped, cid_plain, &f2_plain);
    let got_w = collect_seq_col(&r_typed_ram, cid_typed, &f2_typed);
    rep.check_eq(want_w.len(), 4, "columnar 2-bound window count");
    rep.check_eq(&got_w, &want_w, "columnar 2-bound window parity");

    Ok(())
}

/// Case 4: FSST (`DictCodec::Fsst`, 4 KiB micro-chunks) + Derived IRIs (`DeriveOpts`) +
/// Nested RDF 1.2 Triple Terms (`<<( s p o )>>` 3 levels deep, with and without
/// `elide_triple_term_strings`) + Hybrid `u64` IDs (`id_widths != 0` > 5B ObjectIds):
/// Serializes process-wide `write_opts` with `GLOBAL_WRITE_LOCK` + `ProcessWriteGuard`,
/// verifies `verify`, `verify_ranged`, `check_dictionary`, `from_v06` round-trip, and
/// full SPARQL query parity across in-RAM and `extbuild`!
fn case_fsst_derived_triple_terms_and_hybrid_u64(
    ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;

    // -------------------------------------------------------------------------
    // Part A: FSST (4 KiB micro-chunks) + Derived IRIs + 3-Level Nested RDF 1.2 Triple Terms
    // -------------------------------------------------------------------------
    let rdf12_turtle = r#"
        PREFIX ex: <http://ex/>
        PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>

        ex:alice ex:knows ex:bob .
        _:r_lvl1 rdf:reifies <<( ex:alice ex:knows ex:bob )>> ;
                 ex:confidence 0.90 .

        _:r_lvl2 rdf:reifies <<( ex:carol ex:endorses <<( ex:alice ex:knows ex:bob )>> )>> ;
                 ex:confidence 0.95 .

        _:r_lvl3 rdf:reifies <<( ex:dave ex:audits <<( ex:carol ex:endorses <<( ex:alice ex:knows ex:bob )>> )>> )>> ;
                 ex:stamp "verified-3-levels" .

        ex:claim_unasserted ex:asserts <<( ex:outer_u ex:p_u <<( ex:mid_u ex:q_u <<( ex:ghost_s ex:ghost_p "ghost-3rd-level"@en )>> )>> )>> .
    "#;
    let mut quads: Vec<RawQuad> = parse_turtle_surface(rdf12_turtle, QuotedTripleSurface::Rdf12)?
        .into_iter()
        .map(|(s, p, o)| (s, p, o, None))
        .collect();

    // Also add 3-level nested triple terms in subject position (RDF-star / internal token)
    // AND bulk triple terms across sections 0, 1, 2 so Group 4 spans dedicated 4 KiB FSST chunks!
    let lvl1 = "<<<http://ex/alice> <http://ex/knows> <http://ex/bob>>>";
    let lvl2_subj = format!("<<{lvl1} <http://ex/taggedBy> <http://ex/carol>>>");
    let lvl3_subj = format!("<<{lvl2_subj} <http://ex/approvedBy> <http://ex/dave>>>");
    quads.push((
        lvl3_subj,
        "<http://ex/subjDepth>".into(),
        format!("\"3\"^^<{XSD}integer>"),
        None,
    ));

    let n_derived = match ctx.mode {
        RunMode::Fast => 450usize,
        RunMode::Standard => 1_000usize,
        RunMode::Soak => 2_500usize,
    };
    const CITING: &str = "<http://purl.org/spar/cito/hasCitingEntity>";
    const CITED: &str = "<http://purl.org/spar/cito/hasCitedEntity>";
    const BR: &str = "https://w3id.org/oc/meta/br/";
    const CI: &str = "https://w3id.org/oc/index/ci/";

    for i in 0..n_derived {
        let a = format!("0610{:05}", i);
        let b = format!("0620{:05}", (i * 17 + 3) % n_derived);
        // Derived subject-only IRI family: `https://w3id.org/oc/index/ci/{citing}-{cited}`!
        let ci = format!("<{CI}{a}-{b}>");
        quads.push((
            ci.clone(),
            RDF_TYPE.into(),
            "<http://purl.org/spar/cito/Citation>".into(),
            None,
        ));
        quads.push((ci.clone(), CITING.into(), format!("<{BR}{a}>"), None));
        quads.push((ci.clone(), CITED.into(), format!("<{BR}{b}>"), None));

        // Bulk quoted triple terms so Group 4 spans multiple 4 KiB chunks for 0x09 elision!
        let s_ent = format!("<http://ex/item/{i:05}>");
        let o_ent = format!("\"item-payload-{i:05}-fsst-compressible-dictionary-string\"");
        let tt = format!("<<{s_ent} <http://ex/label> {o_ent}>>");
        if i % 3 == 0 {
            // Shared (both subject and object!)
            quads.push((
                tt.clone(),
                "<http://ex/weight>".into(),
                format!("\"{i}\"^^<{XSD}integer>"),
                None,
            ));
            quads.push((s_ent, "<http://ex/about>".into(), tt, None));
        } else if i % 3 == 1 {
            // Subject-only
            quads.push((
                tt,
                "<http://ex/weight>".into(),
                format!("\"{i}\"^^<{XSD}integer>"),
                None,
            ));
        } else {
            // Object-only
            quads.push((s_ent, "<http://ex/about>".into(), tt, None));
        }
    }
    // Include one non-derivable exception IRI under `CI` so exception chunk retention is tested too!
    quads.push((
        format!("<{CI}manual-exception>"),
        CITING.into(),
        format!("<{BR}061000000>"),
        None,
    ));

    let loose_derive = DeriveOpts {
        min_permille: 0,
        min_bytes: 1,
    };

    let (baseline_bytes, fsst08_ram, fsst08_ext, fsst09_elided_ram, fsst09_elided_ext) = {
        let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());

        // 0. Plain `0x08` oracle (no FSST, no derive, no Group 4 string elision)
        let base = {
            let _g = ProcessWriteGuard::new(
                64 * 1024,
                64 * 1024,
                DictCodec::Default,
                false,
                None,
                false,
            );
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            convert_image(
                &v05,
                WriteOpts::default()
                    .with_derive(None)
                    .with_structured_triple_terms(false),
            )?
        };

        // 1. `0x08` FSST 4 KiB micro-chunks + Derived IRIs + Structured Triple Terms (no string elision)
        let (r08, e08) = {
            let _g = ProcessWriteGuard::new(8 * 1024, 4 * 1024, DictCodec::Fsst, true, None, false);
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            let ram = convert_image(
                &v05,
                WriteOpts::default()
                    .with_derive(Some(loose_derive))
                    .with_typed_values(true)
                    .with_elide_triple_term_strings(false),
            )?;

            let tmp = TempDir::new("fsst08-ext");
            let out = tmp.path().join("fsst08.rete");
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
                    derive: Some(loose_derive),
                    ..Default::default()
                },
            )?;
            (ram, std::fs::read(&out)?)
        };

        // 2. `0x09` FSST 4 KiB micro-chunks + Derived IRIs + Elided Group 4 Triple-Term Strings!
        let (r09, e09) = {
            let _g = ProcessWriteGuard::new(8 * 1024, 4 * 1024, DictCodec::Fsst, true, None, true);
            let (v05, _) = assemble_dataset_opts(
                quads.clone(),
                &AssembleOptions {
                    with_pyramid: false,
                    ..AssembleOptions::sectioned()
                },
                |_, _| Vec::new(),
            );
            let ram = convert_image(
                &v05,
                WriteOpts::default()
                    .with_derive(Some(loose_derive))
                    .with_typed_values(true)
                    .with_elide_triple_term_strings(true),
            )?;

            let tmp = TempDir::new("fsst09-ext");
            let out = tmp.path().join("fsst09.rete");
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
                    derive: Some(loose_derive),
                    ..Default::default()
                },
            )?;
            (ram, std::fs::read(&out)?)
        };

        (base, r08, e08, r09, e09)
    };
    rep.matrix_runs += 5;

    let oracle = Rete::open(&baseline_bytes)?;

    for (name, bytes, want_ver, want_elided) in [
        ("fsst08_ram", &fsst08_ram, VERSION, false),
        ("fsst08_ext", &fsst08_ext, VERSION, false),
        ("fsst09_elided_ram", &fsst09_elided_ram, VERSION_09, true),
        ("fsst09_elided_ext", &fsst09_elided_ext, VERSION_09, true),
    ] {
        rep.check(verify(bytes)?, || format!("{name}: verify failed"));
        rep.check(verify_ranged(&SliceReader::new(bytes))?, || {
            format!("{name}: verify_ranged failed")
        });
        let (_, bad_dict) = check_dictionary(&SliceReader::new(bytes))?;
        rep.check(bad_dict.is_empty(), || {
            format!("{name}: check_dictionary problems: {bad_dict:?}")
        });

        let (h, root) = read_front(&SliceReader::new(bytes))?;
        rep.check_eq(h.version, want_ver, &format!("{name}: format version"));
        rep.check_eq(
            h.dict_codec,
            CODEC_FSST_ZSTD,
            &format!("{name}: FSST codec"),
        );
        rep.check(h.flags & F_DERIVED != 0, || {
            format!("{name}: expected F_DERIVED flag set")
        });
        rep.check(root.unit(tag::DERIVED).is_some(), || {
            format!("{name}: expected tag::DERIVED unit present")
        });
        rep.check(h.flags & F_QUOTED != 0, || {
            format!("{name}: expected F_QUOTED flag set")
        });
        rep.check(h.has(P_TRIPLE_TERMS), || {
            format!("{name}: expected P_TRIPLE_TERMS presence bit")
        });

        // `v06::parts::from_v06` -> `v06::write::assemble` round-trip verification!
        let parts = v06::parts::from_v06(&SliceReader::new(bytes))?;
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let _g = ProcessWriteGuard::new(
                8 * 1024,
                4 * 1024,
                DictCodec::Fsst,
                false,
                None,
                want_elided,
            );
            v06::write::assemble(
                &parts,
                &SliceReader::new(bytes),
                &mut cursor,
                WriteOpts::default()
                    .with_derive(None)
                    .with_elide_triple_term_strings(want_elided),
            )?;
        }
        let rt_bytes = cursor.into_inner();
        rep.check(verify(&rt_bytes)?, || {
            format!("{name}: from_v06 -> assemble roundtrip verify")
        });
        rep.check(verify_ranged(&SliceReader::new(&rt_bytes))?, || {
            format!("{name}: from_v06 -> assemble roundtrip verify_ranged")
        });

        let res = Rete::open(bytes)?;
        let lazy = Rete::open_ranged_lazy_with(
            Arc::new(CountingReader::new(BytesReader(Arc::from(
                bytes.as_slice(),
            )))),
            4096,
        )?;
        rep.matrix_runs += 2;

        if want_elided {
            rep.check(
                res.dictionary()
                    .triple_terms()
                    .is_some_and(|tt| tt.root().has_any_elided()),
                || format!("{name}: expected elided Group 4 triple-term chunks"),
            );
        }

        // SPARQL parity suite across 3-level nested RDF 1.2 triple terms, unasserted inner terms,
        // `SUBJECT`/`PREDICATE`/`OBJECT`/`TRIPLE`/`isTRIPLE`, and derived IRIs!
        let queries = [
            // 1. 3-level nested RDF 1.2 object triple term decomposition via SUBJECT/PREDICATE/OBJECT
            "PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
             PREFIX ex: <http://ex/>
             SELECT ?stamp ?s1 ?p1 ?s2 ?p2 ?s3 ?p3 ?o3 WHERE {
                 ?r rdf:reifies ?t1 ; ex:stamp ?stamp .
                 FILTER(isTRIPLE(?t1))
                 BIND(SUBJECT(?t1) AS ?s1)
                 BIND(PREDICATE(?t1) AS ?p1)
                 BIND(OBJECT(?t1) AS ?t2)
                 FILTER(isTRIPLE(?t2))
                 BIND(SUBJECT(?t2) AS ?s2)
                 BIND(PREDICATE(?t2) AS ?p2)
                 BIND(OBJECT(?t2) AS ?t3)
                 FILTER(isTRIPLE(?t3))
                 BIND(SUBJECT(?t3) AS ?s3)
                 BIND(PREDICATE(?t3) AS ?p3)
                 BIND(OBJECT(?t3) AS ?o3)
                 FILTER(TRIPLE(?s3, ?p3, ?o3) = ?t3)
             }",
            // 2. 3-level nested triple term with UNASSERTED inner ghost terms!
            "PREFIX ex: <http://ex/>
             SELECT ?outer ?mid ?inner ?ghostS ?ghostP ?ghostO WHERE {
                 ex:claim_unasserted ex:asserts ?outer .
                 BIND(OBJECT(?outer) AS ?mid)
                 BIND(OBJECT(?mid) AS ?inner)
                 BIND(SUBJECT(?inner) AS ?ghostS)
                 BIND(PREDICATE(?inner) AS ?ghostP)
                 BIND(OBJECT(?inner) AS ?ghostO)
             }",
            // 3. 3-level nested triple term in SUBJECT position!
            "VERSION \"1.1\"
             PREFIX ex: <http://ex/>
             SELECT ?outer ?lvl1Subj ?depth WHERE {
                 ?outer ex:subjDepth ?depth .
                 BIND(SUBJECT(?outer) AS ?mid)
                 BIND(SUBJECT(?mid) AS ?lvl1)
                 BIND(SUBJECT(?lvl1) AS ?lvl1Subj)
             }",
            // 4. SPARQL 1.2 pattern matching `<<( ?who ex:endorses <<( ex:alice ex:knows ex:bob )>> )>>`
            "PREFIX rdf: <http://www.w3.org/1999/02/22-rdf-syntax-ns#>
             PREFIX ex: <http://ex/>
             SELECT ?who ?conf WHERE {
                 ?r rdf:reifies <<( ?who ex:endorses <<( ex:alice ex:knows ex:bob )>> )>> ;
                    ex:confidence ?conf .
             }",
            // 5. Derived IRI lookups: point lookup on derived subject, exception lookup, and string filter!
            "PREFIX cito: <http://purl.org/spar/cito/>
             SELECT ?ci ?cited WHERE {
                 ?ci cito:hasCitingEntity <https://w3id.org/oc/meta/br/061000007> ;
                     cito:hasCitedEntity ?cited .
             }",
            "SELECT ?o WHERE { <https://w3id.org/oc/index/ci/manual-exception> ?p ?o }",
            "PREFIX cito: <http://purl.org/spar/cito/>
             SELECT (COUNT(?ci) AS ?cnt) WHERE { ?ci a cito:Citation }",
        ];

        for q in queries {
            let want = select_sorted_vec(&oracle, q)?;
            rep.check(!want.is_empty(), || {
                format!("query should return non-empty oracle rows: {q}")
            });
            rep.check_eq(
                &select_sorted_vec(&res, q)?,
                &want,
                &format!("{name} resident parity on query: {q}"),
            );
            rep.check_eq(
                &select_sorted_vec(&lazy, q)?,
                &want,
                &format!("{name} lazy parity on query: {q}"),
            );
        }

        // Ordered derived-IRI scan parity!
        let oq = "PREFIX cito: <http://purl.org/spar/cito/>
                  SELECT ?ci WHERE { ?ci a cito:Citation } ORDER BY DESC(?ci) LIMIT 20";
        let want_ord = select_ordered_vec(&oracle, oq)?;
        rep.check_eq(
            &select_ordered_vec(&res, oq)?,
            &want_ord,
            &format!("{name} resident ORDER BY derived IRI"),
        );
        rep.check_eq(
            &select_ordered_vec(&lazy, oq)?,
            &want_ord,
            &format!("{name} lazy ORDER BY derived IRI"),
        );
    }

    rep.check(fsst09_elided_ram.len() < fsst08_ram.len(), || {
        format!(
            "0x09 Group 4 string elision must shrink file size ({} vs {})",
            fsst09_elided_ram.len(),
            fsst08_ram.len()
        )
    });

    // -------------------------------------------------------------------------
    // Part B: Hybrid `u64` Term IDs (`id_widths != 0`, IDs > 5,000,000,000)
    // -------------------------------------------------------------------------
    rep.check_eq(
        id_widths_for([3_000_000_000, 3_000_000_000, 100, 0]).ok(),
        Some(0),
        "per-role IDs <= u32::MAX stay u32 even when total > 2^32",
    );
    let w_hybrid = id_widths_for([100, 5_000_000_050, 10, 0]).expect("valid hybrid widths");
    rep.check_eq(w_hybrid, 0b0000_0100, "hybrid object-u64 id_widths mask");
    rep.check(
        !role_is_u64(w_hybrid, 0) && role_is_u64(w_hybrid, 1) && !role_is_u64(w_hybrid, 2),
        || "role_is_u64 slot decoding".into(),
    );

    // Exhaustively validate all 256 byte-77 `id_widths` masks in `Header06::from_bytes`!
    for mask in 0u8..=u8::MAX {
        let mut hdr = fsst08_ram[..128].to_vec();
        hdr[77] = mask;
        let expect_ok = (mask & 0b1010_1010) == 0;
        rep.check_eq(id_widths_valid(mask), expect_ok, "id_widths_valid");
        rep.check_eq(
            Header06::from_bytes(&hdr).is_ok(),
            expect_ok,
            &format!("Header06 byte-77 mask {mask:#010b}"),
        );
    }

    // Direct `TripleBlock64` + `Tile64` above 2^32 check:
    let mut tb64 = TripleBlock64Builder::new();
    tb64.push((1, 1, 5_000_000_001));
    tb64.push((4_500_000_123, 2, 7_777_777_777));
    let raw_blk = tb64.build();
    let parsed_blk = TripleBlock64::parse(&raw_blk)?;
    rep.check_eq(
        parsed_blk.scan(None, None, None).collect::<Vec<_>>(),
        vec![(1, 1, 5_000_000_001), (4_500_000_123, 2, 7_777_777_777)],
        "TripleBlock64 delta-varint roundtrip > 2^32",
    );
    let t64 = Tile64 {
        min_a: 1,
        max_a: 4_500_000_123,
        syn: (1, 2, 5_000_000_001, 7_777_777_777),
        offset: 0,
        clen: raw_blk.len() as u64,
    };
    rep.check(t64.syn_admits(Some(2), Some(7_777_777_777)), || {
        "Tile64::syn_admits > 2^32".into()
    });

    // Full sparse `v06` hybrid `u64` container (`ObjectId`s at `5_000_000_042` & `5_000_000_043`)!
    let ri = 4u32;
    let high_run = 1_250_000_009u64; // first local = high_run * 4 + 1 = 5_000_000_037
    let sec0 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/alice>".into(), "<http://ex/bob>".into()],
        }],
    );
    let sec1 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/carol>".into()],
        }],
    );
    let sec2 = (
        ri,
        vec![
            SparseChunkSpec {
                first_run: 0,
                terms: vec!["<http://ex/low0>".into(), "<http://ex/low1>".into()],
            },
            SparseChunkSpec {
                first_run: high_run,
                terms: vec![
                    "<http://ex/z_37>".into(),
                    "<http://ex/z_38>".into(),
                    "<http://ex/z_39>".into(),
                    "<http://ex/z_node_5000000042>".into(),
                    "\"literal-at-5000000043\"".into(),
                ],
            },
        ],
    );
    let sec3 = (
        ri,
        vec![SparseChunkSpec {
            first_run: 0,
            terms: vec!["<http://ex/knows>".into(), "<http://ex/tag>".into()],
        }],
    );

    let oid_node = 2 + (high_run * 4 + 4); // 5_000_000_042
    let oid_lit = oid_node + 1; // 5_000_000_043
    let spo_64 = vec![
        (1, 1, 2),
        (1, 2, oid_node),
        (2, 2, oid_node),
        (2, 2, oid_lit),
        (3, 1, 1),
        (3, 2, 3),
    ];

    let hybrid_bytes = {
        let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _g = ProcessWriteGuard::new(64 * 1024, 4 * 1024, DictCodec::Fsst, false, None, false);
        build_hybrid_v06([sec0, sec1, sec2, sec3], &spo_64, PermSet::ALL, 0)?
    };
    rep.matrix_runs += 1;

    rep.check(verify(&hybrid_bytes)?, || "hybrid u64 verify".into());
    rep.check(verify_ranged(&SliceReader::new(&hybrid_bytes))?, || {
        "hybrid u64 verify_ranged".into()
    });
    let (hh, _) = read_front(&SliceReader::new(&hybrid_bytes))?;
    rep.check_eq(hh.id_widths, 0b0000_0100, "hybrid u64 header byte 77");
    rep.check(!hh.has(P_SHAPES), || "hybrid u64 plain presence".into());

    let (_, h_problems) = check_dictionary(&SliceReader::new(&hybrid_bytes))?;
    rep.check(h_problems.is_empty(), || {
        format!("hybrid u64 check_dictionary: {h_problems:?}")
    });

    // Verify `from_v06` -> `assemble` round-trip preserves `id_widths != 0`!
    let h_parts = v06::parts::from_v06(&SliceReader::new(&hybrid_bytes))?;
    let mut h_rt = std::io::Cursor::new(Vec::new());
    v06::write::assemble(
        &h_parts,
        &SliceReader::new(&hybrid_bytes),
        &mut h_rt,
        WriteOpts::default().with_derive(None),
    )?;
    let h_rt_bytes = h_rt.into_inner();
    rep.check(verify(&h_rt_bytes)?, || {
        "hybrid u64 from_v06 roundtrip verify".into()
    });

    for (h_mode, h_rete) in [
        ("resident", Rete::open(&hybrid_bytes)?),
        (
            "lazy",
            Rete::open_ranged_lazy_with(
                Arc::new(CountingReader::new(BytesReader(Arc::from(
                    hybrid_bytes.as_slice(),
                )))),
                4096,
            )?,
        ),
    ] {
        rep.matrix_runs += 1;
        let q_high_join = "SELECT ?who ?lit WHERE {
            ?who <http://ex/tag> <http://ex/z_node_5000000042> ;
                 <http://ex/tag> ?lit .
            FILTER(isLITERAL(?lit))
        }";
        let rows = select_sorted_vec(&h_rete, q_high_join)?;
        rep.check_eq(
            rows,
            vec![vec![
                ("who".into(), "<http://ex/bob>".into()),
                ("lit".into(), "\"literal-at-5000000043\"".into()),
            ]],
            &format!("hybrid u64 >5B ObjectId BGP join ({h_mode})"),
        );

        let q_path = "SELECT ?end ?lit WHERE {
            <http://ex/carol> <http://ex/knows>+ ?end .
            ?end <http://ex/tag> ?lit .
            FILTER(isLITERAL(?lit))
        }";
        let path_rows = select_sorted_vec(&h_rete, q_path)?;
        rep.check_eq(
            path_rows,
            vec![vec![
                ("end".into(), "<http://ex/bob>".into()),
                ("lit".into(), "\"literal-at-5000000043\"".into()),
            ]],
            &format!("hybrid u64 transitive property path + >5B literal ({h_mode})"),
        );
    }

    Ok(())
}

/// Pure-Rust RFC 5869 HKDF-SHA256 helper used to verify `rete-seal-v1` (`RSL1`)
/// known-answer key derivation (`kid`, `salt_key`, `item_key`) and segment framing.
fn hkdf_sha256_32(ikm: &[u8], salt: &[u8], info: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let hmac = |key: &[u8], msg: &[u8]| -> [u8; 32] {
        let mut k = [0u8; 64];
        if key.len() > 64 {
            k[..32].copy_from_slice(&Sha256::digest(key));
        } else {
            k[..key.len()].copy_from_slice(key);
        }
        let mut ipad = [0x36u8; 64];
        let mut opad = [0x5Cu8; 64];
        for i in 0..64 {
            ipad[i] ^= k[i];
            opad[i] ^= k[i];
        }
        let mut inner = Sha256::new();
        inner.update(ipad);
        inner.update(msg);
        let inner_out = inner.finalize();
        let mut outer = Sha256::new();
        outer.update(opad);
        outer.update(inner_out);
        let mut res = [0u8; 32];
        res.copy_from_slice(&outer.finalize());
        res
    };
    let prk = hmac(salt, ikm);
    let mut t1_in = Vec::with_capacity(info.len() + 1);
    t1_in.extend_from_slice(info);
    t1_in.push(0x01);
    hmac(&prk, &t1_in)
}

fn hex_decode_vec(h: &str) -> Vec<u8> {
    (0..h.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&h[i..i + 2], 16).expect("valid hex"))
        .collect()
}

fn hex_encode_slice(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

/// Verifies `rete-seal-v1` (`RSL1` AES-256-GCM 64 KiB segmented sealed values)
/// key-derivation & wire-envelope known-answer vectors (`kid`, `K_salt`,
/// `BLAKE3-keyed` deterministic `item_salt`, per-offset `item_key`, 32-byte
/// `RSL1` header layout, and 64 KiB AEAD segment sizing).
fn case_seal_v1_known_answer_vectors(rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;
    let master_key: [u8; 32] =
        hex_decode_vec("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f")
            .try_into()
            .unwrap();

    let kid_full = hkdf_sha256_32(&master_key, b"rete/seal/v1", b"kid");
    rep.check_eq(
        hex_encode_slice(&kid_full[..8]),
        "ce18e670ff7d3cb4".to_string(),
        "seal-v1 HKDF-SHA256 kid[..8]",
    );

    let salt_key = hkdf_sha256_32(&master_key, b"rete/seal/v1", b"item-salt");
    rep.check_eq(
        hex_encode_slice(&salt_key),
        "775fe0ff17395a26fbb06ece1b4e989f9ccfaf5cfd890304eef54c2c0ce8efa9".to_string(),
        "seal-v1 HKDF-SHA256 salt_key",
    );

    struct SealVector<'a> {
        name: &'a str,
        pt: Vec<u8>,
        slot: u8,
        rel: u64,
        want_salt: &'a str,
        want_key: &'a str,
        want_len: usize,
        opt_stored: Option<&'a str>,
    }

    let pattern_bytes =
        |n: usize| -> Vec<u8> { (0..n).map(|i| ((i * 7 + 3) % 256) as u8).collect() };
    let vectors = vec![
        SealVector {
            name: "small",
            pt: hex_decode_vec("7365616c65642076616c75653a2068656c6c6f"),
            slot: 0,
            rel: 1234,
            want_salt: "afc65d0234d4e2e88d27e5abd3e1c52f",
            want_key: "275a1705e3254ea513d8cc329f5601ec14869715fc18ca3a9bbee0e8a343e18f",
            want_len: 67,
            opt_stored: Some("52534c31010010001300000000000000afc65d0234d4e2e88d27e5abd3e1c52f4ea61e94346ce7e182cb4cc6452d42b3de03456a4045db6d120f11b2bb3e54bbcf8894"),
        },
        SealVector {
            name: "two-segments",
            pt: pattern_bytes(65636),
            slot: 0,
            rel: 987654,
            want_salt: "dab5a8b29da31ed1594a12b298f7b016",
            want_key: "d3239986c441e4a7c000652834f1ded8fc37903bbd02a571a20ca5c1d5b33f4a",
            want_len: 65700,
            opt_stored: None,
        },
        SealVector {
            name: "one-full-segment",
            pt: pattern_bytes(65536),
            slot: 0,
            rel: 0,
            want_salt: "77b02d7805eb0d3c7ff657c4b3bc0a9a",
            want_key: "e5a57d460e99cba8db0ce235c778f8d48fdb3b3dddf157943c2e9a5f9e066ebc",
            want_len: 65584,
            opt_stored: None,
        },
        SealVector {
            name: "empty",
            pt: Vec::new(),
            slot: 0,
            rel: 77,
            want_salt: "5dda4bae8cda729999839721bf9487c6",
            want_key: "c8bb8bc22fb0b0ff8935b3d208ee3a4c8ecedaa79d4959ad725f6d10f8a3dbaf",
            want_len: 48,
            opt_stored: Some("52534c310100100000000000000000005dda4bae8cda729999839721bf9487c6df0ef8bfbdb539802351965c6e3a4890"),
        },
    ];

    for v in vectors {
        let name = v.name;
        let pt = v.pt;
        let slot = v.slot;
        let rel = v.rel;
        let want_salt = v.want_salt;
        let want_key = v.want_key;
        let want_len = v.want_len;
        let opt_stored = v.opt_stored;
        let item_salt_full = blake3::keyed_hash(&salt_key, &pt);
        let item_salt = &item_salt_full.as_bytes()[..16];
        rep.check_eq(
            hex_encode_slice(item_salt),
            want_salt.to_string(),
            &format!("seal-v1 `{name}` BLAKE3-keyed item_salt"),
        );

        let mut info = Vec::with_capacity(17 + 1 + 8);
        info.extend_from_slice(b"rete/seal/v1 item");
        info.push(slot);
        info.extend_from_slice(&rel.to_le_bytes());
        let item_key = hkdf_sha256_32(&master_key, item_salt, &info);
        rep.check_eq(
            hex_encode_slice(&item_key),
            want_key.to_string(),
            &format!("seal-v1 `{name}` HKDF-SHA256 item_key"),
        );

        let n_segments = if pt.is_empty() {
            1
        } else {
            pt.len().div_ceil(65_536)
        };
        let calc_len = 32 + pt.len() + n_segments * 16;
        rep.check_eq(
            calc_len,
            want_len,
            &format!("seal-v1 `{name}` RSL1 segmented ciphertext length"),
        );

        if let Some(stored_hex) = opt_stored {
            let stored = hex_decode_vec(stored_hex);
            rep.check_eq(
                &stored[0..4],
                b"RSL1".as_slice(),
                &format!("seal-v1 `{name}` magic"),
            );
            rep.check_eq(stored[4], 1u8, &format!("seal-v1 `{name}` version"));
            rep.check_eq(stored[5], 0u8, &format!("seal-v1 `{name}` flags"));
            rep.check_eq(stored[6], 16u8, &format!("seal-v1 `{name}` segment_log2"));
            rep.check_eq(stored[7], slot, &format!("seal-v1 `{name}` slot"));
            let hdr_pt_len = u64::from_le_bytes(stored[8..16].try_into().unwrap());
            rep.check_eq(
                hdr_pt_len,
                pt.len() as u64,
                &format!("seal-v1 `{name}` header plaintext_len"),
            );
            rep.check_eq(
                &stored[16..32],
                item_salt,
                &format!("seal-v1 `{name}` header item_salt"),
            );
        }
    }
    Ok(())
}

/// Live end-to-end torture coverage for `#639` (`rete_core::seal` — sealed
/// `xsd:base64Binary` values & `--blobs-dir` `ns#file` attachments across in-RAM
/// and `extbuild`, `0x08` and `0x09` `--subject-layout shape` / `--typed-values` /
/// `FSST`) and `#640` (`rete_core::age` — range-read encrypted `.rete.age`
/// streams with X25519 and scrypt passphrase recipients over `0x08` and `0x09`
/// all-features multimodal images).
fn case_live_sealed_values_and_age_encrypted_files(
    ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;
    let tmp = TempDir::new("live-seal-age");
    let assets_dir = tmp.path().join("vault_assets");
    std::fs::create_dir_all(&assets_dir)?;

    // -------------------------------------------------------------------------
    // Part 1: #639 Live Sealed Values (`SealKey`) + `--blobs-dir` across
    // in-RAM & `extbuild`, and across `0x08` & `0x09` (`shape` + `P_VALUES` + `FSST`)
    // -------------------------------------------------------------------------
    let seal_key = SealKey::from_bytes([0x42; 32]);
    // The build options take a plan since sealed predicates (#644): one key, slot 0.
    let seal_plan = seal::SealPlan::single(seal_key);
    let wrong_key = SealKey::from_bytes([0x99; 32]);

    let marker_alpha = b"RETE_SECRET_B64_PAYLOAD_ALPHA_DO_NOT_LEAK_PLAINTEXT!";
    let marker_beta = b"RETE_SECRET_PNG_PAYLOAD_BETA_CONFIDENTIAL_IMAGE_BYTES!";
    let marker_gamma = b"RETE_SECRET_MULTISEG_GAMMA_ACROSS_64KIB_BOUNDARY_MARKER!";
    let marker_delta = b"RETE_SECRET_BLOBS_DIR_FILE_DELTA_STORED_PDF_PAYLOAD!";

    let mut payload_empty: Vec<u8> = Vec::new();
    let _ = &mut payload_empty;

    let mut payload_alpha = marker_alpha.to_vec();
    payload_alpha.extend_from_slice(&[0xA5; 64]);

    let mut payload_beta = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    payload_beta.extend_from_slice(marker_beta);
    for i in 0..1024usize {
        payload_beta.push(((i * 29 + 7) & 0xFF) as u8);
    }

    // > 65,536 bytes so `RSL1` splits into 2 AES-256-GCM segments!
    let mut payload_gamma = Vec::with_capacity(70_000);
    payload_gamma.extend_from_slice(marker_gamma);
    while payload_gamma.len() < 70_000 {
        let idx = payload_gamma.len();
        payload_gamma.push(((idx * 17 + 3) & 0xFF) as u8);
    }
    payload_gamma[65_530..65_530 + marker_gamma.len()].copy_from_slice(marker_gamma);

    // External `--blobs-dir` PDF file (`ns#file`), which `--seal-key` must also seal!
    let mut payload_delta = b"%PDF-1.7\n".to_vec();
    payload_delta.extend_from_slice(marker_delta);
    for i in 0..4096usize {
        payload_delta.push(((i * 41 + 13) & 0xFF) as u8);
    }
    std::fs::write(assets_dir.join("classified.pdf"), &payload_delta)?;

    let to_b64_lit = |raw: &[u8]| -> String {
        let mut s = String::with_capacity(raw.len() * 4 / 3 + 64);
        s.push('"');
        b64_encode_into(raw, &mut s);
        s.push_str(&format!("\"^^<{XSD_BASE64}>"));
        s
    };

    let expected_sealed: Vec<(&str, Vec<u8>, &str)> = vec![
        (
            "<http://ex/vault/item0>",
            Vec::new(),
            "application/octet-stream",
        ),
        (
            "<http://ex/vault/item1>",
            payload_alpha.clone(),
            "application/octet-stream",
        ),
        ("<http://ex/vault/item2>", payload_beta.clone(), "image/png"),
        (
            "<http://ex/vault/item3>",
            payload_gamma.clone(),
            "application/octet-stream",
        ),
        (
            "<http://ex/vault/item4>",
            payload_delta.clone(),
            "application/pdf",
        ),
    ];

    let mut seal_quads: Vec<RawQuad> = Vec::new();
    for (idx, (subj, raw, _mime)) in expected_sealed.iter().enumerate() {
        let obj_tok = if idx == 4 {
            format!("\"classified.pdf\"^^<{FILE_DT}>")
        } else {
            to_b64_lit(raw)
        };
        seal_quads.push((
            (*subj).to_string(),
            RDF_TYPE.to_string(),
            "<http://ex/VaultRecord>".to_string(),
            None,
        ));
        seal_quads.push((
            (*subj).to_string(),
            "<http://ex/payload>".to_string(),
            obj_tok,
            None,
        ));
        seal_quads.push((
            (*subj).to_string(),
            "<http://ex/clearance>".to_string(),
            format!("\"{}\"^^<{XSD}integer>", (idx as i64 + 1) * 10),
            None,
        ));
        seal_quads.push((
            (*subj).to_string(),
            "<http://ex/codename>".to_string(),
            format!("\"vault-record-{idx:02}-telemetry\""),
            None,
        ));
    }
    // Add extra structured subjects so `0x09` ShapeOrder + FSST + P_VALUES form multi-row shapes.
    let extra_n = match ctx.mode {
        RunMode::Fast => 30usize,
        RunMode::Standard | RunMode::Soak => 80usize,
    };
    for i in 0..extra_n {
        let s = format!("<http://ex/public/{i:04}>");
        seal_quads.push((
            s.clone(),
            RDF_TYPE.to_string(),
            "<http://ex/PublicRecord>".to_string(),
            None,
        ));
        seal_quads.push((
            s.clone(),
            "<http://ex/clearance>".to_string(),
            format!("\"{}\"^^<{XSD}integer>", (i % 5) + 1),
            None,
        ));
        seal_quads.push((
            s,
            "<http://ex/codename>".to_string(),
            format!("\"public-record-{i:04}-shared-prefix\""),
            None,
        ));
    }

    let b64_alpha_sub = {
        let mut b = String::new();
        b64_encode_into(marker_alpha, &mut b);
        b.into_bytes()
    };

    for (arch_label, is_09) in [("0x08-plain", false), ("0x09-shape-typed-fsst", true)] {
        let shape_opts = is_09.then(|| ShapeOpts::default().with_omit_spo(true));
        let perms = if is_09 {
            PermSet::POS_OSP
        } else {
            PermSet::ALL
        };
        let dict_codec = if is_09 {
            DictCodec::Fsst
        } else {
            DictCodec::Default
        };
        let dict_chunk = if is_09 { 4 * 1024 } else { 64 * 1024 };

        let (ram_bytes, ext_bytes) = {
            let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let _g =
                ProcessWriteGuard::new(16 * 1024, dict_chunk, dict_codec, is_09, shape_opts, false);

            let aopts = AssembleOptions {
                with_pyramid: false,
                perms,
                graph_layout: GraphLayout::Quad,
                blobs: Some(16 * 1024),
                blobs_dir: Some(&assets_dir),
                seal: Some(&seal_plan),
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(seal_quads.clone(), &aopts, |_, _| Vec::<u8>::new())?;
            let ram = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(Some(DeriveOpts::default()))
                    .with_shapes(shape_opts)
                    .with_typed_values(is_09),
            )?;

            let ext_path = tmp.path().join(format!("sealed-{arch_label}.rete"));
            let ext_spill = tmp.path().join(format!("spill-{arch_label}"));
            std::fs::create_dir_all(&ext_spill)?;
            build_external(
                |visit| {
                    for q in seal_quads.iter().cloned() {
                        visit(q)?;
                    }
                    Ok(())
                },
                &ext_path,
                ExternalBuildOptions {
                    memory_budget: 64 << 20,
                    tmp_dir: Some(ext_spill),
                    perms,
                    schema: true,
                    graphs: GraphLayout::Quad,
                    derive: Some(DeriveOpts::default()),
                    blobs: Some(16 * 1024),
                    blobs_dir: Some(assets_dir.clone()),
                    seal: Some(seal_plan.clone()),
                    ..Default::default()
                },
            )?;
            let ext = std::fs::read(&ext_path)?;
            (ram, ext)
        };
        rep.matrix_runs += 2;

        // Deterministic byte-for-byte parity between in-RAM and extbuild!
        rep.check_eq(
            ram_bytes.len(),
            ext_bytes.len(),
            &format!("{arch_label}: sealed in-RAM vs extbuild byte length"),
        );
        rep.check(ram_bytes == ext_bytes, || {
            format!("{arch_label}: sealed in-RAM and extbuild outputs must be byte-identical")
        });

        for (build_kind, img) in [("ram", &ram_bytes), ("ext", &ext_bytes)] {
            let tag_ctx = format!("{arch_label}/{build_kind}");
            rep.check(verify(img)?, || format!("{tag_ctx}: verify failed"));
            rep.check(verify_ranged(&SliceReader::new(img))?, || {
                format!("{tag_ctx}: verify_ranged failed")
            });

            let (h, root) = read_front(&SliceReader::new(img))?;
            rep.check_eq(
                h.version,
                if is_09 { VERSION_09 } else { VERSION },
                &format!("{tag_ctx}: header version"),
            );
            rep.check(
                (h.flags & F_FEATURES) != 0 && (h.flags & F_BLOBS) != 0,
                || format!("{tag_ctx}: F_FEATURES and F_BLOBS must both be set"),
            );
            rep.check_eq(
                root.features()?,
                vec!["seal-v1".to_string()],
                &format!("{tag_ctx}: root features list"),
            );
            rep.check(root.section(kind::SEAL).is_some(), || {
                format!("{tag_ctx}: missing kind::SEAL front section")
            });
            if is_09 {
                // Coexistence of `0x09` `P_SHAPES` + `P_VALUES` + `FSST` with `#639` `F_FEATURES`!
                rep.check(h.has(P_SHAPES) && h.has(P_VALUES), || {
                    format!("{tag_ctx}: expected P_SHAPES and P_VALUES alongside F_FEATURES")
                });
                rep.check_eq(
                    h.dict_codec,
                    CODEC_FSST_ZSTD,
                    &format!("{tag_ctx}: FSST dict codec"),
                );
                rep.check(
                    root.unit(tag::FEATURES).is_some()
                        && root.unit(tag::VALUES).is_some()
                        && root.unit(tag::SHAPES).is_some(),
                    || format!("{tag_ctx}: tag::FEATURES (9), tag::VALUES (10), tag::SHAPES (15) coexist"),
                );
            }

            // Zero-plaintext search across the entire raw `.rete` file!
            for (m_name, needle) in [
                ("raw_alpha", &marker_alpha[..]),
                ("raw_beta", &marker_beta[..]),
                ("raw_gamma", &marker_gamma[..]),
                ("raw_delta", &marker_delta[..]),
                ("b64_alpha", &b64_alpha_sub[..16]),
                ("pdf_magic", b"%PDF-1.7\n"),
            ] {
                rep.check(!img.windows(needle.len()).any(|w| w == needle), || {
                    format!("{tag_ctx}: leaked plaintext marker `{m_name}` in raw .rete bytes!")
                });
            }

            // (A) Open WITHOUT key:
            let unkeyed = Rete::open_ranged_lazy(BytesReader(Arc::from(img.as_slice())))?;
            rep.check_eq(
                unkeyed.seal_slots().len(),
                1,
                &format!("{tag_ctx}: 1 seal slot"),
            );
            rep.check_eq(
                unkeyed.seal_slots()[0].kid.as_str(),
                seal_key.kid_hex().as_str(),
                &format!("{tag_ctx}: slot 0 kid"),
            );

            // Non-sealed triples (including ShapeOrder star + P_VALUES numeric filter) query normally!
            let pub_rows = select_sorted_vec(
                &unkeyed,
                "SELECT ?s ?c ?n WHERE {
                    ?s a <http://ex/PublicRecord> ;
                       <http://ex/clearance> ?c ;
                       <http://ex/codename> ?n .
                    FILTER(?c >= 4)
                 }",
            )?;
            rep.check(!pub_rows.is_empty(), || {
                format!("{tag_ctx}: unkeyed public query returned empty")
            });

            // Sealed items without key: `fn:isSealed` = true, `fn:blobSize`, `fn:blobType`, `fn:blobRef` work,
            // and `?o` stays `"0:<rel>:<len>:<mime>"^^<https://w3id.org/rete/ns#sealed>`.
            let meta_q = format!(
                "SELECT ?s ?o
                        (<{FN_IS_SEALED}>(?o) AS ?sealed)
                        (<{FN_SIZE}>(?o) AS ?sz)
                        (<{FN_TYPE}>(?o) AS ?mime)
                        (<{FN_REF}>(?o) AS ?bref)
                 WHERE {{ ?s <http://ex/payload> ?o }}
                 ORDER BY ?s"
            );
            let unkeyed_rows = select_ordered_vec(&unkeyed, &meta_q)?;
            rep.check_eq(
                unkeyed_rows.len(),
                expected_sealed.len(),
                &format!("{tag_ctx}: unkeyed sealed row count"),
            );
            let unkeyed_store = unkeyed
                .dictionary()
                .blobs()
                .expect("sealed file carries BlobStore");
            let mut parsed_sealed_refs = Vec::new();
            for (row, (want_s, want_raw, want_mime)) in
                unkeyed_rows.iter().zip(expected_sealed.iter())
            {
                let map: BTreeMap<&str, &str> =
                    row.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                rep.check_eq(map["s"], *want_s, &format!("{tag_ctx}: unkeyed subject"));
                rep.check_eq(
                    map["sealed"],
                    &format!("\"true\"^^<{XSD}boolean>"),
                    &format!("{tag_ctx}: unkeyed fn:isSealed"),
                );
                rep.check_eq(
                    map["sz"],
                    &format!("\"{}\"^^<{XSD}integer>", want_raw.len()),
                    &format!("{tag_ctx}: unkeyed fn:blobSize"),
                );
                rep.check_eq(
                    map["mime"],
                    &format!("\"{want_mime}\""),
                    &format!("{tag_ctx}: unkeyed fn:blobType"),
                );
                rep.check(map["bref"].contains("seal=rsl1&slot=0&rel="), || {
                    format!("{tag_ctx}: expected seal=rsl1 blobRef, got {}", map["bref"])
                });
                let sr = SealedRef::parse_token(map["o"]).ok_or_else(|| {
                    anyhow::anyhow!("{tag_ctx}: expected rete:sealed token, got {}", map["o"])
                })?;
                rep.check(map["o"].ends_with(&format!("\"^^<{SEALED_DT}>")), || {
                    format!("{tag_ctx}: unexpected unkeyed token {}", map["o"])
                });
                rep.check(unkeyed_store.open_sealed(&sr).is_none(), || {
                    format!("{tag_ctx}: unkeyed BlobStore::open_sealed must return None")
                });
                parsed_sealed_refs.push(sr);
            }

            // Non-sealed literal answers `fn:isSealed` = false.
            let non_sealed_chk = select_ordered_vec(
                &unkeyed,
                &format!(
                    "SELECT (<{FN_IS_SEALED}>(?n) AS ?flag) WHERE {{
                        <http://ex/vault/item1> <http://ex/codename> ?n
                     }}"
                ),
            )?;
            rep.check_eq(
                non_sealed_chk[0][0].1.clone(),
                format!("\"false\"^^<{XSD}boolean>"),
                &format!("{tag_ctx}: fn:isSealed on plain literal"),
            );

            // (B) Wrong SealKey is rejected cleanly by key ID!
            let wrong_err = unkeyed
                .set_seal_keys(&[wrong_key])
                .expect_err("wrong SealKey must fail slot matching")
                .to_string();
            rep.check(wrong_err.contains(&wrong_key.kid_hex()), || {
                format!("{tag_ctx}: wrong key error should name kid: {wrong_err}")
            });

            // (C) Open WITH correct SealKey: transparent base64 expansion + bit-for-bit BlobStore reads!
            let keyed = Rete::open_ranged_lazy(BytesReader(Arc::from(img.as_slice())))?;
            keyed
                .set_seal_keys(&[seal_key])
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            let vcheck = keyed.verify_sealed();
            rep.check(
                vcheck.failed.is_empty() && vcheck.opened == expected_sealed.len() as u64,
                || {
                    format!(
                        "{tag_ctx}: verify_sealed opened={} failed={:?}",
                        vcheck.opened, vcheck.failed
                    )
                },
            );

            let keyed_rows = select_ordered_vec(
                &keyed,
                &format!(
                    "SELECT ?s ?o (DATATYPE(?o) AS ?dt) (<{FN_IS_SEALED}>(?o) AS ?sealed)
                     WHERE {{ ?s <http://ex/payload> ?o }}
                     ORDER BY ?s"
                ),
            )?;
            let keyed_store = keyed.dictionary().blobs().expect("BlobStore");
            for ((row, (want_s, want_raw, _)), sr) in keyed_rows
                .iter()
                .zip(expected_sealed.iter())
                .zip(parsed_sealed_refs.iter())
            {
                let map: BTreeMap<&str, &str> =
                    row.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                rep.check_eq(map["s"], *want_s, &format!("{tag_ctx}: keyed subject"));
                rep.check_eq(
                    map["o"],
                    to_b64_lit(want_raw).as_str(),
                    &format!("{tag_ctx}: keyed SELECT ?o transparent expansion"),
                );
                rep.check_eq(
                    map["dt"],
                    &format!("<{XSD_BASE64}>"),
                    &format!("{tag_ctx}: keyed DATATYPE(?o)"),
                );
                // Per SPEC §5.5, `fn:isSealed(?o)` remains true even when the key is installed.
                rep.check_eq(
                    map["sealed"],
                    &format!("\"true\"^^<{XSD}boolean>"),
                    &format!("{tag_ctx}: keyed fn:isSealed stays true per SPEC 5.5"),
                );
                let direct_bytes = keyed_store
                    .open_sealed(sr)
                    .expect("key installed")
                    .map_err(|e| anyhow::anyhow!("{tag_ctx}: open_sealed failed: {e}"))?;
                rep.check(direct_bytes == *want_raw, || {
                    format!("{tag_ctx}: BlobStore::open_sealed bit-for-bit mismatch")
                });
            }

            // (D) 1-bit corrupted AEAD segment tag in `BLOB_DATA`: never panics, never yields forged plaintext!
            let blob_sec = root
                .section(kind::BLOB_DATA)
                .expect("BLOB_DATA section")
                .abs(&h)?;
            let mut corrupted = img.clone();
            // Flip the final bit of the last item's GCM authentication tag.
            let flip_at = (blob_sec.offset + blob_sec.len - 1) as usize;
            corrupted[flip_at] ^= 0x01;

            let bad_rete =
                Rete::open_ranged_lazy(BytesReader(Arc::from(corrupted.into_boxed_slice())))?;
            bad_rete
                .set_seal_keys(&[seal_key])
                .map_err(|e| anyhow::anyhow!("{e}"))?;
            let bad_check = bad_rete.verify_sealed();
            rep.check(!bad_check.failed.is_empty(), || {
                format!("{tag_ctx}: 1-bit AEAD tag flip must fail verify_sealed")
            });
            let last_sr = parsed_sealed_refs.last().unwrap();
            let direct_bad = bad_rete
                .dictionary()
                .blobs()
                .unwrap()
                .open_sealed(last_sr)
                .expect("key installed");
            rep.check(direct_bad.is_err(), || {
                format!("{tag_ctx}: 1-bit AEAD tag flip must fail open_sealed")
            });
            let bad_rows = select_ordered_vec(
                &bad_rete,
                "SELECT ?s ?o WHERE { ?s <http://ex/payload> ?o } ORDER BY ?s",
            )?;
            let last_tok = &bad_rows.last().unwrap()[1].1;
            rep.check(last_tok.ends_with(&format!("\"^^<{SEALED_DT}>")), || {
                format!("{tag_ctx}: corrupted item must not emit forged plaintext, got {last_tok}")
            });
            let noted = bad_rete.dictionary().blobs().unwrap().take_error();
            rep.check(
                noted.as_deref().is_some_and(|e| e.contains("sealed item")),
                || format!("{tag_ctx}: expected recorded seal error, got {noted:?}"),
            );
            let _ = seal::take_open_error();
        }
    }

    // -------------------------------------------------------------------------
    // Part 2: #640 Encrypted `.rete.age` Range-Read Files (`AgeReader`) over
    // `0x08` and `0x09` All-Features Multimodal Images (X25519 + scrypt)
    // -------------------------------------------------------------------------
    let cold_dir = tmp.path().join("age_cold_blobs");
    std::fs::create_dir_all(&cold_dir)?;
    // Write an 820 KiB cold binary asset into `BLOB_DATA` so the `.rete` image
    // spans ~14-16 `64 KiB` age STREAM chunks, letting us prove lazy selective
    // queries fetch only a small fraction of the ciphertext chunks!
    let mut cold_blob = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
    for i in 0..(820 * 1024) {
        cold_blob.push(((i * 59 + 19) & 0xFF) as u8);
    }
    std::fs::write(cold_dir.join("cold_archive.png"), &cold_blob)?;

    let wkt_dt = "http://www.opengis.net/ont/geosparql#wktLiteral";
    let vec_dt = "https://w3id.org/rete/ns#vector";
    let make_vec8 = |cluster: usize, idx: usize| -> Vec<f32> {
        let mut v = vec![0.03f32; 8];
        v[cluster % 8] = 1.0;
        v[(cluster + 3) % 8] = 0.20 + ((idx % 5) as f32) * 0.02;
        let norm: f32 = v.iter().map(|x| x * x).sum::<f32>().sqrt();
        for x in &mut v {
            *x /= norm;
        }
        v
    };
    let fmt_vec = |v: &[f32]| -> String {
        let inner: Vec<String> = v.iter().map(|x| format!("{x:.6}")).collect();
        format!("[{}]", inner.join(","))
    };
    let query_vec = make_vec8(2, 0);
    let query_vec_json = fmt_vec(&query_vec);

    let n_stations = match ctx.mode {
        RunMode::Fast => 80usize,
        RunMode::Standard | RunMode::Soak => 160usize,
    };
    let mut mm_quads: Vec<RawQuad> = Vec::new();
    mm_quads.push((
        "<http://ex/archive/cold0>".into(),
        "<http://ex/coldAsset>".into(),
        format!("\"cold_archive.png\"^^<{FILE_DT}>"),
        None,
    ));
    for i in 0..n_stations {
        let s = format!("<http://ex/sensor/{i:04}>");
        mm_quads.push((
            s.clone(),
            RDF_TYPE.into(),
            "<http://ex/SensorNode>".into(),
            None,
        ));
        mm_quads.push((
            s.clone(),
            "<http://ex/temperature>".into(),
            format!("\"{}\"^^<{XSD}integer>", (i as i64) * 3 - 40),
            None,
        ));
        let text = if i % 19 == 0 {
            format!("\"quantum cryogenic gravimeter anomaly station {i:04}\"")
        } else {
            format!("\"standard meteorological barometer telemetry {i:04}\"")
        };
        mm_quads.push((
            s.clone(),
            "<http://schema.org/description>".into(),
            text,
            None,
        ));

        // First 8 stations inside Madrid `[ -3.75..-3.65, 40.38..40.48 ]`, rest far away.
        let (lon, lat) = if i < 8 {
            (-3.72 + (i as f64) * 0.005, 40.40 + (i as f64) * 0.005)
        } else {
            (10.0 + (i as f64) * 0.6, -25.0 + ((i % 30) as f64) * 1.2)
        };
        mm_quads.push((
            s.clone(),
            "<http://www.opengis.net/ont/geosparql#asWKT>".into(),
            format!("\"POINT({lon:.5} {lat:.5})\"^^<{wkt_dt}>"),
            None,
        ));

        let emb = if i == 17 {
            query_vec.clone()
        } else {
            make_vec8(i % 8, i)
        };
        mm_quads.push((
            s.clone(),
            "<http://ex/embedding>".into(),
            format!("\"{}\"^^<{vec_dt}>", fmt_vec(&emb)),
            None,
        ));

        if i % 20 == 0 {
            let qt = format!("<<{s} <http://ex/calibratedBy> <http://ex/lab/{i:04}>>>");
            mm_quads.push((
                format!("<http://ex/cert/{i:04}>"),
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>".into(),
                qt,
                None,
            ));
        }
    }

    let sk_str = age::encode_secret(&[0x33; 32]).map_err(|e| anyhow::anyhow!("{e}"))?;
    let rcpt_str = age::recipient_of_secret(&sk_str).map_err(|e| anyhow::anyhow!("{e}"))?;
    let rcpt_pk = age::parse_recipient(&rcpt_str).map_err(|e| anyhow::anyhow!("{e}"))?;
    let wrong_sk_str = age::encode_secret(&[0x77; 32]).map_err(|e| anyhow::anyhow!("{e}"))?;

    let mut x25519_ids = Identities::new();
    x25519_ids
        .add_secret_key(&sk_str)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    let mut wrong_x25519_ids = Identities::new();
    wrong_x25519_ids
        .add_secret_key(&wrong_sk_str)
        .map_err(|e| anyhow::anyhow!("{e}"))?;

    let mut rng = Rng64::new(ctx.seed ^ 0xA6E0_0640_0639_BEEF);
    let vec_opts = VectorIndexOptions {
        metric: VectorMetric::Cosine,
        quant: VectorQuant::Sq8,
        predicates: vec!["http://ex/embedding".to_string()],
    };
    let text_scope = TextIndexScope::default();

    for (age_arch, is_09) in [("0x08-all-features", false), ("0x09-all-features", true)] {
        let shape_opts = is_09.then(|| ShapeOpts::default().with_omit_spo(true));
        let perms = if is_09 {
            PermSet::POS_OSP
        } else {
            PermSet::ALL
        };
        let dict_codec = if is_09 {
            DictCodec::Fsst
        } else {
            DictCodec::Default
        };
        let dict_chunk = if is_09 { 4 * 1024 } else { 64 * 1024 };

        let plain_rete_bytes = {
            let _lock = GLOBAL_WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let _g =
                ProcessWriteGuard::new(16 * 1024, dict_chunk, dict_codec, true, shape_opts, is_09);
            let aopts = AssembleOptions {
                with_pyramid: false,
                with_text_index: true,
                text_index_scope: Some(&text_scope),
                perms,
                graph_layout: GraphLayout::Quad,
                blobs: Some(16 * 1024),
                blobs_dir: Some(&cold_dir),
                spatial_index: true,
                vector_index: Some(&vec_opts),
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(mm_quads.clone(), &aopts, |_, _| Vec::<u8>::new())?;
            finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(Some(DeriveOpts::default()))
                    .with_shapes(shape_opts)
                    .with_typed_values(true)
                    .with_elide_triple_term_strings(is_09),
            )?
        };
        rep.matrix_runs += 1;
        rep.check(verify(&plain_rete_bytes)?, || {
            format!("{age_arch}: plain verify failed")
        });
        let (ph, _) = read_front(&SliceReader::new(&plain_rete_bytes))?;
        rep.check(
            ph.has(P_VALUES) && ph.has(P_SPATIAL) && ph.has(P_VECTORS) && ph.has(P_TRIPLE_TERMS),
            || format!("{age_arch}: expected P_VALUES, P_SPATIAL, P_VECTORS, P_TRIPLE_TERMS"),
        );

        let plain_oracle =
            Rete::open_ranged_lazy(BytesReader(Arc::from(plain_rete_bytes.as_slice())))?;

        // Encrypt into age v1 X25519 stream (plus scrypt passphrase stream on `0x09`!).
        let mut recipient_cases: Vec<(&str, Recipients, Identities, Identities)> = vec![(
            "x25519",
            Recipients::X25519(vec![rcpt_pk]),
            x25519_ids.clone(),
            wrong_x25519_ids.clone(),
        )];
        if is_09 {
            let mut pass_ids = Identities::new();
            pass_ids.add_passphrase("torture-correct-horse-battery-0.9".to_string());
            let mut wrong_pass_ids = Identities::new();
            wrong_pass_ids.add_passphrase("torture-wrong-passphrase".to_string());
            recipient_cases.push((
                "scrypt",
                Recipients::Passphrase("torture-correct-horse-battery-0.9".to_string()),
                pass_ids,
                wrong_pass_ids,
            ));
        }

        for (rcpt_label, rcpts, good_ids, bad_ids) in recipient_cases {
            let run_tag = format!("{age_arch}/{rcpt_label}");
            let mut cipher_bytes = Vec::with_capacity(plain_rete_bytes.len() + 4096);
            let written_pt = age::encrypt(
                std::io::Cursor::new(&plain_rete_bytes),
                &mut cipher_bytes,
                &rcpts,
                &mut |buf| {
                    rng.fill_bytes(buf);
                    Ok(())
                },
            )?;
            rep.check_eq(
                written_pt,
                plain_rete_bytes.len() as u64,
                &format!("{run_tag}: age::encrypt plaintext byte count"),
            );
            rep.check_eq(
                age::detect(&cipher_bytes),
                Detect::Age,
                &format!("{run_tag}: age::detect header magic"),
            );
            rep.check(cipher_bytes.len() > 12 * age::CHUNK_CT, || {
                format!(
                    "{run_tag}: expected >= 12 age STREAM chunks, got {} B",
                    cipher_bytes.len()
                )
            });

            // Round-trip `decrypt_all` matches plaintext byte-for-byte.
            let full_pt = age::decrypt_all(&cipher_bytes, &good_ids)?;
            rep.check(full_pt == plain_rete_bytes, || {
                format!("{run_tag}: decrypt_all byte-for-byte parity")
            });

            // Lazy range-read opening over `CountingReader` via `with_identities` + `Rete::open_ranged_lazy`!
            let counting = Arc::new(CountingReader::new(BytesReader(Arc::from(
                cipher_bytes.as_slice(),
            ))));
            let enc_rete = age::with_identities(Some(good_ids.clone()), || {
                Rete::open_ranged_lazy(counting.clone())
            })?;
            let open_bytes = counting.bytes_read();
            rep.check(open_bytes < (cipher_bytes.len() as u64) / 3, || {
                format!(
                    "{run_tag}: open read too much ciphertext ({open_bytes} of {} B)",
                    cipher_bytes.len()
                )
            });

            // Run SPARQL (star + P_VALUES range + quoted-triple OBJECT), GeoSPARQL, BM25, and Vector ANN!
            let queries = [
                (
                    "sparql_star_values",
                    "SELECT ?s ?t WHERE {
                        ?s a <http://ex/SensorNode> ;
                           <http://ex/temperature> ?t .
                        FILTER(?t >= 180)
                     } ORDER BY DESC(?t) ?s LIMIT 10"
                        .to_string(),
                ),
                (
                    "sparql_quoted_triple",
                    "SELECT ?cert (SUBJECT(?qt) AS ?sensor) WHERE {
                        ?cert <http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies> ?qt .
                        FILTER(isTRIPLE(?qt))
                     } ORDER BY ?cert"
                        .to_string(),
                ),
                (
                    "geosparql_within",
                    format!(
                        "PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
                         SELECT ?s WHERE {{
                            ?s <http://www.opengis.net/ont/geosparql#asWKT> ?g .
                            FILTER(geof:sfWithin(?g, \"POLYGON((-3.80 40.35, -3.60 40.35, -3.60 40.50, -3.80 40.50, -3.80 40.35))\"^^<{wkt_dt}>))
                         }} ORDER BY ?s"
                    ),
                ),
                (
                    "bm25_text_query",
                    "PREFIX text: <http://jena.apache.org/text#>
                     SELECT ?s WHERE {
                        (?s ?sc) text:query (<http://schema.org/description> \"cryogenic AND gravimeter\")
                     } ORDER BY ?s"
                        .to_string(),
                ),
                (
                    "vector_ann_nearest",
                    format!(
                        "SELECT ?s WHERE {{
                            (?s ?score) <https://w3id.org/rete/fn#nearest> (\"{query_vec_json}\" 5 4)
                         }}"
                    ),
                ),
            ];

            for (q_name, sparql) in &queries {
                let want = select_ordered_vec(&plain_oracle, sparql)?;
                let got = select_ordered_vec(&enc_rete, sparql)?;
                rep.check(!want.is_empty(), || {
                    format!("{run_tag}/{q_name}: oracle returned 0 rows")
                });
                rep.check_eq(
                    got,
                    want,
                    &format!("{run_tag}/{q_name}: 100% query parity over .rete.age"),
                );
            }

            // Selective lazy queries over `.rete.age` must NOT touch the 820 KiB cold BLOB_DATA chunks!
            let total_fetched = counting.bytes_read();
            let total_ct = cipher_bytes.len() as u64;
            rep.check(
                total_fetched < total_ct / 2,
                || {
                    format!(
                        "{run_tag}: lazy queries fetched {total_fetched} B >= 50% of {total_ct} B ciphertext"
                    )
                },
            );

            // Direct `AgeReader::open` wrapper check as well.
            let direct_counting = Arc::new(CountingReader::new(BytesReader(Arc::from(
                cipher_bytes.as_slice(),
            ))));
            let direct_age = AgeReader::open(direct_counting.clone(), &good_ids)?;
            rep.check_eq(
                direct_age.len(),
                plain_rete_bytes.len() as u64,
                &format!("{run_tag}: AgeReader::len matches inner .rete length"),
            );
            let direct_rete = Rete::open_ranged_lazy(direct_age)?;
            rep.check_eq(
                select_ordered_vec(&direct_rete, &queries[2].1)?,
                select_ordered_vec(&plain_oracle, &queries[2].1)?,
                &format!("{run_tag}: direct AgeReader GeoSPARQL parity"),
            );

            // Negative 1: Missing identity / passphrase fails cleanly (`NeedsKey` / `NeedsPassphrase`).
            let empty_ids = Identities::new();
            let missing_res = AgeReader::open(SliceReader::new(&cipher_bytes), &empty_ids);
            rep.check(
                matches!(
                    missing_res,
                    Err(AgeError::NeedsKey | AgeError::NeedsPassphrase)
                ),
                || format!("{run_tag}: expected NeedsKey/NeedsPassphrase without identities"),
            );

            // Negative 2: Wrong identity / wrong passphrase fails cleanly (`NoMatch`).
            let wrong_res = AgeReader::open(SliceReader::new(&cipher_bytes), &bad_ids);
            rep.check(matches!(wrong_res, Err(AgeError::NoMatch(_))), || {
                format!("{run_tag}: expected AgeError::NoMatch with wrong credentials")
            });
            let wrong_lazy = age::with_identities(Some(bad_ids), || {
                Rete::open_ranged_lazy(BytesReader(Arc::from(cipher_bytes.as_slice())))
            });
            rep.check(wrong_lazy.is_err(), || {
                format!("{run_tag}: open_ranged_lazy with wrong identity must fail")
            });

            // Negative 3: 1-bit corrupted STREAM chunk MAC (both final chunk and middle cold chunk + pinned chunk 0)
            // fails cleanly without panicking!
            let mut bad_last_mac = cipher_bytes.clone();
            *bad_last_mac.last_mut().unwrap() ^= 0x01;
            let ar_bad_last = AgeReader::open(SliceReader::new(&bad_last_mac), &good_ids)?;
            rep.check(
                matches!(ar_bad_last.verify_last(), Err(AgeError::Chunk { .. })),
                || format!("{run_tag}: 1-bit flip in last STREAM chunk MAC must fail verify_last"),
            );

            let mut bad_mid_chunk = cipher_bytes.clone();
            let mid_pos = cipher_bytes.len() / 2;
            bad_mid_chunk[mid_pos] ^= 0x80;
            let mid_err = age::decrypt_all(&bad_mid_chunk, &good_ids)
                .expect_err("1-bit flip in middle STREAM chunk must fail decrypt_all")
                .to_string();
            rep.check(mid_err.contains("authentication failed"), || {
                format!("{run_tag}: expected chunk authentication failed error, got: {mid_err}")
            });
            // Lazy open still succeeds (proving middle chunk wasn't read at open), and reading the
            // cold blob covering that middle chunk fails cleanly (`None`, zero panic!).
            let mid_rete = age::with_identities(Some(good_ids.clone()), || {
                Rete::open_ranged_lazy(BytesReader(Arc::from(bad_mid_chunk.into_boxed_slice())))
            })?;
            let cold_refs = stored_blobs(&mid_rete);
            rep.check_eq(cold_refs.len(), 1, &format!("{run_tag}: 1 cold blob ref"));
            let cold_read = mid_rete.dictionary().blobs().unwrap().read(&cold_refs[0]);
            rep.check(cold_read.is_none(), || {
                format!("{run_tag}: reading corrupted middle STREAM chunk must fail cleanly")
            });

            let mut bad_chunk0 = cipher_bytes.clone();
            bad_chunk0[1024] ^= 0x40;
            let chunk0_res = age::with_identities(Some(good_ids), || {
                Rete::open_ranged_lazy(BytesReader(Arc::from(bad_chunk0.into_boxed_slice())))
            });
            rep.check(chunk0_res.is_err(), || {
                format!("{run_tag}: 1-bit flip in chunk 0 ciphertext must fail open cleanly")
            });
        }
    }

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> anyhow::Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("crypto_and_encodings");

    if should_run(ctx, "cryptographic_hash_functions") {
        case_cryptographic_hash_functions(ctx, &mut rep)?;
    }
    if should_run(ctx, "seal_v1_known_answer_vectors") {
        case_seal_v1_known_answer_vectors(&mut rep)?;
    }
    if should_run(ctx, "live_sealed_values_and_age_encrypted_files") {
        case_live_sealed_values_and_age_encrypted_files(ctx, &mut rep)?;
    }
    if should_run(ctx, "pre_encrypted_ciphertext_envelopes") {
        case_pre_encrypted_ciphertext_envelopes(ctx, &mut rep)?;
    }
    if should_run(ctx, "typed_values_and_zone_map_boundaries") {
        case_typed_values_and_zone_map_boundaries(ctx, &mut rep)?;
    }
    if should_run(ctx, "fsst_derived_triple_terms_and_hybrid_u64") {
        case_fsst_derived_triple_terms_and_hybrid_u64(ctx, &mut rep)?;
    }

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "crypto_and_encodings torture completed in {:?} mode (seed={:#x})",
        ctx.mode, ctx.seed
    ));
    Ok(rep)
}
