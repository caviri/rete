//! The `edges` command: a graph as integer columns, for numeric code.
//!
//! No term is decoded for the edges: they are read from the index as node ids
//! and written as numbers. `--nodes` decodes the terms of the nodes, only if asked.

use std::io::{Seek, SeekFrom, Write};

use rete_core::edges::{
    csr, csr_u64, edge_nodes, for_each_edge_chunk, node_terms, query_edges, CsrOpts, Direction,
    EdgeSpec, GraphScope, IdSpace, Nulls,
};
use rete_core::{QueryLimits, QueryOpts, RangeReader, Rete};

use crate::commands::query::LimitArgs;

/// Output layout of the edge columns.
#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EdgeFormat {
    /// Text, one edge per line: `source,target[,predicate]`.
    Csv,
    /// Raw little-endian `u32`, row after row (source, target[, predicate]).
    Bin,
    /// A NumPy `.npy` file: a `uint32` array of shape `(edges, columns)`.
    Npy,
}

/// Node numbering of the output.
#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EdgeIds {
    /// `0..n` over the nodes the edges touch (two passes over the index).
    Dense,
    /// The file's own node ids (one pass).
    Dictionary,
}

/// What a query cell that is not a node does.
#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EdgeNulls {
    /// Fail, naming the row and the variable.
    Error,
    /// Write 4294967295 (`u32::MAX`) in the cell.
    Keep,
    /// Leave the row out.
    Drop,
}

/// Which way CSR rows point.
#[derive(clap::ValueEnum, Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CsrDirection {
    /// A row per source node, holding its outgoing targets.
    Out,
    /// A row per target node, holding its incoming sources.
    In,
}

fn parse_index_width(s: &str) -> Result<u8, String> {
    match s {
        "32" => Ok(32),
        "64" => Ok(64),
        other => Err(format!("index width must be 32 or 64, not {other:?}")),
    }
}

#[derive(clap::Args, Debug)]
pub(crate) struct EdgesArgs {
    /// A `.rete` file, or an `http(s)://` URL read with range requests.
    pub(crate) file: String,
    /// Keep only edges of this predicate IRI (repeatable). Default: all.
    #[arg(long = "predicate", value_name = "IRI", conflicts_with = "query")]
    pub(crate) predicates: Vec<String>,
    /// Read this named graph (repeatable: their merge). Default: the default
    /// graph.
    #[arg(long = "graph", value_name = "IRI", conflicts_with_all = ["query", "union_default_graph"])]
    pub(crate) graphs: Vec<String>,
    /// Read the default graph merged with every named graph, a triple once.
    /// With `--query`: the query's patterns match every graph.
    #[arg(long = "union-default-graph")]
    pub(crate) union_default_graph: bool,
    /// Add the predicate id as a third column (decode with `rete predicates`
    /// order: ids are 1-based).
    #[arg(long = "with-predicate", conflicts_with = "query")]
    pub(crate) with_predicate: bool,
    /// Take the columns from this SELECT instead: its projected variables, as
    /// node ids. `rete edges f.rete --query 'SELECT ?s ?o WHERE { ... }'`.
    #[arg(long, value_name = "SPARQL")]
    pub(crate) query: Option<String>,
    /// Read the SELECT from a file (`-` is standard input).
    #[arg(long = "query-file", value_name = "PATH", conflicts_with = "query")]
    pub(crate) query_file: Option<String>,
    /// With `--query`: what to do with a cell that is not a stored node (an
    /// unbound OPTIONAL, a literal, a BIND value).
    #[arg(long, value_enum, default_value = "error")]
    pub(crate) nulls: EdgeNulls,
    /// Node numbering.
    #[arg(long, value_enum, default_value = "dense")]
    pub(crate) ids: EdgeIds,
    /// Output layout.
    #[arg(long, value_enum, default_value = "csv")]
    pub(crate) format: EdgeFormat,
    /// Output file (default: standard output; `npy` needs one).
    #[arg(short, long, value_name = "PATH")]
    pub(crate) output: Option<String>,
    /// Edges per chunk while streaming.
    #[arg(long, default_value_t = rete_core::edges::DEFAULT_CHUNK_EDGES, value_name = "EDGES")]
    pub(crate) chunk: usize,
    /// Also write the node map to this file, with `--ids dense`. For `csv` a
    /// TSV of `id`, the file's node id and the term (the only place terms
    /// are decoded); for `bin` and `npy` the file's node ids as `u32`.
    #[arg(long, value_name = "PATH")]
    pub(crate) nodes: Option<String>,
    /// Project compressed sparse row (`indptr` + `indices`) arrays instead of
    /// `(src, dst)` edge pairs. Uses the file's on-disk `CSR_DATA` section
    /// when present, or streams directly from sorted index tiles.
    #[arg(long, conflicts_with_all = ["query", "query_file", "with_predicate"])]
    pub(crate) csr: bool,
    /// With `--csr`: row direction (`out` = source->targets, `in` = target->sources).
    #[arg(long, value_enum, default_value = "out")]
    pub(crate) direction: CsrDirection,
    /// With `--csr`: sort every row and drop duplicate parallel neighbors.
    #[arg(long)]
    pub(crate) simple: bool,
    /// With `--csr`: integer bit-width for neighbor `indices` (`32` or `64`;
    /// `64` emits `uint64` indices matching `uint64` `indptr` for zero-copy
    /// Arrow / `icebug` / GraphBLAS ingestion).
    #[arg(
        long = "index-width",
        default_value_t = 32,
        value_parser = parse_index_width,
        value_name = "32|64"
    )]
    pub(crate) index_width: u8,
    /// With `--csr`: write the 64-bit `indptr` (`node_count + 1` offsets) to
    /// its own file while `--output` receives `indices` (required for
    /// `--csr --format npy`).
    #[arg(long, value_name = "PATH")]
    pub(crate) indptr: Option<String>,
    /// Memory budget in MiB for reading the file (0 = unlimited).
    #[arg(long = "memory-budget-mb")]
    pub(crate) memory_budget_mb: Option<u64>,
    #[command(flatten)]
    pub(crate) limits: LimitArgs,
}

/// Where the rows go.
struct Sink {
    out: Box<dyn WriteSeek>,
    format: EdgeFormat,
    columns: usize,
    rows: u64,
    seekable: bool,
}

trait WriteSeek: Write {
    fn rewind_write(&mut self, header: &[u8]) -> std::io::Result<()>;
}

struct FileOut(std::io::BufWriter<std::fs::File>);
struct StdOut(std::io::BufWriter<std::io::Stdout>);

impl Write for FileOut {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.write(b)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

impl Write for StdOut {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.write(b)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

impl WriteSeek for FileOut {
    fn rewind_write(&mut self, header: &[u8]) -> std::io::Result<()> {
        self.0.flush()?;
        let f = self.0.get_mut();
        f.seek(SeekFrom::Start(0))?;
        f.write_all(header)?;
        f.seek(SeekFrom::End(0))?;
        Ok(())
    }
}

impl WriteSeek for StdOut {
    fn rewind_write(&mut self, _: &[u8]) -> std::io::Result<()> {
        Ok(())
    }
}

/// Bytes reserved for an `.npy` header: fixed, so the shape can be written once
/// the number of edges is known.
const NPY_HEADER: usize = 128;

/// An `.npy` version 1.0 header for a `uint32` array of `rows` x `columns`,
/// padded with spaces to [`NPY_HEADER`] bytes.
fn npy_header(rows: u64, columns: usize) -> Vec<u8> {
    let dict =
        format!("{{'descr': '<u4', 'fortran_order': False, 'shape': ({rows}, {columns}), }}");
    let mut h = Vec::with_capacity(NPY_HEADER);
    h.extend_from_slice(b"\x93NUMPY\x01\x00");
    h.extend_from_slice(&((NPY_HEADER - 10) as u16).to_le_bytes());
    h.extend_from_slice(dict.as_bytes());
    while h.len() < NPY_HEADER - 1 {
        h.push(b' ');
    }
    h.push(b'\n');
    h
}

impl Sink {
    fn open(args: &EdgesArgs, columns: usize, names: &[String]) -> anyhow::Result<Sink> {
        let (out, seekable): (Box<dyn WriteSeek>, bool) = match &args.output {
            Some(p) => (
                Box::new(FileOut(std::io::BufWriter::with_capacity(
                    1 << 20,
                    std::fs::File::create(p)?,
                ))),
                true,
            ),
            None if args.format == EdgeFormat::Npy => {
                anyhow::bail!("--format npy needs --output (the header holds the row count)")
            }
            None => (
                Box::new(StdOut(std::io::BufWriter::with_capacity(
                    1 << 20,
                    std::io::stdout(),
                ))),
                false,
            ),
        };
        let mut sink = Sink {
            out,
            format: args.format,
            columns,
            rows: 0,
            seekable,
        };
        match args.format {
            EdgeFormat::Csv => writeln!(sink.out, "{}", names.join(","))?,
            EdgeFormat::Npy => sink.out.write_all(&npy_header(0, columns))?,
            EdgeFormat::Bin => {}
        }
        Ok(sink)
    }

    /// Write rows from `cols` (one slice per column, equal length).
    fn rows(&mut self, cols: &[&[u32]]) -> std::io::Result<()> {
        let n = cols.first().map_or(0, |c| c.len());
        self.rows += n as u64;
        match self.format {
            EdgeFormat::Csv => {
                let mut line = String::with_capacity(32 * cols.len());
                for i in 0..n {
                    line.clear();
                    for (k, c) in cols.iter().enumerate() {
                        if k > 0 {
                            line.push(',');
                        }
                        line.push_str(itoa(c[i]).as_str());
                    }
                    line.push('\n');
                    self.out.write_all(line.as_bytes())?;
                }
            }
            EdgeFormat::Bin | EdgeFormat::Npy => {
                let mut buf = Vec::with_capacity(n * 4 * cols.len());
                for i in 0..n {
                    for c in cols {
                        buf.extend_from_slice(&c[i].to_le_bytes());
                    }
                }
                self.out.write_all(&buf)?;
            }
        }
        Ok(())
    }

    fn finish(mut self) -> anyhow::Result<u64> {
        if self.format == EdgeFormat::Npy && self.seekable {
            self.out
                .rewind_write(&npy_header(self.rows, self.columns))?;
        }
        self.out.flush()?;
        Ok(self.rows)
    }
}

fn itoa(v: u32) -> String {
    v.to_string()
}

fn write_ids(path: &str, format: EdgeFormat, ids: &[u32]) -> anyhow::Result<()> {
    let mut out = std::io::BufWriter::new(std::fs::File::create(path)?);
    if format == EdgeFormat::Npy {
        out.write_all(&npy_header(ids.len() as u64, 1))?;
    }
    for &v in ids {
        out.write_all(&v.to_le_bytes())?;
    }
    out.flush()?;
    Ok(())
}

/// The TSV node map: dense id, the file's node id, the term.
fn write_node_terms(rete: &Rete, path: &str, nodes: &[u32]) -> anyhow::Result<()> {
    let mut out = std::io::BufWriter::new(std::fs::File::create(path)?);
    writeln!(out, "id\tnode\tterm")?;
    let mut at = 0usize;
    for batch in nodes.chunks(1 << 16) {
        let terms = node_terms(rete, batch, QueryLimits::NONE)?;
        for (i, t) in terms.into_iter().enumerate() {
            let term = t.unwrap_or_default().replace(['\t', '\n', '\r'], " ");
            writeln!(out, "{}\t{}\t{}", at + i, batch[i], term)?;
        }
        at += batch.len();
    }
    out.flush()?;
    Ok(())
}

/// An `.npy` version 1.0 header for a 1-D array of `len` elements with `descr`
/// (`"<u4"` or `"<u8"`), padded with spaces to [`NPY_HEADER`] bytes.
fn npy_header_1d(len: u64, descr: &str) -> Vec<u8> {
    let dict = format!("{{'descr': '{descr}', 'fortran_order': False, 'shape': ({len},), }}");
    let mut h = Vec::with_capacity(NPY_HEADER);
    h.extend_from_slice(b"\x93NUMPY\x01\x00");
    h.extend_from_slice(&((NPY_HEADER - 10) as u16).to_le_bytes());
    h.extend_from_slice(dict.as_bytes());
    while h.len() < NPY_HEADER - 1 {
        h.push(b' ');
    }
    h.push(b'\n');
    h
}

pub(crate) fn edges(mut args: EdgesArgs) -> anyhow::Result<()> {
    let started = std::time::Instant::now();
    let query =
        crate::commands::query_text::read_optional(args.query.take(), args.query_file.as_deref())?;
    if args.nodes.is_some() && args.ids != EdgeIds::Dense {
        anyhow::bail!("--nodes is the map of a dense numbering: use --ids dense");
    }
    if !args.csr && args.index_width != 32 {
        anyhow::bail!("--index-width requires --csr");
    }
    if !args.csr && args.indptr.is_some() {
        anyhow::bail!("--indptr requires --csr");
    }
    if args.csr
        && args.format == EdgeFormat::Npy
        && (args.output.is_none() || args.indptr.is_none())
    {
        anyhow::bail!("--csr --format npy needs both --output (indices) and --indptr (indptr)");
    }
    let budget = crate::commands::range_source::query_budget(args.memory_budget_mb);
    let (rete, remote) = if crate::commands::range_source::is_url(&args.file) {
        let (rete, reader) = crate::commands::url::open_url_lazy(&args.file, budget)?;
        (rete, Some(reader))
    } else {
        (
            crate::commands::range_source::open_local_budget(&args.file, budget)?,
            None,
        )
    };
    let ids = match args.ids {
        EdgeIds::Dense => IdSpace::Dense,
        EdgeIds::Dictionary => IdSpace::Dictionary,
    };
    let limits = args.limits.limits();
    let (rows, node_count, node_map) = if args.csr {
        from_csr(&rete, &args, ids, limits)?
    } else {
        match query {
            Some(q) => from_query(&rete, &args, &q, ids, limits)?,
            None => from_index(&rete, &args, ids, limits)?,
        }
    };
    if let (Some(path), Some(map)) = (&args.nodes, &node_map) {
        match args.format {
            EdgeFormat::Csv => write_node_terms(&rete, path, map)?,
            f => write_ids(path, f, map)?,
        }
    }
    eprintln!(
        "{rows} edge(s), {node_count} node(s) in {:.2} s",
        started.elapsed().as_secs_f64()
    );
    if let Some(r) = remote {
        eprintln!(
            "(fetched {} bytes in {} range request(s); file is {} bytes)",
            r.bytes_read(),
            r.requests(),
            r.len()
        );
    }
    Ok(())
}

type Written = (u64, u32, Option<Vec<u32>>);

fn from_index(
    rete: &Rete,
    args: &EdgesArgs,
    ids: IdSpace,
    limits: QueryLimits,
) -> anyhow::Result<Written> {
    let graph = if !args.graphs.is_empty() {
        GraphScope::Named(args.graphs.clone())
    } else if args.union_default_graph {
        GraphScope::Union
    } else {
        GraphScope::Default
    };
    let spec = EdgeSpec {
        predicates: args.predicates.clone(),
        graph,
        with_predicate: args.with_predicate,
        limits,
    };
    // A dense numbering needs the node set first.
    let set = match ids {
        IdSpace::Dense => Some(edge_nodes(rete, &spec)?),
        IdSpace::Dictionary => None,
    };
    let mut names = vec!["src".to_string(), "dst".to_string()];
    if spec.with_predicate {
        names.push("pred".to_string());
    }
    let mut sink = Sink::open(args, names.len(), &names)?;
    let mut write_err: Option<std::io::Error> = None;
    let mut mapped = (Vec::new(), Vec::new());
    for_each_edge_chunk(rete, &spec, args.chunk, &mut |c| {
        let (s, d): (&[u32], &[u32]) = match &set {
            Some(set) => {
                mapped.0.clear();
                mapped.1.clear();
                for (&a, &b) in c.src.iter().zip(&c.dst) {
                    // A node of the first pass: the file did not change.
                    mapped.0.push(set.rank(a).unwrap_or(u32::MAX));
                    mapped.1.push(set.rank(b).unwrap_or(u32::MAX));
                }
                (&mapped.0, &mapped.1)
            }
            None => (&c.src, &c.dst),
        };
        let r = if spec.with_predicate {
            sink.rows(&[s, d, &c.pred])
        } else {
            sink.rows(&[s, d])
        };
        r.map_err(|e| {
            write_err = Some(e);
            rete_core::edges::EdgeError::Unsupported("the output could not be written")
        })
    })
    .map_err(|e| match write_err.take() {
        Some(io) => anyhow::Error::from(io),
        None => anyhow::Error::msg(e.to_string()),
    })?;
    let rows = sink.finish()?;
    let (n, map) = match set {
        Some(s) => (s.len(), Some(s.nodes())),
        None => (rete.dictionary().node_count(), None),
    };
    Ok((rows, n, map))
}

fn from_query(
    rete: &Rete,
    args: &EdgesArgs,
    query: &str,
    ids: IdSpace,
    limits: QueryLimits,
) -> anyhow::Result<Written> {
    let nulls = match args.nulls {
        EdgeNulls::Error => Nulls::Error,
        EdgeNulls::Keep => Nulls::Keep,
        EdgeNulls::Drop => Nulls::Drop,
    };
    let opts = QueryOpts {
        union_default_graph: args.union_default_graph,
        limits,
        ..QueryOpts::default()
    };
    let r = query_edges(rete, query, opts, &[], nulls, ids)?;
    let mut sink = Sink::open(args, r.columns.len(), &r.vars)?;
    let cols: Vec<&[u32]> = r.columns.iter().map(|c| c.as_slice()).collect();
    let n = cols.first().map_or(0, |c| c.len());
    for start in (0..n).step_by(args.chunk.max(1)) {
        let end = (start + args.chunk.max(1)).min(n);
        let part: Vec<&[u32]> = cols.iter().map(|c| &c[start..end]).collect();
        sink.rows(&part)?;
    }
    let rows = sink.finish()?;
    let map = (ids == IdSpace::Dense).then(|| r.nodes.clone());
    Ok((rows, r.node_count, map))
}

fn open_out_writer(path: Option<&str>) -> std::io::Result<Box<dyn Write>> {
    match path {
        Some(p) => Ok(Box::new(std::io::BufWriter::with_capacity(
            1 << 20,
            std::fs::File::create(p)?,
        ))),
        None => Ok(Box::new(std::io::BufWriter::with_capacity(
            1 << 20,
            std::io::stdout(),
        ))),
    }
}

enum CsrIndices {
    U32(Vec<u32>),
    U64(Vec<u64>),
}

impl CsrIndices {
    fn len(&self) -> usize {
        match self {
            Self::U32(v) => v.len(),
            Self::U64(v) => v.len(),
        }
    }

    fn width(&self) -> u64 {
        match self {
            Self::U32(_) => 32,
            Self::U64(_) => 64,
        }
    }

    fn npy_descr(&self) -> &'static str {
        match self {
            Self::U32(_) => "<u4",
            Self::U64(_) => "<u8",
        }
    }

    fn write_le(&self, out: &mut dyn Write) -> std::io::Result<()> {
        match self {
            Self::U32(v) => {
                for chunk in v.chunks(16_384) {
                    let mut buf = Vec::with_capacity(chunk.len() * 4);
                    for &x in chunk {
                        buf.extend_from_slice(&x.to_le_bytes());
                    }
                    out.write_all(&buf)?;
                }
            }
            Self::U64(v) => {
                for chunk in v.chunks(8_192) {
                    let mut buf = Vec::with_capacity(chunk.len() * 8);
                    for &x in chunk {
                        buf.extend_from_slice(&x.to_le_bytes());
                    }
                    out.write_all(&buf)?;
                }
            }
        }
        Ok(())
    }

    fn write_csv_lines(&self, out: &mut dyn Write) -> std::io::Result<()> {
        writeln!(out, "indices")?;
        match self {
            Self::U32(v) => {
                for &x in v {
                    writeln!(out, "{x}")?;
                }
            }
            Self::U64(v) => {
                for &x in v {
                    writeln!(out, "{x}")?;
                }
            }
        }
        Ok(())
    }

    fn write_csv_row(&self, out: &mut dyn Write) -> std::io::Result<()> {
        out.write_all(b"indices")?;
        match self {
            Self::U32(v) => {
                for &x in v {
                    write!(out, ",{x}")?;
                }
            }
            Self::U64(v) => {
                for &x in v {
                    write!(out, ",{x}")?;
                }
            }
        }
        out.write_all(b"\n")
    }
}

fn write_u64_le(values: &[u64], out: &mut dyn Write) -> std::io::Result<()> {
    for chunk in values.chunks(8_192) {
        let mut buf = Vec::with_capacity(chunk.len() * 8);
        for &x in chunk {
            buf.extend_from_slice(&x.to_le_bytes());
        }
        out.write_all(&buf)?;
    }
    Ok(())
}

fn from_csr(
    rete: &Rete,
    args: &EdgesArgs,
    ids: IdSpace,
    limits: QueryLimits,
) -> anyhow::Result<Written> {
    let graph = if !args.graphs.is_empty() {
        GraphScope::Named(args.graphs.clone())
    } else if args.union_default_graph {
        GraphScope::Union
    } else {
        GraphScope::Default
    };
    let spec = EdgeSpec {
        predicates: args.predicates.clone(),
        graph,
        with_predicate: false,
        limits,
    };
    let opts = CsrOpts {
        ids,
        direction: match args.direction {
            CsrDirection::Out => Direction::Out,
            CsrDirection::In => Direction::In,
        },
        simple: args.simple,
    };
    let (indptr, indices, node_count, node_map) = if args.index_width == 64 {
        let c = csr_u64(rete, &spec, opts)?;
        (c.indptr, CsrIndices::U64(c.indices), c.node_count, c.nodes)
    } else {
        let c = csr(rete, &spec, opts)?;
        let map = (ids == IdSpace::Dense).then_some(c.nodes);
        (c.indptr, CsrIndices::U32(c.indices), c.node_count, map)
    };
    let edge_count = indices.len() as u64;

    match args.format {
        EdgeFormat::Csv => {
            if let Some(ptr_path) = args.indptr.as_deref() {
                let mut ptr_out = open_out_writer(Some(ptr_path))?;
                writeln!(ptr_out, "indptr")?;
                for &v in &indptr {
                    writeln!(ptr_out, "{v}")?;
                }
                ptr_out.flush()?;
                let mut idx_out = open_out_writer(args.output.as_deref())?;
                indices.write_csv_lines(&mut *idx_out)?;
                idx_out.flush()?;
            } else {
                let mut out = open_out_writer(args.output.as_deref())?;
                out.write_all(b"indptr")?;
                for &v in &indptr {
                    write!(out, ",{v}")?;
                }
                out.write_all(b"\n")?;
                indices.write_csv_row(&mut *out)?;
                out.flush()?;
            }
        }
        EdgeFormat::Bin => {
            if let Some(ptr_path) = args.indptr.as_deref() {
                let mut ptr_out = open_out_writer(Some(ptr_path))?;
                write_u64_le(&indptr, &mut *ptr_out)?;
                ptr_out.flush()?;
                let mut idx_out = open_out_writer(args.output.as_deref())?;
                indices.write_le(&mut *idx_out)?;
                idx_out.flush()?;
            } else {
                let mut out = open_out_writer(args.output.as_deref())?;
                out.write_all(&(node_count as u64).to_le_bytes())?;
                out.write_all(&edge_count.to_le_bytes())?;
                out.write_all(&indices.width().to_le_bytes())?;
                write_u64_le(&indptr, &mut *out)?;
                indices.write_le(&mut *out)?;
                out.flush()?;
            }
        }
        EdgeFormat::Npy => {
            let ptr_path = args
                .indptr
                .as_deref()
                .expect("validated --indptr for --csr --format npy");
            let idx_path = args
                .output
                .as_deref()
                .expect("validated --output for --csr --format npy");
            let mut ptr_out = open_out_writer(Some(ptr_path))?;
            ptr_out.write_all(&npy_header_1d(indptr.len() as u64, "<u8"))?;
            write_u64_le(&indptr, &mut *ptr_out)?;
            ptr_out.flush()?;

            let mut idx_out = open_out_writer(Some(idx_path))?;
            idx_out.write_all(&npy_header_1d(edge_count, indices.npy_descr()))?;
            indices.write_le(&mut *idx_out)?;
            idx_out.flush()?;
        }
    }

    Ok((edge_count, node_count, node_map))
}
