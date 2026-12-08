//! The ranged-read group: read a `.rete` by fetching only the byte ranges each
//! operation needs — the pyramid summary (`summary_url`), a triple pattern
//! (`query_url`), or a full SPARQL query (`sparql_url`) — never a full load.
//! The source is an `http(s)://` URL or a local path: both go through the same
//! lazy tile-faulting reads, so a file larger than RAM stays queryable in
//! bounded memory (the local case is how the external build's output is
//! validated). Each wraps the transport in a `CountingReader` and reports bytes
//! fetched + range-request count. The load-it-all on-disk variants live in
//! `commands::query` / `commands::inspect`.

use rete_core::{
    auto_block, BlockCacheReader, CountingReader, RangeReader, Rete, SearchView, SummaryView,
};

use crate::commands::card;
use crate::commands::range_source::RangedSourceReader;
use crate::commands::render::print_query_output_warned;

/// A reader for the front of a file: what the CARD tier needs, in the fewest
/// requests.
///
/// The open already holds the first 128 KiB (the length probe is that GET,
/// SPEC §4.6), and a format `0x06` file keeps its header, root, card region
/// and statistics inside it. Where the header says the front is longer, this
/// fetches the missing part **once**, sized from the header (to the end of the card, and of the record when it is printed), and serves every
/// later read from it. It counts what goes over the wire, not the reads the
/// card code makes of memory it already holds.
struct FrontReader<R> {
    inner: R,
    /// The follow-up read: `(offset, bytes)`, when the front outruns the first read.
    follow_up: Option<(u64, Vec<u8>)>,
    requests: std::sync::atomic::AtomicU64,
    bytes: std::sync::atomic::AtomicU64,
}

impl<R: RangeReader> FrontReader<R> {
    /// `want_record`: whether the build record will be printed. A `0x06` front is
    /// then read to the end of the card (and the record), not to the end of the
    /// card region, which holds as much slack again.
    fn open(inner: R, want_record: bool) -> anyhow::Result<Self> {
        use std::sync::atomic::AtomicU64;
        let held = inner.resident_prefix();
        let mut me = FrontReader {
            inner,
            follow_up: None,
            // The open's own GET, when it left bytes behind.
            requests: AtomicU64::new(u64::from(held > 0)),
            bytes: AtomicU64::new(held),
        };
        let head = me
            .inner
            .read_at(0, (rete_core::HEADER_LEN as u64).min(me.inner.len()))?;
        // The span of the file the card code will read after the header.
        let want = if head.get(4).is_some_and(|&v| rete_core::v06::reads(v)) {
            let h = rete_core::v06::Header06::from_bytes(&head)?;
            let (c, b) = (h.card_range(), h.build_range());
            let mut hi = h.card_region_offset();
            if c.len > 0 {
                hi = hi.max(c.offset + c.len);
            }
            if want_record && b.len > 0 {
                hi = hi.max(b.offset + b.len);
            }
            Some((0, hi))
        } else {
            let h = rete_core::Header::from_bytes(&head)?;
            let spans = [
                (h.metadata_offset, h.metadata_len),
                (h.build_info_offset, h.build_info_len),
            ];
            let live = spans.iter().filter(|s| s.1 > 0);
            let lo = live.clone().map(|s| s.0).min();
            let hi = live.map(|s| s.0 + s.1).max();
            lo.zip(hi)
        };
        if let Some((lo, hi)) = want {
            let hi = hi.min(me.inner.len());
            if hi > held && hi > lo {
                // Keep the held part (from memory) in front of the fetched
                // one, so a read that spans the two is still one read of memory.
                let from = lo.max(held);
                let fetched = me.inner.read_at(from, hi - from)?;
                me.requests
                    .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                me.bytes
                    .fetch_add(fetched.len() as u64, std::sync::atomic::Ordering::Relaxed);
                if lo < held {
                    let mut bytes = me.inner.read_at(lo, held - lo)?;
                    bytes.extend_from_slice(&fetched);
                    me.follow_up = Some((lo, bytes));
                } else {
                    me.follow_up = Some((from, fetched));
                }
            }
        }
        Ok(me)
    }

    fn requests(&self) -> u64 {
        self.requests.load(std::sync::atomic::Ordering::Relaxed)
    }

    fn bytes_read(&self) -> u64 {
        self.bytes.load(std::sync::atomic::Ordering::Relaxed)
    }
}

impl<R: RangeReader> RangeReader for FrontReader<R> {
    fn is_local(&self) -> bool {
        self.inner.is_local()
    }

    fn len(&self) -> u64 {
        self.inner.len()
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let end = offset.saturating_add(len);
        if let Some((lo, bytes)) = &self.follow_up {
            if offset >= *lo && end <= lo + bytes.len() as u64 {
                let from = (offset - lo) as usize;
                return Ok(bytes[from..from + len as usize].to_vec());
            }
        }
        let out = self.inner.read_at(offset, len)?;
        if end > self.inner.resident_prefix() {
            // Not in memory: a real request.
            self.requests
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            self.bytes
                .fetch_add(out.len() as u64, std::sync::atomic::Ordering::Relaxed);
        }
        Ok(out)
    }
}

/// Fetch just the embedded Dataset Card (and, when present, the adjacent
/// build-info record) over HTTP — the index-free CARD tier. On a format `0x06`
/// file that is the one first read (the first 128 KiB, which holds the header,
/// the root, the card region and the statistics) and, only when the header
/// says the front is longer, one follow-up sized from it. It never reads the
/// dictionary, index, or pyramid, and it never fetches a small file whole: the
/// cold-start self-description a newcomer needs before they know what to query.
pub(crate) fn card_url(
    url: &str,
    json: bool,
    format: Option<&str>,
    sha256: Option<&str>,
    full: bool,
) -> anyhow::Result<()> {
    let format = card::CardFormat::resolve(json, format)?;
    // The Croissant projection does not print the build record.
    let want_record = !matches!(format, card::CardFormat::Croissant);
    let reader = FrontReader::open(RangedSourceReader::open_front(url)?, want_record)?;
    let total = reader.len();
    let mut read = card::load_card_and_build_ranged_with(&reader, want_record)?;
    if full {
        card::merge_annex(&mut read, &reader)?;
    }
    match &read.card {
        None => println!("(no dataset card — {})", read.text_index.describe()),
        Some(dataset_card) => {
            // The content hash is carried in the header we already fetched.
            let checksum = card::hex16(&read.header.content_hash);
            card::print_card(
                dataset_card,
                read.build.as_ref(),
                &checksum,
                url,
                format,
                sha256,
            )?;
        }
    }
    eprintln!(
        "fetched {} of {} bytes in {} range request(s) — index NOT fetched",
        reader.bytes_read(),
        total,
        reader.requests()
    );
    Ok(())
}

/// Search a `.rete` over HTTP — the remote `rete search`, in both its modes.
///
/// The open is deliberately narrower than [`sparql_url`]'s: a [`SearchView`]
/// fetches the subject halves of the dictionary and stops. No object-only
/// directory, no permutation tile directories, no pyramid, no index — on
/// `epfl-infoscience.rete` that is 29.5 MB against 270 MB for an open that
/// answers nothing at all. `--contains` then faults the TEXT_INDEX
/// token table once and one range per posting list; the bare prefix mode faults
/// the pyramid (where the label index lives) instead. The byte report on stderr
/// is the point of the command as much as the hits are — it shows how little of
/// a multi-gigabyte file a search actually has to read.
pub(crate) fn search_url(
    url: &str,
    prefix: &str,
    words: &[String],
    contains_prefix: Option<&str>,
    limit: usize,
    json: bool,
) -> anyhow::Result<()> {
    let reader = std::sync::Arc::new(CountingReader::new(RangedSourceReader::open(url)?));
    let total = reader.len();
    // Same block-cache arrangement as `sparql_url`: a search's reads are few and
    // scattered (a posting here, a dictionary chunk there), which is exactly the
    // shape a read-through cache coalesces. `RETE_BLOCK_KB=0` disables it.
    let block: u64 = match std::env::var("RETE_BLOCK_KB")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
    {
        Some(kb) => kb * 1024,
        None => auto_block(total),
    };
    let view = if block == 0 {
        SearchView::open_ranged(reader.clone())?
    } else {
        SearchView::open_ranged(std::sync::Arc::new(BlockCacheReader::new(
            reader.clone(),
            block,
        )))?
    };

    let full_text = !words.is_empty() || contains_prefix.is_some();
    if full_text && !view.has_text_index() {
        if json {
            println!(
                "{{\"schemaVersion\":{},\"matches\":[]}}",
                crate::JSON_SCHEMA_VERSION
            );
        } else {
            eprintln!("(this file has no text index — rebuild with `rete build --text-index`)");
        }
        return Ok(());
    }
    if !full_text && !view.has_labels() {
        if json {
            println!(
                "{{\"schemaVersion\":{},\"matches\":[]}}",
                crate::JSON_SCHEMA_VERSION
            );
        } else {
            eprintln!("(this file has no label index — rebuild with `rete build --label-index`)");
        }
        return Ok(());
    }

    // `(label, subject)` in prefix mode; full-text yields subjects only, so the
    // label side stays empty and the printers below branch on it.
    let hits: Vec<(Option<String>, String)> = if full_text {
        let word_refs: Vec<&str> = words.iter().map(String::as_str).collect();
        view.text_search(&word_refs, contains_prefix, limit)
            .into_iter()
            .map(|iri| (None, iri))
            .collect()
    } else {
        view.prefix_search(prefix, limit)
            .into_iter()
            .map(|(label, iri)| (Some(label), iri))
            .collect()
    };

    if json {
        let items: Vec<String> = hits
            .iter()
            .map(|(label, iri)| match label {
                Some(l) => format!(
                    "{{\"label\":{},\"subject\":{}}}",
                    crate::commands::inspect::json_str(l),
                    crate::commands::inspect::json_str(iri)
                ),
                None => format!(
                    "{{\"subject\":{}}}",
                    crate::commands::inspect::json_str(iri)
                ),
            })
            .collect();
        println!(
            "{{\"schemaVersion\":{},\"matches\":[{}]}}",
            crate::JSON_SCHEMA_VERSION,
            items.join(",")
        );
    } else if hits.is_empty() {
        if full_text {
            let mut terms: Vec<String> = words.to_vec();
            if let Some(p) = contains_prefix {
                terms.push(format!("{p}*"));
            }
            println!("(no entities contain {})", terms.join(" + "));
        } else {
            println!("(no labels match \"{prefix}\")");
        }
    } else {
        for (label, iri) in &hits {
            match label {
                Some(l) => println!("{l}\t{iri}"),
                None => println!("{iri}"),
            }
        }
    }
    eprintln!(
        "fetched {} of {} bytes in {} range request(s) — index NOT fetched",
        reader.bytes_read(),
        total,
        reader.requests()
    );
    Ok(())
}

/// Fetch just the pyramid summary (coarse graph) over HTTP — header, dictionary,
/// and summary only, skipping the (large) triple index.
pub(crate) fn summary_url(url: &str) -> anyhow::Result<()> {
    let reader = CountingReader::new(RangedSourceReader::open(url)?);
    let total = reader.len();
    match SummaryView::open_ranged(&reader)? {
        Some(view) => {
            println!(
                "pyramid round {} — {} communities, {} superedge(s):",
                view.round,
                view.community_count(),
                view.summary.len()
            );
            for e in &view.summary {
                let pred = view
                    .predicate_term(e.predicate)
                    .unwrap_or_else(|| format!("#{}", e.predicate));
                let arrow = if e.s_comm == e.o_comm {
                    "(internal)"
                } else {
                    "->"
                };
                println!(
                    "  C{} {arrow} C{}  via {pred}  x{}",
                    e.s_comm, e.o_comm, e.count
                );
            }
            // The schema pyramid (leveled type histogram) rides the same
            // index-free fetch — show it after the super-edge graph.
            crate::commands::inspect::render_schema_overview(&view);
            eprintln!(
                "fetched {} of {} bytes in {} range request(s) — index NOT fetched",
                reader.bytes_read(),
                total,
                reader.requests()
            );
        }
        None => eprintln!("file has no pyramid"),
    }
    Ok(())
}

/// Query a triple pattern over HTTP: header + dictionary + the one selected
/// SPO/POS/OSP permutation payload. Unknown bound terms skip the index.
pub(crate) fn query_url(
    url: &str,
    s: Option<String>,
    p: Option<String>,
    o: Option<String>,
) -> anyhow::Result<()> {
    let reader = CountingReader::new(RangedSourceReader::open(url)?);
    let total = reader.len();
    let results = Rete::query_ranged(&reader, s.as_deref(), p.as_deref(), o.as_deref())?;
    for (s, p, o) in &results {
        println!("{s} {p} {o} .");
    }
    eprintln!(
        "{} result(s) · fetched {} bytes in {} range request(s) (file is {} bytes)",
        results.len(),
        reader.bytes_read(),
        reader.requests(),
        total
    );
    Ok(())
}

/// The transport of a lazily opened URL: the physical range reads, counted.
pub(crate) type CountedSource = std::sync::Arc<CountingReader<RangedSourceReader>>;

/// Open `url` (or a local path) the way every query over HTTP does: the lazy
/// ranged open (header, dictionary and tile directories up front; dictionary
/// chunks and index tiles faulted in on demand), behind a read-through block
/// cache, with the dictionary, tile and block caches capped by `budget` (`None`
/// = unlimited). The returned reader counts the physical fetches.
///
/// `sparql-url` and `federate` both open through here, so they cannot drift
/// apart again: `federate` used to open URL sources with the eager
/// `Rete::open_ranged`, which reads the whole dictionary and index directory up
/// front with no cache bound, and a 4 GiB container running it over three
/// 55–63 GB files was killed after 403 s where `sparql-url` answered each.
///
/// The block size is `RETE_BLOCK_KB` when set (`0` disables the cache, one
/// fetch per logical read), else auto-tuned from the file length exactly like
/// the wasm client: bigger files get bigger blocks, so a remote query makes far
/// fewer round trips. The cache sits above the counting reader, so a query's
/// scattered range reads coalesce into a few aligned block fetches over any
/// single-range backend, S3 included.
pub(crate) fn open_url_lazy(
    url: &str,
    budget: Option<u64>,
) -> anyhow::Result<(Rete, CountedSource)> {
    let reader = std::sync::Arc::new(CountingReader::new(RangedSourceReader::open(url)?));
    let total = reader.len();
    let block: u64 = match std::env::var("RETE_BLOCK_KB")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
    {
        Some(kb) => kb * 1024,
        None => auto_block(total),
    };
    let rete = if block == 0 {
        Rete::open_ranged_lazy(reader.clone())?
    } else {
        let mut bc = BlockCacheReader::new(reader.clone(), block);
        let block_cap = rete_core::split_memory_budget(budget.unwrap_or(u64::MAX)).block_cache;
        if block_cap != u64::MAX {
            bc = bc.with_cache_cap(block_cap);
        }
        Rete::open_ranged_lazy(std::sync::Arc::new(bc))?
    };
    // The dictionary and tile caches follow the budget (the lazy open applied
    // the default; this re-applies an explicit figure or unlimited).
    rete.set_memory_budget(budget);
    Ok((rete, reader))
}

/// Run SPARQL against a `.rete` over HTTP(S) with **lazy tile faulting**: the
/// open fetches the header, dictionary, pyramid, and the index's small tile
/// directories; index tiles are then fetched one range request at a time, only
/// when the query's scans and probes actually touch them. A selective query
/// reads O(touched tiles), not the whole index. (Pre-tiling v0.1 files fall
/// back to fetching the index whole.)
#[allow(clippy::too_many_arguments)]
pub(crate) fn sparql_url(
    url: &str,
    query: &str,
    json: bool,
    entail: bool,
    union_default_graph: bool,
    memory_budget_mb: Option<u64>,
    limits: rete_core::QueryLimits,
    surface: rete_core::ingest::QuotedTripleSurface,
    services: &super::service_http::ServiceArgs,
) -> anyhow::Result<()> {
    let budget = super::range_source::query_budget(memory_budget_mb);
    let (mut rete, reader) = open_url_lazy(url, budget)?;
    let total = reader.len();
    // What the open pulled counts against `--max-fetch-mb` too: it is the command's
    // total. A small file is fetched whole by the open (up to 8 MiB), so the query
    // itself would read nothing from the network and no limit could ever stop it.
    let limits = charge_open(limits, reader.bytes_read())?;
    // SERVICE blocks federate to remote SPARQL endpoints over HTTP, or to
    // `.rete` files (see `ServiceArgs`).
    rete.set_service_client(services.client()?);
    let opts = rete_core::QueryOpts {
        reason: entail,
        union_default_graph,
        limits,
        quoted_triple_syntax: surface,
    };
    let (result, warnings) = rete_core::eval_query_with_warnings(&rete, query, opts)
        .map_err(|e| anyhow::anyhow!("{e}"))?;
    // Lazy tile fetches surface failures out-of-band: a partial answer must
    // become an error, never quietly fewer rows.
    if rete.index_incomplete() {
        anyhow::bail!(
            "a range request failed while streaming index tiles from {url}; \
             results would be incomplete — retry"
        );
    }
    print_query_output_warned(&result, &warnings, json);
    eprintln!(
        "(fetched {} bytes in {} range request(s); file is {} bytes)",
        reader.bytes_read(),
        reader.requests(),
        total
    );
    Ok(())
}

/// Explain a triple-pattern result over a **remote** `.rete` — which permutation,
/// section, and byte ranges answered it — fetching only the routed tiles. The CLI
/// counterpart of the browser's `why_url`, mirroring [`sparql_url`]'s lazy
/// block-cached open.
pub(crate) fn why_url(
    url: &str,
    subject: Option<String>,
    predicate: Option<String>,
    object: Option<String>,
    json: bool,
) -> anyhow::Result<()> {
    let reader = std::sync::Arc::new(CountingReader::new(RangedSourceReader::open(url)?));
    let total = reader.len();
    // Block size: an explicit `RETE_BLOCK_KB` wins (0 disables the cache); else
    // auto-tune from the file length, exactly like the wasm client — bigger files
    // get bigger blocks, so a remote query makes far fewer round trips.
    let block: u64 = match std::env::var("RETE_BLOCK_KB")
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
    {
        Some(kb) => kb * 1024,
        None => auto_block(total),
    };
    let rete = if block == 0 {
        Rete::open_ranged_lazy(reader.clone())?
    } else {
        Rete::open_ranged_lazy(std::sync::Arc::new(BlockCacheReader::new(
            reader.clone(),
            block,
        )))?
    };
    let results =
        rete.query_with_provenance(subject.as_deref(), predicate.as_deref(), object.as_deref());
    if rete.index_incomplete() {
        anyhow::bail!(
            "a range request failed while explaining the pattern over {url}; the \
             provenance would be incomplete — retry"
        );
    }
    crate::commands::query::print_provenance(
        subject.as_deref(),
        predicate.as_deref(),
        object.as_deref(),
        &results,
        json,
    )?;
    eprintln!(
        "(fetched {} bytes in {} range request(s); file is {} bytes)",
        reader.bytes_read(),
        reader.requests(),
        total
    );
    Ok(())
}

#[cfg(test)]
mod front_reader_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    /// A file image whose reader holds only its first `held` bytes in memory,
    /// as an HTTP reader does after a first GET shorter than the front. It
    /// counts the reads that fall outside them.
    struct Partial {
        data: Vec<u8>,
        held: u64,
        network: AtomicU64,
    }

    impl RangeReader for Partial {
        fn len(&self) -> u64 {
            self.data.len() as u64
        }
        fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
            if offset + len > self.held {
                self.network.fetch_add(1, Ordering::Relaxed);
            }
            Ok(self.data[offset as usize..(offset + len) as usize].to_vec())
        }
        fn resident_prefix(&self) -> u64 {
            self.held
        }
    }

    fn image() -> Vec<u8> {
        use rete_core::build_record as br;
        let nt = "<http://e/a> <http://e/p> <http://e/b> .\n<http://e/b> <http://e/p> \"x\" .\n";
        let quads = rete_core::ingest::parse_statements(nt, "nt").unwrap();
        let (bytes, stats) = rete_core::ingest::assemble_dataset_quad(quads, &[]);
        let record = br::to_json(
            &br::Record {
                front_end: br::front_end::CLI.into(),
                ..Default::default()
            },
            Some(&stats),
        );
        br::finish_in_ram(bytes, Some(&record)).unwrap()
    }

    /// The front fits what the open already holds: nothing more is requested.
    #[test]
    fn a_front_inside_the_first_read_needs_no_follow_up() {
        let data = image();
        let held = data.len() as u64;
        let front = FrontReader::open(
            Partial {
                data,
                held,
                network: AtomicU64::new(0),
            },
            true,
        )
        .unwrap();
        let read = card::load_card_and_build_ranged(&front).unwrap();
        assert!(read.build.is_some());
        assert_eq!(front.requests(), 1, "the first read, counted once");
        assert_eq!(front.inner.network.load(Ordering::Relaxed), 0);
    }

    /// A first read shorter than the card: one follow-up, sized from the
    /// header, after which every read of the front is served from memory.
    #[test]
    fn a_longer_front_costs_one_sized_follow_up() {
        let data = image();
        let held = rete_core::HEADER_LEN as u64; // the header, not the card region
        let h = rete_core::v06::Header06::from_bytes(&data).unwrap();
        assert!(128 + u64::from(h.root_len) + u64::from(h.card_region_len) > held);
        let front = FrontReader::open(
            Partial {
                data,
                held,
                network: AtomicU64::new(0),
            },
            true,
        )
        .unwrap();
        let read = card::load_card_and_build_ranged(&front).unwrap();
        assert!(read.build.is_some());
        assert_eq!(front.requests(), 2, "first read + one follow-up");
        assert_eq!(
            front.inner.network.load(Ordering::Relaxed),
            1,
            "only the follow-up left memory"
        );
    }
}

/// `limits` for a query that runs after an open that already fetched `opened`
/// bytes: the fetch limit is what is left, and an open that went past it is the
/// budget error, as a query that passed it would be.
pub(crate) fn charge_open(
    mut limits: rete_core::QueryLimits,
    opened: u64,
) -> anyhow::Result<rete_core::QueryLimits> {
    if let Some(limit) = limits.max_fetch_bytes {
        if opened > limit {
            anyhow::bail!(
                "{}",
                rete_core::BudgetExceeded {
                    budget: rete_core::Budget::FetchedBytes,
                    limit,
                    reached: opened,
                }
            );
        }
        limits.max_fetch_bytes = Some(limit - opened);
    }
    Ok(limits)
}
