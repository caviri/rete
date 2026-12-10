//! The local-query group: evaluate queries against a `.rete` file on disk — a
//! single triple pattern (`query`), a Basic Graph Pattern (`bgp`), a SPARQL
//! query (`sparql`), a GQL query (`gql`), and the read-only Cypher subset
//! (`cypher`). The HTTP/range
//! variants live in `commands::url`; the result rendering lives in `main.rs`.

use rete_core::{eval_bgp, ByteRange, PatternTerm, TriplePattern, TripleProvenance};
use serde_json::json;

use crate::commands::range_source::{open_local_budget, open_local_query, query_budget};
use crate::commands::render::{print_query_output, print_query_output_warned};
use rete_core::cypher;

/// Query a triple pattern: unspecified positions are variables, terms match as
/// canonical N-Triples tokens.
pub(crate) fn query(
    file: &str,
    s: Option<String>,
    p: Option<String>,
    o: Option<String>,
) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    let results = rete.query(s.as_deref(), p.as_deref(), o.as_deref());
    for (s, p, o) in &results {
        println!("{s} {p} {o} .");
    }
    eprintln!("{} result(s)", results.len());
    Ok(())
}

fn range_json(range: ByteRange) -> serde_json::Value {
    json!({
        "offset": range.offset,
        "len": range.len,
        "end": range.end(),
    })
}

fn provenance_json(m: &TripleProvenance) -> serde_json::Value {
    let tile = match (&m.tile, m.tile_range) {
        (Some(id), Some(range)) => json!({
            "available": true,
            "id": id,
            "range": range_json(range),
        }),
        (Some(id), None) => json!({
            "available": true,
            "id": id,
        }),
        _ => json!({
            "available": false,
            "reason": "not_materialized",
        }),
    };

    json!({
        "terms": {
            "subject": m.terms.0,
            "predicate": m.terms.1,
            "object": m.terms.2,
        },
        "ids": {
            "subject": m.ids.0,
            "predicate": m.ids.1,
            "object": m.ids.2,
        },
        "provenance": {
            "graph": m.graph.as_deref().unwrap_or("default"),
            "matched_pattern": {
                "subject": m.matched_pattern.0,
                "predicate": m.matched_pattern.1,
                "object": m.matched_pattern.2,
            },
            "index_permutation": m.index_permutation.name(),
            "index_section": m.index_permutation.section_index(),
            "dictionary_range": range_json(m.dictionary_range),
            "index_range": range_json(m.index_range),
            "index_section_range": range_json(m.index_section_range),
            "pyramid_range": m.pyramid_range.map(range_json),
            "tile": tile,
        },
    })
}

/// Explain the provenance of each triple-pattern match.
pub(crate) fn why(
    file: &str,
    s: Option<String>,
    p: Option<String>,
    o: Option<String>,
    as_json: bool,
) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    let results = rete.query_with_provenance(s.as_deref(), p.as_deref(), o.as_deref());
    print_provenance(s.as_deref(), p.as_deref(), o.as_deref(), &results, as_json)
}

/// Render triple-pattern provenance (text or JSON). Shared by the on-disk `why`
/// and the remote [`crate::commands::url::why_url`].
pub(crate) fn print_provenance(
    s: Option<&str>,
    p: Option<&str>,
    o: Option<&str>,
    results: &[TripleProvenance],
    as_json: bool,
) -> anyhow::Result<()> {
    if as_json {
        let out = json!({
            "schemaVersion": crate::JSON_SCHEMA_VERSION,
            "pattern": { "subject": s, "predicate": p, "object": o },
            "result_count": results.len(),
            "results": results.iter().map(provenance_json).collect::<Vec<_>>(),
        });
        println!("{}", serde_json::to_string_pretty(&out)?);
    } else {
        for m in results {
            println!("{} {} {} .", m.terms.0, m.terms.1, m.terms.2);
            println!("  ids: s={} p={} o={}", m.ids.0, m.ids.1, m.ids.2);
            println!("  graph: {}", m.graph.as_deref().unwrap_or("default"));
            println!(
                "  index: {} section {} bytes [{}..{})",
                m.index_permutation.name(),
                m.index_permutation.section_index(),
                m.index_range.offset,
                m.index_range.end()
            );
            println!(
                "  index section payload: bytes [{}..{})",
                m.index_section_range.offset,
                m.index_section_range.end()
            );
            println!(
                "  dictionary: bytes [{}..{})",
                m.dictionary_range.offset,
                m.dictionary_range.end()
            );
            if let Some(range) = m.pyramid_range {
                println!("  pyramid: bytes [{}..{})", range.offset, range.end());
            } else {
                println!("  pyramid: absent");
            }
            match (&m.tile, m.tile_range) {
                (Some(id), Some(range)) => {
                    println!("  tile: {id} bytes [{}..{})", range.offset, range.end())
                }
                (Some(id), None) => println!("  tile: {id}"),
                _ => println!("  tile: not materialized (pre-tiling file)"),
            }
        }
        eprintln!("{} result(s)", results.len());
    }

    Ok(())
}

/// Evaluate a Basic Graph Pattern: patterns separated by ` . `, terms by spaces,
/// `?name` is a variable.
pub(crate) fn bgp(file: &str, query: &str) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;

    let mut patterns = Vec::new();
    for clause in query.split(" . ") {
        let toks: Vec<&str> = clause.split_whitespace().collect();
        if toks.len() != 3 {
            anyhow::bail!("each pattern needs 3 terms, got: {clause:?}");
        }
        patterns.push(TriplePattern {
            s: PatternTerm::parse(toks[0]),
            p: PatternTerm::parse(toks[1]),
            o: PatternTerm::parse(toks[2]),
        });
    }

    let solutions = eval_bgp(&rete, &patterns);
    for sol in &solutions {
        let row: Vec<String> = sol.iter().map(|(k, v)| format!("?{k}={v}")).collect();
        println!("{}", row.join("  "));
    }
    eprintln!("{} solution(s)", solutions.len());
    Ok(())
}

/// Run a SPARQL query (SELECT / ASK / CONSTRUCT) against a local file.
///
/// `memory_budget_mb` bounds the lazy open's dictionary, tile and block caches
/// (see [`query_budget`]); a small file still opens whole.
#[allow(clippy::too_many_arguments)]
pub(crate) fn sparql(
    file: &str,
    query: &str,
    json: bool,
    entail: bool,
    union_default_graph: bool,
    memory_budget_mb: Option<u64>,
    limits: rete_core::QueryLimits,
    surface: rete_core::ingest::QuotedTripleSurface,
    services: &super::service_http::ServiceArgs,
) -> anyhow::Result<()> {
    let mut rete = open_local_budget(file, query_budget(memory_budget_mb))?;
    // SERVICE blocks federate to remote SPARQL endpoints over HTTP, or to
    // `.rete` files (see `ServiceArgs`).
    rete.set_service_client(services.client()?);
    let opts = rete_core::QueryOpts {
        reason: entail,
        union_default_graph,
        limits,
        quoted_triple_syntax: surface,
    };
    let (result, warnings) = rete_core::eval_query_with_warnings(&rete, query, opts)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    print_query_output_warned(&result, &warnings, json);
    Ok(())
}

/// The switches of `rete gql`.
pub(crate) struct GqlRun<'a> {
    pub to_sparql: bool,
    pub json: bool,
    pub entail: bool,
    pub union_default_graph: bool,
    pub memory_budget_mb: Option<u64>,
    pub limits: rete_core::QueryLimits,
    pub surface: rete_core::ingest::QuotedTripleSurface,
    pub services: &'a super::service_http::ServiceArgs,
}

/// Run a GQL read query against a local file or an http(s) URL: translate it
/// with [`rete_core::gql_to_sparql`] (bare names resolve against the file),
/// then evaluate the SPARQL exactly as `rete sparql` / `rete sparql-url` do.
pub(crate) fn gql(source: &str, query: &str, run: GqlRun<'_>) -> anyhow::Result<()> {
    let budget = query_budget(run.memory_budget_mb);
    let remote = source.starts_with("http://") || source.starts_with("https://");
    let (mut rete, reader) = if remote {
        let (rete, reader) = super::url::open_url_lazy(source, budget)?;
        (rete, Some(reader))
    } else {
        (open_local_budget(source, budget)?, None)
    };
    let sparql = rete_core::gql_to_sparql(&rete, query).map_err(|e| anyhow::anyhow!("{e}"))?;
    if run.to_sparql {
        println!("{sparql}");
        return Ok(());
    }
    rete.set_service_client(run.services.client()?);
    let opts = rete_core::QueryOpts {
        reason: run.entail,
        union_default_graph: run.union_default_graph,
        limits: run.limits,
        quoted_triple_syntax: run.surface,
    };
    let (result, warnings) = rete_core::eval_query_with_warnings(&rete, &sparql, opts)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    if let Some(reader) = reader {
        if rete.index_incomplete() {
            anyhow::bail!(
                "a range request failed while streaming index tiles from {source}; \
                 results would be incomplete — retry"
            );
        }
        print_query_output_warned(&result, &warnings, run.json);
        eprintln!(
            "(fetched {} bytes in {} range request(s); file is {} bytes)",
            reader.bytes_read(),
            reader.requests(),
            rete_core::RangeReader::len(&*reader)
        );
    } else {
        print_query_output_warned(&result, &warnings, run.json);
    }
    Ok(())
}

/// Run a read-only Cypher-subset query: translate it to SPARQL (see
/// `cypher.rs`), evaluate with the existing engine, and render like `sparql`.
pub(crate) fn cypher_cmd(file: &str, query: &str, base: &str, json: bool) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    let result = cypher::eval_cypher(&rete, query, base).map_err(|e| anyhow::anyhow!("{e}"))?;
    print_query_output(&result, json);
    Ok(())
}

static DEFAULT_RDF_STAR: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The reading of `<< s p o >>` for the queries and updates a long-running
/// command (`serve`, `local`) takes over its lifetime; set once at start.
pub(crate) fn set_default_surface(s: rete_core::ingest::QuotedTripleSurface) {
    DEFAULT_RDF_STAR.store(
        s == rete_core::ingest::QuotedTripleSurface::RdfStar,
        std::sync::atomic::Ordering::Relaxed,
    );
}

pub(crate) fn default_surface() -> rete_core::ingest::QuotedTripleSurface {
    if DEFAULT_RDF_STAR.load(std::sync::atomic::Ordering::Relaxed) {
        rete_core::ingest::QuotedTripleSurface::RdfStar
    } else {
        rete_core::ingest::QuotedTripleSurface::Rdf12
    }
}

/// Parse a SPARQL Update under `surface`, naming a syntax error `parse: …`.
pub(crate) fn parse_update_surface(
    text: &str,
    surface: rete_core::ingest::QuotedTripleSurface,
) -> anyhow::Result<spargebra::Update> {
    rete_core::parse_update(text, surface).map_err(|e| match e {
        rete_core::SparqlError::Parse(m) => anyhow::anyhow!("parse: {m}"),
        other => anyhow::anyhow!("{other}"),
    })
}

/// [`parse_update_surface`] under the process default.
pub(crate) fn parse_update_text(text: &str) -> anyhow::Result<spargebra::Update> {
    parse_update_surface(text, default_surface())
}

/// How `<< s p o >>`, `~ r` and `{| … |}` in a query are read: the mirror of
/// `rete build --quoted-triple-syntax`, same two values.
#[derive(clap::Args, Debug, Clone, Default)]
pub(crate) struct QuerySyntaxArgs {
    /// How `<< s p o >>`, `~ r` and `{| … |}` in the QUERY are read when it has
    /// no `VERSION` declaration: `rdf12` (default) — SPARQL 1.2 reifiers, sugar
    /// for `?r rdf:reifies <<( s p o )>>`, which finds what a file built from
    /// RDF 1.2 input holds — or `rdf-star`, a quoted triple in subject
    /// position, which finds what a file built with `--quoted-triple-syntax
    /// rdf-star` holds. `VERSION "1.2"` and `VERSION "1.1"` at the top of a
    /// query say the same per query. `<<( s p o )>>` is a triple term under both.
    #[arg(long = "quoted-triple-syntax", value_parser = ["rdf12", "rdf-star"])]
    quoted_triple_syntax: Option<String>,
}

impl QuerySyntaxArgs {
    pub(crate) fn surface(&self) -> anyhow::Result<rete_core::ingest::QuotedTripleSurface> {
        super::export::parse_quoted_triple_syntax(
            self.quoted_triple_syntax.as_deref().unwrap_or("rdf12"),
        )
    }
}

/// Budgets that stop a query with a named error instead of letting it exhaust
/// memory or run on: see "Query limits" in docs/sparql.md. None set = no limit.
#[derive(clap::Args, Debug, Clone, Copy, Default)]
pub(crate) struct LimitArgs {
    /// Stop when one intermediate relation (a join's build side, a hash join's
    /// output, a sort, a DISTINCT set, the groups of an aggregate) holds more
    /// than this many rows. A row is one slot per query variable.
    #[arg(long = "max-rows-held", value_name = "ROWS")]
    max_rows_held: Option<u64>,
    /// Stop when the query has fetched more than this many MiB through the range
    /// reader (a lazy local open, or a remote file). A remote file of up to 8 MiB
    /// is fetched whole by the open, before any query runs: `sparql-url` and
    /// `federate` count those bytes against this limit (`--max-fetch-mb 0` stops
    /// at once), `gql` and `edges` on a URL do not. A local file opened whole
    /// reads nothing and is not limited by this.
    #[arg(long = "max-fetch-mb", value_name = "MIB")]
    max_fetch_mb: Option<u64>,
    /// Stop after this many seconds of evaluation (fractions allowed).
    #[arg(long = "timeout-s", value_name = "SECONDS")]
    timeout_s: Option<f64>,
    /// Stop when the result would have more than this many rows.
    #[arg(long = "max-result-rows", value_name = "ROWS")]
    max_result_rows: Option<u64>,
}

impl LimitArgs {
    pub(crate) fn limits(self) -> rete_core::QueryLimits {
        rete_core::QueryLimits {
            max_rows_held: self.max_rows_held,
            max_fetch_bytes: self.max_fetch_mb.map(|mb| mb.saturating_mul(1 << 20)),
            timeout: self
                .timeout_s
                .filter(|s| s.is_finite() && *s >= 0.0)
                .map(std::time::Duration::from_secs_f64),
            max_result_rows: self.max_result_rows,
        }
    }
}
