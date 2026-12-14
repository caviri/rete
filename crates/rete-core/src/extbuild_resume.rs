//! **Resumable external build**: the journal behind `rete build
//! --memory-budget-mb N … --resume`.
//!
//! A memory-bounded build runs for hours. This module lets one that stops, for
//! any reason (a signal, a full disk, a killed container), be finished from
//! where it got to instead of from zero. The build does the same work in the
//! same order; at each phase boundary (and after every sealed chunk) it calls
//! `Journal::commit`, which makes the spill directory's files durable,
//! records them in `state.json`, and keeps a second hard link to each of them
//! in `keep/`.
//!
//! ## Why hard links
//!
//! The phases consume their inputs: a merge deletes each sort-run segment as
//! it reads it, the remap deletes each chunk's tables, the write deletes each
//! section it has copied. A resumed build needs what the last checkpoint
//! described, not what a half-finished phase left. `keep/` holds a second name
//! for every file of the checkpoint, so deleting the working name frees
//! nothing until the next checkpoint replaces the set: a phase can be abandoned
//! at any point and restarted from the files of the checkpoint before it. No
//! file is copied (on a file system without hard links the build copies, once
//! per file per checkpoint). The price is disk: the files a phase consumes stay
//! until it is checkpointed (see `docs/cli.md`).
//!
//! ## What a checkpoint is
//!
//! `state.json` is written to a temporary name, synced, renamed over the old
//! one, and the directory synced. It is only written after every file it
//! names is on disk (`sync_all`) and hashed (BLAKE3). A resume re-reads and
//! re-hashes every file of the manifest before it trusts one byte of it, so a
//! truncated or damaged spill file is refused with its name, never consumed.
//!
//! The directory is named from the output path
//! (`.rete-extbuild-resume-<hash>`), so `--resume` finds it and a plain build
//! of the same output finds it too, and refuses. A `lock` file, locked while
//! the build runs, keeps two processes out of one directory.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use crate::extbuild::ExtBuildError;

/// The version of `state.json`'s layout. A state of another version is refused.
pub const STATE_VERSION: u32 = 1;

/// The exit code of `rete build` when it stops with a resumable state (a
/// signal, a failure after the first checkpoint): `EX_TEMPFAIL` of
/// `sysexits.h`, "try again".
pub const EXIT_RESUMABLE: i32 = 75;

static CHECKPOINTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Whether this process has a checkpoint on disk (written, or resumed from):
/// what a signal handler asks to know whether the build it stops is resumable.
pub fn checkpoint_exists() -> bool {
    CHECKPOINTED.load(std::sync::atomic::Ordering::SeqCst)
}

const STATE_FILE: &str = "state.json";
const STATE_TMP: &str = "state.json.tmp";
const LOCK_FILE: &str = "lock";
const KEEP_DIR: &str = "keep";
/// Names in the spill directory that are the journal's own, not spill files.
pub(crate) const OWN: [&str; 4] = [STATE_FILE, STATE_TMP, LOCK_FILE, KEEP_DIR];

/// How far a build got. Ordered: a later stage includes every earlier one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Stage {
    /// Options and inputs recorded; nothing spilled.
    Started,
    /// The input is being cut into chunks; the checkpoint is the last sealed one.
    Chunking,
    /// Every chunk is sealed.
    Chunked,
    /// The dictionaries are merged and every chunk's id tables written.
    Merged,
    /// The statements are remapped into the first permutation's sorted runs.
    Remapped,
    /// The text index is built (or there is none).
    TextDone,
    /// The permutation chain: `perms_done` of them are finished.
    Permutations,
    /// The quad index is built (or there are no named graphs).
    Quad,
    /// The label and schema sections are built.
    Sections,
    /// The card and the build record are made; only the write is left.
    Card,
}

impl Stage {
    /// The stage's name, as `state.json` and the progress lines spell it.
    pub fn name(self) -> &'static str {
        match self {
            Stage::Started => "started",
            Stage::Chunking => "chunking",
            Stage::Chunked => "chunked",
            Stage::Merged => "merged",
            Stage::Remapped => "remapped",
            Stage::TextDone => "text-index",
            Stage::Permutations => "permutations",
            Stage::Quad => "quad-index",
            Stage::Sections => "label-schema",
            Stage::Card => "card",
        }
    }
}

/// One input the caller reads: enough to tell that it is the same file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InputSig {
    /// The file's path as given.
    pub path: String,
    /// Its length in bytes.
    pub size: u64,
    /// Modification time, nanoseconds since the epoch (where the file system
    /// has one).
    pub mtime_ns: Option<u64>,
}

impl InputSig {
    /// The signature of the file at `path`; `None` if it cannot be read.
    pub fn of(path: &str) -> Option<InputSig> {
        let m = std::fs::metadata(path).ok()?;
        let mtime_ns = m
            .modified()
            .ok()
            .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as u64);
        Some(InputSig {
            path: path.to_string(),
            size: m.len(),
            mtime_ns,
        })
    }
}

/// What the build asks its caller, which owns facts the core cannot see (the
/// CLI's input digests and counts, its card).
pub enum CallerEvent<'a> {
    /// A stage is being checkpointed: return the caller's state for it.
    Snapshot(Stage),
    /// A resumed build skips the stage's work: put the caller's state back.
    Restore(Stage, &'a str),
}

/// The caller's hook: sees each checkpoint event, returns its blob.
pub type CallerHook = Box<dyn FnMut(CallerEvent<'_>) -> Option<String>>;

/// How a build is made resumable: see [`crate::extbuild::ExternalBuildOptions::resume`].
pub struct ResumeOptions {
    /// `--resume`: continue the interrupted build of this output. Without it a
    /// directory holding a resumable state is refused.
    pub resume: bool,
    /// Every option of the caller that changes the output's bytes, by name.
    /// `--resume` refuses when one differs from the interrupted build's.
    pub fingerprint: Vec<(String, String)>,
    /// The inputs, in reading order.
    pub inputs: Vec<InputSig>,
    /// The caller's part of a checkpoint.
    pub caller: Option<CallerHook>,
}

impl ResumeOptions {
    /// Options for a build that is (`resume`) or is not continuing an interrupted one.
    pub fn new(resume: bool) -> Self {
        ResumeOptions {
            resume,
            fingerprint: Vec::new(),
            inputs: Vec::new(),
            caller: None,
        }
    }
}

// ---------------------------------------------------------------------------
// The state
// ---------------------------------------------------------------------------

/// A file of the checkpoint: its size and BLAKE3.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct FileSig {
    /// Its length in bytes.
    pub size: u64,
    pub blake3: String,
    /// A file the build was still appending to when the checkpoint was made:
    /// its working name may be longer than `size` by the time of a resume,
    /// which cuts it back to `size` first.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub growing: bool,
}

/// What a checkpoint says about a file the merge is still appending to:
/// its length and the BLAKE3 of those bytes.
pub(crate) type GrowingFiles = BTreeMap<String, (u64, String)>;

/// A dictionary section's raw body being written, as the merge checkpoint
/// records it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct RawSnap {
    pub prev: String,
    pub n: u64,
    pub body_len: u64,
    pub n_restarts: u64,
    pub restart_varint_bytes: u64,
    pub body_len_bytes: u64,
    pub body_digest: String,
    pub restarts_len: u64,
    pub restarts_digest: String,
}

/// One chunk's remap segment, as the merge checkpoint records it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct SegSnap {
    pub written: u32,
    pub max_rank: Option<u32>,
    pub prev: [u32; 2],
    pub len: u64,
    pub digest: String,
}

/// Where the node merge of the dictionary stood: the last term it finished in
/// each space, what it has written, every counter that goes on from there.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct MergePart {
    /// The first term of each space the merge had not handled (`None`: the space is done).
    pub next_s: Option<String>,
    pub next_o: Option<String>,
    pub ranks: [u32; 3],
    pub has_quoted: bool,
    pub shared_groups: Vec<u64>,
    pub objonly_groups: Vec<u64>,
    /// shared, subject-only, object-only
    pub sections: Vec<RawSnap>,
    /// per chunk, per segment
    pub remap: Vec<Vec<SegSnap>>,
}

/// A sort run: its base name and segment count.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct RunSnap {
    pub base: String,
    pub segments: u32,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct SorterSnap {
    pub runs: Vec<String>,
    pub pushed: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct SchemaSnap {
    pub types: Option<SorterSnap>,
    pub deferred: Option<SorterSnap>,
    /// The accumulator's counters, in a spill file (absent before the merge).
    pub acc_file: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct ChunkSnap {
    pub triple_count: u64,
    pub quad_count: u64,
    pub section_terms: [u32; 4],
    pub graph_terms: u32,
    pub tri: RunSnap,
    pub qtri: RunSnap,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct MergedSnap {
    /// The four dictionary section files: (name, length).
    pub sections: Vec<(String, u64)>,
    pub term_count: u64,
    pub has_quoted: bool,
    pub n_shared: u32,
    pub pred_ids: Vec<Option<u32>>,
    pub label_preds: Vec<(u32, u8)>,
    pub shared_groups: Vec<u64>,
    pub objonly_groups: Vec<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct TiledSnap {
    pub head: String,
    pub tiles: String,
    pub tiles_len: u64,
    pub trailer: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct TextSnap {
    pub head: String,
    pub table: String,
    pub table_len: u64,
    pub postings: String,
    pub postings_len: u64,
    pub partial: bool,
    pub named: bool,
    /// The postings index (kind 12); a checkpoint from before it reads as false.
    #[serde(default)]
    pub v2: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct QuadSnap {
    /// The file's path as given.
    pub path: String,
    pub len: u64,
    pub digest: String,
    pub graph_count: u64,
    pub quad_count: u64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct LabelSnap {
    pub digest_and_head: String,
    pub body: String,
    pub entries: u64,
}

/// What the phases leave for the next one, as `state.json` carries it.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(crate) struct Snap {
    // chunking
    /// Statements the sealed chunks hold (the resumed read skips this many).
    pub consumed: u64,
    /// BLAKE3 of those statements, in order: a resumed read checks the same
    /// statements come again.
    pub consumed_digest: String,
    pub term_sealed: u64,
    pub text_records: u64,
    pub text_seen: Vec<bool>,
    pub chunks: Vec<ChunkSnap>,
    // merge
    /// The node merge of the dictionary part-way (stage `chunked`).
    pub merge_part: Option<MergePart>,
    pub merged: Option<MergedSnap>,
    // remap
    pub tri_runs: Vec<RunSnap>,
    pub quad_runs: Vec<RunSnap>,
    pub labels: Option<SorterSnap>,
    pub schema: Option<SchemaSnap>,
    pub text_global: Option<String>,
    // text
    pub text_section: Option<TextSnap>,
    // permutations
    pub perms_done: usize,
    pub perm_sections: Vec<TiledSnap>,
    pub default_count: u64,
    // quad
    pub quad: Option<QuadSnap>,
    // label + schema
    pub label_section: Option<LabelSnap>,
    pub schema_section_file: Option<String>,
    // card
    pub card_file: Option<String>,
    pub record_file: Option<String>,
}

/// Resident memory at a checkpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PhaseRss {
    pub stage: String,
    pub perms_done: usize,
    /// Seconds since this process began the build.
    pub at_s: u64,
    /// `VmHWM` (the process's peak so far), `VmRSS` (now); bytes.
    pub peak_bytes: Option<u64>,
    pub rss_bytes: Option<u64>,
}

/// `state.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct State {
    pub state_version: u32,
    pub engine_version: String,
    pub source_revision: String,
    pub output: String,
    /// The working name of the output being written, removed on a resume.
    pub partial: String,
    /// The `--memory-budget-mb` of the run that wrote the last checkpoint.
    pub budget_bytes: u64,
    /// Every option that changes the output's bytes.
    pub options: BTreeMap<String, String>,
    pub inputs: Vec<InputSig>,
    pub stage: Stage,
    pub snap: Snap,
    /// The caller's state per stage name.
    pub caller: BTreeMap<String, String>,
    pub files: BTreeMap<String, FileSig>,
    pub rss: Vec<PhaseRss>,
    pub checkpoints: u64,
}

// ---------------------------------------------------------------------------
// Failpoints and the stop request
// ---------------------------------------------------------------------------

/// A failpoint, for the tests: `RETE_TEST_FAILPOINT=<name>[@<n>][:sleep]` stops
/// the build (as an error that keeps the spill) at the `n`-th (default 1st) time
/// execution reaches the point `<name>`; `:sleep` waits there for ten minutes
/// instead, for a test that sends a signal. Names are `in:<phase>` (inside the
/// phase's unit of work) and `after:<stage>` (the checkpoint just written).
/// Unset, a failpoint is one relaxed load.
pub(crate) fn failpoint(name: &str) -> Result<(), ExtBuildError> {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::OnceLock;
    struct Fp {
        name: String,
        at: u64,
        sleep: bool,
    }
    static ENV: OnceLock<Option<Fp>> = OnceLock::new();
    static HITS: AtomicU64 = AtomicU64::new(0);
    let parse = |v: &str| {
        let (v, sleep) = match v.strip_suffix(":sleep") {
            Some(v) => (v, true),
            None => (v, false),
        };
        let (name, at) = match v.split_once('@') {
            Some((n, a)) => (n.to_string(), a.parse().unwrap_or(1)),
            None => (v.to_string(), 1),
        };
        Fp { name, at, sleep }
    };
    #[cfg(test)]
    {
        if let Some(r) = TEST_FAILPOINT.with(|c| {
            let c = c.borrow();
            let (n, at, hits) = c.as_ref()?;
            if n != name {
                return Some(false);
            }
            let h = hits.get() + 1;
            hits.set(h);
            Some(h == *at)
        }) {
            return if r {
                Err(ExtBuildError::Stopped(format!("failpoint {name}")))
            } else {
                Ok(())
            };
        }
    }
    let Some(fp) = ENV.get_or_init(|| {
        std::env::var("RETE_TEST_FAILPOINT")
            .ok()
            .map(|v| parse(v.trim()))
    }) else {
        return Ok(());
    };
    if fp.name != name {
        return Ok(());
    }
    if HITS.fetch_add(1, Ordering::Relaxed) + 1 != fp.at {
        return Ok(());
    }
    if fp.sleep {
        eprintln!("extbuild: failpoint {name} reached, waiting");
        std::thread::sleep(std::time::Duration::from_secs(600));
        return Ok(());
    }
    Err(ExtBuildError::Stopped(format!("failpoint {name}")))
}

#[cfg(test)]
thread_local! {
    /// `(name, n, hits)`: the unit tests' failpoint, per thread.
    pub(crate) static TEST_FAILPOINT: std::cell::RefCell<Option<(String, u64, std::cell::Cell<u64>)>> =
        const { std::cell::RefCell::new(None) };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

pub(crate) fn hex(b: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        let _ = write!(s, "{x:02x}");
    }
    s
}

pub(crate) fn unhex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) || !s.is_ascii() {
        return None;
    }
    (0..s.len() / 2)
        .map(|i| u8::from_str_radix(&s[2 * i..2 * i + 2], 16).ok())
        .collect()
}

fn resume_err(msg: String) -> ExtBuildError {
    ExtBuildError::Resume(msg)
}

/// BLAKE3 of the whole file, as a hasher that can go on from there.
fn hash_state(p: &Path) -> std::io::Result<blake3::Hasher> {
    let mut f = File::open(p)?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h)
}
fn hash_file(p: &Path) -> std::io::Result<String> {
    let mut f = File::open(p)?;
    let mut h = blake3::Hasher::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(h.finalize().to_hex().to_string())
}

fn stat_sig(p: &Path) -> Option<(u64, Option<SystemTime>)> {
    let m = std::fs::metadata(p).ok()?;
    Some((m.len(), m.modified().ok()))
}

fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

fn rss_now() -> (Option<u64>, Option<u64>) {
    let Ok(s) = std::fs::read_to_string("/proc/self/status") else {
        return (None, None);
    };
    let get = |key: &str| {
        s.lines()
            .find(|l| l.starts_with(key))
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|v| v.parse::<u64>().ok())
            .map(|kb| kb * 1024)
    };
    (get("VmHWM:"), get("VmRSS:"))
}

/// The directory a resumable build of `output` spills into, inside `parent`.
pub fn spill_dir_for(parent: &Path, output: &Path) -> PathBuf {
    let abs = std::path::absolute(output).unwrap_or_else(|_| output.to_path_buf());
    let h = blake3::hash(abs.to_string_lossy().as_bytes());
    parent.join(format!(".rete-extbuild-resume-{}", &h.to_hex()[..16]))
}

/// Whether a stopped build of `output` left a resumable state in `parent`.
pub fn has_state(parent: &Path, output: &Path) -> bool {
    spill_dir_for(parent, output).join(STATE_FILE).exists()
}

/// The stage and checkpoint count of the stopped build of `output`, for a
/// message: `None` without a state.
pub fn state_summary(parent: &Path, output: &Path) -> Option<(String, u64)> {
    let t = std::fs::read_to_string(spill_dir_for(parent, output).join(STATE_FILE)).ok()?;
    let s: State = serde_json::from_str(&t).ok()?;
    Some((s.stage.name().to_string(), s.checkpoints))
}

/// Delete the resumable spill of `output` in `parent` (`--discard-spill`).
/// `Ok(None)` when there is none; an error when another process holds it.
pub fn discard_spill(parent: &Path, output: &Path) -> std::io::Result<Option<PathBuf>> {
    let dir = spill_dir_for(parent, output);
    if !dir.exists() {
        return Ok(None);
    }
    let lock = File::create(dir.join(LOCK_FILE))?;
    if lock.try_lock().is_err() {
        return Err(std::io::Error::other(format!(
            "{} is in use by a running build",
            dir.display()
        )));
    }
    // The output's working name, if the stopped build had one, goes with it.
    if let Some(partial) = std::fs::read_to_string(dir.join(STATE_FILE))
        .ok()
        .and_then(|t| serde_json::from_str::<State>(&t).ok())
        .map(|s| s.partial)
        .filter(|p| !p.is_empty())
    {
        let _ = std::fs::remove_file(partial);
    }
    drop(lock);
    std::fs::remove_dir_all(&dir)?;
    Ok(Some(dir))
}

// ---------------------------------------------------------------------------
// Incremental write-time spill digest registry
// ---------------------------------------------------------------------------

static ACTIVE_JOURNALS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

type DirDigests = HashMap<String, (u64, String)>;

fn spill_digest_map() -> &'static std::sync::Mutex<HashMap<PathBuf, DirDigests>> {
    static MAP: std::sync::OnceLock<std::sync::Mutex<HashMap<PathBuf, DirDigests>>> =
        std::sync::OnceLock::new();
    MAP.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

struct WatchGuard {
    key: PathBuf,
}

impl WatchGuard {
    fn register(dir: &Path) -> Self {
        let key = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
        ACTIVE_JOURNALS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut map) = spill_digest_map().lock() {
            map.insert(key.clone(), HashMap::new());
        }
        WatchGuard { key }
    }
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        if let Ok(mut map) = spill_digest_map().lock() {
            map.remove(&self.key);
        }
        ACTIVE_JOURNALS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// Fast check: is `dir` currently owned by an active resumable [`Journal`]?
/// One relaxed load when no resumable build is active.
pub(crate) fn watching_dir(dir: &Path) -> bool {
    if ACTIVE_JOURNALS.load(std::sync::atomic::Ordering::Relaxed) == 0 {
        return false;
    }
    let key = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    spill_digest_map()
        .lock()
        .map(|m| m.contains_key(&key))
        .unwrap_or(false)
}

/// Fast check: is `file`'s parent directory owned by an active [`Journal`]?
pub(crate) fn watching_path(file: &Path) -> bool {
    if ACTIVE_JOURNALS.load(std::sync::atomic::Ordering::Relaxed) == 0 {
        return false;
    }
    file.parent().is_some_and(watching_dir)
}

/// Drop any pre-recorded digest for `file` before overwriting or truncating it.
pub(crate) fn clear_recorded_digest(file: &Path) {
    if ACTIVE_JOURNALS.load(std::sync::atomic::Ordering::Relaxed) == 0 {
        return;
    }
    let (Some(dir), Some(name)) = (file.parent(), file.file_name()) else {
        return;
    };
    let key = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    if let Ok(mut map) = spill_digest_map().lock() {
        if let Some(entries) = map.get_mut(&key) {
            entries.remove(&*name.to_string_lossy());
        }
    }
}

/// Record the write-time `(size, blake3_hex)` digest of a finished sequential
/// spill file so [`Journal::commit`] does not re-read it from disk.
pub(crate) fn note_written_digest(file: &Path, size: u64, blake3: String) {
    if ACTIVE_JOURNALS.load(std::sync::atomic::Ordering::Relaxed) == 0 {
        return;
    }
    let (Some(dir), Some(name)) = (file.parent(), file.file_name()) else {
        return;
    };
    let key = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    if let Ok(mut map) = spill_digest_map().lock() {
        if let Some(entries) = map.get_mut(&key) {
            entries.insert(name.to_string_lossy().into_owned(), (size, blake3));
        }
    }
}

fn take_recorded_digests(dir: &Path) -> DirDigests {
    if ACTIVE_JOURNALS.load(std::sync::atomic::Ordering::Relaxed) == 0 {
        return HashMap::new();
    }
    let key = std::path::absolute(dir).unwrap_or_else(|_| dir.to_path_buf());
    spill_digest_map()
        .lock()
        .ok()
        .and_then(|mut map| map.get_mut(&key).map(std::mem::take))
        .unwrap_or_default()
}

// ---------------------------------------------------------------------------
// The journal
// ---------------------------------------------------------------------------

pub(crate) struct Journal {
    pub dir: PathBuf,
    keep: PathBuf,
    pub state: State,
    _lock: File,
    _watch: WatchGuard,
    /// Working files as they were when hard-linked into `keep/`.
    linked: HashMap<String, (u64, Option<SystemTime>)>,
    /// Files already hashed and synced, by their stat at the time.
    hashed: HashMap<String, ((u64, Option<SystemTime>), String)>,
    /// Write-time `(size, blake3)` digests supplied before `commit`.
    known_digests: DirDigests,
    /// A growing file's BLAKE3 state at the checkpoint resumed from.
    seeds: HashMap<String, blake3::Hasher>,
    began: std::time::Instant,
    /// Whether `commit` has completed once: from then on the spill is kept.
    pub committed: bool,
    /// Count of files whose write-time BLAKE3 skipped `hash_file` in `commit`.
    pub prehashed_hits: u64,
    /// Count of files hashed via on-disk `hash_file` fallback in `commit`.
    pub hash_file_fallbacks: u64,
}

/// What [`Journal::open`] found.
pub(crate) struct Opened {
    pub journal: Journal,
    /// The state of an interrupted build being continued.
    pub resumed: bool,
}

impl Journal {
    /// Open the build's spill directory under `parent`: a fresh one (refused
    /// when it holds a resumable state), or, with `opts.resume`, the
    /// interrupted build's, checked against `core_options` and the inputs, its
    /// files verified and put back in place.
    pub(crate) fn open(
        parent: &Path,
        output: &Path,
        opts: &ResumeOptions,
        core_options: BTreeMap<String, String>,
        budget_bytes: u64,
    ) -> Result<Opened, ExtBuildError> {
        let dir = spill_dir_for(parent, output);
        let abs_out = std::path::absolute(output)
            .unwrap_or_else(|_| output.to_path_buf())
            .to_string_lossy()
            .into_owned();
        let mut options = core_options;
        for (k, v) in &opts.fingerprint {
            options.insert(k.clone(), v.clone());
        }
        let exists = dir.exists();
        if opts.resume && !exists {
            return Err(resume_err(format!(
                "--resume: nothing to resume for {abs_out}: no spill directory {} (it is made \
                 by a build of the same output with the same --tmp-dir; without --tmp-dir, \
                 beside the output)",
                dir.display()
            )));
        }
        std::fs::create_dir_all(&dir)?;
        let lock = File::create(dir.join(LOCK_FILE))?;
        if lock.try_lock().is_err() {
            return Err(resume_err(format!(
                "{} is in use by another running build of {abs_out}",
                dir.display()
            )));
        }
        let state_path = dir.join(STATE_FILE);
        let old: Option<State> = if state_path.exists() {
            let text = std::fs::read_to_string(&state_path)?;
            Some(serde_json::from_str(&text).map_err(|e| {
                resume_err(format!(
                    "{} does not parse ({e}); `--discard-spill` removes it",
                    state_path.display()
                ))
            })?)
        } else {
            None
        };
        let began = std::time::Instant::now();
        let keep = dir.join(KEEP_DIR);
        match (opts.resume, old) {
            (false, Some(old)) => Err(resume_err(format!(
                "{} holds an interrupted build of {abs_out} ({} checkpoint(s), at {}): run it \
                 again with `--resume` to continue it, or with `--discard-spill` to delete it \
                 and start over",
                dir.display(),
                old.checkpoints,
                old.stage.name()
            ))),
            (false, None) => {
                // A directory a build left before its first checkpoint: nothing in it to keep.
                clear_dir(&dir)?;
                let state = State {
                    state_version: STATE_VERSION,
                    engine_version: env!("CARGO_PKG_VERSION").to_string(),
                    source_revision: source_revision(),
                    output: abs_out,
                    partial: String::new(),
                    budget_bytes,
                    options,
                    inputs: opts.inputs.clone(),
                    stage: Stage::Started,
                    snap: Snap::default(),
                    caller: BTreeMap::new(),
                    files: BTreeMap::new(),
                    rss: Vec::new(),
                    checkpoints: 0,
                };
                let watch = WatchGuard::register(&dir);
                let j = Journal {
                    dir,
                    keep,
                    state,
                    _lock: lock,
                    _watch: watch,
                    linked: HashMap::new(),
                    hashed: HashMap::new(),
                    known_digests: HashMap::new(),
                    seeds: HashMap::new(),
                    began,
                    committed: false,
                    prehashed_hits: 0,
                    hash_file_fallbacks: 0,
                };
                std::fs::create_dir_all(&j.keep)?;
                Ok(Opened {
                    journal: j,
                    resumed: false,
                })
            }
            (true, None) => Err(resume_err(format!(
                "--resume: {} holds no state.json (the build stopped before its first \
                 checkpoint, or it finished): nothing to resume",
                dir.display()
            ))),
            (true, Some(old)) => {
                check_state(&old, &abs_out, &options, &opts.inputs)?;
                let watch = WatchGuard::register(&dir);
                let mut j = Journal {
                    dir,
                    keep,
                    state: old,
                    _lock: lock,
                    _watch: watch,
                    linked: HashMap::new(),
                    hashed: HashMap::new(),
                    known_digests: HashMap::new(),
                    seeds: HashMap::new(),
                    began,
                    committed: true,
                    prehashed_hits: 0,
                    hash_file_fallbacks: 0,
                };
                j.restore()?;
                let _ = take_recorded_digests(&j.dir);
                CHECKPOINTED.store(true, std::sync::atomic::Ordering::SeqCst);
                Ok(Opened {
                    journal: j,
                    resumed: true,
                })
            }
        }
    }

    /// Verify every file of the manifest in `keep/` (size, then BLAKE3, on as
    /// many threads as there are cores), then make the working directory
    /// exactly the manifest: the other files go, the manifest's are linked in.
    fn restore(&mut self) -> Result<(), ExtBuildError> {
        let names: Vec<(&String, &FileSig)> = self.state.files.iter().collect();
        let t0 = std::time::Instant::now();
        let bytes: u64 = names.iter().map(|(_, s)| s.size).sum();
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .clamp(1, 8);
        let next = std::sync::atomic::AtomicUsize::new(0);
        let bad: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);
        let seeds: std::sync::Mutex<HashMap<String, blake3::Hasher>> =
            std::sync::Mutex::new(HashMap::new());
        std::thread::scope(|s| {
            for _ in 0..workers {
                s.spawn(|| loop {
                    let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    let Some((name, sig)) = names.get(i) else {
                        return;
                    };
                    let p = self.keep.join(name);
                    if sig.growing {
                        // The build went on appending after the checkpoint
                        // (the same inode as the working name): cut it back,
                        // and keep the hash state to go on from.
                        let cut = std::fs::OpenOptions::new()
                            .write(true)
                            .open(&p)
                            .and_then(|f| {
                                f.metadata().and_then(|m| {
                                    if m.len() > sig.size {
                                        f.set_len(sig.size)?;
                                    }
                                    Ok(())
                                })
                            });
                        if let Err(e) = cut {
                            let mut b = bad.lock().unwrap();
                            if b.is_none() {
                                *b = Some(format!("{name} cannot be cut back ({e})"));
                            }
                            continue;
                        }
                        match hash_state(&p) {
                            Ok(h) if h.finalize().to_hex().to_string() == sig.blake3 => {
                                seeds.lock().unwrap().insert(name.to_string(), h);
                            }
                            Ok(_) => {
                                let mut b = bad.lock().unwrap();
                                if b.is_none() {
                                    *b = Some(format!(
                                        "{name} has changed since the checkpoint (BLAKE3 differs)"
                                    ));
                                }
                            }
                            Err(e) => {
                                let mut b = bad.lock().unwrap();
                                if b.is_none() {
                                    *b = Some(format!("{name} cannot be read ({e})"));
                                }
                            }
                        }
                        continue;
                    }
                    let why = match std::fs::metadata(&p) {
                        Err(_) => Some("is missing".to_string()),
                        Ok(m) if m.len() != sig.size => Some(format!(
                            "is {} bytes, the checkpoint recorded {}",
                            m.len(),
                            sig.size
                        )),
                        Ok(_) => match hash_file(&p) {
                            Ok(h) if h == sig.blake3 => None,
                            Ok(_) => {
                                Some("has changed since the checkpoint (BLAKE3 differs)".into())
                            }
                            Err(e) => Some(format!("cannot be read ({e})")),
                        },
                    };
                    if let Some(why) = why {
                        let mut b = bad.lock().unwrap();
                        if b.is_none() {
                            *b = Some(format!("{name} {why}"));
                        }
                    }
                });
            }
        });
        self.seeds = seeds.into_inner().unwrap();
        if let Some(b) = bad.into_inner().unwrap() {
            return Err(resume_err(format!(
                "the spill is damaged: {b}. It cannot be resumed; `--discard-spill` removes it"
            )));
        }
        // The working directory becomes exactly the checkpoint.
        for e in std::fs::read_dir(&self.dir)?.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if OWN.contains(&n.as_str()) {
                continue;
            }
            let p = e.path();
            if p.is_dir() {
                let _ = std::fs::remove_dir_all(&p);
            } else {
                std::fs::remove_file(&p)?;
            }
        }
        let keep_names: Vec<String> = self.state.files.keys().cloned().collect();
        for n in &keep_names {
            let dst = self.dir.join(n);
            link_or_copy(&self.keep.join(n), &dst)?;
            let sig = stat_sig(&dst);
            if let Some(sig) = sig {
                self.linked.insert(n.clone(), sig);
                self.hashed
                    .insert(n.clone(), (sig, self.state.files[n].blake3.clone()));
            }
        }
        // Anything in keep/ the manifest does not name is a later checkpoint's
        // leftover.
        prune_keep(&self.keep, &self.state.files);
        eprintln!(
            "extbuild: resuming from the {} checkpoint — {} file(s), {} MiB verified in {:.1}s",
            self.state.stage.name(),
            names.len(),
            bytes >> 20,
            t0.elapsed().as_secs_f64()
        );
        Ok(())
    }

    /// Make the spill's files durable, record them and the phase's data
    /// (`f` fills the snapshot), and keep a second link to each.
    pub(crate) fn commit(
        &mut self,
        stage: Stage,
        caller: Option<String>,
        f: impl FnOnce(&mut Snap),
    ) -> Result<(), ExtBuildError> {
        self.commit_with(stage, caller, f, None, false)
    }

    /// [`commit`](Self::commit) of a stage some of whose files the build goes
    /// on appending to after it (`grow`: their lengths and digests, from the
    /// writers): a resume cuts them back to the recorded lengths.
    pub(crate) fn commit_growing(
        &mut self,
        stage: Stage,
        caller: Option<String>,
        f: impl FnOnce(&mut Snap),
        grow: &GrowingFiles,
    ) -> Result<(), ExtBuildError> {
        self.commit_with(stage, caller, f, Some(grow), false)
    }

    /// [`commit`](Self::commit), part-way through a stage that appends to
    /// some files (`grow`: their lengths and digests, from the writers) and
    /// consumes the inputs of the checkpoint before it, which stay named: a
    /// file of the last manifest that has left the directory is carried over.
    pub(crate) fn commit_partial(
        &mut self,
        stage: Stage,
        f: impl FnOnce(&mut Snap),
        grow: &GrowingFiles,
    ) -> Result<(), ExtBuildError> {
        self.commit_with(stage, None, f, Some(grow), true)
    }

    /// Supply known `(path, blake3_hex)` digests for closed spill files in
    /// `self.dir` so the next [`commit`](Self::commit) skips re-reading them
    /// via `hash_file`.
    #[allow(dead_code)]
    pub(crate) fn record_digests(&mut self, digests: impl IntoIterator<Item = (PathBuf, String)>) {
        for (path, digest) in digests {
            if let (Some(name), Ok(m)) = (path.file_name(), std::fs::metadata(&path)) {
                if m.is_file() {
                    self.known_digests
                        .insert(name.to_string_lossy().into_owned(), (m.len(), digest));
                }
            }
        }
    }

    /// The hash state of a growing file at the checkpoint resumed from.
    pub(crate) fn take_seed(&mut self, name: &str) -> Option<blake3::Hasher> {
        self.seeds.remove(name)
    }

    fn commit_with(
        &mut self,
        stage: Stage,
        caller: Option<String>,
        f: impl FnOnce(&mut Snap),
        grow: Option<&GrowingFiles>,
        carry: bool,
    ) -> Result<(), ExtBuildError> {
        for (k, v) in take_recorded_digests(&self.dir) {
            self.known_digests.insert(k, v);
        }
        // 1. the files now in the directory, hashed (the new ones) and synced
        let mut now: BTreeMap<String, FileSig> = BTreeMap::new();
        let mut cur_stat: HashMap<String, (u64, Option<SystemTime>)> = HashMap::new();
        for e in std::fs::read_dir(&self.dir)?.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if OWN.contains(&name.as_str()) {
                continue;
            }
            // Query `fs::metadata(e.path())` rather than `e.metadata()`: on Windows
            // NTFS, `DirEntry::metadata()` reads the cached directory entry, whose
            // size is stale while an open handle is appending to a hard-linked file.
            let Ok(m) = std::fs::metadata(e.path()) else {
                continue;
            };
            if !m.is_file() {
                continue;
            }
            let mut sig = (m.len(), m.modified().ok());
            cur_stat.insert(name.clone(), sig);
            if let Some((len, digest)) = grow.and_then(|g| g.get(&name)) {
                // A file being appended to: the writer knows its digest.
                // Sync and query metadata via an open handle first: on Windows
                // NTFS, `DirEntry::metadata` reads the cached directory entry,
                // which lags behind writes on a handle still open in the writer.
                let f = std::fs::OpenOptions::new().write(true).open(e.path())?;
                f.sync_all()?;
                let fm = f.metadata()?;
                sig = (fm.len(), fm.modified().ok());
                cur_stat.insert(name.clone(), sig);
                if *len != sig.0 {
                    return Err(ExtBuildError::Internal(
                        "a growing spill file is not the length its writer reported",
                    ));
                }
                now.insert(
                    name,
                    FileSig {
                        size: *len,
                        blake3: digest.clone(),
                        growing: true,
                    },
                );
                continue;
            }
            let digest = match self.hashed.get(&name) {
                Some((s, d)) if *s == sig => d.clone(),
                _ => {
                    let p = e.path();
                    // A file is durable before the state that names it exists.
                    std::fs::OpenOptions::new()
                        .write(true)
                        .open(&p)?
                        .sync_all()?;
                    if let Some(after_sync) = stat_sig(&p) {
                        sig = after_sync;
                        cur_stat.insert(name.clone(), sig);
                    }
                    let d = match self.known_digests.remove(&name) {
                        Some((known_len, d)) if known_len == sig.0 => {
                            self.prehashed_hits += 1;
                            d
                        }
                        _ => {
                            self.hash_file_fallbacks += 1;
                            hash_file(&p)?
                        }
                    };
                    self.hashed.insert(name.clone(), (sig, d.clone()));
                    d
                }
            };
            now.insert(
                name,
                FileSig {
                    size: sig.0,
                    blake3: digest,
                    growing: false,
                },
            );
        }
        self.known_digests.clear();
        // Inputs the stage has consumed since the checkpoint before: still
        // named, still in keep/.
        let mut carried: Vec<String> = Vec::new();
        if carry {
            for (name, sig) in &self.state.files {
                if !now.contains_key(name) && !sig.growing && self.keep.join(name).exists() {
                    now.insert(name.clone(), sig.clone());
                    carried.push(name.clone());
                }
            }
        }
        // 2. a second name for each, in keep/
        //    Files that replace an entry already referenced by the previous
        //    on-disk `state.json` (e.g. `sch-acc.bin` across permutation
        //    checkpoints) are staged as `keep/<name>.next` until `in:commit`
        //    passes, so a crash before `write_state` never overwrites the
        //    previous checkpoint's copy in `keep/`.
        let mut staged_keep: Vec<(String, (u64, Option<SystemTime>))> = Vec::new();
        for name in now.keys() {
            if carried.contains(name) {
                continue;
            }
            if now[name].growing {
                // the same inode under both names: nothing to refresh
                #[cfg(unix)]
                {
                    use std::os::unix::fs::MetadataExt;
                    let same = match (
                        std::fs::metadata(self.dir.join(name)),
                        std::fs::metadata(self.keep.join(name)),
                    ) {
                        (Ok(a), Ok(b)) => a.ino() == b.ino() && a.dev() == b.dev(),
                        _ => false,
                    };
                    if same {
                        continue;
                    }
                }
                let dst = self.keep.join(name);
                let _ = std::fs::remove_file(&dst);
                link_or_copy(&self.dir.join(name), &dst)?;
                continue;
            }
            let cur = cur_stat[name];
            let dst = self.keep.join(name);
            if self.linked.get(name) == Some(&cur) && dst.exists() {
                continue;
            }
            if self.state.files.contains_key(name) && dst.exists() {
                let next_dst = self.keep.join(format!("{name}.next"));
                let _ = std::fs::remove_file(&next_dst);
                link_or_copy(&self.dir.join(name), &next_dst)?;
                staged_keep.push((name.clone(), cur));
            } else {
                let _ = std::fs::remove_file(&dst);
                link_or_copy(&self.dir.join(name), &dst)?;
                self.linked.insert(name.clone(), cur);
            }
        }
        sync_dir(&self.keep);
        // 3. the state
        let (peak, rss) = rss_now();
        let perms_before = self.state.snap.perms_done;
        self.state.stage = stage;
        f(&mut self.state.snap);
        // a stop here is a crash between the snapshot's files and the state
        failpoint("in:commit")?;
        if !staged_keep.is_empty() {
            for (name, cur) in staged_keep {
                let next_dst = self.keep.join(format!("{name}.next"));
                let dst = self.keep.join(&name);
                std::fs::rename(&next_dst, &dst)?;
                self.linked.insert(name, cur);
            }
            sync_dir(&self.keep);
        }
        if let Some(c) = caller {
            self.state.caller.insert(stage.name().to_string(), c);
        }
        self.state.files = now;
        self.state.checkpoints += 1;
        let new_phase =
            self.state.rss.last().is_none_or(|l| {
                l.stage != stage.name() || l.perms_done != self.state.snap.perms_done
            });
        let _ = perms_before;
        if new_phase {
            self.state.rss.push(PhaseRss {
                stage: stage.name().to_string(),
                perms_done: self.state.snap.perms_done,
                at_s: self.began.elapsed().as_secs(),
                peak_bytes: peak,
                rss_bytes: rss,
            });
        } else if let Some(l) = self.state.rss.last_mut() {
            l.peak_bytes = peak;
            l.rss_bytes = rss;
            l.at_s = self.began.elapsed().as_secs();
        }
        self.write_state()?;
        // 4. what the new checkpoint no longer holds can go
        prune_keep(&self.keep, &self.state.files);
        self.committed = true;
        CHECKPOINTED.store(true, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }

    fn write_state(&self) -> Result<(), ExtBuildError> {
        let tmp = self.dir.join(STATE_TMP);
        let text = serde_json::to_vec_pretty(&self.state)
            .map_err(|e| ExtBuildError::Io(std::io::Error::other(e)))?;
        {
            let mut f = File::create(&tmp)?;
            f.write_all(&text)?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp, self.dir.join(STATE_FILE))?;
        sync_dir(&self.dir);
        Ok(())
    }

    /// The build is done: the state goes first, so a directory that survives
    /// being half removed is never taken for a resumable one.
    pub(crate) fn finish(&mut self) {
        let _ = std::fs::remove_file(self.dir.join(STATE_FILE));
        let _ = std::fs::remove_dir_all(&self.keep);
    }
}

fn source_revision() -> String {
    option_env!("RETE_SOURCE_REVISION")
        .unwrap_or("unknown")
        .to_string()
}

/// Refuse a state that is not this build's: its layout version, the engine,
/// every option that changes bytes, the inputs.
fn check_state(
    old: &State,
    abs_out: &str,
    options: &BTreeMap<String, String>,
    inputs: &[InputSig],
) -> Result<(), ExtBuildError> {
    if old.state_version != STATE_VERSION {
        return Err(resume_err(format!(
            "--resume: the spill's state.json is version {}, this rete reads version {}; \
             finish it with the rete that began it, or `--discard-spill` and start over",
            old.state_version, STATE_VERSION
        )));
    }
    let engine = env!("CARGO_PKG_VERSION");
    if old.engine_version != engine {
        return Err(resume_err(format!(
            "--resume: engine version differs: the interrupted build ran rete {}, this is {engine}",
            old.engine_version
        )));
    }
    let rev = source_revision();
    if old.source_revision != rev {
        return Err(resume_err(format!(
            "--resume: source revision differs: the interrupted build was {}, this is {rev}",
            old.source_revision
        )));
    }
    if old.output != abs_out {
        return Err(resume_err(format!(
            "--resume: output differs: the interrupted build wrote {}, this one {abs_out}",
            old.output
        )));
    }
    let mut keys: Vec<&String> = old.options.keys().chain(options.keys()).collect();
    keys.sort();
    keys.dedup();
    for k in keys {
        let (a, b) = (old.options.get(k), options.get(k));
        if a != b {
            return Err(resume_err(format!(
                "--resume: option {k} differs: the interrupted build had {}, this one has {}",
                a.map_or("(unset)", |s| s.as_str()),
                b.map_or("(unset)", |s| s.as_str())
            )));
        }
    }
    if old.inputs.len() != inputs.len() {
        return Err(resume_err(format!(
            "--resume: the input list differs: the interrupted build read {} file(s), this one {}",
            old.inputs.len(),
            inputs.len()
        )));
    }
    for (i, (a, b)) in old.inputs.iter().zip(inputs).enumerate() {
        if a.path != b.path {
            return Err(resume_err(format!(
                "--resume: input {} differs: it was {}, it is {}",
                i + 1,
                a.path,
                b.path
            )));
        }
        if a.size != b.size {
            return Err(resume_err(format!(
                "--resume: input {} has changed: {} was {} bytes, it is {} bytes",
                i + 1,
                a.path,
                a.size,
                b.size
            )));
        }
        if a.mtime_ns != b.mtime_ns {
            return Err(resume_err(format!(
                "--resume: input {} has changed: {} was modified at {:?} ns, now {:?} ns",
                i + 1,
                a.path,
                a.mtime_ns,
                b.mtime_ns
            )));
        }
    }
    Ok(())
}

/// Delete everything in `dir` but the lock file.
fn clear_dir(dir: &Path) -> std::io::Result<()> {
    for e in std::fs::read_dir(dir)?.flatten() {
        if e.file_name() == LOCK_FILE {
            continue;
        }
        let p = e.path();
        if p.is_dir() {
            std::fs::remove_dir_all(&p)?;
        } else {
            std::fs::remove_file(&p)?;
        }
    }
    Ok(())
}

fn prune_keep(keep: &Path, files: &BTreeMap<String, FileSig>) {
    let want: HashSet<&String> = files.keys().collect();
    if let Ok(rd) = std::fs::read_dir(keep) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if !want.contains(&n) {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
}

/// A second name for `src` at `dst`; a copy where the file system has no hard
/// links.
fn link_or_copy(src: &Path, dst: &Path) -> std::io::Result<()> {
    if dst.exists() {
        std::fs::remove_file(dst)?;
    }
    if std::fs::hard_link(src, dst).is_ok() {
        return Ok(());
    }
    std::fs::copy(src, dst).map(|_| ())
}

/// Write `name` in `dir` whole and synced, as a **new file** (a temporary name
/// renamed over the old one): a checkpoint keeps a second hard link to the
/// file it named, so rewriting it in place would change the checkpoint's copy.
pub(crate) fn write_replacing(dir: &Path, name: &str, bytes: &[u8]) -> std::io::Result<PathBuf> {
    let p = dir.join(name);
    clear_recorded_digest(&p);
    let tmp = dir.join(format!("{name}.new"));
    {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, &p)?;
    if watching_dir(dir) {
        note_written_digest(
            &p,
            bytes.len() as u64,
            blake3::hash(bytes).to_hex().to_string(),
        );
    }
    Ok(p)
}
/// The bytes of a spill file `name` in `dir`.
pub(crate) fn read_spill(dir: &Path, name: &str) -> Result<Vec<u8>, ExtBuildError> {
    Ok(std::fs::read(dir.join(name))?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips() {
        let b = [0u8, 1, 0xab, 0xff];
        assert_eq!(unhex(&hex(&b)).unwrap(), b);
        assert!(unhex("abc").is_none());
    }

    #[test]
    fn journal_skips_hash_file_for_prerecorded_digests_and_matches_byte_for_byte() {
        let dir = std::env::temp_dir().join(format!("rete-journal-prehash-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let out = dir.join("out.rete");
        let opts = ResumeOptions::new(false);
        let mut opened = Journal::open(&dir, &out, &opts, BTreeMap::new(), 64 << 20).unwrap();
        let j = &mut opened.journal;

        // 1. Written through ZWriter: automatically hashed on write.
        let zpath = j.dir.join("c0.shared");
        let mut zw = crate::extbuild_spill::ZWriter::create(&zpath).unwrap();
        zw.write_all(b"front-coded terms payload").unwrap();
        zw.finish().unwrap();

        // 2. Written through write_run: each segment automatically hashed on write.
        let rbase = j.dir.join("c0.tri");
        let _run =
            crate::extbuild_spill::write_run(&rbase, &[(1u32, 2u32, 3u32), (1, 2, 9)]).unwrap();

        // 3. Explicitly supplied via `Journal::record_digests`.
        let tpath = j.dir.join("SPO.tiles");
        let tile_bytes = b"simulated compressed tiles";
        std::fs::write(&tpath, tile_bytes).unwrap();
        j.record_digests([(tpath.clone(), blake3::hash(tile_bytes).to_hex().to_string())]);

        // 4. Unrecorded file: exercises the `hash_file` fallback.
        let raw_path = j.dir.join("unrecorded.raw");
        std::fs::write(&raw_path, b"fallback file bytes").unwrap();

        j.commit(Stage::Chunked, None, |_| {}).unwrap();
        assert_eq!(
            j.prehashed_hits, 3,
            "ZWriter, write_run, and record_digests hit"
        );
        assert_eq!(
            j.hash_file_fallbacks, 1,
            "unrecorded file used hash_file fallback"
        );

        // Verify state.json on disk matches `hash_file` byte-for-byte for every file.
        let state_text = std::fs::read_to_string(j.dir.join(STATE_FILE)).unwrap();
        let state: State = serde_json::from_str(&state_text).unwrap();
        assert_eq!(state.files.len(), 4);
        for (name, sig) in &state.files {
            let p = j.dir.join(name);
            assert_eq!(sig.size, std::fs::metadata(&p).unwrap().len(), "{name}");
            assert_eq!(sig.blake3, hash_file(&p).unwrap(), "{name}");
        }

        j.finish();
        drop(opened);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
#[path = "extbuild_resume_tests.rs"]
mod resume_tests;
