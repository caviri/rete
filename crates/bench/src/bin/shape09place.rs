//! Placement of the format 0x09 shape order (experimental), measured over
//! HTTP: requests, bytes and wall time per query class, the 0x08 file's own
//! orders (SPO, PSO) against shape-order files built with different frame
//! placements from it.
//!
//! ```text
//! shape09place <plain.rete> <name=shaped.rete>... [--lookups N] [--latency MS]
//!              [--gaps KIB,KIB] [--classes lookup,sp,pred,star,full] [--seed N]
//! ```
//!
//! An in-process HTTP/1.1 server (keep-alive, `Range`) serves the files from
//! disk and sleeps `--latency` ms before answering each request: the injected
//! latency is per request, server side, so requests of one batch that the
//! client sends in parallel wait in parallel. It counts requests and body
//! bytes. The client is rete-core's `HttpRangeReader` (16 connections, its
//! coalescing gap set by `--gaps`, no whole-file fetch).
//!
//! Query classes, all ids (no dictionary work), every answer compared with
//! the 0x08 file's:
//!
//! - `lookup`: `N` random subjects (every subject with a default-graph row
//!   equally likely), `s ? ?`; cold (a fresh open per lookup, the open
//!   reported apart) and warm (one open for all).
//! - `sp`: the same subjects with one of their predicates, `s p ?`.
//! - `pred`: `? p ?` for the 10 most used predicates and the 10 around the
//!   median, a fresh open each (open not counted).
//! - `star`: `?s p1 ?o1 ... pk ?ok`, k = 3 and 6, the most used predicates of
//!   the two most used shapes with at least k predicates. 0x08: k PSO scans
//!   joined on the subject (what the engine's star join reads).
//! - `full`: every triple of the default graph.
//!
//! One JSON line per (target, gap, class), then a table.

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use rete_core::http::{FetchPolicy, HttpRangeReader};
use rete_core::index::IndexPermutation;
use rete_core::v06::shape::{ShapeOrder, StarItem};
use rete_core::{RangeReader, Rete};

// ---------------------------------------------------------------------------
// The server
// ---------------------------------------------------------------------------

struct Served {
    files: Vec<Mutex<File>>,
    lens: Vec<u64>,
    latency_ms: AtomicU64,
    requests: AtomicU64,
    bytes: AtomicU64,
}

impl Served {
    fn take(&self) -> (u64, u64) {
        (self.requests.swap(0, Relaxed), self.bytes.swap(0, Relaxed))
    }
}

fn serve(srv: Arc<Served>) -> Result<String> {
    let l = TcpListener::bind("127.0.0.1:0")?;
    let addr = l.local_addr()?;
    std::thread::spawn(move || {
        for c in l.incoming().flatten() {
            let srv = srv.clone();
            std::thread::spawn(move || {
                let _ = handle(c, &srv);
            });
        }
    });
    Ok(format!("http://{addr}"))
}

fn handle(c: TcpStream, srv: &Served) -> std::io::Result<()> {
    c.set_nodelay(true)?;
    let mut r = BufReader::new(c.try_clone()?);
    let mut w = c;
    loop {
        let mut line = String::new();
        if r.read_line(&mut line)? == 0 {
            return Ok(());
        }
        let mut it = line.split_whitespace();
        let method = it.next().unwrap_or("").to_string();
        let path = it.next().unwrap_or("").to_string();
        let mut range: Option<(u64, Option<u64>)> = None;
        loop {
            let mut h = String::new();
            if r.read_line(&mut h)? == 0 {
                return Ok(());
            }
            let h = h.trim_end();
            if h.is_empty() {
                break;
            }
            if let Some((k, v)) = h.split_once(':') {
                if k.eq_ignore_ascii_case("range") {
                    if let Some((a, b)) = v
                        .trim()
                        .strip_prefix("bytes=")
                        .and_then(|x| x.split_once('-'))
                    {
                        range = a.parse().ok().map(|a| (a, b.parse().ok()));
                    }
                }
            }
        }
        let lat = srv.latency_ms.load(Relaxed);
        if lat > 0 {
            std::thread::sleep(Duration::from_millis(lat));
        }
        srv.requests.fetch_add(1, Relaxed);
        let idx: usize = path.trim_start_matches("/f").parse().unwrap_or(usize::MAX);
        let Some(file) = srv.files.get(idx) else {
            write!(w, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n")?;
            continue;
        };
        let len = srv.lens[idx];
        if method == "HEAD" {
            write!(
                w,
                "HTTP/1.1 200 OK\r\nContent-Length: {len}\r\nAccept-Ranges: bytes\r\n\r\n"
            )?;
            w.flush()?;
            continue;
        }
        let (a, b) = match range {
            Some((a, b)) => (a, b.unwrap_or(len - 1).min(len - 1)),
            None => (0, len - 1),
        };
        if a >= len || b < a {
            write!(
                w,
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{len}\r\nContent-Length: 0\r\n\r\n"
            )?;
            continue;
        }
        let n = b - a + 1;
        let mut body = vec![0u8; n as usize];
        {
            let mut f = file.lock().unwrap();
            f.seek(SeekFrom::Start(a))?;
            f.read_exact(&mut body)?;
        }
        srv.bytes.fetch_add(n, Relaxed);
        let status = if range.is_some() {
            "206 Partial Content"
        } else {
            "200 OK"
        };
        write!(
            w,
            "HTTP/1.1 {status}\r\nContent-Length: {n}\r\nContent-Range: bytes {a}-{b}/{len}\r\nAccept-Ranges: bytes\r\n\r\n"
        )?;
        w.write_all(&body)?;
        w.flush()?;
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }
}

fn mix(x: u64) -> u64 {
    let mut z = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// An order-free digest of a set of rows: `(rows, sum of row hashes)`.
#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
struct Digest(u64, u64);

impl Digest {
    fn add(&mut self, row: &[u32]) {
        let h = row.iter().fold(0x5eed_u64, |h, &x| mix(h ^ x as u64));
        self.0 += 1;
        self.1 = self.1.wrapping_add(h);
    }
    fn join(&mut self, o: Digest) {
        self.0 += o.0;
        self.1 = self.1.wrapping_add(o.1);
    }
}

/// Every row of a star: the cartesian product of a subject's columns.
fn star_rows(d: &mut Digest, s: u32, cols: &[&[u32]]) {
    let k = cols.len();
    let mut at = vec![0usize; k];
    let mut row = vec![0u32; k + 1];
    row[0] = s;
    if cols.iter().any(|c| c.is_empty()) {
        return;
    }
    loop {
        for i in 0..k {
            row[i + 1] = cols[i][at[i]];
        }
        d.add(&row);
        let mut i = k;
        loop {
            if i == 0 {
                return;
            }
            i -= 1;
            at[i] += 1;
            if at[i] < cols[i].len() {
                break;
            }
            at[i] = 0;
        }
    }
}

/// A local file, for the workload (not counted).
struct Local(Mutex<File>, u64);

impl RangeReader for Local {
    fn len(&self) -> u64 {
        self.1
    }
    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let mut f = self.0.lock().unwrap();
        f.seek(SeekFrom::Start(offset))?;
        let mut b = vec![0u8; len as usize];
        f.read_exact(&mut b)?;
        Ok(b)
    }
    fn is_local(&self) -> bool {
        true
    }
}

fn local(path: &str) -> Result<Rete> {
    let f = File::open(path)?;
    let n = f.metadata()?.len();
    Ok(Rete::open_ranged_lazy(Local(Mutex::new(f), n))?)
}

fn http(url: &str, gap: u64) -> Result<HttpRangeReader> {
    let p = FetchPolicy {
        coalesce_gap: gap,
        whole_max: 0,
        retries: 0,
        ..FetchPolicy::default()
    };
    Ok(HttpRangeReader::open_with(url, p)?)
}

/// Totals of one class on one target.
#[derive(Default, Clone)]
struct Tally {
    ops: u64,
    requests: u64,
    bytes: u64,
    ms: f64,
    open_requests: u64,
    open_bytes: u64,
    open_ms: f64,
    digest: Digest,
}

impl Tally {
    fn add(&mut self, (q, b): (u64, u64), t: Instant) {
        self.ops += 1;
        self.requests += q;
        self.bytes += b;
        self.ms += t.elapsed().as_secs_f64() * 1e3;
    }
    fn open(&mut self, (q, b): (u64, u64), t: Instant) {
        self.open_requests += q;
        self.open_bytes += b;
        self.open_ms += t.elapsed().as_secs_f64() * 1e3;
    }
    fn json(&self) -> serde_json::Value {
        let n = self.ops.max(1) as f64;
        serde_json::json!({
            "ops": self.ops,
            "requests_per_op": self.requests as f64 / n,
            "kb_per_op": self.bytes as f64 / n / 1e3,
            "ms_per_op": self.ms / n,
            "open_requests_per_op": self.open_requests as f64 / n,
            "open_kb_per_op": self.open_bytes as f64 / n / 1e3,
            "open_ms_per_op": self.open_ms / n,
            "rows": self.digest.0,
        })
    }
}

// ---------------------------------------------------------------------------
// Workload
// ---------------------------------------------------------------------------

struct Work {
    picks: Vec<u32>,
    sp: Vec<(u32, u32)>,
    top: Vec<u32>,
    mid: Vec<u32>,
    stars: Vec<Vec<u32>>,
}

fn workload(shaped: &str, n: usize, seed: u64) -> Result<Work> {
    let rete = local(shaped)?;
    let so = rete
        .shape_order()
        .ok_or(anyhow!("{shaped}: no shape order"))??;
    let map = so.map_values()?;
    let present: Vec<u32> = (1..map.len() as u32)
        .filter(|&s| map[s as usize] != 0)
        .collect();
    let mut rng = Rng(seed);
    let picks: Vec<u32> = (0..n)
        .map(|_| present[(rng.next() % present.len() as u64) as usize])
        .collect();
    let mut sp = Vec::with_capacity(n);
    for &s in &picks {
        let rows = so.subject(s)?;
        sp.push((s, rows[(rng.next() % rows.len() as u64) as usize].0));
    }
    let mut count: HashMap<u32, u64> = HashMap::new();
    for item in so.star(&[], 64 << 20)? {
        match item? {
            StarItem::Part(part) => {
                let shape = &so.shapes()[part.rank as usize - 1];
                for i in 0..part.subjects().len() {
                    for (c, &(p, _)) in shape.preds.iter().enumerate() {
                        *count.entry(p).or_default() += part.objects(c, i)?.len() as u64;
                    }
                }
            }
            StarItem::Escape(rows) => {
                for (_, p, _) in rows {
                    *count.entry(p).or_default() += 1;
                }
            }
        }
    }
    let mut by: Vec<(u64, u32)> = count.iter().map(|(&p, &c)| (c, p)).collect();
    by.sort_unstable_by(|a, b| b.cmp(a));
    let top: Vec<u32> = by.iter().take(10).map(|x| x.1).collect();
    let m = by.len() / 2;
    let mid: Vec<u32> = by[m.saturating_sub(5)..(m + 5).min(by.len())]
        .iter()
        .map(|x| x.1)
        .filter(|p| !top.contains(p))
        .collect();
    let mut stars = Vec::new();
    for k in [3usize, 6] {
        for sh in so.shapes().iter().filter(|s| s.preds.len() >= k).take(2) {
            let mut ps: Vec<u32> = sh.preds.iter().map(|x| x.0).collect();
            ps.sort_by_key(|p| std::cmp::Reverse(count[p]));
            let mut set: Vec<u32> = ps[..k].to_vec();
            set.sort_unstable();
            if !stars.contains(&set) {
                stars.push(set);
            }
        }
    }
    Ok(Work {
        picks,
        sp,
        top,
        mid,
        stars,
    })
}

// ---------------------------------------------------------------------------
// Query classes
// ---------------------------------------------------------------------------

/// One query on an open file: the plain file through the engine's index,
/// or a shaped file through its shape order.
enum Q<'a> {
    Lookup(u32),
    Sp(u32, u32),
    Pred(u32),
    Star(&'a [u32]),
    Full,
}

fn run_plain(rete: &Rete, q: &Q) -> Result<Digest> {
    let idx = rete.default_index();
    let mut d = Digest::default();
    match *q {
        Q::Lookup(s) => {
            for (_, p, o) in idx.match_pattern((Some(s), None, None)) {
                d.add(&[s, p, o]);
            }
        }
        Q::Sp(s, p) => {
            for (_, _, o) in idx.match_pattern((Some(s), Some(p), None)) {
                d.add(&[s, p, o]);
            }
        }
        Q::Pred(p) => {
            for (s, _, o) in idx.scan_iter_on((None, Some(p), None), IndexPermutation::Pso) {
                d.add(&[s, p, o]);
            }
        }
        Q::Star(ps) => {
            // k predicate scans, joined on the subject.
            let cols: Vec<Vec<(u32, u32)>> = ps
                .iter()
                .map(|&p| {
                    idx.scan_iter_on((None, Some(p), None), IndexPermutation::Pso)
                        .map(|(s, _, o)| (s, o))
                        .collect()
                })
                .collect();
            let mut at = vec![0usize; cols.len()];
            'outer: loop {
                let mut s = 0u32;
                for (i, c) in cols.iter().enumerate() {
                    let Some(x) = c.get(at[i]) else {
                        break 'outer;
                    };
                    s = s.max(x.0);
                }
                let mut all = true;
                for (i, c) in cols.iter().enumerate() {
                    while at[i] < c.len() && c[at[i]].0 < s {
                        at[i] += 1;
                    }
                    if at[i] >= c.len() {
                        break 'outer;
                    }
                    all &= c[at[i]].0 == s;
                }
                if !all {
                    continue;
                }
                let mut objs: Vec<Vec<u32>> = Vec::with_capacity(cols.len());
                for (i, c) in cols.iter().enumerate() {
                    let mut v = Vec::new();
                    while at[i] < c.len() && c[at[i]].0 == s {
                        v.push(c[at[i]].1);
                        at[i] += 1;
                    }
                    objs.push(v);
                }
                let refs: Vec<&[u32]> = objs.iter().map(|v| v.as_slice()).collect();
                star_rows(&mut d, s, &refs);
            }
        }
        Q::Full => {
            for (s, p, o) in idx.scan_iter_on((None, None, None), IndexPermutation::Spo) {
                d.add(&[s, p, o]);
            }
        }
    }
    if rete.index_incomplete() {
        return Err(anyhow!("a tile fetch failed"));
    }
    Ok(d)
}

const BATCH: u64 = 32 << 20;

fn run_shape(so: &ShapeOrder, q: &Q) -> Result<Digest> {
    let mut d = Digest::default();
    match *q {
        Q::Lookup(s) => {
            for (p, o) in so.subject(s)? {
                d.add(&[s, p, o]);
            }
        }
        Q::Sp(s, p) => {
            for o in so.objects(s, p)? {
                d.add(&[s, p, o]);
            }
        }
        Q::Pred(p) => d.join(star(so, &[p], true)?),
        Q::Star(ps) => d.join(star(so, ps, false)?),
        Q::Full => d.join(star(so, &[], false)?),
    }
    Ok(d)
}

/// A star scan's rows (`flat`: one predicate, rows `(s, p, o)`).
fn star(so: &ShapeOrder, ps: &[u32], flat: bool) -> Result<Digest> {
    let mut d = Digest::default();
    let mut esc: Vec<(u32, u32, u32)> = Vec::new();
    for item in so.star(ps, BATCH)? {
        match item? {
            StarItem::Part(part) => {
                let shape = &so.shapes()[part.rank as usize - 1];
                for (i, &s) in part.subjects().iter().enumerate() {
                    if ps.is_empty() {
                        for (c, &(p, _)) in shape.preds.iter().enumerate() {
                            for &o in part.objects(c, i)? {
                                d.add(&[s, p, o]);
                            }
                        }
                    } else if flat {
                        for &o in part.objects(0, i)? {
                            d.add(&[s, ps[0], o]);
                        }
                    } else {
                        let cols: Vec<&[u32]> = (0..ps.len())
                            .map(|c| part.objects(c, i))
                            .collect::<Result<_, _>>()?;
                        star_rows(&mut d, s, &cols);
                    }
                }
            }
            StarItem::Escape(rows) => {
                if ps.is_empty() {
                    for (s, p, o) in rows {
                        d.add(&[s, p, o]);
                    }
                } else {
                    esc.extend(rows.into_iter().filter(|r| ps.contains(&r.1)));
                }
            }
        }
    }
    // Escaped subjects: rows sorted by (s, p, o) already, tile after tile.
    let mut i = 0usize;
    while i < esc.len() {
        let s = esc[i].0;
        let mut j = i;
        while j < esc.len() && esc[j].0 == s {
            j += 1;
        }
        let rows = &esc[i..j];
        if flat {
            for &(s, p, o) in rows {
                d.add(&[s, p, o]);
            }
        } else {
            let cols: Vec<Vec<u32>> = ps
                .iter()
                .map(|&p| rows.iter().filter(|r| r.1 == p).map(|r| r.2).collect())
                .collect();
            let refs: Vec<&[u32]> = cols.iter().map(|v| v.as_slice()).collect();
            star_rows(&mut d, s, &refs);
        }
        i = j;
    }
    Ok(d)
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

struct Target {
    name: String,
    url: String,
    shaped: bool,
}

/// Run `qs` on `t`: each on a fresh open (`cold`) or all on one. The open
/// (the file's lazy open, and for a shaped file the shape order's: the table
/// and the map directory) is counted apart.
fn measure(
    srv: &Served,
    t: &Target,
    gap: u64,
    qs: &[Q],
    cold: bool,
) -> Result<(Tally, Vec<Digest>)> {
    let mut tally = Tally::default();
    let mut out = Vec::with_capacity(qs.len());
    let one = |rete: &Rete, so: Option<&ShapeOrder>, q: &Q, tally: &mut Tally| -> Result<Digest> {
        srv.take();
        let t0 = Instant::now();
        let d = match so {
            Some(so) => run_shape(so, q)?,
            None => run_plain(rete, q)?,
        };
        tally.add(srv.take(), t0);
        tally.digest.join(d);
        Ok(d)
    };
    fn shape_order(rete: &Rete, shaped: bool) -> Result<Option<ShapeOrder<'_>>> {
        if !shaped {
            return Ok(None);
        }
        Ok(Some(rete.shape_order().ok_or(anyhow!("no shape order"))??))
    }
    if cold {
        for q in qs {
            srv.take();
            let t0 = Instant::now();
            let rete = Rete::open_ranged_lazy(http(&t.url, gap)?)?;
            let so = shape_order(&rete, t.shaped)?;
            tally.open(srv.take(), t0);
            out.push(one(&rete, so.as_ref(), q, &mut tally)?);
        }
    } else {
        srv.take();
        let t0 = Instant::now();
        let rete = Rete::open_ranged_lazy(http(&t.url, gap)?)?;
        let so = shape_order(&rete, t.shaped)?;
        tally.open(srv.take(), t0);
        for q in qs {
            out.push(one(&rete, so.as_ref(), q, &mut tally)?);
        }
    }
    Ok((tally, out))
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut files: Vec<String> = Vec::new();
    let mut lookups = 1000usize;
    let mut latency = 0u64;
    let mut gaps: Vec<u64> = vec![32];
    let mut classes = "lookup,sp,pred,star,full".to_string();
    let mut seed = 9u64;
    let mut i = 0usize;
    while i < args.len() {
        let a = &args[i];
        let v = || args.get(i + 1).cloned().ok_or(anyhow!("{a} needs a value"));
        match a.as_str() {
            "--lookups" => lookups = v()?.parse()?,
            "--latency" => latency = v()?.parse()?,
            "--gaps" => {
                gaps = v()?
                    .split(',')
                    .map(|x| x.parse())
                    .collect::<Result<_, _>>()?
            }
            "--classes" => classes = v()?,
            "--seed" => seed = v()?.parse()?,
            _ => {
                files.push(a.clone());
                i += 1;
                continue;
            }
        }
        i += 2;
    }
    if files.len() < 2 {
        return Err(anyhow!(
            "usage: shape09place <plain.rete> <name=shaped.rete>... [--lookups N] [--latency MS] [--gaps KIB,..] [--classes ..] [--seed N]"
        ));
    }
    let mut paths = Vec::new();
    let mut names = Vec::new();
    for (k, f) in files.iter().enumerate() {
        let (n, p) = match f.split_once('=') {
            Some((n, p)) => (n.to_string(), p.to_string()),
            None if k == 0 => ("0x08".to_string(), f.clone()),
            None => (format!("v{k}"), f.clone()),
        };
        names.push(n);
        paths.push(p);
    }
    let srv = Arc::new(Served {
        files: paths
            .iter()
            .map(|p| File::open(p).map(Mutex::new))
            .collect::<Result<_, _>>()?,
        lens: paths
            .iter()
            .map(|p| std::fs::metadata(p).map(|m| m.len()))
            .collect::<Result<_, _>>()?,
        latency_ms: AtomicU64::new(0),
        requests: AtomicU64::new(0),
        bytes: AtomicU64::new(0),
    });
    let base = serve(srv.clone())?;
    let targets: Vec<Target> = names
        .iter()
        .enumerate()
        .map(|(k, n)| Target {
            name: n.clone(),
            url: format!("{base}/f{k}"),
            shaped: k > 0,
        })
        .collect();
    let t0 = Instant::now();
    let w = workload(&paths[1], lookups, seed)?;
    eprintln!(
        "workload in {:.1}s: {} lookups, top {:?}, mid {:?}, stars {:?}",
        t0.elapsed().as_secs_f64(),
        w.picks.len(),
        w.top,
        w.mid,
        w.stars
    );
    srv.latency_ms.store(latency, Relaxed);

    let lookup_q: Vec<Q> = w.picks.iter().map(|&s| Q::Lookup(s)).collect();
    let sp_q: Vec<Q> = w.sp.iter().map(|&(s, p)| Q::Sp(s, p)).collect();
    let top_q: Vec<Q> = w.top.iter().map(|&p| Q::Pred(p)).collect();
    let mid_q: Vec<Q> = w.mid.iter().map(|&p| Q::Pred(p)).collect();
    let star3: Vec<Q> = w
        .stars
        .iter()
        .filter(|s| s.len() == 3)
        .map(|s| Q::Star(s))
        .collect();
    let star6: Vec<Q> = w
        .stars
        .iter()
        .filter(|s| s.len() == 6)
        .map(|s| Q::Star(s))
        .collect();
    let full_q = vec![Q::Full];
    let mut plan: Vec<(&str, &[Q], bool)> = Vec::new();
    for c in classes.split(',') {
        match c {
            "lookup" => {
                plan.push(("lookup_cold", &lookup_q, true));
                plan.push(("lookup_warm", &lookup_q, false));
            }
            "sp" => {
                plan.push(("sp_cold", &sp_q, true));
                plan.push(("sp_warm", &sp_q, false));
            }
            "pred" => {
                plan.push(("pred_top10", &top_q, true));
                plan.push(("pred_mid10", &mid_q, true));
            }
            "star" => {
                plan.push(("star3", &star3, true));
                plan.push(("star6", &star6, true));
            }
            "full" => plan.push(("full", &full_q, true)),
            _ => return Err(anyhow!("unknown class {c}")),
        }
    }

    let mut bad = 0usize;
    let mut table: Vec<(String, String, Tally)> = Vec::new();
    for &(class, qs, cold) in &plan {
        let mut truth: Option<Vec<Digest>> = None;
        for t in &targets {
            let tgaps: Vec<u64> = if t.shaped {
                gaps.clone()
            } else {
                vec![gaps[0]]
            };
            for &g in &tgaps {
                let t1 = Instant::now();
                let (tally, ds) = measure(&srv, t, g << 10, qs, cold)?;
                let same = match &truth {
                    None => {
                        truth = Some(ds);
                        true
                    }
                    Some(want) => *want == ds,
                };
                if !same {
                    bad += 1;
                    eprintln!("MISMATCH: {class} on {} differs from the 0x08 file", t.name);
                }
                let mut j = tally.json();
                j["class"] = class.into();
                j["target"] = t.name.clone().into();
                j["gap_kib"] = g.into();
                j["latency_ms"] = latency.into();
                j["same"] = same.into();
                j["secs"] = t1.elapsed().as_secs_f64().into();
                println!("{j}");
                table.push((class.to_string(), format!("{}@{g}", t.name), tally));
            }
        }
    }
    println!(
        "\n{:<12} {:<16} {:>9} {:>11} {:>10} {:>9} {:>9}",
        "class", "target@gapKiB", "req/op", "KB/op", "ms/op", "open req", "open KB"
    );
    for (c, t, x) in &table {
        let n = x.ops.max(1) as f64;
        println!(
            "{:<12} {:<16} {:>9.2} {:>11.1} {:>10.1} {:>9.2} {:>9.1}",
            c,
            t,
            x.requests as f64 / n,
            x.bytes as f64 / n / 1e3,
            x.ms / n,
            x.open_requests as f64 / n,
            x.open_bytes as f64 / n / 1e3
        );
    }
    if bad > 0 {
        return Err(anyhow!("{bad} answers differ"));
    }
    Ok(())
}
