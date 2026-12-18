//! The inspect group: read-only introspection of a `.rete` file — header
//! (`info`), human overview (`stats`), named graphs (`graphs`), content-hash
//! check (`verify`), the pyramid summary (`summary`), per-predicate totals
//! (`predicates`), and the type-level schema (`schema`). Several of these answer
//! from the summary alone, never touching the triple index.

use crate::commands::range_source::{open_local_query, LocalRangeReader};
use rete_core::{SummaryView, CODEC_ZSTD};

/// Print what the file header says — format, size, counts, codecs, flags and
/// where each section is — plus the embedded Dataset Card catalog when the file
/// carries one. `raw` adds the header's fields as Rust `Debug` output, for a bug
/// report.
/// The seal section of a sealed `0x08` file: key slots, sealed predicates and the
/// base64 slot. Key ids only. `None` for a file that is not sealed.
fn seal_summary(file: &str, reader: &LocalRangeReader) -> Option<rete_core::seal::SectionInfo> {
    let (_, root) = rete_core::v06::open::read_front(reader).ok()?;
    root.section(rete_core::v06::kind::SEAL)?;
    super::range_source::open_local_ranged(file, None)
        .ok()?
        .seal_info()
}

/// `rete info --json`.
fn info_json(
    file: &str,
    reader: &LocalRangeReader,
    header: &rete_core::Header,
) -> anyhow::Result<()> {
    let mut o = serde_json::json!({
        "format": format!("0x{:02x}", header.version),
        "content_hash": crate::commands::card::hex16(&header.content_hash),
        "features": Vec::<String>::new(),
        "seal": serde_json::Value::Null,
    });
    if rete_core::v06::reads(header.version) {
        let (h, root) = rete_core::v06::open::read_front(reader)?;
        o["file_len"] = h.file_len.into();
        o["features"] = root.features().unwrap_or_default().into();
        if let Some(i) = seal_summary(file, reader) {
            let slots: Vec<_> = i
                .slots
                .iter()
                .map(|s| {
                    let preds: Vec<&str> = i
                        .predicates
                        .iter()
                        .filter(|(_, p)| *p == s.slot)
                        .map(|(iri, _)| iri.as_str())
                        .collect();
                    serde_json::json!({
                        "slot": s.slot,
                        "kid": s.kid,
                        "predicates": preds,
                        "base64": i.base64 == Some(s.slot),
                    })
                })
                .collect();
            o["seal"] = serde_json::json!({ "slots": slots, "base64": i.base64 });
        }
    }
    println!("{}", serde_json::to_string_pretty(&o)?);
    Ok(())
}

/// The sealed file's slots as `rete info` prints them.
fn print_seal(i: &rete_core::seal::SectionInfo) {
    println!(
        "sealed values : {} key slot(s); keys are never stored, only their ids",
        i.slots.len()
    );
    for s in &i.slots {
        let mut what: Vec<String> = i
            .predicates
            .iter()
            .filter(|(_, p)| *p == s.slot)
            .map(|(iri, _)| format!("the literals of {iri}"))
            .collect();
        if i.base64 == Some(s.slot) {
            what.push("the other base64 values".to_string());
        }
        println!(
            "  slot {:<3}    : key id {}, seals {}",
            s.slot,
            s.kid,
            if what.is_empty() {
                "nothing listed".to_string()
            } else {
                what.join("; ")
            }
        );
    }
}

pub(crate) fn info(file: &str, raw: bool, json: bool) -> anyhow::Result<()> {
    // Header + card are small addressable ranges — read exactly those instead
    // of slurping the file (on a 50 GB graph this is two range reads, not 50 GB).
    let reader = LocalRangeReader::open(file)?;
    let head = rete_core::RangeReader::read_at(&reader, 0, rete_core::HEADER_LEN as u64)?;
    let header = rete_core::Header::from_bytes(&head)?;
    if json {
        return info_json(file, &reader, &header);
    }
    if rete_core::v06::reads(header.version) {
        print_v06_layout(&reader, raw)?;
        if let Some(i) = seal_summary(file, &reader) {
            print_seal(&i);
        }
    } else {
        print_v05_layout(&header, raw);
    }
    // The section directory the header just printed is also where "can I
    // full-text search this?" is decided; fold that into the card the same way
    // `rete card` does, so both surfaces answer it identically.
    let text_index = crate::commands::card::TextIndexSignal::probe(&reader, &header);
    // Same for "can this file merge-join?": it is the header's permutation mask
    // (byte 50, `0` = all six), so it is free here and true of the bytes rather
    // than of anything the card claims.
    let permutations = crate::commands::card::PermutationsSignal::probe(&header);
    println!("permutations: {}", permutations.describe());
    let label_index = crate::commands::card::LabelIndexSignal::probe(&reader, &header);
    if let Some(mut card) = crate::commands::card::load_card_ranged(&reader)? {
        card.observe_text_index(text_index);
        card.observe_label_index(label_index);
        card.observe_permutations(permutations);
        println!();
        println!(
            "{}",
            crate::commands::card::format_card(
                &card,
                &crate::commands::card::hex16(&header.content_hash)
            )
        );
    }
    Ok(())
}

/// How a file's statements split between the default graph and its named
/// graphs, and where the split came from.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct GraphSplit {
    /// Every statement in the file: the header's `quad_count`.
    pub(crate) statements: u64,
    pub(crate) named_graphs: u64,
    /// Default-graph triples; `None` when they could not be counted cheaply.
    pub(crate) default_triples: Option<u64>,
    pub(crate) source: &'static str,
}

impl GraphSplit {
    pub(crate) fn named_quads(&self) -> Option<u64> {
        self.default_triples
            .map(|d| self.statements.saturating_sub(d))
    }
}

/// Split the header's statement count (default graph + every named graph)
/// into its two parts without reading the named graphs: free when there are
/// none; from the Dataset Card's build-time counts when it carries them and
/// they agree with the header; else by counting the default graph's SPO
/// tiles, which a lazy open faults in (the default graph only).
pub(crate) fn graph_split(
    rete: &rete_core::Rete,
    card: Option<&rete_core::card::DatasetCard>,
) -> GraphSplit {
    let statements = rete.header().quad_count;
    let named_graphs = rete.named_graph_count() as u64;
    let (default_triples, source) = if named_graphs == 0 {
        (Some(statements), "header")
    } else if let Some(c) = card.filter(|c| {
        c.quad_count == statements
            && c.named_graph_count == named_graphs
            && c.triple_count <= statements
    }) {
        (Some(c.triple_count), "dataset card")
    } else if statements <= u64::from(u32::MAX) {
        (
            Some(u64::from(rete.default_index().triple_count())),
            "default-graph index",
        )
    } else {
        (None, "unknown")
    };
    GraphSplit {
        statements,
        named_graphs,
        default_triples,
        source,
    }
}

/// Human-friendly overview: size, counts, graphs, pyramid, top predicates. The
/// per-predicate totals + community count come from the summary alone (the
/// triple index is never read).
pub(crate) fn stats(file: &str) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    let h = rete.header();
    let file_len = std::fs::metadata(file).map(|m| m.len()).unwrap_or(0);
    // The card is two small range reads; it carries the build-time split.
    let card = crate::commands::card::load_card_ranged(&LocalRangeReader::open(file)?)
        .ok()
        .flatten();
    let split = graph_split(&rete, card.as_ref());
    let show = |n: Option<u64>| n.map_or_else(|| "unknown".to_string(), |n| n.to_string());
    println!("{file} — {file_len} bytes");
    println!(
        "  statements            : {} (all graphs)",
        split.statements
    );
    println!("  default-graph triples : {}", show(split.default_triples));
    println!("  named graphs          : {}", split.named_graphs);
    if split.named_graphs > 0 {
        println!(
            "  named-graph quads     : {} (split from the {})",
            show(split.named_quads()),
            split.source
        );
    }
    println!("  distinct terms        : {}", h.term_count);
    if h.has_quad_index() {
        println!(
            "  named-graph layout    : quad index ({})",
            if h.version >= 7 {
                "GSPO, SPOG, POSG, OSPG"
            } else {
                "graph-leading permutations, kind 10"
            }
        );
    }
    println!("  pyramid levels        : {}", h.pyramid_levels);
    if h.id_widths == 0 && h.version == 6 {
        println!("  term id widths        : u32 (subjects, objects, predicates, graphs)");
    }
    if h.has_tile_synopsis() {
        println!("  tile synopsis         : yes (range readers prune tiles by a bound secondary)");
    }
    println!(
        "  index permutations    : {} ({}){}",
        h.perms.len(),
        h.perms.names().join("/"),
        if h.perms.has_merge_orders() {
            ""
        } else {
            " — no sort-merge join"
        }
    );
    println!(
        "  compression           : {}",
        if h.block_codec == CODEC_ZSTD {
            "zstd"
        } else {
            "none"
        }
    );

    // Per-predicate totals + community count come from the summary alone — read
    // through a range reader so this stays cheap on a multi-GB file.
    let reader = LocalRangeReader::open(file)?;
    if let Some(view) = SummaryView::open_ranged(&reader)? {
        println!("  communities           : {}", view.community_count());
        let totals = view.predicate_totals();
        println!("  predicates (top {}):", totals.len().min(10));
        for (pred, count) in totals.iter().take(10) {
            println!("    {count:>8}  {pred}");
        }
    }

    // Per-predicate planner stats (query_stats block) — distinct subjects/objects,
    // multiplicities, and the functional / inverse-functional hints the cost-based
    // planner uses. Absent on files built before the block existed.
    let pstats = rete.predicate_stats();
    if !pstats.is_empty() {
        let dict = rete.dictionary();
        let mut sorted: Vec<_> = pstats.iter().collect();
        sorted.sort_by_key(|b| std::cmp::Reverse(b.count));
        println!(
            "  planner stats (query_stats, {} predicates):",
            pstats.len()
        );
        for s in sorted.iter().take(10) {
            let term = dict
                .predicate_term(s.predicate)
                .unwrap_or_else(|| format!("#{}", s.predicate));
            let f = if s.max_objects_per_subject == 1 {
                " · functional"
            } else {
                ""
            };
            let inv = if s.max_subjects_per_object == 1 {
                " · inverse-functional"
            } else {
                ""
            };
            println!(
                "    {:>8}  {term}  ({} subj, {} obj; ≤{}/subj, ≤{}/obj{f}{inv})",
                s.count,
                s.distinct_subjects,
                s.distinct_objects,
                s.max_objects_per_subject,
                s.max_subjects_per_object,
            );
        }
    }

    // Entity shapes (characteristic sets): the most common predicate-combinations.
    let shapes = rete.char_sets();
    if !shapes.is_empty() {
        let dict = rete.dictionary();
        let local = |iri: &str| -> String {
            iri.trim_end_matches('>')
                .rsplit(['/', '#'])
                .next()
                .unwrap_or(iri)
                .to_string()
        };
        println!(
            "  entity shapes (characteristic sets, top {}):",
            shapes.len().min(8)
        );
        for c in shapes.iter().take(8) {
            let preds: Vec<String> = c
                .predicates
                .iter()
                .map(|&p| {
                    dict.predicate_term(p)
                        .map(|t| local(&t))
                        .unwrap_or_else(|| format!("#{p}"))
                })
                .collect();
            println!("    {:>8} subj  {{{}}}", c.subjects, preds.join(", "));
        }
    }

    // Label index: how many entries are searchable by prefix (`rete search`) —
    // the LABEL_INDEX section, else the legacy pyramid-meta block.
    if let Some(li) = rete.label_index_section() {
        println!(
            "  label index: {} labels, {} bytes (LABEL_INDEX — `rete search {} <prefix>`)",
            li.entry_count(),
            li.section_len(),
            file
        );
    }
    let labels = rete.label_index();
    if !labels.is_empty() {
        println!(
            "  label index: {} labels (prefix-searchable — `rete search {} <prefix>`)",
            labels.len(),
            file
        );
    }

    // Full-text index (TEXT_INDEX section): word/CONTAINS search over literals.
    if rete.has_text_index() {
        println!(
            "  text index: {} bytes (full-text — `rete search {} --contains <word>`){}",
            h.text_index_len,
            file,
            if h.text_index_v2 {
                "; postings with BM25 statistics (section kind 12)"
            } else if h.text_index_partial {
                "; some predicates only (section kind 11)"
            } else {
                ""
            }
        );
    }
    Ok(())
}

/// Prefix-search the label index: print the subjects whose label starts with
/// `prefix` (case-insensitive), as `label  <iri>`. Reads the LABEL_INDEX section
/// (or, on an older file, the bounded label block of the pyramid-meta) — no
/// literal scan. `--json` emits a versioned
/// `{schemaVersion, matches:[{label, subject}]}` envelope.
pub(crate) fn search(file: &str, prefix: &str, limit: usize, json: bool) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    let hits = rete.prefix_search(prefix, limit);
    if json {
        let items: Vec<String> = hits
            .iter()
            .map(|(label, iri)| {
                format!(
                    "{{\"label\":{},\"subject\":{}}}",
                    json_str(label),
                    json_str(iri)
                )
            })
            .collect();
        println!(
            "{{\"schemaVersion\":{},\"matches\":[{}]}}",
            crate::JSON_SCHEMA_VERSION,
            items.join(",")
        );
        return Ok(());
    }
    if hits.is_empty() {
        if !rete.has_label_index() && rete.label_index().is_empty() {
            eprintln!("(this file has no label index — rebuild with `rete build --label-index`)");
        } else {
            println!("(no labels match \"{prefix}\")");
        }
        return Ok(());
    }
    for (label, iri) in &hits {
        println!("{label}\t{iri}");
    }
    Ok(())
}

/// Full-text search (`rete search --contains <word>…`): subjects whose literals
/// contain every word (AND, whole-word, case-insensitive), optionally also a word
/// starting with `--contains-prefix`. Answers from the TEXT_INDEX section.
pub(crate) fn search_contains(
    file: &str,
    words: &[String],
    prefix: Option<&str>,
    limit: usize,
    json: bool,
) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    if !rete.has_text_index() {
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
    let word_refs: Vec<&str> = words.iter().map(String::as_str).collect();
    let hits = rete.text_search(&word_refs, prefix, limit);
    if json {
        let items: Vec<String> = hits
            .iter()
            .map(|iri| format!("{{\"subject\":{}}}", json_str(iri)))
            .collect();
        println!(
            "{{\"schemaVersion\":{},\"matches\":[{}]}}",
            crate::JSON_SCHEMA_VERSION,
            items.join(",")
        );
        return Ok(());
    }
    if hits.is_empty() {
        let mut terms: Vec<String> = words.to_vec();
        if let Some(p) = prefix {
            terms.push(format!("{p}*"));
        }
        println!("(no entities contain {})", terms.join(" + "));
        // An index of some graphs or predicates finds only their words; say
        // which, so "nothing" is not read as "nowhere in the file".
        if let Some(scope) = rete.text_index_scope().filter(|s| !s.is_default()) {
            eprintln!("(the text index covers: {})", scope.describe());
        }
        return Ok(());
    }
    for iri in &hits {
        println!("{iri}");
    }
    Ok(())
}

/// Minimal JSON string escaping for the `--json` output.
pub(crate) fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// List the named graphs in a dataset (or note that there are none).
pub(crate) fn graphs(file: &str) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;
    let names = rete.graph_names();
    if names.is_empty() {
        println!("(default graph only — no named graphs)");
    } else {
        for n in names {
            println!("{n}");
        }
    }
    Ok(())
}

/// Verify a file's content hash (detects corruption/truncation). Exits non-zero
/// on mismatch.
///
/// Streams the hashed sections through a positional reader, so memory stays at
/// one read slice whatever the file size (it used to read the whole file).
pub(crate) fn verify_cmd(file: &str, section: Option<&str>) -> anyhow::Result<()> {
    let reader = LocalRangeReader::open(file)?;
    let head = rete_core::RangeReader::read_at(
        &reader,
        0,
        (rete_core::HEADER_LEN as u64).min(rete_core::RangeReader::len(&reader)),
    )?;
    if rete_core::v06::open::is_v06(&head) {
        let only = match section {
            None => None,
            Some(name) => Some(
                rete_core::v06::kind::ORDER
                    .iter()
                    .copied()
                    .find(|&k| rete_core::v06::kind::name(k) == name)
                    .ok_or_else(|| anyhow::anyhow!("unknown section {name:?}"))?,
            ),
        };
        let mut bad = rete_core::file::verify_ranged_v06(&reader, &head, only)?;
        // The quad orders, tile by tile: the digests say the bytes are the
        // writer's, this says the orders are sound and hold the same quads.
        let mut orders = 0usize;
        if bad.is_empty() && only.is_none_or(|k| k == rete_core::v06::kind::QUAD_DATA) {
            let (n, problems) = rete_core::v06::check_orders(&reader)?;
            orders = n;
            for p in problems {
                bad.push(format!("quad order ({p})"));
            }
        }
        // The dictionary's term order: every section sorted in the order its
        // generation names, the root's group counts, every routing key.
        let mut dict_terms = 0u64;
        if bad.is_empty() && only.is_none_or(|k| k == rete_core::v06::kind::DICT_DATA) {
            let (n, problems) = rete_core::v06::check_dictionary(&reader)?;
            dict_terms = n;
            for p in problems {
                bad.push(format!("dictionary ({p})"));
            }
        }
        // The class clusters: every row is in the run of its subject's class.
        let mut clusters = 0usize;
        if bad.is_empty()
            && only.is_none_or(|k| {
                k == rete_core::v06::kind::INDEX_DATA || k == rete_core::v06::kind::QUAD_DATA
            })
        {
            let (n, problems) = rete_core::v06::check_clusters(&reader)?;
            clusters = n;
            for p in problems {
                bad.push(format!("cluster ({p})"));
            }
        }
        // Sealed items: the digests above cover their ciphertext. With a key, open
        // every item of its slot: the tags say the bytes are the sealer's.
        let mut sealed_open = 0u64;
        let keyed = rete_core::seal::installed_keys().is_some_and(|i| !i.keys.is_empty());
        if bad.is_empty()
            && keyed
            && only.is_none_or(|k| {
                k == rete_core::v06::kind::BLOB_DATA
                    || k == rete_core::v06::kind::SEAL
                    || k == rete_core::v06::kind::SEAL_INDEX
            })
        {
            let rete = super::range_source::open_local_ranged(file, None)?;
            let check = rete.verify_sealed();
            if !check.failed.is_empty() {
                anyhow::bail!(
                    "FAILED — {} sealed item(s) did not open: {}{}",
                    check.failed.len(),
                    check.failed[..check.failed.len().min(3)].join("; "),
                    if check.failed.len() > 3 { "; ..." } else { "" }
                );
            }
            sealed_open = check.opened;
        }
        // The `0x09` shape-columnar subject order: cross-checked against SPO
        // when stored, or against POS when SPO is omitted (`--permutations 2`).
        let mut shape_subjects: Option<(usize, &'static str)> = None;
        if bad.is_empty()
            && only.is_none_or(|k| {
                k == rete_core::v06::kind::SHAPE_DATA || k == rete_core::v06::kind::SHAPE_LEAVES
            })
        {
            let h06 = rete_core::v06::Header06::from_bytes(&head)?;
            if h06.has(rete_core::v06::P_SHAPES) {
                let (n, problems) = rete_core::v06::check_shapes(&reader)?;
                let ref_order = if h06.perms().contains(rete_core::IndexPermutation::Spo) {
                    "SPO"
                } else {
                    "POS"
                };
                shape_subjects = Some((n, ref_order));
                for p in problems {
                    bad.push(format!("shape ({p})"));
                }
            }
        }
        if bad.is_empty() {
            let checked = if orders > 0 {
                format!(", and the {orders} quad orders agree")
            } else {
                String::new()
            };
            let checked = if sealed_open > 0 {
                format!("{checked}, and the {sealed_open} sealed item(s) open with the key")
            } else {
                checked
            };
            let checked = if dict_terms > 0 {
                format!(
                    "{checked}, and the {dict_terms} dictionary terms are in {} order",
                    if head[4] >= rete_core::v06::VERSION {
                        "SPARQL"
                    } else {
                        "byte"
                    }
                )
            } else {
                checked
            };
            let checked = if clusters > 0 {
                format!("{checked}, and the {clusters} clustered orders hold their classes")
            } else {
                checked
            };
            let checked = match shape_subjects {
                Some((n, ref_order)) => {
                    format!("{checked}, and the shape order ({n} subjects) agrees with {ref_order}")
                }
                None => checked,
            };
            // The dictionary check rebuilt every dropped chunk and compared it.
            let checked = match derived_chunks(&reader) {
                Some((fams, chunks)) if dict_terms > 0 => format!(
                    "{checked}, and the {chunks} derived-IRI chunks ({fams} families) rebuild byte for byte"
                ),
                _ => checked,
            };
            println!(
                "OK — {}{checked} (format 0x{:02x})",
                match section {
                    Some(s) => format!("section {s} matches its digest"),
                    None => "content hash matches, and every section digest".to_string(),
                },
                head[4]
            );
            return Ok(());
        }
        anyhow::bail!(
            "FAILED — content hash mismatch: the digest of {} does not match (file corrupted \
             or truncated)",
            bad.join(", ")
        );
    }
    if section.is_some() {
        anyhow::bail!("--section needs a format 0x06 or 0x07 file");
    }
    if rete_core::verify_ranged(&reader)? {
        println!("OK — content hash matches");
        Ok(())
    } else {
        anyhow::bail!(
            "FAILED — content hash mismatch, or a section digest mismatch (file corrupted or truncated)"
        );
    }
}

/// Print the pyramid summary — the community super-edge graph, and (for v2 files)
/// the **schema pyramid**: a leveled type histogram (abstract classes at coarse
/// levels, leaves as you zoom in). All read **index-free** from the pyramid-meta
/// via [`SummaryView`]. With `--level k`, print just level `k`'s type histogram.
pub(crate) fn summary(file: &str, level: Option<usize>) -> anyhow::Result<()> {
    // Positional reads of the sections the view needs, not the whole file.
    let reader = LocalRangeReader::open(file)?;
    let Some(view) = SummaryView::open_ranged(&reader)? else {
        // No pyramid: the schema may still have its own section (kind 9).
        match SummaryView::open_schema_ranged(&reader)? {
            Some(view) => {
                if let Some(k) = level {
                    return render_schema_level(&view, k);
                }
                println!("file has no pyramid; its SCHEMA section:");
                render_schema_overview(&view);
            }
            None => eprintln!("file has no pyramid"),
        }
        return Ok(());
    };

    if let Some(k) = level {
        return render_schema_level(&view, k);
    }

    println!(
        "pyramid round {} — {} communities summarized as {} superedge(s):",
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

    render_schema_overview(&view);
    Ok(())
}

/// Render the whole schema pyramid: one line per semantic level (coarse →
/// abstract, fine → leaves) with the top classes at that level.
pub(crate) fn render_schema_overview(view: &SummaryView) {
    if view.level_count() == 0 {
        return;
    }
    println!(
        "schema pyramid — {} level(s), {} class(es) in the subClassOf hierarchy:",
        view.level_count(),
        view.class_hierarchy.len()
    );
    for (k, lvl) in view.level_rollups.iter().enumerate() {
        let top: Vec<String> = lvl
            .classes
            .iter()
            .take(6)
            .map(|(c, n)| format!("{c}×{n}"))
            .collect();
        let more = if lvl.classes.len() > 6 {
            format!(" … (+{})", lvl.classes.len() - 6)
        } else {
            String::new()
        };
        println!(
            "  level {k} (depth {}, round {}): {}{more}",
            lvl.depth,
            lvl.round,
            top.join(", ")
        );
    }
    let link_total: usize = view.level_links.iter().map(|l| l.links.len()).sum();
    if link_total > 0 {
        println!(
            "  + {link_total} lateral class-relation(s) across levels (use --level k to see them)"
        );
    }
    if !view.descriptors.is_empty() {
        println!(
            "  + {} per-community descriptor(s) for progressive zoom (use the JSON via the API)",
            view.descriptors.len()
        );
    }
}

/// Render one schema-pyramid level's full type histogram (index-free).
fn render_schema_level(view: &SummaryView, k: usize) -> anyhow::Result<()> {
    if view.level_count() == 0 {
        eprintln!("file has no schema pyramid (build it from data with rdf:type)");
        return Ok(());
    }
    let Some(lvl) = view.level_rollup(k) else {
        anyhow::bail!(
            "level {k} out of range — the schema pyramid has {} level(s) (0..{})",
            view.level_count(),
            view.level_count() - 1
        );
    };
    println!(
        "schema pyramid level {k} — depth {} (round {}), {} class(es):",
        lvl.depth,
        lvl.round,
        lvl.classes.len()
    );
    for (class, count) in &lvl.classes {
        println!("  {count:>10}  {class}");
    }
    // The lateral (non-is-a) relations rolled up to this same level, if any.
    if let Some(links) = view.level_links.get(k) {
        if !links.links.is_empty() {
            println!("  relations at this level ({}):", links.links.len());
            for r in &links.links {
                println!(
                    "  {:>10}  {} --{}-> {}",
                    r.count, r.s_class, r.predicate, r.o_class
                );
            }
        }
    }
    Ok(())
}

/// Ontology-aware coarse graph: relations between `rdf:type` classes with
/// instance counts (the dataset's effective schema).
pub(crate) fn schema(file: &str) -> anyhow::Result<()> {
    let rete = open_local_query(file)?;

    let (classes, summary) = rete_core::schema_profile(&rete);
    if classes.is_empty() {
        println!("(no rdf:type assertions — the data is untyped)");
    } else {
        println!("classes ({} types):", classes.len());
        for (class, count) in &classes {
            println!("  {count:>8}  {class}");
        }
    }

    println!("relations:");
    for (s_class, pred, o_class, count) in &summary {
        println!("  {s_class} --{pred}--> {o_class}  ×{count}");
    }
    Ok(())
}

/// Exact per-predicate triple counts, computed from the summary alone (the triple
/// index is never read).
pub(crate) fn predicates(file: &str) -> anyhow::Result<()> {
    let reader = LocalRangeReader::open(file)?;
    match SummaryView::open_ranged(&reader)? {
        Some(view) => {
            println!(
                "{} communities · per-predicate totals (from summary, index not read):",
                view.community_count()
            );
            for (pred, count) in view.predicate_totals() {
                println!("  {count}\t{pred}");
            }
        }
        None => eprintln!("file has no pyramid"),
    }
    Ok(())
}

/// `rete info` for a format 0x06 file: the fixed header, then the root's
/// section table — where every part of the file is, and its digest.
fn print_v06_layout(reader: &LocalRangeReader, raw: bool) -> anyhow::Result<()> {
    use rete_core::v06::{kind, open};
    use rete_core::v06::{
        F_BLOBS, F_CLUSTERED, F_DERIVED, F_FEATURES, F_NAMED, F_QUAD_GRAPH_MAJOR, F_QUOTED,
        F_TEXT_NAMED,
    };
    let (h, root) = open::read_front(reader)?;
    let hex = |b: &[u8]| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    println!("format version: 0x{:02x}", h.version);
    if raw {
        println!("{h:#?}");
    }
    let features = root.features().unwrap_or_default();
    let features_text = format!("required features: {}", features.join(", "));
    let flags: Vec<&str> = [
        (F_NAMED, "named graphs"),
        (F_QUOTED, "quoted triples"),
        (F_TEXT_NAMED, "text covers named graphs"),
        (F_QUAD_GRAPH_MAJOR, "quad tiles graph-major"),
        (F_CLUSTERED, "subjects clustered by class"),
        (F_DERIVED, "IRIs derived from the index"),
        (F_BLOBS, "files in a blob section"),
        (F_FEATURES, features_text.as_str()),
    ]
    .into_iter()
    .filter(|&(b, _)| h.flags & b != 0)
    .map(|(_, n)| n)
    .collect();
    println!(
        "format 0x{:02x} — {} bytes, content hash {}",
        h.version,
        h.file_len,
        hex(&h.content_hash)
    );
    println!(
        "  flags        : {}",
        if flags.is_empty() {
            "none".to_string()
        } else {
            flags.join(", ")
        }
    );
    println!(
        "  front        : root {} B at 128, card region {} B (card {} B, record {} B), data at {}",
        h.root_len, h.card_region_len, h.card_len, h.build_len, h.data_offset
    );
    // What the root holds, decompressed, by unit: the label index's root node
    // is its own section in 0x07 and no longer in here.
    {
        use rete_core::v06::tag;
        let sizes: Vec<String> = [
            (tag::DICT, "dict"),
            (tag::INDEX, "index"),
            (tag::CLUSTER, "cluster"),
            (tag::DERIVED, "derived"),
            (tag::QUAD, "quad"),
            (tag::LABELS, "labels"),
            (tag::TEXT, "text"),
            (tag::TEXT2, "text2"),
            (tag::VALUES, "values"),
            (tag::SPATIAL, "spatial"),
            (tag::VECTORS, "vectors"),
            (tag::CSR, "csr"),
            (tag::TRIPLE_TERMS, "triple-terms"),
            (tag::SHAPES, "shapes"),
        ]
        .into_iter()
        .filter_map(|(t, n)| root.unit(t).map(|u| format!("{n} {}", u.len())))
        .collect();
        println!("  root units   : {} B (decompressed)", sizes.join(", "));
    }
    if let Some(s) = root.section(kind::CARD_ANNEX) {
        println!(
            "  card annex   : {} B stored, cold (`rete card --full`)",
            s.len
        );
    }
    // The counts and the record's size under the keys the gate's fixture check
    // (tests/gate/fixtures.sh) and the scripts read them by.
    println!("  counts       :");
    println!("    quad_count: {}", h.quad_count);
    println!("    term_count: {}", h.term_count);
    println!("    graph_count: {}", h.graph_count);
    println!("    build_info_len: {}", h.build_len);
    println!(
        "  codecs       : dictionary {}, blocks {}, internal {}",
        codec_name(h.dict_codec),
        codec_name(h.block_codec),
        codec_name(h.internal_codec)
    );
    println!("  pyramid      : {} level(s)", h.pyramid_levels);
    println!("  sections     :");
    for s in &root.sections {
        let a = s.abs(&h)?;
        println!(
            "    {:<13} {:>14} + {:<12} digest {}",
            kind::name(s.kind),
            a.offset,
            a.len,
            hex(&s.digest)
        );
    }
    print_leaf_counts(&root, h.version);
    print_term_order(&root, h.version);
    print_clusters(&root);
    print_derived(&root, h.version);
    print_derive_report(reader, &h);
    print_shapes(reader, &h, &root);
    print_quad_orders(&h, &root);
    Ok(())
}

/// Summary of the `0x09` shape-columnar subject order when present.
fn print_shapes(
    reader: &LocalRangeReader,
    h: &rete_core::v06::Header06,
    root: &rete_core::v06::Root06,
) {
    if let Ok(Some(so)) = rete_core::v06::shape::ShapeOrder::open(reader, h, root) {
        let r = so.root();
        println!(
            "  shape order  : {} shape(s), {} subject(s) ({} escaped), {} triple(s), layout {}",
            r.n_shapes, r.subjects, r.esc_subjects, r.triples, r.layout
        );
    }
}

/// The derived IRI families of a file (SPEC.md section 5.3), from the root alone:
/// each template, and how many of the subject-only dictionary chunks have no
/// stored body.
fn print_derived(root: &rete_core::v06::Root06, version: u8) {
    use rete_core::v06::{decode_dict_root, tag};
    let Some(unit) = root.unit(tag::DERIVED) else {
        return;
    };
    let Some(dict) = root
        .unit(tag::DICT)
        .and_then(|d| decode_dict_root(d, version).ok())
    else {
        return;
    };
    let total = dict[rete_core::derived::SECTION].n_chunks;
    let Ok(fams) = rete_core::derived::decode_families(unit, total) else {
        println!("  derived IRIs : the root is malformed");
        return;
    };
    for f in fams {
        println!(
            "  derived IRIs : {} chunk(s) of {total} subject-only chunks, no stored body",
            f.chunk_count()
        );
        println!("    template  {}", f.spec());
    }
}

/// `(families, chunks without a stored body)` of a derived file.
fn derived_chunks(reader: &LocalRangeReader) -> Option<(usize, usize)> {
    use rete_core::v06::{decode_dict_root, tag};
    let (h, root) = rete_core::v06::open::read_front(reader).ok()?;
    let unit = root.unit(tag::DERIVED)?;
    let dict = decode_dict_root(root.unit(tag::DICT)?, h.version).ok()?;
    let fams =
        rete_core::derived::decode_families(unit, dict[rete_core::derived::SECTION].n_chunks)
            .ok()?;
    Some((fams.len(), fams.iter().map(|f| f.chunk_count()).sum()))
}

/// What the writer's detection of derived IRIs said about this file, from the
/// build record: each family taken or left, and why.
fn print_derive_report(reader: &LocalRangeReader, h: &rete_core::v06::Header06) {
    let r = h.build_range();
    if r.len == 0 {
        return;
    }
    let Ok(rec) = rete_core::RangeReader::read_at(reader, r.offset, r.len) else {
        return;
    };
    let Some(v) = rete_core::build_record::derive_report_text(&rec)
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
    else {
        return;
    };
    let n = |k: &str| v.get(k).and_then(|x| x.as_u64()).unwrap_or(0);
    println!(
        "  derive-iris  : {} subjects in {} windows sampled; subject-only dictionary {} B of {} B",
        n("sampled_subjects"),
        n("sampled_windows"),
        n("subject_only_dictionary_bytes"),
        n("file_bytes")
    );
    if let Some(rule) = v.get("rule").and_then(|x| x.as_str()) {
        println!("    rule      {rule}");
    }
    for t in v
        .get("taken")
        .and_then(|x| x.as_array())
        .into_iter()
        .flatten()
    {
        let s = |k: &str| t.get(k).map(|x| x.to_string()).unwrap_or_default();
        println!(
            "    taken     {} - {} of {} chunks, {} B removed ({} % of the file)",
            s("template").trim_matches('"'),
            s("chunks"),
            s("of_chunks"),
            s("bytes_removed"),
            s("percent_of_file")
        );
    }
    for t in v
        .get("rejected")
        .and_then(|x| x.as_array())
        .into_iter()
        .flatten()
    {
        let g = |k: &str| t.get(k).and_then(|x| x.as_str()).unwrap_or("");
        match g("template") {
            "" => println!("    not taken {}", g("why")),
            tpl => println!("    not taken {tpl} - {}", g("why")),
        }
    }
}

/// The class runs of a clustered file, from the root alone: per permutation,
/// each run's class (an object id) and tiles.
fn print_clusters(root: &rete_core::v06::Root06) {
    use rete_core::v06::{decode_cluster_root, tag};
    let Some(Ok(orders)) = root.unit(tag::CLUSTER).map(decode_cluster_root) else {
        return;
    };
    for o in orders {
        let name = if o.si == rete_core::v06::QUAD_SPOG {
            "SPOG"
        } else {
            ["SPO", "POS", "OSP", "SOP", "PSO", "OPS"][o.si.min(5)]
        };
        println!(
            "  clusters     : {name}, {} class runs and the rest",
            o.classes.len()
        );
        println!("    rest      {:>10} tiles", o.run_tiles[0]);
        for (c, n) in o.classes.iter().zip(&o.run_tiles[1..]) {
            println!("    class {c:<10} {n:>10} tiles");
        }
    }
}

/// The quad index's orders, from the root alone: tiles, stored bytes, leaves.
/// `0x07` stores GSPO, SPOG, POSG and OSPG (SPEC.md §6.5), each order's tiles
/// contiguous, so an order's size is the distance to the next one's first tile.
fn print_quad_orders(h: &rete_core::v06::Header06, root: &rete_core::v06::Root06) {
    use rete_core::v06::{decode_quad_root, kind, tag};
    let Some(Ok(q)) = root.unit(tag::QUAD).map(decode_quad_root) else {
        return;
    };
    let total = root.section(kind::QUAD_DATA).map_or(0, |s| s.len);
    println!(
        "  quad orders  : {} ({} named quads in {} graphs)",
        q.orders.len(),
        q.quad_count,
        q.graph_count
    );
    for (i, o) in q.orders.iter().enumerate() {
        let name = rete_core::v06::quad_order_name(o.si);
        let first = o.leaves.first().map_or(0, |l| l.3);
        let next = q
            .orders
            .get(i + 1)
            .and_then(|n| n.leaves.first().map(|l| l.3))
            .unwrap_or(total);
        // A graph-major (`0x06`) file interleaves its orders: no size per order.
        let bytes = if h.flags & rete_core::v06::F_QUAD_GRAPH_MAJOR != 0 {
            "interleaved".to_string()
        } else {
            format!("{} B", next.saturating_sub(first))
        };
        println!(
            "    {name:<6} {:>10} tiles in {:>4} leaves, {bytes}",
            o.n_tiles,
            o.leaves.len()
        );
    }
}

/// `rete info` for a format 0x05 file: the header's fields and its section
/// directory, one line each.
fn print_v05_layout(h: &rete_core::Header, raw: bool) {
    println!("format version: {}", h.version);
    if raw {
        println!("{h:#?}");
    }
    println!(
        "format {} (legacy) — content hash {}",
        h.version,
        crate::commands::card::hex16(&h.content_hash)
    );
    println!("  counts       :");
    println!("    quad_count: {}", h.quad_count);
    println!("    term_count: {}", h.term_count);
    println!("    build_info_len: {}", h.build_info_len);
    println!(
        "  codecs       : dictionary {}, blocks {}",
        codec_name(h.dict_codec),
        codec_name(h.block_codec)
    );
    println!("  pyramid      : {} level(s)", h.pyramid_levels);
    println!("  sections     :");
    let mut sections = vec![
        ("card", h.metadata_offset, h.metadata_len),
        ("dictionary", h.dictionary_offset, h.dictionary_len),
        ("index", h.root_dir_offset, h.root_dir_len),
        ("pyramid", h.pyramid_meta_offset, h.pyramid_meta_len),
        ("named graphs", h.named_graphs_offset, h.named_graphs_len),
        ("text index", h.text_index_offset, h.text_index_len),
        ("build info", h.build_info_offset, h.build_info_len),
    ];
    sections.retain(|s| s.2 > 0);
    for (name, offset, len) in sections {
        println!("    {name:<13} {offset:>14} + {len:<12}");
    }
    for s in &h.extra_sections {
        println!(
            "    {:<13} {:>14} + {:<12}",
            format!("{:?}", s.kind).to_lowercase(),
            s.offset,
            s.length
        );
    }
}

/// A codec id by name.
fn codec_name(id: u8) -> String {
    match id {
        0 => "none".to_string(),
        CODEC_ZSTD => "zstd".to_string(),
        rete_core::CODEC_FSST_ZSTD => "fsst".to_string(),
        n => format!("codec {n}"),
    }
}

/// The order of the dictionary's terms (SPEC.md section 5.2), and from `0x08`
/// the terms per group of each section, which say where the order-exact id
/// ranges are: blank nodes, IRIs, text literals, typed literals, triples.
fn print_term_order(root: &rete_core::v06::Root06, version: u8) {
    use rete_core::v06::{decode_dict_root, tag};
    let sparql = rete_core::v06::term_order(version) == rete_core::term_order::TermOrder::Sparql;
    println!(
        "  term order   : {}",
        if sparql {
            "SPARQL (ids compare as ORDER BY does within a section, outside the typed literals)"
        } else {
            "bytewise (the stored token's bytes)"
        }
    );
    if !sparql {
        return;
    }
    if let Some(Ok(d)) = root.unit(tag::DICT).map(|u| decode_dict_root(u, version)) {
        let names = ["shared", "subject-only", "object-only", "predicates"];
        println!("    groups per section (blank, iri, text, typed, triple):");
        for (n, s) in names.iter().zip(&d) {
            println!(
                "      {n:<13} {}",
                s.groups
                    .0
                    .iter()
                    .map(u64::to_string)
                    .collect::<Vec<_>>()
                    .join(" ")
            );
        }
    }
}

/// Leaves per directory, from the root alone: `dict` (shared, subject, object,
/// predicate), `index` and `quad` (per stored order), `text`.
fn print_leaf_counts(root: &rete_core::v06::Root06, root_version: u8) {
    use rete_core::v06::{
        decode_dict_root, decode_index_root, decode_quad_root, decode_text_root, tag,
    };
    let list = |v: Vec<usize>| v.iter().map(usize::to_string).collect::<Vec<_>>().join(" ");
    println!("  leaves       :");
    if let Some(Ok(d)) = root
        .unit(tag::DICT)
        .map(|u| decode_dict_root(u, root_version))
    {
        println!(
            "    dict   {}",
            list(d.iter().map(|s| s.leaves.len()).collect())
        );
    }
    if let Some(Ok(p)) = root.unit(tag::INDEX).map(decode_index_root) {
        println!(
            "    index  {}",
            list(p.iter().map(|o| o.leaves.len()).collect())
        );
    }
    if let Some(Ok(q)) = root.unit(tag::QUAD).map(decode_quad_root) {
        println!(
            "    quad   {}",
            list(q.orders.iter().map(|o| o.leaves.len()).collect())
        );
    }
    if let Some(Ok(t)) = root.unit(tag::TEXT).map(decode_text_root) {
        println!("    text   {}", t.leaves.len());
    }
}
