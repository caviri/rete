//! The **memory-bounded** builder of the postings text index
//! ([`crate::text_index2`]) — `--text-index` under `--memory-budget-mb`. It is
//! the postings side of [`crate::text_index_spill::TextSpill`], with the same
//! three steps:
//!
//! ```text
//! seal   (per chunk)  in-scope literals → analyse → c<i>.tok   (token, chunk-local p, o, tf, length, positions)
//! remap  (phase 3)    c<i>.tok × the chunk's predicate and object remaps → global.tok
//! runs                budget-sized, sorted by (token bytes, p, o), deduped → tok.run<k>
//! merge               k-way (dedup) → postings + token entries, statistics on the way
//! table               varint(num_tokens) ‖ entries ‖ block → block codec → token table, on disk
//! ```
//!
//! Each literal also writes one record under the **empty token**, which sorts
//! before every word: the merge reads those first and turns them into the
//! statistics (indexed literals and words, in all and per predicate) without a
//! second pass. They are not written to the token table.
//!
//! **Byte identity with the in-RAM build.** Both builds feed the same
//! [`PostingAcc`](crate::text_index2) the same hit sequence, and the token table
//! goes through the same streaming encoder, so the two files agree at any size.
//!
//! **Memory.** A sort run holds at most `run_bytes` of records, the merge one
//! record per run, and the posting being assembled at most
//! [`OVERFLOW_BYTES`] of bodies and of positions before the rest goes to disk.
//! Nothing is sized by the dataset.

#![cfg(not(target_arch = "wasm32"))]

use std::collections::BinaryHeap;
use std::fs::File;
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use crate::dictionary::Dictionary;
use crate::extbuild::ExtBuildError;
use crate::extbuild_remap::ChunkRemap;
use crate::extbuild_spill::{read_stream_varint, ZReader, ZWriter};
use crate::terms::{is_literal, literal_lexical};
use crate::text_index::{SectionWriter, TextIndexScope};
use crate::text_index2::{analyze, quantize_len, PostingAcc, Spool, StatsAcc};
use crate::varint::write_uvarint;

const READ_BUF: usize = 256 << 10;
const MAX_RUN_ARENA: usize = u32::MAX as usize;
/// Bytes of one in-memory record besides its arena bytes.
const REC_BYTES: usize = 20;

/// One record: a word (or, for the empty token, a literal) of one literal.
#[derive(Default)]
struct Rec {
    token: Vec<u8>,
    p: u32,
    o: u32,
    /// Words in the literal.
    len: u64,
    tf: u64,
    positions: Vec<u32>,
}

fn encode_rec(out: &mut Vec<u8>, r: &Rec, with_positions: bool) {
    out.clear();
    write_uvarint(out, r.token.len() as u64);
    out.extend_from_slice(&r.token);
    out.extend_from_slice(&r.p.to_le_bytes());
    out.extend_from_slice(&r.o.to_le_bytes());
    write_rest(out, r.len, r.tf, &r.positions, with_positions);
}

fn write_rest(out: &mut Vec<u8>, len: u64, tf: u64, positions: &[u32], with_positions: bool) {
    write_uvarint(out, len);
    write_uvarint(out, tf);
    if with_positions {
        write_uvarint(out, positions.len() as u64);
        for &x in positions {
            write_uvarint(out, u64::from(x));
        }
    }
}

fn eof() -> std::io::Error {
    std::io::ErrorKind::UnexpectedEof.into()
}

fn read_varint(rd: &mut impl BufRead) -> std::io::Result<Option<u64>> {
    let mut value = 0u64;
    let mut shift = 0u32;
    loop {
        let mut b = [0u8; 1];
        if rd.read(&mut b)? == 0 {
            return if shift == 0 { Ok(None) } else { Err(eof()) };
        }
        value |= u64::from(b[0] & 0x7f) << shift;
        if b[0] & 0x80 == 0 {
            return Ok(Some(value));
        }
        shift += 7;
        if shift > 63 {
            return Err(std::io::Error::other("text-index spill varint overflows"));
        }
    }
}

/// Read one record of a chunk or global spill into `r`; `false` at the end.
fn read_rec(rd: &mut impl BufRead, r: &mut Rec, with_positions: bool) -> std::io::Result<bool> {
    let Some(tl) = read_varint(rd)? else {
        return Ok(false);
    };
    r.token.resize(tl as usize, 0);
    rd.read_exact(&mut r.token)?;
    let mut w = [0u8; 4];
    rd.read_exact(&mut w)?;
    r.p = u32::from_le_bytes(w);
    rd.read_exact(&mut w)?;
    r.o = u32::from_le_bytes(w);
    r.len = read_varint(rd)?.ok_or_else(eof)?;
    r.tf = read_varint(rd)?.ok_or_else(eof)?;
    r.positions.clear();
    if with_positions {
        let n = read_varint(rd)?.ok_or_else(eof)?;
        for _ in 0..n {
            r.positions.push(read_varint(rd)?.ok_or_else(eof)? as u32);
        }
    }
    Ok(true)
}

/// Phase 1, inside a chunk seal: write a record per word of every in-scope
/// literal, and one under the empty token per literal, to `path`. `covered`
/// decides a predicate and records the listed ones it saw.
#[allow(clippy::too_many_arguments)]
pub(crate) fn spill_chunk(
    scope: &TextIndexScope,
    covered: &mut dyn FnMut(&str) -> bool,
    records: &mut u64,
    path: &Path,
    dict: &Dictionary,
    default: &[(String, String, String)],
    named: &[(u32, String, String, String)],
) -> Result<(), ExtBuildError> {
    let mut w = ZWriter::create(path)?;
    let named_in_scope = if scope.covers_named_graphs() {
        named
    } else {
        &[]
    };
    let triples = default
        .iter()
        .map(|(_, p, o)| (p, o))
        .chain(named_in_scope.iter().map(|(_, _, p, o)| (p, o)));
    let mut seen: std::collections::HashSet<(u32, u32)> = std::collections::HashSet::new();
    let mut buf = Vec::with_capacity(64);
    let mut rec = Rec::default();
    for (p, o) in triples {
        if !is_literal(o) || !covered(p) || crate::blob::is_blob_token(o) {
            continue;
        }
        let (Some(pid), Some(oid)) = (dict.predicate_id(p), dict.object_id(o)) else {
            return Err(ExtBuildError::Internal("chunk term missing from own dict"));
        };
        if !seen.insert((pid, oid)) {
            continue;
        }
        let Some(text) = literal_lexical(o) else {
            continue;
        };
        let words = analyze(&text, scope.fold_accents);
        if words.is_empty() {
            continue;
        }
        rec.p = pid;
        rec.o = oid;
        rec.len = words.len() as u64;
        // The literal marker.
        rec.token.clear();
        rec.tf = 0;
        rec.positions.clear();
        encode_rec(&mut buf, &rec, scope.positions);
        w.write_all(&buf)?;
        *records += 1;
        let mut by: std::collections::BTreeMap<&str, Vec<u32>> = std::collections::BTreeMap::new();
        for (i, word) in words.iter().enumerate() {
            by.entry(word.as_str()).or_default().push(i as u32);
        }
        for (word, pos) in by {
            rec.token.clear();
            rec.token.extend_from_slice(word.as_bytes());
            rec.tf = pos.len() as u64;
            rec.positions = if scope.positions { pos } else { Vec::new() };
            encode_rec(&mut buf, &rec, scope.positions);
            w.write_all(&buf)?;
            *records += 1;
        }
    }
    w.finish()?;
    Ok(())
}

/// Phase 3: append chunk `path`'s records to `out` with their predicate and
/// object ids remapped to global ones, then delete the chunk file.
pub(crate) fn remap_chunk(
    scope: &TextIndexScope,
    out: &mut ZWriter,
    path: &Path,
    maps: &ChunkRemap,
) -> Result<(), ExtBuildError> {
    if !path.exists() {
        return Ok(());
    }
    let mut rd = ZReader::open(path)?;
    let mut rec = Rec::default();
    let mut buf = Vec::with_capacity(64);
    let bad = || ExtBuildError::Internal("text-index record outside the chunk remap");
    while read_rec(&mut rd, &mut rec, scope.positions)? {
        rec.p = *maps
            .pred
            .get((rec.p as usize).wrapping_sub(1))
            .ok_or_else(bad)?;
        rec.o = *maps
            .obj
            .get((rec.o as usize).wrapping_sub(1))
            .ok_or_else(bad)?;
        encode_rec(&mut buf, &rec, scope.positions);
        out.write_all(&buf)?;
    }
    let _ = std::fs::remove_file(path);
    Ok(())
}

/// One sort run in memory: `token ‖ rest` bytes in an arena.
struct RunBuf {
    arena: Vec<u8>,
    recs: Vec<(u32, u32, u32, u32, u32)>, // (offset, token len, rest len, p, o)
}

impl RunBuf {
    fn bytes(&self) -> usize {
        self.arena.len() + self.recs.len() * REC_BYTES
    }

    fn token(&self, r: &(u32, u32, u32, u32, u32)) -> &[u8] {
        &self.arena[r.0 as usize..(r.0 + r.1) as usize]
    }

    fn rest(&self, r: &(u32, u32, u32, u32, u32)) -> &[u8] {
        &self.arena[(r.0 + r.1) as usize..(r.0 + r.1 + r.2) as usize]
    }

    /// Sort by `(token, p, o)`, drop duplicates, write to `path`.
    fn seal(&mut self, path: &Path) -> Result<(), ExtBuildError> {
        let arena = &self.arena;
        let tok = |r: &(u32, u32, u32, u32, u32)| &arena[r.0 as usize..(r.0 + r.1) as usize];
        let cmp = |a: &(u32, u32, u32, u32, u32), b: &(u32, u32, u32, u32, u32)| {
            tok(a).cmp(tok(b)).then((a.3, a.4).cmp(&(b.3, b.4)))
        };
        sort_recs(&mut self.recs, &cmp);
        self.recs
            .dedup_by(|a, b| (a.3, a.4) == (b.3, b.4) && tok(&*a) == tok(&*b));
        let mut w = RunWriter::create(path)?;
        for r in &self.recs {
            w.push(self.token(r), r.3, r.4, self.rest(r))?;
        }
        w.finish()?;
        self.arena.clear();
        self.recs.clear();
        Ok(())
    }
}

#[cfg(feature = "parallel")]
fn sort_recs<F>(v: &mut [(u32, u32, u32, u32, u32)], cmp: &F)
where
    F: Fn(&(u32, u32, u32, u32, u32), &(u32, u32, u32, u32, u32)) -> std::cmp::Ordering + Sync,
{
    use rayon::slice::ParallelSliceMut;
    v.par_sort_unstable_by(cmp);
}

#[cfg(not(feature = "parallel"))]
fn sort_recs<F>(v: &mut [(u32, u32, u32, u32, u32)], cmp: &F)
where
    F: Fn(&(u32, u32, u32, u32, u32), &(u32, u32, u32, u32, u32)) -> std::cmp::Ordering + Sync,
{
    v.sort_unstable_by(cmp);
}

/// A sort run, front-coded on the token, compressed.
struct RunWriter {
    z: ZWriter,
    prev: Vec<u8>,
    rec: Vec<u8>,
}

impl RunWriter {
    fn create(path: &Path) -> std::io::Result<Self> {
        Ok(RunWriter {
            z: ZWriter::create(path)?,
            prev: Vec::new(),
            rec: Vec::with_capacity(64),
        })
    }

    fn push(&mut self, token: &[u8], p: u32, o: u32, rest: &[u8]) -> std::io::Result<()> {
        let shared = self
            .prev
            .iter()
            .zip(token)
            .take_while(|(a, b)| a == b)
            .count();
        self.rec.clear();
        write_uvarint(&mut self.rec, shared as u64);
        write_uvarint(&mut self.rec, (token.len() - shared) as u64);
        self.rec.extend_from_slice(&token[shared..]);
        write_uvarint(&mut self.rec, u64::from(p));
        write_uvarint(&mut self.rec, u64::from(o));
        write_uvarint(&mut self.rec, rest.len() as u64);
        self.rec.extend_from_slice(rest);
        self.z.write_all(&self.rec)?;
        self.prev.truncate(shared);
        self.prev.extend_from_slice(&token[shared..]);
        Ok(())
    }

    fn finish(self) -> std::io::Result<u64> {
        self.z.finish()
    }
}

/// Reads a [`RunWriter`] run: the current record's fields.
struct RunReader {
    z: ZReader,
    token: Vec<u8>,
    p: u32,
    o: u32,
    rest: Vec<u8>,
}

impl RunReader {
    fn open(path: &Path) -> std::io::Result<Self> {
        Ok(RunReader {
            z: ZReader::open(path)?,
            token: Vec::new(),
            p: 0,
            o: 0,
            rest: Vec::new(),
        })
    }

    fn advance(&mut self) -> std::io::Result<bool> {
        let Some(shared) = read_stream_varint(&mut self.z)? else {
            return Ok(false);
        };
        let len = read_stream_varint(&mut self.z)?.ok_or_else(eof)? as usize;
        let shared = shared as usize;
        if shared > self.token.len() {
            return Err(std::io::Error::other("text-index run: bad shared prefix"));
        }
        self.token.truncate(shared);
        let at = self.token.len();
        self.token.resize(at + len, 0);
        self.z.read_exact(&mut self.token[at..])?;
        let p = read_stream_varint(&mut self.z)?.ok_or_else(eof)?;
        let o = read_stream_varint(&mut self.z)?.ok_or_else(eof)?;
        self.p = u32::try_from(p).map_err(|_| std::io::Error::other("text-index run: p"))?;
        self.o = u32::try_from(o).map_err(|_| std::io::Error::other("text-index run: o"))?;
        let rl = read_stream_varint(&mut self.z)?.ok_or_else(eof)? as usize;
        self.rest.resize(rl, 0);
        self.z.read_exact(&mut self.rest)?;
        Ok(true)
    }
}

/// Parse a record's `rest`: `(length, tf, positions)`.
fn parse_rest(rest: &[u8], with_positions: bool, positions: &mut Vec<u32>) -> (u64, u64) {
    let mut pos = 0usize;
    let mut take = || -> u64 {
        let (v, k) =
            crate::varint::read_uvarint(rest.get(pos..).unwrap_or_default()).unwrap_or((0, 1));
        pos += k;
        v
    };
    let len = take();
    let tf = take();
    positions.clear();
    if with_positions {
        let n = take();
        for _ in 0..n {
            positions.push(take() as u32);
        }
    }
    (len, tf)
}

/// Cut the global spill into sorted, deduped runs of at most `run_bytes`.
fn sort_runs(
    global: &Path,
    scope: &TextIndexScope,
    run_bytes: usize,
    path_of: &dyn Fn(&str) -> PathBuf,
) -> Result<Vec<PathBuf>, ExtBuildError> {
    let mut rd = ZReader::open_consuming(global)?;
    let mut run = RunBuf {
        arena: Vec::new(),
        recs: Vec::new(),
    };
    let mut runs = Vec::new();
    let mut rec = Rec::default();
    let mut rest = Vec::new();
    loop {
        let next = read_rec(&mut rd, &mut rec, scope.positions)?;
        rest.clear();
        if next {
            write_rest(&mut rest, rec.len, rec.tf, &rec.positions, scope.positions);
        }
        let need = rec.token.len() + rest.len();
        let full =
            run.bytes() + need + REC_BYTES > run_bytes || run.arena.len() + need > MAX_RUN_ARENA;
        if !run.recs.is_empty() && (!next || full) {
            let path = path_of(&format!("tok.run{}", runs.len()));
            run.seal(&path)?;
            runs.push(path);
        }
        if !next {
            break;
        }
        let off = u32::try_from(run.arena.len())
            .map_err(|_| ExtBuildError::Internal("text-index run arena overflow"))?;
        run.arena.extend_from_slice(&rec.token);
        run.arena.extend_from_slice(&rest);
        run.recs
            .push((off, rec.token.len() as u32, rest.len() as u32, rec.p, rec.o));
    }
    Ok(runs)
}

/// K-way merge of the runs into the section's entries and postings; returns
/// the statistics.
fn merge_runs<E: Write, P: Write>(
    runs: &[PathBuf],
    scope: &TextIndexScope,
    writer: &mut SectionWriter<E, P>,
    spool_dir: &dyn Fn(&str) -> PathBuf,
) -> Result<crate::text_index2::Text2Stats, ExtBuildError> {
    crate::build_trace::note_merge(runs.len());
    let mut readers: Vec<RunReader> = runs
        .iter()
        .map(|p| RunReader::open(p))
        .collect::<Result<_, _>>()?;
    type Item = std::cmp::Reverse<(Vec<u8>, u32, u32, usize)>;
    let mut heap: BinaryHeap<Item> = BinaryHeap::new();
    for (i, rd) in readers.iter_mut().enumerate() {
        if rd.advance()? {
            heap.push(std::cmp::Reverse((rd.token.clone(), rd.p, rd.o, i)));
        }
    }
    let mut stats = StatsAcc::default();
    let mut acc = PostingAcc::new(
        scope.positions,
        Spool::with_overflow(spool_dir("tok.body")),
        Spool::with_overflow(spool_dir("tok.pos")),
    );
    let mut current: Vec<u8> = Vec::new();
    let mut last_lit: Option<(u32, u32)> = None;
    let mut positions: Vec<u32> = Vec::new();
    while let Some(std::cmp::Reverse((mut token, p, o, i))) = heap.pop() {
        let (len, tf) = parse_rest(&readers[i].rest, scope.positions, &mut positions);
        if token.is_empty() {
            if last_lit != Some((p, o)) {
                stats.add(p, len);
                last_lit = Some((p, o));
            }
        } else {
            if token != current {
                acc.emit(&current, writer)?;
                std::mem::swap(&mut current, &mut token);
            }
            acc.push(p, o, tf as u32, quantize_len(len as usize), &positions)?;
        }
        let rd = &mut readers[i];
        if rd.advance()? {
            token.clear();
            token.extend_from_slice(&rd.token);
            heap.push(std::cmp::Reverse((token, rd.p, rd.o, i)));
        }
    }
    acc.emit(&current, writer)?;
    Ok(stats.finish())
}

/// Phase 3b: sort the global spill, merge it into the entries and postings, and
/// compress the token table. `None` when no literal was in scope.
pub(crate) fn finish(
    global: &Path,
    scope: &TextIndexScope,
    path_of: &dyn Fn(&str) -> PathBuf,
    run_bytes: usize,
    codec: u8,
    records: u64,
) -> Result<Option<crate::text_index_spill::TextSection>, ExtBuildError> {
    let runs = sort_runs(
        global,
        scope,
        run_bytes.clamp(1 << 10, MAX_RUN_ARENA),
        path_of,
    )?;
    crate::extbuild_resume::failpoint("in:text")?;
    let _ = std::fs::remove_file(global);

    let entries_path = path_of("tok.entries");
    let postings_path = path_of("tok.postings");
    let mut writer = SectionWriter::new(
        BufWriter::with_capacity(1 << 20, File::create(&entries_path)?),
        BufWriter::with_capacity(1 << 20, File::create(&postings_path)?),
    );
    let stats = merge_runs(&runs, scope, &mut writer, path_of)?;
    for r in &runs {
        let _ = std::fs::remove_file(r);
    }
    let (mut entries, mut postings, tokens, postings_len) = writer.finish();
    entries.flush()?;
    postings.flush()?;
    drop((entries, postings));

    if tokens == 0 {
        let _ = std::fs::remove_file(&entries_path);
        let _ = std::fs::remove_file(&postings_path);
        eprintln!("extbuild: text index — no literal in scope, no section written");
        return Ok(None);
    }

    let mut count = Vec::new();
    write_uvarint(&mut count, tokens);
    let mut block = Vec::new();
    crate::text_index2::encode_block(scope, &stats, &mut block);
    let table_path = path_of("tok.table");
    {
        let entries_len = std::fs::metadata(&entries_path)?.len();
        let src_len = count.len() as u64 + entries_len + block.len() as u64;
        let entries = BufReader::with_capacity(READ_BUF, File::open(&entries_path)?);
        let mut src = count.as_slice().chain(entries).chain(block.as_slice());
        let mut dst = BufWriter::with_capacity(1 << 20, File::create(&table_path)?);
        crate::file::compress_to(codec, src_len, &mut src, &mut dst)?;
        dst.flush()?;
    }
    let _ = std::fs::remove_file(&entries_path);
    let table_len = std::fs::metadata(&table_path)?.len();
    let mut head = Vec::new();
    write_uvarint(&mut head, table_len);
    let section = crate::text_index_spill::TextSection {
        head,
        table: table_path,
        table_len,
        postings: postings_path,
        postings_len,
        partial: false,
        named: scope.covers_named_graphs(),
        v2: true,
    };
    eprintln!(
        "extbuild: text index — {} token(s) from {} record(s), {} literal(s), {} byte(s) ({}; section kind 12)",
        tokens,
        records,
        stats.literals,
        section.len(),
        scope.describe(),
    );
    Ok(Some(section))
}
