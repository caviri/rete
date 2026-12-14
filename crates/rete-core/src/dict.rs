//! Front-coded, restart-indexed dictionary sections (SPEC.md §5.1).
//!
//! A section holds the UTF-8 terms of one kind (shared / subjects / objects /
//! predicates / graphs), sorted and assigned dense 1-based IDs. Terms are stored
//! in runs of `R`; each run starts with a full term and front-codes the rest.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;

use crate::chunk_cache::{CacheEntry, ChunkCache};
use crate::term_order::{GroupCounts, TermOrder};
use crate::varint::{read_uvarint, write_uvarint};

/// Default restart interval: a full term every `R` entries.
pub const DEFAULT_RESTART_INTERVAL: u32 = 16;

/// Reserved ID meaning "no such term".
pub const ABSENT: u32 = 0;

/// How many not-yet-resident chunks a windowed resolution
/// ([`ChunkedSection::decode_and_walk`]) faults concurrently in one group. It
/// bounds the transient set of decoded bodies held at once (this many `Arc`s,
/// each ≤ one chunk), so the parallel decode's memory is a small constant on top
/// of the `--memory-budget-mb` cache, independent of the window size or budget.
/// Also the group size, so a larger value means fewer (larger) parallel
/// dispatches — amortizing the per-dispatch cost on the tight-budget path where
/// real decoding happens.
#[cfg(all(feature = "parallel", not(target_arch = "wasm32")))]
const PAR_DECODE_FANOUT: usize = 32;

/// A small, dedicated rayon pool for parallel chunk decode. Separate from (and
/// smaller than) the global pool so the number of decode worker threads — and
/// thus their allocator arenas, the dominant driver of the resident-set bump
/// under parallel decode — is a small constant, not the machine's full core
/// count. Decode is memory-bandwidth/CPU bound and a handful of threads saturate
/// it, so this bounds peak RSS without materially costing throughput. Built once.
#[cfg(all(feature = "parallel", not(target_arch = "wasm32")))]
fn decode_pool() -> &'static rayon::ThreadPool {
    use std::sync::OnceLock;
    static POOL: OnceLock<rayon::ThreadPool> = OnceLock::new();
    POOL.get_or_init(|| {
        let n = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4)
            .clamp(1, 8);
        rayon::ThreadPoolBuilder::new()
            .num_threads(n)
            .thread_name(|i| format!("rete-decode-{i}"))
            .build()
            .expect("build dedicated chunk-decode thread pool")
    })
}

#[derive(Debug, thiserror::Error)]
pub enum DictError {
    #[error("malformed dictionary section: {0}")]
    Malformed(&'static str),
}

/// Build a dictionary section from terms (any order; sorted + deduped here).
#[derive(Default)]
pub struct DictSectionBuilder {
    terms: Vec<String>,
    restart_interval: u32,
    order: TermOrder,
}

/// Terms per restart run, overridable via `RETE_DICT_RESTART_INTERVAL`.
///
/// The interval sets random-access granularity as well as front-coding gain:
/// chunks are cut on whole-run boundaries, so with very large literals (e.g.
/// base64-embedded images) a single run dwarfs the 64 KiB chunk budget and one
/// term lookup drags in ~`r` terms' worth of bytes. Setting `1` makes every term
/// its own restart — direct seek, larger restart table, no front-coding (which
/// is worthless for base64 anyway, since such terms share no prefix).
pub fn env_restart_interval() -> u32 {
    static R: std::sync::OnceLock<u32> = std::sync::OnceLock::new();
    *R.get_or_init(|| {
        std::env::var("RETE_DICT_RESTART_INTERVAL")
            .ok()
            .and_then(|v| v.parse::<u32>().ok())
            .filter(|&v| v >= 1)
            .unwrap_or(DEFAULT_RESTART_INTERVAL)
    })
}

impl DictSectionBuilder {
    pub fn new() -> Self {
        Self {
            terms: Vec::new(),
            restart_interval: env_restart_interval(),
            order: TermOrder::Bytewise,
        }
    }

    /// Sort the terms in `order` (default: [`TermOrder::Bytewise`]).
    pub fn with_order(mut self, order: TermOrder) -> Self {
        self.order = order;
        self
    }

    pub fn with_restart_interval(mut self, r: u32) -> Self {
        assert!(r >= 1, "restart interval must be >= 1");
        self.restart_interval = r;
        self
    }

    pub fn push(&mut self, term: impl Into<String>) {
        self.terms.push(term.into());
    }

    /// Serialize to bytes. Terms are sorted and deduped; the resulting IDs are
    /// `1..=n` in sorted order.
    pub fn build(mut self) -> Vec<u8> {
        let order = self.order;
        self.terms
            .sort_unstable_by(|a, b| order.cmp(a.as_bytes(), b.as_bytes()));
        self.terms.dedup();
        let r = self.restart_interval as usize;
        let n = self.terms.len();
        let num_restarts = n.div_ceil(r);

        // Encode body and capture each run's starting offset (relative to body).
        let mut body = Vec::new();
        let mut restart_offsets = Vec::with_capacity(num_restarts);
        let mut prev = "";
        for (i, term) in self.terms.iter().enumerate() {
            if i % r == 0 {
                restart_offsets.push(body.len() as u64);
                // restart entry: shared = 0, full term
                write_uvarint(&mut body, 0);
                write_uvarint(&mut body, term.len() as u64);
                body.extend_from_slice(term.as_bytes());
            } else {
                let shared = common_prefix_len(prev, term);
                let suffix = &term.as_bytes()[shared..];
                write_uvarint(&mut body, shared as u64);
                write_uvarint(&mut body, suffix.len() as u64);
                body.extend_from_slice(suffix);
            }
            prev = term;
        }

        // header || restart-offset table || body
        let mut out = Vec::new();
        write_uvarint(&mut out, n as u64);
        write_uvarint(&mut out, self.restart_interval as u64);
        write_uvarint(&mut out, num_restarts as u64);
        for off in &restart_offsets {
            write_uvarint(&mut out, *off);
        }
        out.extend_from_slice(&body);
        out
    }
}

/// Parsed section metadata (the restart table) — cache this once and reuse it
/// across lookups instead of re-parsing the section header every time.
#[derive(Debug, Clone)]
pub struct SectionMeta {
    pub term_count: u32,
    pub restart_interval: u32,
    /// Absolute offsets into the section bytes for each run start.
    ///
    /// `u64`, not `usize`: a section may exceed 4 GiB and wasm32 is a 32-bit
    /// target, so a `usize` offset silently truncates there (see #70). A
    /// dictionary carrying embedded media is exactly this case — WikiArt's is
    /// 23.4 GB.
    pub restart_offsets: Vec<u64>,
}

/// Parse only the header/restart table of a section.
pub fn parse_meta(bytes: &[u8]) -> Result<SectionMeta, DictError> {
    let mut pos = 0;
    let take = |pos: &mut usize| -> Result<u64, DictError> {
        let (v, n) =
            read_uvarint(&bytes[*pos..]).ok_or(DictError::Malformed("truncated header"))?;
        *pos += n;
        Ok(v)
    };
    // Checked, not `as`: a term count or interval past u32, or a restart count
    // past this target's usize (wasm32), is corrupt — truncating it made a
    // damaged header read as a smaller, plausible one.
    let term_count = u32::try_from(take(&mut pos)?)
        .map_err(|_| DictError::Malformed("term count out of range"))?;
    let restart_interval = u32::try_from(take(&mut pos)?)
        .map_err(|_| DictError::Malformed("restart interval out of range"))?;
    let num_restarts = usize::try_from(take(&mut pos)?)
        .map_err(|_| DictError::Malformed("restart count out of range"))?;
    if restart_interval == 0 {
        return Err(DictError::Malformed("zero restart interval"));
    }
    // `num_restarts` is untrusted; each restart is ≥1 byte, so cap the
    // pre-allocation at the buffer length to avoid an OOM on a bogus count.
    let mut rel = Vec::with_capacity(num_restarts.min(bytes.len()));
    for _ in 0..num_restarts {
        rel.push(take(&mut pos)?);
    }
    let body_start = pos as u64;
    let restart_offsets = rel
        .into_iter()
        .map(|o| body_start.checked_add(o))
        .collect::<Option<Vec<u64>>>()
        .ok_or(DictError::Malformed("restart offset out of range"))?;
    Ok(SectionMeta {
        term_count,
        restart_interval,
        restart_offsets,
    })
}

/// Decode the front-coded entry at `pos` *into* `buf`: truncate `buf` to the
/// entry's shared-prefix length and append its suffix bytes. For a restart
/// entry the stored shared length is 0, so the same decode works for both
/// entry kinds. Returns the next entry's position; `None` on malformed bytes
/// (including a shared length longer than the previous term). Allocation-free
/// after `buf`'s first growth — this is the hot path of every term resolution.
#[inline]
fn entry_into(bytes: &[u8], pos: usize, buf: &mut Vec<u8>) -> Option<usize> {
    let (shared, n1) = read_uvarint(bytes.get(pos..)?)?;
    let p = pos + n1;
    let (suf, n2) = read_uvarint(bytes.get(p..)?)?;
    let start = p + n2;
    let end = start
        .checked_add(suf as usize)
        .filter(|&e| e <= bytes.len())?;
    if shared as usize > buf.len() {
        return None;
    }
    buf.truncate(shared as usize);
    buf.extend_from_slice(&bytes[start..end]);
    Some(end)
}

/// Decode a run's restart (full-term) entry at `off` into `buf`.
fn run_entry_into(bytes: &[u8], off: usize, buf: &mut Vec<u8>) -> Option<usize> {
    buf.clear(); // a restart entry stands alone; stale prefix bytes must not leak
    entry_into(bytes, off, buf)
}

/// Resolve `id` (1-based) to its term using cached metadata. Returns `None` on
/// any inconsistency in untrusted metadata/bytes rather than panicking.
pub fn section_term(bytes: &[u8], meta: &SectionMeta, id: u32) -> Option<String> {
    if id == ABSENT || id > meta.term_count {
        return None;
    }
    let idx = (id - 1) as usize;
    let run = idx / meta.restart_interval as usize;
    let steps = idx % meta.restart_interval as usize;
    let mut buf = Vec::new();
    let mut pos = run_entry_into(bytes, *meta.restart_offsets.get(run)? as usize, &mut buf)?;
    for _ in 0..steps {
        pos = entry_into(bytes, pos, &mut buf)?;
    }
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// Resolve `term` to its ID using cached metadata (a bytewise-ordered section).
pub fn section_id(bytes: &[u8], meta: &SectionMeta, term: &str) -> Option<u32> {
    section_id_ordered(bytes, meta, term, TermOrder::Bytewise)
}

/// [`section_id`] for a section whose terms are sorted in `order`.
pub fn section_id_ordered(
    bytes: &[u8],
    meta: &SectionMeta,
    term: &str,
    order: TermOrder,
) -> Option<u32> {
    let probe = order.probe(term.as_bytes());
    let mut buf = Vec::new();
    // Binary search restart runs by their first (full) term.
    let mut lo = 0usize;
    let mut hi = meta.restart_offsets.len();
    while lo < hi {
        let mid = (lo + hi) / 2;
        run_entry_into(bytes, meta.restart_offsets[mid] as usize, &mut buf)?;
        if probe.cmp_stored(&buf) != std::cmp::Ordering::Greater {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    if lo == 0 {
        return None; // smaller than every term
    }
    let run = lo - 1;
    let mut pos = run_entry_into(bytes, meta.restart_offsets[run] as usize, &mut buf)?;
    let base_id = (run * meta.restart_interval as usize) as u32 + 1;
    // saturating_sub: corrupt metadata where run*interval > term_count must not
    // underflow-panic.
    let run_len = meta.restart_interval.min(
        meta.term_count
            .saturating_sub(run as u32 * meta.restart_interval),
    );
    for step in 0..run_len {
        match probe.cmp_stored(&buf) {
            std::cmp::Ordering::Equal => return Some(base_id + step),
            std::cmp::Ordering::Greater => return None,
            std::cmp::Ordering::Less => {}
        }
        if step + 1 < run_len {
            pos = entry_into(bytes, pos, &mut buf)?;
        }
    }
    None
}

// --- chunked sections ---------------------------------------------------------
//
// A section's body is split (on run boundaries) into **chunks** that are
// compressed and fetched independently (format v0.2), so a remote client
// resolves a term with one chunk fault instead of downloading the whole
// section. Local sections are the degenerate case: one pre-set chunk holding
// the entire serialized section — a single code path serves both.

/// Fetches one chunk's decompressed body slice on demand (`None` = the fetch
/// failed; the section records it and the lookup misses — callers over remote
/// data must check [`ChunkedSection::load_incomplete`] after evaluating).
pub type ChunkLoader = Box<dyn Fn(usize) -> Option<Vec<u8>> + Send + Sync>;

/// Fetches **many** chunks in one round trip: given ascending chunk indices,
/// returns each chunk's decompressed body in the same order. The ranged
/// reader implements this by coalescing byte-adjacent chunk ranges into
/// single range reads — a full-dictionary sweep (export, dump) costs a few
/// requests per section instead of one per chunk. `None` = the batch failed;
/// callers fall back to the per-chunk [`ChunkLoader`].
pub type ChunkBulkLoader = Box<dyn Fn(&[usize]) -> Option<Vec<Vec<u8>>> + Send + Sync>;

/// Fetches chunks of **several sections** of one dictionary in one round trip:
/// given `(section, chunk)` pairs, returns each chunk's decompressed body in
/// the same order. Decoding a result touches every section (an IRI subject, a
/// literal object, a predicate), and faulting them section by section cost one
/// round trip per section on a remote file. The ranged reader issues the whole
/// batch through one [`crate::RangeReader::read_many`]. `None` = the batch
/// failed; the chunks stay unloaded for the per-chunk [`ChunkLoader`].
pub type MultiChunkBulkLoader = Box<dyn Fn(&[(u8, usize)]) -> Option<Vec<Vec<u8>>> + Send + Sync>;

/// One chunk: a run-aligned slice of the section body. `body_start` is the
/// offset (in the section's coordinate space — the same space
/// [`SectionMeta::restart_offsets`] uses) where `data[0]` sits.
pub struct SectionChunk {
    first_run: u64,
    /// The chunk's **routing key** — the only thing the chunk-level binary
    /// search in [`ChunkedSection::id`] compares against. It is a *separator*,
    /// **not a term**:
    ///
    /// ```text
    /// last_term(chunk i-1)  <  key(i)  <=  first_term(chunk i)
    /// ```
    ///
    /// and chunk 0's key is empty (`b"" <= anything`, and nothing routes before
    /// chunk 0 anyway). Writers store the *shortest* such string — see
    /// [`shortest_separator`] — which is why a file's chunk directory is a few
    /// bytes per chunk instead of a full copy of every boundary term.
    ///
    /// Files written before that change carry the boundary term verbatim; the
    /// verbatim first term is the degenerate separator, so both read the same
    /// way and no version check is needed. Nothing may reconstruct a term from
    /// this field, compare it for equality with a term, or report it as one: a
    /// key that is *not* a separator (a truncation, a hash) mis-routes silently
    /// — `term(id)` and every dump keep working because they route by
    /// `first_run`, and only `id(term)` lies.
    ///
    /// Unused (empty) for the single local chunk.
    key: Vec<u8>,
    body_start: u64,
}

impl SectionChunk {
    /// A chunk descriptor: routing metadata only. The decompressed body (and
    /// its derived run-offset table) lives in the section's [`ChunkCache`],
    /// keyed by `(section_index, chunk_index)`, faulted in on first touch and
    /// evictable — not held here. `key` is the routing separator, **not a
    /// term** (see the `key` field).
    pub fn new(first_run: usize, key: Vec<u8>, body_start: u64) -> Self {
        Self::new_u64(first_run as u64, key, body_start)
    }

    /// [`Self::new`] with a 64-bit `first_run` (for `> 2^32` term sections even on `wasm32`).
    pub fn new_u64(first_run: u64, key: Vec<u8>, body_start: u64) -> Self {
        SectionChunk {
            first_run,
            key,
            body_start,
        }
    }
}

/// Scan a chunk's decompressed body for the byte offset of each run start (see
/// [`SectionChunk::run_offsets`]). O(terms-in-chunk), run once per faulted chunk.
fn chunk_run_offsets(data: &[u8], restart_interval: usize) -> Vec<usize> {
    let mut offs = vec![0usize];
    let mut pos = 0usize;
    let mut buf = Vec::new();
    let mut count = 0usize;
    while pos < data.len() {
        let Some(next) = entry_into(data, pos, &mut buf) else {
            break;
        };
        count += 1;
        pos = next;
        if pos < data.len() && count.is_multiple_of(restart_interval) {
            offs.push(pos);
        }
    }
    offs
}

/// The first (full) term of the run starting at `off`, as raw bytes. `None`
/// on malformed bytes.
pub fn run_first_term(bytes: &[u8], off: usize) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    run_entry_into(bytes, off, &mut buf)?;
    Some(buf)
}

/// The LAST term encoded in `bytes[run_off..end]`, where `run_off` is a run
/// (restart) boundary and `end` is the end of that run's chunk. Walks the
/// front-coded entries forward, so it decodes at most `restart_interval` of
/// them. `None` on malformed bytes.
///
/// Writers use it for one thing: the previous chunk's last term, the lower
/// bound of the next chunk's [`shortest_separator`].
pub fn run_last_term(bytes: &[u8], run_off: usize, end: usize) -> Option<Vec<u8>> {
    let lim = bytes.get(..end)?;
    let mut buf = Vec::new();
    let mut pos = run_entry_into(lim, run_off, &mut buf)?;
    while pos < end {
        pos = entry_into(lim, pos, &mut buf)?;
    }
    Some(buf)
}

/// The **shortest** byte string `s` with `prev_last < s <= first`: `first`
/// truncated one byte past where it first differs from `prev_last`.
///
/// This is the routing key a chunk directory stores (`SectionChunk::key`).
/// `first` is the chunk's first term and `prev_last`
/// the previous chunk's last term, so `prev_last < first` holds for any sorted
/// section; if it does not (malformed input), the full `first` is returned —
/// always a valid separator, just not a short one.
///
/// It really is the shortest. Let `k` be the length of the common prefix of
/// `prev_last` and `first`; the result has length `k + 1`. No shorter `s`
/// exists: any `s` with `|s| <= k` shares that prefix's bytes with both, so it
/// is either a prefix of `prev_last` (hence `<= prev_last`), or it first
/// differs from the shared prefix — below it, making `s < prev_last`, or above
/// it, making `s > first`. Every case is outside `(prev_last, first]`.
pub fn shortest_separator(prev_last: &[u8], first: &[u8]) -> Vec<u8> {
    let shared = prev_last
        .iter()
        .zip(first)
        .take_while(|(a, b)| a == b)
        .count();
    if shared >= first.len() {
        // `first` is a prefix of `prev_last`, i.e. `first <= prev_last`: not a
        // sorted pair. Keep the whole term.
        return first.to_vec();
    }
    first[..shared + 1].to_vec()
}

/// One leaf of a dictionary section's chunk directory, as the `0x06` root
/// describes it.
#[derive(Debug, Clone)]
pub struct ChunkLeaf {
    /// Index of the leaf's first chunk in the section.
    pub first: usize,
    /// Chunks in the leaf.
    pub n: usize,
    /// First run of the leaf's first chunk.
    pub first_run: u64,
    /// Routing key of the leaf's first chunk (a separator; empty for chunk 0).
    pub key: Vec<u8>,
    /// Absolute range of the stored leaf block.
    pub leaf: (u64, u64),
    /// Absolute offset of the leaf's first chunk.
    pub chunk_base: u64,
}

/// A chunk directory whose entries live in leaf blocks faulted on demand and
/// kept for the session (format `0x06`, SPEC.md §4.4). `term → id` narrows by
/// the leaves' first keys, `id → term` by their first runs, so either faults
/// one leaf.
/// A faulted dictionary leaf: each chunk's entry, data offset and length.
type ChunkCell = std::sync::OnceLock<Box<[(SectionChunk, u64, u64)]>>;

pub struct LeafedChunks {
    leaves: Vec<ChunkLeaf>,
    cells: Vec<ChunkCell>,
    total: usize,
    fetch: crate::index::LeafFetch,
    codec: u8,
    /// Decompression bound on a leaf.
    max_block: u64,
    failed: AtomicBool,
}

impl crate::index::LeafDir for LeafedChunks {
    fn missing_leaf(&self, li: usize) -> Option<(u64, u64)> {
        (li < self.cells.len() && self.cells[li].get().is_none()).then(|| self.leaves[li].leaf)
    }

    fn install_leaf(&self, li: usize, stored: &[u8]) {
        match self.decode_leaf(li, stored) {
            Some(v) => {
                let _ = self.cells[li].set(v);
            }
            None => self.failed.store(true, Ordering::Relaxed),
        }
    }

    fn fail_leaves(&self) {
        self.failed.store(true, Ordering::Relaxed);
    }

    fn leaf_fetch(&self) -> &crate::index::LeafFetch {
        &self.fetch
    }
}

impl LeafedChunks {
    /// Bound every leaf decompression at `max` bytes (from the `0x06` root).
    pub fn with_max_block(mut self, max: u64) -> Self {
        self.max_block = max;
        self
    }

    /// A leafed directory of `total` chunks.
    pub fn new(
        leaves: Vec<ChunkLeaf>,
        total: usize,
        fetch: crate::index::LeafFetch,
        codec: u8,
    ) -> Self {
        let cells = leaves.iter().map(|_| std::sync::OnceLock::new()).collect();
        LeafedChunks {
            leaves,
            cells,
            total,
            fetch,
            codec,
            max_block: u64::MAX,
            failed: AtomicBool::new(false),
        }
    }

    fn leaf_of(&self, ci: usize) -> usize {
        self.leaves
            .partition_point(|l| l.first <= ci)
            .saturating_sub(1)
    }

    fn decode_leaf(&self, li: usize, stored: &[u8]) -> Option<Box<[(SectionChunk, u64, u64)]>> {
        let l = &self.leaves[li];
        let raw = crate::file::decompress_bounded(self.codec, stored, self.max_block).ok()?;
        let ents = crate::v06::decode_chunk_leaf(&raw, l.n).ok()?;
        let mut at = l.chunk_base;
        let mut out = Vec::with_capacity(ents.len());
        for e in ents {
            out.push((SectionChunk::new_u64(e.first_run, e.key, 0), at, e.clen));
            at = at.checked_add(e.clen)?;
        }
        Some(out.into_boxed_slice())
    }

    /// Fault every not-yet-resident leaf of `lis` in one batched read.
    pub fn ensure_leaves(&self, lis: &[usize]) {
        crate::index::ensure_leaves_across(&[(self, lis)]);
    }

    /// The leaves holding chunks `cis`.
    pub fn leaves_of(&self, cis: &[usize]) -> Vec<usize> {
        let mut v: Vec<usize> = cis
            .iter()
            .filter(|&&ci| ci < self.total)
            .map(|&ci| self.leaf_of(ci))
            .collect();
        v.sort_unstable();
        v.dedup();
        v
    }

    fn entry(&self, ci: usize) -> Option<&(SectionChunk, u64, u64)> {
        if ci >= self.total {
            return None;
        }
        let li = self.leaf_of(ci);
        if self.cells[li].get().is_none() {
            self.ensure_leaves(&[li]);
        }
        self.cells[li].get()?.get(ci - self.leaves[li].first)
    }

    /// Chunk `ci`'s absolute stored range, faulting its leaf.
    pub fn range(&self, ci: usize) -> Option<(u64, u64)> {
        self.entry(ci).map(|(_, off, len)| (*off, *len))
    }

    /// The leaf whose runs hold `run`, by first run.
    pub fn leaf_of_run(&self, run: u64) -> Option<usize> {
        self.leaves
            .partition_point(|l| l.first_run <= run)
            .checked_sub(1)
    }

    /// The leaf whose keys route `term`, by first key.
    pub fn leaf_of_term(&self, probe: &crate::term_order::Probe) -> Option<usize> {
        self.leaves
            .partition_point(|l| probe.cmp_stored(&l.key) != std::cmp::Ordering::Greater)
            .checked_sub(1)
    }

    /// Did a leaf fault fail?
    pub fn load_failed(&self) -> bool {
        self.failed.load(Ordering::Relaxed)
    }

    fn resident_bytes(&self) -> u64 {
        self.cells
            .iter()
            .filter_map(|c| c.get())
            .flat_map(|v| v.iter())
            .map(|(c, _, _)| (std::mem::size_of::<SectionChunk>() + 16 + c.key.capacity()) as u64)
            .sum::<u64>()
            + self
                .leaves
                .iter()
                .map(|l| (std::mem::size_of::<ChunkLeaf>() + l.key.capacity()) as u64)
                .sum::<u64>()
    }
}

/// A dictionary section's chunk directory: resident in full (`0x05`), or two
/// levels with leaves faulted on demand (`0x06`).
pub enum ChunkDir {
    /// Every chunk descriptor resident.
    Full(Vec<SectionChunk>),
    /// Root resident, leaves on demand.
    Leafed(Arc<LeafedChunks>),
}

impl ChunkDir {
    /// Number of chunks.
    pub fn len(&self) -> usize {
        match self {
            ChunkDir::Full(v) => v.len(),
            ChunkDir::Leafed(l) => l.total,
        }
    }

    /// No chunks?
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Chunk `ci`'s descriptor (faulting its leaf).
    pub fn get(&self, ci: usize) -> Option<&SectionChunk> {
        match self {
            ChunkDir::Full(v) => v.get(ci),
            ChunkDir::Leafed(l) => l.entry(ci).map(|(c, _, _)| c),
        }
    }

    /// First run of chunk `ci + 1`, from the next leaf's root entry when `ci`
    /// is a leaf's last chunk (no fault).
    fn next_first_run(&self, ci: usize) -> Option<u64> {
        match self {
            ChunkDir::Full(v) => v.get(ci + 1).map(|c| c.first_run),
            ChunkDir::Leafed(l) => {
                if ci + 1 >= l.total {
                    return None;
                }
                let li = l.leaf_of(ci + 1);
                if l.leaves[li].first == ci + 1 {
                    Some(l.leaves[li].first_run)
                } else {
                    l.entry(ci + 1).map(|(c, _, _)| c.first_run)
                }
            }
        }
    }

    /// The chunk holding `run`.
    fn chunk_of_run(&self, run: u64) -> Option<usize> {
        match self {
            ChunkDir::Full(v) => v.partition_point(|c| c.first_run <= run).checked_sub(1),
            ChunkDir::Leafed(l) => {
                let li = l.leaf_of_run(run)?;
                l.ensure_leaves(&[li]);
                let cell = l.cells[li].get()?;
                let j = cell.partition_point(|(c, _, _)| c.first_run <= run);
                Some(l.leaves[li].first + j.checked_sub(1)?)
            }
        }
    }

    /// The chunk whose routing key range holds `term`.
    fn chunk_for_term(&self, probe: &crate::term_order::Probe) -> Option<usize> {
        use std::cmp::Ordering::Greater;
        match self {
            ChunkDir::Full(v) => match v.len() {
                0 => None,
                1 => Some(0),
                _ => v
                    .partition_point(|c| probe.cmp_stored(&c.key) != Greater)
                    .checked_sub(1),
            },
            ChunkDir::Leafed(l) => {
                if l.total == 0 {
                    return None;
                }
                let li = l.leaf_of_term(probe)?;
                l.ensure_leaves(&[li]);
                let cell = l.cells[li].get()?;
                let j = cell.partition_point(|(c, _, _)| probe.cmp_stored(&c.key) != Greater);
                // The leaf's first key routed here, so its first chunk is a
                // candidate even when its own (equal) key compares <=.
                Some(l.leaves[li].first + j.saturating_sub(1))
            }
        }
    }

    fn load_failed(&self) -> bool {
        matches!(self, ChunkDir::Leafed(l) if l.load_failed())
    }

    fn directory_bytes(&self) -> u64 {
        match self {
            ChunkDir::Full(v) => {
                v.len() as u64 * std::mem::size_of::<SectionChunk>() as u64
                    + v.iter().map(|c| c.key.capacity() as u64).sum::<u64>()
            }
            ChunkDir::Leafed(l) => l.resident_bytes(),
        }
    }
}

/// A dictionary section whose body is served chunk-by-chunk: metadata + chunk
/// directory always present, chunk bytes local or faulted in on first touch.
pub struct ChunkedSection {
    meta: SectionMeta,
    /// Exact 64-bit term count (equals `meta.term_count as u64` when `<= u32::MAX`,
    /// or the full 64-bit count from `DictSecRoot` when `> u32::MAX`).
    term_count_u64: u64,
    chunks: ChunkDir,
    loader: Option<ChunkLoader>,
    bulk: Option<ChunkBulkLoader>,
    failed: AtomicBool,
    /// Decompressed chunk bodies (and their derived run tables) live here, keyed
    /// by `(section_index, chunk_index)`, faulted in on first touch and
    /// evictable. Shared across a [`Dictionary`]'s four sections. Phase 0 caps
    /// it at unlimited, so residency is identical to the old per-chunk
    /// `OnceLock`s.
    cache: Arc<ChunkCache>,
    /// This section's discriminant in the shared cache's key space (0 shared,
    /// 1 subject-only, 2 object-only, 3 predicates).
    section_index: u8,
    /// How the section's terms are ordered (`term -> id` searches with it).
    order: TermOrder,
    /// Terms per group, for a [`TermOrder::Sparql`] section: from the file's
    /// root when it has them, else found on first use.
    groups: std::sync::OnceLock<Option<GroupCounts>>,
    /// Chunk ranges `(first chunk, chunks)` whose bodies the file does not
    /// store (a derived IRI family, `crate::derived`, or elided Group 4 triple
    /// terms): the term of an id in them is rebuilt by the dictionary, never read here.
    elided: Vec<(usize, usize)>,
}

/// What looking a term up in one section found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lookup {
    /// The term's section-local id.
    Found(u32),
    /// The term is not in the section.
    Absent,
    /// The term routes to a chunk the file does not store: it is there only if
    /// some id of `first..=last` (section-local) derives to it.
    Elided {
        /// First section-local id of the chunk.
        first: u32,
        /// Last section-local id of the chunk.
        last: u32,
    },
}

/// 64-bit twin of [`Lookup`] for sections that can exceed `u32::MAX` terms.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lookup64 {
    /// The term's 64-bit section-local id (`1..=term_count_u64`).
    Found(u64),
    /// The term is not in the section.
    Absent,
    /// The term routes to an elided chunk covering `first..=last` (1-based local ids).
    Elided {
        /// First section-local id of the chunk.
        first: u64,
        /// Last section-local id of the chunk.
        last: u64,
    },
}

/// How many sections a thread keeps read-ahead state for.
const RA_SLOTS: usize = 8;

thread_local! {
    /// Read-ahead on sequential chunk faults, per thread and section: the
    /// section (its cache and index), the chunk whose miss would continue the
    /// thread's run of misses plus one (0 = none), and the window the next
    /// sequential miss fetches (doubling up to [`READAHEAD_MAX_CHUNKS`]; back
    /// to 1 on a non-sequential miss). Per thread, because a run is one
    /// reader's: several threads walking different parts of a section each
    /// fault in order, and one shared state saw no order in them.
    static READ_AHEAD: std::cell::RefCell<[(usize, u64, u32); RA_SLOTS]> =
        const { std::cell::RefCell::new([(0, 0, 1); RA_SLOTS]) };
}

/// The chunk a caller's last [`ChunkedSection::term_held`] decoded from.
#[derive(Default)]
pub struct ChunkHold(Option<(usize, Arc<CacheEntry>)>);

/// Terms decoded from a dictionary section by [`ChunkedSection::term`], process-wide.
static TERMS_DECODED: AtomicU64 = AtomicU64::new(0);

/// How many terms have been decoded from any dictionary so far (every
/// `term(id)` of a section, one per id, memo hits excluded). A counter for
/// tests and diagnostics: a query's decode cost is the difference around it.
pub fn terms_decoded() -> u64 {
    TERMS_DECODED.load(Ordering::Relaxed)
}

/// The most chunks one sequential read-ahead fetches (16 × ~64 KiB ≈ 1 MiB).
pub const READAHEAD_MAX_CHUNKS: u32 = 16;

impl ChunkedSection {
    /// A local section: the whole serialized section (header + body) as one
    /// resident chunk at coordinate 0, so the absolute restart offsets index it
    /// directly. Malformed bytes degrade to an empty section (no panics on
    /// untrusted files), matching the previous reader behavior. The body is
    /// stored in `cache` at `(section_index, 0)` (unlimited cap ⇒ resident for
    /// the section's lifetime, exactly as before).
    pub fn local(section_bytes: Vec<u8>, cache: Arc<ChunkCache>, section_index: u8) -> Self {
        let meta = parse_meta(&section_bytes).unwrap_or(SectionMeta {
            term_count: 0,
            restart_interval: 1,
            restart_offsets: Vec::new(),
        });
        let term_count_u64 = meta.term_count as u64;
        cache.insert((section_index, 0), Arc::from(section_bytes));
        ChunkedSection {
            meta,
            term_count_u64,
            chunks: ChunkDir::Full(vec![SectionChunk::new(0, Vec::new(), 0)]),
            loader: None,
            bulk: None,
            failed: AtomicBool::new(false),
            cache,
            section_index,
            order: TermOrder::Bytewise,
            groups: std::sync::OnceLock::new(),
            elided: Vec::new(),
        }
    }

    /// A section from parsed parts: metadata + chunk list, with an optional
    /// loader for non-resident chunks (the remote lazy-open path) — resident
    /// chunk lists (a locally-decoded chunked section) supply their bodies
    /// through `resident` instead.
    pub fn from_parts(
        meta: SectionMeta,
        chunks: Vec<SectionChunk>,
        loader: Option<ChunkLoader>,
        cache: Arc<ChunkCache>,
        section_index: u8,
    ) -> Self {
        let term_count_u64 = meta.term_count as u64;
        ChunkedSection {
            meta,
            term_count_u64,
            chunks: ChunkDir::Full(chunks),
            loader,
            bulk: None,
            failed: AtomicBool::new(false),
            cache,
            section_index,
            order: TermOrder::Bytewise,
            groups: std::sync::OnceLock::new(),
            elided: Vec::new(),
        }
    }

    /// A section whose chunk bodies are already decoded (the local chunked-file
    /// open path): the descriptors and their bodies arrive together and the
    /// bodies are seeded into the cache. No loader — every chunk is resident.
    pub fn resident(
        meta: SectionMeta,
        chunks: Vec<(SectionChunk, Vec<u8>)>,
        cache: Arc<ChunkCache>,
        section_index: u8,
    ) -> Self {
        let term_count_u64 = meta.term_count as u64;
        let descriptors = chunks
            .into_iter()
            .enumerate()
            .map(|(ci, (chunk, body))| {
                cache.insert((section_index, ci as u32), Arc::from(body));
                chunk
            })
            .collect();
        ChunkedSection {
            meta,
            term_count_u64,
            chunks: ChunkDir::Full(descriptors),
            loader: None,
            bulk: None,
            failed: AtomicBool::new(false),
            cache,
            section_index,
            order: TermOrder::Bytewise,
            groups: std::sync::OnceLock::new(),
            elided: Vec::new(),
        }
    }

    /// A `0x06` section: its chunk directory two-level (leaves faulted on
    /// demand), chunk bodies faulted through `loader`.
    pub fn leafed(
        meta: SectionMeta,
        dir: Arc<LeafedChunks>,
        loader: ChunkLoader,
        cache: Arc<ChunkCache>,
        section_index: u8,
    ) -> Self {
        let term_count_u64 = meta.term_count as u64;
        ChunkedSection {
            meta,
            term_count_u64,
            chunks: ChunkDir::Leafed(dir),
            loader: Some(loader),
            bulk: None,
            failed: AtomicBool::new(false),
            cache,
            section_index,
            order: TermOrder::Bytewise,
            groups: std::sync::OnceLock::new(),
            elided: Vec::new(),
        }
    }

    /// Set the exact 64-bit term count for `v06` sections that can exceed `u32::MAX`.
    pub fn with_term_count_u64(mut self, count: u64) -> Self {
        self.term_count_u64 = count;
        self.meta.term_count = u32::try_from(count).unwrap_or(u32::MAX);
        self
    }

    /// The chunk directory.
    pub fn chunk_dir(&self) -> &ChunkDir {
        &self.chunks
    }

    /// Say how this section's terms are ordered (the format generation does;
    /// the constructors assume [`TermOrder::Bytewise`]).
    pub fn with_order(mut self, order: TermOrder) -> Self {
        self.order = order;
        self
    }

    /// Hand over the section's per-group term counts, as a `0x08` root holds
    /// them, so [`Self::groups`] reads no chunk.
    pub fn with_groups(self, counts: GroupCounts) -> Self {
        let _ = self.groups.set(Some(counts));
        self
    }

    /// Say which chunk ranges the file does not store (`(first, count)`, sorted,
    /// disjoint): derived IRI families. See [`Self::is_elided`].
    pub fn with_elided(mut self, ranges: Vec<(usize, usize)>) -> Self {
        self.elided = ranges;
        self
    }

    /// Is chunk `ci` one the file stores no body for?
    pub fn is_elided(&self, ci: usize) -> bool {
        let at = self.elided.partition_point(|&(first, _)| first <= ci);
        at > 0 && ci < self.elided[at - 1].0 + self.elided[at - 1].1
    }

    /// Does the section have chunks with no stored body?
    pub fn has_elided(&self) -> bool {
        !self.elided.is_empty()
    }

    /// Is the section-local id `id` in a chunk with no stored body?
    pub fn id_is_elided(&self, id: u32) -> bool {
        self.id_is_elided_u64(id as u64)
    }

    /// 64-bit twin of [`Self::id_is_elided`].
    pub fn id_is_elided_u64(&self, id: u64) -> bool {
        !self.elided.is_empty()
            && self
                .chunk_of_id_u64(id)
                .is_some_and(|ci| self.is_elided(ci))
    }

    /// First and last section-local id of chunk `ci`.
    pub fn chunk_ids(&self, ci: usize) -> Option<(u32, u32)> {
        let (first, last) = self.chunk_ids_u64(ci)?;
        Some((u32::try_from(first).ok()?, u32::try_from(last).ok()?))
    }

    /// 64-bit twin of [`Self::chunk_ids`].
    pub fn chunk_ids_u64(&self, ci: usize) -> Option<(u64, u64)> {
        let ri = self.meta.restart_interval as u64;
        let tc = self.term_count_u64;
        let first = (self.chunks.get(ci)?.first_run.checked_mul(ri)? + 1).min(tc + 1);
        let last = match self.chunks.next_first_run(ci) {
            Some(next) => next.checked_mul(ri)?.min(tc),
            None => tc,
        };
        (first <= last).then_some((first, last))
    }

    /// The order of this section's terms.
    pub fn order(&self) -> TermOrder {
        self.order
    }

    /// How many terms are in each group; `None` unless the section is
    /// [`TermOrder::Sparql`] (or a chunk could not be read). From the root
    /// when it was given, else three binary searches over the term ids, cached
    /// once found.
    pub fn groups(&self) -> Option<GroupCounts> {
        if self.order != TermOrder::Sparql {
            return None;
        }
        if let Some(g) = self.groups.get() {
            return *g;
        }
        let found = self.find_groups();
        if found.is_some() {
            let _ = self.groups.set(found);
        }
        found
    }

    /// The first id (1-based, `term_count + 1` if none) whose group is at least `g`.
    fn first_in_group_from(&self, g: u8) -> Option<u64> {
        let n = self.term_count_u64;
        let (mut lo, mut hi) = (1u64, n.checked_add(1)?);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let t = self.term_u64(mid)?;
            if crate::term_order::group(t.as_bytes()) >= g {
                hi = mid;
            } else {
                lo = mid + 1;
            }
        }
        Some(lo)
    }

    fn find_groups(&self) -> Option<GroupCounts> {
        use crate::term_order::GROUPS;
        let n = self.term_count_u64;
        let mut starts = [0u64; GROUPS + 1];
        for g in 1..GROUPS as u8 {
            starts[g as usize] = self.first_in_group_from(g)? - 1;
        }
        starts[GROUPS] = n;
        let mut c = GroupCounts::default();
        for g in 0..GROUPS {
            c.0[g] = starts[g + 1].saturating_sub(starts[g]);
        }
        Some(c)
    }

    /// Attach a batched chunk fetcher (see [`ChunkBulkLoader`]): full-section
    /// sweeps ([`prefetch_all`](Self::prefetch_all)) go through it instead of
    /// faulting chunk by chunk.
    pub fn with_bulk_loader(mut self, bulk: ChunkBulkLoader) -> Self {
        self.bulk = Some(bulk);
        self
    }

    /// Batch-fault every unloaded chunk through the bulk loader, if one is
    /// attached and at least two chunks are missing. Callers about to sweep
    /// the whole section (export/dump term resolution) call this once; a
    /// failed batch leaves the chunks unloaded for the per-chunk loader to
    /// retry (and record failures) lookup by lookup.
    pub fn prefetch_all(&self) {
        self.prefetch_chunks(&(0..self.chunks.len()).collect::<Vec<_>>());
    }

    /// Batch-fault a *specific* set of chunks (the subset a bounded query's
    /// output touches) through the bulk loader, coalescing byte-adjacent ranges
    /// into single reads. `cis` should be ascending and deduped; chunks already
    /// resident are skipped. Like [`prefetch_all`](Self::prefetch_all) a single
    /// missing chunk is left for the per-chunk loader, and a failed batch leaves
    /// the chunks unloaded for that loader to retry (and record failures).
    pub fn prefetch_chunks(&self, cis: &[usize]) {
        let Some(bulk) = &self.bulk else { return };
        let missing: Vec<usize> = cis
            .iter()
            .copied()
            .filter(|&ci| {
                ci < self.chunks.len()
                    && !self.is_elided(ci)
                    && !self.cache.contains((self.section_index, ci as u32))
            })
            .collect();
        if missing.len() < 2 {
            return;
        }
        if let Some(bodies) = bulk(&missing) {
            if bodies.len() == missing.len() {
                for (&ci, body) in missing.iter().zip(bodies) {
                    self.cache
                        .insert((self.section_index, ci as u32), Arc::from(body));
                }
            }
        }
    }

    /// The chunks of `cis` a batch would still have to fetch: in range, not
    /// resident, and only on a section that faults chunks in (a local section
    /// has none to fetch). Order is kept.
    pub(crate) fn missing_chunks(&self, cis: &[usize]) -> Vec<usize> {
        if self.loader.is_none() {
            return Vec::new();
        }
        cis.iter()
            .copied()
            .filter(|&ci| {
                ci < self.chunks.len()
                    && !self.is_elided(ci)
                    && !self.cache.contains((self.section_index, ci as u32))
            })
            .collect()
    }

    /// Seed one batch-fetched chunk body into the cache.
    pub(crate) fn seed_chunk(&self, ci: usize, body: Vec<u8>) {
        self.cache
            .insert((self.section_index, ci as u32), Arc::from(body));
    }

    pub fn meta(&self) -> &SectionMeta {
        &self.meta
    }

    pub fn term_count(&self) -> u32 {
        self.meta.term_count
    }

    /// Exact 64-bit term count of this section.
    pub fn term_count_u64(&self) -> u64 {
        self.term_count_u64
    }

    /// The shared chunk cache backing this section (all four sections of a
    /// [`crate::dictionary::Dictionary`] share one instance) — the handle the
    /// bounded-export budget (phase 2) sets a byte cap on.
    pub(crate) fn cache(&self) -> &Arc<ChunkCache> {
        &self.cache
    }

    /// Heap bytes this section holds for as long as it is open, independent
    /// of the chunk cache: the chunk directory (one descriptor plus its
    /// routing key per chunk), the per-chunk byte ranges the ranged loaders
    /// share, and any eager restart-offset table. Grows with the chunk count,
    /// never with what a dump touches.
    pub fn directory_bytes(&self) -> u64 {
        let n = self.chunks.len() as u64;
        let ranges = if self.loader.is_some() && matches!(self.chunks, ChunkDir::Full(_)) {
            16 * n
        } else {
            0
        };
        self.chunks.directory_bytes() + ranges + self.meta.restart_offsets.capacity() as u64 * 8
    }

    /// Did any chunk fetch fail since this section was opened — or since the
    /// last [`reset_load_failure`](Self::reset_load_failure)?
    pub fn load_incomplete(&self) -> bool {
        self.failed.load(Ordering::Relaxed) || self.chunks.load_failed()
    }

    /// Forget recorded fetch failures (see `GraphIndex::reset_load_failure` —
    /// the per-query reset for resident sessions). Failed chunks were never
    /// cached, so the next resolution retries them.
    pub fn reset_load_failure(&self) {
        self.failed.store(false, Ordering::Relaxed);
    }

    /// The cache entry for chunk `ci`, faulting its body in through the loader
    /// on a miss. Returns an owned [`CacheEntry`] handle (an `Arc`) the caller
    /// holds for the duration of one decode — valid even if a later eviction
    /// drops the map slot (the handout invariant).
    ///
    /// A FAILED fetch records the failure and caches nothing (returns `None`),
    /// so a later resolution retries the chunk — a transient network error must
    /// not permanently poison a resident session. A local section with no
    /// loader returns an empty body for a missing chunk, matching the old
    /// `get_or_init(Vec::new)` behavior.
    fn chunk_entry(&self, ci: usize) -> Option<Arc<CacheEntry>> {
        if self.is_elided(ci) {
            return None;
        }
        let key = (self.section_index, ci as u32);
        if let Some(e) = self.cache.get(key) {
            return Some(e);
        }
        match &self.loader {
            Some(load) => {
                // Sequential misses (a walk over ascending ids or terms) read
                // ahead: the second miss in a row fetches 2 chunks in one
                // batch, then 4, 8, … up to READAHEAD_MAX_CHUNKS; any other
                // miss resets the window. Scattered lookups pay nothing extra.
                if self.bulk.is_some() {
                    // This section, for the thread's read-ahead state.
                    let me =
                        (Arc::as_ptr(&self.cache) as usize) ^ (self.section_index as usize + 1);
                    let total = self.chunks.len();
                    let end = READ_AHEAD.with(|ra| {
                        let mut ra = ra.borrow_mut();
                        let at = match ra.iter().position(|s| s.0 == me) {
                            Some(at) => at,
                            None => {
                                // Take over the slot of the section used
                                // longest ago: the last one, as slots move
                                // to the front on use.
                                ra[RA_SLOTS - 1] = (me, 0, 1);
                                RA_SLOTS - 1
                            }
                        };
                        let (_, next, window) = ra[at];
                        let w = if next == ci as u64 + 1 {
                            (window * 2).min(READAHEAD_MAX_CHUNKS)
                        } else {
                            1
                        };
                        let end = (ci + w as usize).min(total);
                        ra[..=at].rotate_right(1);
                        ra[0] = (me, end as u64 + 1, w);
                        end
                    });
                    if end > ci + 1 {
                        self.prefetch_chunks(&(ci..end).collect::<Vec<_>>());
                        if let Some(e) = self.cache.get(key) {
                            return Some(e);
                        }
                    }
                }
                match load(ci) {
                    Some(bytes) => Some(self.cache.insert(key, Arc::from(bytes))),
                    None => {
                        self.failed.store(true, Ordering::Relaxed);
                        None
                    }
                }
            }
            None => Some(self.cache.insert(key, Arc::from(Vec::new()))),
        }
    }

    /// The chunk holding `run` (chunks ascend by `first_run`; the first chunk
    /// always starts at run 0).
    fn chunk_of_run(&self, run: u64) -> Option<usize> {
        self.chunks.chunk_of_run(run)
    }

    /// The chunk index holding term `id` (1-based, section-local), or `None` if
    /// out of range. Mirrors the run→chunk math in [`term`](Self::term) so a
    /// caller can group a set of output ids by chunk and batch-prefetch them.
    pub fn chunk_of_id(&self, id: u32) -> Option<usize> {
        self.chunk_of_id_u64(id as u64)
    }

    /// 64-bit twin of [`Self::chunk_of_id`].
    pub fn chunk_of_id_u64(&self, id: u64) -> Option<usize> {
        if id == 0 || id > self.term_count_u64 {
            return None;
        }
        let run = (id - 1) / self.meta.restart_interval as u64;
        self.chunk_of_run(run)
    }

    /// The byte offset (into chunk `ci`'s decompressed body) of `run`.
    /// Full/local sections use the section-wide restart table (unchanged
    /// behavior); a *lite* remote section (empty `restart_offsets`) derives it
    /// from the chunk itself — that per-chunk run table is cached inside the
    /// `entry` (evicted with the body), so the open never holds the whole table.
    fn run_off_in_chunk(
        &self,
        ci: usize,
        run: u64,
        entry: &CacheEntry,
        ri: usize,
    ) -> Option<usize> {
        let chunk = self.chunks.get(ci)?;
        if self.meta.restart_offsets.is_empty() {
            let local_run = usize::try_from(run.checked_sub(chunk.first_run)?).ok()?;
            entry
                .runs(|b| chunk_run_offsets(b, ri))
                .get(local_run)
                .copied()
        } else {
            let run_idx = usize::try_from(run).ok()?;
            self.meta
                .restart_offsets
                .get(run_idx)?
                .checked_sub(chunk.body_start)
                .map(|o| o as usize)
        }
    }

    /// One past the last run index held by chunk `ci` (its run range is
    /// `[first_run, run_end)`).
    fn run_end_of_chunk(&self, ci: usize, entry: &CacheEntry, ri: usize) -> u64 {
        let first_run = self.chunks.get(ci).map_or(0, |c| c.first_run);
        if self.meta.restart_offsets.is_empty() {
            let actual = first_run + entry.runs(|b| chunk_run_offsets(b, ri)).len() as u64;
            match self.chunks.next_first_run(ci) {
                Some(next) => actual.min(next),
                None => actual,
            }
        } else if let Some(next) = self.chunks.next_first_run(ci) {
            next
        } else {
            self.meta.restart_offsets.len() as u64
        }
    }

    /// Resolve `id` (1-based) to its term. One chunk fault at most.
    /// Chunk index holding term `id` — [`term`](Self::term)'s routing without
    /// faulting the chunk. `None` for an absent/out-of-range id.
    pub(crate) fn chunk_of_term(&self, id: u32) -> Option<usize> {
        self.chunk_of_term_u64(id as u64)
    }

    pub(crate) fn chunk_of_term_u64(&self, id: u64) -> Option<usize> {
        if id == 0 || id > self.term_count_u64 {
            return None;
        }
        self.chunk_of_run((id - 1) / self.meta.restart_interval as u64)
    }

    pub fn term(&self, id: u32) -> Option<String> {
        self.term_held(id, &mut ChunkHold::default())
    }

    /// 64-bit twin of [`Self::term`].
    pub fn term_u64(&self, id: u64) -> Option<String> {
        self.term_held_u64(id, &mut ChunkHold::default())
    }

    /// [`term`](Self::term) for a caller that decodes many ids: `hold` keeps
    /// the chunk the last id was in, and an id in the same chunk does not go
    /// back to the shared chunk cache. That cache is one lock for the whole
    /// dictionary; ids that come out of a scan are mostly neighbours, and a
    /// query run on several threads took the lock once per term from every
    /// thread. `hold` must only ever be used with this section. The held chunk
    /// stays alive (one chunk) even if the cache evicts it meanwhile.
    pub fn term_held(&self, id: u32, hold: &mut ChunkHold) -> Option<String> {
        self.term_held_u64(id as u64, hold)
    }

    /// 64-bit twin of [`Self::term_held`].
    pub fn term_held_u64(&self, id: u64, hold: &mut ChunkHold) -> Option<String> {
        if id == 0 || id > self.term_count_u64 {
            return None;
        }
        TERMS_DECODED.fetch_add(1, Ordering::Relaxed);
        let idx = id - 1;
        let ri_u64 = self.meta.restart_interval as u64;
        if ri_u64 == 0 {
            return None;
        }
        let ri = self.meta.restart_interval as usize;
        let run = idx / ri_u64;
        let steps = (idx % ri_u64) as usize;
        let ci = self.chunk_of_run(run)?;
        let entry = match &hold.0 {
            Some((held, entry)) if *held == ci => Arc::clone(entry),
            _ => {
                let entry = self.chunk_entry(ci)?;
                hold.0 = Some((ci, Arc::clone(&entry)));
                entry
            }
        };
        let bytes: &[u8] = entry.body();
        let off = self.run_off_in_chunk(ci, run, &entry, ri)?;
        let mut buf = Vec::new();
        let mut pos = run_entry_into(bytes, off, &mut buf)?;
        for _ in 0..steps {
            pos = entry_into(bytes, pos, &mut buf)?;
        }
        Some(String::from_utf8_lossy(&buf).into_owned())
    }

    /// Resolve many ids of THIS section in one chunk-ordered, single-pass walk,
    /// filling `out[slot]` for each `(id, slot)` in `jobs`.
    ///
    /// `jobs` is sorted in place by id. Because chunks and runs are *contiguous
    /// ascending* id ranges, sorting by id also groups the jobs by chunk and by
    /// run — so each chunk is faulted **once** and each run walked **once**
    /// forward, picking off every requested id as the decode passes its
    /// position. This is where the redundant per-id re-walk that
    /// [`term`](Self::term) does (decode from the run start for *every* id)
    /// disappears: within a run the walk advances monotonically across all the
    /// window's ids that live there.
    ///
    /// For any id this fills `out[slot]` with exactly what [`term`](Self::term)
    /// returns for that id (the same decoded bytes, the same
    /// `String::from_utf8_lossy`), and leaves `out[slot]` untouched where
    /// `term(id)` is `None` — an absent/out-of-range id, a failed chunk fault,
    /// or malformed bytes. Duplicate ids each fill their own slot. It is the
    /// batch twin of `term`, used by the export window
    /// ([`Dictionary::resolve_window`](crate::dictionary::Dictionary::resolve_window))
    /// so a window's scattered object ids touch each chunk once instead of
    /// re-faulting and re-walking per row.
    ///
    /// [`crate::dictionary::Dictionary::resolve_window`]: the sole caller.
    pub fn resolve_into(&self, jobs: &mut [(u32, usize)], out: &mut [Option<String>]) {
        self.for_each_resolved(jobs, &mut |slot, term| {
            out[slot] = Some(String::from_utf8_lossy(term).into_owned());
        });
    }

    /// [`resolve_into`](Self::resolve_into) without the output: each term is
    /// handed to `each(slot, bytes)` as the walk decodes it, and nothing of it
    /// is kept. The same chunk-ordered single pass, so `jobs` is sorted in
    /// place by id and `each` is called in ascending id order, once per job
    /// whose `term(id)` is `Some`, with the bytes `term(id)` would turn into
    /// its string. For a pass over terms that may be large (a literal that
    /// embeds a file): memory is the decode buffer and the chunk cache,
    /// whatever the terms add up to.
    pub fn for_each_resolved(&self, jobs: &mut [(u32, usize)], each: &mut dyn FnMut(usize, &[u8])) {
        let ri = self.meta.restart_interval as usize;
        if ri == 0 {
            return;
        }
        let tc = self.meta.term_count;
        // Sort by id: chunks and runs are contiguous ascending id ranges, so
        // this groups jobs by chunk and by run in one pass.
        jobs.sort_unstable_by_key(|&(id, _)| id);
        // Partition the sorted jobs into contiguous per-chunk segments
        // `(chunk, [start, end))`. Every job of a chunk is one contiguous slice
        // (chunks are ascending id ranges, `jobs` is id-sorted). Absent (id
        // `ABSENT` = 0) and out-of-range (`id > tc`) ids sort to the ends and
        // belong to no chunk — they form no segment, so their slots stay None,
        // exactly as `term(id) == None` leaves them.
        let mut segments: Vec<(usize, usize, usize)> = Vec::new();
        let mut i = 0;
        while i < jobs.len() {
            let id0 = jobs[i].0;
            if id0 == ABSENT || id0 > tc {
                i += 1;
                continue;
            }
            let Some(ci) = self.chunk_of_run((id0 - 1) as u64 / ri as u64) else {
                i += 1;
                continue;
            };
            let start = i;
            i += 1;
            while i < jobs.len() {
                let id = jobs[i].0;
                if id == ABSENT || id > tc {
                    i += 1;
                    continue;
                }
                if self.chunk_of_run((id - 1) as u64 / ri as u64) != Some(ci) {
                    break; // first id of the next chunk
                }
                i += 1;
            }
            segments.push((ci, start, i));
        }
        if segments.is_empty() {
            return;
        }
        self.decode_and_walk(&segments, jobs, each, ri, tc);
    }

    /// Fault each segment's chunk and fill its slots. The chunk decodes are
    /// independent and CPU-bound (zstd), so with the `parallel` feature a group
    /// whose chunks are **not yet resident** is decoded concurrently on a
    /// bounded pool before its (serial) fill; without it, one at a time — the
    /// exact behavior this refactor extracted. Either way each chunk is faulted
    /// once and its slots filled in segment order, so the output is byte-for-byte
    /// identical.
    ///
    /// **Parallel decode runs only where there is decode work.** A group whose
    /// chunks are already resident (a generous `--memory-budget-mb` after the
    /// window prefetch warmed them, or a chunk re-touched by a later window) is
    /// walked serially with **no** parallel dispatch — so the single-pass /
    /// large-budget export keeps its serial speed and the rayon fan-out only
    /// pays for itself in the tight-budget regime, where the whole dictionary
    /// does not fit and chunks are genuinely re-decoded. Skipping the dispatch
    /// on cache-warm windows is what keeps a large budget from regressing.
    ///
    /// The bound matters for `--memory-budget-mb`: a decoding group holds at
    /// most [`PAR_DECODE_FANOUT`] decoded bodies at once (a small constant,
    /// independent of the window size or the budget) and each is held behind its
    /// cache `Arc` for the group's fill — so even a budget that evicts a body
    /// the moment it lands cannot force a re-decode before the fill consumes it.
    /// The decode runs on a small dedicated pool ([`decode_pool`]), so the number
    /// of worker threads (and their allocator arenas) is bounded regardless of
    /// the machine's core count.
    #[cfg(all(feature = "parallel", not(target_arch = "wasm32")))]
    fn decode_and_walk(
        &self,
        segments: &[(usize, usize, usize)],
        jobs: &[(u32, usize)],
        each: &mut dyn FnMut(usize, &[u8]),
        ri: usize,
        tc: u32,
    ) {
        use rayon::prelude::*;
        for group in segments.chunks(PAR_DECODE_FANOUT) {
            let has_miss = group
                .iter()
                .any(|&(ci, _, _)| !self.cache.contains((self.section_index, ci as u32)));
            if has_miss {
                // Real decode work: fault this group's chunks in parallel on the
                // bounded pool (order preserved so each entry lines up with its
                // segment), then fill serially. A failed fault yields `None`
                // (recorded in `self.failed`), same as the serial path.
                let entries: Vec<Option<Arc<CacheEntry>>> = decode_pool().install(|| {
                    group
                        .par_iter()
                        .map(|&(ci, _, _)| self.chunk_entry(ci))
                        .collect()
                });
                for (&(ci, s, e), entry) in group.iter().zip(entries) {
                    if let Some(entry) = entry {
                        self.walk_chunk(ci, &entry, &jobs[s..e], each, ri, tc);
                    }
                }
            } else {
                // Cache-warm: no decode to parallelize, so avoid the dispatch.
                for &(ci, s, e) in group {
                    if let Some(entry) = self.chunk_entry(ci) {
                        self.walk_chunk(ci, &entry, &jobs[s..e], each, ri, tc);
                    }
                }
            }
        }
    }

    /// Serial fallback: builds without the `parallel` feature, and every wasm
    /// build (the threaded browser engine included: a chunk fault is a read of
    /// the file, and a `Blob` read belongs to one thread; see `par_agg`). Fault
    /// and walk one chunk at a time.
    #[cfg(not(all(feature = "parallel", not(target_arch = "wasm32"))))]
    fn decode_and_walk(
        &self,
        segments: &[(usize, usize, usize)],
        jobs: &[(u32, usize)],
        each: &mut dyn FnMut(usize, &[u8]),
        ri: usize,
        tc: u32,
    ) {
        for &(ci, s, e) in segments {
            if let Some(entry) = self.chunk_entry(ci) {
                self.walk_chunk(ci, &entry, &jobs[s..e], each, ri, tc);
            }
        }
    }

    /// Hand over the terms of the jobs owned by one chunk: `chunk_jobs` is the
    /// id-sorted slice of `(id, slot)` jobs that all live in chunk `ci`, and
    /// `entry` is that chunk's already-faulted body. Walks the chunk's
    /// front-coded runs once each, forward, picking off every requested id as
    /// the decode passes it — the single-pass twin of `term(id)`, calling
    /// `each(slot, bytes)` with exactly the bytes `term(id)` decodes for each
    /// id and skipping a job where `term(id)` is None (a malformed run entry,
    /// past which no larger id in that run decodes).
    fn walk_chunk(
        &self,
        ci: usize,
        entry: &CacheEntry,
        chunk_jobs: &[(u32, usize)],
        each: &mut dyn FnMut(usize, &[u8]),
        ri: usize,
        tc: u32,
    ) {
        let bytes: &[u8] = entry.body();
        let mut k = 0;
        while k < chunk_jobs.len() {
            let id = chunk_jobs[k].0;
            if id == ABSENT || id > tc {
                k += 1;
                continue;
            }
            let run = (id - 1) as u64 / ri as u64;
            // Decode this run's restart entry. Any failure here means
            // `term(id)` is None for the whole run — skip every job in it.
            let run_start = self.run_off_in_chunk(ci, run, entry, ri).and_then(|off| {
                let mut buf = Vec::new();
                run_entry_into(bytes, off, &mut buf).map(|pos| (buf, pos))
            });
            let Some((mut buf, mut pos)) = run_start else {
                while k < chunk_jobs.len() {
                    let id = chunk_jobs[k].0;
                    if id == ABSENT || id > tc {
                        k += 1;
                        continue;
                    }
                    if (id - 1) as u64 / ri as u64 != run {
                        break;
                    }
                    k += 1;
                }
                continue;
            };
            // `buf` holds the run's term #`cur_step`; advance monotonically.
            let mut cur_step = 0usize;
            let mut broken = false;
            while k < chunk_jobs.len() {
                let id = chunk_jobs[k].0;
                if id == ABSENT || id > tc {
                    k += 1;
                    continue;
                }
                if (id - 1) as u64 / ri as u64 != run {
                    break; // next run
                }
                let steps = (id - 1) as usize % ri;
                if !broken {
                    while cur_step < steps {
                        match entry_into(bytes, pos, &mut buf) {
                            Some(next) => {
                                pos = next;
                                cur_step += 1;
                            }
                            None => {
                                // Malformed past this point: `term(id)` is None
                                // here and for every larger id in the run (they
                                // all decode through this entry).
                                broken = true;
                                break;
                            }
                        }
                    }
                    if !broken && cur_step == steps {
                        each(chunk_jobs[k].1, &buf);
                    }
                }
                k += 1;
            }
        }
    }

    /// The chunk [`id`](Self::id) would fault to look `term` up — its routing
    /// on the (resident) chunk directory, without touching a chunk body. `None`
    /// for an empty section, or a term that sorts before the first chunk.
    pub(crate) fn chunk_for_term(&self, term: &str) -> Option<usize> {
        self.chunks
            .chunk_for_term(&self.order.probe(term.as_bytes()))
    }

    /// The leaf directory block that routes `term` to a chunk, without reading
    /// it. `None` on a section whose directory is resident (nothing to fault).
    pub(crate) fn leaf_for_term(&self, term: &str) -> Option<usize> {
        match &self.chunks {
            ChunkDir::Leafed(l) if l.total > 0 => {
                l.leaf_of_term(&self.order.probe(term.as_bytes()))
            }
            _ => None,
        }
    }

    /// The leaf directory block that routes term `id` (1-based, section-local)
    /// to a chunk, without reading it. `None` on a resident directory or an
    /// id out of range.
    pub(crate) fn leaf_of_id(&self, id: u32) -> Option<usize> {
        self.leaf_of_id_u64(id as u64)
    }

    pub(crate) fn leaf_of_id_u64(&self, id: u64) -> Option<usize> {
        if id == 0 || id > self.term_count_u64 {
            return None;
        }
        match &self.chunks {
            ChunkDir::Leafed(l) => l.leaf_of_run((id - 1) / self.meta.restart_interval as u64),
            ChunkDir::Full(_) => None,
        }
    }

    /// How many chunks the section has.
    pub(crate) fn chunk_total(&self) -> usize {
        self.chunks.len()
    }

    /// Every leaf index of a leafed directory (none when it is resident).
    pub(crate) fn all_leaves(&self) -> Vec<usize> {
        self.leaf_dir()
            .map_or_else(Vec::new, |l| (0..l.leaves.len()).collect())
    }

    /// This section's leaf directory, when it faults its leaves on demand.
    pub(crate) fn leaf_dir(&self) -> Option<&LeafedChunks> {
        match &self.chunks {
            ChunkDir::Leafed(l) => Some(l),
            ChunkDir::Full(_) => None,
        }
    }

    /// How many terms of this section sort (in its order) before `bound`: the
    /// routed chunk is the only one the boundary can lie in (every term of an
    /// earlier chunk sorts before its routing key, every term of a later one at
    /// or after the next key), so this faults that one chunk and binary-searches
    /// its ids. `None` when a chunk cannot be read.
    pub(crate) fn rank(&self, bound: &str) -> Option<u32> {
        self.rank_via(bound, &|id| self.term(id))
    }

    /// [`rank`](Self::rank) with the term of an id read by `term_of`: how a
    /// chunk with no stored body is searched.
    pub(crate) fn rank_via(
        &self,
        bound: &str,
        term_of: &dyn Fn(u32) -> Option<String>,
    ) -> Option<u32> {
        let r = self.rank_via_u64(bound, &|id| term_of(u32::try_from(id).ok()?))?;
        u32::try_from(r).ok()
    }

    pub(crate) fn rank_via_u64(
        &self,
        bound: &str,
        term_of: &dyn Fn(u64) -> Option<String>,
    ) -> Option<u64> {
        let probe = self.order.probe(bound.as_bytes());
        let tc = self.term_count_u64;
        let ri = self.meta.restart_interval as u64;
        if tc == 0 || ri == 0 {
            return Some(0);
        }
        let Some(ci) = self.chunk_for_term(bound) else {
            return Some(0); // `bound` sorts before the first chunk's key
        };
        // Ids of chunk `ci`: its first run's first id up to the id before the
        // next chunk's first run (or the last id).
        let first = (self.chunks.get(ci)?.first_run.checked_mul(ri)? + 1).min(tc + 1);
        let last = match self.chunks.next_first_run(ci) {
            Some(next) => next.checked_mul(ri)?.min(tc),
            None => tc,
        };
        // The first id in [first, last] whose term is >= bound (last + 1 if none).
        let (mut lo, mut hi) = (first, last + 1);
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let term = term_of(mid)?;
            if probe.cmp_stored(term.as_bytes()) == std::cmp::Ordering::Less {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        Some(lo - 1)
    }

    /// Does this section fault chunk bodies in on demand (a lazy or ranged
    /// open), rather than hold them all resident?
    pub(crate) fn faults_chunks(&self) -> bool {
        self.loader.is_some()
    }

    /// Resolve `term` to its ID. Chunk-level binary search runs on the (local)
    /// chunk directory, so this also costs at most one chunk fault.
    pub fn id(&self, term: &str) -> Option<u32> {
        match self.lookup(term) {
            Lookup::Found(id) => Some(id),
            Lookup::Absent | Lookup::Elided { .. } => None,
        }
    }

    /// 64-bit twin of [`Self::id`].
    pub fn id_u64(&self, term: &str) -> Option<u64> {
        match self.lookup_u64(term) {
            Lookup64::Found(id) => Some(id),
            Lookup64::Absent | Lookup64::Elided { .. } => None,
        }
    }

    /// [`id`](Self::id), telling a term that routes to a chunk the file does
    /// not store from one that is absent.
    pub fn lookup(&self, term: &str) -> Lookup {
        match self.lookup_u64(term) {
            Lookup64::Found(id) => u32::try_from(id).map_or(Lookup::Absent, Lookup::Found),
            Lookup64::Absent => Lookup::Absent,
            Lookup64::Elided { first, last } => match (u32::try_from(first), u32::try_from(last)) {
                (Ok(first), Ok(last)) => Lookup::Elided { first, last },
                _ => Lookup::Absent,
            },
        }
    }

    /// 64-bit twin of [`Self::lookup`].
    pub fn lookup_u64(&self, term: &str) -> Lookup64 {
        self.lookup_inner_u64(term).unwrap_or(Lookup64::Absent)
    }

    /// Look up a string literal under both of its spellings in one search:
    /// `lo` is the plain one (`"x"`), `hi` the typed one
    /// (`"x"^^xsd:string`). Returns `lo`'s id, and `hi`'s when this search
    /// settled it (`None`: not settled, look `hi` up on its own).
    ///
    /// In the SPARQL order the two are neighbours: the same lexical form,
    /// datatype rank and tag, then the token, and the plain token is a prefix
    /// of the typed one. So the search for `lo` ends on `hi` or proves it
    /// absent, unless it ends at the edge of a run. A lookup that missed
    /// under one spelling used to search every section again for the other;
    /// a `BIND` of a new string is always such a miss. In the byte order
    /// other terms sort between the two (`"x"@en`), and nothing is settled.
    pub(crate) fn lookup_pair(&self, lo: &str, hi: &str) -> (Option<u32>, Option<Option<u32>>) {
        let settled = if self.order == TermOrder::Sparql {
            self.lookup_pair_inner(lo, hi)
        } else {
            None
        };
        settled.unwrap_or_else(|| (self.id(lo), None))
    }

    /// `None`: the search could not be made this way (an elided chunk, a
    /// term before its chunk's first, a failed read); the caller looks each
    /// spelling up on its own.
    #[allow(clippy::type_complexity)]
    fn lookup_pair_inner(&self, lo: &str, hi: &str) -> Option<(Option<u32>, Option<Option<u32>>)> {
        if self.chunks.is_empty() {
            return None;
        }
        let ri = self.meta.restart_interval as usize;
        let probe = self.order.probe(lo.as_bytes());
        let ci = self.chunks.chunk_for_term(&probe)?;
        if self.is_elided(ci) {
            return None;
        }
        let first_run = self.chunks.get(ci)?.first_run;
        let entry = self.chunk_entry(ci)?;
        let bytes: &[u8] = entry.body();
        let run_end = self.run_end_of_chunk(ci, &entry, ri);
        let mut buf = Vec::new();
        let (mut a, mut b) = (first_run, run_end);
        while a < b {
            let mid = (a + b) / 2;
            let off = self.run_off_in_chunk(ci, mid, &entry, ri)?;
            run_entry_into(bytes, off, &mut buf)?;
            if probe.cmp_stored(&buf) != std::cmp::Ordering::Greater {
                a = mid + 1;
            } else {
                b = mid;
            }
        }
        if a == first_run {
            // `lo` sorts before the chunk's first term, which may be `hi`.
            return None;
        }
        let run = a - 1;
        let off = self.run_off_in_chunk(ci, run, &entry, ri)?;
        let mut pos = run_entry_into(bytes, off, &mut buf)?;
        let ri_u64 = self.meta.restart_interval as u64;
        let base_id = u32::try_from(run.checked_mul(ri_u64)?.checked_add(1)?).ok()?;
        let rem = self
            .term_count_u64
            .saturating_sub(run.saturating_mul(ri_u64));
        let run_len = ri_u64.min(rem) as u32;
        for step in 0..run_len {
            let id = base_id.checked_add(step)?;
            match probe.cmp_stored(&buf) {
                std::cmp::Ordering::Equal => {
                    // `hi` is the next term of the section, or not in it.
                    if step + 1 < run_len {
                        entry_into(bytes, pos, &mut buf)?;
                        let next = (buf.as_slice() == hi.as_bytes()).then_some(id + 1);
                        return Some((Some(id), Some(next)));
                    }
                    return Some((Some(id), None));
                }
                // The first term past `lo`: `hi`, or `hi` is absent too.
                std::cmp::Ordering::Greater => {
                    let here = (buf.as_slice() == hi.as_bytes()).then_some(id);
                    return Some((None, Some(here)));
                }
                std::cmp::Ordering::Less => {}
            }
            if step + 1 < run_len {
                pos = entry_into(bytes, pos, &mut buf)?;
            }
        }
        // Past the run's last term: `lo` is absent, `hi` may open the next run.
        Some((None, None))
    }

    fn lookup_inner_u64(&self, term: &str) -> Option<Lookup64> {
        if self.chunks.is_empty() {
            return None;
        }
        let ri_u64 = self.meta.restart_interval as u64;
        if ri_u64 == 0 {
            return None;
        }
        let ri = self.meta.restart_interval as usize;
        // Pick the chunk: the last one whose ROUTING KEY is <= `term` (the
        // single local chunk skips the search — its key is unset).
        let probe = self.order.probe(term.as_bytes());
        let ci = self.chunks.chunk_for_term(&probe)?;
        let first_run = self.chunks.get(ci)?.first_run;
        if self.is_elided(ci) {
            let (first, last) = self.chunk_ids_u64(ci)?;
            return Some(Lookup64::Elided { first, last });
        }
        let entry = self.chunk_entry(ci)?;
        let bytes: &[u8] = entry.body();

        // Binary search this chunk's runs by their first (full) term.
        let run_end = self.run_end_of_chunk(ci, &entry, ri);
        let mut buf = Vec::new();
        let mut lo = first_run;
        let mut hi = run_end;
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            let off = self.run_off_in_chunk(ci, mid, &entry, ri)?;
            run_entry_into(bytes, off, &mut buf)?;
            if probe.cmp_stored(&buf) != std::cmp::Ordering::Greater {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if lo == first_run {
            return None;
        }
        let run = lo - 1;
        let off = self.run_off_in_chunk(ci, run, &entry, ri)?;
        let mut pos = run_entry_into(bytes, off, &mut buf)?;
        let base_id = run.checked_mul(ri_u64)?.checked_add(1)?;
        // saturating_sub: corrupt metadata must not underflow-panic.
        let run_len = ri_u64.min(
            self.term_count_u64
                .saturating_sub(run.saturating_mul(ri_u64)),
        );
        for step in 0..run_len {
            match probe.cmp_stored(&buf) {
                std::cmp::Ordering::Equal => return Some(Lookup64::Found(base_id + step)),
                std::cmp::Ordering::Greater => return None,
                std::cmp::Ordering::Less => {}
            }
            if step + 1 < run_len {
                pos = entry_into(bytes, pos, &mut buf)?;
            }
        }
        None
    }

    /// The full serialized section (header + body), for the file writer. The
    /// local single-chunk case returns the stored bytes; a chunked section
    /// re-assembles them (header re-encoded from the metadata).
    pub fn raw_section_bytes(&self) -> Vec<u8> {
        if self.chunks.len() == 1 && self.chunks.get(0).is_some_and(|c| c.body_start == 0) {
            if let Some(entry) = self.cache.get((self.section_index, 0)) {
                return entry.body().to_vec();
            }
        }
        let mut out = encode_section_header(&self.meta);
        for ci in 0..self.chunks.len() {
            if let Some(entry) = self.chunk_entry(ci) {
                out.extend_from_slice(entry.body());
            }
        }
        out
    }
}

/// Re-encode a section header (term_count, interval, restart table) from its
/// parsed metadata — the inverse of [`parse_meta`]. Restart offsets are stored
/// body-relative on disk; `meta` holds them absolute, so the body start is
/// re-derived as the first run's offset.
pub fn encode_section_header(meta: &SectionMeta) -> Vec<u8> {
    let body_start = meta.restart_offsets.first().copied().unwrap_or(0);
    let mut out = Vec::new();
    write_uvarint(&mut out, meta.term_count as u64);
    write_uvarint(&mut out, meta.restart_interval as u64);
    write_uvarint(&mut out, meta.restart_offsets.len() as u64);
    for off in &meta.restart_offsets {
        write_uvarint(&mut out, off.saturating_sub(body_start));
    }
    out
}

/// A parsed, read-only dictionary section (parses its metadata on construction).
pub struct DictSection<'a> {
    bytes: &'a [u8],
    meta: SectionMeta,
}

impl<'a> DictSection<'a> {
    pub fn parse(bytes: &'a [u8]) -> Result<Self, DictError> {
        Ok(Self {
            bytes,
            meta: parse_meta(bytes)?,
        })
    }

    pub fn len(&self) -> u32 {
        self.meta.term_count
    }

    pub fn is_empty(&self) -> bool {
        self.meta.term_count == 0
    }

    /// Resolve `id` (1-based) to its term, or `None` if out of range.
    pub fn term(&self, id: u32) -> Option<String> {
        section_term(self.bytes, &self.meta, id)
    }

    /// Resolve `term` to its ID, or `None` if absent.
    pub fn id(&self, term: &str) -> Option<u32> {
        section_id(self.bytes, &self.meta, term)
    }
}

fn common_prefix_len(a: &str, b: &str) -> usize {
    a.bytes().zip(b.bytes()).take_while(|(x, y)| x == y).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Build a *lite* (empty section-wide restart table), genuinely multi-chunk
    /// [`ChunkedSection`] from `terms`: the exact shape a ranged open produces,
    /// so `resolve_into`'s per-chunk run-table branch and its cross-chunk /
    /// cross-run walk are all exercised. `runs_per_chunk` chops the runs into
    /// several chunks regardless of size, so a tiny fixture still spans many.
    fn lite_multichunk(terms: &[&str], ri: u32, runs_per_chunk: usize) -> (ChunkedSection, u32) {
        let mut b = DictSectionBuilder::new().with_restart_interval(ri);
        for t in terms {
            b.push(*t);
        }
        let raw = b.build();
        let full_meta = parse_meta(&raw).unwrap();
        let n_runs = full_meta.restart_offsets.len();
        let mut chunks = Vec::new();
        let mut bodies: Vec<Vec<u8>> = Vec::new();
        let mut r = 0;
        while r < n_runs {
            let first_run = r;
            let start = full_meta.restart_offsets[r] as usize;
            let r2 = (r + runs_per_chunk).min(n_runs);
            let end = if r2 < n_runs {
                full_meta.restart_offsets[r2] as usize
            } else {
                raw.len()
            };
            chunks.push(SectionChunk::new(first_run, Vec::new(), start as u64));
            bodies.push(raw[start..end].to_vec());
            r = r2;
        }
        assert!(chunks.len() > 1, "fixture must be multi-chunk");
        // Lite: no section-wide restart table -> run offsets come from each
        // decoded chunk body, cached in its cache entry (the ranged path).
        let lite_meta = SectionMeta {
            term_count: full_meta.term_count,
            restart_interval: full_meta.restart_interval,
            restart_offsets: Vec::new(),
        };
        let loader: ChunkLoader = Box::new(move |ci| bodies.get(ci).cloned());
        let sec = ChunkedSection::from_parts(
            lite_meta,
            chunks,
            Some(loader),
            ChunkCache::unlimited_arc(),
            0,
        );
        (sec, full_meta.term_count)
    }

    /// The windowed batch resolver must fill exactly what a per-id `term()`
    /// would, for a scrambled, duplicated, out-of-range id set spread across
    /// many chunks and runs — the byte-identity guarantee `dump_filtered_each`
    /// rests on (phase 1). Also cross-checked against the ground-truth
    /// `section_term` decoder.
    #[test]
    fn resolve_into_matches_term_across_chunks_and_runs() {
        // Shared prefixes (front-coding), a long literal (a run that dwarfs its
        // neighbors), blank nodes — 240 distinct terms.
        let owned: Vec<String> = (0..240)
            .map(|i| match i % 4 {
                0 => format!("<http://example.org/entity/{i:05}>"),
                1 => format!("<http://example.org/entity/{i:05}/sub/leaf>"),
                2 => format!("\"literal value {} padded {}\"", i, "x".repeat(i % 50)),
                _ => format!("_:b{i:05}"),
            })
            .collect();
        let terms: Vec<&str> = owned.iter().map(String::as_str).collect();

        for (ri, rpc) in [(1u32, 5usize), (4, 3), (16, 2)] {
            let (sec, count) = lite_multichunk(&terms, ri, rpc);
            let raw = {
                let mut b = DictSectionBuilder::new().with_restart_interval(ri);
                for t in &terms {
                    b.push(*t);
                }
                b.build()
            };
            let full_meta = parse_meta(&raw).unwrap();

            // A scrambled probe set: every id once, a run of duplicates, some
            // out-of-range ids (0 and past the end) that must stay `None`.
            let mut probe: Vec<u32> = (1..=count).collect();
            probe.extend([1, 1, count, count, ABSENT, count + 3, count + 100]);
            // Deterministic shuffle so chunk order != probe order.
            let mut state = 0xDEAD_BEEF_1234_5678u64;
            for k in (1..probe.len()).rev() {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                probe.swap(k, (state % (k as u64 + 1)) as usize);
            }

            let mut jobs: Vec<(u32, usize)> = probe.iter().map(|&id| (id, 0)).collect();
            for (slot, j) in jobs.iter_mut().enumerate() {
                j.1 = slot;
            }
            let mut out: Vec<Option<String>> = vec![None; probe.len()];
            sec.resolve_into(&mut jobs, &mut out);

            for (slot, &id) in probe.iter().enumerate() {
                let via_term = sec.term(id);
                assert_eq!(
                    out[slot], via_term,
                    "resolve_into(id={id}) != term(id) at ri={ri} rpc={rpc}"
                );
                // Ground truth for in-range ids.
                let truth = section_term(&raw, &full_meta, id);
                assert_eq!(out[slot], truth, "resolve_into(id={id}) != section_term");
            }
        }
    }

    fn sample() -> Vec<String> {
        // Deliberately unsorted, with shared prefixes and a duplicate.
        [
            "http://ex.org/Alice",
            "http://ex.org/Bob",
            "http://ex.org/Alan",
            "http://ex.org/knows",
            "http://ex.org/Alice", // dup
            "zeta",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect()
    }

    #[test]
    fn round_trip_all_ids_and_terms() {
        for r in [1u32, 2, 16, 1000] {
            let mut b = DictSectionBuilder::new().with_restart_interval(r);
            for t in sample() {
                b.push(t);
            }
            let bytes = b.build();
            let sec = DictSection::parse(&bytes).unwrap();

            // Expected sorted unique set.
            let mut expected = sample();
            expected.sort();
            expected.dedup();
            assert_eq!(sec.len() as usize, expected.len());

            for (i, term) in expected.iter().enumerate() {
                let id = (i + 1) as u32;
                assert_eq!(
                    sec.term(id).as_deref(),
                    Some(term.as_str()),
                    "term({id}) r={r}"
                );
                assert_eq!(sec.id(term), Some(id), "id({term}) r={r}");
            }
        }
    }

    #[test]
    fn lookups_for_absent_terms() {
        let mut b = DictSectionBuilder::new();
        for t in sample() {
            b.push(t);
        }
        let bytes = b.build();
        let sec = DictSection::parse(&bytes).unwrap();
        assert_eq!(sec.id("aaa-before-everything"), None);
        assert_eq!(sec.id("zzz-after-everything"), None);
        assert_eq!(sec.id("http://ex.org/Alic"), None); // prefix, not present
        assert_eq!(sec.term(0), None);
        assert_eq!(sec.term(9999), None);
    }

    /// Property-style stress of the front-coded decode paths: a large
    /// deterministic-pseudo-random term pool (IRIs with heavy shared prefixes,
    /// literals, blank nodes — duplicates likely) must round-trip every id and
    /// term across restart intervals, and near-miss probes (a stored term ± a
    /// suffix/truncation, including run-boundary terms) must resolve to `None`.
    /// Term resolution is the engine's hot path, so this is the test that
    /// guards the buffer-reuse decode.
    #[test]
    fn randomized_round_trip_and_near_misses_across_restart_intervals() {
        let mut state = 0x9E37_79B9_7F4A_7C15u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        let pool: Vec<String> = (0..1500)
            .map(|i| {
                let n = next();
                match n % 4 {
                    0 => format!("<http://example.org/entity/{n:x}>"),
                    1 => format!("\"literal value {} with spaces\"", n % 300), // dups likely
                    2 => format!("<http://example.org/entity/{}/sub/{i}>", n % 64), // long shared prefixes
                    _ => format!("_:b{}", n % 256),
                }
            })
            .collect();
        let mut expected = pool.clone();
        expected.sort();
        expected.dedup();

        for r in [1u32, 3, 16, 64] {
            let mut b = DictSectionBuilder::new().with_restart_interval(r);
            for t in &pool {
                b.push(t.clone());
            }
            let bytes = b.build();
            let sec = DictSection::parse(&bytes).unwrap();
            assert_eq!(sec.len() as usize, expected.len(), "r={r}");

            for (i, term) in expected.iter().enumerate() {
                let id = (i + 1) as u32;
                assert_eq!(
                    sec.term(id).as_deref(),
                    Some(term.as_str()),
                    "term({id}) r={r}"
                );
                assert_eq!(sec.id(term), Some(id), "id({term}) r={r}");
            }
            // Near misses around run boundaries (and a sample of the rest):
            // an appended suffix or a truncation is never a stored term unless
            // it happens to collide with one.
            for (i, term) in expected.iter().enumerate() {
                let near_boundary = (i as u32) % r <= 1;
                if !near_boundary && i % 37 != 0 {
                    continue;
                }
                let longer = format!("{term}\u{1}");
                assert_eq!(sec.id(&longer), None, "near-miss long r={r}");
                let mut shorter = term.clone();
                shorter.pop();
                if !shorter.is_empty() && expected.binary_search(&shorter).is_err() {
                    assert_eq!(sec.id(&shorter), None, "near-miss short {shorter:?} r={r}");
                }
            }
            assert_eq!(sec.term(expected.len() as u32 + 1), None, "past-end r={r}");
        }
    }
}
