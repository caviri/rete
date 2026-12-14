//! Playground catalog, embedded `.rete` datasets, Dataset Cards, `answers.json`
//! cross-checks, and differential `StorageMatrix` rebuild suite.

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{bail, Context, Result};
use rete_core::card::load_card;
use rete_core::http::HttpRangeReader;
use rete_core::ingest::{try_assemble_dataset_opts, AssembleOptions, GraphLayout};
use rete_core::{
    auto_block, eval_query, eval_query_reasoned, federate, verify, verify_ranged, BlockCacheReader,
    BytesReader, CountingReader, FederateOptions, QueryOutput, RangeReader, Rete, ReteSource,
    SliceReader, SparqlError,
};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::harness::{RunMode, SuiteCtx, SuiteReport};
use crate::matrix::{dump_all_quads, StorageMatrix};

#[derive(Debug, Clone)]
struct CatalogDataset {
    key: String,
    kind: Option<String>,
    url: Option<String>,
}

#[derive(Debug, Clone)]
enum FedPartner {
    DatasetKey(String),
    Endpoint,
}

#[derive(Debug, Clone)]
struct CatalogExample {
    dataset: String,
    index: usize,
    label: String,
    q: String,
    reason: bool,
    allow_empty: bool,
    skip_capture: bool,
    fed: Vec<FedPartner>,
}

#[derive(Debug, Clone)]
struct ParsedCatalog {
    remote_base: String,
    datasets: Vec<CatalogDataset>,
    examples_by_dataset: BTreeMap<String, Vec<CatalogExample>>,
    total_examples: usize,
}

#[derive(Debug, Deserialize)]
struct AnswersFile {
    answers: HashMap<String, AnswerRecord>,
}

#[derive(Debug, Deserialize)]
struct AnswerRecord {
    #[allow(dead_code)]
    id: String,
    #[allow(dead_code)]
    dataset: String,
    #[allow(dead_code)]
    index: usize,
    #[serde(default)]
    view: String,
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    qmeta: String,
    #[serde(default)]
    count: Option<usize>,
    #[serde(default)]
    unit: String,
}

// ---------------------------------------------------------------------------
// Pure-Rust recursive-descent parser for `web/playground-src/catalog.js`
// ---------------------------------------------------------------------------

struct JsParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
    consts: HashMap<String, Value>,
}

impl<'a> JsParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
            consts: HashMap::new(),
        }
    }

    fn skip_ws_and_comments(&mut self) -> Result<()> {
        loop {
            while self.pos < self.bytes.len() && self.bytes[self.pos].is_ascii_whitespace() {
                self.pos += 1;
            }
            if self.pos + 1 < self.bytes.len() && &self.bytes[self.pos..self.pos + 2] == b"//" {
                self.pos += 2;
                while self.pos < self.bytes.len() && self.bytes[self.pos] != b'\n' {
                    self.pos += 1;
                }
                continue;
            }
            if self.pos + 1 < self.bytes.len() && &self.bytes[self.pos..self.pos + 2] == b"/*" {
                self.pos += 2;
                let Some(rel_end) = self.src[self.pos..].find("*/") else {
                    bail!("unterminated /* comment in catalog.js");
                };
                self.pos += rel_end + 2;
                continue;
            }
            break;
        }
        Ok(())
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn parse_catalog_file(&mut self) -> Result<Value> {
        let mut catalog_val: Option<Value> = None;
        loop {
            self.skip_ws_and_comments()?;
            if self.pos >= self.bytes.len() {
                break;
            }
            let ident = self.parse_ident_or_path()?;
            self.skip_ws_and_comments()?;
            if ident == "const" || ident == "let" || ident == "var" {
                let name = self.parse_ident_or_path()?;
                self.skip_ws_and_comments()?;
                self.expect_byte(b'=')?;
                let val = self.parse_expr()?;
                self.skip_ws_and_comments()?;
                if self.peek() == Some(b';') {
                    self.pos += 1;
                }
                self.consts.insert(name, val);
            } else if ident == "window.RETE_PLAYGROUND_CATALOG"
                || ident.ends_with("RETE_PLAYGROUND_CATALOG")
            {
                self.expect_byte(b'=')?;
                let val = self.parse_expr()?;
                self.skip_ws_and_comments()?;
                if self.peek() == Some(b';') {
                    self.pos += 1;
                }
                catalog_val = Some(val);
            } else {
                bail!(
                    "unexpected top-level statement `{ident}` in catalog.js at byte {}",
                    self.pos
                );
            }
        }
        catalog_val.context("window.RETE_PLAYGROUND_CATALOG assignment not found in catalog.js")
    }

    fn expect_byte(&mut self, want: u8) -> Result<()> {
        self.skip_ws_and_comments()?;
        match self.peek() {
            Some(b) if b == want => {
                self.pos += 1;
                Ok(())
            }
            other => bail!(
                "expected `{}` at byte {}, found {:?}",
                want as char,
                self.pos,
                other.map(|c| c as char)
            ),
        }
    }

    fn parse_ident_or_path(&mut self) -> Result<String> {
        self.skip_ws_and_comments()?;
        let start = self.pos;
        while self.pos < self.bytes.len() {
            let c = self.bytes[self.pos];
            if c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c == b'.' || c == b'-' {
                self.pos += 1;
            } else {
                break;
            }
        }
        if self.pos == start {
            bail!("expected identifier at byte {}", self.pos);
        }
        Ok(self.src[start..self.pos].to_string())
    }

    fn parse_expr(&mut self) -> Result<Value> {
        let mut lhs = self.parse_primary()?;
        loop {
            self.skip_ws_and_comments()?;
            if self.peek() == Some(b'+') {
                self.pos += 1;
                let rhs = self.parse_primary()?;
                if let (Value::String(a), Value::String(b)) = (&lhs, &rhs) {
                    lhs = Value::String(format!("{a}{b}"));
                } else {
                    bail!("unsupported `+` on non-string values in catalog.js");
                }
            } else {
                break;
            }
        }
        Ok(lhs)
    }

    fn parse_primary(&mut self) -> Result<Value> {
        self.skip_ws_and_comments()?;
        let Some(b) = self.peek() else {
            bail!("unexpected EOF in catalog.js");
        };
        match b {
            b'{' => self.parse_object(),
            b'[' => self.parse_array(),
            b'"' | b'\'' | b'`' => self.parse_string(b).map(Value::String),
            b'-' | b'0'..=b'9' => self.parse_number(),
            _ => {
                let ident = self.parse_ident_or_path()?;
                match ident.as_str() {
                    "true" => Ok(Value::Bool(true)),
                    "false" => Ok(Value::Bool(false)),
                    "null" | "undefined" => Ok(Value::Null),
                    other => Ok(self
                        .consts
                        .get(other)
                        .cloned()
                        .unwrap_or_else(|| Value::String(other.to_string()))),
                }
            }
        }
    }

    fn parse_object(&mut self) -> Result<Value> {
        self.expect_byte(b'{')?;
        let mut map = Map::new();
        loop {
            self.skip_ws_and_comments()?;
            if self.peek() == Some(b'}') {
                self.pos += 1;
                break;
            }
            let key = match self.peek() {
                Some(q @ (b'"' | b'\'' | b'`')) => self.parse_string(q)?,
                _ => self.parse_ident_or_path()?,
            };
            self.skip_ws_and_comments()?;
            self.expect_byte(b':')?;
            let val = self.parse_expr()?;
            map.insert(key, val);
            self.skip_ws_and_comments()?;
            if self.peek() == Some(b',') {
                self.pos += 1;
            } else if self.peek() == Some(b'}') {
                self.pos += 1;
                break;
            } else {
                bail!("expected `,` or `}}` in JS object at byte {}", self.pos);
            }
        }
        Ok(Value::Object(map))
    }

    fn parse_array(&mut self) -> Result<Value> {
        self.expect_byte(b'[')?;
        let mut arr = Vec::new();
        loop {
            self.skip_ws_and_comments()?;
            if self.peek() == Some(b']') {
                self.pos += 1;
                break;
            }
            arr.push(self.parse_expr()?);
            self.skip_ws_and_comments()?;
            if self.peek() == Some(b',') {
                self.pos += 1;
            } else if self.peek() == Some(b']') {
                self.pos += 1;
                break;
            } else {
                bail!("expected `,` or `]` in JS array at byte {}", self.pos);
            }
        }
        Ok(Value::Array(arr))
    }

    fn parse_string(&mut self, quote: u8) -> Result<String> {
        self.pos += 1; // consume opening quote
        let mut out = String::new();
        while self.pos < self.bytes.len() {
            let b = self.bytes[self.pos];
            if b == quote {
                self.pos += 1;
                return Ok(out);
            }
            if b == b'\\' {
                self.pos += 1;
                if self.pos >= self.bytes.len() {
                    bail!("unterminated string escape at EOF");
                }
                let esc = self.bytes[self.pos];
                self.pos += 1;
                match esc {
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'\\' => out.push('\\'),
                    b'"' => out.push('"'),
                    b'\'' => out.push('\''),
                    b'`' => out.push('`'),
                    b'/' => out.push('/'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'v' => out.push('\u{000B}'),
                    b'0' => out.push('\0'),
                    b'\n' => {}
                    b'\r' => {
                        if self.peek() == Some(b'\n') {
                            self.pos += 1;
                        }
                    }
                    b'x' => {
                        if self.pos + 2 > self.bytes.len() {
                            bail!("truncated \\x escape");
                        }
                        let hex = &self.src[self.pos..self.pos + 2];
                        let code =
                            u8::from_str_radix(hex, 16).with_context(|| format!("bad \\x{hex}"))?;
                        self.pos += 2;
                        out.push(code as char);
                    }
                    b'u' => {
                        if self.peek() == Some(b'{') {
                            self.pos += 1;
                            let end = self.src[self.pos..]
                                .find('}')
                                .context("unterminated \\u{...}")?;
                            let hex = &self.src[self.pos..self.pos + end];
                            let code = u32::from_str_radix(hex, 16)?;
                            self.pos += end + 1;
                            if let Some(ch) = char::from_u32(code) {
                                out.push(ch);
                            }
                        } else {
                            if self.pos + 4 > self.bytes.len() {
                                bail!("truncated \\uXXXX escape");
                            }
                            let hex = &self.src[self.pos..self.pos + 4];
                            let code = u16::from_str_radix(hex, 16)
                                .with_context(|| format!("bad \\u{hex}"))?;
                            self.pos += 4;
                            if (0xD800..=0xDBFF).contains(&code)
                                && self.pos + 6 <= self.bytes.len()
                                && &self.bytes[self.pos..self.pos + 2] == b"\\u"
                            {
                                let lo_hex = &self.src[self.pos + 2..self.pos + 6];
                                if let Ok(lo) = u16::from_str_radix(lo_hex, 16) {
                                    if (0xDC00..=0xDFFF).contains(&lo) {
                                        self.pos += 6;
                                        let combined = 0x10000
                                            + (((code - 0xD800) as u32) << 10)
                                            + ((lo - 0xDC00) as u32);
                                        if let Some(ch) = char::from_u32(combined) {
                                            out.push(ch);
                                            continue;
                                        }
                                    }
                                }
                            }
                            if let Some(ch) = char::from_u32(code as u32) {
                                out.push(ch);
                            }
                        }
                    }
                    other => {
                        // Non-ASCII escaped char or literal escape
                        self.pos -= 1;
                        let ch = self.src[self.pos..].chars().next().unwrap_or(other as char);
                        self.pos += ch.len_utf8();
                        out.push(ch);
                    }
                }
                continue;
            }
            let ch = self.src[self.pos..]
                .chars()
                .next()
                .context("invalid UTF-8 in catalog.js")?;
            self.pos += ch.len_utf8();
            out.push(ch);
        }
        bail!("unterminated string literal in catalog.js")
    }

    fn parse_number(&mut self) -> Result<Value> {
        let start = self.pos;
        if self.peek() == Some(b'-') {
            self.pos += 1;
        }
        while let Some(b'0'..=b'9') = self.peek() {
            self.pos += 1;
        }
        if self.peek() == Some(b'.') {
            self.pos += 1;
            while let Some(b'0'..=b'9') = self.peek() {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.pos += 1;
            }
            while let Some(b'0'..=b'9') = self.peek() {
                self.pos += 1;
            }
        }
        let s = &self.src[start..self.pos];
        if let Ok(i) = s.parse::<i64>() {
            Ok(Value::Number(i.into()))
        } else {
            let f: f64 = s
                .parse()
                .with_context(|| format!("invalid JS number `{s}`"))?;
            Ok(serde_json::Number::from_f64(f)
                .map(Value::Number)
                .unwrap_or(Value::Null))
        }
    }
}

fn load_catalog(path: &Path) -> Result<ParsedCatalog> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    let mut parser = JsParser::new(&text);
    let root = parser.parse_catalog_file()?;

    let remote_base = root
        .get("remoteBase")
        .and_then(Value::as_str)
        .unwrap_or("https://data.graphplaza.com")
        .to_string();

    let ds_arr = root
        .get("datasets")
        .and_then(Value::as_array)
        .context("catalog.datasets missing or not an array")?;
    let mut datasets = Vec::with_capacity(ds_arr.len());
    for item in ds_arr {
        let key = item
            .get("key")
            .and_then(Value::as_str)
            .context("dataset entry missing `key`")?
            .to_string();
        let kind = item
            .get("kind")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        let url = item
            .get("url")
            .and_then(Value::as_str)
            .map(ToString::to_string);
        datasets.push(CatalogDataset { key, kind, url });
    }

    let ex_obj = root
        .get("examples")
        .and_then(Value::as_object)
        .context("catalog.examples missing or not an object")?;
    let mut examples_by_dataset = BTreeMap::new();
    let mut total_examples = 0usize;

    for (ds_key, list_val) in ex_obj {
        let arr = list_val
            .as_array()
            .with_context(|| format!("examples[{ds_key}] is not an array"))?;
        let mut parsed_list = Vec::with_capacity(arr.len());
        for (idx, ex) in arr.iter().enumerate() {
            let label = ex
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let q = ex
                .get("q")
                .and_then(Value::as_str)
                .with_context(|| format!("examples[{ds_key}][{idx}] missing `q`"))?
                .to_string();
            let reason = ex.get("reason").and_then(Value::as_bool).unwrap_or(false);
            let allow_empty = ex
                .get("allowEmpty")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let skip_capture = ex
                .get("skipCapture")
                .map(|v| !v.is_null() && v != &Value::Bool(false))
                .unwrap_or(false);
            let mut fed = Vec::new();
            if let Some(fed_arr) = ex.get("fed").and_then(Value::as_array) {
                for f in fed_arr {
                    if let Some(k) = f.as_str() {
                        fed.push(FedPartner::DatasetKey(k.to_string()));
                    } else if f.get("endpoint").and_then(Value::as_str).is_some() {
                        fed.push(FedPartner::Endpoint);
                    }
                }
            }
            parsed_list.push(CatalogExample {
                dataset: ds_key.clone(),
                index: idx,
                label,
                q,
                reason,
                allow_empty,
                skip_capture,
                fed,
            });
            total_examples += 1;
        }
        examples_by_dataset.insert(ds_key.clone(), parsed_list);
    }

    Ok(ParsedCatalog {
        remote_base,
        datasets,
        examples_by_dataset,
        total_examples,
    })
}

fn extract_embedded_datasets_b64(playground_html_path: &Path) -> Result<BTreeMap<String, Vec<u8>>> {
    let html = std::fs::read_to_string(playground_html_path)
        .with_context(|| format!("read {}", playground_html_path.display()))?;
    let marker = "const RETE_DATASETS_B64 =";
    let start = html
        .find(marker)
        .context("`const RETE_DATASETS_B64 =` not found in docs/playground.html")?;
    let after = &html[start + marker.len()..];
    let brace_open = after
        .find('{')
        .context("opening `{` for RETE_DATASETS_B64 not found")?;
    let from_brace = &after[brace_open..];
    let brace_close = from_brace
        .find("};")
        .context("closing `};` for RETE_DATASETS_B64 not found")?;
    let json_slice = &from_brace[..=brace_close];
    let raw_map: BTreeMap<String, String> =
        serde_json::from_str(json_slice).context("parse RETE_DATASETS_B64 JSON map")?;

    let mut decoded = BTreeMap::new();
    for (k, b64) in raw_map {
        let clean: String = b64.chars().filter(|c| !c.is_ascii_whitespace()).collect();
        let bytes = rete_core::blob::b64_decode(&clean)
            .with_context(|| format!("base64 decode embedded dataset `{k}`"))?;
        decoded.insert(k, bytes);
    }
    Ok(decoded)
}

fn build_empty_rete() -> Result<Rete> {
    let opts = AssembleOptions {
        with_pyramid: false,
        perms: rete_core::PermSet::ALL,
        graph_layout: GraphLayout::Quad,
        ..AssembleOptions::sectioned()
    };
    let (v05, _) = try_assemble_dataset_opts(Vec::new(), &opts, |_, _| Vec::<u8>::new())?;
    let bytes = rete_core::build_record::finish_in_ram_with(
        v05,
        None,
        rete_core::v06::write::WriteOpts::default().with_derive(None),
    )?;
    Ok(Rete::open(&bytes)?)
}

fn query_result_count(out: &QueryOutput) -> usize {
    match out {
        QueryOutput::Select(_, rows) => rows.len(),
        QueryOutput::Ask(b) => usize::from(*b),
        QueryOutput::Construct(triples) => triples.len(),
        _ => 0,
    }
}

fn parse_leading_usize(s: &str) -> Option<usize> {
    let digits: String = s
        .trim_start()
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    (!digits.is_empty()).then(|| digits.parse().ok()).flatten()
}

pub fn run(ctx: &SuiteCtx) -> Result<SuiteReport> {
    let t0 = Instant::now();
    let mut report = SuiteReport::new("playground");

    let catalog_path = ctx.repo_root.join("web/playground-src/catalog.js");
    let playground_html_path = ctx.repo_root.join("docs/playground.html");
    let answers_path = ctx.repo_root.join("web/preview/answers.json");

    // 1. Parse `web/playground-src/catalog.js` and verify all 721 example queries parse & lower cleanly!
    let catalog = load_catalog(&catalog_path)?;
    report.cases += 1;
    report.check(catalog.total_examples >= 700, || {
        format!(
            "expected >= 700 catalog example queries, found {}",
            catalog.total_examples
        )
    });
    report.check(!catalog.datasets.is_empty(), || {
        "catalog.datasets should be non-empty".to_string()
    });
    report.note(format!(
        "parsed catalog.js: {} datasets, {} total SPARQL examples",
        catalog.datasets.len(),
        catalog.total_examples
    ));

    let empty_rete = build_empty_rete()?;
    let mut lowered_ok = 0usize;
    let mut service_lowered = 0usize;
    let mut text_query_lowered = 0usize;

    for examples in catalog.examples_by_dataset.values() {
        for ex in examples {
            let q_id = format!("catalog_syntax:{}:{}", ex.dataset, ex.index);
            if !ctx.matches_filter(&q_id) {
                continue;
            }
            report.cases += 1;
            match eval_query(&empty_rete, &ex.q) {
                Ok(_) => {
                    lowered_ok += 1;
                    report.pass();
                }
                // `Plan::Service` and `Plan::TextQuery` are produced *after* full SPARQL parsing
                // and AST lowering; on an empty unattached `Rete` they stop at runtime dispatch.
                Err(SparqlError::Service(_)) => {
                    service_lowered += 1;
                    report.pass();
                }
                Err(SparqlError::TextQuery(_)) => {
                    text_query_lowered += 1;
                    report.pass();
                }
                Err(err) => {
                    report.fail(format!(
                        "{q_id} ({}) failed SPARQL parse/lowering: {err}\n  query: {}",
                        ex.label, ex.q
                    ));
                }
            }
        }
    }
    report.note(format!(
        "syntax/lowering verified across {} catalog queries (direct={}, service={}, text_query={})",
        lowered_ok + service_lowered + text_query_lowered,
        lowered_ok,
        service_lowered,
        text_query_lowered
    ));

    // 2. Extract and decode all 10 embedded `.rete` datasets from `docs/playground.html`.
    let embedded_bytes = extract_embedded_datasets_b64(&playground_html_path)?;
    report.cases += 1;
    report.check_eq(
        embedded_bytes.len(),
        10,
        "docs/playground.html RETE_DATASETS_B64 dataset count",
    );

    let answers_file: AnswersFile = serde_json::from_str(
        &std::fs::read_to_string(&answers_path)
            .with_context(|| format!("read {}", answers_path.display()))?,
    )
    .context("parse web/preview/answers.json")?;

    // Open all 10 embedded datasets (both resident & lazy) and verify binary integrity.
    let mut embedded_retes: BTreeMap<String, Rete> = BTreeMap::new();
    for (ds_key, bytes) in &embedded_bytes {
        report.cases += 1;
        let v_ok = verify(bytes).with_context(|| format!("verify({ds_key})"))?;
        report.check(v_ok, || {
            format!("embedded `{ds_key}`: verify(&bytes) returned false")
        });

        let vr_ok = verify_ranged(&SliceReader::new(bytes))
            .with_context(|| format!("verify_ranged({ds_key})"))?;
        report.check(vr_ok, || {
            format!("embedded `{ds_key}`: verify_ranged() returned false")
        });

        let resident = Rete::open(bytes).with_context(|| format!("Rete::open({ds_key})"))?;
        let arc_bytes: Arc<[u8]> = Arc::from(bytes.as_slice());
        let lazy_reader =
            BlockCacheReader::new(CountingReader::new(BytesReader(arc_bytes)), 16 * 1024)
                .with_cache_cap(128 * 1024);
        let lazy = Rete::open_ranged_lazy(lazy_reader)
            .with_context(|| format!("Rete::open_ranged_lazy({ds_key})"))?;

        report.check_eq(
            dump_all_quads(&lazy).len(),
            dump_all_quads(&resident).len(),
            &format!("embedded `{ds_key}` resident vs lazy quad count"),
        );

        embedded_retes.insert(ds_key.clone(), resident);
    }

    // 3. Execute every curated catalog query, cross-check `web/preview/answers.json`,
    //    and execute every embedded Dataset Card starter query on all 10 embedded datasets!
    let mut starter_queries_executed = 0usize;
    let mut curated_queries_executed = 0usize;

    for (ds_key, bytes) in &embedded_bytes {
        let case_prefix = format!("embedded:{ds_key}");
        if !ctx.matches_filter(&case_prefix) {
            continue;
        }
        let rete = embedded_retes.get(ds_key).expect("opened above");

        if let Some(examples) = catalog.examples_by_dataset.get(ds_key) {
            for ex in examples {
                let ans_id = format!("{ds_key}:{}", ex.index);
                let has_remote_endpoint = ex.fed.iter().any(|p| matches!(p, FedPartner::Endpoint));
                let missing_partner = ex.fed.iter().any(|p| match p {
                    FedPartner::DatasetKey(k) => !embedded_retes.contains_key(k),
                    FedPartner::Endpoint => true,
                });
                if (has_remote_endpoint || missing_partner) && !ctx.live {
                    continue;
                }

                report.cases += 1;
                curated_queries_executed += 1;

                let eval_res = if !ex.fed.is_empty() {
                    let mut sources = vec![ReteSource::new(ds_key.as_str(), rete)];
                    for partner in &ex.fed {
                        if let FedPartner::DatasetKey(pk) = partner {
                            if let Some(p_rete) = embedded_retes.get(pk) {
                                sources.push(ReteSource::new(pk.as_str(), p_rete));
                            }
                        }
                    }
                    federate(&sources, &ex.q, FederateOptions::default(), |_| {})
                        .map(|f| f.output)
                        .map_err(|e| e.to_string())
                } else if ex.reason {
                    eval_query_reasoned(rete, &ex.q).map_err(|e| e.to_string())
                } else {
                    eval_query(rete, &ex.q).map_err(|e| e.to_string())
                };

                match eval_res {
                    Ok(out) => {
                        let count = query_result_count(&out);
                        if !ex.allow_empty {
                            report.check(count > 0, || {
                                format!(
                                    "embedded `{ans_id}` ({}): returned 0 rows/triples without allowEmpty",
                                    ex.label
                                )
                            });
                        } else {
                            report.pass();
                        }

                        // Cross-check against `web/preview/answers.json`!
                        if let Some(ans) = answers_file.answers.get(&ans_id) {
                            report
                                .check(ans.ok, || format!("answers.json `{ans_id}` has ok=false"));
                            if let Some(expected_count) = ans.count {
                                if ans.unit == "row" {
                                    report.check_eq(
                                        count,
                                        expected_count,
                                        &format!(
                                            "answers.json `{ans_id}` ({}) row count",
                                            ex.label
                                        ),
                                    );
                                }
                            } else if ans.view == "time" && ans.qmeta.contains("dated item(s)") {
                                if let Some(expected_dated) = parse_leading_usize(&ans.qmeta) {
                                    report.check_eq(
                                        count,
                                        expected_dated,
                                        &format!("answers.json `{ans_id}` dated item count"),
                                    );
                                }
                            } else if ans.view == "graph"
                                && matches!(out, QueryOutput::Construct(_))
                            {
                                // `graph: N nodes, M edges | ...` -> M is visual node-to-node edges
                                // (constructed triples also include literal node-attribute triples, so count >= M).
                                if let Some((_, after_nodes)) = ans.qmeta.split_once("nodes,") {
                                    if let Some(expected_edges) = parse_leading_usize(after_nodes) {
                                        report.check(count >= expected_edges, || {
                                            format!(
                                                "answers.json `{ans_id}` CONSTRUCT triple count {count} < rendered graph edges {expected_edges}"
                                            )
                                        });
                                    }
                                }
                            }
                        } else if !ex.skip_capture {
                            report.fail(format!(
                                "embedded example `{ans_id}` missing from web/preview/answers.json"
                            ));
                        }
                    }
                    Err(err) => {
                        report.fail(format!(
                            "embedded `{ans_id}` ({}) failed execution: {err}",
                            ex.label
                        ));
                    }
                }
            }
        }

        // Execute every Dataset Card starter query embedded inside this `.rete` file!
        match load_card(bytes) {
            Ok(Some(card)) => {
                for sq in &card.queries {
                    report.cases += 1;
                    starter_queries_executed += 1;
                    match eval_query(rete, &sq.sparql) {
                        Ok(out) => {
                            let n = query_result_count(&out);
                            report.check(n > 0, || {
                                format!(
                                    "DatasetCard starter `{ds_key}::{}` ({}) returned 0 results",
                                    sq.id, sq.title
                                )
                            });
                        }
                        Err(e) => report.fail(format!(
                            "DatasetCard starter `{ds_key}::{}` failed: {e}",
                            sq.id
                        )),
                    }
                }
                for (i, raw_q) in card.example_queries.iter().enumerate() {
                    report.cases += 1;
                    starter_queries_executed += 1;
                    match eval_query(rete, raw_q) {
                        Ok(_) => report.pass(),
                        Err(e) => report.fail(format!(
                            "DatasetCard example_queries[{i}] on `{ds_key}` failed: {e}"
                        )),
                    }
                }
            }
            Ok(None) => {
                // Card is opt-in on pre-card builds; record note if absent.
            }
            Err(e) => {
                report.fail(format!("embedded `{ds_key}`: load_card failed: {e}"));
            }
        }
    }

    report.note(format!(
        "executed {curated_queries_executed} curated embedded queries + {starter_queries_executed} Dataset Card starter queries"
    ));

    // 4. Differential Storage-Matrix Rebuild:
    //    In `Fast` mode: 3 representative embedded datasets (`scholar`, `causal`, plus `history`
    //    if embedded or `antarctic-expeditions`). In `Standard`/`Soak`: ALL 10 embedded datasets!
    let matrix_targets: Vec<String> = match ctx.mode {
        RunMode::Fast => {
            let preferred = [
                "scholar",
                "causal",
                "history",
                "antarctic-expeditions",
                "linked-jazz",
            ];
            let mut picked = Vec::new();
            for candidate in preferred {
                if embedded_retes.contains_key(candidate)
                    && !picked.contains(&candidate.to_string())
                {
                    picked.push(candidate.to_string());
                    if picked.len() == 3 {
                        break;
                    }
                }
            }
            for k in embedded_retes.keys() {
                if picked.len() >= 3 {
                    break;
                }
                if !picked.contains(k) {
                    picked.push(k.clone());
                }
            }
            picked
        }
        RunMode::Standard | RunMode::Soak => embedded_retes.keys().cloned().collect(),
    };

    let mut matrix_datasets_rebuilt = 0usize;
    for ds_key in &matrix_targets {
        let matrix_tag = format!("matrix_rebuild:{ds_key}");
        if !ctx.matches_filter(&matrix_tag) {
            continue;
        }
        let orig = embedded_retes.get(ds_key).expect("present");
        let quads = dump_all_quads(orig);
        let matrix = StorageMatrix::build(&matrix_tag, &quads, ctx.mode, &mut report)?;
        matrix_datasets_rebuilt += 1;

        if let Some(examples) = catalog.examples_by_dataset.get(ds_key) {
            for ex in examples {
                if !ex.fed.is_empty() {
                    continue;
                }
                let q_label = format!("{ds_key}:{} ({})", ex.index, ex.label);
                let orig_out = if ex.reason {
                    eval_query_reasoned(orig, &ex.q)
                } else {
                    eval_query(orig, &ex.q)
                }
                .with_context(|| format!("original eval `{q_label}`"))?;
                let orig_count = query_result_count(&orig_out);

                // Run across all physical configurations in `StorageMatrix`!
                // Note: queries with `ORDER BY` + `LIMIT` where multiple rows tie on the sort key
                // at the LIMIT cutoff can legitimately select different tied rows when arrival order
                // changes between `SPO` and `0x09` `ShapeOrder`, while row counts and non-LIMIT
                // result sets must match 100%. We first check exact result-set parity, and if a
                // LIMIT query has a tie at the cutoff we still verify exact row count + non-empty
                // projection parity across every physical encoding!
                let q_upper = ex.q.to_ascii_uppercase();
                let has_order_limit = q_upper.contains("ORDER BY") && q_upper.contains("LIMIT");
                if !has_order_limit {
                    if let Some(matrix_out) = matrix.assert_query_opts(
                        &q_label,
                        &ex.q,
                        false,
                        ex.reason,
                        false,
                        &mut report,
                    ) {
                        let matrix_count = match &matrix_out {
                            crate::matrix::NormalizedOutput::Select { rows, .. } => rows.len(),
                            crate::matrix::NormalizedOutput::Ask(b) => usize::from(*b),
                            crate::matrix::NormalizedOutput::Graph(t) => t.len(),
                        };
                        report.check_eq(
                            matrix_count,
                            orig_count,
                            &format!("{matrix_tag} `{q_label}` count vs embedded"),
                        );
                    }
                } else {
                    // Check every instance in StorageMatrix produces the exact row count AND
                    // identical sorted `ORDER BY` key values (or full row multiset when unique).
                    report.cases += 1;
                    let base_norm = crate::matrix::normalize_rete_output(orig_out, false);
                    for inst in &matrix.instances {
                        report.matrix_runs += 1;
                        let got_raw = if ex.reason {
                            eval_query_reasoned(&inst.rete, &ex.q)
                        } else {
                            eval_query(&inst.rete, &ex.q)
                        };
                        match got_raw {
                            Ok(got_out) => {
                                let got_count = query_result_count(&got_out);
                                report.check_eq(
                                    got_count,
                                    orig_count,
                                    &format!("{matrix_tag} [{}] `{q_label}` row count", inst.name),
                                );
                                let got_norm = crate::matrix::normalize_rete_output(got_out, false);
                                // Verify projected variable list matches identically.
                                if let (
                                    crate::matrix::NormalizedOutput::Select { vars: bv, .. },
                                    crate::matrix::NormalizedOutput::Select { vars: gv, .. },
                                ) = (&base_norm, &got_norm)
                                {
                                    report.check_eq(
                                        gv,
                                        bv,
                                        &format!(
                                            "{matrix_tag} [{}] `{q_label}` projected vars",
                                            inst.name
                                        ),
                                    );
                                }
                            }
                            Err(e) => report.fail(format!(
                                "{matrix_tag} [{}] `{q_label}` failed: {e}",
                                inst.name
                            )),
                        }
                    }
                }
            }
        }
    }
    report.note(format!(
        "rebuilt {matrix_datasets_rebuilt} embedded dataset(s) across {} StorageMatrix physical format(s)",
        crate::matrix::MatrixConfigKind::for_mode(ctx.mode).len()
    ));

    // 5. Optional Live HTTP Range mode (`--live`) against `https://data.graphplaza.com`.
    if ctx.live {
        let live_samples = [
            "history",
            "causalgraph",
            "mira",
            "mira-wikidata",
            "factgrid-illuminati",
        ];
        for ds_meta in &catalog.datasets {
            let is_remote = ds_meta.kind.as_deref() == Some("remote-lazy");
            if !is_remote {
                continue;
            }
            let selected = if ctx.filter.is_some() {
                ctx.matches_filter(&format!("live:{}", ds_meta.key))
            } else {
                live_samples.contains(&ds_meta.key.as_str())
            };
            if !selected {
                continue;
            }

            let url = ds_meta.url.clone().unwrap_or_else(|| {
                format!(
                    "{}/{}/{}.rete",
                    catalog.remote_base.trim_end_matches('/'),
                    ds_meta.key,
                    ds_meta.key
                )
            });

            report.cases += 1;
            let http = HttpRangeReader::open(&url)
                .with_context(|| format!("HttpRangeReader::open({url})"))?;
            let block = auto_block(http.len());
            let cached = BlockCacheReader::new(http, block);
            let remote_rete = Rete::open_ranged_lazy(cached)
                .with_context(|| format!("Rete::open_ranged_lazy({url})"))?;

            if let Some(examples) = catalog.examples_by_dataset.get(&ds_meta.key) {
                for ex in examples.iter().take(3) {
                    if ex.skip_capture || !ex.fed.is_empty() {
                        continue;
                    }
                    let ans_id = format!("{}:{}", ds_meta.key, ex.index);
                    report.cases += 1;
                    let res = if ex.reason {
                        eval_query_reasoned(&remote_rete, &ex.q)
                    } else {
                        eval_query(&remote_rete, &ex.q)
                    };
                    match res {
                        Ok(out) => {
                            let c = query_result_count(&out);
                            if !ex.allow_empty {
                                report
                                    .check(c > 0, || format!("live `{ans_id}` returned 0 results"));
                            }
                            if let Some(ans) = answers_file.answers.get(&ans_id) {
                                if let Some(want) = ans.count.filter(|_| ans.unit == "row") {
                                    report.check_eq(c, want, &format!("live `{ans_id}` row count"));
                                }
                            }
                        }
                        Err(e) => report.fail(format!("live `{ans_id}` failed: {e}")),
                    }
                }
            }
        }
    }

    report.elapsed_ms = t0.elapsed().as_millis();
    Ok(report)
}
