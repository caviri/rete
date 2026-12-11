//! Pure-Rust Fast Static Symbol Table (FSST) compression for dictionary chunks
//! (`CODEC_FSST_ZSTD = 2`, `--dict-codec fsst`).
//!
//! Standard dictionary chunks (`64 KiB` zstd) amortize zstd's sliding window
//! well, but a cold point lookup (HTTP `Range`, object storage, or browser
//! `fetch`) must transfer and decompress a whole `64 KiB` chunk to resolve one
//! IRI or literal. Cutting chunks down to `4–8 KiB` (`--dict-chunk-kib 4`)
//! shrinks cold lookup amplification by `8×–16×`, at the cost of starving
//! standalone per-chunk zstd of cross-chunk dictionary state.
//!
//! FSST (Boncz, Neumann, Viktorov — VLDB 2020) replaces frequent `1..=8`-byte
//! substrings (`"http://"`, `"XMLSchema#"`, `".org/"`, common UTF-8 runs) with
//! single-byte symbol codes `0x00..=0xFE`, reserving `0xFF` as the single-byte
//! literal escape (`[0xFF, raw_byte]`). We train one deterministic [`SymbolTable`]
//! per dictionary section over evenly spaced windows of the section body, then
//! prune unused symbols per chunk so `4–8 KiB` micro-chunks carry only the
//! symbols they actually reference.
//!
//! ## Chunk Frame Layout (`CODEC_FSST_ZSTD = 2`)
//!
//! Every encoded chunk is self-framing so any chunk can be decoded
//! independently in O(chunk) memory without external metadata:
//!
//! - `0x00` (`MODE_RAW`): `[0x00][raw_bytes...]` — raw passthrough when an
//!   incompressible or tiny chunk does not shrink.
//! - `0x01` (`MODE_FSST`): `[0x01][uvarint raw_len][len_counts: 8B][sym_bytes][codes]`
//!   — pure FSST without zstd (always available, including `--no-default-features`
//!   and `wasm32`, and chosen whenever smaller than zstd-wrapped FSST).
//! - `0x02` (`MODE_FSST_ZSTD`): `[0x02][uvarint raw_len][zstd_frame([len_counts: 8B][sym_bytes][codes])]`
//!   — FSST codes entropy-coded with zstd (encoded when `feature = "compression"`
//!   is active and shrinks the chunk further; decoded via `zstd` natively or
//!   pure-Rust `ruzstd` on `wasm32` / `--no-default-features`).

use std::collections::HashMap;
use std::io::Read;

use crate::file::FileError;
use crate::varint::{read_uvarint, write_uvarint};

/// Escape byte in an FSST code stream: followed by one literal raw byte.
pub const ESCAPE_CODE: u8 = 0xFF;

/// Maximum number of symbols in an FSST symbol table (`0x00..=0xFE`).
pub const MAX_SYMBOLS: usize = 255;

/// Longest symbol an FSST table entry may hold, in bytes.
pub const MAX_SYM_LEN: usize = 8;

/// Total sample byte budget per dictionary section during [`SymbolTable::train`].
const SAMPLE_BUDGET: usize = 32 * 1024;
/// Number of evenly spaced sample windows when a section exceeds [`SAMPLE_BUDGET`].
const SAMPLE_WINDOWS: usize = 32;
/// Length of each sample window, in bytes (`SAMPLE_WINDOWS * SAMPLE_WINDOW_LEN == SAMPLE_BUDGET`).
const SAMPLE_WINDOW_LEN: usize = 1024;
/// Iterative bottom-up FSST symbol-merging passes.
const TRAIN_ROUNDS: usize = 4;

const MODE_RAW: u8 = 0x00;
const MODE_FSST: u8 = 0x01;
const MODE_FSST_ZSTD: u8 = 0x02;

/// Number of hash buckets in [`SymbolTable`]'s 2-byte prefix accelerator.
const HASH_BUCKETS: usize = 512;
const NO_SYM: u8 = 0xFF;

/// Compact `1..=8`-byte symbol value used during training and encoding.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct Sym {
    bytes: [u8; MAX_SYM_LEN],
    len: u8,
}

impl Sym {
    #[inline]
    fn from_slice(s: &[u8]) -> Self {
        debug_assert!(!s.is_empty() && s.len() <= MAX_SYM_LEN);
        let mut bytes = [0u8; MAX_SYM_LEN];
        bytes[..s.len()].copy_from_slice(s);
        Sym {
            bytes,
            len: s.len() as u8,
        }
    }

    #[inline]
    fn as_slice(&self) -> &[u8] {
        &self.bytes[..self.len as usize]
    }
}

impl Ord for Sym {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.len
            .cmp(&other.len)
            .then_with(|| self.as_slice().cmp(other.as_slice()))
    }
}

impl PartialOrd for Sym {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[inline]
fn hash_prefix2(b0: u8, b1: u8) -> usize {
    (((b0 as usize).wrapping_mul(257)) ^ ((b1 as usize).wrapping_mul(17))) & (HASH_BUCKETS - 1)
}

/// A trained Fast Static Symbol Table (up to 255 `1..=8`-byte symbols).
///
/// Immutable and `Send + Sync` once trained, so chunks of a dictionary section
/// can encode with it concurrently across Rayon worker threads.
#[derive(Clone)]
pub struct SymbolTable {
    syms: Vec<Sym>,
    len_counts: [u8; MAX_SYM_LEN],
    /// Direct lookup for 1-byte symbols (`NO_SYM = 0xFF` when absent).
    one_byte: [u8; 256],
    /// Bucket heads for `2..=8`-byte symbols indexed by [`hash_prefix2`].
    /// Chains are ordered longest-symbol-first so the first match is greedy-optimal.
    bucket_head: [u8; HASH_BUCKETS],
    bucket_next: [u8; MAX_SYMBOLS],
}

impl std::fmt::Debug for SymbolTable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SymbolTable")
            .field("symbol_count", &self.syms.len())
            .field("len_counts", &self.len_counts)
            .finish()
    }
}

impl Default for SymbolTable {
    fn default() -> Self {
        Self::empty()
    }
}

impl SymbolTable {
    /// An empty symbol table (every byte encodes via [`ESCAPE_CODE`] or `MODE_RAW`).
    pub fn empty() -> Self {
        SymbolTable {
            syms: Vec::new(),
            len_counts: [0; MAX_SYM_LEN],
            one_byte: [NO_SYM; 256],
            bucket_head: [NO_SYM; HASH_BUCKETS],
            bucket_next: [NO_SYM; MAX_SYMBOLS],
        }
    }

    /// Number of symbols in this table (`0..=255`).
    pub fn len(&self) -> usize {
        self.syms.len()
    }

    /// Whether the table contains zero symbols.
    pub fn is_empty(&self) -> bool {
        self.syms.is_empty()
    }

    fn from_symbols(mut syms: Vec<Sym>) -> Self {
        syms.truncate(MAX_SYMBOLS);
        // Canonical FSST ordering: ascending length 1..=8, lexicographic within length.
        syms.sort();
        let mut len_counts = [0u8; MAX_SYM_LEN];
        let mut one_byte = [NO_SYM; 256];
        let mut bucket_head = [NO_SYM; HASH_BUCKETS];
        let mut bucket_next = [NO_SYM; MAX_SYMBOLS];

        // Insert in ascending length order by prepending to bucket_head so walking
        // each bucket visits symbols in descending length order (8 down to 2).
        for (idx, sym) in syms.iter().enumerate() {
            let code = idx as u8;
            len_counts[sym.len as usize - 1] += 1;
            if sym.len == 1 {
                one_byte[sym.bytes[0] as usize] = code;
            } else {
                let h = hash_prefix2(sym.bytes[0], sym.bytes[1]);
                bucket_next[idx] = bucket_head[h];
                bucket_head[h] = code;
            }
        }

        SymbolTable {
            syms,
            len_counts,
            one_byte,
            bucket_head,
            bucket_next,
        }
    }

    /// Deterministic non-overlapping `(offset, len)` windows sampled from a
    /// section body of `body_len` bytes. Both the in-memory and streaming
    /// external dictionary builders sample these exact windows so their outputs
    /// remain byte-identical.
    pub fn sample_windows(body_len: u64) -> Vec<(u64, usize)> {
        if body_len == 0 {
            return Vec::new();
        }
        if body_len <= SAMPLE_BUDGET as u64 {
            return vec![(0, body_len as usize)];
        }
        let stride = body_len / SAMPLE_WINDOWS as u64;
        (0..SAMPLE_WINDOWS)
            .map(|i| (i as u64 * stride, SAMPLE_WINDOW_LEN))
            .collect()
    }

    /// Train a [`SymbolTable`] deterministically from an in-memory section body.
    pub fn train_from_slice(body: &[u8]) -> Self {
        let wins = Self::sample_windows(body.len() as u64);
        let slices: Vec<&[u8]> = wins
            .iter()
            .map(|&(off, len)| &body[off as usize..off as usize + len])
            .collect();
        Self::train(&slices)
    }

    /// Train a [`SymbolTable`] deterministically from a forward-only stream of
    /// `body_len` bytes (used by `extbuild` so external and in-RAM builds train
    /// identical tables without holding the raw section in memory).
    pub fn train_from_reader(body_len: u64, reader: &mut dyn Read) -> std::io::Result<Self> {
        let wins = Self::sample_windows(body_len);
        let mut buf = Vec::with_capacity(SAMPLE_BUDGET.min(body_len as usize));
        let mut bounds: Vec<(usize, usize)> = Vec::with_capacity(wins.len());
        let mut pos = 0u64;
        let mut skip_scratch = [0u8; 8192];
        for (off, len) in wins {
            let mut to_skip = off.saturating_sub(pos);
            while to_skip > 0 {
                let step = (to_skip as usize).min(skip_scratch.len());
                reader.read_exact(&mut skip_scratch[..step])?;
                to_skip -= step as u64;
            }
            let start = buf.len();
            buf.resize(start + len, 0);
            reader.read_exact(&mut buf[start..start + len])?;
            bounds.push((start, start + len));
            pos = off + len as u64;
        }
        let slices: Vec<&[u8]> = bounds.iter().map(|&(s, e)| &buf[s..e]).collect();
        Ok(Self::train(&slices))
    }

    /// Train an FSST [`SymbolTable`] over `samples` via bottom-up iterative
    /// symbol concatenation (4 passes).
    pub fn train(samples: &[&[u8]]) -> Self {
        let total_bytes: usize = samples.iter().map(|s| s.len()).sum();
        if total_bytes == 0 {
            return Self::empty();
        }

        let mut table = Self::empty();
        let mut counts: HashMap<Sym, u32> = HashMap::with_capacity(2048);

        for _round in 0..TRAIN_ROUNDS {
            counts.clear();
            for &sample in samples {
                let mut pos = 0usize;
                let mut prev: Option<(usize, usize)> = None;
                while pos < sample.len() {
                    let (_, match_len) = table.find_longest(&sample[pos..]);
                    let step = match_len.max(1);
                    let cur_sym = Sym::from_slice(&sample[pos..pos + step]);
                    *counts.entry(cur_sym).or_insert(0) += 1;

                    // Candidate expansions from previous token into current token:
                    // 1) prev + first byte of current (smooth 1-byte growth), and
                    // 2) full concatenation prev + current capped at 8 bytes.
                    if let Some((p_off, p_len)) = prev {
                        if p_len < MAX_SYM_LEN {
                            let one_more = Sym::from_slice(&sample[p_off..p_off + p_len + 1]);
                            *counts.entry(one_more).or_insert(0) += 1;
                            let cat_len = (p_len + step).min(MAX_SYM_LEN);
                            if cat_len > p_len + 1 {
                                let cat = Sym::from_slice(&sample[p_off..p_off + cat_len]);
                                *counts.entry(cat).or_insert(0) += 1;
                            }
                        }
                    }
                    prev = Some((pos, step));
                    pos += step;
                }
            }

            // Score each candidate symbol:
            // - A 1-byte symbol replaces a 2-byte escape [0xFF, b] with 1 code byte (gain = count * 1).
            // - An L-byte symbol (L >= 2) compresses L raw bytes into 1 code byte (gain = count * L).
            // Filter out single-occurrence multi-byte noise that wouldn't pay for its own table entry.
            let mut scored: Vec<(u64, Sym)> = counts
                .iter()
                .filter_map(|(&sym, &cnt)| {
                    let l = sym.len as u64;
                    if l >= 2 && cnt < 2 {
                        return None;
                    }
                    let gain = (cnt as u64) * l;
                    (gain > l).then_some((gain, sym))
                })
                .collect();

            // Highest gain first; deterministic tie-break on canonical Sym order.
            scored.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
            let chosen: Vec<Sym> = scored
                .into_iter()
                .take(MAX_SYMBOLS)
                .map(|(_, s)| s)
                .collect();
            table = Self::from_symbols(chosen);
        }

        table
    }

    /// Find the longest matching symbol at the start of `input`.
    /// Returns `(code, matched_len)` or `(NO_SYM, 0)` if no symbol matches.
    #[inline]
    fn find_longest(&self, input: &[u8]) -> (u8, usize) {
        if input.len() >= 2 {
            let h = hash_prefix2(input[0], input[1]);
            let mut idx = self.bucket_head[h];
            while idx != NO_SYM {
                let sym = &self.syms[idx as usize];
                let l = sym.len as usize;
                if input.len() >= l && input[..l] == sym.bytes[..l] {
                    return (idx, l);
                }
                idx = self.bucket_next[idx as usize];
            }
        }
        if !input.is_empty() {
            let c = self.one_byte[input[0] as usize];
            if c != NO_SYM {
                return (c, 1);
            }
        }
        (NO_SYM, 0)
    }

    /// Encode `raw` into a self-framed `CODEC_FSST_ZSTD` chunk, pruning symbols
    /// unused by `raw` so micro-chunks (`4–8 KiB`) carry minimal header bytes,
    /// and choosing the smallest representation among `MODE_RAW`, `MODE_FSST`,
    /// and (when `feature = "compression"` is enabled) `MODE_FSST_ZSTD`.
    pub fn encode_chunk(&self, raw: &[u8]) -> Vec<u8> {
        let raw_passthrough = || {
            let mut out = Vec::with_capacity(1 + raw.len());
            out.push(MODE_RAW);
            out.extend_from_slice(raw);
            out
        };

        if raw.len() < 16 || self.syms.is_empty() {
            return raw_passthrough();
        }

        // First pass: greedy FSST encode + mark which symbols this chunk actually uses.
        let mut codes = Vec::with_capacity(raw.len());
        let mut used = [false; MAX_SYMBOLS];
        let mut pos = 0usize;
        while pos < raw.len() {
            let (code, len) = self.find_longest(&raw[pos..]);
            if code != NO_SYM {
                codes.push(code);
                used[code as usize] = true;
                pos += len;
            } else {
                codes.push(ESCAPE_CODE);
                codes.push(raw[pos]);
                pos += 1;
            }
        }

        // Prune unused symbols while preserving canonical length order (1..=8):
        // because `self.syms` is already sorted by length, filtering in order
        // preserves length grouping with a single prefix-sum code remap!
        let mut remap = [0u8; MAX_SYMBOLS];
        let mut pruned_counts = [0u8; MAX_SYM_LEN];
        let mut sym_bytes_len = 0usize;
        let mut next_code = 0u8;
        for (old_idx, sym) in self.syms.iter().enumerate() {
            if used[old_idx] {
                remap[old_idx] = next_code;
                next_code += 1;
                pruned_counts[sym.len as usize - 1] += 1;
                sym_bytes_len += sym.len as usize;
            }
        }

        if next_code == 0 {
            return raw_passthrough();
        }

        // Remap codes in place (skipping literal bytes immediately following ESCAPE_CODE).
        let mut i = 0usize;
        while i < codes.len() {
            let c = codes[i];
            if c == ESCAPE_CODE {
                i += 2;
            } else {
                codes[i] = remap[c as usize];
                i += 1;
            }
        }

        // Serialize FSST payload: [len_counts: 8B][sym_bytes][codes].
        let mut payload = Vec::with_capacity(MAX_SYM_LEN + sym_bytes_len + codes.len());
        payload.extend_from_slice(&pruned_counts);
        for (old_idx, sym) in self.syms.iter().enumerate() {
            if used[old_idx] {
                payload.extend_from_slice(sym.as_slice());
            }
        }
        payload.extend_from_slice(&codes);

        // Candidate 1: MODE_FSST ([0x01][uvarint raw_len][payload]).
        let mut best_mode = MODE_RAW;
        let mut best_body: Option<Vec<u8>> = None;
        let raw_framed_len = 1 + raw.len();

        let mut raw_len_varint = Vec::with_capacity(10);
        write_uvarint(&mut raw_len_varint, raw.len() as u64);

        let fsst_framed_len = 1 + raw_len_varint.len() + payload.len();
        if fsst_framed_len < raw_framed_len {
            best_mode = MODE_FSST;
            best_body = Some(payload.clone());
        }

        // Candidate 2: MODE_FSST_ZSTD ([0x02][uvarint raw_len][zstd(payload)]).
        #[cfg(feature = "compression")]
        {
            let level = crate::write_opts::zstd_level();
            let z = match crate::write_opts::frame_shape() {
                crate::write_opts::FrameShape::Stream => zstd::encode_all(&payload[..], level),
                crate::write_opts::FrameShape::Sized => zstd::bulk::compress(&payload, level),
            }
            .expect("zstd encode is infallible in-memory");
            let z_framed_len = 1 + raw_len_varint.len() + z.len();
            let cur_best = match &best_body {
                Some(b) => 1 + raw_len_varint.len() + b.len(),
                None => raw_framed_len,
            };
            if z_framed_len < cur_best {
                best_mode = MODE_FSST_ZSTD;
                best_body = Some(z);
            }
        }

        match best_body {
            Some(body) => {
                let mut out = Vec::with_capacity(1 + raw_len_varint.len() + body.len());
                out.push(best_mode);
                out.extend_from_slice(&raw_len_varint);
                out.extend_from_slice(&body);
                out
            }
            None => raw_passthrough(),
        }
    }
}

/// Standalone single-block compression helper for `CODEC_FSST_ZSTD`.
pub fn compress_one(raw: &[u8]) -> Vec<u8> {
    SymbolTable::train_from_slice(raw).encode_chunk(raw)
}

fn bad_frame(msg: &'static str) -> FileError {
    FileError::Decompress(std::io::Error::new(std::io::ErrorKind::InvalidData, msg))
}

/// Inspect the declared uncompressed length of a `CODEC_FSST_ZSTD` chunk in O(1)
/// without decompressing its body.
pub fn frame_raw_len(bytes: &[u8]) -> Result<u64, FileError> {
    let (&mode, rest) = bytes
        .split_first()
        .ok_or_else(|| bad_frame("empty FSST chunk frame"))?;
    match mode {
        MODE_RAW => Ok(rest.len() as u64),
        MODE_FSST | MODE_FSST_ZSTD => {
            let (raw_len, _) =
                read_uvarint(rest).ok_or_else(|| bad_frame("truncated FSST raw_len varint"))?;
            Ok(raw_len)
        }
        _ => Err(bad_frame("unknown FSST chunk frame mode")),
    }
}

/// Decompress a `CODEC_FSST_ZSTD` chunk without an explicit caller ceiling
/// (still strictly bounded by the FSST maximum `8×` symbol expansion of the
/// frame's code stream so forged length headers cannot trigger huge allocations).
pub fn decompress(bytes: &[u8]) -> Result<Vec<u8>, FileError> {
    decompress_bounded(bytes, u64::MAX / 4)
}

/// Decompress a `CODEC_FSST_ZSTD` chunk with output strictly bounded to `max`
/// uncompressed bytes. Refuses declared lengths above `max` before allocating
/// or running zstd / FSST decode.
pub fn decompress_bounded(bytes: &[u8], max: u64) -> Result<Vec<u8>, FileError> {
    let too_big = |n: u64| {
        FileError::Decompress(std::io::Error::other(format!(
            "a block of {n} bytes exceeds its section's {max}-byte maximum"
        )))
    };
    let (&mode, rest) = bytes
        .split_first()
        .ok_or_else(|| bad_frame("empty FSST chunk frame"))?;
    match mode {
        MODE_RAW => {
            if rest.len() as u64 > max {
                return Err(too_big(rest.len() as u64));
            }
            Ok(rest.to_vec())
        }
        MODE_FSST => {
            let (raw_len, used) =
                read_uvarint(rest).ok_or_else(|| bad_frame("truncated FSST raw_len varint"))?;
            if raw_len > max {
                return Err(too_big(raw_len));
            }
            decode_fsst_payload(raw_len, &rest[used..])
        }
        MODE_FSST_ZSTD => {
            let (raw_len, used) =
                read_uvarint(rest).ok_or_else(|| bad_frame("truncated FSST raw_len varint"))?;
            if raw_len > max {
                return Err(too_big(raw_len));
            }
            // Worst-case valid FSST payload for `raw_len` bytes is every byte
            // escaped (`2 * raw_len`) plus an 8 + 255*8 = 2048-byte symbol table.
            let zstd_max = raw_len.saturating_mul(2).saturating_add(2048);
            let payload =
                crate::file::decompress_bounded(crate::file::CODEC_ZSTD, &rest[used..], zstd_max)?;
            decode_fsst_payload(raw_len, &payload)
        }
        _ => Err(bad_frame("unknown FSST chunk frame mode")),
    }
}

/// Decode `[len_counts: 8B][sym_bytes][codes]` into exactly `raw_len` raw bytes.
fn decode_fsst_payload(raw_len: u64, payload: &[u8]) -> Result<Vec<u8>, FileError> {
    if payload.len() < MAX_SYM_LEN {
        return Err(bad_frame("FSST payload shorter than 8-byte length header"));
    }
    let mut n_syms = 0usize;
    let mut sym_table_bytes = 0usize;
    for (i, &b) in payload.iter().take(MAX_SYM_LEN).enumerate() {
        let c = b as usize;
        n_syms += c;
        sym_table_bytes += c * (i + 1);
    }
    if n_syms > MAX_SYMBOLS {
        return Err(bad_frame("FSST symbol table exceeds 255 entries"));
    }
    let codes_start = MAX_SYM_LEN + sym_table_bytes;
    if payload.len() < codes_start {
        return Err(bad_frame("FSST symbol bytes truncated"));
    }
    let codes = &payload[codes_start..];

    // Each code byte can emit at most MAX_SYM_LEN (8) output bytes; guard
    // allocation against forged `raw_len` values on unbounded decode calls.
    let max_possible = (codes.len() as u64).saturating_mul(MAX_SYM_LEN as u64);
    if raw_len > max_possible {
        return Err(bad_frame(
            "FSST declared raw_len exceeds 8x code stream bound",
        ));
    }
    let target = usize::try_from(raw_len).map_err(|_| bad_frame("FSST raw_len overflows usize"))?;

    // Stack-resident symbol lookup table (~2.3 KiB, zero heap allocation).
    let mut sym_bytes = [[0u8; MAX_SYM_LEN]; MAX_SYMBOLS];
    let mut sym_lens = [0u8; MAX_SYMBOLS];
    let mut cursor = MAX_SYM_LEN;
    let mut code_idx = 0usize;
    for len in 1..=MAX_SYM_LEN {
        let count = payload[len - 1] as usize;
        for _ in 0..count {
            sym_bytes[code_idx][..len].copy_from_slice(&payload[cursor..cursor + len]);
            sym_lens[code_idx] = len as u8;
            cursor += len;
            code_idx += 1;
        }
    }

    let mut out = Vec::with_capacity(target);
    let mut i = 0usize;
    while i < codes.len() {
        let c = codes[i];
        i += 1;
        if c == ESCAPE_CODE {
            let &lit = codes
                .get(i)
                .ok_or_else(|| bad_frame("dangling FSST 0xFF escape byte"))?;
            i += 1;
            if out.len() >= target {
                return Err(bad_frame("FSST output exceeds declared raw_len"));
            }
            out.push(lit);
        } else if (c as usize) < n_syms {
            let len = sym_lens[c as usize] as usize;
            if out.len() + len > target {
                return Err(bad_frame("FSST symbol expansion exceeds declared raw_len"));
            }
            out.extend_from_slice(&sym_bytes[c as usize][..len]);
        } else {
            return Err(bad_frame("FSST code references undefined symbol"));
        }
    }

    if out.len() != target {
        return Err(bad_frame("FSST output shorter than declared raw_len"));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_rdf_terms_and_unicode_and_escapes() {
        let mut raw = Vec::new();
        for i in 0..500 {
            let s = format!(
                "<http://example.org/resource/item_{i}> \"héllo 世界 — value {i} \u{1F680}\"^^<http://www.w3.org/2001/XMLSchema#string>\n"
            );
            raw.extend_from_slice(s.as_bytes());
        }
        // Include literal 0xFF bytes and NUL bytes to exercise binary escapes.
        raw.extend_from_slice(&[0x00, 0xFF, 0xFF, 0x01, 0xFE, 0xFF, 0x80]);

        let table = SymbolTable::train_from_slice(&raw);
        assert!(!table.is_empty());

        let chunk = table.encode_chunk(&raw);
        assert!(
            chunk.len() < raw.len() / 2,
            "expected >2x compression on RDF terms: raw={} encoded={}",
            raw.len(),
            chunk.len()
        );
        assert_eq!(frame_raw_len(&chunk).unwrap(), raw.len() as u64);
        assert_eq!(decompress(&chunk).unwrap(), raw);
        assert_eq!(decompress_bounded(&chunk, raw.len() as u64).unwrap(), raw);
        assert!(decompress_bounded(&chunk, raw.len() as u64 - 1).is_err());
    }

    #[test]
    fn roundtrip_empty_tiny_and_large_payloads() {
        let table = SymbolTable::train(&[b"http://www.w3.org/2001/XMLSchema#integer"]);
        for payload in [
            Vec::new(),
            b"a".to_vec(),
            vec![0xFF; 17],
            "x".repeat(90_000).into_bytes(),
        ] {
            let enc = table.encode_chunk(&payload);
            assert_eq!(frame_raw_len(&enc).unwrap(), payload.len() as u64);
            assert_eq!(decompress(&enc).unwrap(), payload);
        }
    }

    #[test]
    fn reader_and_slice_training_are_identical() {
        let mut body = Vec::with_capacity(100_000);
        for i in 0..2000 {
            body.extend_from_slice(
                format!("\"{i}.25\"^^<http://www.w3.org/2001/XMLSchema#decimal> ").as_bytes(),
            );
        }
        let t_slice = SymbolTable::train_from_slice(&body);
        let t_read = SymbolTable::train_from_reader(body.len() as u64, &mut &body[..]).unwrap();
        let probe = &body[..4096];
        assert_eq!(t_slice.encode_chunk(probe), t_read.encode_chunk(probe));
    }

    #[test]
    fn rejects_corrupt_and_hostile_frames() {
        assert!(decompress(&[]).is_err());
        assert!(decompress(&[0x99, 0x00]).is_err());
        // MODE_FSST claiming 1 GiB raw_len with tiny payload -> rejected before allocation.
        let mut forged = vec![MODE_FSST];
        write_uvarint(&mut forged, 1 << 30);
        forged.extend_from_slice(&[0u8; 16]);
        assert!(decompress(&forged).is_err());
        // Dangling 0xFF escape.
        let mut dangling = vec![MODE_FSST, 1];
        dangling.extend_from_slice(&[0u8; 8]);
        dangling.push(ESCAPE_CODE);
        assert!(decompress(&dangling).is_err());
    }
}
