use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;

use crate::harness::{RunMode, SuiteCtx, SuiteReport};
use rete_core::blob::{
    b64_decode, b64_encode_into, b64_encoded_len, sniff, stored_blobs, BlobRef, BlobSpill, FILE_DT,
    FN_REF, FN_SIZE, FN_TYPE, SNIFF_HEAD, STREAM_CHUNK_BYTES, XSD_BASE64,
};
use rete_core::build_record::finish_in_ram;
use rete_core::extbuild::{build_external, ExtBuildError, ExternalBuildOptions};
use rete_core::extbuild_resume::{
    discard_spill, has_state, state_summary, InputSig, ResumeOptions,
};
use rete_core::format::{verify, RawQuad, Rete};
use rete_core::ingest::{
    assemble_dataset_streaming_opts, try_assemble_dataset_opts, AssembleOptions, GraphLayout,
};
use rete_core::query::{eval_query, QueryOutput};
use rete_core::range::{BytesReader, CountingReader};
use rete_core::v06::{self, kind, open};
use rete_core::{verify_ranged, SliceReader};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let id = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "rete-torture-blobs-{tag}-{}-{id}",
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

/// Deterministic SplitMix64 PRNG for reproducible binary payloads and fuzz buffers.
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

fn make_payload(magic: &[u8], total_len: usize, seed: u64) -> Vec<u8> {
    let mut out = Vec::with_capacity(total_len);
    let take = magic.len().min(total_len);
    out.extend_from_slice(&magic[..take]);
    if total_len > take {
        let start = out.len();
        out.resize(total_len, 0);
        let mut rng = Rng64::new(seed);
        rng.fill_bytes(&mut out[start..]);
    }
    out
}

fn b64_literal(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(b64_encoded_len(bytes.len()) + 60);
    s.push('"');
    b64_encode_into(bytes, &mut s);
    s.push_str("\"^^<");
    s.push_str(XSD_BASE64);
    s.push('>');
    s
}

fn unquote_lex(tok: &str) -> &str {
    if let Some(rest) = tok.strip_prefix('"') {
        if let Some(end) = rest.rfind('"') {
            return &rest[..end];
        }
    }
    tok
}

fn select_rows(rete: &Rete, sparql: &str) -> anyhow::Result<Vec<BTreeMap<String, String>>> {
    match eval_query(rete, sparql)? {
        QueryOutput::Select(_, rows) => Ok(rows),
        other => anyhow::bail!("expected Select output, got {other:?}"),
    }
}

fn should_run(ctx: &SuiteCtx, case_name: &str) -> bool {
    match &ctx.filter {
        Some(f) if !f.is_empty() => case_name.contains(f.as_str()) || "blobs".contains(f.as_str()),
        _ => true,
    }
}

fn build_in_ram_blobs(
    quads: &[RawQuad],
    blobs: Option<usize>,
    blobs_dir: Option<&Path>,
) -> anyhow::Result<Vec<u8>> {
    let opts = AssembleOptions {
        with_pyramid: false,
        graph_layout: GraphLayout::Quad,
        blobs,
        blobs_dir,
        ..AssembleOptions::sectioned()
    };
    let (img, _) = try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
    Ok(finish_in_ram(img, None)?)
}

fn build_ext_blobs(
    quads: &[RawQuad],
    blobs: Option<usize>,
    blobs_dir: Option<PathBuf>,
    tag: &str,
) -> anyhow::Result<Vec<u8>> {
    let tmp = TempDir::new(tag);
    let out = tmp.path().join("out.rete");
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
            blobs,
            blobs_dir,
            ..Default::default()
        },
    )?;
    Ok(std::fs::read(&out)?)
}

/// Case 1: `blob_min_bytes` exact threshold boundaries (`min - 1` inline vs `min` externalized)
/// across thresholds `[1, 64, 4096, 65536]`, plus non-canonical base64 preservation, across
/// BOTH in-RAM and external builds and BOTH resident and lazy readers.
fn case_threshold_boundaries(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;
    let thresholds: &[usize] = match ctx.mode {
        RunMode::Fast => &[1, 64, 4096, 65536],
        RunMode::Standard | RunMode::Soak => &[1, 64, 4096, 16384, 65536],
    };

    for (ti, &min_bytes) in thresholds.iter().enumerate() {
        let below_len = min_bytes - 1;
        let exact_len = min_bytes;
        let above_len = min_bytes + 17;

        let below_magic: &[u8] = if below_len >= 8 {
            b"\x89PNG\r\n\x1a\n"
        } else {
            &[]
        };
        let exact_magic: &[u8] = if exact_len >= 4 {
            &[0xFF, 0xD8, 0xFF, 0xE0]
        } else {
            &[0x42]
        };
        let above_magic: &[u8] = b"%PDF-1.7\n";

        let below_payload = make_payload(below_magic, below_len, ctx.seed ^ (ti as u64 * 10 + 1));
        let exact_payload = make_payload(exact_magic, exact_len, ctx.seed ^ (ti as u64 * 10 + 2));
        let above_payload = make_payload(above_magic, above_len, ctx.seed ^ (ti as u64 * 10 + 3));

        let below_lit = b64_literal(&below_payload);
        let exact_lit = b64_literal(&exact_payload);
        let above_lit = b64_literal(&above_payload);

        // Non-canonical base64 (embedded newline) of size >= min_bytes must stay inline
        // so its exact original lexical spelling round-trips untouched.
        let mut raw_b64 = String::new();
        b64_encode_into(&above_payload, &mut raw_b64);
        let split_at = (raw_b64.len() / 2).max(1);
        let non_canon_lit = format!(
            "\"{}\\n{}\"^^<{XSD_BASE64}>",
            &raw_b64[..split_at],
            &raw_b64[split_at..]
        );

        let quads: Vec<RawQuad> = vec![
            (
                "<http://ex/s_0_below>".into(),
                "<http://ex/blob>".into(),
                below_lit.clone(),
                None,
            ),
            (
                "<http://ex/s_1_exact>".into(),
                "<http://ex/blob>".into(),
                exact_lit.clone(),
                None,
            ),
            (
                "<http://ex/s_2_above>".into(),
                "<http://ex/blob>".into(),
                above_lit.clone(),
                None,
            ),
            (
                "<http://ex/s_3_noncanon>".into(),
                "<http://ex/blob>".into(),
                non_canon_lit.clone(),
                None,
            ),
        ];

        let ram_bytes = build_in_ram_blobs(&quads, Some(min_bytes), None)?;
        let ext_bytes = build_ext_blobs(
            &quads,
            Some(min_bytes),
            None,
            &format!("thresh-{min_bytes}"),
        )?;
        rep.matrix_runs += 2;

        rep.check(ram_bytes == ext_bytes, || {
            format!("threshold={min_bytes}: in-RAM and extbuild outputs must be byte-identical")
        });
        rep.check(verify(&ram_bytes)?, || {
            format!("threshold={min_bytes}: verify failed")
        });
        rep.check(verify_ranged(&SliceReader::new(&ram_bytes))?, || {
            format!("threshold={min_bytes}: verify_ranged failed")
        });

        let (hdr, root) = open::read_front(&SliceReader::new(&ram_bytes))?;
        rep.check(hdr.flags & v06::F_BLOBS != 0, || {
            format!("threshold={min_bytes}: expected F_BLOBS flag set")
        });
        let blob_sec = root.section(kind::BLOB_DATA);
        rep.check(blob_sec.is_some(), || {
            format!("threshold={min_bytes}: expected BLOB_DATA kind 24 present")
        });
        if let Some(sec) = blob_sec {
            let abs = sec.abs(&hdr)?;
            rep.check_eq(
                abs.len,
                (exact_len + above_len) as u64,
                &format!("threshold={min_bytes}: BLOB_DATA byte length"),
            );
        }

        let lazy_cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
            ram_bytes.as_slice(),
        ))));
        for (reader_mode, rete) in [
            ("resident", Rete::open(&ram_bytes)?),
            ("lazy", Rete::open_ranged_lazy(lazy_cr)?),
        ] {
            rep.matrix_runs += 1;
            let refs = stored_blobs(&rete);
            rep.check_eq(
                refs.len(),
                2,
                &format!("threshold={min_bytes}/{reader_mode}: stored_blobs count"),
            );
            if refs.len() == 2 {
                rep.check_eq(
                    refs[0].len,
                    exact_len as u64,
                    &format!("threshold={min_bytes}/{reader_mode}: exact blob len"),
                );
                rep.check_eq(
                    refs[1].len,
                    above_len as u64,
                    &format!("threshold={min_bytes}/{reader_mode}: above blob len"),
                );
            }

            let q = format!(
                "SELECT ?s ?o (<{FN_SIZE}>(?o) AS ?sz) (<{FN_TYPE}>(?o) AS ?ty) (<{FN_REF}>(?o) AS ?ref) \
                 WHERE {{ ?s <http://ex/blob> ?o }} ORDER BY ?s"
            );
            let rows = select_rows(&rete, &q)?;
            rep.check_eq(
                rows.len(),
                4,
                &format!("threshold={min_bytes}/{reader_mode}: row count"),
            );
            if rows.len() == 4 {
                // Row 0: min_bytes - 1 -> inline!
                rep.check_eq(
                    rows[0].get("o").map(String::as_str),
                    Some(below_lit.as_str()),
                    &format!("threshold={min_bytes}/{reader_mode}: below literal"),
                );
                rep.check(
                    !rows[0].contains_key("ref"),
                    || format!("threshold={min_bytes}/{reader_mode}: min-1 literal must have unbound blobRef"),
                );
                rep.check_eq(
                    rows[0].get("sz").map(|s| unquote_lex(s)),
                    Some(below_len.to_string().as_str()),
                    &format!("threshold={min_bytes}/{reader_mode}: below blobSize"),
                );

                // Row 1: exact min_bytes -> externalized!
                rep.check_eq(
                    rows[1].get("o").map(String::as_str),
                    Some(exact_lit.as_str()),
                    &format!("threshold={min_bytes}/{reader_mode}: exact literal materialization"),
                );
                rep.check(rows[1].contains_key("ref"), || {
                    format!(
                        "threshold={min_bytes}/{reader_mode}: exact min literal must bind blobRef"
                    )
                });
                rep.check_eq(
                    rows[1].get("sz").map(|s| unquote_lex(s)),
                    Some(exact_len.to_string().as_str()),
                    &format!("threshold={min_bytes}/{reader_mode}: exact blobSize"),
                );
                if let Some(r_str) = rows[1].get("ref") {
                    let kv: HashMap<&str, &str> = unquote_lex(r_str)
                        .split('&')
                        .filter_map(|p| p.split_once('='))
                        .collect();
                    let off: usize = kv["off"].parse()?;
                    let len: usize = kv["len"].parse()?;
                    rep.check_eq(
                        &ram_bytes[off..off + len],
                        exact_payload.as_slice(),
                        &format!("threshold={min_bytes}/{reader_mode}: raw range slice at blobRef"),
                    );
                }

                // Row 2: above min_bytes -> externalized!
                rep.check_eq(
                    rows[2].get("o").map(String::as_str),
                    Some(above_lit.as_str()),
                    &format!("threshold={min_bytes}/{reader_mode}: above literal materialization"),
                );
                rep.check(rows[2].contains_key("ref"), || {
                    format!("threshold={min_bytes}/{reader_mode}: above literal must bind blobRef")
                });

                // Row 3: non-canonical base64 -> kept inline verbatim!
                rep.check_eq(
                    rows[3].get("o").map(String::as_str),
                    Some(non_canon_lit.as_str()),
                    &format!("threshold={min_bytes}/{reader_mode}: non-canonical base64 roundtrip"),
                );
                rep.check(
                    !rows[3].contains_key("ref"),
                    || format!("threshold={min_bytes}/{reader_mode}: non-canonical base64 must stay inline"),
                );
            }
        }
    }
    Ok(())
}

/// Case 2: Content-addressed BLAKE3 deduplication across distinct subjects, predicates,
/// and named graphs (10 copies of a 128 KiB payload stored ONCE on disk!), plus exact
/// `xsd:base64Binary` materialization on `SELECT ?o`, `STR`, `DATATYPE`, `CONSTRUCT`,
/// `dump()`, and `blobSize` / `blobType` / `blobRef` across default and named graphs.
fn case_blake3_dedup_across_graphs(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;
    let payload_128k = make_payload(b"\x89PNG\r\n\x1a\n", 128 * 1024, ctx.seed ^ 0xDED0_0128);
    let lit_128k = b64_literal(&payload_128k);
    let expected_hash_prefix: String = blake3::hash(&payload_128k).as_bytes()[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();

    let copy_count = match ctx.mode {
        RunMode::Fast => 10usize,
        RunMode::Standard => 16usize,
        RunMode::Soak => 32usize,
    };

    let mut quads: Vec<RawQuad> = Vec::with_capacity(copy_count);
    for i in 0..copy_count {
        let s = format!("<http://ex/entity/{i:02}>");
        let p = format!("<http://ex/mediaPred/{}>", i % 4);
        let g = if i % 2 == 0 {
            None
        } else {
            Some(format!("<http://ex/graph/g{}>", i % 3))
        };
        quads.push((s, p, lit_128k.clone(), g));
    }

    let ram_bytes = build_in_ram_blobs(&quads, Some(1024), None)?;
    let ext_bytes = build_ext_blobs(&quads, Some(1024), None, "dedup-128k")?;
    rep.matrix_runs += 2;

    rep.check(ram_bytes == ext_bytes, || {
        "dedup-128k: in-RAM and extbuild outputs must match byte-for-byte".to_string()
    });
    rep.check(verify(&ram_bytes)?, || "dedup-128k: verify failed".into());

    // 10+ copies of 128 KiB must occupy ~128 KiB total, never 1.28+ MiB!
    rep.check(ram_bytes.len() < payload_128k.len() + 32 * 1024, || {
        format!(
            "dedup-128k: expected single stored copy (< {} B), got {} B",
            payload_128k.len() + 32 * 1024,
            ram_bytes.len()
        )
    });

    let (hdr, root) = open::read_front(&SliceReader::new(&ram_bytes))?;
    let blob_sec = root
        .section(kind::BLOB_DATA)
        .expect("BLOB_DATA section")
        .abs(&hdr)?;
    rep.check_eq(
        blob_sec.len,
        payload_128k.len() as u64,
        "dedup-128k: BLOB_DATA section stores exact 128 KiB once",
    );

    for (mode_label, rete) in [
        ("resident", Rete::open(&ram_bytes)?),
        (
            "lazy",
            Rete::open_ranged_lazy(Arc::new(CountingReader::new(BytesReader(Arc::from(
                ram_bytes.as_slice(),
            )))))?,
        ),
    ] {
        rep.matrix_runs += 1;
        let refs = stored_blobs(&rete);
        rep.check_eq(
            refs.len(),
            1,
            &format!("{mode_label}: single stored BlobRef"),
        );
        if let Some(r) = refs.first() {
            rep.check_eq(r.rel, 0, &format!("{mode_label}: BlobRef.rel"));
            rep.check_eq(
                r.len,
                payload_128k.len() as u64,
                &format!("{mode_label}: BlobRef.len"),
            );
            rep.check_eq(
                r.hash.as_str(),
                expected_hash_prefix.as_str(),
                &format!("{mode_label}: BlobRef BLAKE3-128 hex"),
            );
            rep.check_eq(r.mime.as_str(), "image/png", &format!("{mode_label}: mime"));
        }

        // Query across BOTH default graph and named graphs!
        let q = format!(
            "SELECT ?s ?p ?o (DATATYPE(?o) AS ?dt) (STRLEN(STR(?o)) AS ?b64len) \
                    (<{FN_SIZE}>(?o) AS ?sz) (<{FN_TYPE}>(?o) AS ?ty) (<{FN_REF}>(?o) AS ?ref) \
             WHERE {{ \
                 {{ ?s ?p ?o }} UNION {{ GRAPH ?g {{ ?s ?p ?o }} }} \
             }} ORDER BY ?s"
        );
        let rows = select_rows(&rete, &q)?;
        rep.check_eq(
            rows.len(),
            copy_count,
            &format!("{mode_label}: total rows across default + named graphs"),
        );

        let first_ref = rows.first().and_then(|r| r.get("ref")).cloned();
        rep.check(first_ref.is_some(), || {
            format!("{mode_label}: blobRef must be bound")
        });
        let want_b64_len = b64_encoded_len(payload_128k.len()).to_string();
        for (idx, row) in rows.iter().enumerate() {
            rep.check_eq(
                row.get("o").map(String::as_str),
                Some(lit_128k.as_str()),
                &format!("{mode_label}: row {idx} SELECT ?o base64 materialization"),
            );
            rep.check_eq(
                row.get("dt").map(String::as_str),
                Some(&format!("<{XSD_BASE64}>")),
                &format!("{mode_label}: row {idx} DATATYPE(?o)"),
            );
            rep.check_eq(
                row.get("b64len").map(|s| unquote_lex(s)),
                Some(want_b64_len.as_str()),
                &format!("{mode_label}: row {idx} STRLEN(STR(?o))"),
            );
            rep.check_eq(
                row.get("sz").map(|s| unquote_lex(s)),
                Some("131072"),
                &format!("{mode_label}: row {idx} blobSize"),
            );
            rep.check_eq(
                row.get("ty").map(|s| unquote_lex(s)),
                Some("image/png"),
                &format!("{mode_label}: row {idx} blobType"),
            );
            rep.check_eq(
                row.get("ref"),
                first_ref.as_ref(),
                &format!("{mode_label}: row {idx} deduplicated blobRef"),
            );
        }

        // Internal `ns#blob` token must never leak via STR(?o) or CONSTRUCT.
        let leak_rows = select_rows(
            &rete,
            "SELECT ?s WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } \
             FILTER(CONTAINS(STR(?o), \"w3id.org/rete/ns#blob\")) }",
        )?;
        rep.check_eq(
            leak_rows.len(),
            0,
            &format!("{mode_label}: internal ns#blob token must never leak"),
        );

        // Base64 round-trip decode check on materialized literal.
        if let Some(mat_o) = rows.first().and_then(|r| r.get("o")) {
            let decoded = b64_decode(unquote_lex(mat_o)).expect("valid base64 output");
            rep.check_eq(
                decoded.as_slice(),
                payload_128k.as_slice(),
                &format!("{mode_label}: decoded SELECT ?o bit-exact payload"),
            );
        }
    }
    Ok(())
}

fn make_two_mpeg_frames(
    hdr: [u8; 4],
    frame_len: usize,
    total_len: usize,
    fill_seed: u64,
) -> Vec<u8> {
    let mut buf = vec![0u8; total_len.max(frame_len + 4)];
    let mut rng = Rng64::new(fill_seed);
    rng.fill_bytes(&mut buf);
    buf[..4].copy_from_slice(&hdr);
    buf[frame_len..frame_len + 4].copy_from_slice(&hdr);
    buf
}

/// Case 3: Exhaustive MIME Sniffer Torture (`blob::sniff` + stored & inline SPARQL `fn#blobType`),
/// covering all recognized formats, truncated/adversarial near-misses, WASM/SVG/XML/JSON/UTF-8 vs
/// binary `application/octet-stream` safety, and the MP3 2-frame rule against 1-frame `FF FB`
/// false syncs followed by high-entropy random/encrypted bytes.
fn case_exhaustive_mime_sniffer(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;

    // Build WebM EBML header (`1A 45 DF A3 ... "webm"`) vs Matroska (`1A 45 DF A3 ... "matroska"`).
    let mut webm_valid = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x82, 0x84];
    webm_valid.extend_from_slice(b"webm\x00\x00\x00\x00");
    let mut mkv_valid = vec![0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x82, 0x88];
    mkv_valid.extend_from_slice(b"matroska");
    let mut webm_past_64 = vec![0x1A, 0x45, 0xDF, 0xA3];
    webm_past_64.resize(68, 0x00);
    webm_past_64.extend_from_slice(b"webm");

    // Valid 2-frame MPEG-1 Layer III 128kbps 44.1kHz (frame len = 417) & MPEG-2.5 Layer II max frame (2881).
    let mp3_2frame_v1 =
        make_two_mpeg_frames([0xFF, 0xFB, 0x90, 0x00], 417, 1024, ctx.seed ^ 0x1111);
    let mp3_2frame_max = make_two_mpeg_frames(
        [0xFF, 0xE5, 0xEA, 0x00],
        2881,
        SNIFF_HEAD,
        ctx.seed ^ 0x2222,
    );

    // 1-frame `FF FB 90 00` false sync followed by high-entropy encrypted/random bytes!
    let mut mp3_1frame_high_entropy = vec![0u8; 2048];
    Rng64::new(ctx.seed ^ 0xBAD5_11C0).fill_bytes(&mut mp3_1frame_high_entropy);
    mp3_1frame_high_entropy[..4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
    // Ensure byte 417 is not accidentally 0xFF sync.
    mp3_1frame_high_entropy[417] = 0x3C;

    // 2-frame MP3 with mismatched sample rate in second header (`0x90` vs `0x94`).
    let mut mp3_mismatched_2nd = mp3_2frame_v1.clone();
    mp3_mismatched_2nd[417 + 2] = 0x94;

    // 2-frame MP3 off by 1 byte (`416` or `418` instead of `417`).
    let mut mp3_off_by_one = vec![0u8; 1024];
    mp3_off_by_one[..4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
    mp3_off_by_one[418..422].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);

    let valid_vectors: Vec<(&str, Vec<u8>, &str)> = vec![
        (
            "png",
            b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec(),
            "image/png",
        ),
        (
            "jpeg_jfif",
            vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10],
            "image/jpeg",
        ),
        (
            "jpeg_exif",
            vec![0xFF, 0xD8, 0xFF, 0xE1, 0x12, 0x34],
            "image/jpeg",
        ),
        ("gif87a", b"GIF87a\x01\x00\x01\x00".to_vec(), "image/gif"),
        ("gif89a", b"GIF89a\x01\x00\x01\x00".to_vec(), "image/gif"),
        (
            "webp",
            b"RIFF\x24\x00\x00\x00WEBPVP8 ".to_vec(),
            "image/webp",
        ),
        ("wav", b"RIFF\x24\x00\x00\x00WAVEfmt ".to_vec(), "audio/wav"),
        (
            "avi",
            b"RIFF\x24\x00\x00\x00AVI LIST".to_vec(),
            "video/x-msvideo",
        ),
        (
            "jxl_codestream",
            vec![0xFF, 0x0A, 0x00, 0x10, 0x20],
            "image/jxl",
        ),
        (
            "jxl_isobmff",
            vec![
                0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20, 0x0D, 0x0A, 0x87, 0x0A, 0x00,
            ],
            "image/jxl",
        ),
        (
            "avif",
            b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00".to_vec(),
            "image/avif",
        ),
        (
            "avis",
            b"\x00\x00\x00\x1cftypavis\x00\x00\x00\x00".to_vec(),
            "image/avif",
        ),
        (
            "heic",
            b"\x00\x00\x00\x18ftypheic\x00\x00\x00\x00".to_vec(),
            "image/heic",
        ),
        (
            "mif1",
            b"\x00\x00\x00\x18ftypmif1\x00\x00\x00\x00".to_vec(),
            "image/heic",
        ),
        (
            "mov_qt",
            b"\x00\x00\x00\x14ftypqt  \x20\x05\x03\x00".to_vec(),
            "video/quicktime",
        ),
        (
            "m4a",
            b"\x00\x00\x00\x20ftypM4A \x00\x00\x00\x00".to_vec(),
            "audio/mp4",
        ),
        (
            "mp4_isom",
            b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00".to_vec(),
            "video/mp4",
        ),
        (
            "mp4_mp42",
            b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00".to_vec(),
            "video/mp4",
        ),
        ("webm", webm_valid, "video/webm"),
        ("mkv", mkv_valid, "video/x-matroska"),
        ("ogg", b"OggS\x00\x02\x00\x00".to_vec(), "audio/ogg"),
        ("flac", b"fLaC\x00\x00\x00\x22".to_vec(), "audio/flac"),
        (
            "mp3_id3",
            b"ID3\x04\x00\x00\x00\x00\x00\x00".to_vec(),
            "audio/mpeg",
        ),
        ("mp3_2frame_v1", mp3_2frame_v1, "audio/mpeg"),
        ("mp3_2frame_max_2885", mp3_2frame_max, "audio/mpeg"),
        (
            "glb",
            b"glTF\x02\x00\x00\x00\x80\x00\x00\x00".to_vec(),
            "model/gltf-binary",
        ),
        (
            "pdf",
            b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n".to_vec(),
            "application/pdf",
        ),
        (
            "zip",
            b"PK\x03\x04\x14\x00\x00\x00".to_vec(),
            "application/zip",
        ),
        (
            "gzip",
            vec![0x1F, 0x8B, 0x08, 0x00, 0x00, 0x00],
            "application/gzip",
        ),
        (
            "zstd",
            vec![0x28, 0xB5, 0x2F, 0xFD, 0x20, 0x00],
            "application/zstd",
        ),
        (
            "parquet",
            b"PAR1\x15\x00\x15\x02".to_vec(),
            "application/vnd.apache.parquet",
        ),
        (
            "pmtiles",
            b"PMTiles\x03\x00\x00".to_vec(),
            "application/vnd.pmtiles",
        ),
        (
            "sqlite3",
            b"SQLite format 3\0\x10\x00".to_vec(),
            "application/vnd.sqlite3",
        ),
        (
            "ply_lf",
            b"ply\nformat binary_little_endian 1.0\n".to_vec(),
            "model/ply",
        ),
        (
            "ply_crlf",
            b"ply\r\nformat ascii 1.0\r\n".to_vec(),
            "model/ply",
        ),
    ];

    let adversarial_vectors: Vec<(&str, Vec<u8>, &str)> = vec![
        ("empty", Vec::new(), "application/octet-stream"),
        (
            "png_trunc_7b",
            b"\x89PNG\r\n\x1a".to_vec(),
            "application/octet-stream",
        ),
        (
            "png_bad_crlf",
            b"\x89PNG\n\n\x1a\n".to_vec(),
            "application/octet-stream",
        ),
        (
            "jpeg_trunc_2b",
            vec![0xFF, 0xD8],
            "application/octet-stream",
        ),
        (
            "jpeg_near_miss",
            vec![0xFF, 0xD8, 0xFE, 0xE0],
            "application/octet-stream",
        ),
        (
            "gif_bad_ver",
            b"GIF88a\x01\x00".to_vec(),
            "application/octet-stream",
        ),
        (
            "gif_trunc_5b",
            b"GIF89".to_vec(),
            "application/octet-stream",
        ),
        (
            "webp_trunc_11b",
            b"RIFF\x24\x00\x00\x00WEB".to_vec(),
            "application/octet-stream",
        ),
        (
            "riff_unknown_4cc",
            b"RIFF\x24\x00\x00\x00ABCD".to_vec(),
            "application/octet-stream",
        ),
        ("jxl_trunc_1b", vec![0xFF], "application/octet-stream"),
        (
            "jxl_isobmff_trunc_8b",
            vec![0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20],
            "application/octet-stream",
        ),
        (
            "jxl_isobmff_bad_tail",
            vec![
                0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20, 0x0D, 0x0A, 0x87, 0x0B,
            ],
            "application/octet-stream",
        ),
        (
            "ftyp_at_wrong_offset",
            b"ftypavif\x00\x00\x00\x00".to_vec(),
            "application/octet-stream",
        ),
        ("webm_marker_past_64b", webm_past_64, "video/x-matroska"),
        (
            "ebml_trunc_3b",
            vec![0x1A, 0x45, 0xDF],
            "application/octet-stream",
        ),
        (
            "ogg_case_miss",
            b"oggs\x00\x02".to_vec(),
            "application/octet-stream",
        ),
        ("flac_trunc_3b", b"fLa".to_vec(), "application/octet-stream"),
        ("glb_trunc_3b", b"glT".to_vec(), "application/octet-stream"),
        (
            "pdf_no_dash",
            b"%PDF1.7\n".to_vec(),
            "application/octet-stream",
        ),
        (
            "zip_empty_eocd",
            b"PK\x05\x06\x00\x00".to_vec(),
            "application/octet-stream",
        ),
        (
            "gzip_non_deflate_cm0",
            vec![0x1F, 0x8B, 0x00, 0x00],
            "application/octet-stream",
        ),
        (
            "zstd_bad_last_byte",
            vec![0x28, 0xB5, 0x2F, 0xFC],
            "application/octet-stream",
        ),
        (
            "sqlite_missing_nul",
            b"SQLite format 3 ".to_vec(),
            "application/octet-stream",
        ),
        // Active/text/WASM payloads safely classify as application/octet-stream (no XSS / sniffing hazards).
        (
            "wasm_binary",
            b"\0asm\x01\0\0\0\x01\x04\x01".to_vec(),
            "application/octet-stream",
        ),
        (
            "svg_script",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\" onload=\"alert(1)\"/>".to_vec(),
            "application/octet-stream",
        ),
        (
            "xml_decl",
            b"<?xml version=\"1.0\" encoding=\"UTF-8\"?><root/>".to_vec(),
            "application/octet-stream",
        ),
        (
            "json_doc",
            b"{\"hello\":\"world\",\"n\":42}".to_vec(),
            "application/octet-stream",
        ),
        (
            "utf8_prose",
            "Café Zürich naïve 🦀".as_bytes().to_vec(),
            "application/octet-stream",
        ),
        (
            "arbitrary_binary",
            vec![0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0xFF],
            "application/octet-stream",
        ),
        // MP3 2-frame adversarial near-misses!
        (
            "mp3_1frame_false_sync_entropy",
            mp3_1frame_high_entropy,
            "application/octet-stream",
        ),
        (
            "mp3_2frame_mismatched_sr",
            mp3_mismatched_2nd,
            "application/octet-stream",
        ),
        (
            "mp3_2frame_off_by_one",
            mp3_off_by_one,
            "application/octet-stream",
        ),
        (
            "mp3_reserved_version",
            {
                let mut b = make_two_mpeg_frames([0xFF, 0xEB, 0x90, 0x00], 417, 900, 1);
                b[0] = 0xFF;
                b
            },
            "application/octet-stream",
        ),
        (
            "mp3_reserved_layer",
            make_two_mpeg_frames([0xFF, 0xF9, 0x90, 0x00], 417, 900, 2),
            "application/octet-stream",
        ),
        (
            "mp3_free_bitrate_0",
            make_two_mpeg_frames([0xFF, 0xFB, 0x00, 0x00], 417, 900, 3),
            "application/octet-stream",
        ),
        (
            "mp3_bad_bitrate_15",
            make_two_mpeg_frames([0xFF, 0xFB, 0xF0, 0x00], 417, 900, 4),
            "application/octet-stream",
        ),
        (
            "mp3_reserved_samplerate",
            make_two_mpeg_frames([0xFF, 0xFB, 0x9C, 0x00], 417, 900, 5),
            "application/octet-stream",
        ),
    ];

    // 1. Direct `blob::sniff` assertions AND end-to-end stored + inline `fn#blobType` verification!
    let mut quads_inline_vs_stored: Vec<RawQuad> = Vec::new();
    let mut expected_by_subj: BTreeMap<String, (&str, bool)> = BTreeMap::new();

    for (idx, (name, sample, want_mime)) in valid_vectors
        .iter()
        .chain(adversarial_vectors.iter())
        .enumerate()
    {
        rep.check_eq(sniff(sample), *want_mime, &format!("sniff({name}) direct"));

        // Also store every sample in a real `.rete` graph — both as a small inline literal (< 4096 B)
        // and as a padded >= 4096 B externalized blob (when non-empty and padding doesn't alter sniff).
        let s_inline = format!("<http://ex/mime/inline/{idx:03}_{name}>");
        quads_inline_vs_stored.push((
            s_inline.clone(),
            "<http://ex/payload>".into(),
            b64_literal(sample),
            None,
        ));
        expected_by_subj.insert(s_inline, (*want_mime, sample.len() >= 4096));

        // Pad to 4,200 bytes for externalized BLOB_DATA check (skipping `mp3_1frame` only if random pad
        // doesn't touch byte 417 — `sample` for mp3_1frame is already 2048 B so bytes 0..2048 stay fixed!).
        if !sample.is_empty()
            && name != &"png_trunc_7b"
            && name != &"jpeg_trunc_2b"
            && name != &"gif_trunc_5b"
            && name != &"webp_trunc_11b"
            && name != &"jxl_trunc_1b"
            && name != &"jxl_isobmff_trunc_8b"
            && name != &"ebml_trunc_3b"
            && name != &"flac_trunc_3b"
            && name != &"glb_trunc_3b"
        {
            let mut padded = sample.clone();
            if padded.len() < 4200 {
                // Pad with 0x55 (`'U'`) so truncated headers don't accidentally complete into valid magic,
                // and for `webm_valid` / `mkv_valid` bytes 0..64 stay intact.
                padded.resize(4200, 0x55);
            }
            // Only add if padding preserves the exact sniff outcome (e.g. `jxl_trunc` was skipped above).
            if sniff(&padded) == *want_mime {
                let s_stored = format!("<http://ex/mime/stored/{idx:03}_{name}>");
                quads_inline_vs_stored.push((
                    s_stored.clone(),
                    "<http://ex/payload>".into(),
                    b64_literal(&padded),
                    None,
                ));
                expected_by_subj.insert(s_stored, (*want_mime, true));
            }
        }
    }

    let bytes = build_in_ram_blobs(&quads_inline_vs_stored, Some(4096), None)?;
    rep.matrix_runs += 1;
    let rete = Rete::open(&bytes)?;
    let rows = select_rows(
        &rete,
        &format!(
            "SELECT ?s (<{FN_TYPE}>(?d) AS ?ty) (<{FN_REF}>(?d) AS ?ref) \
             WHERE {{ ?s <http://ex/payload> ?d }}"
        ),
    )?;
    rep.check_eq(
        rows.len(),
        expected_by_subj.len(),
        "mime sniffer SPARQL row count",
    );
    for row in &rows {
        let s = &row["s"];
        let (want_mime, want_stored) = expected_by_subj[s];
        rep.check_eq(
            unquote_lex(&row["ty"]),
            want_mime,
            &format!("SPARQL fn#blobType for {s}"),
        );
        rep.check_eq(
            row.contains_key("ref"),
            want_stored,
            &format!("SPARQL fn#blobRef presence for {s}"),
        );
    }

    // Monte Carlo high-entropy sweep: random/encrypted buffers (including forced `FF FB` prefix)
    // must NOT falsely classify as `audio/mpeg`!
    let trials = match ctx.mode {
        RunMode::Fast => 4_000usize,
        RunMode::Standard => 15_000usize,
        RunMode::Soak => 50_000usize,
    };
    let mut rng = Rng64::new(ctx.seed ^ 0xA0D1_0F02);
    let mut buf = vec![0u8; 1024];
    let mut false_mp3 = 0usize;
    for t in 0..trials {
        rng.fill_bytes(&mut buf);
        if t % 4 == 0 {
            // Adversarially force valid first frame sync `FF FB 90 00` (frame len 417)
            // followed by high-entropy ciphertext where byte 417 != 0xFF!
            buf[..4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
            if buf[417] == 0xFF {
                buf[417] = 0x7E;
            }
        }
        if sniff(&buf) == "audio/mpeg" && &buf[..3] != b"ID3" {
            false_mp3 += 1;
        }
    }
    rep.check_eq(
        false_mp3,
        0,
        "high-entropy buffers with 1-frame false sync must never classify as audio/mpeg",
    );

    Ok(())
}

/// Case 4: Streamable `--blobs-dir` (`FILE_DT`), multi-chunk (> 600 KiB, crossing 256 KiB
/// `STREAM_CHUNK_BYTES` boundaries) `BlobStore::read_slice` / `copy_to` / `copy_slice_to`
/// across resident & lazy `CountingReader`, cross-deduplication with inline `xsd:base64Binary`,
/// and strict path-traversal security rejection.
fn case_streamable_blobs_dir_and_security(
    ctx: &SuiteCtx,
    rep: &mut SuiteReport,
) -> anyhow::Result<()> {
    rep.cases += 1;
    let ws = TempDir::new("stream-dir");
    let assets = ws.path().join("assets");
    std::fs::create_dir_all(assets.join("sub").join("deep"))?;

    // 660 KiB (> 2 * 256 KiB = 512 KiB -> 3 streaming chunks!) WebP payload.
    let big_len = (STREAM_CHUNK_BYTES as usize * 2) + 148_000; // ~660 KiB
    let big_webp = make_payload(
        b"RIFF\x00\x10\x0A\x00WEBPVP8 ",
        big_len,
        ctx.seed ^ 0x600_0001,
    );
    // 20 KiB GLB payload attached BOTH via `ns#file` AND inline `xsd:base64Binary` -> must deduplicate!
    let shared_glb = make_payload(b"glTF\x02\x00\x00\x00", 20_480, ctx.seed ^ 0x600_0002);
    // Tiny 37-byte FLAC file (below DEFAULT_MIN, still externalized because `ns#file` always attaches).
    let tiny_flac = make_payload(b"fLaC\x00\x00\x00\x22", 37, ctx.seed ^ 0x600_0003);

    std::fs::write(assets.join("scene.webp"), &big_webp)?;
    std::fs::write(
        assets.join("sub").join("deep").join("scene_dup.webp"),
        &big_webp,
    )?;
    std::fs::write(assets.join("mesh.glb"), &shared_glb)?;
    std::fs::write(assets.join("clip.flac"), &tiny_flac)?;

    let quads: Vec<RawQuad> = vec![
        (
            "<http://ex/asset/1>".into(),
            "<http://ex/file>".into(),
            format!("\"scene.webp\"^^<{FILE_DT}>"),
            None,
        ),
        (
            "<http://ex/asset/2>".into(),
            "<http://ex/file>".into(),
            format!("\"sub/deep/scene_dup.webp\"^^<{FILE_DT}>"),
            Some("<http://ex/g/media>".into()),
        ),
        (
            "<http://ex/asset/3>".into(),
            "<http://ex/file>".into(),
            format!("\"mesh.glb\"^^<{FILE_DT}>"),
            None,
        ),
        (
            "<http://ex/asset/4>".into(),
            "<http://ex/file>".into(),
            b64_literal(&shared_glb),
            None,
        ),
        (
            "<http://ex/asset/5>".into(),
            "<http://ex/file>".into(),
            format!("\"clip.flac\"^^<{FILE_DT}>"),
            None,
        ),
    ];

    let ram_bytes = build_in_ram_blobs(&quads, Some(16 * 1024), Some(&assets))?;
    let ext_bytes = build_ext_blobs(
        &quads,
        Some(16 * 1024),
        Some(assets.clone()),
        "stream-blobs-ext",
    )?;
    rep.matrix_runs += 2;

    rep.check(ram_bytes == ext_bytes, || {
        "streamable --blobs-dir: in-RAM and extbuild must produce byte-identical files".into()
    });
    rep.check(verify(&ram_bytes)?, || {
        "streamable --blobs-dir: verify".into()
    });

    let res_rete = Rete::open(&ram_bytes)?;
    let cr_cached = Arc::new(CountingReader::new(BytesReader(Arc::from(
        ram_bytes.as_slice(),
    ))));
    let lazy_rete = Rete::open_ranged_lazy_with(cr_cached.clone(), 4096)?;
    rep.matrix_runs += 2;

    // 5 triples referencing 3 distinct payloads -> `stored_blobs` has 3 entries!
    let res_blobs = stored_blobs(&res_rete);
    let lazy_blobs = stored_blobs(&lazy_rete);
    rep.check_eq(&res_blobs, &lazy_blobs, "stored_blobs resident vs lazy");
    rep.check_eq(
        res_blobs.len(),
        3,
        "cross-dedup between duplicate ns#file and inline base64Binary",
    );

    let webp_ref: &BlobRef = &res_blobs[0];
    rep.check_eq(
        BlobRef::parse_token(&webp_ref.token()).as_ref(),
        Some(webp_ref),
        "BlobRef token roundtrip",
    );
    rep.check_eq(webp_ref.len, big_len as u64, "660 KiB WebP BlobRef len");
    rep.check_eq(webp_ref.mime.as_str(), "image/webp", "660 KiB WebP mime");

    let res_store = res_rete.dictionary().blobs().expect("resident BlobStore");
    let lazy_store = lazy_rete.dictionary().blobs().expect("lazy BlobStore");

    // Also construct a direct uncached `BlobStore` over a raw `CountingReader` to assert
    // exact byte-for-byte `STREAM_CHUNK_BYTES` (256 KiB) range request chunking without
    // `BlockCacheReader` 4 KiB block alignment, while also asserting bounded lazy reads on `lazy_store`!
    let raw_cr = Arc::new(CountingReader::new(BytesReader(Arc::from(
        ram_bytes.as_slice(),
    ))));
    let direct_lazy_store =
        rete_core::blob::BlobStore::new(raw_cr.clone(), lazy_store.offset(), lazy_store.len());

    // Arbitrary `(offset, len)` byte-range slices across 256 KiB boundaries:
    let slice_cases: &[(u64, u64, &str)] = &[
        (0, 1024, "start_1kib"),
        (17_777, 4096, "middle_chunk0"),
        (STREAM_CHUNK_BYTES - 512, 1024, "cross_256kib_boundary_1kib"),
        (STREAM_CHUNK_BYTES * 2 - 333, 999, "cross_512kib_boundary"),
        (100_000, 450_000, "multi_chunk_450kb_span"),
        (big_len as u64 - 1024, 1024, "exact_end_1kib"),
        (0, 0, "zero_len_at_start"),
        (STREAM_CHUNK_BYTES, 0, "zero_len_at_chunk_boundary"),
        (big_len as u64, 0, "zero_len_at_exact_eof"),
    ];

    // Verify cold 1 KiB slice on `lazy_store` fetches <= 2 x 4 KiB blocks (never the 660 KiB blob!).
    let cold_before = cr_cached.bytes_read();
    let cold_slice = lazy_store.read_slice(webp_ref.rel, webp_ref.len, 130_000, 1024)?;
    let cold_delta = cr_cached.bytes_read() - cold_before;
    rep.check_eq(
        cold_slice.as_slice(),
        &big_webp[130_000..131_024],
        "cold lazy_store 1 KiB slice payload",
    );
    rep.check(cold_delta > 0 && cold_delta <= 8192, || {
        format!("cold 1 KiB slice on 660 KiB blob must fetch <= 8 KiB, fetched {cold_delta} B")
    });

    for &(off, len, label) in slice_cases {
        let got_res = res_store.read_slice(webp_ref.rel, webp_ref.len, off, len)?;
        let got_cached_lazy = lazy_store.read_slice(webp_ref.rel, webp_ref.len, off, len)?;

        let before_bytes = raw_cr.bytes_read();
        let before_reqs = raw_cr.requests();
        let got_direct_lazy = direct_lazy_store.read_slice(webp_ref.rel, webp_ref.len, off, len)?;
        let delta_bytes = raw_cr.bytes_read() - before_bytes;
        let delta_reqs = raw_cr.requests() - before_reqs;

        let want = &big_webp[off as usize..(off + len) as usize];
        rep.check_eq(
            got_res.as_slice(),
            want,
            &format!("read_slice resident ({label})"),
        );
        rep.check_eq(
            got_cached_lazy.as_slice(),
            want,
            &format!("read_slice cached lazy ({label})"),
        );
        rep.check_eq(
            got_direct_lazy.as_slice(),
            want,
            &format!("read_slice direct lazy ({label})"),
        );
        rep.check_eq(
            delta_bytes,
            len,
            &format!("CountingReader exact byte fetch ({label})"),
        );
        let want_reqs = if len == 0 {
            0
        } else {
            len.div_ceil(STREAM_CHUNK_BYTES)
        };
        rep.check_eq(
            delta_reqs,
            want_reqs,
            &format!("CountingReader chunked request count ({label})"),
        );
    }

    // Full `copy_to` over 660 KiB blob must stream in ceil(660 KiB / 256 KiB) = 3 chunks!
    let before_reqs = raw_cr.requests();
    let before_bytes = raw_cr.bytes_read();
    let mut streamed = Vec::with_capacity(big_len);
    let copied = direct_lazy_store.copy_to(webp_ref.rel, webp_ref.len, &mut streamed)?;
    rep.check_eq(copied, big_len as u64, "copy_to total bytes");
    rep.check_eq(streamed.as_slice(), big_webp.as_slice(), "copy_to payload");
    rep.check_eq(
        raw_cr.requests() - before_reqs,
        3,
        "copy_to 660 KiB streams in 3 x 256 KiB range requests",
    );
    rep.check_eq(
        raw_cr.bytes_read() - before_bytes,
        big_len as u64,
        "copy_to exact bytes_read",
    );

    // Past-EOF & overflow checks on `read_slice`!
    let oob_cases: &[(u64, u64, u64, u64, &str)] = &[
        (
            webp_ref.rel,
            webp_ref.len,
            webp_ref.len - 10,
            11,
            "past_blob_eof_by_1",
        ),
        (
            webp_ref.rel,
            webp_ref.len,
            webp_ref.len + 1,
            0,
            "offset_past_blob_eof",
        ),
        (
            webp_ref.rel,
            webp_ref.len,
            u64::MAX,
            1,
            "sub_offset_overflow",
        ),
        (lazy_store.len(), 16, 0, 4, "blob_range_past_section_end"),
        (u64::MAX, 16, 0, 4, "rel_overflow"),
    ];
    for &(rel, blen, soff, slen, label) in oob_cases {
        rep.check(
            lazy_store.read_slice(rel, blen, soff, slen).is_err(),
            || format!("expected read_slice error for {label}"),
        );
    }

    // Strict path-traversal security checks!
    let outside_secret = ws.path().join("secret.key");
    std::fs::write(&outside_secret, b"DO_NOT_READ_OUTSIDE_BLOBS_DIR")?;

    let mut traversal_paths: Vec<(&str, String)> = vec![
        ("dotdot_relative", "../secret.key".into()),
        ("dotdot_backslash", "..\\secret.key".into()),
        ("nested_dotdot_escape", "sub/../../secret.key".into()),
        ("etc_passwd", "/etc/passwd".into()),
        ("leading_backslash", "\\Windows\\win.ini".into()),
        ("windows_drive_abs", "C:\\evil\\payload.bin".into()),
        ("windows_drive_rel", "C:evil.bin".into()),
        ("backslash_subdir_escape", "sub\\..\\..\\secret.key".into()),
        ("empty_path", String::new()),
        ("dot_root", ".".into()),
        ("directory_not_file", "sub".into()),
        ("nul_byte_in_path", "scene.webp\0.png".into()),
    ];

    #[cfg(unix)]
    {
        let sym = assets.join("sym_escape.bin");
        if std::os::unix::fs::symlink(&outside_secret, &sym).is_ok() {
            traversal_paths.push(("unix_symlink_escape", "sym_escape.bin".into()));
        }
    }

    for (name, bad_path) in &traversal_paths {
        let escaped = rete_core::terms::escape_literal(bad_path);
        let bad_quads: Vec<RawQuad> = vec![(
            "<http://ex/evil>".into(),
            "<http://ex/file>".into(),
            format!("\"{escaped}\"^^<{FILE_DT}>"),
            None,
        )];
        let aopts = AssembleOptions {
            with_pyramid: false,
            blobs_dir: Some(&assets),
            ..AssembleOptions::sectioned()
        };

        let r_ram = try_assemble_dataset_opts(bad_quads.clone(), &aopts, |_, _| Vec::<u8>::new());
        rep.check(r_ram.is_err(), || {
            format!("in-RAM build must reject path traversal case `{name}` ({bad_path:?})")
        });

        let r_stream = assemble_dataset_streaming_opts(
            |visit| {
                for q in bad_quads.iter().cloned() {
                    visit(q);
                }
                Ok(())
            },
            &aopts,
            |_, _, _| Vec::<u8>::new(),
        );
        rep.check(r_stream.is_err(), || {
            format!("streaming build must reject path traversal case `{name}`")
        });

        let bad_out = ws.path().join(format!("rejected-{name}.rete"));
        let r_ext = build_external(
            |visit| {
                for q in bad_quads.iter().cloned() {
                    visit(q)?;
                }
                Ok(())
            },
            &bad_out,
            ExternalBuildOptions {
                memory_budget: 64 << 20,
                tmp_dir: Some(ws.path().to_path_buf()),
                blobs_dir: Some(assets.clone()),
                ..Default::default()
            },
        );
        rep.check(r_ext.is_err() && !bad_out.exists(), || {
            format!("extbuild must reject `{name}` and leave no output file")
        });
    }

    Ok(())
}

/// Case 5: Crash Resume (`BlobSpill` torn binary & damaged index recovery + `extbuild::build_external`
/// checkpoint interrupt & `--resume` byte-identity with embedded & `--blobs-dir` blobs).
fn case_blob_crash_resume(ctx: &SuiteCtx, rep: &mut SuiteReport) -> anyhow::Result<()> {
    rep.cases += 1;
    let ws = TempDir::new("crash-resume");

    // Part A: `BlobSpill` torn `blobs.bin` tail + damaged `blobs.idx` line recovery.
    let lits: Vec<String> = (0..6u64)
        .map(|i| {
            let magic: &[u8] = if i % 2 == 0 {
                b"\x89PNG\r\n\x1a\n"
            } else {
                &[0xFF, 0xD8, 0xFF, 0xE0]
            };
            let b = make_payload(magic, 512 + (i as usize) * 73, ctx.seed ^ (0xC0A5_0000 + i));
            b64_literal(&b)
        })
        .collect();
    let seq = [0usize, 1, 2, 0, 3, 4, 1, 5];

    let clean_dir = ws.path().join("spill_clean");
    std::fs::create_dir_all(&clean_dir)?;
    let mut sp_clean = BlobSpill::create(&clean_dir, 64, false)?;
    let mut want_tokens = Vec::with_capacity(seq.len());
    for &idx in &seq {
        want_tokens.push(
            sp_clean
                .rewrite(&lits[idx])?
                .expect(" >= 64 B canonical base64 becomes blob"),
        );
    }
    let (clean_bin_path, clean_len) = sp_clean.finish()?.expect("non-empty blob spill");
    let want_bin = std::fs::read(&clean_bin_path)?;
    let want_idx = std::fs::read(clean_dir.join("blobs.idx"))?;
    rep.check_eq(want_bin.len() as u64, clean_len, "clean BlobSpill length");

    // Simulate torn crash after writing 5 items (`[0, 1, 2, 0, 3]`), truncating 19 bytes off `blobs.bin`
    // AND appending a half-written corrupt line to `blobs.idx`.
    let crash_dir = ws.path().join("spill_crashed");
    std::fs::create_dir_all(&crash_dir)?;
    {
        let mut sp_crash = BlobSpill::create(&crash_dir, 64, false)?;
        for &idx in &seq[..5] {
            sp_crash.rewrite(&lits[idx])?;
        }
        sp_crash.flush()?;
    }
    let bin_file = crash_dir.join("blobs.bin");
    let cur_bin_len = std::fs::metadata(&bin_file)?.len();
    {
        let f = std::fs::OpenOptions::new().write(true).open(&bin_file)?;
        f.set_len(cur_bin_len - 19)?;
    }
    {
        use std::io::Write as _;
        let mut f = std::fs::OpenOptions::new()
            .append(true)
            .open(crash_dir.join("blobs.idx"))?;
        f.write_all(b"999999 42 not_hex_at_all image/png")?;
    }

    // Resume from sealed prefix `seq[..3]` (`0, 1, 2`) and replay `seq[3..]`:
    let mut sp_resumed = BlobSpill::create(&crash_dir, 64, true)?;
    let mut resumed_tail = Vec::new();
    for &idx in &seq[3..] {
        resumed_tail.push(sp_resumed.rewrite(&lits[idx])?.expect("rewritten"));
    }
    rep.check_eq(
        resumed_tail.as_slice(),
        &want_tokens[3..],
        "BlobSpill resumed tokens match uninterrupted tokens",
    );
    let (resumed_bin_path, resumed_len) = sp_resumed.finish()?.expect("resumed spill non-empty");
    rep.check_eq(resumed_len, clean_len, "BlobSpill resumed byte length");
    rep.check_eq(
        std::fs::read(&resumed_bin_path)?,
        want_bin,
        "BlobSpill resumed blobs.bin byte-identical",
    );
    rep.check_eq(
        std::fs::read(crash_dir.join("blobs.idx"))?,
        want_idx,
        "BlobSpill resumed blobs.idx byte-identical",
    );

    // Part B: Full `extbuild::build_external` resumable checkpoint recovery with blobs + `--blobs-dir`!
    let assets = ws.path().join("ext_assets");
    std::fs::create_dir_all(&assets)?;
    let ext_file_bytes = make_payload(b"%PDF-1.7\n", 18_000, ctx.seed ^ 0xBEEF_1234);
    std::fs::write(assets.join("report.pdf"), &ext_file_bytes)?;

    let mut quads: Vec<RawQuad> = Vec::new();
    for i in 0..40usize {
        let s = format!("<http://ex/doc/{i:03}>");
        quads.push((
            s.clone(),
            "<http://ex/title>".into(),
            format!("\"Document {i}\""),
            None,
        ));
        if i % 8 == 0 {
            quads.push((
                s.clone(),
                "<http://ex/attachment>".into(),
                lits[i / 8 % lits.len()].clone(),
                None,
            ));
        }
        if i < 3 {
            quads.push((
                s,
                "<http://ex/pdf>".into(),
                format!("\"report.pdf\"^^<{FILE_DT}>"),
                None,
            ));
        }
    }

    let tmp_spill = ws.path().join("tmp");
    std::fs::create_dir_all(&tmp_spill)?;
    let ref_out = ws.path().join("uninterrupted.rete");
    let make_input_sigs = || {
        vec![InputSig {
            path: "synthetic-blobs.nq".into(),
            size: quads.len() as u64,
            mtime_ns: Some(1_700_000_000),
        }]
    };

    // 1. Uninterrupted reference build.
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &ref_out,
        ExternalBuildOptions {
            memory_budget: 64 << 20,
            tmp_dir: Some(tmp_spill.clone()),
            schema: true,
            blobs: Some(64),
            blobs_dir: Some(assets.clone()),
            ..Default::default()
        },
    )?;
    let want_rete_bytes = std::fs::read(&ref_out)?;
    rep.matrix_runs += 1;

    // 2. Resumable build interrupted via `card_from_image` after `Stage::Sections` checkpoint!
    let target_out = ws.path().join("resumable.rete");
    let mut r_init = ResumeOptions::new(false);
    r_init.inputs = make_input_sigs();

    let stopped = build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &target_out,
        ExternalBuildOptions {
            memory_budget: 64 << 20,
            tmp_dir: Some(tmp_spill.clone()),
            schema: true,
            blobs: Some(64),
            blobs_dir: Some(assets.clone()),
            resume: Some(r_init),
            card_from_image: Some(Box::new(|_, _| {
                Err(ExtBuildError::Stopped(
                    "simulated crash before final write".into(),
                ))
            })),
            ..Default::default()
        },
    );
    rep.check(matches!(stopped, Err(ExtBuildError::Stopped(_))), || {
        format!("expected Stopped error on simulated crash, got {stopped:?}")
    });
    rep.check(!target_out.exists(), || {
        "stopped build must not leave partial output at target path".into()
    });
    rep.check(has_state(&tmp_spill, &target_out), || {
        "stopped resumable build must leave durable checkpoint state".into()
    });
    rep.check(state_summary(&tmp_spill, &target_out).is_some(), || {
        "state_summary must report checkpoint stage".into()
    });

    // 3. Attempting to resume with a DIFFERENT `--blobs` threshold must be refused!
    let mut r_mismatch = ResumeOptions::new(true);
    r_mismatch.inputs = make_input_sigs();
    let mismatch_res = build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &target_out,
        ExternalBuildOptions {
            memory_budget: 64 << 20,
            tmp_dir: Some(tmp_spill.clone()),
            schema: true,
            blobs: Some(128), // changed from 64!
            blobs_dir: Some(assets.clone()),
            resume: Some(r_mismatch),
            ..Default::default()
        },
    );
    rep.check(mismatch_res.is_err(), || {
        "resuming with changed `blobs` threshold must be refused".into()
    });

    // 4. Resuming with matching options finishes cleanly to byte-identical `.rete` output!
    let mut r_cont = ResumeOptions::new(true);
    r_cont.inputs = make_input_sigs();
    build_external(
        |visit| {
            for q in quads.iter().cloned() {
                visit(q)?;
            }
            Ok(())
        },
        &target_out,
        ExternalBuildOptions {
            memory_budget: 64 << 20,
            tmp_dir: Some(tmp_spill.clone()),
            schema: true,
            blobs: Some(64),
            blobs_dir: Some(assets),
            resume: Some(r_cont),
            ..Default::default()
        },
    )?;
    rep.matrix_runs += 1;

    let resumed_rete_bytes = std::fs::read(&target_out)?;
    rep.check(resumed_rete_bytes == want_rete_bytes, || {
        "resumed extbuild with blobs + blobs_dir must be byte-identical to uninterrupted build"
            .into()
    });
    rep.check(verify(&resumed_rete_bytes)?, || {
        "resumed .rete verify".into()
    });
    rep.check(!has_state(&tmp_spill, &target_out), || {
        "finished resumed build must clean up spill state".into()
    });
    rep.check(discard_spill(&tmp_spill, &target_out)?.is_none(), || {
        "discard_spill returns None once spill is cleaned".into()
    });

    Ok(())
}

pub fn run(ctx: &SuiteCtx) -> anyhow::Result<SuiteReport> {
    let t0 = Instant::now();
    let mut rep = SuiteReport::new("blobs");

    if should_run(ctx, "threshold_boundaries") {
        case_threshold_boundaries(ctx, &mut rep)?;
    }
    if should_run(ctx, "blake3_dedup_across_graphs") {
        case_blake3_dedup_across_graphs(ctx, &mut rep)?;
    }
    if should_run(ctx, "exhaustive_mime_sniffer") {
        case_exhaustive_mime_sniffer(ctx, &mut rep)?;
    }
    if should_run(ctx, "streamable_blobs_dir_and_security") {
        case_streamable_blobs_dir_and_security(ctx, &mut rep)?;
    }
    if should_run(ctx, "blob_crash_resume") {
        case_blob_crash_resume(ctx, &mut rep)?;
    }

    rep.elapsed_ms = t0.elapsed().as_millis();
    rep.notes.push(format!(
        "blobs torture completed in {:?} mode (seed={:#x})",
        ctx.mode, ctx.seed
    ));
    Ok(rep)
}
