//! Bounded `ClassMap` paging and lazy `0x05` `tile_ranges` deduplication tests
//! for `derive_card_streaming`.

use std::sync::Mutex;

use rete_core::card::{derive_card_streaming, CardInput, DatasetCard, StreamReport};
use rete_core::format::{Rete, RDF_TYPE};
use rete_core::reader::BytesReader;

/// Serialize `RETE_CARD_CLASSMAP_MAX_BYTES` mutations across tests in this binary.
static ENV_LOCK: Mutex<()> = Mutex::new(());

struct ClassMapCapGuard {
    _lock: std::sync::MutexGuard<'static, ()>,
}

impl ClassMapCapGuard {
    fn set(bytes: Option<u64>) -> Self {
        let lock = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        match bytes {
            Some(b) => std::env::set_var("RETE_CARD_CLASSMAP_MAX_BYTES", b.to_string()),
            None => std::env::remove_var("RETE_CARD_CLASSMAP_MAX_BYTES"),
        }
        ClassMapCapGuard { _lock: lock }
    }
}

impl Drop for ClassMapCapGuard {
    fn drop(&mut self) {
        std::env::remove_var("RETE_CARD_CLASSMAP_MAX_BYTES");
    }
}

fn leftover_classmap_spills_for_this_pid() -> Vec<std::path::PathBuf> {
    let prefix = format!("rete-card-classmap-{}-", std::process::id());
    let Ok(entries) = std::fs::read_dir(std::env::temp_dir()) else {
        return Vec::new();
    };
    entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with(&prefix))
        })
        .collect()
}

fn q(s: String, p: &str, o: String) -> (String, String, String, Option<String>) {
    (s, p.to_string(), o, None)
}

fn derive_with_cap(rete: &Rete, cap: Option<u64>) -> (DatasetCard, StreamReport, String) {
    let _guard = ClassMapCapGuard::set(cap);
    let curated = CardInput::from_json_str(r#"{"title":"Bounded Card Test"}"#).unwrap();
    let (card, report) = derive_card_streaming(rete, curated, &mut |_| {}).unwrap();
    let leftovers = leftover_classmap_spills_for_this_pid();
    assert!(
        leftovers.is_empty(),
        "temporary ClassMap spill files leaked after derive_card_streaming: {leftovers:?}"
    );
    let json = String::from_utf8(card.to_json_bytes()).unwrap();
    (card, report, json)
}

/// Rich graph with > 300 distinct classes (forcing `width = 1 -> 2` widening),
/// shared subject/object entities, multi-typed subjects (exercising
/// representative class tie-breaking), untyped subjects, object-only IRIs,
/// literals (language-tagged, temporal, numeric), and class-to-class links.
#[test]
fn widening_over_300_classes_matches_across_in_ram_and_paged_transitions() {
    const N_SUBJECTS: usize = 1_500;
    const N_CLASSES: usize = 360;

    let mut quads = Vec::with_capacity(N_SUBJECTS * 4);
    for i in 0..N_SUBJECTS {
        let s = format!("<http://example.org/entity/{i:05}>");
        // Leave every 7th subject untyped; give every 5th typed subject two
        // classes (one early, one late in lexical/id order) to pin
        // representative-class tie-breaking.
        if i % 7 != 0 {
            let c1 = i % N_CLASSES;
            quads.push(q(
                s.clone(),
                RDF_TYPE,
                format!("<http://example.org/class/C{c1:04}>"),
            ));
            if i % 5 == 0 {
                let c2 = (c1 + 197) % N_CLASSES;
                quads.push(q(
                    s.clone(),
                    RDF_TYPE,
                    format!("<http://example.org/class/C{c2:04}>"),
                ));
            }
        }
        // Shared subject -> shared object link (including links into untyped
        // and multi-typed shared nodes).
        let target = (i * 37 + 13) % N_SUBJECTS;
        quads.push(q(
            s.clone(),
            "<http://example.org/vocab/relatesTo>",
            format!("<http://example.org/entity/{target:05}>"),
        ));
        // Object-only untyped IRI on every 4th entity.
        if i % 4 == 0 {
            quads.push(q(
                s.clone(),
                "<http://example.org/vocab/externalRef>",
                format!("<http://external.example/ref/{i:05}>"),
            ));
        }
        // Literals: labels, dates, and numeric weights.
        if i % 3 == 0 {
            quads.push(q(
                s.clone(),
                "<http://www.w3.org/2000/01/rdf-schema#label>",
                format!("\"Entity {i}\"@en"),
            ));
        } else if i % 3 == 1 {
            let year = 1990 + (i % 35);
            quads.push(q(
                s,
                "<http://purl.org/dc/terms/issued>",
                format!("\"{year}-06-15\"^^<http://www.w3.org/2001/XMLSchema#date>"),
            ));
        } else {
            quads.push(q(
                s,
                "<http://example.org/vocab/weight>",
                format!("\"{i}\"^^<http://www.w3.org/2001/XMLSchema#integer>"),
            ));
        }
    }

    let (bytes, _) = rete_core::ingest::assemble_dataset_with_perms(
        quads,
        false,
        false,
        None,
        rete_core::PyramidAlgo::Louvain,
        rete_core::PermSet::CORE,
        |_, _| Vec::new(),
    );
    let rete = Rete::open(&bytes).unwrap();
    assert_eq!(rete.memory_budget(), None);

    let dict = rete.dictionary();
    let slots = dict.shared_count() as u64 + dict.subject_only_count() as u64 + 1;

    // 1) Purely in-RAM (`usize::MAX`): widens 1 -> 2 in RAM (`slots * 2` bytes).
    let (card_ram, rep_ram, json_ram) = derive_with_cap(&rete, None);
    assert_eq!(rep_ram.classes, N_CLASSES as u64);
    assert_eq!(rep_ram.class_map_bytes, slots * 2);

    // 2) Threshold between `slots * 1` and `slots * 2`: starts InRam at width=1,
    //    then transitions seamlessly InRam -> Paged when class #256 triggers widen(2).
    let mid_cap = slots + (slots / 2);
    let (card_spill, rep_spill, json_spill) = derive_with_cap(&rete, Some(mid_cap));
    assert_eq!(rep_spill.classes, N_CLASSES as u64);
    assert_eq!(json_spill, json_ram);
    assert_eq!(card_spill, card_ram);

    // 3) Tight threshold below `slots`: starts Paged immediately at width=1 and
    //    widens Paged -> Paged on widen(2).
    let (card_paged, rep_paged, json_paged) = derive_with_cap(&rete, Some(512));
    assert_eq!(rep_paged.classes, N_CLASSES as u64);
    assert_eq!(json_paged, json_ram);
    assert_eq!(card_paged, card_ram);

    // Also verify `schema_profile` matches identically under tight paging.
    let prof_ram = {
        let _g = ClassMapCapGuard::set(None);
        rete_core::schema_profile(&rete)
    };
    let prof_paged = {
        let _g = ClassMapCapGuard::set(Some(512));
        let p = rete_core::schema_profile(&rete);
        assert!(leftover_classmap_spills_for_this_pid().is_empty());
        p
    };
    assert_eq!(prof_paged, prof_ram);
}

/// Multi-page disk eviction + reload test: 140,000 subjects and 340 classes
/// require > 280 KiB at width=2 (5 x 64 KiB pages), strictly exceeding the
/// minimum 4-page (256 KiB) in-RAM page cache and forcing thousands of
/// dirty-page flushes, clock evictions, and disk reloads across 5-page fanout.
#[test]
fn multi_page_disk_eviction_and_reload_produces_identical_card_json() {
    const N_SUBJECTS: usize = 140_000;
    const N_CLASSES: usize = 340;

    let mut quads = Vec::with_capacity(N_SUBJECTS * 3);
    for i in 0..N_SUBJECTS {
        let s = format!("<http://example.org/node/{i:06}>");
        // Untyped subjects every 9th id; multi-typed subjects every 11th id.
        if i % 9 != 0 {
            let c1 = i % N_CLASSES;
            quads.push(q(
                s.clone(),
                RDF_TYPE,
                format!("<http://example.org/type/T{c1:04}>"),
            ));
            if i % 11 == 0 {
                let c2 = (c1 + 211) % N_CLASSES;
                quads.push(q(
                    s.clone(),
                    RDF_TYPE,
                    format!("<http://example.org/type/T{c2:04}>"),
                ));
            }
        }
        // Every 64th subject fans out across all 5 pages simultaneously so a
        // 4-page cache must repeatedly evict and reload pages from disk.
        if i % 64 == 0 {
            for step in [28_001usize, 56_003, 84_007, 112_011] {
                let far = (i + step) % N_SUBJECTS;
                quads.push(q(
                    s.clone(),
                    "<http://example.org/p/cites>",
                    format!("<http://example.org/node/{far:06}>"),
                ));
            }
        } else {
            let far = (i + 73_531) % N_SUBJECTS;
            quads.push(q(
                s.clone(),
                "<http://example.org/p/links>",
                format!("<http://example.org/node/{far:06}>"),
            ));
        }
        if i % 50 == 0 {
            quads.push(q(
                s,
                "<http://www.w3.org/2000/01/rdf-schema#label>",
                format!("\"Node {i}\"@en"),
            ));
        }
    }

    let (bytes, _) = rete_core::ingest::assemble_dataset_with_perms(
        quads,
        false,
        false,
        None,
        rete_core::PyramidAlgo::Louvain,
        rete_core::PermSet::CORE,
        |_, _| Vec::new(),
    );
    let rete = Rete::open(&bytes).unwrap();

    // Unbounded in-RAM baseline (`~280 KiB` ClassMap across 5 pages).
    let (card_ram, rep_ram, json_ram) = derive_with_cap(&rete, None);
    assert_eq!(rep_ram.classes, N_CLASSES as u64);
    assert!(
        rep_ram.class_map_bytes >= (N_SUBJECTS as u64 + 1) * 2,
        "expected width=2 in-RAM map >= {} bytes, got {}",
        (N_SUBJECTS + 1) * 2,
        rep_ram.class_map_bytes
    );

    // `InRam -> Paged` spill across widen(2) + multi-page eviction (cap = 160 KiB:
    // fits 140 KB at width=1, spills to 4-page 256 KiB cache on 280 KB width=2).
    let (card_mid, rep_mid, json_mid) = derive_with_cap(&rete, Some(160_000));
    assert!(
        rep_mid.class_map_bytes <= 4 * 65_536,
        "resident page cache {} exceeded 4-page 256 KiB cap",
        rep_mid.class_map_bytes
    );
    assert_eq!(json_mid, json_ram);
    assert_eq!(card_mid, card_ram);

    // Immediate `Paged` at width=1 + `Paged -> Paged` widen(2) + multi-page eviction
    // (cap = 64 KiB -> 4-page 256 KiB cache over 5 logical pages).
    let (card_tight, rep_tight, json_tight) = derive_with_cap(&rete, Some(65_536));
    assert!(
        rep_tight.class_map_bytes <= 4 * 65_536,
        "resident page cache {} exceeded 4-page 256 KiB cap",
        rep_tight.class_map_bytes
    );
    assert_eq!(json_tight, json_ram);
    assert_eq!(card_tight, card_ram);
}

/// Verifies `Rete::memory_budget()` tracks `set_memory_budget` and that a
/// lazily-opened legacy `0x05` image (exercising `open_index_container_lazy`'s
/// `Arc`-shared `tile_ranges`) derives the exact same card.
#[test]
fn lazy_v05_open_and_memory_budget_getter_derive_identical_card() {
    let mut quads = Vec::new();
    for i in 0..400usize {
        let s = format!("<http://example.org/item/{i:04}>");
        quads.push(q(
            s.clone(),
            RDF_TYPE,
            format!("<http://example.org/cat/C{:03}>", i % 310),
        ));
        quads.push(q(
            s,
            "<http://example.org/vocab/next>",
            format!("<http://example.org/item/{:04}>", (i + 1) % 400),
        ));
    }

    let (eager_bytes, _) =
        rete_core::ingest::assemble_dataset_with_opts(quads, false, false, None, |_, _| Vec::new());
    let eager = Rete::open(&eager_bytes).unwrap();
    assert_eq!(eager.memory_budget(), None);

    // Encode a `0x05` image and open it lazily through `open_index_container_lazy`.
    let v05_bytes =
        rete_core::file::write_file_v05(eager.dictionary(), eager.default_index(), false, &[], 0);
    let lazy_v05 =
        Rete::open_ranged_lazy(BytesReader(std::sync::Arc::from(v05_bytes.as_slice()))).unwrap();

    lazy_v05.set_memory_budget(Some(96 << 20));
    assert_eq!(lazy_v05.memory_budget(), Some(96 << 20));

    let (_, _, json_eager) = derive_with_cap(&eager, None);
    let (_, _, json_lazy_ram) = derive_with_cap(&lazy_v05, None);
    let (_, _, json_lazy_paged) = derive_with_cap(&lazy_v05, Some(512));
    assert_eq!(json_lazy_ram, json_eager);
    assert_eq!(json_lazy_paged, json_eager);

    lazy_v05.set_memory_budget(None);
    assert_eq!(lazy_v05.memory_budget(), None);
}
