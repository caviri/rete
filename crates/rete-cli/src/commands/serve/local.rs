//! Direct-open local editing. The immutable base supplies untouched quads.
//! SQLite owns the latest membership of every edited quad and serializes writers.
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{ensure, Context};
use clap::{Args, Subcommand};
use rusqlite::{params, Connection, OpenFlags, TransactionBehavior};

use super::{open_local, Store, UpdateError};
use crate::commands::{query_text, render};

const WAIT: Duration = Duration::from_secs(5);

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
                let count = graph.update(&text)?;
                println!("{count} quad change(s) committed");
            }
            Self::Query { statement, json } => {
                let text = query_text::read(statement.text, statement.query_file.as_deref())?;
                let snapshot = LocalGraph::open(&statement.file)?.snapshot()?;
                let (result, warnings) = rete_core::eval_query_with_warnings(
                    &snapshot,
                    &text,
                    rete_core::QueryOpts::default(),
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

/// A local immutable base and its adjacent SQLite edit database.
/// Each operation observes a fresh committed state. Handles can be shared
/// between threads or opened independently by different processes.
pub struct LocalGraph {
    base: String,
    sidecar: PathBuf,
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
        })
    }

    fn session(&self) -> anyhow::Result<Session<'_>> {
        Ok(Session {
            store: Store::from_base(open_local(&self.base)?, &self.base),
            sidecar: &self.sidecar,
        })
    }

    /// Atomically apply a SPARQL Update request and return its quad change count.
    pub fn update(&self, text: &str) -> anyhow::Result<usize> {
        self.session()?.update(text)
    }

    /// Pin an immutable, queryable view of the latest committed state.
    pub fn snapshot(&self) -> anyhow::Result<rete_core::Rete> {
        Ok(self.session()?.read()?.rete)
    }

    /// Write the latest committed state to a new standalone `.rete` file.
    /// Refuses to overwrite an existing path.
    pub fn export(&self, output: impl AsRef<Path>) -> anyhow::Result<()> {
        let output = output.as_ref();
        let store = self.session()?.read()?;
        let dir = output
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let mut temp = tempfile::NamedTempFile::new_in(dir)?;
        if let Some(image) = store.image {
            use std::io::Write;
            temp.write_all(&image)?;
        } else {
            std::io::copy(&mut std::fs::File::open(&self.base)?, temp.as_file_mut())?;
        }
        temp.as_file().sync_all()?;
        temp.persist_noclobber(output)?;
        Ok(())
    }

    /// Evaluate a SPARQL query on a fresh snapshot.
    pub fn query(&self, text: &str) -> anyhow::Result<rete_core::QueryOutput> {
        rete_core::eval_query(&self.snapshot()?, text).map_err(|e| anyhow::anyhow!("{e}"))
    }
}

struct Session<'a> {
    store: Store,
    sidecar: &'a Path,
}

impl Session<'_> {
    fn load(&mut self, db: &Connection, create: bool) -> anyhow::Result<()> {
        // An initial writer may have opened the file but not yet committed its schema.
        let empty: bool = db.query_row(
            "SELECT NOT EXISTS (SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%')",
            [],
            |r| r.get(0),
        )?;
        let hash = self.store.rete.header().content_hash;
        if empty {
            if create {
                db.execute_batch("CREATE TABLE rete_base_v1 (hash BLOB NOT NULL);
                    CREATE TABLE quad_edits (s TEXT, p TEXT, o TEXT, g TEXT, present INTEGER NOT NULL,
                        PRIMARY KEY(s,p,o,g)) WITHOUT ROWID;")?;
                db.execute("INSERT INTO rete_base_v1 VALUES (?)", [hash.as_slice()])?;
            }
            return Ok(());
        }
        let pinned: Vec<u8> = db
            .query_row("SELECT hash FROM rete_base_v1", [], |r| r.get(0))
            .context("unrecognized Rete SQLite sidecar")?;
        ensure!(
            pinned.as_slice() == hash,
            "sidecar belongs to a different base snapshot"
        );

        let mut stmt = db.prepare("SELECT s,p,o,g,present FROM quad_edits")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            self.store.materialize().map_err(update_error)?;
            let quads = self.store.quads.as_mut().expect("materialized above");
            let graph: String = row.get(3)?;
            let quad = (
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                (!graph.is_empty()).then_some(graph),
            );
            if row.get::<_, bool>(4)? {
                quads.insert(quad);
            } else {
                quads.remove(&quad);
            }
            self.store.dirty = true;
        }
        Ok(())
    }

    fn read(mut self) -> anyhow::Result<Store> {
        if self.sidecar.try_exists()? {
            let mut db =
                Connection::open_with_flags(self.sidecar, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            db.busy_timeout(WAIT)?;
            let tx = db.transaction()?;
            self.load(&tx, false)?;
            tx.commit()?;
            self.store.ensure_current()?;
        }
        Ok(self.store)
    }

    fn update(&mut self, text: &str) -> anyhow::Result<usize> {
        let mut db = Connection::open(self.sidecar)?;
        db.busy_timeout(WAIT)?;
        enable_wal(&db)?;
        db.pragma_update(None, "synchronous", "FULL")?;
        // Acquire the writer slot BEFORE looking up any WHERE bindings.
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        self.load(&tx, true)?;
        let changes = self.store.changes(text).map_err(update_error)?;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO quad_edits VALUES (?1,?2,?3,?4,?5)
                ON CONFLICT(s,p,o,g) DO UPDATE SET present=excluded.present",
            )?;
            for (present, (s, p, o, g)) in &changes {
                stmt.execute(params![s, p, o, g.as_deref().unwrap_or(""), present])?;
            }
        }
        tx.commit()?;
        Ok(changes.len())
    }
}

fn update_error(e: UpdateError) -> anyhow::Error {
    match e {
        UpdateError::Bad(err) => err,
        UpdateError::TooLarge(reason) => anyhow::anyhow!(reason),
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
