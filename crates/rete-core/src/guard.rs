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

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;

/// The unwind payload of a query stopped by a [`QueryGuard`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverBudget;

/// How many guards are armed, on any thread: while it is zero (every query
/// that is not a budgeted cost measurement) [`check`] is one relaxed load.
static ARMED_GUARDS: AtomicUsize = AtomicUsize::new(0);

thread_local! {
    static ARMED: RefCell<Option<Arc<AtomicBool>>> = const { RefCell::new(None) };
}

/// Called wherever the evaluator takes a tile or builds a scanned row: unwinds with [`OverBudget`]
/// when this thread's guard has tripped. One thread-local read, and one atomic
/// load when armed.
#[inline]
pub fn check() {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return;
    }
    let tripped = ARMED.with(|a| {
        a.try_borrow()
            .ok()
            .and_then(|g| g.as_ref().map(|f| f.load(Ordering::Relaxed)))
            .unwrap_or(false)
    });
    if tripped {
        std::panic::resume_unwind(Box::new(OverBudget));
    }
    tick();
}

/// Is a guard armed on the calling thread? A guard stops the thread that
/// armed it and no other, so a query it watches must not move its work to
/// other threads.
#[cfg_attr(not(feature = "parallel"), allow(dead_code))]
pub(crate) fn armed_here() -> bool {
    ARMED_GUARDS.load(Ordering::Relaxed) != 0
        && (ARMED.with(|a| a.try_borrow().map(|g| g.is_some()).unwrap_or(true))
            || LIMITS.with(|l| l.try_borrow().map(|g| g.is_some()).unwrap_or(true)))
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

/// Limits for one query. Every field defaults to `None` (no limit), which is
/// the engine's behaviour without limits. Checked at operator boundaries and
/// every few thousand rows, never per row; an exceeded one stops the query with
/// [`BudgetExceeded`] (as [`crate::SparqlError::Budget`]).
///
/// Limits stop the query by unwinding, so they need a target that unwinds: on
/// `wasm32` (built with `panic = abort`) a query with any limit set is refused
/// with [`crate::SparqlError::Unsupported`] instead of being run unprotected.
/// A limited query runs on the calling thread only (grouped queries do not
/// fan out to worker threads).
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

struct LimitState {
    limits: QueryLimits,
    #[cfg(not(target_arch = "wasm32"))]
    started: std::time::Instant,
    fetched: u64,
    ticks: u32,
}

thread_local! {
    static LIMITS: RefCell<Option<LimitState>> = const { RefCell::new(None) };
}

/// The unwind payload of a query stopped by a [`QueryLimits`] budget.
struct Tripped(BudgetExceeded);

fn trip(e: BudgetExceeded) -> ! {
    std::panic::resume_unwind(Box::new(Tripped(e)))
}

impl LimitState {
    fn poll(&self) -> Option<BudgetExceeded> {
        if let Some(limit) = self.limits.max_fetch_bytes {
            if self.fetched > limit {
                return Some(BudgetExceeded {
                    budget: Budget::FetchedBytes,
                    limit,
                    reached: self.fetched,
                });
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(t) = self.limits.timeout {
            let elapsed = self.started.elapsed();
            if elapsed >= t {
                return Some(BudgetExceeded {
                    budget: Budget::ElapsedMs,
                    limit: t.as_millis() as u64,
                    reached: (elapsed.as_millis() as u64).max(t.as_millis() as u64 + 1),
                });
            }
        }
        None
    }
}

/// Counts one unit of work (the evaluator's per-row [`check`]) and, every
/// [`POLL_EVERY`] ticks, polls the clock and the fetch counter. The first tick
/// polls, so a zero timeout stops at once.
fn tick() {
    let hit = LIMITS.with(|l| {
        let mut l = l.try_borrow_mut().ok()?;
        let s = l.as_mut()?;
        let t = s.ticks;
        s.ticks = t.wrapping_add(1);
        if t.is_multiple_of(POLL_EVERY) {
            s.poll()
        } else {
            None
        }
    });
    if let Some(e) = hit {
        trip(e);
    }
}

/// Poll the clock and the fetch counter now, rather than every
/// [`POLL_EVERY`] ticks: for a caller whose unit of work is a whole batch (a
/// chunk of edges), where a tick per batch would poll far too rarely.
pub(crate) fn poll_now() {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return;
    }
    let hit = LIMITS.with(|l| l.try_borrow().ok()?.as_ref()?.poll());
    if let Some(e) = hit {
        trip(e);
    }
}

/// Bytes just fetched by a range reader. Only counted; the limit is checked at
/// the next [`check`] or [`rows_held`], never here (the reader may hold a lock).
#[inline]
pub fn fetched(bytes: u64) {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return;
    }
    LIMITS.with(|l| {
        if let Ok(mut l) = l.try_borrow_mut() {
            if let Some(s) = l.as_mut() {
                s.fetched = s.fetched.saturating_add(bytes);
            }
        }
    });
}

/// Bytes counted so far against the limits armed on this thread (a nested run
/// adds its own when it ends); 0 when none is armed.
pub(crate) fn fetched_total() -> u64 {
    LIMITS.with(|l| {
        l.try_borrow()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.fetched))
            .unwrap_or(0)
    })
}

/// An intermediate relation now holds `n` rows: stop the query when that is past
/// its row limit. Call it per batch (a power-of-two stride of a build loop, or
/// once after a collect), not per row. Also counts as a tick.
#[inline]
pub fn rows_held(n: usize) {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return;
    }
    rows_held_armed(n as u64);
}

#[cold]
fn rows_held_armed(n: u64) {
    let over = LIMITS.with(|l| {
        let l = l.try_borrow().ok()?;
        let limit = l.as_ref()?.limits.max_rows_held?;
        (n > limit).then_some(BudgetExceeded {
            budget: Budget::IntermediateRows,
            limit,
            reached: n,
        })
    });
    if let Some(e) = over {
        trip(e);
    }
    tick();
}

/// `it.collect()` that counts its rows against the row limit as it goes, so a
/// runaway build stops at the limit rather than after it has been collected.
pub fn collect_held<T>(it: impl Iterator<Item = T>) -> Vec<T> {
    if ARMED_GUARDS.load(Ordering::Relaxed) == 0 {
        return it.collect();
    }
    let mut out = Vec::new();
    for x in it {
        out.push(x);
        if out.len().is_multiple_of(1024) {
            rows_held(out.len());
        }
    }
    rows_held(out.len());
    out
}

/// Check the result size against `max_result_rows`.
pub(crate) fn result_rows(n: usize) -> Result<(), BudgetExceeded> {
    let limit = LIMITS.with(|l| l.try_borrow().ok()?.as_ref()?.limits.max_result_rows);
    match limit {
        Some(limit) if n as u64 > limit => Err(BudgetExceeded {
            budget: Budget::ResultRows,
            limit,
            reached: n as u64,
        }),
        _ => Ok(()),
    }
}

/// Run `f` under `limits` on this thread: `Err` when a budget stopped it, any
/// other panic carried on. With no limit set this is just `f()`. On `wasm32`
/// the limits cannot be enforced (no unwinding) and the caller must not pass any.
pub(crate) fn with_limits<T>(
    limits: QueryLimits,
    f: impl FnOnce() -> T,
) -> Result<T, BudgetExceeded> {
    if limits.is_unlimited() {
        return Ok(f());
    }
    struct Restore(Option<LimitState>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ARMED_GUARDS.fetch_sub(1, Ordering::Relaxed);
            LIMITS.with(|l| {
                if let Ok(mut l) = l.try_borrow_mut() {
                    // What a nested run fetched was fetched inside the outer one.
                    let inner = l.take();
                    let mut prev = self.0.take();
                    if let (Some(p), Some(i)) = (prev.as_mut(), inner) {
                        p.fetched = p.fetched.saturating_add(i.fetched);
                    }
                    *l = prev;
                }
            });
        }
    }
    let state = LimitState {
        limits,
        #[cfg(not(target_arch = "wasm32"))]
        started: std::time::Instant::now(),
        fetched: 0,
        ticks: 0,
    };
    let prev = LIMITS.with(|l| l.borrow_mut().replace(state));
    ARMED_GUARDS.fetch_add(1, Ordering::Relaxed);
    let _restore = Restore(prev);
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(v) => Ok(v),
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
        check();
    }

    #[test]
    fn a_crossed_ceiling_stops_the_next_check() {
        let g = QueryGuard::start(1 << 20, always_big);
        let r = run_guarded(|| loop {
            check();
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
                check();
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
        check();
    }

    #[test]
    fn other_panics_pass_through() {
        let r = std::panic::catch_unwind(|| {
            let _ = run_guarded(|| std::panic::resume_unwind(Box::new("boom")));
        });
        assert!(r.is_err());
    }
}
