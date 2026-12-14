//! SQLLogicTest-inspired declarative `.slt` runner for SPARQL 1.1 & 1.2 over `StorageMatrix`.
//!
//! File grammar:
//! - `# ...` line comments and blank lines outside blocks.
//! - `dataset <name> [turtle|trig|nquads|rdf-star]`
//!   `<RDF statements...>`
//!   `----`
//!   Parses the inline dataset, builds a `StorageMatrix` across active storage
//!   configurations, and makes `<name>` the current dataset.
//! - `use <name>`
//!   Switches the current dataset back to a previously declared `<name>`.
//! - `query <rowsort|nosort|ask|count|error> [oxigraph] [label]`
//!   `<SPARQL query...>`
//!   `----`
//!   `<expected output lines...>`
//!   `<blank line or EOF>`
//!   Runs the query across every configuration in the current `StorageMatrix`
//!   (and against Oxigraph 0.5 when `oxigraph` is specified) and checks the
//!   expected answer. Use `(empty)` (or an immediate blank line after `----`)
//!   for 0 expected rows. Multiple columns in `SELECT` are formatted separated
//!   by `\t` (or ` | ` in expected blocks, normalized to `\t`).

use std::collections::HashMap;
use std::path::Path;

use anyhow::{bail, Context, Result};
use rete_core::ingest::{parse_quads, parse_trig_surface, QuotedTripleSurface, RawQuad};

use crate::harness::{SuiteCtx, SuiteReport};
use crate::matrix::{NormalizedOutput, StorageMatrix};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SltQueryMode {
    RowSort,
    NoSort,
    Ask,
    Count,
    Error,
}

#[derive(Debug, Clone)]
pub enum SltItem {
    Dataset {
        line: usize,
        name: String,
        format: String,
        body: String,
    },
    Use {
        line: usize,
        name: String,
    },
    Query {
        line: usize,
        mode: SltQueryMode,
        oxigraph: bool,
        label: Option<String>,
        sparql: String,
        expected: Vec<String>,
    },
}

pub fn parse_slt(source: &str, file_label: &str) -> Result<Vec<SltItem>> {
    let lines: Vec<&str> = source.lines().collect();
    let mut i = 0usize;
    let mut items = Vec::new();

    while i < lines.len() {
        let raw = lines[i].trim_end_matches('\r');
        let trimmed = raw.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("dataset ") {
            let start_line = i + 1;
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.is_empty() {
                bail!("{file_label}:{start_line}: `dataset` requires a <name>");
            }
            let name = parts[0].to_string();
            let format = parts.get(1).copied().unwrap_or("trig").to_ascii_lowercase();
            i += 1;
            let mut body = String::new();
            let mut closed = false;
            while i < lines.len() {
                let l = lines[i].trim_end_matches('\r');
                if l.trim() == "----" {
                    closed = true;
                    i += 1;
                    break;
                }
                body.push_str(l);
                body.push('\n');
                i += 1;
            }
            if !closed {
                bail!("{file_label}:{start_line}: unterminated `dataset {name}` block (missing `----`)");
            }
            items.push(SltItem::Dataset {
                line: start_line,
                name,
                format,
                body,
            });
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("use ") {
            let start_line = i + 1;
            let name = rest.trim().to_string();
            if name.is_empty() {
                bail!("{file_label}:{start_line}: `use` requires a dataset <name>");
            }
            items.push(SltItem::Use {
                line: start_line,
                name,
            });
            i += 1;
            continue;
        }

        if let Some(rest) = trimmed.strip_prefix("query ") {
            let start_line = i + 1;
            let tokens: Vec<&str> = rest.split_whitespace().collect();
            if tokens.is_empty() {
                bail!("{file_label}:{start_line}: `query` requires a mode");
            }
            let mode = match tokens[0].to_ascii_lowercase().as_str() {
                "rowsort" => SltQueryMode::RowSort,
                "nosort" => SltQueryMode::NoSort,
                "ask" => SltQueryMode::Ask,
                "count" => SltQueryMode::Count,
                "error" => SltQueryMode::Error,
                other => bail!(
                    "{file_label}:{start_line}: unknown query mode `{other}` (expected rowsort|nosort|ask|count|error)"
                ),
            };
            let mut oxigraph = false;
            let mut label_parts = Vec::new();
            for &tok in &tokens[1..] {
                if tok.eq_ignore_ascii_case("oxigraph") {
                    oxigraph = true;
                } else {
                    label_parts.push(tok);
                }
            }
            let label = (!label_parts.is_empty()).then(|| label_parts.join(" "));

            i += 1;
            let mut sparql = String::new();
            let mut found_sep = false;
            while i < lines.len() {
                let l = lines[i].trim_end_matches('\r');
                if l.trim() == "----" {
                    found_sep = true;
                    i += 1;
                    break;
                }
                sparql.push_str(l);
                sparql.push('\n');
                i += 1;
            }
            if !found_sep {
                bail!("{file_label}:{start_line}: query missing `----` answer separator");
            }

            let mut expected = Vec::new();
            while i < lines.len() {
                let l = lines[i].trim_end_matches('\r');
                if l.trim().is_empty() {
                    i += 1;
                    break;
                }
                expected.push(l.to_string());
                i += 1;
            }
            if expected.len() == 1 && expected[0].trim() == "(empty)" {
                expected.clear();
            }

            items.push(SltItem::Query {
                line: start_line,
                mode,
                oxigraph,
                label,
                sparql: sparql.trim().to_string(),
                expected,
            });
            continue;
        }

        bail!("{file_label}:{}: unexpected directive `{trimmed}`", i + 1);
    }

    Ok(items)
}

fn parse_dataset_quads(format: &str, body: &str) -> Result<Vec<RawQuad>> {
    if body.trim().is_empty() {
        return Ok(Vec::new());
    }
    match format {
        "nquads" | "nq" | "nt" | "ntriples" => {
            parse_quads(body).map_err(|e| anyhow::anyhow!("parse_quads: {e}"))
        }
        "rdf-star" | "turtle-star" | "trig-star" => {
            parse_trig_surface(body, QuotedTripleSurface::RdfStar)
                .map_err(|e| anyhow::anyhow!("parse_trig_surface(RdfStar): {e}"))
        }
        "turtle" | "ttl" | "trig" | "rdf12" => parse_trig_surface(body, QuotedTripleSurface::Rdf12)
            .map_err(|e| anyhow::anyhow!("parse_trig_surface(Rdf12): {e}")),
        other => bail!("unsupported SLT dataset format `{other}`"),
    }
}

fn format_row(row: &[Option<String>]) -> String {
    row.iter()
        .map(|c| c.as_deref().unwrap_or("UNDEF"))
        .collect::<Vec<_>>()
        .join("\t")
}

fn normalize_expected_line(line: &str, ncols: usize) -> String {
    if ncols > 1 && !line.contains('\t') && line.contains(" | ") {
        line.split(" | ").collect::<Vec<_>>().join("\t")
    } else {
        line.to_string()
    }
}

/// Execute one `.slt` file against `StorageMatrix`, recording all assertions into `report`.
/// Returns the number of queries executed from this file.
pub fn run_slt_file(path: &Path, ctx: &SuiteCtx, report: &mut SuiteReport) -> Result<usize> {
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("unknown.slt");
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("read SLT file {}", path.display()))?;
    let items = parse_slt(&text, file_name)?;

    let mut matrices: HashMap<String, StorageMatrix> = HashMap::new();
    let mut queries_run = 0usize;

    // Provide a default empty dataset so standalone constant/BIND queries work immediately.
    matrices.insert(
        "empty".to_string(),
        StorageMatrix::build(&format!("{file_name}:empty"), &[], ctx.mode, report)?,
    );
    let mut current = "empty".to_string();

    for item in items {
        match item {
            SltItem::Dataset {
                line,
                name,
                format,
                body,
            } => {
                let quads = parse_dataset_quads(&format, &body)
                    .with_context(|| format!("{file_name}:{line} dataset `{name}`"))?;
                let matrix =
                    StorageMatrix::build(&format!("{file_name}:{name}"), &quads, ctx.mode, report)?;
                matrices.insert(name.clone(), matrix);
                current = name;
            }
            SltItem::Use { line, name } => {
                if !matrices.contains_key(&name) {
                    bail!("{file_name}:{line}: `use {name}` references undeclared dataset");
                }
                current = name;
            }
            SltItem::Query {
                line,
                mode,
                oxigraph,
                label,
                sparql,
                expected,
            } => {
                let case_name = match &label {
                    Some(l) => format!("{file_name}:{line} ({l})"),
                    None => format!("{file_name}:{line}"),
                };
                if !ctx.matches_filter(&case_name) {
                    continue;
                }
                let matrix = matrices
                    .get(current.as_str())
                    .expect("current dataset must exist in matrices map");

                queries_run += 1;

                match mode {
                    SltQueryMode::Error => {
                        let sub = expected.first().map(|s| s.as_str());
                        matrix.assert_query_error(&case_name, &sparql, sub, report);
                    }
                    SltQueryMode::Ask => {
                        if let Some(out) =
                            matrix.assert_query(&case_name, &sparql, false, oxigraph, report)
                        {
                            match out {
                                NormalizedOutput::Ask(b) => {
                                    let got = if b { "true" } else { "false" };
                                    let want = expected.first().map(|s| s.trim()).unwrap_or("");
                                    report.check_eq(got, want, &case_name);
                                }
                                other => report.fail(format!(
                                    "{case_name}: expected ASK result, got {other:?}"
                                )),
                            }
                        }
                    }
                    SltQueryMode::Count => {
                        if let Some(out) =
                            matrix.assert_query(&case_name, &sparql, false, oxigraph, report)
                        {
                            let got = match out {
                                NormalizedOutput::Select { rows, .. } => rows.len(),
                                NormalizedOutput::Graph(t) => t.len(),
                                NormalizedOutput::Ask(b) => usize::from(b),
                            };
                            let want: usize = expected
                                .first()
                                .and_then(|s| s.trim().parse().ok())
                                .unwrap_or(usize::MAX);
                            report.check_eq(got, want, &case_name);
                        }
                    }
                    SltQueryMode::RowSort | SltQueryMode::NoSort => {
                        let ordered = mode == SltQueryMode::NoSort;
                        if let Some(out) =
                            matrix.assert_query(&case_name, &sparql, ordered, oxigraph, report)
                        {
                            match out {
                                NormalizedOutput::Select { vars, rows } => {
                                    let mut got_lines: Vec<String> =
                                        rows.iter().map(|r| format_row(r)).collect();
                                    let mut want_lines: Vec<String> = expected
                                        .iter()
                                        .map(|l| normalize_expected_line(l, vars.len()))
                                        .collect();
                                    if !ordered {
                                        got_lines.sort();
                                        want_lines.sort();
                                    }
                                    report.check_eq(got_lines, want_lines, &case_name);
                                }
                                NormalizedOutput::Graph(triples) => {
                                    let mut got_lines: Vec<String> = triples
                                        .iter()
                                        .map(|(s, p, o)| format!("{s}\t{p}\t{o}"))
                                        .collect();
                                    let mut want_lines: Vec<String> = expected
                                        .iter()
                                        .map(|l| normalize_expected_line(l, 3))
                                        .collect();
                                    got_lines.sort();
                                    want_lines.sort();
                                    report.check_eq(got_lines, want_lines, &case_name);
                                }
                                NormalizedOutput::Ask(b) => report.fail(format!(
                                    "{case_name}: expected SELECT/CONSTRUCT rows, got ASK({b})"
                                )),
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(queries_run)
}
