//! A memory ceiling for one query run on the calling thread.
//!
//! A lazily opened file caps its tile and dictionary caches
//! ([`crate::Rete::set_memory_budget`]), but a query's *own* state is not a
//! cache: a hash join builds its right side, a `GROUP BY` keeps its groups, a
//! collected left side is held whole. A starter query that reads 8 MB of a
//! file can still need 1.9 GB of working rows, and nothing in the evaluator
//! says so before it happens. Callers that must stay inside a budget (the
//! card's cost measurement under `--memory-budget-mb`) cannot cap that state,
//! so they **stop the query** when the process crosses a ceiling.
//!
//! The mechanism is cooperative and cheap. [`QueryGuard::start`] arms the
//! calling thread and starts a watchdog that reads the process's resident set
//! size every few milliseconds; past the ceiling it sets a flag. Every index
//! tile access and every row a scan produces ([`check`]) looks at the flag, and a tripped one unwinds the
//! evaluation with an [`OverBudget`] payload ([`std::panic::resume_unwind`], so
//! no panic message is printed). The caller catches it with [`run_guarded`]
//! and reports the query as over budget.
//!
//! **Choosing the ceiling** is the caller's (the CLI's cost measurement). Within
//! its `--memory-budget-mb` the ceiling is the budget, or the process's resident
//! memory when the step begins plus 32 MiB if that is more. A process already
//! past its budget (at scale a build can hold 13.9 GB on a 9,000 MB budget)
//! cannot meet it, so the ceiling is then the container's memory limit (cgroup
//! v2 `memory.max`, v1 `memory.limit_in_bytes`) less 10 % of it or 512 MiB,
//! whichever is larger: the guard must stop a query before the container's OOM
//! killer does, not long before. The guard itself only compares against the
//! number it is given.
//!
//! Limits, stated plainly: the check lives where tiles are read, so a stage
//! that only reshuffles rows already in memory is not interrupted until the
//! next tile access; the overshoot is what one watchdog interval and one tile
//! can allocate. A query on another thread than the one that armed the guard
//! is not stopped. Where there is no `/proc` (not Linux) the watchdog has
//! nothing to read and the guard never trips.
//!
//! # Two ways to stop
//!
//! The query *limits* ([`QueryLimits`]) stop a query one of two ways, and the
//! same checks serve both.
//!
//! * **Unwinding** (native). A check that finds a budget spent unwinds the
//!   evaluation with a private payload; [`crate::sparql`] catches it at the query
//!   boundary.
//! * **Marking** (`wasm32`, which is built with `panic = abort` and cannot
//!   unwind). A check that finds a budget spent *marks* the query stopped and
//!   returns. Every place that calls [`check`], [`rows_held`] or [`poll`] asks
//!   the answer and ends: an index scan yields nothing, a loop that builds rows
//!   leaves, [`collect_held`] stops pulling, a reader refuses its next request
//!   ([`stopped`]). What is already held drains through the pipeline without
//!   touching the file, and the boundary reports the budget in place of the
//!   result, so a partial answer is never returned as a whole one. A native test
//!   can run this way with [`cooperative_scope`], or a whole suite with
//!   `RETE_LIMITS_COOPERATIVE=1`.
//!
//! The unlimited path is the same in both: a query with no limit (and no memory
//! guard) pays one relaxed load per check.

use std::cell::{Cell, RefCell};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/// The unwind payload of a query stopped by a [`QueryGuard`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverBudget;

/// How many guards are armed, on any thread: while it is zero (every query
/// that is not a budgeted cost measurement) [`check`] is one relaxed load.
static ARMED_GUARDS: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static ARMED: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

/// Is a memory guard ([`QueryGuard`]) armed on the calling thread? A memory
/// guard stops the thread that armed it and no other, so a query it watches must
/// not move its work to other threads. (Query *limits* are not like that: a
/// worker enters them through a [`LimitHandle`].)
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(crate) fn memory_guarded_here() -> bool {
    ARMED_GUARDS.load(Ordering::Relaxed) != 0
        && ARMED.with(|a| a.try_borrow().map(|g| g.is_some()).unwrap_or(true))
}

/// Resident set size of this process now, in bytes (`VmRSS`); `None` off Linux.
pub fn current_rss_bytes() -> Option<u64> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let line = status.lines().find(|l| l.starts_with("VmRSS:"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb * 1024)
}

/// How often the watchdog reads the resident set size.
#[cfg(not(target_arch = "wasm32"))]
const WATCH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(5);

/// A ceiling on the process's resident set size for the queries run on this
/// thread while it lives. See the [module notes](self).
#[cfg(not(target_arch = "wasm32"))]
pub struct QueryGuard {
    tripped: Arc<AtomicBool>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[cfg(not(target_arch = "wasm32"))]
impl QueryGuard {
    /// Arm this thread: the process may not pass `ceiling_bytes` of resident
    /// memory while the guard lives. `read` is the memory probe (the CLI passes
    /// [`current_rss_bytes`]; tests pass a stand-in).
    pub fn start(ceiling_bytes: u64, read: fn() -> Option<u64>) -> Self {
        let tripped = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let thread = read().is_some().then(|| {
            let (tripped, stop) = (tripped.clone(), stop.clone());
            std::thread::spawn(move || {
                while !stop.load(Ordering::Relaxed) {
                    if read().is_some_and(|rss| rss > ceiling_bytes) {
                        tripped.store(true, Ordering::Relaxed);
                        return;
                    }
                    std::thread::sleep(WATCH_INTERVAL);
                }
            })
        });
        ARMED.with(|a| *a.borrow_mut() = Some(tripped.clone()));
        ARMED_GUARDS.fetch_add(1, Ordering::Relaxed);
        QueryGuard {
            tripped,
            stop,
            thread,
        }
    }

    /// Whether the ceiling was crossed while the guard lived.
    pub fn tripped(&self) -> bool {
        self.tripped.load(Ordering::Relaxed)
    }

    /// Trip the guard by hand — what the watchdog does on a crossing.
    pub fn trip(&self) {
        self.tripped.store(true, Ordering::Relaxed);
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl Drop for QueryGuard {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        ARMED_GUARDS.fetch_sub(1, Ordering::Relaxed);
        ARMED.with(|a| {
            if let Ok(mut g) = a.try_borrow_mut() {
                *g = None;
            }
        });
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Run `f`: `Err(OverBudget)` when a guard stopped it, any other panic
/// carried on.
pub fn run_guarded<T>(f: impl FnOnce() -> T) -> Result<T, OverBudget> {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(v) => Ok(v),
        Err(payload) => match payload.downcast::<OverBudget>() {
            Ok(_) => Err(OverBudget),
            Err(other) => std::panic::resume_unwind(other),
        },
    }
}

// ---------------------------------------------------------------------------
// Query limits: row, fetch and time budgets
// ---------------------------------------------------------------------------

/// Which budget a query ran past, see [`BudgetExceeded`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Budget {
    /// The most rows one materialized relation (a join's build side, a hash
    /// join's output, a sort, a DISTINCT set, the groups of an aggregate) held.
    IntermediateRows,
    /// Bytes fetched through the range reader (cache misses of a lazy open).
    FetchedBytes,
    /// Wall-clock milliseconds since the query began.
    ElapsedMs,
    /// Rows in the final result.
    ResultRows,
}

/// A query stopped because it ran past one of its [`QueryLimits`]: the budget,
/// its limit and the amount reached when it was noticed. The answer is never
/// returned in part.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BudgetExceeded {
    pub budget: Budget,
    pub limit: u64,
    /// The amount when the check ran. At least `limit + 1`; checks run per batch,
    /// so it can overshoot by one batch.
    pub reached: u64,
}

fn grouped(n: u64) -> String {
    let s = n.to_string();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (i, c) in s.chars().enumerate() {
        if i > 0 && (s.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

impl std::fmt::Display for BudgetExceeded {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (what, unit) = match self.budget {
            Budget::IntermediateRows => ("intermediate rows", ""),
            Budget::FetchedBytes => ("bytes fetched", ""),
            Budget::ElapsedMs => ("elapsed time", " ms"),
            Budget::ResultRows => ("result rows", ""),
        };
        write!(
            f,
            "query budget exceeded: {what} {}{unit} > limit {}{unit}",
            grouped(self.reached),
            grouped(self.limit)
        )
    }
}

impl std::error::Error for BudgetExceeded {}

/// Limits for one query. Every field defaults to `None` (no limit), which is
/// the engine's behaviour without limits. Checked at operator boundaries and
/// every few thousand rows, never per row; an exceeded one stops the query with
/// [`BudgetExceeded`] (as [`crate::SparqlError::Budget`]).
///
/// **How a limit stops a query** depends on the target (see the
/// [module notes](self#two-ways-to-stop)). Natively the check unwinds. `wasm32`
/// is built with `panic = abort` and cannot, so there the check only *marks* the
/// query stopped: every scan then yields nothing and every loop that builds rows
/// ends, the evaluation drains in the time it takes to walk what is already held,
/// and the boundary reports the budget instead of the (partial) answer. Both ways
/// give the same error and never return a partial result. A grouped query that
/// fans out to worker threads keeps its limits: each worker enters the query's
/// [`LimitHandle`], counts against the same budgets, and **always stops by
/// marking** (a worker never unwinds, whatever the target), so one budget spent
/// anywhere stops every thread and the calling thread reports it.
///
/// A **time limit** needs a clock: `std::time::Instant` natively, and on
/// `wasm32-unknown-unknown` (which has none) one given to [`set_clock`]; without
/// it a query that sets `timeout` is refused ([`supports`]).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct QueryLimits {
    /// Most rows one intermediate relation may hold (see
    /// [`Budget::IntermediateRows`]). A row is a vector of one slot per query
    /// variable, so the memory it bounds is this times the row width.
    pub max_rows_held: Option<u64>,
    /// Most bytes the query may fetch through a lazy open's range reader.
    /// Local whole-file opens read nothing and are not limited by it.
    pub max_fetch_bytes: Option<u64>,
    /// Wall-clock allowance for the query.
    pub timeout: Option<std::time::Duration>,
    /// Most rows the final result may have (SELECT rows, CONSTRUCT triples).
    pub max_result_rows: Option<u64>,
}

impl QueryLimits {
    /// No limit at all (usable in a `const`).
    pub const NONE: QueryLimits = QueryLimits {
        max_rows_held: None,
        max_fetch_bytes: None,
        timeout: None,
        max_result_rows: None,
    };

    /// No limit set at all?
    pub fn is_unlimited(&self) -> bool {
        *self == QueryLimits::default()
    }
}

/// Ticks between polls of the clock and the fetch counter.
const POLL_EVERY: u32 = 1024;

// ---- the clock ------------------------------------------------------------

/// The time source a deadline reads, in milliseconds: set by [`set_clock`].
static CLOCK: Mutex<Option<fn() -> f64>> = Mutex::new(None);

/// Give limits a clock: `now` returns milliseconds from any fixed origin and
/// never goes back. `wasm32-unknown-unknown` has no `std::time::Instant`, so the
/// browser build passes `performance.now`; everywhere else this is optional (a
/// test passes a fake one). `None` goes back to the default.
pub fn set_clock(now: Option<fn() -> f64>) {
    *CLOCK.lock().unwrap_or_else(|p| p.into_inner()) = now;
}

pub(crate) fn now_ms() -> Option<f64> {
    if let Some(f) = *CLOCK.lock().unwrap_or_else(|p| p.into_inner()) {
        return Some(f());
    }
    #[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
    {
        static ORIGIN: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
        Some(
            ORIGIN
                .get_or_init(std::time::Instant::now)
                .elapsed()
                .as_secs_f64()
                * 1000.0,
        )
    }
    #[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
    {
        None
    }
}

/// Can `limits` be enforced here? Only a `timeout` can say no: on
/// `wasm32-unknown-unknown` without a [`set_clock`] there is nothing to read.
pub fn supports(limits: &QueryLimits) -> Result<(), &'static str> {
    if limits.timeout.is_some() && now_ms().is_none() {
        return Err("a time limit needs a clock: call rete_core::guard::set_clock first");
    }
    Ok(())
}

// ---- the shared state -------------------------------------------------------

/// Slots for the rows each thread of one query holds: the thread that armed the
/// query (slot 0) and up to `SLOTS - 1` workers.
const SLOTS: usize = 64;

/// The state of one limited run. **Every field is an atomic or behind a lock**,
/// never a `Cell`: the state is reachable through [`LimitHandle`] by threads
/// other than the one that armed it (the workers of a fanned-out grouped query:
/// scoped threads natively, rayon's pool in the `threads` build of `rete-wasm`),
/// and a `Cell` there would be a data race. The thread-local that points at it is
/// only a lookup.
struct Shared {
    limits: QueryLimits,
    /// Stop by marking (wasm32) rather than by unwinding (native).
    cooperative: bool,
    /// The clock at the start (`None`: no clock, no deadline).
    started: Option<f64>,
    fetched: AtomicU64,
    /// The rows each thread of the query last said it holds (`rows_held`), by
    /// slot. A thread alone compares its own count with the limit; with workers
    /// the limit is on the sum, since the relations are held at the same time.
    held: [AtomicU64; SLOTS],
    /// Slots 1.. taken by workers (bit `i - 1`).
    claimed: AtomicU64,
    /// Workers inside the query now.
    workers: AtomicUsize,
    /// Set once, by the first budget to trip; read by every check.
    tripped: AtomicBool,
    /// What tripped it (written before `tripped`).
    cause: Mutex<Option<BudgetExceeded>>,
}

impl Shared {
    fn new(limits: QueryLimits, cooperative: bool) -> Self {
        Shared {
            started: limits.timeout.and(now_ms()),
            limits,
            cooperative,
            fetched: AtomicU64::new(0),
            held: std::array::from_fn(|_| AtomicU64::new(0)),
            claimed: AtomicU64::new(0),
            workers: AtomicUsize::new(0),
            tripped: AtomicBool::new(false),
            cause: Mutex::new(None),
        }
    }

    /// A slot for a worker (never 0); the last one is shared when all are taken.
    fn claim_slot(&self) -> usize {
        let mut cur = self.claimed.load(Ordering::Relaxed);
        loop {
            let free = (!cur).trailing_zeros() as usize;
            if free >= SLOTS - 2 {
                return SLOTS - 1;
            }
            match self.claimed.compare_exchange_weak(
                cur,
                cur | (1 << free),
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => return free + 1,
                Err(now) => cur = now,
            }
        }
    }

    fn release_slot(&self, slot: usize) {
        self.held[slot].store(0, Ordering::Relaxed);
        if slot < SLOTS - 1 {
            self.claimed.fetch_and(!(1 << (slot - 1)), Ordering::AcqRel);
        }
    }

    /// This thread holds `n` rows now; how many does the query hold?
    fn note_held(&self, slot: usize, n: u64) -> u64 {
        if slot == SLOTS - 1 {
            // Shared by several workers: keep the largest, never less than any.
            self.held[slot].fetch_max(n, Ordering::Relaxed);
        } else {
            self.held[slot].store(n, Ordering::Relaxed);
        }
        if self.workers.load(Ordering::Relaxed) == 0 {
            n
        } else {
            self.held
                .iter()
                .map(|h| h.load(Ordering::Relaxed))
                .fold(0, u64::saturating_add)
        }
    }

    fn is_tripped(&self) -> bool {
        self.tripped.load(Ordering::Acquire)
    }

    /// Remember the first cause; later ones are consequences.
    fn record(&self, e: BudgetExceeded) {
        let mut c = self.cause.lock().unwrap_or_else(|p| p.into_inner());
        if c.is_none() {
            *c = Some(e);
        }
        self.tripped.store(true, Ordering::Release);
    }

    fn error(&self) -> Option<BudgetExceeded> {
        if !self.is_tripped() {
            return None;
        }
        *self.cause.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// A budget ran out: unwind (native), or mark and let the caller bail.
    /// Never called with the thread-local borrowed.
    fn raise(&self, e: BudgetExceeded) {
        if self.cooperative || MARK_ONLY.with(Cell::get) {
            self.record(e);
        } else {
            std::panic::resume_unwind(Box::new(Tripped(e)));
        }
    }

    fn fetch_over(&self) -> Option<BudgetExceeded> {
        let limit = self.limits.max_fetch_bytes?;
        let fetched = self.fetched.load(Ordering::Relaxed);
        (fetched > limit).then_some(BudgetExceeded {
            budget: Budget::FetchedBytes,
            limit,
            reached: fetched,
        })
    }

    fn poll(&self) -> Option<BudgetExceeded> {
        if let Some(e) = self.fetch_over() {
            return Some(e);
        }
        let (t, start) = (self.limits.timeout?, self.started?);
        let elapsed = now_ms()? - start;
        let allowed = t.as_secs_f64() * 1000.0;
        (elapsed >= allowed).then(|| BudgetExceeded {
            budget: Budget::ElapsedMs,
            limit: t.as_millis() as u64,
            reached: (elapsed as u64).max(t.as_millis() as u64 + 1),
        })
    }
}

thread_local! {
    static LIMITS: RefCell<Option<Arc<Shared>>> = const { RefCell::new(None) };
    /// Units of work this thread has counted since its query began: the clock and
    /// the fetch counter are polled every [`POLL_EVERY`] of them. Per thread, so
    /// that the workers of one query do not queue on one counter per row.
    static TICKS: Cell<u32> = const { Cell::new(0) };
    /// This thread works for a query another thread armed (a worker entered a
    /// [`LimitHandle`]): a budget that runs out here is marked, never unwound,
    /// since an unwind would cross a thread boundary and replace its payload.
    static MARK_ONLY: Cell<bool> = const { Cell::new(false) };
    /// Which of the query's slots of held rows this thread writes (0: the
    /// thread that armed the query).
    static SLOT: Cell<usize> = const { Cell::new(0) };
    /// A test's choice of how to stop, over the target's default.
    static FORCE: Cell<Option<bool>> = const { Cell::new(None) };
}

/// The unwind payload of a query stopped by a [`QueryLimits`] budget.
struct Tripped(BudgetExceeded);

/// Stop by marking, not unwinding? Always on `wasm32`; natively when a test
/// asked ([`cooperative_scope`]) or the environment did
/// (`RETE_LIMITS_COOPERATIVE`, which runs a whole test suite the way the browser
/// build stops).
fn cooperative_default() -> bool {
    if cfg!(target_arch = "wasm32") {
        return true;
    }
    if let Some(on) = FORCE.with(Cell::get) {
        return on;
    }
    static ENV: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENV.get_or_init(|| {
        std::env::var_os("RETE_LIMITS_COOPERATIVE").is_some_and(|v| !v.is_empty() && v != "0")
    })
}

/// Run `f` with limited queries on this thread stopping cooperatively (`true`,
/// as `wasm32` does) or by unwinding (`false`, the native default): the way to
/// test the browser build's way of stopping on a native target. A `wasm32`
/// build always stops cooperatively and ignores this.
pub fn cooperative_scope<T>(on: bool, f: impl FnOnce() -> T) -> T {
    struct Back(Option<bool>);
    impl Drop for Back {
        fn drop(&mut self) {
            FORCE.with(|c| c.set(self.0));
        }
    }
    let _back = Back(FORCE.with(|c| c.replace(Some(on))));
    f()
}

/// Run `f` on the limits armed on this thread, if any. The thread-local is only
/// borrowed for the call.
#[inline]
fn with_state<R>(f: impl FnOnce(&Arc<Shared>) -> R) -> Option<R> {
    LIMITS.with(|l| l.try_borrow().ok()?.as_ref().map(f))
}

/// Counts one unit of work (the evaluator's per-row [`check`]) and, every 1024
/// ticks, polls the clock and the fetch counter. The first tick
/// polls, so a zero timeout stops at once. Returns whether the query is stopped.
fn tick() -> bool {
    let (stopped, hit) = with_state(|s| {
        let t = TICKS.with(|c| c.replace(c.get().wrapping_add(1)));
        let hit = if t.is_multiple_of(POLL_EVERY) {
            s.poll().map(|e| (s.clone(), e))
        } else {
            None
        };
        (s.is_tripped(), hit)
    })
    .unwrap_or((false, None));
    match hit {
        Some((s, e)) => {
            s.raise(e);
            s.is_tripped()
        }
        None => stopped,
    }
}

/// Is this thread's query stopped? Only ever true when it stops by marking: an
/// unwinding query never gets to ask. A reader calls it before it sends a request,
/// so that a stopped query fetches nothing more.
#[inline]
pub fn stopped() -> bool {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return false;
    }
    with_state(|s| s.is_tripped()).unwrap_or(false)
}

/// Why this thread's query stopped, once it has (marking mode only).
pub fn tripped() -> Option<BudgetExceeded> {
    with_state(|s| s.error()).flatten()
}

/// [`tripped`] as a `Result`, for the code that returns one.
pub(crate) fn live() -> Result<(), BudgetExceeded> {
    match tripped() {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

/// Poll the clock and the fetch counter now, rather than every 1024
/// ticks: for a caller whose unit of work is a whole batch (a
/// chunk of edges, a request), where a tick per batch would poll far too rarely.
/// Returns whether the query is stopped.
pub fn poll() -> bool {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return false;
    }
    let (stopped, hit) =
        with_state(|s| (s.is_tripped(), s.poll().map(|e| (s.clone(), e)))).unwrap_or((false, None));
    match hit {
        Some((s, e)) => {
            s.raise(e);
            s.is_tripped()
        }
        None => stopped,
    }
}

/// [`rows_held`] for a function that returns a `Result`: `Err` once stopped.
pub(crate) fn rows_held_r(n: usize) -> Result<(), BudgetExceeded> {
    if rows_held(n) {
        live()
    } else {
        Ok(())
    }
}

/// [`poll`] for a function that returns a `Result`.
pub(crate) fn poll_r() -> Result<(), BudgetExceeded> {
    if poll() {
        live()
    } else {
        Ok(())
    }
}

/// Bytes just fetched by a range reader. Counted, and when the limit is
/// crossed *marked* on a cooperative query (so the reader's next request is
/// refused, see [`stopped`]); an unwinding query is stopped at the next
/// [`check`] or [`rows_held`], never here (the reader may hold a lock).
#[inline]
pub fn fetched(bytes: u64) {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return;
    }
    with_state(|s| {
        let total = s
            .fetched
            .fetch_add(bytes, Ordering::Relaxed)
            .saturating_add(bytes);
        if s.cooperative || MARK_ONLY.with(Cell::get) {
            if let Some(limit) = s.limits.max_fetch_bytes {
                if total > limit {
                    s.record(BudgetExceeded {
                        budget: Budget::FetchedBytes,
                        limit,
                        reached: total,
                    });
                }
            }
        }
    });
}

/// Bytes counted so far against the limits armed on this thread (a nested run
/// adds its own when it ends); 0 when none is armed.
pub(crate) fn fetched_total() -> u64 {
    with_state(|s| s.fetched.load(Ordering::Relaxed)).unwrap_or(0)
}

/// An intermediate relation now holds `n` rows: stop the query when that is past
/// its row limit. Call it per batch (a power-of-two stride of a build loop, or
/// once after a collect), not per row. Also counts as a tick. Returns whether the
/// query is stopped: a loop that builds rows must end when it is.
#[inline]
#[must_use = "a loop that builds rows must end when this is true"]
pub fn rows_held(n: usize) -> bool {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return false;
    }
    rows_held_armed(n as u64)
}

#[cold]
fn rows_held_armed(n: u64) -> bool {
    let over = with_state(|s| {
        let limit = s.limits.max_rows_held?;
        // The threads of a query hold their relations at the same time: the
        // limit is on the sum of what each last said it holds.
        let held = s.note_held(SLOT.with(Cell::get), n);
        (held > limit).then(|| {
            (
                s.clone(),
                BudgetExceeded {
                    budget: Budget::IntermediateRows,
                    limit,
                    reached: held,
                },
            )
        })
    })
    .flatten();
    if let Some((s, e)) = over {
        s.raise(e);
        return s.is_tripped();
    }
    tick()
}

/// `it.collect()` that counts its rows against the row limit as it goes, so a
/// runaway build stops at the limit rather than after it has been collected.
/// A stopped query stops pulling.
pub fn collect_held<T>(it: impl Iterator<Item = T>) -> Vec<T> {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return it.collect();
    }
    let mut out = Vec::new();
    for x in it {
        out.push(x);
        if out.len().is_multiple_of(1024) && rows_held(out.len()) {
            return out;
        }
    }
    let _ = rows_held(out.len());
    out
}

/// Called wherever the evaluator takes a tile or builds a scanned row: unwinds
/// with [`OverBudget`] when this thread's memory guard has tripped, counts a
/// tick against the query limits, and returns whether the query is **stopped**
/// (only a cooperative one is: see [`QueryLimits`]). A scan answers nothing and a
/// build loop ends when it is.
#[inline]
#[must_use = "a scan or a build loop must end when this is true"]
pub fn check() -> bool {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return false;
    }
    check_armed()
}

fn check_armed() -> bool {
    let tripped = ARMED.with(|a| {
        a.try_borrow()
            .ok()
            .and_then(|g| g.as_ref().map(|f| f.load(Ordering::Relaxed)))
            .unwrap_or(false)
    });
    if tripped {
        std::panic::resume_unwind(Box::new(OverBudget));
    }
    tick()
}

/// Check the result size against `max_result_rows`.
pub(crate) fn result_rows(n: usize) -> Result<(), BudgetExceeded> {
    let limit = with_state(|s| s.limits.max_result_rows).flatten();
    match limit {
        Some(limit) if n as u64 > limit => Err(BudgetExceeded {
            budget: Budget::ResultRows,
            limit,
            reached: n as u64,
        }),
        _ => Ok(()),
    }
}

/// A handle on the limits armed on a thread, to put the same limits on another
/// thread that works for the same query ([`LimitHandle::enter`]). A grouped query
/// that fans out (`sparql::par_agg`) gives one to each worker, on scoped threads
/// natively and on rayon's pool in the `threads` build of the browser engine:
///
/// * fetches count against the one budget (the counter is shared);
/// * rows held count as the **sum** over the threads, each thread's last
///   [`rows_held`] being its own slot, so two workers that each hold a relation
///   of 3 million rows trip a 5 million limit, which they should: both are in
///   memory at once. The sum is of what each thread last said, so a relation that
///   was dropped without a smaller count after it still weighs, which can only
///   stop a query that was close to its limit anyway;
/// * ticks (the clock's polls) are counted per thread;
/// * a budget that runs out on a worker is **marked, never unwound**, even in a
///   query that unwinds on its own thread: the mark stops every thread's scans and
///   loops, and the thread that armed the query reports it.
#[derive(Clone)]
pub struct LimitHandle(Arc<Shared>);

/// The limits armed on the calling thread, if any.
pub fn current() -> Option<LimitHandle> {
    with_state(|s| LimitHandle(s.clone()))
}

/// While it lives, the thread that entered it is limited by the handle's query.
pub struct LimitScope {
    prev: Option<Arc<Shared>>,
    mine: Arc<Shared>,
    slot: usize,
    prev_slot: usize,
    prev_mark: bool,
    prev_ticks: u32,
}

impl LimitHandle {
    /// Arm the calling thread with this query's limits.
    pub fn enter(&self) -> LimitScope {
        let prev = LIMITS.with(|l| l.borrow_mut().replace(self.0.clone()));
        ARMED_GUARDS.fetch_add(1, Ordering::Relaxed);
        self.0.workers.fetch_add(1, Ordering::Relaxed);
        let slot = self.0.claim_slot();
        LimitScope {
            prev,
            mine: self.0.clone(),
            slot,
            prev_slot: SLOT.with(|c| c.replace(slot)),
            prev_mark: MARK_ONLY.with(|c| c.replace(true)),
            prev_ticks: TICKS.with(|c| c.replace(0)),
        }
    }

    /// Has the query been stopped?
    pub fn stopped(&self) -> bool {
        self.0.is_tripped()
    }
}

impl Drop for LimitScope {
    fn drop(&mut self) {
        self.mine.release_slot(self.slot);
        self.mine.workers.fetch_sub(1, Ordering::Relaxed);
        SLOT.with(|c| c.set(self.prev_slot));
        MARK_ONLY.with(|c| c.set(self.prev_mark));
        TICKS.with(|c| c.set(self.prev_ticks));
        ARMED_GUARDS.fetch_sub(1, Ordering::Relaxed);
        LIMITS.with(|l| {
            if let Ok(mut l) = l.try_borrow_mut() {
                *l = self.prev.take();
            }
        });
    }
}

/// Run `f` under `limits` on this thread: `Err` when a budget stopped it, any
/// other panic carried on. With no limit set this is just `f()`. A cooperative
/// run (always on `wasm32`) lets `f` finish what it can without doing more work
/// and reports the budget in place of whatever it returned.
pub(crate) fn with_limits<T>(
    limits: QueryLimits,
    f: impl FnOnce() -> T,
) -> Result<T, BudgetExceeded> {
    if limits.is_unlimited() {
        return Ok(f());
    }
    struct Restore {
        prev: Option<Arc<Shared>>,
        mine: Arc<Shared>,
    }
    impl Drop for Restore {
        fn drop(&mut self) {
            ARMED_GUARDS.fetch_sub(1, Ordering::Relaxed);
            LIMITS.with(|l| {
                if let Ok(mut l) = l.try_borrow_mut() {
                    // What a nested run fetched was fetched inside the outer one.
                    if let Some(p) = &self.prev {
                        p.fetched.fetch_add(
                            self.mine.fetched.load(Ordering::Relaxed),
                            Ordering::Relaxed,
                        );
                    }
                    *l = self.prev.take();
                }
            });
        }
    }
    // A run nested in one that is already stopped (a `SERVICE` block of a stopped
    // query) has nothing to do: it would only read more.
    if let Some(e) = tripped() {
        return Err(e);
    }
    let state = Arc::new(Shared::new(limits, cooperative_default()));
    let prev = LIMITS.with(|l| l.borrow_mut().replace(state.clone()));
    ARMED_GUARDS.fetch_add(1, Ordering::Relaxed);
    TICKS.with(|c| c.set(0));
    let _restore = Restore {
        prev,
        mine: state.clone(),
    };
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(v) => match state.error().or_else(|| state.fetch_over()) {
            // A marked budget, or a last batch of bytes that crossed the limit
            // after the final check: the answer is not returned.
            Some(e) => Err(e),
            None => Ok(v),
        },
        Err(payload) => match payload.downcast::<Tripped>() {
            Ok(t) => Err(t.0),
            Err(other) => std::panic::resume_unwind(other),
        },
    }
}
#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests {
    use super::*;

    fn always_big() -> Option<u64> {
        Some(u64::MAX)
    }
    fn always_small() -> Option<u64> {
        Some(1)
    }

    #[test]
    fn an_unarmed_thread_never_unwinds() {
        assert!(!check());
    }

    #[test]
    fn a_crossed_ceiling_stops_the_next_check() {
        let g = QueryGuard::start(1 << 20, always_big);
        let r = run_guarded(|| loop {
            let _ = check();
            std::thread::sleep(std::time::Duration::from_millis(1));
        });
        assert_eq!(r, Err(OverBudget));
        assert!(g.tripped());
    }

    #[test]
    fn a_ceiling_never_crossed_lets_the_run_finish() {
        let g = QueryGuard::start(1 << 20, always_small);
        let r = run_guarded(|| {
            for _ in 0..100 {
                let _ = check();
            }
            7
        });
        assert_eq!(r, Ok(7));
        assert!(!g.tripped());
    }

    #[test]
    fn dropping_the_guard_disarms_the_thread() {
        {
            let g = QueryGuard::start(1, always_big);
            g.trip();
        }
        assert!(!check());
    }

    #[test]
    fn other_panics_pass_through() {
        let r = std::panic::catch_unwind(|| {
            let _ = run_guarded(|| std::panic::resume_unwind(Box::new("boom")));
        });
        assert!(r.is_err());
    }
}

#[cfg(all(test, not(target_arch = "wasm32")))]
mod limit_tests {
    use super::*;

    fn limits(fetch: u64) -> QueryLimits {
        QueryLimits {
            max_fetch_bytes: Some(fetch),
            ..QueryLimits::NONE
        }
    }

    /// The state of a limited run is atomics behind an `Arc`, so a worker thread
    /// that enters the handle counts against the same budget, and what it trips
    /// stops the thread that owns the query.
    #[test]
    fn a_worker_that_enters_the_handle_shares_the_budget() {
        let r = cooperative_scope(true, || {
            with_limits(limits(1_000), || {
                let handle = current().expect("armed");
                std::thread::scope(|s| {
                    s.spawn(|| {
                        let _in = handle.enter();
                        fetched(600);
                        assert!(!stopped());
                        fetched(600);
                        assert!(stopped());
                    });
                });
                assert!(stopped());
                assert!(handle.stopped());
                // The owner sees the workers' bytes too.
                assert_eq!(fetched_total(), 1_200);
                7
            })
        });
        let e = r.unwrap_err();
        assert_eq!(
            (e.budget, e.limit, e.reached),
            (Budget::FetchedBytes, 1_000, 1_200)
        );
        assert!(!stopped(), "nothing is left armed on this thread");
    }

    #[test]
    fn a_marked_query_is_reported_in_place_of_its_answer() {
        for cooperative in [false, true] {
            let r = cooperative_scope(cooperative, || {
                with_limits(
                    QueryLimits {
                        max_rows_held: Some(10),
                        ..QueryLimits::NONE
                    },
                    || {
                        // A build loop that ends when it is told to.
                        let mut built = 0;
                        for i in 0..1_000_000usize {
                            built = i;
                            if rows_held(i) {
                                break;
                            }
                        }
                        built
                    },
                )
            });
            assert_eq!(
                r.unwrap_err().budget,
                Budget::IntermediateRows,
                "{cooperative}"
            );
        }
    }

    /// Rows held count as the sum over the threads of one query, and a worker that
    /// finishes takes its share back.
    #[test]
    fn workers_rows_held_add_up() {
        for cooperative in [false, true] {
            let r = cooperative_scope(cooperative, || {
                with_limits(
                    QueryLimits {
                        max_rows_held: Some(100),
                        ..QueryLimits::NONE
                    },
                    || {
                        let handle = current().expect("armed");
                        // Alone, 60 is under 100.
                        assert!(!rows_held(60));
                        std::thread::scope(|s| {
                            s.spawn(|| {
                                let _in = handle.enter();
                                // 60 here and 60 on the owner: 120 > 100.
                                assert!(rows_held(60));
                            });
                        });
                        assert!(stopped());
                    },
                )
            });
            let e = r.unwrap_err();
            assert_eq!(
                (e.budget, e.limit, e.reached),
                (Budget::IntermediateRows, 100, 120),
                "{cooperative}"
            );
        }
        // Workers that are done are not counted against the next relation.
        let ok = with_limits(
            QueryLimits {
                max_rows_held: Some(100),
                ..QueryLimits::NONE
            },
            || {
                let handle = current().expect("armed");
                std::thread::scope(|s| {
                    s.spawn(|| {
                        let _in = handle.enter();
                        assert!(!rows_held(90));
                    });
                });
                assert!(!rows_held(10));
            },
        );
        assert!(ok.is_ok());
    }

    /// A worker of an unwinding query does not unwind: it marks, so the panic never
    /// has to cross a thread boundary, and the owner reports the budget.
    #[test]
    fn a_worker_of_an_unwinding_query_marks_instead() {
        let r = cooperative_scope(false, || {
            with_limits(limits(10), || {
                let handle = current().expect("armed");
                let worker = std::thread::scope(|s| {
                    s.spawn(|| {
                        let _in = handle.enter();
                        fetched(50);
                        // Would unwind with a private payload if it did not mark.
                        let stopped_now = poll();
                        (stopped_now, stopped())
                    })
                    .join()
                });
                assert_eq!(worker.expect("the worker did not unwind"), (true, true));
                assert!(stopped(), "the owner sees the worker's budget");
            })
        });
        assert_eq!(r.unwrap_err().budget, Budget::FetchedBytes);
    }

    #[test]
    fn a_run_nested_in_a_stopped_one_does_nothing() {
        cooperative_scope(true, || {
            let _ = with_limits(limits(0), || {
                fetched(1);
                assert!(stopped());
                let inner = with_limits(limits(1 << 30), || panic!("must not run"));
                assert_eq!(inner.unwrap_err().budget, Budget::FetchedBytes);
            });
        });
    }

    #[test]
    fn a_time_limit_reads_the_clock_it_was_given() {
        static NOW: AtomicU64 = AtomicU64::new(0);
        fn clock() -> f64 {
            NOW.fetch_add(40, Ordering::SeqCst) as f64
        }
        set_clock(Some(clock));
        let r = cooperative_scope(true, || {
            with_limits(
                QueryLimits {
                    timeout: Some(std::time::Duration::from_millis(100)),
                    ..QueryLimits::NONE
                },
                || {
                    let mut ticks = 0u32;
                    while !poll() {
                        ticks += 1;
                    }
                    ticks
                },
            )
        });
        set_clock(None);
        let e = r.unwrap_err();
        assert_eq!((e.budget, e.limit), (Budget::ElapsedMs, 100));
        assert!(e.reached > 100);
    }
}
