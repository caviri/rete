//! The **postings** full-text index (section kind 12) — what `rete build
//! --text-index` writes since 0.8.
//!
//! The word index of 0.4.0 to 0.7 ([`crate::text_index`], kinds 6 and 11) maps a
//! word to the subjects that carry it. It knows neither the property nor the
//! literal, so `text:query` had to read each candidate subject's literals to
//! check a property, a phrase and a score. This index points at the **literal**
//! instead, grouped by property:
//!
//! ```text
//! token → posting
//! posting:
//!   varint dir_len
//!   directory (dir_len bytes):
//!     varint n_groups
//!     per group, ascending predicate id:
//!       varint predicate id delta, varint n, varint body_len, varint pos_len
//!   bodies, one per group:    n × (varint object id delta << 1 | (tf > 1), u8 quantised length,
//!                                  [varint tf - 1])
//!   positions, one per group: per hit, tf × varint position delta      (only with positions)
//! ```
//!
//! The ids are the file's own: a predicate id and an **object id** (the id the
//! literal has in the object-leading permutations). The subject is not stored:
//! it comes from the `(p, o)` prefix of the POS permutation, which the file has
//! anyway. That also settles named graphs. The index records which literal
//! occurs under which property in any graph its scope covers; the engine looks
//! the subjects up in the index of the graph it is evaluating, so a literal that
//! is not in that graph yields nothing, and the section stores no graph.
//!
//! The section has the layout of kind 6: `varint token_table_len`, the token table
//! (compressed) and the postings blob. The token table's tail carries a block
//! (the version-2 block): the scope, the analyser options and the statistics BM25
//! needs: indexed literals and tokens, in total and per predicate. A phrase
//! query on an index with positions reads the positions part of a posting
//! only; a query on one property reads only that property's group (the head of
//! the posting says where it is).
//!
//! A *literal* is a `(predicate, object)` pair. The same text under two
//! subjects is one literal; under two predicates it is two.
//!
//! **Analysers.** The tokenizer is the one of the word index
//! ([`crate::text_index::tokenize`]); accent folding is an option recorded in the
//! block, and the query side folds the same way. There is no stemming.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::io::{self, Write};

use crate::file::FileError;
use crate::text_index::{TextIndexFormat, TextIndexGraphs, TextIndexPredicates, TextIndexScope};
use crate::varint::{read_uvarint, write_uvarint};

/// Version byte of the scope block this module writes (the word index's is 1).
pub const BLOCK_VERSION: u8 = 2;

/// BM25 term-frequency saturation.
pub const K1: f64 = 1.2;
/// BM25 length normalisation.
pub const B: f64 = 0.75;

const OPT_POSITIONS: u8 = 1;
const OPT_FOLD: u8 = 2;

/// Bytes of a posting a reader asks for first: the head and, for a rare word,
/// all of it.
pub(crate) const HEAD_READ: u64 = 4096;

/// A posting's bodies or positions spilled to disk past this many bytes.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const OVERFLOW_BYTES: usize = 8 << 20;

// ---------------------------------------------------------------------------
// Analyser
// ---------------------------------------------------------------------------

/// Fold accents: Latin letters with marks become their base letters
/// (`Andalucía` → `Andalucia`, `Ærø` → `AEro`, `Straße` → `Strasse`) and
/// combining marks are dropped. Text without a non-ASCII character is returned
/// as it is.
pub fn fold_accents(text: &str) -> Cow<'_, str> {
    if text.is_ascii() {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if ('\u{300}'..='\u{36F}').contains(&c) {
            continue;
        }
        match fold_char(c) {
            Some(s) => out.push_str(s),
            None => out.push(c),
        }
    }
    Cow::Owned(out)
}

fn fold_char(c: char) -> Option<&'static str> {
    if c.is_ascii() {
        return None;
    }
    FOLD.binary_search_by(|(k, _)| k.cmp(&c))
        .ok()
        .map(|i| FOLD[i].1)
}

/// The words of `text` in order, as the index records them: the tokenizer of
/// the word index, after accent folding when `fold` is set.
pub fn analyze(text: &str, fold: bool) -> Vec<String> {
    if fold {
        crate::text_index::tokenize(&fold_accents(text)).collect()
    } else {
        crate::text_index::tokenize(text).collect()
    }
}

/// The length a hit stores: exact up to 160 words, then eight steps an octave
/// (a stored length is at most 9% under the real one).
pub fn quantize_len(n: usize) -> u8 {
    if n <= 160 {
        return n.clamp(1, 160) as u8;
    }
    let q = 161.0 + (8.0 * (n as f64 / 161.0).log2()).floor();
    q.clamp(161.0, 255.0) as u8
}

/// The length a stored byte stands for.
pub fn dequantize_len(q: u8) -> f64 {
    if q <= 160 {
        f64::from(q.max(1))
    } else {
        161.0 * ((f64::from(q) - 161.0) / 8.0).exp2()
    }
}

/// BM25's idf, Lucene's form, for a word in `df` of `n` literals.
pub fn idf(df: u64, n: u64) -> f64 {
    let n = n as f64;
    let df = (df as f64).min(n);
    (1.0 + (n - df + 0.5) / (df + 0.5)).ln()
}

/// BM25 for one literal: `idf · tf (k1 + 1) / (tf + k1 (1 − b + b · dl / avgdl))`.
pub fn bm25(idf: f64, tf: f64, qlen: u8, avgdl: f64) -> f64 {
    let dl = dequantize_len(qlen);
    let avg = if avgdl > 0.0 { avgdl } else { 1.0 };
    idf * tf * (K1 + 1.0) / (tf + K1 * (1.0 - B + B * dl / avg))
}

// ---------------------------------------------------------------------------
// Statistics and the scope block
// ---------------------------------------------------------------------------

/// What BM25 needs beside the postings: indexed literals and their tokens, in
/// total and per predicate (a literal with no word is not indexed).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Text2Stats {
    /// Indexed literals.
    pub literals: u64,
    /// Their words, in all.
    pub tokens: u64,
    /// `(predicate id, literals, tokens)`, ascending by predicate id.
    pub per_predicate: Vec<(u32, u64, u64)>,
}

impl Text2Stats {
    /// `(literals, tokens)` for one predicate, or in all.
    pub fn totals(&self, pred: Option<u32>) -> (u64, u64) {
        match pred {
            None => (self.literals, self.tokens),
            Some(p) => self
                .per_predicate
                .binary_search_by_key(&p, |e| e.0)
                .ok()
                .map_or((0, 0), |i| {
                    (self.per_predicate[i].1, self.per_predicate[i].2)
                }),
        }
    }

    /// The mean words per indexed literal (1 when there is none).
    pub fn avg_len(&self, pred: Option<u32>) -> f64 {
        let (n, t) = self.totals(pred);
        if n == 0 {
            1.0
        } else {
            t as f64 / n as f64
        }
    }
}

/// Accumulates [`Text2Stats`] as literals are fed in.
#[derive(Default)]
pub(crate) struct StatsAcc {
    literals: u64,
    tokens: u64,
    per: BTreeMap<u32, (u64, u64)>,
}

impl StatsAcc {
    /// One indexed literal under predicate `p` with `len` words.
    pub(crate) fn add(&mut self, p: u32, len: u64) {
        self.literals += 1;
        self.tokens += len;
        let e = self.per.entry(p).or_insert((0, 0));
        e.0 += 1;
        e.1 += len;
    }

    pub(crate) fn finish(self) -> Text2Stats {
        Text2Stats {
            literals: self.literals,
            tokens: self.tokens,
            per_predicate: self.per.into_iter().map(|(p, (n, t))| (p, n, t)).collect(),
        }
    }
}

/// Append the scope block of a postings index: version, graphs, predicate
/// scope, options, statistics.
pub(crate) fn encode_block(scope: &TextIndexScope, stats: &Text2Stats, out: &mut Vec<u8>) {
    out.push(BLOCK_VERSION);
    out.push(match scope.graphs {
        TextIndexGraphs::Default => 0,
        TextIndexGraphs::All => 1,
    });
    out.push(match scope.predicates {
        TextIndexPredicates::All => 0,
        TextIndexPredicates::Only(_) => 1,
        TextIndexPredicates::Except(_) => 2,
    });
    let list = scope.listed_predicates();
    write_uvarint(out, list.len() as u64);
    for p in list {
        write_uvarint(out, p.len() as u64);
        out.extend_from_slice(p.as_bytes());
    }
    out.push(
        (u8::from(scope.positions) * OPT_POSITIONS) | (u8::from(scope.fold_accents) * OPT_FOLD),
    );
    write_uvarint(out, stats.literals);
    write_uvarint(out, stats.tokens);
    write_uvarint(out, stats.per_predicate.len() as u64);
    let mut prev = 0u32;
    for &(p, n, t) in &stats.per_predicate {
        write_uvarint(out, u64::from(p - prev));
        write_uvarint(out, n);
        write_uvarint(out, t);
        prev = p;
    }
}

/// Decode a postings scope block. Every count is untrusted.
pub(crate) fn decode_block(bytes: &[u8]) -> Result<(TextIndexScope, Text2Stats), FileError> {
    let bad = || FileError::Container("malformed text-index block");
    let mut pos = 0usize;
    let byte = |pos: &mut usize| -> Result<u8, FileError> {
        let b = *bytes.get(*pos).ok_or_else(bad)?;
        *pos += 1;
        Ok(b)
    };
    let uv = |pos: &mut usize| -> Result<u64, FileError> {
        let (v, k) = read_uvarint(bytes.get(*pos..).unwrap_or_default()).ok_or_else(bad)?;
        *pos += k;
        Ok(v)
    };
    if byte(&mut pos)? != BLOCK_VERSION {
        return Err(bad());
    }
    let graphs = match byte(&mut pos)? {
        0 => TextIndexGraphs::Default,
        1 => TextIndexGraphs::All,
        _ => return Err(FileError::Container("unknown text-index graph scope")),
    };
    let mode = byte(&mut pos)?;
    let n = uv(&mut pos)? as usize;
    let mut list = Vec::with_capacity(n.min(bytes.len()));
    for _ in 0..n {
        let len = uv(&mut pos)? as usize;
        let end = pos
            .checked_add(len)
            .filter(|&e| e <= bytes.len())
            .ok_or_else(bad)?;
        let p = std::str::from_utf8(&bytes[pos..end])
            .map_err(|_| FileError::Container("bad text-index scope utf8"))?;
        list.push(p.to_string());
        pos = end;
    }
    let predicates = match mode {
        0 => TextIndexPredicates::All,
        1 => TextIndexPredicates::Only(list),
        2 => TextIndexPredicates::Except(list),
        _ => return Err(FileError::Container("unknown text-index predicate scope")),
    };
    let opts = byte(&mut pos)?;
    let literals = uv(&mut pos)?;
    let tokens = uv(&mut pos)?;
    let np = uv(&mut pos)? as usize;
    let mut per = Vec::with_capacity(np.min(bytes.len()));
    let mut prev = 0u64;
    for _ in 0..np {
        prev = prev.checked_add(uv(&mut pos)?).ok_or_else(bad)?;
        let p = u32::try_from(prev).map_err(|_| bad())?;
        per.push((p, uv(&mut pos)?, uv(&mut pos)?));
    }
    Ok((
        TextIndexScope {
            graphs,
            predicates,
            format: TextIndexFormat::Postings,
            positions: opts & OPT_POSITIONS != 0,
            fold_accents: opts & OPT_FOLD != 0,
        },
        Text2Stats {
            literals,
            tokens,
            per_predicate: per,
        },
    ))
}

// ---------------------------------------------------------------------------
// Postings
// ---------------------------------------------------------------------------

/// One literal a word occurs in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LitHit {
    /// Predicate id.
    pub p: u32,
    /// Object id of the literal.
    pub o: u32,
    /// Occurrences of the word in the literal.
    pub tf: u32,
    /// The literal's word count, quantised ([`quantize_len`]).
    pub qlen: u8,
}

/// A hit with the positions of the word in the literal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PosHit {
    /// The hit.
    pub hit: LitHit,
    /// Word indexes within the literal, ascending.
    pub positions: Vec<u32>,
}

/// One property's run of a posting.
#[derive(Clone, Copy, Debug)]
pub(crate) struct GroupEnt {
    pub p: u32,
    pub n: u64,
    /// Offset of the body from the posting's start.
    pub body_off: u64,
    pub body_len: u64,
    /// Offset of the positions from the posting's start.
    pub pos_off: u64,
    pub pos_len: u64,
}

/// A posting's directory.
#[derive(Debug)]
pub(crate) struct Dir {
    pub groups: Vec<GroupEnt>,
}

pub(crate) enum DirErr {
    /// The directory needs this many bytes from the posting's start.
    More(u64),
    Bad,
}

/// Parse a posting's head. `bytes` is a prefix of the posting.
pub(crate) fn parse_dir(bytes: &[u8]) -> Result<Dir, DirErr> {
    let (dir_len, k) = read_uvarint(bytes).ok_or(if bytes.len() < 10 {
        DirErr::More(bytes.len() as u64 + 1)
    } else {
        DirErr::Bad
    })?;
    let head_len = (k as u64).checked_add(dir_len).ok_or(DirErr::Bad)?;
    if head_len > bytes.len() as u64 {
        return Err(DirErr::More(head_len));
    }
    let dir = &bytes[k..head_len as usize];
    let mut pos = 0usize;
    let mut take = || -> Result<u64, DirErr> {
        let (v, n) = read_uvarint(dir.get(pos..).unwrap_or_default()).ok_or(DirErr::Bad)?;
        pos += n;
        Ok(v)
    };
    let ng = take()?;
    if ng > dir.len() as u64 {
        return Err(DirErr::Bad);
    }
    let mut groups = Vec::with_capacity(ng as usize);
    let (mut p, mut body_off) = (0u64, head_len);
    let mut raw = Vec::with_capacity(ng as usize);
    for _ in 0..ng {
        p = p.checked_add(take()?).ok_or(DirErr::Bad)?;
        let n = take()?;
        let body_len = take()?;
        let pos_len = take()?;
        raw.push((
            u32::try_from(p).map_err(|_| DirErr::Bad)?,
            n,
            body_len,
            pos_len,
        ));
    }
    let body_total = raw
        .iter()
        .try_fold(0u64, |a, g| a.checked_add(g.2))
        .ok_or(DirErr::Bad)?;
    let mut pos_off = head_len.checked_add(body_total).ok_or(DirErr::Bad)?;
    for (p, n, body_len, pos_len) in raw {
        groups.push(GroupEnt {
            p,
            n,
            body_off,
            body_len,
            pos_off,
            pos_len,
        });
        body_off = body_off.checked_add(body_len).ok_or(DirErr::Bad)?;
        pos_off = pos_off.checked_add(pos_len).ok_or(DirErr::Bad)?;
    }
    Ok(Dir { groups })
}

/// Decode one group's body into `out`.
pub(crate) fn decode_group(g: &GroupEnt, body: &[u8], out: &mut Vec<LitHit>) {
    let mut pos = 0usize;
    let mut prev = 0u64;
    for _ in 0..g.n {
        let Some((d, k)) = read_uvarint(body.get(pos..).unwrap_or_default()) else {
            return;
        };
        pos += k;
        let Some(&q) = body.get(pos) else { return };
        pos += 1;
        let mut tf = 1u64;
        if d & 1 == 1 {
            let Some((extra, k)) = read_uvarint(body.get(pos..).unwrap_or_default()) else {
                return;
            };
            pos += k;
            tf = tf.saturating_add(extra);
        }
        let d = d >> 1;
        prev = prev.wrapping_add(d);
        out.push(LitHit {
            p: g.p,
            o: prev as u32,
            tf: tf as u32,
            qlen: q,
        });
    }
}

/// Decode one group's positions for its decoded `hits`.
pub(crate) fn decode_positions(pos: &[u8], hits: &[LitHit]) -> Vec<Vec<u32>> {
    let mut at = 0usize;
    let mut out = Vec::with_capacity(hits.len());
    for h in hits {
        let mut v = Vec::with_capacity((h.tf as usize).min(pos.len()));
        let mut prev = 0u32;
        for _ in 0..h.tf {
            let Some((d, k)) = read_uvarint(pos.get(at..).unwrap_or_default()) else {
                break;
            };
            at += k;
            prev = prev.wrapping_add(d as u32);
            v.push(prev);
        }
        out.push(v);
    }
    out
}

/// Sort `hits` by `(p, o)` and merge equal literals (their `tf` add up): the
/// union of several words' postings, for a prefix or a substring.
pub(crate) fn merge_hits(mut hits: Vec<LitHit>) -> Vec<LitHit> {
    hits.sort_unstable_by_key(|h| (h.p, h.o));
    let mut out: Vec<LitHit> = Vec::with_capacity(hits.len());
    for h in hits {
        match out.last_mut() {
            Some(l) if l.p == h.p && l.o == h.o => l.tf = l.tf.saturating_add(h.tf),
            _ => out.push(h),
        }
    }
    out
}

/// A byte store that stays in memory and, on the memory-bounded build, goes to
/// disk once it outgrows [`OVERFLOW_BYTES`].
pub(crate) struct Spool {
    mem: Vec<u8>,
    len: u64,
    #[cfg(not(target_arch = "wasm32"))]
    file: Option<(std::path::PathBuf, Option<io::BufWriter<std::fs::File>>)>,
}

impl Spool {
    pub(crate) fn memory() -> Self {
        Spool {
            mem: Vec::new(),
            len: 0,
            #[cfg(not(target_arch = "wasm32"))]
            file: None,
        }
    }

    /// A store that overflows into `path` (created on demand).
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn with_overflow(path: std::path::PathBuf) -> Self {
        Spool {
            mem: Vec::new(),
            len: 0,
            file: Some((path, None)),
        }
    }

    pub(crate) fn extend(&mut self, b: &[u8]) -> io::Result<()> {
        self.mem.extend_from_slice(b);
        self.len += b.len() as u64;
        #[cfg(not(target_arch = "wasm32"))]
        if self.mem.len() >= OVERFLOW_BYTES {
            self.flush_mem()?;
        }
        Ok(())
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn flush_mem(&mut self) -> io::Result<()> {
        if let Some((path, w)) = self.file.as_mut() {
            if w.is_none() {
                *w = Some(io::BufWriter::with_capacity(
                    1 << 20,
                    std::fs::File::create(path)?,
                ));
            }
            if let Some(w) = w.as_mut() {
                w.write_all(&self.mem)?;
            }
            self.mem.clear();
        }
        Ok(())
    }

    /// Write everything stored to `out`, then empty the store.
    pub(crate) fn drain_to<W: Write>(&mut self, out: &mut W) -> io::Result<()> {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some((path, w)) = self.file.as_mut() {
            if let Some(mut w) = w.take() {
                w.flush()?;
                drop(w);
                let mut rd = io::BufReader::with_capacity(256 << 10, std::fs::File::open(&*path)?);
                io::copy(&mut rd, out)?;
                let _ = std::fs::remove_file(&*path);
            }
        }
        out.write_all(&self.mem)?;
        self.mem.clear();
        self.len = 0;
        Ok(())
    }
}

/// Assembles one token's posting from its hits, which arrive ascending by
/// `(p, o)`.
pub(crate) struct PostingAcc {
    positions: bool,
    /// `(predicate, hits, body bytes, position bytes)`.
    groups: Vec<(u32, u64, u64, u64)>,
    last: Option<(u32, u32)>,
    body: Spool,
    pos: Spool,
    scratch: Vec<u8>,
}

impl PostingAcc {
    pub(crate) fn new(positions: bool, body: Spool, pos: Spool) -> Self {
        PostingAcc {
            positions,
            groups: Vec::new(),
            last: None,
            body,
            pos,
            scratch: Vec::with_capacity(32),
        }
    }

    /// Add a hit; a repeat of the previous `(p, o)` is dropped.
    pub(crate) fn push(
        &mut self,
        p: u32,
        o: u32,
        tf: u32,
        qlen: u8,
        positions: &[u32],
    ) -> io::Result<()> {
        if self.last == Some((p, o)) {
            return Ok(());
        }
        let new_group = self.last.is_none_or(|(lp, _)| lp != p);
        let prev_o = if new_group {
            0
        } else {
            self.last.map_or(0, |l| l.1)
        };
        debug_assert!(
            self.last.is_none_or(|l| l < (p, o)),
            "hits arrive ascending"
        );
        if new_group {
            self.groups.push((p, 0, 0, 0));
        }
        self.last = Some((p, o));
        self.scratch.clear();
        // The delta carries a flag in its low bit: the frequency is above 1 and
        // follows the length byte (as `tf - 1`). Most hits have a frequency of 1.
        write_uvarint(
            &mut self.scratch,
            u64::from(o - prev_o) << 1 | u64::from(tf > 1),
        );
        self.scratch.push(qlen);
        if tf > 1 {
            write_uvarint(&mut self.scratch, u64::from(tf - 1));
        }
        self.body.extend(&self.scratch)?;
        let g = self.groups.last_mut().expect("a group was just pushed");
        g.1 += 1;
        g.2 += self.scratch.len() as u64;
        if self.positions {
            self.scratch.clear();
            let mut prev = 0u32;
            for &x in positions.iter().take(tf as usize) {
                write_uvarint(&mut self.scratch, u64::from(x - prev));
                prev = x;
            }
            self.pos.extend(&self.scratch)?;
            g.3 += self.scratch.len() as u64;
        }
        Ok(())
    }

    /// Hand the finished posting for `token` to `writer` and reset.
    pub(crate) fn emit<E: Write, P: Write>(
        &mut self,
        token: &[u8],
        writer: &mut crate::text_index::SectionWriter<E, P>,
    ) -> io::Result<()> {
        if self.groups.is_empty() {
            return Ok(());
        }
        let mut dir = Vec::with_capacity(8 + self.groups.len() * 6);
        write_uvarint(&mut dir, self.groups.len() as u64);
        let mut prev = 0u32;
        let (mut body_total, mut pos_total) = (0u64, 0u64);
        for &(p, n, bl, pl) in &self.groups {
            write_uvarint(&mut dir, u64::from(p - prev));
            write_uvarint(&mut dir, n);
            write_uvarint(&mut dir, bl);
            write_uvarint(&mut dir, pl);
            prev = p;
            body_total += bl;
            pos_total += pl;
        }
        let rest = dir.len() as u64 + body_total + pos_total;
        let (body, pos) = (&mut self.body, &mut self.pos);
        writer.push_with(token, dir.len() as u64, rest, |w| {
            w.write_all(&dir)?;
            body.drain_to(w)?;
            pos.drain_to(w)
        })?;
        self.groups.clear();
        self.last = None;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// The in-memory builder
// ---------------------------------------------------------------------------

/// One literal's entry in a token's posting while it is being built.
struct Rec {
    p: u32,
    o: u32,
    tf: u32,
    qlen: u8,
    positions: Vec<u32>,
}

/// Accumulates literals and serializes the section.
pub struct Text2Builder {
    scope: TextIndexScope,
    words: BTreeMap<String, Vec<Rec>>,
    seen: std::collections::HashSet<(u32, u32)>,
    stats: StatsAcc,
}

impl Text2Builder {
    /// A builder for `scope` (which must be the postings layout).
    pub fn new(scope: TextIndexScope) -> Self {
        Text2Builder {
            scope,
            words: BTreeMap::new(),
            seen: std::collections::HashSet::new(),
            stats: StatsAcc::default(),
        }
    }

    /// Index the literal `(p, o)` with lexical form `text`; a literal already
    /// added is ignored. Literals with no word are not indexed.
    pub fn add_literal(&mut self, p: u32, o: u32, text: &str) {
        if !self.seen.insert((p, o)) {
            return;
        }
        let words = analyze(text, self.scope.fold_accents);
        if words.is_empty() {
            return;
        }
        let qlen = quantize_len(words.len());
        self.stats.add(p, words.len() as u64);
        let mut by: BTreeMap<&str, Vec<u32>> = BTreeMap::new();
        for (i, w) in words.iter().enumerate() {
            by.entry(w.as_str()).or_default().push(i as u32);
        }
        for (w, pos) in by {
            let rec = Rec {
                p,
                o,
                tf: pos.len() as u32,
                qlen,
                positions: if self.scope.positions {
                    pos
                } else {
                    Vec::new()
                },
            };
            match self.words.get_mut(w) {
                Some(v) => v.push(rec),
                None => {
                    self.words.insert(w.to_string(), vec![rec]);
                }
            }
        }
    }

    /// No literal indexed (the build then writes no section).
    pub fn is_empty(&self) -> bool {
        self.words.is_empty()
    }

    /// Serialize the section (deterministic: tokens ascending, hits ascending).
    pub fn build(mut self, codec: u8) -> Vec<u8> {
        let mut w = crate::text_index::SectionWriter::new(Vec::new(), Vec::new());
        let mut acc = PostingAcc::new(self.scope.positions, Spool::memory(), Spool::memory());
        for (token, recs) in &mut self.words {
            recs.sort_unstable_by_key(|r| (r.p, r.o));
            for r in recs.iter() {
                acc.push(r.p, r.o, r.tf, r.qlen, &r.positions)
                    .expect("writes to memory are infallible");
            }
            acc.emit(token.as_bytes(), &mut w)
                .expect("writes to a Vec are infallible");
        }
        let (entries, postings, tokens, _) = w.finish();
        let stats = std::mem::take(&mut self.stats).finish();
        finish_section(&self.scope, &stats, tokens, &entries, &postings, codec)
    }
}

/// `varint len ‖ compressed token table ‖ postings` for the entries and
/// postings a [`crate::text_index::SectionWriter`] produced.
pub(crate) fn finish_section(
    scope: &TextIndexScope,
    stats: &Text2Stats,
    tokens: u64,
    entries: &[u8],
    postings: &[u8],
    codec: u8,
) -> Vec<u8> {
    let mut tt = Vec::with_capacity(entries.len() + 64);
    write_uvarint(&mut tt, tokens);
    tt.extend_from_slice(entries);
    encode_block(scope, stats, &mut tt);
    let ctt = crate::file::compress_streamed(codec, &tt);
    let mut out = Vec::with_capacity(10 + ctt.len() + postings.len());
    write_uvarint(&mut out, ctt.len() as u64);
    out.extend_from_slice(&ctt);
    out.extend_from_slice(postings);
    out
}

/// Build the postings section of an in-RAM build: every literal object of the
/// graphs and predicates in `scope` is indexed once per `(predicate, object)`.
/// Empty when no literal is in scope. Prints a line for each listed predicate
/// that no literal matched, as the word index does.
pub(crate) fn build_section<'a>(
    dict: &crate::dictionary::Dictionary,
    scope: &TextIndexScope,
    default: &[(u32, u32, u32)],
    named: impl Iterator<Item = &'a [(u32, u32, u32)]>,
    codec: u8,
) -> Vec<u8> {
    use crate::terms::{is_literal, literal_lexical};
    let listed: Vec<Option<u32>> = scope
        .listed_predicates()
        .iter()
        .map(|p| dict.predicate_id(p))
        .collect();
    let mut seen = vec![false; listed.len()];
    let mut covered = |p: u32| -> bool {
        let hit = listed.iter().position(|id| *id == Some(p));
        if let Some(i) = hit {
            seen[i] = true;
        }
        match scope.predicates {
            TextIndexPredicates::All => true,
            TextIndexPredicates::Only(_) => hit.is_some(),
            TextIndexPredicates::Except(_) => hit.is_none(),
        }
    };
    let mut b = Text2Builder::new(scope.clone());
    let named: Vec<&[(u32, u32, u32)]> = if scope.covers_named_graphs() {
        named.collect()
    } else {
        Vec::new()
    };
    for triples in std::iter::once(default).chain(named) {
        for &(_, p, o) in triples {
            if b.seen.contains(&(p, o)) {
                // Already indexed, or tokenless: the listed-predicate check
                // still has to see the predicate.
                let _ = covered(p);
                continue;
            }
            let Some(term) = dict.object_term(o) else {
                continue;
            };
            // A sealed value is a reference, not text: nothing of it is indexed.
            if !is_literal(&term) || !covered(p) || crate::blob::is_ref_token(&term) {
                continue;
            }
            if let Some(lit) = literal_lexical(&term) {
                b.add_literal(p, o, &lit);
            }
        }
    }
    crate::text_index::warn_unmatched(scope, &seen);
    if b.is_empty() {
        Vec::new()
    } else {
        b.build(codec)
    }
}

#[rustfmt::skip]
// Generated from the Unicode database (NFKD, Latin letters with marks) by a one-off script;
// sorted by code point so `fold_char` can binary search it.
const FOLD: &[(char, &str)] = &[
    ('\u{00C0}', "A"), ('\u{00C1}', "A"), ('\u{00C2}', "A"), ('\u{00C3}', "A"),
    ('\u{00C4}', "A"), ('\u{00C5}', "A"), ('\u{00C6}', "AE"), ('\u{00C7}', "C"),
    ('\u{00C8}', "E"), ('\u{00C9}', "E"), ('\u{00CA}', "E"), ('\u{00CB}', "E"),
    ('\u{00CC}', "I"), ('\u{00CD}', "I"), ('\u{00CE}', "I"), ('\u{00CF}', "I"),
    ('\u{00D0}', "D"), ('\u{00D1}', "N"), ('\u{00D2}', "O"), ('\u{00D3}', "O"),
    ('\u{00D4}', "O"), ('\u{00D5}', "O"), ('\u{00D6}', "O"), ('\u{00D8}', "O"),
    ('\u{00D9}', "U"), ('\u{00DA}', "U"), ('\u{00DB}', "U"), ('\u{00DC}', "U"),
    ('\u{00DD}', "Y"), ('\u{00DE}', "Th"), ('\u{00DF}', "ss"), ('\u{00E0}', "a"),
    ('\u{00E1}', "a"), ('\u{00E2}', "a"), ('\u{00E3}', "a"), ('\u{00E4}', "a"),
    ('\u{00E5}', "a"), ('\u{00E6}', "ae"), ('\u{00E7}', "c"), ('\u{00E8}', "e"),
    ('\u{00E9}', "e"), ('\u{00EA}', "e"), ('\u{00EB}', "e"), ('\u{00EC}', "i"),
    ('\u{00ED}', "i"), ('\u{00EE}', "i"), ('\u{00EF}', "i"), ('\u{00F0}', "d"),
    ('\u{00F1}', "n"), ('\u{00F2}', "o"), ('\u{00F3}', "o"), ('\u{00F4}', "o"),
    ('\u{00F5}', "o"), ('\u{00F6}', "o"), ('\u{00F8}', "o"), ('\u{00F9}', "u"),
    ('\u{00FA}', "u"), ('\u{00FB}', "u"), ('\u{00FC}', "u"), ('\u{00FD}', "y"),
    ('\u{00FE}', "th"), ('\u{00FF}', "y"), ('\u{0100}', "A"), ('\u{0101}', "a"),
    ('\u{0102}', "A"), ('\u{0103}', "a"), ('\u{0104}', "A"), ('\u{0105}', "a"),
    ('\u{0106}', "C"), ('\u{0107}', "c"), ('\u{0108}', "C"), ('\u{0109}', "c"),
    ('\u{010A}', "C"), ('\u{010B}', "c"), ('\u{010C}', "C"), ('\u{010D}', "c"),
    ('\u{010E}', "D"), ('\u{010F}', "d"), ('\u{0110}', "D"), ('\u{0111}', "d"),
    ('\u{0112}', "E"), ('\u{0113}', "e"), ('\u{0114}', "E"), ('\u{0115}', "e"),
    ('\u{0116}', "E"), ('\u{0117}', "e"), ('\u{0118}', "E"), ('\u{0119}', "e"),
    ('\u{011A}', "E"), ('\u{011B}', "e"), ('\u{011C}', "G"), ('\u{011D}', "g"),
    ('\u{011E}', "G"), ('\u{011F}', "g"), ('\u{0120}', "G"), ('\u{0121}', "g"),
    ('\u{0122}', "G"), ('\u{0123}', "g"), ('\u{0124}', "H"), ('\u{0125}', "h"),
    ('\u{0126}', "H"), ('\u{0127}', "h"), ('\u{0128}', "I"), ('\u{0129}', "i"),
    ('\u{012A}', "I"), ('\u{012B}', "i"), ('\u{012C}', "I"), ('\u{012D}', "i"),
    ('\u{012E}', "I"), ('\u{012F}', "i"), ('\u{0130}', "I"), ('\u{0131}', "i"),
    ('\u{0134}', "J"), ('\u{0135}', "j"), ('\u{0136}', "K"), ('\u{0137}', "k"),
    ('\u{0138}', "k"), ('\u{0139}', "L"), ('\u{013A}', "l"), ('\u{013B}', "L"),
    ('\u{013C}', "l"), ('\u{013D}', "L"), ('\u{013E}', "l"), ('\u{0141}', "L"),
    ('\u{0142}', "l"), ('\u{0143}', "N"), ('\u{0144}', "n"), ('\u{0145}', "N"),
    ('\u{0146}', "n"), ('\u{0147}', "N"), ('\u{0148}', "n"), ('\u{014A}', "N"),
    ('\u{014B}', "n"), ('\u{014C}', "O"), ('\u{014D}', "o"), ('\u{014E}', "O"),
    ('\u{014F}', "o"), ('\u{0150}', "O"), ('\u{0151}', "o"), ('\u{0152}', "OE"),
    ('\u{0153}', "oe"), ('\u{0154}', "R"), ('\u{0155}', "r"), ('\u{0156}', "R"),
    ('\u{0157}', "r"), ('\u{0158}', "R"), ('\u{0159}', "r"), ('\u{015A}', "S"),
    ('\u{015B}', "s"), ('\u{015C}', "S"), ('\u{015D}', "s"), ('\u{015E}', "S"),
    ('\u{015F}', "s"), ('\u{0160}', "S"), ('\u{0161}', "s"), ('\u{0162}', "T"),
    ('\u{0163}', "t"), ('\u{0164}', "T"), ('\u{0165}', "t"), ('\u{0166}', "T"),
    ('\u{0167}', "t"), ('\u{0168}', "U"), ('\u{0169}', "u"), ('\u{016A}', "U"),
    ('\u{016B}', "u"), ('\u{016C}', "U"), ('\u{016D}', "u"), ('\u{016E}', "U"),
    ('\u{016F}', "u"), ('\u{0170}', "U"), ('\u{0171}', "u"), ('\u{0172}', "U"),
    ('\u{0173}', "u"), ('\u{0174}', "W"), ('\u{0175}', "w"), ('\u{0176}', "Y"),
    ('\u{0177}', "y"), ('\u{0178}', "Y"), ('\u{0179}', "Z"), ('\u{017A}', "z"),
    ('\u{017B}', "Z"), ('\u{017C}', "z"), ('\u{017D}', "Z"), ('\u{017E}', "z"),
    ('\u{017F}', "s"), ('\u{01A0}', "O"), ('\u{01A1}', "o"), ('\u{01AF}', "U"),
    ('\u{01B0}', "u"), ('\u{01CD}', "A"), ('\u{01CE}', "a"), ('\u{01CF}', "I"),
    ('\u{01D0}', "i"), ('\u{01D1}', "O"), ('\u{01D2}', "o"), ('\u{01D3}', "U"),
    ('\u{01D4}', "u"), ('\u{01D5}', "U"), ('\u{01D6}', "u"), ('\u{01D7}', "U"),
    ('\u{01D8}', "u"), ('\u{01D9}', "U"), ('\u{01DA}', "u"), ('\u{01DB}', "U"),
    ('\u{01DC}', "u"), ('\u{01DE}', "A"), ('\u{01DF}', "a"), ('\u{01E0}', "A"),
    ('\u{01E1}', "a"), ('\u{01E6}', "G"), ('\u{01E7}', "g"), ('\u{01E8}', "K"),
    ('\u{01E9}', "k"), ('\u{01EA}', "O"), ('\u{01EB}', "o"), ('\u{01EC}', "O"),
    ('\u{01ED}', "o"), ('\u{01F0}', "j"), ('\u{01F4}', "G"), ('\u{01F5}', "g"),
    ('\u{01F8}', "N"), ('\u{01F9}', "n"), ('\u{01FA}', "A"), ('\u{01FB}', "a"),
    ('\u{0200}', "A"), ('\u{0201}', "a"), ('\u{0202}', "A"), ('\u{0203}', "a"),
    ('\u{0204}', "E"), ('\u{0205}', "e"), ('\u{0206}', "E"), ('\u{0207}', "e"),
    ('\u{0208}', "I"), ('\u{0209}', "i"), ('\u{020A}', "I"), ('\u{020B}', "i"),
    ('\u{020C}', "O"), ('\u{020D}', "o"), ('\u{020E}', "O"), ('\u{020F}', "o"),
    ('\u{0210}', "R"), ('\u{0211}', "r"), ('\u{0212}', "R"), ('\u{0213}', "r"),
    ('\u{0214}', "U"), ('\u{0215}', "u"), ('\u{0216}', "U"), ('\u{0217}', "u"),
    ('\u{0218}', "S"), ('\u{0219}', "s"), ('\u{021A}', "T"), ('\u{021B}', "t"),
    ('\u{021E}', "H"), ('\u{021F}', "h"), ('\u{0226}', "A"), ('\u{0227}', "a"),
    ('\u{0228}', "E"), ('\u{0229}', "e"), ('\u{022A}', "O"), ('\u{022B}', "o"),
    ('\u{022C}', "O"), ('\u{022D}', "o"), ('\u{022E}', "O"), ('\u{022F}', "o"),
    ('\u{0230}', "O"), ('\u{0231}', "o"), ('\u{0232}', "Y"), ('\u{0233}', "y"),
    ('\u{1E00}', "A"), ('\u{1E01}', "a"), ('\u{1E02}', "B"), ('\u{1E03}', "b"),
    ('\u{1E04}', "B"), ('\u{1E05}', "b"), ('\u{1E06}', "B"), ('\u{1E07}', "b"),
    ('\u{1E08}', "C"), ('\u{1E09}', "c"), ('\u{1E0A}', "D"), ('\u{1E0B}', "d"),
    ('\u{1E0C}', "D"), ('\u{1E0D}', "d"), ('\u{1E0E}', "D"), ('\u{1E0F}', "d"),
    ('\u{1E10}', "D"), ('\u{1E11}', "d"), ('\u{1E12}', "D"), ('\u{1E13}', "d"),
    ('\u{1E14}', "E"), ('\u{1E15}', "e"), ('\u{1E16}', "E"), ('\u{1E17}', "e"),
    ('\u{1E18}', "E"), ('\u{1E19}', "e"), ('\u{1E1A}', "E"), ('\u{1E1B}', "e"),
    ('\u{1E1C}', "E"), ('\u{1E1D}', "e"), ('\u{1E1E}', "F"), ('\u{1E1F}', "f"),
    ('\u{1E20}', "G"), ('\u{1E21}', "g"), ('\u{1E22}', "H"), ('\u{1E23}', "h"),
    ('\u{1E24}', "H"), ('\u{1E25}', "h"), ('\u{1E26}', "H"), ('\u{1E27}', "h"),
    ('\u{1E28}', "H"), ('\u{1E29}', "h"), ('\u{1E2A}', "H"), ('\u{1E2B}', "h"),
    ('\u{1E2C}', "I"), ('\u{1E2D}', "i"), ('\u{1E2E}', "I"), ('\u{1E2F}', "i"),
    ('\u{1E30}', "K"), ('\u{1E31}', "k"), ('\u{1E32}', "K"), ('\u{1E33}', "k"),
    ('\u{1E34}', "K"), ('\u{1E35}', "k"), ('\u{1E36}', "L"), ('\u{1E37}', "l"),
    ('\u{1E38}', "L"), ('\u{1E39}', "l"), ('\u{1E3A}', "L"), ('\u{1E3B}', "l"),
    ('\u{1E3C}', "L"), ('\u{1E3D}', "l"), ('\u{1E3E}', "M"), ('\u{1E3F}', "m"),
    ('\u{1E40}', "M"), ('\u{1E41}', "m"), ('\u{1E42}', "M"), ('\u{1E43}', "m"),
    ('\u{1E44}', "N"), ('\u{1E45}', "n"), ('\u{1E46}', "N"), ('\u{1E47}', "n"),
    ('\u{1E48}', "N"), ('\u{1E49}', "n"), ('\u{1E4A}', "N"), ('\u{1E4B}', "n"),
    ('\u{1E4C}', "O"), ('\u{1E4D}', "o"), ('\u{1E4E}', "O"), ('\u{1E4F}', "o"),
    ('\u{1E50}', "O"), ('\u{1E51}', "o"), ('\u{1E52}', "O"), ('\u{1E53}', "o"),
    ('\u{1E54}', "P"), ('\u{1E55}', "p"), ('\u{1E56}', "P"), ('\u{1E57}', "p"),
    ('\u{1E58}', "R"), ('\u{1E59}', "r"), ('\u{1E5A}', "R"), ('\u{1E5B}', "r"),
    ('\u{1E5C}', "R"), ('\u{1E5D}', "r"), ('\u{1E5E}', "R"), ('\u{1E5F}', "r"),
    ('\u{1E60}', "S"), ('\u{1E61}', "s"), ('\u{1E62}', "S"), ('\u{1E63}', "s"),
    ('\u{1E64}', "S"), ('\u{1E65}', "s"), ('\u{1E66}', "S"), ('\u{1E67}', "s"),
    ('\u{1E68}', "S"), ('\u{1E69}', "s"), ('\u{1E6A}', "T"), ('\u{1E6B}', "t"),
    ('\u{1E6C}', "T"), ('\u{1E6D}', "t"), ('\u{1E6E}', "T"), ('\u{1E6F}', "t"),
    ('\u{1E70}', "T"), ('\u{1E71}', "t"), ('\u{1E72}', "U"), ('\u{1E73}', "u"),
    ('\u{1E74}', "U"), ('\u{1E75}', "u"), ('\u{1E76}', "U"), ('\u{1E77}', "u"),
    ('\u{1E78}', "U"), ('\u{1E79}', "u"), ('\u{1E7A}', "U"), ('\u{1E7B}', "u"),
    ('\u{1E7C}', "V"), ('\u{1E7D}', "v"), ('\u{1E7E}', "V"), ('\u{1E7F}', "v"),
    ('\u{1E80}', "W"), ('\u{1E81}', "w"), ('\u{1E82}', "W"), ('\u{1E83}', "w"),
    ('\u{1E84}', "W"), ('\u{1E85}', "w"), ('\u{1E86}', "W"), ('\u{1E87}', "w"),
    ('\u{1E88}', "W"), ('\u{1E89}', "w"), ('\u{1E8A}', "X"), ('\u{1E8B}', "x"),
    ('\u{1E8C}', "X"), ('\u{1E8D}', "x"), ('\u{1E8E}', "Y"), ('\u{1E8F}', "y"),
    ('\u{1E90}', "Z"), ('\u{1E91}', "z"), ('\u{1E92}', "Z"), ('\u{1E93}', "z"),
    ('\u{1E94}', "Z"), ('\u{1E95}', "z"), ('\u{1E96}', "h"), ('\u{1E97}', "t"),
    ('\u{1E98}', "w"), ('\u{1E99}', "y"), ('\u{1E9B}', "s"), ('\u{1E9E}', "SS"),
    ('\u{1EA0}', "A"), ('\u{1EA1}', "a"), ('\u{1EA2}', "A"), ('\u{1EA3}', "a"),
    ('\u{1EA4}', "A"), ('\u{1EA5}', "a"), ('\u{1EA6}', "A"), ('\u{1EA7}', "a"),
    ('\u{1EA8}', "A"), ('\u{1EA9}', "a"), ('\u{1EAA}', "A"), ('\u{1EAB}', "a"),
    ('\u{1EAC}', "A"), ('\u{1EAD}', "a"), ('\u{1EAE}', "A"), ('\u{1EAF}', "a"),
    ('\u{1EB0}', "A"), ('\u{1EB1}', "a"), ('\u{1EB2}', "A"), ('\u{1EB3}', "a"),
    ('\u{1EB4}', "A"), ('\u{1EB5}', "a"), ('\u{1EB6}', "A"), ('\u{1EB7}', "a"),
    ('\u{1EB8}', "E"), ('\u{1EB9}', "e"), ('\u{1EBA}', "E"), ('\u{1EBB}', "e"),
    ('\u{1EBC}', "E"), ('\u{1EBD}', "e"), ('\u{1EBE}', "E"), ('\u{1EBF}', "e"),
    ('\u{1EC0}', "E"), ('\u{1EC1}', "e"), ('\u{1EC2}', "E"), ('\u{1EC3}', "e"),
    ('\u{1EC4}', "E"), ('\u{1EC5}', "e"), ('\u{1EC6}', "E"), ('\u{1EC7}', "e"),
    ('\u{1EC8}', "I"), ('\u{1EC9}', "i"), ('\u{1ECA}', "I"), ('\u{1ECB}', "i"),
    ('\u{1ECC}', "O"), ('\u{1ECD}', "o"), ('\u{1ECE}', "O"), ('\u{1ECF}', "o"),
    ('\u{1ED0}', "O"), ('\u{1ED1}', "o"), ('\u{1ED2}', "O"), ('\u{1ED3}', "o"),
    ('\u{1ED4}', "O"), ('\u{1ED5}', "o"), ('\u{1ED6}', "O"), ('\u{1ED7}', "o"),
    ('\u{1ED8}', "O"), ('\u{1ED9}', "o"), ('\u{1EDA}', "O"), ('\u{1EDB}', "o"),
    ('\u{1EDC}', "O"), ('\u{1EDD}', "o"), ('\u{1EDE}', "O"), ('\u{1EDF}', "o"),
    ('\u{1EE0}', "O"), ('\u{1EE1}', "o"), ('\u{1EE2}', "O"), ('\u{1EE3}', "o"),
    ('\u{1EE4}', "U"), ('\u{1EE5}', "u"), ('\u{1EE6}', "U"), ('\u{1EE7}', "u"),
    ('\u{1EE8}', "U"), ('\u{1EE9}', "u"), ('\u{1EEA}', "U"), ('\u{1EEB}', "u"),
    ('\u{1EEC}', "U"), ('\u{1EED}', "u"), ('\u{1EEE}', "U"), ('\u{1EEF}', "u"),
    ('\u{1EF0}', "U"), ('\u{1EF1}', "u"), ('\u{1EF2}', "Y"), ('\u{1EF3}', "y"),
    ('\u{1EF4}', "Y"), ('\u{1EF5}', "y"), ('\u{1EF6}', "Y"), ('\u{1EF7}', "y"),
    ('\u{1EF8}', "Y"), ('\u{1EF9}', "y"),
];
