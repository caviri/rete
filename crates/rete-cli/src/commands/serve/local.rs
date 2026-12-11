//! Direct-open local editing. The immutable base is read lazily, as any query
//! command reads a file; the SQLite sidecar beside it holds the latest
//! membership of every edited quad and serializes writers. A query reads the
//! two together ([`rete_core::overlay`]): only the edits are held in memory.
//! A standalone `.rete` is compiled only by `snapshot` (export), through the
//! memory-bounded builder.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{bail, ensure, Context};
use clap::{Args, Subcommand};
use rete_core::ingest::RawQuad;
use rete_core::overlay::{canonical_token, Delta};
use rete_core::Rete;
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};
use spargebra::{GraphUpdateOperation, Query};

use super::{graph_token, instantiate, instantiate_ground, scope_subject, scope_term};
use crate::commands::range_source::{
    available_memory, open_local_budget, open_local_ranged, query_budget,
};
use crate::commands::service_http::HttpServiceClient;
use crate::commands::{query_text, render};

const WAIT: Duration = Duration::from_secs(5);

/// The sidecar layout this version reads and writes. Layout 1 (`rete_base_v1`)
/// was the materializing store's.
const LAYOUT: i64 = 2;

/// Edited quads a query holds at most before it refuses
/// (`RETE_LOCAL_MAX_EDITS` overrides). Every query keeps the edits in memory:
/// about 0.5 KiB per edited quad, so the default stays near 1 GiB.
const DEFAULT_MAX_EDITS: usize = 2_000_000;

#[derive(Args)]
#[command(group(clap::ArgGroup::new("input").required(true).args(["text", "query_file"])))]
pub(crate) struct Statement {
    /// Immutable local .rete base.
    file: String,
    /// Inline SPARQL statement.
    text: Option<String>,
    /// Read SPARQL from a file, or - for stdin.
    #[arg(long, value_name = "PATH")]
    query_file: Option<String>,
    #[command(flatten)]
    syntax: crate::commands::query::QuerySyntaxArgs,
}

#[derive(Subcommand)]
pub(crate) enum LocalCommand {
    /// Commit one SPARQL Update request, including all its operations.
    Update(Statement),
    /// Query the base plus all committed local changes.
    Query {
        #[command(flatten)]
        statement: Statement,
        /// Print SPARQL results JSON.
        #[arg(long)]
        json: bool,
    },
    /// Write the current RDF dataset to a new standalone .rete file.
    Snapshot {
        file: String,
        #[arg(short, long)]
        output: PathBuf,
    },
}

impl LocalCommand {
    pub(crate) fn run(self) -> anyhow::Result<()> {
        match self {
            Self::Update(input) => {
                let text = query_text::read(input.text, input.query_file.as_deref())?;
                let graph = LocalGraph::open(&input.file)?;
                let receipt = graph.update_receipt_with(&text, input.syntax.surface()?)?;
                println!("{} quad change(s) committed", receipt.changes());
            }
            Self::Query { statement, json } => {
                let text = query_text::read(statement.text, statement.query_file.as_deref())?;
                let snapshot = LocalGraph::open(&statement.file)?.snapshot()?;
                let (result, warnings) = rete_core::eval_query_with_warnings(
                    &snapshot,
                    &text,
                    rete_core::QueryOpts {
                        quoted_triple_syntax: statement.syntax.surface()?,
                        ..rete_core::QueryOpts::default()
                    },
                )
                .map_err(|e| anyhow::anyhow!("{e}"))?;
                render::print_query_output_warned(&result, &warnings, json);
            }
            Self::Snapshot { file, output } => {
                LocalGraph::open(&file)?.export(output)?;
            }
        }
        Ok(())
    }
}

/// What one committed update changed: quads that entered and left the dataset.
/// A request's operations run in order, so a quad inserted and then deleted by
/// the same request counts once in each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateReceipt {
    pub inserted: usize,
    pub deleted: usize,
}

impl UpdateReceipt {
    /// Inserted plus deleted.
    pub fn changes(&self) -> usize {
        self.inserted + self.deleted
    }
}

/// Why a [`LocalGraph`] call failed, for callers that react differently.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum LocalErrorKind {
    /// The SPARQL Update was malformed or could not be evaluated: retrying the
    /// same text cannot succeed.
    Rejected,
    /// Another process held the write lock for the whole 5 s wait: retry later.
    Busy,
    /// The sidecar holds, or the request would leave it holding, more edited
    /// quads than `RETE_LOCAL_MAX_EDITS`. The request is well formed and
    /// retrying it cannot help: compile the edits into a new file with
    /// `snapshot` (the way out), or raise the limit.
    EditLimit,
    /// Anything else: I/O, a replaced base, a sidecar of an older layout.
    Other,
}

/// Classify an error returned by a [`LocalGraph`] method.
pub fn local_error_kind(err: &anyhow::Error) -> LocalErrorKind {
    for cause in err.chain() {
        if cause.is::<Rejected>() {
            return LocalErrorKind::Rejected;
        }
        if cause.is::<EditLimit>() {
            return LocalErrorKind::EditLimit;
        }
        if let Some(e) = cause.downcast_ref::<rusqlite::Error>() {
            if matches!(
                e.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            ) {
                return LocalErrorKind::Busy;
            }
        }
    }
    LocalErrorKind::Other
}

/// Marks a bad request. Transparent: displays and chains exactly like the
/// error it wraps, so the CLI's messages are unchanged.
#[derive(Debug)]
struct Rejected(anyhow::Error);

impl std::fmt::Display for Rejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.0, f)
    }
}

impl std::error::Error for Rejected {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.0.source()
    }
}

/// The edit limit was reached. Displays as the message it carries.
#[derive(Debug)]
struct EditLimit(String);

impl std::fmt::Display for EditLimit {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for EditLimit {}

/// Mark `err` as a bad request ([`LocalErrorKind::Rejected`]).
fn rejected(err: anyhow::Error) -> anyhow::Error {
    Rejected(err).into()
}

/// A local immutable base and its adjacent SQLite edit database.
/// Each operation observes a fresh committed state. Handles can be shared
/// between threads or opened independently by different processes.
pub struct LocalGraph {
    base: String,
    sidecar: PathBuf,
    /// Edited quads a query or a write holds at most.
    max_edits: usize,
}

impl LocalGraph {
    /// Resolve an existing base. The first successful write initializes the sidecar.
    pub fn open(file: impl AsRef<Path>) -> anyhow::Result<Self> {
        let path = std::fs::canonicalize(file)?;
        let base = path
            .to_str()
            .context("the local base path must be UTF-8")?
            .to_owned();
        ensure!(path.is_file(), "the local base must be a .rete file");
        let mut sidecar = path.into_os_string();
        sidecar.push(".sqlite");
        Ok(Self {
            base,
            sidecar: sidecar.into(),
            max_edits: max_edits()?,
        })
    }

    /// The base as a query command opens it: whole when small, lazily by
    /// range otherwise, with the query commands' default memory budget.
    fn open_base(&self) -> anyhow::Result<Base> {
        let size = std::fs::metadata(&self.base)?.len();
        let mut rete = open_local_budget(&self.base, query_budget(None))?;
        rete.set_service_client(Box::new(HttpServiceClient));
        Ok(Base { rete, size })
    }

    /// Atomically apply a SPARQL Update request and return its quad change count.
    pub fn update(&self, text: &str) -> anyhow::Result<usize> {
        Ok(self.update_receipt(text)?.changes())
    }

    /// Like [`update`](Self::update), with the inserted and deleted counts.
    pub fn update_receipt(&self, text: &str) -> anyhow::Result<UpdateReceipt> {
        self.update_receipt_with(text, crate::commands::query::default_surface())
    }

    /// [`update_receipt`](Self::update_receipt), reading `<< s p o >>`, `~ r` and
    /// `{| … |}` in the request under `surface` (a `VERSION` declaration in the
    /// text wins).
    pub fn update_receipt_with(
        &self,
        text: &str,
        surface: rete_core::ingest::QuotedTripleSurface,
    ) -> anyhow::Result<UpdateReceipt> {
        let parsed =
            crate::commands::query::parse_update_surface(text, surface).map_err(rejected)?;
        let mut db = Connection::open(&self.sidecar)?;
        db.busy_timeout(WAIT)?;
        enable_wal(&db)?;
        db.pragma_update(None, "synchronous", "FULL")?;
        // Acquire the writer slot BEFORE looking up any WHERE bindings.
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let base = self.open_base()?;
        let max = self.max_edits;
        let rows = check(&tx, &base, &self.base, true)?;
        let mut writer = Writer {
            db: &tx,
            lookup: None,
            laid: rows == 0,
            current: Some(base.rete),
            committed: None,
            rows,
            private: HashMap::new(),
            stale: false,
            receipt: UpdateReceipt {
                inserted: 0,
                deleted: 0,
            },
            max,
        };
        for op in &parsed.operations {
            writer.run_op(op)?;
        }
        let private = std::mem::take(&mut writer.private);
        let receipt = writer.receipt;
        drop(writer);
        // The rows after this request; it may not grow them past the limit.
        let after = private.values().fold(rows as i64, |n, e| {
            n + i64::from(e.present != e.in_base) - i64::from(e.had_row)
        });
        if after > max as i64 && after > rows as i64 {
            return Err(too_many_edits(max));
        }
        {
            let mut upsert = tx.prepare(
                "INSERT INTO quad_edits VALUES (?1,?2,?3,?4,?5)
                ON CONFLICT(s,p,o,g) DO UPDATE SET present=excluded.present",
            )?;
            let mut delete =
                tx.prepare("DELETE FROM quad_edits WHERE s=?1 AND p=?2 AND o=?3 AND g=?4")?;
            for ((s, p, o, g), edit) in &private {
                let g = g.as_deref().unwrap_or("");
                // A row records a difference from the base, nothing else.
                if edit.present == edit.in_base {
                    delete.execute(params![s, p, o, g])?;
                } else {
                    upsert.execute(params![s, p, o, g, edit.present])?;
                }
            }
        }
        tx.commit()?;
        Ok(receipt)
    }

    /// Pin an immutable, queryable view of the latest committed state: the
    /// base, read lazily, with the committed edits laid over it.
    pub fn snapshot(&self) -> anyhow::Result<Rete> {
        let (base, delta) = self.read(self.open_base()?, Some(self.max_edits))?;
        base.rete.with_delta(&delta).map_err(overlay_error)
    }

    /// The committed edits, read in one SQLite read transaction (none when
    /// there is no sidecar yet). `max` refuses a sidecar with more rows.
    fn read(&self, base: Base, max: Option<usize>) -> anyhow::Result<(Base, Delta)> {
        if !self.sidecar.try_exists()? {
            return Ok((base, Delta::new()));
        }
        let mut db = Connection::open_with_flags(&self.sidecar, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(WAIT)?;
        let tx = db.transaction()?;
        let delta = match check(&tx, &base, &self.base, false)? {
            0 => Delta::new(),
            _ => rows(&tx, max)?,
        };
        tx.commit()?;
        Ok((base, delta))
    }

    /// Write the latest committed state to a new standalone `.rete` file.
    /// Refuses to overwrite an existing path. Without edits the base is
    /// copied; with them the visible quads are streamed into the
    /// memory-bounded builder (the one `rete merge` uses), never collected.
    pub fn export(&self, output: impl AsRef<Path>) -> anyhow::Result<()> {
        let output = output.as_ref();
        let dir = output
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        // The builder's budget, a quarter of it for reading the base.
        let budget = available_memory()
            .map_or(1 << 30, |a| a / 2)
            .clamp(256 << 20, 4 << 30);
        let share = budget / 4;
        let base = Base {
            size: std::fs::metadata(&self.base)?.len(),
            rete: open_local_ranged(&self.base, Some(share))?,
        };
        // The way out of a sidecar past the query limit: no limit here.
        let (base, delta) = self.read(base, None)?;
        if delta.is_empty() {
            let mut temp = tempfile::NamedTempFile::new_in(dir)?;
            std::io::copy(&mut std::fs::File::open(&self.base)?, temp.as_file_mut())?;
            temp.as_file().sync_all()?;
            temp.persist_noclobber(output)?;
            return Ok(());
        }
        let perms = base.rete.header().perms;
        let rete = base.rete.with_delta(&delta).map_err(overlay_error)?;
        drop(delta);
        let work = tempfile::Builder::new()
            .prefix(".rete-local-")
            .tempdir_in(dir)?;
        let built = work.path().join("snapshot.rete");
        rete_core::extbuild::build_external(
            |visit| {
                rete.for_each_quad(visit)?;
                if rete.index_incomplete() {
                    return Err(rete_core::extbuild::ExtBuildError::Ingest(
                        rete_core::ingest::IngestError::Io(format!(
                            "{}: reads failed during the walk; the snapshot would be short",
                            self.base
                        )),
                    ));
                }
                Ok(())
            },
            &built,
            rete_core::extbuild::ExternalBuildOptions {
                memory_budget: budget,
                tmp_dir: Some(work.path().to_path_buf()),
                perms,
                schema: true,
                input_memory: share,
                ..Default::default()
            },
        )
        .map_err(|e| anyhow::anyhow!("{e}"))?;
        tempfile::TempPath::try_from_path(built)?.persist_noclobber(output)?;
        Ok(())
    }

    /// Evaluate a SPARQL query on a fresh snapshot.
    pub fn query(&self, text: &str) -> anyhow::Result<rete_core::QueryOutput> {
        rete_core::eval_query(&self.snapshot()?, text).map_err(|e| anyhow::anyhow!("{e}"))
    }
}

/// An opened base and its size on disk.
struct Base {
    rete: Rete,
    size: u64,
}

/// `RETE_LOCAL_MAX_EDITS`, or the default.
fn max_edits() -> anyhow::Result<usize> {
    match std::env::var("RETE_LOCAL_MAX_EDITS") {
        Ok(v) => v
            .trim()
            .parse()
            .with_context(|| format!("RETE_LOCAL_MAX_EDITS={v:?} is not a count")),
        Err(_) => Ok(DEFAULT_MAX_EDITS),
    }
}

fn too_many_edits(max: usize) -> anyhow::Error {
    EditLimit(format!(
        "more than {max} edited quads: every query holds the edits in memory, so local \
         editing stops here. Compile them into a new file with `rete local snapshot <base> \
         -o <new.rete>` and edit that one (or raise RETE_LOCAL_MAX_EDITS)"
    ))
    .into()
}

fn overlay_error(e: rete_core::overlay::OverlayError) -> anyhow::Error {
    anyhow::anyhow!("{e}")
}

/// Check (or, for the first writer, create) the sidecar's layout and its pin
/// to the base; the number of rows (edited quads) it holds.
fn check(db: &Connection, base: &Base, source: &str, create: bool) -> anyhow::Result<usize> {
    // An initial writer may have opened the file but not yet committed its schema.
    let tables: Vec<String> = db
        .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )?
        .query_map([], |r| r.get(0))?
        .collect::<Result<_, _>>()?;
    let hash = base.rete.header().content_hash;
    if tables.is_empty() {
        if create {
            db.execute_batch(
                "CREATE TABLE rete_sidecar (layout INTEGER NOT NULL, base_hash BLOB NOT NULL,
                    base_size INTEGER NOT NULL, base_source TEXT NOT NULL);
                CREATE TABLE quad_edits (s TEXT, p TEXT, o TEXT, g TEXT, present INTEGER NOT NULL,
                    PRIMARY KEY(s,p,o,g)) WITHOUT ROWID;",
            )?;
            db.execute(
                "INSERT INTO rete_sidecar VALUES (?1, ?2, ?3, ?4)",
                params![
                    LAYOUT,
                    hash.as_slice(),
                    i64::try_from(base.size).unwrap_or(i64::MAX),
                    source
                ],
            )?;
        }
        return Ok(0);
    }
    if tables.iter().any(|t| t == "rete_base_v1") {
        bail!(
            "this sidecar has layout 1 (table rete_base_v1), written by an earlier rete that \
             materialized the graph; this one reads layout {LAYOUT} only. Compile its edits \
             with that rete (`rete local snapshot <base> -o <new.rete>`), or move the sidecar \
             away to start over"
        );
    }
    let (layout, pinned): (i64, Vec<u8>) = db
        .query_row("SELECT layout, base_hash FROM rete_sidecar", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .context("unrecognized Rete SQLite sidecar")?;
    ensure!(
        layout == LAYOUT,
        "this sidecar has layout {layout}; this rete reads layout {LAYOUT} only"
    );
    ensure!(
        pinned.as_slice() == hash,
        "sidecar belongs to a different base snapshot"
    );
    let rows: i64 = db.query_row("SELECT count(*) FROM quad_edits", [], |r| r.get(0))?;
    Ok(usize::try_from(rows).unwrap_or(usize::MAX))
}

/// Every row: the edited quads and their membership. `max` refuses more.
fn rows(db: &Connection, max: Option<usize>) -> anyhow::Result<Delta> {
    let mut delta = Delta::new();
    let mut stmt = db.prepare("SELECT s,p,o,g,present FROM quad_edits")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        if let Some(max) = max.filter(|&max| delta.len() >= max) {
            return Err(too_many_edits(max));
        }
        let graph: String = row.get(3)?;
        delta.set(
            (
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                (!graph.is_empty()).then_some(graph),
            ),
            row.get(4)?,
        );
    }
    Ok(delta)
}

/// One update request: the committed state it started from, and its own
/// changes, private until the transaction commits. A data-only request
/// (`INSERT DATA`, `DELETE DATA`) looks up the rows it touches one by one;
/// a WHERE or a CLEAR reads all of them and lays them over the base.
struct Writer<'t> {
    /// The request's transaction (it holds the write lock).
    db: &'t Connection,
    /// The lookup of one row, prepared on first use.
    lookup: Option<rusqlite::Statement<'t>>,
    /// The base, with the committed rows and the private changes made before
    /// the last [`refresh`](Self::refresh) laid over it once `laid`. `None`
    /// only after a failed refresh, which fails the request.
    current: Option<Rete>,
    /// `current` shows the committed rows.
    laid: bool,
    /// The committed rows, once read (by the first refresh).
    committed: Option<Delta>,
    /// How many rows are committed.
    rows: usize,
    /// Each quad this request changed.
    private: HashMap<RawQuad, Edit>,
    /// `private` has changes `current` does not show.
    stale: bool,
    /// Changes that altered the visible state, in order: a quad inserted and
    /// then deleted by the request counts once in each.
    receipt: UpdateReceipt,
    max: usize,
}

/// A quad an update request changed.
struct Edit {
    /// Its latest membership.
    present: bool,
    /// The base holds it.
    in_base: bool,
    /// A committed row records it.
    had_row: bool,
}

impl<'t> Writer<'t> {
    fn rete(&self) -> anyhow::Result<&Rete> {
        self.current
            .as_ref()
            .context("the request's view of the graph could not be rebuilt")
    }

    /// The committed row of `quad`: its membership, if it was edited.
    fn committed(&mut self, quad: &RawQuad) -> anyhow::Result<Option<bool>> {
        if let Some(rows) = &self.committed {
            return Ok(rows.get(quad));
        }
        if self.rows == 0 {
            return Ok(None);
        }
        let db: &'t Connection = self.db;
        let stmt = match &mut self.lookup {
            Some(stmt) => stmt,
            slot => slot.insert(
                db.prepare("SELECT present FROM quad_edits WHERE s=?1 AND p=?2 AND o=?3 AND g=?4")?,
            ),
        };
        let mut found = stmt.query(params![
            quad.0,
            quad.1,
            quad.2,
            quad.3.as_deref().unwrap_or("")
        ])?;
        Ok(match found.next()? {
            Some(row) => Some(row.get::<_, bool>(0)?),
            None => None,
        })
    }

    /// Show the committed rows and the private changes in `current` (before
    /// a WHERE or a CLEAR reads it).
    fn refresh(&mut self) -> anyhow::Result<()> {
        if self.laid && !self.stale {
            return Ok(());
        }
        if self.committed.is_none() {
            self.committed = Some(if self.rows == 0 {
                Delta::new()
            } else {
                rows(self.db, Some(self.max))?
            });
        }
        let mut delta = self.committed.clone().unwrap_or_default();
        for (q, edit) in &self.private {
            delta.set(q.clone(), edit.present);
        }
        let rete = self.current.take().context("no view of the graph")?;
        self.current = Some(rete.with_delta(&delta).map_err(overlay_error)?);
        self.laid = true;
        self.stale = false;
        Ok(())
    }

    /// Make `quad` present (`add`) or absent; a change that alters nothing
    /// visible is not one (set semantics).
    fn apply(&mut self, add: bool, quad: RawQuad) -> anyhow::Result<()> {
        let (s, p, o, g) = quad;
        let quad = (
            canonical_token(s),
            canonical_token(p),
            canonical_token(o),
            g.map(canonical_token),
        );
        let (now, in_base, had_row) = match self.private.get(&quad) {
            Some(e) => (e.present, e.in_base, e.had_row),
            // First touched by this request: `current` shows it as the
            // committed state does, laid or not. A row is a difference from
            // the base.
            None => match self.committed(&quad)? {
                Some(present) => (present, !present, true),
                None => {
                    let visible =
                        self.rete()?
                            .contains_quad(&quad.0, &quad.1, &quad.2, quad.3.as_deref());
                    (visible, visible, false)
                }
            },
        };
        if now == add {
            return Ok(());
        }
        // The request's own changes are held in memory too.
        if !self.private.contains_key(&quad) && self.private.len() >= self.max {
            return Err(too_many_edits(self.max));
        }
        self.private.insert(
            quad,
            Edit {
                present: add,
                in_base,
                had_row,
            },
        );
        self.stale = true;
        if add {
            self.receipt.inserted += 1;
        } else {
            self.receipt.deleted += 1;
        }
        Ok(())
    }

    fn run_op(&mut self, op: &GraphUpdateOperation) -> anyhow::Result<()> {
        match op {
            GraphUpdateOperation::InsertData { data } => {
                let mut blanks = HashMap::new();
                for mut q in data.iter().cloned() {
                    scope_subject(&mut q.subject, &mut blanks);
                    scope_term(&mut q.object, &mut blanks);
                    let quad = (
                        q.subject.to_string(),
                        q.predicate.to_string(),
                        q.object.to_string(),
                        graph_token(&q.graph_name),
                    );
                    self.apply(true, quad)?;
                }
                Ok(())
            }
            GraphUpdateOperation::DeleteData { data } => {
                for q in data {
                    let quad = (
                        q.subject.to_string(),
                        q.predicate.to_string(),
                        q.object.to_string(),
                        graph_token(&q.graph_name),
                    );
                    self.apply(false, quad)?;
                }
                Ok(())
            }
            GraphUpdateOperation::DeleteInsert {
                delete,
                insert,
                using,
                pattern,
            } => {
                if using.is_some() {
                    return Err(rejected(anyhow::anyhow!("USING is not supported")));
                }
                // The WHERE pattern evaluates against the current state
                // (including earlier operations of this request).
                self.refresh()?;
                let query = Query::Select {
                    dataset: None,
                    pattern: (**pattern).clone(),
                    base_iri: None,
                }
                .to_string();
                let query = rete_core::spell_triple_terms(&query);
                let rete = self.rete()?;
                let (_vars, solutions) = rete_core::eval_sparql(rete, &query)
                    .map_err(|e| rejected(anyhow::anyhow!("WHERE evaluation: {e}")))?;
                ensure!(
                    !rete.index_incomplete(),
                    "reads of the base failed while evaluating WHERE; nothing was changed"
                );
                // Deletes for every solution first, then inserts (per the spec).
                for sol in &solutions {
                    for tpl in delete {
                        if let Some(quad) = instantiate_ground(tpl, sol) {
                            self.apply(false, quad)?;
                        }
                    }
                }
                for sol in &solutions {
                    // Blank nodes in INSERT templates mint fresh nodes per
                    // solution (never reuse a label from the data).
                    let mut minted = HashMap::new();
                    for tpl in insert {
                        if let Some(quad) = instantiate(tpl, sol, &mut minted) {
                            self.apply(true, quad)?;
                        }
                    }
                }
                Ok(())
            }
            GraphUpdateOperation::Clear { graph, .. }
            | GraphUpdateOperation::Drop { graph, .. } => {
                use spargebra::algebra::GraphTarget;
                self.refresh()?;
                let rete = self.rete()?;
                // Every visible quad of the target becomes a deletion, so the
                // edit limit bounds what is collected.
                let room = self.max.saturating_sub(self.private.len());
                let mut doomed: Vec<RawQuad> = Vec::new();
                let mut keep = |q: RawQuad| -> Result<(), ()> {
                    if doomed.len() > room {
                        return Err(());
                    }
                    doomed.push(q);
                    Ok(())
                };
                let walked = match graph {
                    GraphTarget::DefaultGraph => {
                        let mut out = Ok(());
                        rete.dump_each(None, |s, p, o| {
                            if out.is_ok() {
                                out = keep((s.into(), p.into(), o.into(), None));
                            }
                        });
                        out
                    }
                    GraphTarget::NamedNode(n) => {
                        let name = canonical_token(n.to_string());
                        let mut out = Ok(());
                        rete.dump_each(Some(&name), |s, p, o| {
                            if out.is_ok() {
                                out = keep((s.into(), p.into(), o.into(), Some(name.clone())));
                            }
                        });
                        out
                    }
                    GraphTarget::NamedGraphs => rete.for_each_quad(&mut |q: RawQuad| match q.3 {
                        Some(_) => keep(q),
                        None => Ok(()),
                    }),
                    GraphTarget::AllGraphs => rete.for_each_quad(&mut keep),
                };
                if walked.is_err() {
                    return Err(too_many_edits(self.max));
                }
                ensure!(
                    !rete.index_incomplete(),
                    "reads of the base failed while listing the quads to clear; nothing was changed"
                );
                for quad in doomed {
                    self.apply(false, quad)?;
                }
                Ok(())
            }
            // Graphs exist implicitly (a graph is its quads), so CREATE is a
            // no-op that succeeds.
            GraphUpdateOperation::Create { .. } => Ok(()),
            GraphUpdateOperation::Load { .. } => Err(rejected(anyhow::anyhow!(
                "LOAD is not supported (ingest with `rete build`)"
            ))),
        }
    }
}

fn enable_wal(db: &Connection) -> anyhow::Result<()> {
    // Two first-openers can both try to upgrade a new database to WAL.
    // SQLite may return BUSY immediately for this specific lock upgrade.
    let deadline = Instant::now() + WAIT;
    loop {
        match db.query_row("PRAGMA journal_mode=WAL", [], |r| r.get::<_, String>(0)) {
            Ok(mode) => {
                ensure!(mode == "wal", "SQLite could not enable WAL mode");
                return Ok(());
            }
            Err(e)
                if e.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)
                    && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(10))
            }
            Err(e) => return Err(e.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rete_core::{CountingReader, RangeReader};
    use std::sync::Arc;

    /// A base of `n` subjects with five triples each, written to `dir`.
    fn base(dir: &Path, n: usize) -> PathBuf {
        let mut quads = Vec::with_capacity(n * 5);
        for i in 0..n {
            let s = format!("<http://example.test/s{i}>");
            for k in 0..5 {
                let o = match k {
                    0 => format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
                    1 => format!("\"name {i}\""),
                    _ => format!("<http://example.test/s{}>", (i * 7 + k) % n),
                };
                quads.push((s.clone(), format!("<http://example.test/p{k}>"), o, None));
            }
        }
        let (image, _) =
            rete_core::ingest::assemble_dataset_with_opts(quads, false, false, None, |_, _| {
                Vec::new()
            });
        let path = dir.join("base.rete");
        std::fs::write(&path, image).unwrap();
        path
    }

    /// A query on an edited base reads what it routes to, not the base: the
    /// edits come from SQLite, the base through a counting range reader, and
    /// the same queries on the base alone read as much.
    #[test]
    fn a_query_on_an_edited_base_reads_what_the_base_alone_reads() {
        let dir = tempfile::tempdir().unwrap();
        let path = base(dir.path(), 40_000);
        let graph = LocalGraph::open(&path).unwrap();
        let mut edits = String::from("INSERT DATA {");
        for i in 0..500 {
            edits.push_str(&format!(
                " <http://example.test/s{i}> <http://example.test/new> \"edit {i}\" ."
            ));
        }
        edits.push_str(" }");
        assert_eq!(graph.update(&edits).unwrap(), 500);
        let removed = graph
            .update("DELETE DATA { <http://example.test/s3> <http://example.test/p1> \"name 3\" }")
            .unwrap();
        assert_eq!(removed, 1);

        let len = std::fs::metadata(&path).unwrap().len();
        let counted = || {
            let counting = Arc::new(CountingReader::new(
                crate::commands::range_source::LocalRangeReader::open(path.to_str().unwrap())
                    .unwrap(),
            ));
            let reader: Arc<dyn RangeReader + Send + Sync> = counting.clone();
            let rete = crate::commands::range_source::open_reader_lazy(reader, len, None).unwrap();
            (counting, rete)
        };
        let queries = [
            "SELECT ?p ?o WHERE { <http://example.test/s3> ?p ?o }",
            "SELECT ?o WHERE { <http://example.test/s7> <http://example.test/p2> ?o }",
        ];
        let (plain_reads, plain) = counted();
        for q in queries {
            rete_core::eval_sparql(&plain, q).unwrap();
        }
        let plain_bytes = plain_reads.bytes_read();

        let (reads, rete) = counted();
        let (base, delta) = graph.read(Base { rete, size: len }, None).unwrap();
        assert_eq!(delta.len(), 501);
        let rete = base.rete.with_delta(&delta).unwrap();
        let rows = |q: &str| rete_core::eval_sparql(&rete, q).unwrap().1;
        let s3 = rows(queries[0]);
        assert_eq!(s3.len(), 5, "four base triples and the added one: {s3:?}");
        assert!(s3.iter().any(|r| r["o"] == "\"edit 3\""));
        assert!(!s3.iter().any(|r| r["o"] == "\"name 3\""));
        assert_eq!(rows(queries[1]).len(), 1);
        let bytes = reads.bytes_read();
        // One 64 KiB block of slack for the edited terms' dictionary lookups.
        assert!(
            bytes <= plain_bytes + (64 << 10) && bytes < len / 2,
            "read {bytes} of {len} bytes on the edited base, {plain_bytes} on the base alone"
        );
    }

    /// Rows record differences from the base only: an insert of a quad the
    /// base has, or one undone later, leaves no row; a change counts once.
    #[test]
    fn rows_are_differences_from_the_base() {
        let dir = tempfile::tempdir().unwrap();
        let path = base(dir.path(), 10);
        let graph = LocalGraph::open(&path).unwrap();
        let rows = || -> i64 {
            Connection::open(&graph.sidecar)
                .unwrap()
                .query_row("SELECT count(*) FROM quad_edits", [], |r| r.get(0))
                .unwrap()
        };
        let base_quad = "<http://example.test/s1> <http://example.test/p1> \"name 1\"";
        assert_eq!(
            graph
                .update(&format!("INSERT DATA {{ {base_quad} }}"))
                .unwrap(),
            0
        );
        assert_eq!(rows(), 0);
        assert_eq!(
            graph
                .update(&format!("DELETE DATA {{ {base_quad} }}"))
                .unwrap(),
            1
        );
        assert_eq!(rows(), 1);
        assert_eq!(
            graph
                .update(&format!("INSERT DATA {{ {base_quad} }}"))
                .unwrap(),
            1
        );
        assert_eq!(rows(), 0);
        // Inserted, then deleted by the same request: once in each count.
        let new = "<urn:x> <urn:p> \"x\"^^<http://www.w3.org/2001/XMLSchema#string>";
        let receipt = graph
            .update_receipt(&format!(
                "INSERT DATA {{ {new} }}; DELETE DATA {{ <urn:x> <urn:p> \"x\" }}"
            ))
            .unwrap();
        assert_eq!((receipt.inserted, receipt.deleted), (1, 1));
        assert_eq!(rows(), 0);
        // A base quad deleted and put back in one request leaves no row.
        let receipt = graph
            .update_receipt(&format!(
                "DELETE DATA {{ {base_quad} }}; INSERT DATA {{ {base_quad} }}; \
                 INSERT DATA {{ {base_quad} }}"
            ))
            .unwrap();
        assert_eq!((receipt.inserted, receipt.deleted), (1, 1));
        assert_eq!(rows(), 0);
        assert!(matches!(
            graph.query("ASK { <urn:x> ?p ?o }").unwrap(),
            rete_core::QueryOutput::Ask(false)
        ));
    }

    /// A snapshot describes the edited view: its statement count and its
    /// identity follow the edits, an undone edit is the base again, and a
    /// second handle (another process opens the same files the same way) sees
    /// the same values. The header's content hash stays the base file's.
    #[test]
    fn a_snapshot_counts_and_names_the_edited_view() {
        let dir = tempfile::tempdir().unwrap();
        let path = base(dir.path(), 10);
        let graph = LocalGraph::open(&path).unwrap();
        let view = |g: &LocalGraph| {
            let s = g.snapshot().unwrap();
            (s.header().quad_count, s.view_id(), s.header().content_hash)
        };
        let (quads, id0, hash) = view(&graph);
        assert_eq!(quads, 50);
        assert_eq!(id0, hash, "no edits: the view is the file");

        graph
            .update("INSERT DATA { <urn:a> <urn:p> 1 . GRAPH <urn:g> { <urn:a> <urn:p> 2 } }")
            .unwrap();
        let (quads1, id1, hash1) = view(&graph);
        assert_eq!(quads1, 52, "one default and one named quad added");
        assert_ne!(id1, id0);
        assert_eq!(hash1, hash, "the base's bytes are unchanged");

        graph
            .update("DELETE DATA { <http://example.test/s1> <http://example.test/p1> \"name 1\" }")
            .unwrap();
        let (quads2, id2, _) = view(&graph);
        assert_eq!(quads2, 51);
        assert_ne!(id2, id1);

        // Another handle on the same files agrees; so does a third process,
        // which is the same computation from the same rows.
        assert_eq!(view(&LocalGraph::open(&path).unwrap()).1, id2);

        // Undo both edits: the count and the id are the base's again.
        graph
            .update("DELETE DATA { <urn:a> <urn:p> 1 . GRAPH <urn:g> { <urn:a> <urn:p> 2 } }")
            .unwrap();
        graph
            .update("INSERT DATA { <http://example.test/s1> <http://example.test/p1> \"name 1\" }")
            .unwrap();
        assert_eq!(view(&graph), (50, id0, hash));
        // The same edits made again give the same identity.
        graph
            .update("INSERT DATA { <urn:a> <urn:p> 1 . GRAPH <urn:g> { <urn:a> <urn:p> 2 } }")
            .unwrap();
        assert_eq!(view(&graph).1, id1);
        // An update that changes nothing visible changes nothing.
        graph.update("INSERT DATA { <urn:a> <urn:p> 1 }").unwrap();
        assert_eq!(view(&graph).1, id1);
    }

    /// Past the edit limit a write, a CLEAR and a query refuse by name, and
    /// the snapshot still compiles the edits.
    #[test]
    fn the_edit_limit_names_the_way_out() {
        let dir = tempfile::tempdir().unwrap();
        let path = base(dir.path(), 10);
        let mut graph = LocalGraph::open(&path).unwrap();
        graph
            .update("INSERT DATA { <urn:a> <urn:p> 1 . <urn:b> <urn:p> 2 . <urn:c> <urn:p> 3 }")
            .unwrap();
        graph.max_edits = 4;
        graph.snapshot().unwrap();
        let write = graph.update("INSERT DATA { <urn:d> <urn:p> 4 . <urn:e> <urn:p> 5 }");
        let clear = graph.update("CLEAR ALL");
        graph.max_edits = 2;
        let read = graph.snapshot().map(|_| ());
        for e in [write.unwrap_err(), clear.unwrap_err(), read.unwrap_err()] {
            assert!(e.to_string().contains("rete local snapshot"), "{e}");
            // Retrying cannot help, but the request was not at fault either.
            assert_eq!(local_error_kind(&e), LocalErrorKind::EditLimit, "{e}");
        }
        let out = dir.path().join("out.rete");
        graph.export(&out).unwrap();
        let rete = Rete::open(&std::fs::read(&out).unwrap()).unwrap();
        assert_eq!(rete.dump(None).len(), 53);
        assert!(rete.dump(None).iter().any(|(s, _, _)| s == "<urn:c>"));
        assert!(!rete.dump(None).iter().any(|(s, _, _)| s == "<urn:d>"));
        // A request that shrinks the sidecar back under the limit is taken.
        assert_eq!(
            graph.update("DELETE DATA { <urn:a> <urn:p> 1 }").unwrap(),
            1
        );
        graph.snapshot().unwrap();
    }

    /// A sidecar the materializing store wrote is refused by name, reading
    /// and writing, and left as it was.
    #[test]
    fn a_layout_1_sidecar_is_refused_by_name() {
        let dir = tempfile::tempdir().unwrap();
        let path = base(dir.path(), 10);
        let graph = LocalGraph::open(&path).unwrap();
        Connection::open(&graph.sidecar)
            .unwrap()
            .execute_batch(
                "CREATE TABLE rete_base_v1 (hash BLOB);
                 CREATE TABLE quad_edits (s TEXT, p TEXT, o TEXT, g TEXT, present INTEGER);",
            )
            .unwrap();
        let write = graph.update("INSERT DATA { <urn:a> <urn:p> 1 }");
        let read = graph.snapshot().map(|_| ());
        for e in [write.unwrap_err(), read.unwrap_err()] {
            assert!(e.to_string().contains("layout 1"), "{e}");
            assert_eq!(local_error_kind(&e), LocalErrorKind::Other);
        }
        let tables: i64 = Connection::open(&graph.sidecar)
            .unwrap()
            .query_row("SELECT count(*) FROM sqlite_schema", [], |r| r.get(0))
            .unwrap();
        assert_eq!(tables, 2);
    }
}
