//! `rete` for DuckDB: SQL over `.rete` graph files, local or over HTTP.
//!
//! ```sql
//! LOAD 'rete.duckdb_extension';
//! SELECT * FROM 'data/tpch.rete' LIMIT 5;                       -- triples (replacement scan)
//! SELECT * FROM rete_triples('g.rete', p := 'http://…/name');    -- one predicate
//! SELECT * FROM rete_sparql('g.rete', 'SELECT ?s ?n WHERE { … }'); -- a SPARQL query as a table
//! SELECT * FROM rete_tables('g.rete');                           -- classes seen as tables
//! SELECT * FROM rete_columns('g.rete');                          -- predicates seen as columns
//! SELECT l_returnflag, sum(l_quantity)
//!   FROM rete_table('tpch.rete', 'lineitem') GROUP BY 1;         -- a class as a table
//! SELECT * FROM rete_stats('g.rete');                            -- bytes and requests so far
//! ```
//!
//! Written against DuckDB's C API v1 (the `C_STRUCT` ABI, minimum v1.2.0) through
//! the `duckdb` crate's `loadable-extension` feature, so one binary loads in
//! every DuckDB from that version on. Nothing here is specific to a dataset:
//! tables and columns come from the Dataset Card, or from the graph when the
//! file has none.

use std::collections::HashMap;
use std::error::Error;
use std::ffi::{c_char, c_void, CStr, CString};
use std::io;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Instant;

use duckdb::core::{DataChunkHandle, FlatVector, Inserter, LogicalTypeHandle, LogicalTypeId};
use duckdb::vtab::{BindInfo, InitInfo, TableFunctionInfo, VTab};
use duckdb::{ffi, Connection};
use rete_core::columnar::{
    query_triples_projected, ColData, ColType, ColVec, ColumnCursor, ProjectedCol,
    ProjectedTripleBatch, TextMode,
};
use rete_core::{
    eval_query, eval_select_rows, terms, Binding, BlockCacheReader, CountingReader, QueryOpts,
    QueryOutput, RangeReader, Rete, SelectRows, SparqlError,
};

type Res<T> = Result<T, Box<dyn Error>>;

/// Rows per DataChunk (DuckDB's STANDARD_VECTOR_SIZE).
const CHUNK: usize = 2048;
/// Rows `rete_sparql` decodes at bind to choose its column types. They are kept
/// and emitted first, so the sample is never decoded twice.
const SAMPLE: usize = 5 * CHUNK;
const XSD: &str = "http://www.w3.org/2001/XMLSchema#";
const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ------------------------------------------------------------------ opening

/// Positional reads on a local file: the engine asks for byte ranges, never the
/// whole file.
struct LocalReader {
    file: std::fs::File,
    len: u64,
}

impl RangeReader for LocalReader {
    fn len(&self) -> u64 {
        self.len
    }
    fn is_local(&self) -> bool {
        true
    }
    fn read_at(&self, offset: u64, len: u64) -> io::Result<Vec<u8>> {
        if offset.checked_add(len).is_none_or(|end| end > self.len) {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "read past the end of the file",
            ));
        }
        let mut buf = vec![0u8; len as usize];
        read_exact_at(&self.file, &mut buf, offset)?;
        Ok(buf)
    }
}

#[cfg(unix)]
fn read_exact_at(f: &std::fs::File, buf: &mut [u8], offset: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    f.read_exact_at(buf, offset)
}

#[cfg(windows)]
fn read_exact_at(f: &std::fs::File, buf: &mut [u8], offset: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut done = 0;
    while done < buf.len() {
        let n = f.seek_read(&mut buf[done..], offset + done as u64)?;
        if n == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        done += n;
    }
    Ok(())
}

type Shared = Arc<dyn RangeReader + Send + Sync>;

/// A ceiling on the bytes read from one remote file (`RETE_MAX_REMOTE_MB`), so
/// a query that would stream a multi-GB graph fails instead.
struct Budget {
    inner: Shared,
    max: u64,
    used: AtomicU64,
    tripped: AtomicBool,
}

impl Budget {
    fn charge(&self, n: u64) -> io::Result<()> {
        let used = self.used.fetch_add(n, Ordering::Relaxed) + n;
        if used > self.max {
            self.tripped.store(true, Ordering::Relaxed);
            return Err(io::Error::other("RETE_MAX_REMOTE_MB exceeded"));
        }
        Ok(())
    }
}

impl RangeReader for Budget {
    fn len(&self) -> u64 {
        self.inner.len()
    }
    fn is_local(&self) -> bool {
        self.inner.is_local()
    }
    fn concurrency(&self) -> usize {
        self.inner.concurrency()
    }
    fn resident_prefix(&self) -> u64 {
        self.inner.resident_prefix()
    }
    fn read_at(&self, offset: u64, len: u64) -> io::Result<Vec<u8>> {
        self.charge(len)?;
        self.inner.read_at(offset, len)
    }
    fn read_many(&self, ranges: &[(u64, u64)]) -> io::Result<Vec<Vec<u8>>> {
        self.charge(ranges.iter().map(|r| r.1).sum())?;
        self.inner.read_many(ranges)
    }
    fn read_many_scattered(&self, ranges: &[(u64, u64)]) -> io::Result<Vec<Vec<u8>>> {
        self.charge(ranges.iter().map(|r| r.1).sum())?;
        self.inner.read_many_scattered(ranges)
    }
}

/// One open file, shared by every query of the process that names it, so the
/// decoded dictionary chunks, index tiles and block cache are reused.
struct Graph {
    rete: Rete,
    reader: Arc<CountingReader<Shared>>,
    remote: bool,
    budget: Option<Arc<Budget>>,
    catalog: OnceLock<Arc<Catalog>>,
    kinds: Mutex<HashMap<String, Kind>>,
    max_values: OnceLock<HashMap<String, u32>>,
}

impl Graph {
    /// Failure flags are per call: reset before, checked after.
    fn begin(&self) {
        self.rete.reset_load_failures();
    }
    fn check(&self) -> Res<()> {
        if let Some(b) = &self.budget {
            if b.tripped.load(Ordering::Relaxed) {
                return Err(format!(
                    "rete: stopped after {} MB, the RETE_MAX_REMOTE_MB budget for this file",
                    b.max >> 20
                )
                .into());
            }
        }
        if self.rete.index_incomplete() {
            return Err("rete: a range fetch failed mid-query; refusing to return incomplete results, retry".into());
        }
        Ok(())
    }
}

/// `RETE_DUCKDB_TRACE`: one stderr line per scan with where its time went.
fn trace_on() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var_os("RETE_DUCKDB_TRACE").is_some())
}

static GRAPHS: OnceLock<Mutex<HashMap<String, Arc<Graph>>>> = OnceLock::new();

fn is_url(src: &str) -> bool {
    src.starts_with("http://") || src.starts_with("https://")
}

fn open_graph(src: &str) -> Res<Arc<Graph>> {
    // A local file that changed on disk is a new key.
    let key = if is_url(src) {
        src.to_string()
    } else {
        let m = std::fs::metadata(src).map_err(|e| format!("rete: cannot open {src}: {e}"))?;
        let mtime = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        format!("{src}\u{0}{}\u{0}{mtime}", m.len())
    };
    let cache = GRAPHS.get_or_init(Default::default);
    if let Some(g) = lock(cache).get(&key) {
        return Ok(g.clone());
    }
    let mut budget = None;
    let reader: Shared = if is_url(src) {
        let policy = rete_core::http::FetchPolicy::from_env();
        let http: Shared = Arc::new(
            rete_core::http::HttpRangeReader::open_with_headers(src, Vec::new(), policy)
                .map_err(|e| format!("rete: cannot open {src}: {e}"))?,
        );
        match std::env::var("RETE_MAX_REMOTE_MB")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
        {
            Some(mb) => {
                let b = Arc::new(Budget {
                    inner: http,
                    max: mb << 20,
                    used: AtomicU64::new(0),
                    tripped: AtomicBool::new(false),
                });
                budget = Some(b.clone());
                b
            }
            None => http,
        }
    } else {
        let file = std::fs::File::open(src).map_err(|e| format!("rete: cannot open {src}: {e}"))?;
        let len = file.metadata()?.len();
        Arc::new(LocalReader { file, len })
    };
    let len = reader.len();
    let counting = Arc::new(CountingReader::new(reader));
    let cached = Arc::new(BlockCacheReader::new(
        counting.clone(),
        rete_core::auto_block(len),
    ));
    let rete =
        Rete::open_ranged_lazy(cached).map_err(|e| format!("rete: cannot open {src}: {e}"))?;
    let g = Arc::new(Graph {
        rete,
        reader: counting,
        remote: is_url(src),
        budget,
        catalog: OnceLock::new(),
        kinds: Mutex::new(HashMap::new()),
        max_values: OnceLock::new(),
    });
    lock(cache).insert(key, g.clone());
    Ok(g)
}

// ------------------------------------------------------------------ values

/// The SQL type a column gets.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Kind {
    Varchar,
    Bigint,
    Double,
    Boolean,
    Date,
    Timestamp,
}

impl Kind {
    fn logical(self) -> LogicalTypeHandle {
        LogicalTypeHandle::from(match self {
            Kind::Varchar => LogicalTypeId::Varchar,
            Kind::Bigint => LogicalTypeId::Bigint,
            Kind::Double => LogicalTypeId::Double,
            Kind::Boolean => LogicalTypeId::Boolean,
            Kind::Date => LogicalTypeId::Date,
            Kind::Timestamp => LogicalTypeId::Timestamp,
        })
    }
    fn sql(self) -> &'static str {
        match self {
            Kind::Varchar => "VARCHAR",
            Kind::Bigint => "BIGINT",
            Kind::Double => "DOUBLE",
            Kind::Boolean => "BOOLEAN",
            Kind::Date => "DATE",
            Kind::Timestamp => "TIMESTAMP",
        }
    }
}

/// The type two values of one column share: integers widen to doubles, any
/// other mix is text.
fn join(a: Option<Kind>, b: Kind) -> Kind {
    match a {
        None => b,
        Some(a) if a == b => a,
        Some(Kind::Bigint) if b == Kind::Double => Kind::Double,
        Some(Kind::Double) if b == Kind::Bigint => Kind::Double,
        _ => Kind::Varchar,
    }
}

/// A parsed non-text value, already in DuckDB's physical representation.
#[derive(Clone, Copy)]
enum Cell {
    I(i64),
    F(f64),
    B(bool),
    /// days since 1970-01-01
    D(i32),
    /// microseconds since 1970-01-01T00:00:00Z
    T(i64),
}

/// What one term is: its kind, and its value when the kind is not text. A
/// literal whose lexical form does not parse as its datatype is text.
fn classify(tok: &str) -> (Kind, Option<Cell>) {
    if !terms::is_literal(tok) {
        return (Kind::Varchar, None);
    }
    let Some(dt) = terms::literal_datatype(tok) else {
        return (Kind::Varchar, None);
    };
    let Some(local) = dt.strip_prefix(XSD) else {
        return (Kind::Varchar, None);
    };
    let kind = match local {
        "integer" | "int" | "long" | "short" | "byte" | "nonNegativeInteger"
        | "positiveInteger" | "negativeInteger" | "nonPositiveInteger" | "unsignedLong"
        | "unsignedInt" | "unsignedShort" | "unsignedByte" => Kind::Bigint,
        "decimal" | "double" | "float" => Kind::Double,
        "boolean" => Kind::Boolean,
        "date" => Kind::Date,
        "dateTime" | "dateTimeStamp" => Kind::Timestamp,
        _ => return (Kind::Varchar, None),
    };
    let lex = terms::literal_lexical(tok).unwrap_or_default();
    match parse(kind, lex.trim()) {
        Some(cell) => (kind, Some(cell)),
        None => (Kind::Varchar, None),
    }
}

fn parse(kind: Kind, s: &str) -> Option<Cell> {
    match kind {
        Kind::Bigint => s.strip_prefix('+').unwrap_or(s).parse().ok().map(Cell::I),
        Kind::Double => match s {
            "INF" | "+INF" => Some(f64::INFINITY),
            "-INF" => Some(f64::NEG_INFINITY),
            "NaN" => Some(f64::NAN),
            _ if s
                .bytes()
                .all(|b| b.is_ascii_digit() || b"+-.eE".contains(&b)) =>
            {
                s.parse().ok()
            }
            _ => None,
        }
        .map(Cell::F),
        Kind::Boolean => match s {
            "true" | "1" => Some(Cell::B(true)),
            "false" | "0" => Some(Cell::B(false)),
            _ => None,
        },
        Kind::Date => {
            let (days, rest) = parse_date(s)?;
            // A time zone on a date does not move the day.
            tz_offset(rest)?;
            Some(Cell::D(i32::try_from(days).ok()?))
        }
        Kind::Timestamp => {
            let (days, rest) = parse_date(s)?;
            let rest = rest.strip_prefix('T')?;
            let b = rest.as_bytes();
            if b.len() < 8 || b[2] != b':' || b[5] != b':' {
                return None;
            }
            let (h, m, sec): (i64, i64, i64) = (
                rest[0..2].parse().ok()?,
                rest[3..5].parse().ok()?,
                rest[6..8].parse().ok()?,
            );
            if h > 24 || m > 59 || sec > 60 {
                return None;
            }
            let mut rest = &rest[8..];
            let mut micros = 0i64;
            if let Some(frac) = rest.strip_prefix('.') {
                let digits = frac.bytes().take_while(u8::is_ascii_digit).count();
                if digits == 0 {
                    return None;
                }
                let mut scale = 100_000i64;
                for c in frac[..digits].bytes().take(6) {
                    micros += i64::from(c - b'0') * scale;
                    scale /= 10;
                }
                rest = &frac[digits..];
            }
            let offset_s = tz_offset(rest)?;
            let secs = days * 86_400 + h * 3600 + m * 60 + sec - offset_s;
            Some(Cell::T(secs * 1_000_000 + micros))
        }
        Kind::Varchar => None,
    }
}

/// `YYYY-MM-DD` (years 0001-9999) → days since the epoch, and what follows.
fn parse_date(s: &str) -> Option<(i64, &str)> {
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y: i64 = s[0..4].parse().ok()?;
    let m: u32 = s[5..7].parse().ok()?;
    let d: u32 = s[8..10].parse().ok()?;
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let dim = match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return None,
    };
    if d == 0 || d > dim {
        return None;
    }
    // Howard Hinnant's days_from_civil.
    let yy = if m <= 2 { y - 1 } else { y };
    let era = if yy >= 0 { yy } else { yy - 399 } / 400;
    let yoe = yy - era * 400;
    let mp = (i64::from(m) + 9) % 12;
    let doy = (153 * mp + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468, &s[10..]))
}

/// `""`, `Z` or `±hh:mm` → seconds east of UTC.
fn tz_offset(s: &str) -> Option<i64> {
    match s {
        "" | "Z" => Some(0),
        _ => {
            let b = s.as_bytes();
            if b.len() != 6 || b[3] != b':' {
                return None;
            }
            let sign = match b[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let h: i64 = s[1..3].parse().ok()?;
            let m: i64 = s[4..6].parse().ok()?;
            Some(sign * (h * 3600 + m * 60))
        }
    }
}

/// How a VARCHAR column shows a term.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Text {
    /// IRI content, literal lexical form, `_:b` for a blank node.
    Lexical,
    /// The N-Triples token, unchanged.
    Token,
}

fn write_cell(
    v: &mut FlatVector,
    row: usize,
    kind: Kind,
    text: Text,
    tok: Option<&str>,
    col: &str,
) -> Res<()> {
    let Some(tok) = tok else {
        v.set_null(row);
        return Ok(());
    };
    if kind == Kind::Varchar {
        match text {
            Text::Token => v.insert(row, tok),
            Text::Lexical => v.insert(row, terms::lexical(tok).as_ref()),
        }
        return Ok(());
    }
    let (k, cell) = classify(tok);
    // SAFETY: the vector was declared with `kind`'s logical type, and `row` is
    // below the chunk capacity.
    unsafe {
        match (kind, cell) {
            (Kind::Bigint, Some(Cell::I(x))) => v.as_mut_slice::<i64>()[row] = x,
            (Kind::Double, Some(Cell::F(x))) => v.as_mut_slice::<f64>()[row] = x,
            (Kind::Double, Some(Cell::I(x))) => v.as_mut_slice::<f64>()[row] = x as f64,
            (Kind::Boolean, Some(Cell::B(x))) => v.as_mut_slice::<bool>()[row] = x,
            (Kind::Date, Some(Cell::D(x))) => v.as_mut_slice::<i32>()[row] = x,
            (Kind::Timestamp, Some(Cell::T(x))) => v.as_mut_slice::<i64>()[row] = x,
            _ => {
                return Err(format!(
                    "rete: column {col} was typed {} from a sample, but holds {tok} ({}); \
                     pass types := 'varchar'",
                    kind.sql(),
                    k.sql()
                )
                .into())
            }
        }
    }
    Ok(())
}

fn text_param(bind: &BindInfo) -> Res<(bool, Text)> {
    let types = bind
        .get_named_parameter("types")
        .filter(|v| !v.is_null())
        .map(|v| v.to_string())
        .unwrap_or_else(|| "auto".into());
    match types.as_str() {
        "auto" => Ok((true, Text::Lexical)),
        "varchar" => Ok((false, Text::Lexical)),
        "tokens" => Ok((false, Text::Token)),
        other => Err(format!("rete: types := '{other}': use 'auto', 'varchar' or 'tokens'").into()),
    }
}

fn varchar() -> LogicalTypeHandle {
    LogicalTypeHandle::from(LogicalTypeId::Varchar)
}

fn bigint() -> LogicalTypeHandle {
    LogicalTypeHandle::from(LogicalTypeId::Bigint)
}

fn boolean() -> LogicalTypeHandle {
    LogicalTypeHandle::from(LogicalTypeId::Boolean)
}

// ------------------------------------------------------------------ rete_sparql

enum Rows {
    /// A SELECT, kept at the id level and decoded one chunk at a time.
    Ids(SelectRows),
    /// ASK and CONSTRUCT, which the engine returns decoded.
    Decoded(Vec<Binding>),
}

impl Rows {
    fn len(&self) -> usize {
        match self {
            Rows::Ids(r) => r.len(),
            Rows::Decoded(d) => d.len(),
        }
    }
}

struct Paged {
    g: Arc<Graph>,
    rows: Rows,
    /// The first rows, decoded at bind (types were chosen from them).
    head: Vec<Binding>,
    /// Seconds in the engine (evaluation to ids), then nanoseconds decoding
    /// ids to terms and writing DuckDB vectors (for `RETE_DUCKDB_TRACE`).
    engine_s: f64,
    decode_ns: AtomicU64,
    write_ns: AtomicU64,
}

impl Paged {
    /// Rows `start..` (at most `n`), decoded.
    fn chunk(&self, start: usize, n: usize) -> Res<std::borrow::Cow<'_, [Binding]>> {
        let total = self.rows.len();
        let end = (start + n).min(total);
        Ok(match &self.rows {
            Rows::Decoded(d) => std::borrow::Cow::Borrowed(&d[start..end]),
            Rows::Ids(_) if start < self.head.len() => {
                std::borrow::Cow::Borrowed(&self.head[start..end.min(self.head.len())])
            }
            Rows::Ids(r) => {
                let t = Instant::now();
                let page = r.page(&self.g.rete, start, end - start);
                self.decode_ns
                    .fetch_add(t.elapsed().as_nanos() as u64, Ordering::Relaxed);
                self.g.check()?;
                std::borrow::Cow::Owned(page)
            }
        })
    }

    fn wrote(&self, since: Instant) {
        self.write_ns
            .fetch_add(since.elapsed().as_nanos() as u64, Ordering::Relaxed);
    }

    fn done(&self, label: &str) {
        if trace_on() {
            eprintln!(
                "rete: {label}: {} rows, engine {:.3} s, decode {:.3} s, write {:.3} s",
                self.rows.len(),
                self.engine_s,
                self.decode_ns.load(Ordering::Relaxed) as f64 / 1e9,
                self.write_ns.load(Ordering::Relaxed) as f64 / 1e9
            );
        }
    }
}

fn run_query(g: &Arc<Graph>, query: &str, opts: QueryOpts) -> Res<(Vec<String>, Paged)> {
    g.begin();
    let t = Instant::now();
    let (vars, rows) = match eval_select_rows(&g.rete, query, opts) {
        Ok(sel) => (sel.vars().to_vec(), Rows::Ids(sel)),
        Err(SparqlError::Unsupported(_)) => {
            match eval_query(&g.rete, query).map_err(|e| format!("rete: {e}"))? {
                QueryOutput::Select(vars, rows) => (vars, Rows::Decoded(rows)),
                QueryOutput::Ask(b) => (
                    vec!["ask".into()],
                    Rows::Decoded(vec![Binding::from([(
                        "ask".to_string(),
                        format!("\"{b}\"^^<{XSD}boolean>"),
                    )])]),
                ),
                QueryOutput::Construct(triples) => (
                    vec!["s".into(), "p".into(), "o".into()],
                    Rows::Decoded(
                        triples
                            .into_iter()
                            .map(|(s, p, o)| {
                                Binding::from([("s".into(), s), ("p".into(), p), ("o".into(), o)])
                            })
                            .collect(),
                    ),
                ),
                _ => return Err("rete: unsupported query form".into()),
            }
        }
        Err(e) => return Err(format!("rete: {e}").into()),
    };
    let engine_s = t.elapsed().as_secs_f64();
    let t = Instant::now();
    let head = match &rows {
        Rows::Ids(r) => r.page(&g.rete, 0, SAMPLE),
        Rows::Decoded(_) => Vec::new(),
    };
    g.check()?;
    let paged = Paged {
        g: g.clone(),
        rows,
        head,
        engine_s,
        decode_ns: AtomicU64::new(t.elapsed().as_nanos() as u64),
        write_ns: AtomicU64::new(0),
    };
    Ok((vars, paged))
}

struct SparqlBind {
    vars: Vec<String>,
    kinds: Vec<Kind>,
    text: Text,
    paged: Paged,
}

struct Cursor {
    next: Mutex<usize>,
}

struct SparqlVTab;

impl VTab for SparqlVTab {
    type BindData = SparqlBind;
    type InitData = Cursor;

    fn bind(bind: &BindInfo) -> Res<SparqlBind> {
        let src = bind.get_parameter(0).to_string();
        let query = bind.get_parameter(1).to_string();
        let (typed, text) = text_param(bind)?;
        let g = open_graph(&src)?;
        let (vars, paged) = run_query(&g, &query, QueryOpts::default())?;
        let sample: &[Binding] = match &paged.rows {
            Rows::Ids(_) => &paged.head,
            Rows::Decoded(d) => &d[..d.len().min(SAMPLE)],
        };
        let kinds: Vec<Kind> = vars
            .iter()
            .map(|v| {
                if !typed {
                    return Kind::Varchar;
                }
                let mut k = None;
                for t in sample.iter().filter_map(|b| b.get(v)) {
                    k = Some(join(k, classify(t).0));
                    if k == Some(Kind::Varchar) {
                        break;
                    }
                }
                k.unwrap_or(Kind::Varchar)
            })
            .collect();
        for (v, k) in vars.iter().zip(&kinds) {
            bind.add_result_column(v, k.logical());
        }
        bind.set_cardinality(paged.rows.len() as u64, true);
        Ok(SparqlBind {
            vars,
            kinds,
            text,
            paged,
        })
    }

    fn init(_: &InitInfo) -> Res<Cursor> {
        Ok(Cursor {
            next: Mutex::new(0),
        })
    }

    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        let b = func.get_bind_data();
        let mut next = lock(&func.get_init_data().next);
        let rows = b.paged.chunk(*next, CHUNK)?;
        let t = Instant::now();
        for (ci, (v, k)) in b.vars.iter().zip(&b.kinds).enumerate() {
            let mut vec = out.flat_vector(ci);
            for (ri, row) in rows.iter().enumerate() {
                write_cell(&mut vec, ri, *k, b.text, row.get(v).map(String::as_str), v)?;
            }
        }
        b.paged.wrote(t);
        if rows.is_empty() {
            b.paged.done("rete_sparql");
        }
        *next += rows.len();
        out.set_len(rows.len());
        Ok(())
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar(), varchar()])
    }

    fn named_parameters() -> Option<Vec<(String, LogicalTypeHandle)>> {
        Some(vec![("types".into(), varchar())])
    }
}

// ------------------------------------------------------------------ rete_triples

const TRIPLE_COLS: [&str; 5] = ["s", "p", "o", "o_datatype", "o_lang"];

/// A filter argument: a token as is, anything else is an IRI.
fn as_term(x: &str) -> String {
    if x.starts_with('<') || x.starts_with('"') || x.starts_with("_:") {
        x.to_string()
    } else {
        format!("<{x}>")
    }
}

struct TriplesBind {
    g: Arc<Graph>,
    graph: Option<String>,
    s: Option<String>,
    p: Option<String>,
    o: Option<String>,
    limit: Option<usize>,
}

struct TriplesState {
    cursor: u64,
    done: bool,
    buf: ProjectedTripleBatch,
    pos: usize,
    emitted: usize,
}

struct TriplesInit {
    cols: Vec<usize>,
    state: Mutex<TriplesState>,
}

struct TriplesVTab;

impl VTab for TriplesVTab {
    type BindData = TriplesBind;
    type InitData = TriplesInit;

    fn bind(bind: &BindInfo) -> Res<TriplesBind> {
        let src = bind.get_parameter(0).to_string();
        let named = |n: &str| {
            bind.get_named_parameter(n)
                .filter(|v| !v.is_null())
                .map(|v| as_term(&v.to_string()))
        };
        let limit = bind
            .get_named_parameter("max_rows")
            .filter(|v| !v.is_null())
            .map(|v| v.to_int64().max(0) as usize);
        let g = open_graph(&src)?;
        for c in TRIPLE_COLS {
            bind.add_result_column(c, varchar());
        }
        let est = limit.map_or(g.rete.header().quad_count, |n| {
            g.rete.header().quad_count.min(n as u64)
        });
        bind.set_cardinality(est, false);
        Ok(TriplesBind {
            graph: named("graph"),
            s: named("s"),
            p: named("p"),
            o: named("o"),
            limit,
            g,
        })
    }

    fn init(init: &InitInfo) -> Res<TriplesInit> {
        Ok(TriplesInit {
            cols: init
                .get_column_indices()
                .into_iter()
                .map(|i| i as usize)
                .collect(),
            state: Mutex::new(TriplesState {
                cursor: 0,
                done: false,
                buf: ProjectedTripleBatch::default(),
                pos: 0,
                emitted: 0,
            }),
        })
    }

    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        let b = func.get_bind_data();
        let init = func.get_init_data();
        let mut st = lock(&init.state);
        if let Some(lim) = b.limit {
            if st.emitted >= lim {
                out.set_len(0);
                return Ok(());
            }
        }
        while st.pos == st.buf.num_rows && !st.done {
            b.g.begin();
            let (batch, cursor, done) = query_triples_projected(
                &b.g.rete,
                b.graph.as_deref(),
                b.s.as_deref(),
                b.p.as_deref(),
                b.o.as_deref(),
                &init.cols,
                st.cursor,
                CHUNK,
            );
            b.g.check()?;
            st.cursor = cursor;
            st.done = done;
            st.buf = batch;
            st.pos = 0;
        }
        let rem_limit = b
            .limit
            .map_or(usize::MAX, |lim| lim.saturating_sub(st.emitted));
        let n = (st.buf.num_rows - st.pos).min(CHUNK).min(rem_limit);
        let base = st.pos;
        for (out_i, &col) in init.cols.iter().enumerate() {
            let mut v = out.flat_vector(out_i);
            match col {
                0 => {
                    for r in 0..n {
                        v.insert(r, st.buf.s[base + r].as_str());
                    }
                }
                1 => {
                    for r in 0..n {
                        v.insert(r, st.buf.p[base + r].as_str());
                    }
                }
                2 => {
                    for r in 0..n {
                        v.insert(r, st.buf.o[base + r].as_str());
                    }
                }
                3 => {
                    for r in 0..n {
                        match &st.buf.o_datatype[base + r] {
                            Some(dt) => v.insert(r, dt.as_str()),
                            None => v.set_null(r),
                        }
                    }
                }
                4 => {
                    for r in 0..n {
                        match &st.buf.o_lang[base + r] {
                            Some(lang) => v.insert(r, lang.as_str()),
                            None => v.set_null(r),
                        }
                    }
                }
                _ => {
                    for r in 0..n {
                        v.set_null(r);
                    }
                }
            }
        }
        st.pos += n;
        st.emitted += n;
        out.set_len(n);
        Ok(())
    }

    fn supports_pushdown() -> bool {
        true
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar()])
    }

    fn named_parameters() -> Option<Vec<(String, LogicalTypeHandle)>> {
        let mut p: Vec<(String, LogicalTypeHandle)> = ["s", "p", "o", "graph"]
            .into_iter()
            .map(|n| (n.to_string(), varchar()))
            .collect();
        p.push(("max_rows".into(), bigint()));
        Some(p)
    }
}

// ------------------------------------------------------------------ catalog

struct Column {
    name: String,
    pred: String,
    /// Triples of this predicate on instances of the class.
    count: u64,
    /// Object classes the predicate links to, `(literal)` for values.
    ranges: Vec<String>,
}

struct Table {
    name: String,
    class: String,
    rows: u64,
    columns: Vec<Column>,
}

/// Where a catalog came from, its classes `(IRI, instances)` and its relations
/// `(class, predicate, target class or datatype, count)`.
type Profile = (
    &'static str,
    Vec<(String, u64)>,
    Vec<(String, String, String, u64)>,
);

struct Catalog {
    /// "card", "schema" or "graph"
    source: &'static str,
    tables: Vec<Table>,
}

impl Catalog {
    fn table(&self, name: &str) -> Option<&Table> {
        let bare = name.trim_start_matches('<').trim_end_matches('>');
        self.tables
            .iter()
            .find(|t| t.name == name || t.class == bare)
    }
}

/// A SQL name from an IRI's last segment.
fn local_name(iri: &str) -> String {
    let last = iri
        .trim_end_matches(['/', '#'])
        .rsplit(['/', '#', ':'])
        .next()
        .unwrap_or("");
    let mut s: String = last
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c.to_ascii_lowercase()
            } else {
                '_'
            }
        })
        .collect();
    if s.is_empty() {
        s.push('x');
    }
    if s.as_bytes()[0].is_ascii_digit() {
        s.insert(0, '_');
    }
    s
}

fn strip(iri: &str) -> String {
    iri.trim_start_matches('<')
        .trim_end_matches('>')
        .to_string()
}

/// Tables and columns from the class → predicate profile: the Dataset Card
/// carries it (`classes`, `class_links`) and costs nothing to read; a card that
/// was cut at `top_n`, or no card, falls back to walking the graph.
fn catalog(g: &Graph) -> Res<Arc<Catalog>> {
    if let Some(c) = g.catalog.get() {
        return Ok(c.clone());
    }
    let card: serde_json::Value = rete_core::read_metadata_ranged(g.reader.as_ref())
        .map_err(|e| format!("rete: reading the card: {e}"))?
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default();
    let top = card["top_n"].as_u64().unwrap_or(0) as usize;
    let classes = card["classes"].as_array().cloned().unwrap_or_default();
    let links = card["class_links"].as_array().cloned().unwrap_or_default();
    let (source, classes, relations): Profile =
        if !classes.is_empty() && classes.len() < top && links.len() < top {
            (
                "card",
                classes
                    .iter()
                    .filter_map(|c| Some((strip(c[0].as_str()?), c[1].as_u64()?)))
                    .collect(),
                links
                    .iter()
                    .filter_map(|l| {
                        Some((
                            strip(l["s_class"].as_str()?),
                            strip(l["predicate"].as_str()?),
                            strip(l["o_class"].as_str()?),
                            l["count"].as_u64()?,
                        ))
                    })
                    .collect(),
            )
        } else if let Some((classes, relations)) =
            rete_core::read_schema_summary_ranged(g.reader.as_ref())
                .map_err(|e| format!("rete: reading the schema section: {e}"))?
                .filter(|(c, _)| !c.is_empty())
        {
            // The SCHEMA section: the whole profile in one range, at any graph size.
            (
                "schema",
                classes.into_iter().map(|(c, n)| (strip(&c), n)).collect(),
                relations
                    .into_iter()
                    .map(|(s, p, o, n)| (strip(&s), strip(&p), strip(&o), n))
                    .collect(),
            )
        } else if g.remote {
            return Err(
                "rete: this file's card lists only its top classes and it has no schema section; \
                        profiling a remote graph would read all of it. Query it with rete_sparql."
                    .into(),
            );
        } else {
            g.begin();
            let classes = rete_core::schema_classes(&g.rete)
                .into_iter()
                .map(|(c, n)| (strip(&c), u64::from(n)))
                .collect();
            let relations = rete_core::schema_summary(&g.rete)
                .into_iter()
                .map(|(s, p, o, n)| (strip(&s), strip(&p), strip(&o), u64::from(n)))
                .collect();
            g.check()?;
            ("graph", classes, relations)
        };
    let mut tables: Vec<Table> = Vec::new();
    for (class, rows) in classes {
        let mut name = local_name(&class);
        while tables.iter().any(|t| t.name == name) {
            name.push('_');
        }
        tables.push(Table {
            name,
            class,
            rows,
            columns: Vec::new(),
        });
    }
    for (class, pred, range, n) in relations {
        if pred == RDF_TYPE {
            continue;
        }
        let Some(t) = tables.iter_mut().find(|t| t.class == class) else {
            continue;
        };
        if let Some(c) = t.columns.iter_mut().find(|c| c.pred == pred) {
            c.count += n;
            c.ranges.push(range);
            continue;
        }
        let mut name = local_name(&pred);
        while name == "_id" || t.columns.iter().any(|c| c.name == name) {
            name.push('_');
        }
        t.columns.push(Column {
            name,
            pred,
            count: n,
            ranges: vec![range],
        });
    }
    let c = Arc::new(Catalog { source, tables });
    let _ = g.catalog.set(c.clone());
    Ok(c)
}

/// A column's deterministic SQL type across all values of `pred` in the graph
/// (using `P_VALUES` zone maps + `SCHEMA`, or full `POS` distinct-object scan —
/// promoting incompatible mixed datatypes losslessly to `VARCHAR`).
fn column_kind(g: &Graph, pred: &str) -> Res<Kind> {
    if let Some(k) = lock(&g.kinds).get(pred) {
        return Ok(*k);
    }
    let pred_token = format!("<{pred}>");
    let Some(pred_id) = g.rete.dictionary().predicate_id(&pred_token) else {
        lock(&g.kinds).insert(pred.to_string(), Kind::Varchar);
        return Ok(Kind::Varchar);
    };
    g.begin();
    let col_ty = rete_core::columnar::infer_predicate_type(&g.rete, pred_id);
    g.check()?;
    let k = match col_ty {
        ColType::Int64 => Kind::Bigint,
        ColType::Int128 | ColType::Decimal { .. } | ColType::Float64 => Kind::Double,
        ColType::Bool => Kind::Boolean,
        ColType::DateDays => Kind::Date,
        ColType::TimestampMicros => Kind::Timestamp,
        ColType::Utf8 | ColType::List(_) => Kind::Varchar,
    };
    lock(&g.kinds).insert(pred.to_string(), k);
    Ok(k)
}

// ------------------------------------------------------------------ rete_tables / rete_columns

/// One value of a listing function (`rete_tables`, `rete_columns`,
/// `rete_card`, `rete_stats`). A column holds one variant: the one its declared
/// type says (VARCHAR, BIGINT or BOOLEAN).
enum Val {
    S(String),
    I(i64),
    B(bool),
}

fn count(n: impl TryInto<i64>) -> Option<Val> {
    Some(Val::I(n.try_into().unwrap_or(i64::MAX)))
}

struct ListBind {
    rows: Vec<Vec<Option<Val>>>,
}

fn list_func(rows: &[Vec<Option<Val>>], next: &Mutex<usize>, out: &mut DataChunkHandle) {
    let mut next = lock(next);
    let end = (*next + CHUNK).min(rows.len());
    let window = &rows[*next..end];
    if let Some(first) = window.first() {
        for ci in 0..first.len() {
            let mut v = out.flat_vector(ci);
            for (ri, row) in window.iter().enumerate() {
                match &row[ci] {
                    Some(Val::S(x)) => v.insert(ri, x.as_str()),
                    // SAFETY: the column was declared BIGINT (I) or BOOLEAN (B),
                    // and `ri` is below CHUNK, the chunk capacity.
                    Some(Val::I(x)) => unsafe { v.as_mut_slice::<i64>()[ri] = *x },
                    Some(Val::B(x)) => unsafe { v.as_mut_slice::<bool>()[ri] = *x },
                    None => v.set_null(ri),
                }
            }
        }
    }
    out.set_len(window.len());
    *next = end;
}

struct TablesVTab;

impl VTab for TablesVTab {
    type BindData = ListBind;
    type InitData = Cursor;

    fn bind(bind: &BindInfo) -> Res<ListBind> {
        let g = open_graph(&bind.get_parameter(0).to_string())?;
        let cat = catalog(&g)?;
        for (c, ty) in [
            ("table_name", varchar()),
            ("class", varchar()),
            ("row_count", bigint()),
            ("column_count", bigint()),
            ("catalog_source", varchar()),
        ] {
            bind.add_result_column(c, ty);
        }
        let rows = cat
            .tables
            .iter()
            .map(|t| {
                vec![
                    Some(Val::S(t.name.clone())),
                    Some(Val::S(t.class.clone())),
                    count(t.rows),
                    count(t.columns.len()),
                    Some(Val::S(cat.source.to_string())),
                ]
            })
            .collect();
        Ok(ListBind { rows })
    }
    fn init(_: &InitInfo) -> Res<Cursor> {
        Ok(Cursor {
            next: Mutex::new(0),
        })
    }
    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        list_func(&func.get_bind_data().rows, &func.get_init_data().next, out);
        Ok(())
    }
    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar()])
    }
}

struct ColumnsVTab;

impl VTab for ColumnsVTab {
    type BindData = ListBind;
    type InitData = Cursor;

    fn bind(bind: &BindInfo) -> Res<ListBind> {
        let g = open_graph(&bind.get_parameter(0).to_string())?;
        let cat = catalog(&g)?;
        for (c, ty) in [
            ("table_name", varchar()),
            ("column_name", varchar()),
            ("predicate", varchar()),
            ("value_count", bigint()),
            ("nullable", boolean()),
            ("multi_valued", boolean()),
            ("links_to", varchar()),
        ] {
            bind.add_result_column(c, ty);
        }
        let mut rows = Vec::new();
        for t in &cat.tables {
            rows.push(vec![
                Some(Val::S(t.name.clone())),
                Some(Val::S("_id".into())),
                None,
                count(t.rows),
                Some(Val::B(false)),
                Some(Val::B(false)),
                None,
            ]);
            for c in &t.columns {
                let links: Vec<&str> = c
                    .ranges
                    .iter()
                    .map(String::as_str)
                    .filter(|r| *r != "(literal)")
                    .collect();
                rows.push(vec![
                    Some(Val::S(t.name.clone())),
                    Some(Val::S(c.name.clone())),
                    Some(Val::S(c.pred.clone())),
                    count(c.count),
                    Some(Val::B(c.count < t.rows)),
                    Some(Val::B(is_multi(&g, c, t.rows))),
                    (!links.is_empty()).then(|| Val::S(links.join(" "))),
                ]);
            }
        }
        Ok(ListBind { rows })
    }
    fn init(_: &InitInfo) -> Res<Cursor> {
        Ok(Cursor {
            next: Mutex::new(0),
        })
    }
    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        list_func(&func.get_bind_data().rows, &func.get_init_data().next, out);
        Ok(())
    }
    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar()])
    }
}

// ------------------------------------------------------------------ rete_table

/// One column of `rete_table`. Column 0 is `_id`.
struct TCol {
    name: String,
    pred_id: Option<u32>,
    kind: Kind,
    /// Some subject has several values: a LIST column.
    multi: bool,
}

struct TableBind {
    g: Arc<Graph>,
    class: String,
    class_id: Option<u32>,
    cols: Vec<TCol>,
    text: Text,
    /// `max_rows := n`: early limit pushed straight into [`ColumnCursor`].
    limit: Option<i64>,
}

struct TableInit {
    /// For each DuckDB output vector slot: `Some(idx_in_batch_columns)` or
    /// `None` for a virtual/absent column (`COLUMN_IDENTIFIER_ROW_ID`).
    out_map: Vec<Option<usize>>,
    cursor: Mutex<ColumnCursor>,
    scan_ns: AtomicU64,
    write_ns: AtomicU64,
    rows_out: AtomicU64,
}

/// predicate IRI → the most values one subject has for it, from the file's
/// planner statistics (SCHEMA section). Empty when the file has none.
fn max_per_subject(g: &Graph) -> &HashMap<String, u32> {
    g.max_values.get_or_init(|| {
        g.rete
            .predicate_stats()
            .iter()
            .filter_map(|ps| {
                Some((
                    strip(&g.rete.dictionary().predicate_term(ps.predicate)?),
                    ps.max_objects_per_subject,
                ))
            })
            .collect()
    })
}

/// Several values per subject? From the statistics when the file has them,
/// else from the counts (which miss a predicate some subjects lack and others repeat).
fn is_multi(g: &Graph, c: &Column, rows: u64) -> bool {
    match max_per_subject(g).get(&c.pred) {
        Some(&m) => m > 1,
        None => c.count > rows,
    }
}

fn kind_to_col_type(k: Kind) -> ColType {
    match k {
        Kind::Bigint => ColType::Int64,
        Kind::Double => ColType::Float64,
        Kind::Boolean => ColType::Bool,
        Kind::Date => ColType::DateDays,
        Kind::Timestamp => ColType::TimestampMicros,
        Kind::Varchar => ColType::Utf8,
    }
}

fn write_scalar_col_vec(dst: &mut FlatVector, col: &ColVec, n: usize) {
    // SAFETY: `dst` was declared with the logical type corresponding to `col.data`,
    // and `n <= CHUNK` (or `n == total` on a resized ListVector child).
    unsafe {
        match &col.data {
            ColData::Int64(vals) => {
                dst.as_mut_slice::<i64>()[..n].copy_from_slice(&vals[..n]);
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::Float64(vals) => {
                dst.as_mut_slice::<f64>()[..n].copy_from_slice(&vals[..n]);
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::Bool(vals) => {
                dst.as_mut_slice::<bool>()[..n].copy_from_slice(&vals[..n]);
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::DateDays(vals) => {
                dst.as_mut_slice::<i32>()[..n].copy_from_slice(&vals[..n]);
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::TimestampMicros(vals) => {
                dst.as_mut_slice::<i64>()[..n].copy_from_slice(&vals[..n]);
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::Int128(vals) => {
                {
                    let slice = dst.as_mut_slice::<f64>();
                    for r in 0..n {
                        if col.valid[r] {
                            slice[r] = vals[r] as f64;
                        }
                    }
                }
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::Decimal { values, scale } => {
                let denom = 10f64.powi(i32::from(*scale));
                {
                    let slice = dst.as_mut_slice::<f64>();
                    for r in 0..n {
                        if col.valid[r] {
                            slice[r] = (values[r] as f64) / denom;
                        }
                    }
                }
                for (r, &ok) in col.valid[..n].iter().enumerate() {
                    if !ok {
                        dst.set_null(r);
                    }
                }
            }
            ColData::Utf8(vals) => {
                for (r, v) in vals.iter().take(n).enumerate() {
                    if col.valid[r] {
                        dst.insert(r, v.as_str());
                    } else {
                        dst.set_null(r);
                    }
                }
            }
            ColData::List { .. } => {
                for r in 0..n {
                    dst.set_null(r);
                }
            }
        }
    }
}

struct TableVTab;

impl VTab for TableVTab {
    type BindData = TableBind;
    type InitData = TableInit;

    fn bind(bind: &BindInfo) -> Res<TableBind> {
        let src = bind.get_parameter(0).to_string();
        let name = bind.get_parameter(1).to_string();
        let (typed, text) = text_param(bind)?;
        let g = open_graph(&src)?;
        let cat = catalog(&g)?;
        let t = cat.table(&name).ok_or_else(|| {
            let names: Vec<&str> = cat.tables.iter().map(|t| t.name.as_str()).collect();
            format!(
                "rete: no table {name} in {src}; tables: {}",
                names.join(", ")
            )
        })?;
        let dict = g.rete.dictionary();
        let class_id = dict.object_id(&format!("<{}>", t.class));
        let mut cols = vec![TCol {
            name: "_id".into(),
            pred_id: None,
            kind: Kind::Varchar,
            multi: false,
        }];
        for c in &t.columns {
            let pred_id = dict.predicate_id(&format!("<{}>", c.pred));
            cols.push(TCol {
                name: c.name.clone(),
                pred_id,
                kind: if typed {
                    column_kind(&g, &c.pred)?
                } else {
                    Kind::Varchar
                },
                multi: is_multi(&g, c, t.rows),
            });
        }
        for c in &cols {
            let ty = c.kind.logical();
            bind.add_result_column(
                &c.name,
                if c.multi {
                    LogicalTypeHandle::list(&ty)
                } else {
                    ty
                },
            );
        }
        let limit = bind
            .get_named_parameter("max_rows")
            .filter(|v| !v.is_null())
            .map(|v| v.to_int64());
        bind.set_cardinality(limit.map_or(t.rows, |n| t.rows.min(n.max(0) as u64)), false);
        Ok(TableBind {
            g,
            class: t.class.clone(),
            class_id,
            cols,
            text,
            limit,
        })
    }

    fn init(init: &InitInfo) -> Res<TableInit> {
        // SAFETY: DuckDB hands back the bind data this function's bind set.
        let b = unsafe { &*init.get_bind_data::<TableBind>() };
        let used: Vec<usize> = init
            .get_column_indices()
            .into_iter()
            .map(|i| i as usize)
            .collect();
        let mut projected = Vec::with_capacity(used.len());
        let mut out_map = Vec::with_capacity(used.len());
        for &ci in &used {
            match b.cols.get(ci) {
                None => out_map.push(None), // DuckDB virtual row-id (`SELECT count(*)`)
                Some(_) if ci == 0 => {
                    let slot = projected.len();
                    projected.push(ProjectedCol::Subject);
                    out_map.push(Some(slot));
                }
                Some(c) => match c.pred_id {
                    Some(pid) => {
                        let base_ty = kind_to_col_type(c.kind);
                        let col_type = if c.multi {
                            ColType::List(Box::new(base_ty))
                        } else {
                            base_ty
                        };
                        let slot = projected.len();
                        projected.push(ProjectedCol::Predicate {
                            pred_id: pid,
                            col_type,
                            required: false,
                        });
                        out_map.push(Some(slot));
                    }
                    None => out_map.push(None),
                },
            }
        }
        let text_mode = match b.text {
            Text::Lexical => TextMode::Lexical,
            Text::Token => TextMode::Token,
        };
        let limit = if b.class_id.is_none() {
            Some(0)
        } else {
            b.limit.map(|n| n.max(0) as usize)
        };
        b.g.begin();
        let cursor = ColumnCursor::new(&b.g.rete, b.class_id, &projected, &[], limit, text_mode);
        b.g.check()?;
        Ok(TableInit {
            out_map,
            cursor: Mutex::new(cursor),
            scan_ns: AtomicU64::new(0),
            write_ns: AtomicU64::new(0),
            rows_out: AtomicU64::new(0),
        })
    }

    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        let b = func.get_bind_data();
        let init = func.get_init_data();
        let mut cursor = lock(&init.cursor);

        let t_scan = Instant::now();
        b.g.begin();
        let batch_opt = cursor.next_batch(&b.g.rete);
        b.g.check()?;
        init.scan_ns
            .fetch_add(t_scan.elapsed().as_nanos() as u64, Ordering::Relaxed);

        let Some(batch) = batch_opt else {
            if trace_on() {
                eprintln!(
                    "rete: rete_table {}: {} rows, scan {:.3} s, write {:.3} s",
                    b.class,
                    init.rows_out.load(Ordering::Relaxed),
                    init.scan_ns.load(Ordering::Relaxed) as f64 / 1e9,
                    init.write_ns.load(Ordering::Relaxed) as f64 / 1e9
                );
            }
            out.set_len(0);
            return Ok(());
        };

        let n = batch.num_rows;
        let t_write = Instant::now();
        for (pos, slot_opt) in init.out_map.iter().enumerate() {
            let Some(slot) = *slot_opt else {
                let mut v = out.flat_vector(pos);
                for r in 0..n {
                    v.set_null(r);
                }
                continue;
            };
            let col_vec = &batch.columns[slot];
            if let ColData::List { offsets, child } = &col_vec.data {
                let total = *offsets.last().unwrap_or(&0);
                let mut lv = out.list_vector(pos);
                let mut child_vec = lv.child(total);
                write_scalar_col_vec(&mut child_vec, child, total);
                for r in 0..n {
                    let (start, end) = (offsets[r], offsets[r + 1]);
                    lv.set_entry(r, start, end - start);
                    if !col_vec.valid[r] {
                        lv.set_null(r);
                    }
                }
                lv.set_len(total);
            } else {
                let mut v = out.flat_vector(pos);
                write_scalar_col_vec(&mut v, col_vec, n);
            }
        }
        init.write_ns
            .fetch_add(t_write.elapsed().as_nanos() as u64, Ordering::Relaxed);
        init.rows_out.fetch_add(n as u64, Ordering::Relaxed);
        out.set_len(n);
        Ok(())
    }

    fn supports_pushdown() -> bool {
        true
    }

    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar(), varchar()])
    }

    fn named_parameters() -> Option<Vec<(String, LogicalTypeHandle)>> {
        Some(vec![
            ("types".into(), varchar()),
            (
                "max_rows".into(),
                LogicalTypeHandle::from(LogicalTypeId::Bigint),
            ),
        ])
    }
}

// ------------------------------------------------------------------ rete_card

/// The embedded Dataset Card as one JSON string (one range read).
struct CardVTab;

impl VTab for CardVTab {
    type BindData = ListBind;
    type InitData = Cursor;

    fn bind(bind: &BindInfo) -> Res<ListBind> {
        let g = open_graph(&bind.get_parameter(0).to_string())?;
        let card = rete_core::read_metadata_ranged(g.reader.as_ref())
            .map_err(|e| format!("rete: reading the card: {e}"))?
            .map(|b| Val::S(String::from_utf8_lossy(&b).into_owned()));
        bind.add_result_column("card", varchar());
        Ok(ListBind {
            rows: vec![vec![card]],
        })
    }
    fn init(_: &InitInfo) -> Res<Cursor> {
        Ok(Cursor {
            next: Mutex::new(0),
        })
    }
    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        list_func(&func.get_bind_data().rows, &func.get_init_data().next, out);
        Ok(())
    }
    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar()])
    }
}

// ------------------------------------------------------------------ rete_stats

struct StatsVTab;

impl VTab for StatsVTab {
    type BindData = ListBind;
    type InitData = Cursor;

    fn bind(bind: &BindInfo) -> Res<ListBind> {
        let g = open_graph(&bind.get_parameter(0).to_string())?;
        let h = g.rete.header();
        let mut row = Vec::new();
        for (c, v) in [
            ("file_length", g.reader.len()),
            ("bytes_read", g.reader.bytes_read()),
            ("requests", g.reader.requests()),
            ("quads", h.quad_count),
            ("terms", h.term_count),
        ] {
            bind.add_result_column(c, bigint());
            row.push(count(v));
        }
        Ok(ListBind { rows: vec![row] })
    }
    fn init(_: &InitInfo) -> Res<Cursor> {
        Ok(Cursor {
            next: Mutex::new(0),
        })
    }
    fn func(func: &TableFunctionInfo<Self>, out: &mut DataChunkHandle) -> Res<()> {
        list_func(&func.get_bind_data().rows, &func.get_init_data().next, out);
        Ok(())
    }
    fn parameters() -> Option<Vec<LogicalTypeHandle>> {
        Some(vec![varchar()])
    }
}

// ------------------------------------------------------------------ entry point

/// `FROM 'x.rete'` (or a URL ending in `.rete`) reads its triples.
unsafe extern "C" fn replacement_scan(
    info: ffi::duckdb_replacement_scan_info,
    table_name: *const c_char,
    _data: *mut c_void,
) {
    let name = CStr::from_ptr(table_name).to_string_lossy();
    let base = name
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if !base.ends_with(".rete") {
        return;
    }
    let Ok(arg) = CString::new(name.as_bytes()) else {
        return;
    };
    ffi::duckdb_replacement_scan_set_function_name(info, c"rete_triples".as_ptr());
    let mut v = ffi::duckdb_create_varchar(arg.as_ptr());
    ffi::duckdb_replacement_scan_add_parameter(info, v);
    ffi::duckdb_destroy_value(&mut v);
}

unsafe fn init_extension(
    info: ffi::duckdb_extension_info,
    access: *const ffi::duckdb_extension_access,
) -> Res<bool> {
    // The oldest C API this extension needs: any DuckDB that offers it loads the
    // same binary.
    if !ffi::duckdb_rs_extension_api_init(info, access, "v1.2.0")? {
        return Ok(false);
    }
    let get_database = (*access)
        .get_database
        .ok_or("rete: no get_database in the extension access")?;
    let db_ptr = get_database(info);
    if db_ptr.is_null() {
        return Ok(false);
    }
    let db: ffi::duckdb_database = *db_ptr;
    ffi::duckdb_add_replacement_scan(db, Some(replacement_scan), std::ptr::null_mut(), None);
    let con = Connection::open_from_raw(db.cast())?;
    con.register_table_function::<SparqlVTab>("rete_sparql")?;
    con.register_table_function::<TriplesVTab>("rete_triples")?;
    con.register_table_function::<TablesVTab>("rete_tables")?;
    con.register_table_function::<ColumnsVTab>("rete_columns")?;
    con.register_table_function::<TableVTab>("rete_table")?;
    con.register_table_function::<StatsVTab>("rete_stats")?;
    con.register_table_function::<CardVTab>("rete_card")?;
    Ok(true)
}

/// The symbol DuckDB looks up when it loads `rete.duckdb_extension`.
///
/// # Safety
/// Called by DuckDB with valid `info` and `access` pointers.
#[no_mangle]
pub unsafe extern "C" fn rete_init_c_api(
    info: ffi::duckdb_extension_info,
    access: *const ffi::duckdb_extension_access,
) -> bool {
    match init_extension(info, access) {
        Ok(v) => v,
        Err(e) => {
            if let Some(set_error) = (*access).set_error {
                let msg =
                    CString::new(e.to_string()).unwrap_or_else(|_| c"rete: init failed".into());
                set_error(info, msg.as_ptr());
            }
            false
        }
    }
}
