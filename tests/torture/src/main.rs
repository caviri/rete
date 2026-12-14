use std::path::PathBuf;
use std::time::Instant;

use anyhow::{bail, Result};
use clap::{Parser, ValueEnum};
use rete_torture::harness::{RunMode, SuiteCtx, SuiteReport};
use rete_torture::suites::SUITES;

#[derive(Debug, Clone, Copy, ValueEnum)]
enum CliMode {
    Fast,
    Standard,
    Soak,
}

impl From<CliMode> for RunMode {
    fn from(m: CliMode) -> Self {
        match m {
            CliMode::Fast => RunMode::Fast,
            CliMode::Standard => RunMode::Standard,
            CliMode::Soak => RunMode::Soak,
        }
    }
}

#[derive(Debug, Parser)]
#[command(
    name = "rete-torture",
    about = "On-demand SQLite/TH3/SQLLogicTest-inspired exhaustive testing framework for rete"
)]
struct Cli {
    /// Execution depth (`fast`: 5-config matrix; `standard`/`soak`: full 12-config matrix).
    #[arg(long, value_enum, default_value_t = CliMode::Fast)]
    mode: CliMode,

    /// Suite name(s) to run (repeatable or comma-separated; defaults to all registered suites).
    #[arg(long = "suite", value_delimiter = ',')]
    suites: Vec<String>,

    /// Deterministic PRNG seed for randomized/soak generators.
    #[arg(long, default_value_t = 0x5245_5445_5448_3300)]
    seed: u64,

    /// Enable live remote HTTP Range checks against https://data.graphplaza.com.
    #[arg(long, default_value_t = false)]
    live: bool,

    /// Substring filter for individual test cases / datasets.
    #[arg(long)]
    filter: Option<String>,

    /// Repository root path (defaults to two levels above `tests/torture`).
    #[arg(long)]
    repo_root: Option<PathBuf>,

    /// Emit machine-readable JSON summary on stdout.
    #[arg(long, default_value_t = false)]
    json: bool,

    /// List available suites and exit.
    #[arg(long, default_value_t = false)]
    list: bool,
}

#[derive(serde::Serialize)]
struct TotalReport {
    mode: RunMode,
    seed: u64,
    live: bool,
    total_cases: usize,
    total_assertions: usize,
    total_matrix_runs: usize,
    total_failures: usize,
    elapsed_ms: u128,
    suites: Vec<SuiteReport>,
}

fn default_repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn main() -> Result<()> {
    let cli = Cli::parse();

    if cli.list {
        for s in SUITES {
            println!("{:<22} {}", s.name, s.description);
        }
        return Ok(());
    }

    let selected: Vec<_> =
        if cli.suites.is_empty() || cli.suites.iter().any(|s| s.eq_ignore_ascii_case("all")) {
            SUITES.iter().collect()
        } else {
            let mut out = Vec::new();
            for want in &cli.suites {
                let Some(found) = SUITES
                    .iter()
                    .find(|s| s.name.eq_ignore_ascii_case(want.trim()))
                else {
                    let known: Vec<_> = SUITES.iter().map(|s| s.name).collect();
                    bail!("unknown suite `{want}` (available: {})", known.join(", "));
                };
                out.push(found);
            }
            out
        };

    let ctx = SuiteCtx {
        repo_root: cli.repo_root.unwrap_or_else(default_repo_root),
        mode: cli.mode.into(),
        seed: cli.seed,
        live: cli.live,
        filter: cli.filter,
    };

    let wall_start = Instant::now();
    let mut reports = Vec::with_capacity(selected.len());
    for entry in selected {
        if !cli.json {
            eprintln!(
                "==> [rete-torture] running suite `{}` (mode={}, seed=0x{:x}, live={})",
                entry.name, ctx.mode, ctx.seed, ctx.live
            );
        }
        let t0 = Instant::now();
        let mut rep = (entry.run)(&ctx)?;
        if rep.elapsed_ms == 0 {
            rep.elapsed_ms = t0.elapsed().as_millis();
        }
        if !cli.json {
            let status = if rep.is_ok() { "PASS" } else { "FAIL" };
            eprintln!(
                "    [{status}] {:<16} cases={} assertions={} matrix_runs={} failures={} ({} ms)",
                rep.suite,
                rep.cases,
                rep.assertions,
                rep.matrix_runs,
                rep.failures.len(),
                rep.elapsed_ms
            );
            for note in &rep.notes {
                eprintln!("      note: {note}");
            }
            for (idx, fail) in rep.failures.iter().enumerate() {
                if idx < 25 {
                    eprintln!("      FAIL #{}: {fail}", idx + 1);
                }
            }
            if rep.failures.len() > 25 {
                eprintln!("      ... and {} more failure(s)", rep.failures.len() - 25);
            }
        }
        reports.push(rep);
    }

    let total = TotalReport {
        mode: ctx.mode,
        seed: ctx.seed,
        live: ctx.live,
        total_cases: reports.iter().map(|r| r.cases).sum(),
        total_assertions: reports.iter().map(|r| r.assertions).sum(),
        total_matrix_runs: reports.iter().map(|r| r.matrix_runs).sum(),
        total_failures: reports.iter().map(|r| r.failures.len()).sum(),
        elapsed_ms: wall_start.elapsed().as_millis(),
        suites: reports,
    };

    if cli.json {
        println!("{}", serde_json::to_string_pretty(&total)?);
    } else {
        println!(
            "rete-torture ({}): {} suite(s), {} cases, {} assertions, {} matrix_runs, {} failures in {} ms",
            total.mode,
            total.suites.len(),
            total.total_cases,
            total.total_assertions,
            total.total_matrix_runs,
            total.total_failures,
            total.elapsed_ms
        );
    }

    if total.total_failures > 0 {
        std::process::exit(1);
    }
    Ok(())
}
