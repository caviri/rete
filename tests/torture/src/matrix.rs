//! TH3-inspired `StorageMatrix` Differential Storage & Query Engine.
//!
//! Builds any `&[RawQuad]` dataset across up to 12 physical format & runtime
//! configurations (`0x08` / `0x09`, 6-perm / 3-perm / 2-perm + `ShapeOrder`,
//! resident vs lazy 16 KiB block cache + 64 KiB eviction budget, `P_VALUES`
//! typed value pages, `FSST` 4 KiB micro-chunks, `DeriveOpts` IRI templates,
//! Group 4 triple-term string elision, external disk-spill builds, and all 0.9
//! sections combined), automatically verifies binary integrity (`verify` +
//! `verify_ranged`) and full quad-dump parity, and runs differential SPARQL
//! evaluation across every built configuration plus an optional in-memory
//! Oxigraph 0.5 `Store`.

use std::collections::HashMap;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use oxigraph::io::RdfFormat;
use oxigraph::model::{NamedOrBlankNode as OxiSubject, Term as OxiTerm};
use oxigraph::sparql::{QueryResults as OxiQueryResults, SparqlEvaluator};
use oxigraph::store::Store;
use rete_core::build_record::finish_in_ram_with;
use rete_core::csr_section::CsrBuildOpts;
use rete_core::derived::DeriveOpts;
use rete_core::extbuild::{build_external, ExternalBuildOptions};
use rete_core::ingest::{try_assemble_dataset_opts, AssembleOptions, GraphLayout, RawQuad};
use rete_core::v06::write::WriteOpts;
use rete_core::vector_index::VectorIndexOptions;
use rete_core::write_opts::{self, DictCodec, ShapeOpts, WriteOptions};
use rete_core::{
    eval_query, eval_query_reasoned, spell_triple_terms, verify, verify_ranged, BlockCacheReader,
    BytesReader, CountingReader, PermSet, QueryOutput, Rete, SliceReader, TextIndexScope,
};

use crate::harness::{RunMode, SuiteReport};

/// Protects process-wide `rete_core::write_opts` globals while building `.rete` images.
static WRITE_OPTS_LOCK: Mutex<()> = Mutex::new(());
static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

const XSD_NS: &str = "http://www.w3.org/2001/XMLSchema#";

struct TempBuildDir(PathBuf);

impl TempBuildDir {
    fn new(tag: &str) -> Result<Self> {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("rete-torture-{tag}-{}-{seq}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)
            .with_context(|| format!("create temp dir {}", dir.display()))?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempBuildDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// RAII guard restoring process-wide `rete_core::write_opts` settings even on panic.
struct ProcessWriteGuard {
    prev_opts: WriteOptions,
    prev_codec: DictCodec,
    prev_typed: bool,
    prev_shapes: Option<ShapeOpts>,
    prev_elide_tt: bool,
}

impl ProcessWriteGuard {
    fn new(
        dict_codec: DictCodec,
        dict_chunk_bytes: usize,
        tile_bytes: usize,
        typed_values: bool,
        shapes: Option<ShapeOpts>,
        elide_tt: bool,
    ) -> Self {
        let prev_opts = write_opts::write_options();
        let prev_codec = write_opts::dict_codec();
        let prev_typed = write_opts::typed_values();
        let prev_shapes = write_opts::shapes();
        let prev_elide_tt = write_opts::elide_triple_term_strings();

        let mut next = prev_opts;
        next.dict_chunk_budget = dict_chunk_bytes;
        next.tile_budget = tile_bytes;
        write_opts::set_write_options(next);
        write_opts::set_dict_codec(dict_codec);
        write_opts::set_typed_values(typed_values);
        write_opts::set_shapes(shapes);
        write_opts::set_elide_triple_term_strings(elide_tt);

        Self {
            prev_opts,
            prev_codec,
            prev_typed,
            prev_shapes,
            prev_elide_tt,
        }
    }
}

impl Drop for ProcessWriteGuard {
    fn drop(&mut self) {
        write_opts::set_write_options(self.prev_opts);
        write_opts::set_dict_codec(self.prev_codec);
        write_opts::set_typed_values(self.prev_typed);
        write_opts::set_shapes(self.prev_shapes);
        write_opts::set_elide_triple_term_strings(self.prev_elide_tt);
    }
}

/// All 12 physical format & runtime configurations in `StorageMatrix`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MatrixConfigKind {
    V08Ram6PermEager,
    V08Ram6PermLazy16k,
    V08Ram3PermLazy,
    V08ExtbuildSpill,
    V09Shape3PermEager,
    V09Shape2PermLazy,
    V08TypedValuesLazy,
    V08Fsst4kLazy,
    V08DerivedIris,
    V08TripleTermsElided,
    V09AllFeaturesRam,
    V09AllFeaturesExtbuild,
}

impl MatrixConfigKind {
    pub const ALL_12: [Self; 12] = [
        Self::V08Ram6PermEager,
        Self::V08Ram6PermLazy16k,
        Self::V08Ram3PermLazy,
        Self::V08ExtbuildSpill,
        Self::V09Shape3PermEager,
        Self::V09Shape2PermLazy,
        Self::V08TypedValuesLazy,
        Self::V08Fsst4kLazy,
        Self::V08DerivedIris,
        Self::V08TripleTermsElided,
        Self::V09AllFeaturesRam,
        Self::V09AllFeaturesExtbuild,
    ];

    pub const FAST_5: [Self; 5] = [
        Self::V08Ram6PermEager,
        Self::V08Ram6PermLazy16k,
        Self::V09Shape2PermLazy,
        Self::V08TypedValuesLazy,
        Self::V09AllFeaturesExtbuild,
    ];

    pub fn for_mode(mode: RunMode) -> &'static [Self] {
        match mode {
            RunMode::Fast => &Self::FAST_5,
            RunMode::Standard | RunMode::Soak => &Self::ALL_12,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::V08Ram6PermEager => "v08_ram_6perm_eager",
            Self::V08Ram6PermLazy16k => "v08_ram_6perm_lazy_16k",
            Self::V08Ram3PermLazy => "v08_ram_3perm_lazy",
            Self::V08ExtbuildSpill => "v08_extbuild_spill",
            Self::V09Shape3PermEager => "v09_shape_3perm_eager",
            Self::V09Shape2PermLazy => "v09_shape_2perm_lazy",
            Self::V08TypedValuesLazy => "v08_typed_values_lazy",
            Self::V08Fsst4kLazy => "v08_fsst_4k_lazy",
            Self::V08DerivedIris => "v08_derived_iris",
            Self::V08TripleTermsElided => "v08_triple_terms_elided",
            Self::V09AllFeaturesRam => "v09_all_features_ram",
            Self::V09AllFeaturesExtbuild => "v09_all_features_extbuild",
        }
    }
}

/// One built & verified `.rete` instance inside a `StorageMatrix`.
pub struct MatrixInstance {
    pub kind: MatrixConfigKind,
    pub name: &'static str,
    pub bytes: Arc<[u8]>,
    pub rete: Rete,
    /// Secondary handle (e.g. `v08_extbuild_spill` opened both eager & lazy).
    pub secondary_rete: Option<(&'static str, Rete)>,
    pub counter: Option<Arc<CountingReader<BytesReader>>>,
}

/// Canonical normalized SPARQL output for differential comparison.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NormalizedOutput {
    Select {
        vars: Vec<String>,
        rows: Vec<Vec<Option<String>>>,
    },
    Ask(bool),
    Graph(Vec<(String, String, String)>),
}

/// Differential storage matrix holding multiple physical encodings of one dataset
/// plus an optional in-memory Oxigraph 0.5 reference `Store`.
pub struct StorageMatrix {
    pub label: String,
    pub instances: Vec<MatrixInstance>,
    oxigraph: Result<Store, String>,
}

/// Dump all quads (default graph + every named graph) from an open [`Rete`],
/// expanding any stored blob reference back to its original `xsd:base64Binary`
/// literal so all configurations compare on identical logical quads.
pub fn dump_all_quads(rete: &Rete) -> Vec<RawQuad> {
    let dict = rete.dictionary();
    let expand_obj = |o: String| -> String {
        if rete_core::blob::is_blob_token(&o) {
            dict.expand_blob(o)
        } else {
            o
        }
    };

    let mut out = Vec::new();
    for (s, p, o) in rete.dump(None) {
        out.push((s, p, expand_obj(o), None));
    }

    let used_quad_index = rete
        .dump_named_quads::<()>(4096, &mut |(s, p, o, g)| {
            out.push((s, p, expand_obj(o), g));
            Ok(())
        })
        .unwrap_or(false);

    if !used_quad_index {
        for g in rete.graph_names() {
            let g_name = g.to_string();
            for (s, p, o) in rete.dump(Some(&g_name)) {
                out.push((s, p, expand_obj(o), Some(g_name.clone())));
            }
        }
    }

    out.sort();
    out.dedup();
    out
}

fn open_lazy_counting(bytes: &Arc<[u8]>) -> Result<(Rete, Arc<CountingReader<BytesReader>>)> {
    let counting = Arc::new(CountingReader::new(BytesReader(Arc::clone(bytes))));
    let rete = Rete::open_ranged_lazy(Arc::clone(&counting))
        .context("Rete::open_ranged_lazy over CountingReader")?;
    Ok((rete, counting))
}

fn open_lazy_16k_budgeted(bytes: &Arc<[u8]>) -> Result<(Rete, Arc<CountingReader<BytesReader>>)> {
    let counting = Arc::new(CountingReader::new(BytesReader(Arc::clone(bytes))));
    let cached = BlockCacheReader::new(Arc::clone(&counting), 16 * 1024).with_cache_cap(64 * 1024);
    let outer_counting = CountingReader::new(cached);
    let rete = Rete::open_ranged_lazy(outer_counting)
        .context("Rete::open_ranged_lazy over 16 KiB BlockCacheReader")?;
    rete.set_memory_budget(Some(64 * 1024));
    Ok((rete, counting))
}

fn build_one_config(kind: MatrixConfigKind, quads: &[RawQuad]) -> Result<MatrixInstance> {
    let _lock = WRITE_OPTS_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let name = kind.name();

    match kind {
        MatrixConfigKind::V08Ram6PermEager => {
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                64 * 1024,
                64 * 1024,
                false,
                None,
                false,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::ALL,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(v05, None, WriteOpts::default().with_derive(None))?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let rete = Rete::open(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: None,
            })
        }
        MatrixConfigKind::V08Ram6PermLazy16k => {
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                16 * 1024,
                16 * 1024,
                false,
                None,
                false,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::ALL,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(v05, None, WriteOpts::default().with_derive(None))?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_16k_budgeted(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V08Ram3PermLazy => {
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                64 * 1024,
                64 * 1024,
                false,
                None,
                false,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::CORE,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(v05, None, WriteOpts::default().with_derive(None))?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V08ExtbuildSpill => {
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                16 * 1024,
                16 * 1024,
                false,
                None,
                false,
            );
            let tmp = TempBuildDir::new("v08-ext")?;
            let out_file = tmp.path().join("out.rete");
            let spill_dir = tmp.path().join("spill");
            std::fs::create_dir_all(&spill_dir)?;
            build_external(
                |visit| {
                    for q in quads.iter().cloned() {
                        visit(q)?;
                    }
                    Ok(())
                },
                &out_file,
                ExternalBuildOptions {
                    memory_budget: 64 << 20,
                    tmp_dir: Some(spill_dir),
                    perms: PermSet::ALL,
                    schema: true,
                    graphs: GraphLayout::Quad,
                    derive: None,
                    ..Default::default()
                },
            )?;
            let raw = std::fs::read(&out_file)?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let eager = Rete::open(&bytes)?;
            let (lazy, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete: lazy,
                secondary_rete: Some(("v08_extbuild_spill_eager", eager)),
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V09Shape3PermEager => {
            let shape_opts = ShapeOpts::default()
                .with_drop_merge_perms(true)
                .with_omit_spo(false);
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                64 * 1024,
                64 * 1024,
                false,
                Some(shape_opts),
                false,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::CORE,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(None)
                    .with_shapes(Some(shape_opts)),
            )?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let rete = Rete::open(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: None,
            })
        }
        MatrixConfigKind::V09Shape2PermLazy => {
            let shape_opts = ShapeOpts::default().with_omit_spo(true);
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                64 * 1024,
                64 * 1024,
                false,
                Some(shape_opts),
                false,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::POS_OSP,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(None)
                    .with_shapes(Some(shape_opts)),
            )?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V08TypedValuesLazy => {
            let _g =
                ProcessWriteGuard::new(DictCodec::Default, 64 * 1024, 64 * 1024, true, None, false);
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::CORE,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(None)
                    .with_typed_values(true),
            )?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V08Fsst4kLazy => {
            let _g =
                ProcessWriteGuard::new(DictCodec::Fsst, 4 * 1024, 16 * 1024, false, None, false);
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::CORE,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(v05, None, WriteOpts::default().with_derive(None))?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V08DerivedIris => {
            let _g = ProcessWriteGuard::new(
                DictCodec::Default,
                64 * 1024,
                64 * 1024,
                false,
                None,
                false,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::CORE,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default().with_derive(Some(DeriveOpts::default())),
            )?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V08TripleTermsElided => {
            let _g =
                ProcessWriteGuard::new(DictCodec::Default, 64 * 1024, 64 * 1024, false, None, true);
            let opts = AssembleOptions {
                with_pyramid: false,
                perms: PermSet::CORE,
                graph_layout: GraphLayout::Quad,
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(None)
                    .with_elide_triple_term_strings(true),
            )?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V09AllFeaturesRam => {
            let shape_opts = ShapeOpts::default().with_omit_spo(true);
            let vec_opts = VectorIndexOptions::default();
            let csr_opts = CsrBuildOpts {
                reverse: true,
                ..Default::default()
            };
            let _g = ProcessWriteGuard::new(
                DictCodec::Fsst,
                4 * 1024,
                16 * 1024,
                true,
                Some(shape_opts),
                true,
            );
            let opts = AssembleOptions {
                with_pyramid: false,
                with_text_index: true,
                perms: PermSet::POS_OSP,
                graph_layout: GraphLayout::Quad,
                blobs: Some(16 * 1024),
                spatial_index: true,
                vector_index: Some(&vec_opts),
                csr: Some(csr_opts),
                ..AssembleOptions::sectioned()
            };
            let (v05, _) =
                try_assemble_dataset_opts(quads.to_vec(), &opts, |_, _| Vec::<u8>::new())?;
            let raw = finish_in_ram_with(
                v05,
                None,
                WriteOpts::default()
                    .with_derive(Some(DeriveOpts::default()))
                    .with_shapes(Some(shape_opts))
                    .with_typed_values(true)
                    .with_elide_triple_term_strings(true)
                    .with_csr(Some(csr_opts)),
            )?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
        MatrixConfigKind::V09AllFeaturesExtbuild => {
            let shape_opts = ShapeOpts::default().with_omit_spo(true);
            let vec_opts = VectorIndexOptions::default();
            let csr_opts = CsrBuildOpts {
                reverse: true,
                ..Default::default()
            };
            let _g = ProcessWriteGuard::new(
                DictCodec::Fsst,
                4 * 1024,
                16 * 1024,
                true,
                Some(shape_opts),
                true,
            );
            let tmp = TempBuildDir::new("v09-all-ext")?;
            let out_file = tmp.path().join("out.rete");
            let spill_dir = tmp.path().join("spill");
            std::fs::create_dir_all(&spill_dir)?;
            build_external(
                |visit| {
                    for q in quads.iter().cloned() {
                        visit(q)?;
                    }
                    Ok(())
                },
                &out_file,
                ExternalBuildOptions {
                    memory_budget: 64 << 20,
                    tmp_dir: Some(spill_dir),
                    perms: PermSet::POS_OSP,
                    schema: true,
                    text_index: Some(TextIndexScope::default().words()),
                    graphs: GraphLayout::Quad,
                    derive: Some(DeriveOpts::default()),
                    blobs: Some(16 * 1024),
                    spatial_index: true,
                    vector_index: Some(vec_opts),
                    csr: Some(csr_opts),
                    ..Default::default()
                },
            )?;
            let raw = std::fs::read(&out_file)?;
            let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
            let (rete, counter) = open_lazy_counting(&bytes)?;
            Ok(MatrixInstance {
                kind,
                name,
                bytes,
                rete,
                secondary_rete: None,
                counter: Some(counter),
            })
        }
    }
}

fn build_oxigraph_store(quads: &[RawQuad]) -> Result<Store, String> {
    let store = Store::new().map_err(|e| format!("Oxigraph Store::new: {e}"))?;
    if quads.is_empty() {
        return Ok(store);
    }
    let mut nq = String::with_capacity(quads.len() * 80);
    for (s, p, o, g) in quads {
        let s_out = spell_triple_terms(s);
        let p_out = spell_triple_terms(p);
        let o_out = spell_triple_terms(o);
        nq.push_str(&s_out);
        nq.push(' ');
        nq.push_str(&p_out);
        nq.push(' ');
        nq.push_str(&o_out);
        if let Some(graph) = g {
            nq.push(' ');
            nq.push_str(&spell_triple_terms(graph));
        }
        nq.push_str(" .\n");
    }
    store
        .load_from_reader(RdfFormat::NQuads, Cursor::new(nq.into_bytes()))
        .map_err(|e| format!("Oxigraph NQuads load: {e}"))?;
    Ok(store)
}

impl StorageMatrix {
    /// Build `quads` across all configurations active for `mode`, automatically
    /// verifying `verify(&bytes)`, `verify_ranged(...)`, and full `dump_all_quads`
    /// parity across every built configuration.
    pub fn build(
        label: &str,
        quads: &[RawQuad],
        mode: RunMode,
        report: &mut SuiteReport,
    ) -> Result<Self> {
        let configs = MatrixConfigKind::for_mode(mode);
        let mut instances = Vec::with_capacity(configs.len());

        for &kind in configs {
            let inst = build_one_config(kind, quads)
                .with_context(|| format!("StorageMatrix({label}) build {}", kind.name()))?;

            let ok_verify =
                verify(&inst.bytes).with_context(|| format!("{label} [{}] verify()", inst.name))?;
            report.check(ok_verify, || {
                format!("{label} [{}]: verify(&bytes) returned false", inst.name)
            });

            let ok_ranged = verify_ranged(&SliceReader::new(&inst.bytes))
                .with_context(|| format!("{label} [{}] verify_ranged()", inst.name))?;
            report.check(ok_ranged, || {
                format!("{label} [{}]: verify_ranged() returned false", inst.name)
            });

            report.matrix_runs += 1;
            instances.push(inst);
        }

        // Full dump_all_quads() parity across every built configuration (plus eager/lazy twin).
        if let Some(first) = instances.first() {
            let baseline_quads = dump_all_quads(&first.rete);
            let baseline_default = {
                let mut d = first.rete.dump(None);
                let dict = first.rete.dictionary();
                for t in &mut d {
                    if rete_core::blob::is_blob_token(&t.2) {
                        t.2 = dict.expand_blob(std::mem::take(&mut t.2));
                    }
                }
                d.sort();
                d
            };
            for inst in &instances[1..] {
                let got_default = {
                    let mut d = inst.rete.dump(None);
                    let dict = inst.rete.dictionary();
                    for t in &mut d {
                        if rete_core::blob::is_blob_token(&t.2) {
                            t.2 = dict.expand_blob(std::mem::take(&mut t.2));
                        }
                    }
                    d.sort();
                    d
                };
                report.check(got_default == baseline_default, || {
                    format!(
                        "{label}: dump(None) mismatch between {} ({} triples) and {} ({} triples)",
                        first.name,
                        baseline_default.len(),
                        inst.name,
                        got_default.len()
                    )
                });

                let got_quads = dump_all_quads(&inst.rete);
                report.check(got_quads == baseline_quads, || {
                    format!(
                        "{label}: dump_all_quads mismatch between {} ({} quads) and {} ({} quads)",
                        first.name,
                        baseline_quads.len(),
                        inst.name,
                        got_quads.len()
                    )
                });

                if let Some((sec_name, sec_rete)) = &inst.secondary_rete {
                    let sec_quads = dump_all_quads(sec_rete);
                    report.check(sec_quads == baseline_quads, || {
                        format!(
                            "{label}: dump_all_quads mismatch between {} and {sec_name}",
                            first.name
                        )
                    });
                }
            }
        }

        let oxigraph = build_oxigraph_store(quads);

        Ok(Self {
            label: label.to_string(),
            instances,
            oxigraph,
        })
    }

    pub fn baseline(&self) -> &Rete {
        &self.instances[0].rete
    }

    pub fn oxigraph_store(&self) -> Result<&Store, &str> {
        match &self.oxigraph {
            Ok(s) => Ok(s),
            Err(e) => Err(e.as_str()),
        }
    }

    /// Evaluate `sparql` across every configuration in `self`, checking full
    /// parity across all `Rete` encodings and optionally against Oxigraph 0.5.
    /// Returns the baseline `NormalizedOutput` when baseline succeeds.
    pub fn assert_query(
        &self,
        case_label: &str,
        sparql: &str,
        ordered: bool,
        check_oxigraph: bool,
        report: &mut SuiteReport,
    ) -> Option<NormalizedOutput> {
        self.assert_query_opts(case_label, sparql, ordered, false, check_oxigraph, report)
    }

    /// Same as [`Self::assert_query`], supporting OWL 2 QL / RDFS reasoned mode.
    pub fn assert_query_opts(
        &self,
        case_label: &str,
        sparql: &str,
        ordered: bool,
        reasoned: bool,
        check_oxigraph: bool,
        report: &mut SuiteReport,
    ) -> Option<NormalizedOutput> {
        report.cases += 1;
        let mut baseline_res: Option<Result<NormalizedOutput, String>> = None;
        let baseline_name = self.instances.first().map(|i| i.name).unwrap_or("none");

        for inst in &self.instances {
            report.matrix_runs += 1;
            let raw = if reasoned {
                eval_query_reasoned(&inst.rete, sparql)
            } else {
                eval_query(&inst.rete, sparql)
            };
            let norm = raw
                .map(|out| normalize_rete_output(out, ordered))
                .map_err(|e| e.to_string());

            match &baseline_res {
                None => baseline_res = Some(norm),
                Some(base) => {
                    compare_engine_results(
                        &self.label,
                        case_label,
                        baseline_name,
                        base,
                        inst.name,
                        &norm,
                        false,
                        ordered,
                        report,
                    );
                }
            }

            if let Some((sec_name, sec_rete)) = &inst.secondary_rete {
                report.matrix_runs += 1;
                let sec_raw = if reasoned {
                    eval_query_reasoned(sec_rete, sparql)
                } else {
                    eval_query(sec_rete, sparql)
                };
                let sec_norm = sec_raw
                    .map(|out| normalize_rete_output(out, ordered))
                    .map_err(|e| e.to_string());
                if let Some(base) = &baseline_res {
                    compare_engine_results(
                        &self.label,
                        case_label,
                        baseline_name,
                        base,
                        sec_name,
                        &sec_norm,
                        false,
                        ordered,
                        report,
                    );
                }
            }
        }

        if check_oxigraph && !reasoned {
            if let Some(base) = &baseline_res {
                match &self.oxigraph {
                    Ok(store) => {
                        report.matrix_runs += 1;
                        let oxi_norm = eval_oxigraph(store, sparql, ordered);
                        compare_engine_results(
                            &self.label,
                            case_label,
                            baseline_name,
                            base,
                            "oxigraph_0.5",
                            &oxi_norm,
                            true,
                            ordered,
                            report,
                        );
                    }
                    Err(load_err) => {
                        report.fail(format!(
                            "{} [{case_label}]: Oxigraph cross-check requested, but dataset failed to load in Oxigraph: {load_err}",
                            self.label
                        ));
                    }
                }
            }
        }

        match baseline_res {
            Some(Ok(out)) => Some(out),
            Some(Err(err)) => {
                report.fail(format!(
                    "{} [{case_label}]: baseline ({baseline_name}) SPARQL error: {err}\n  query: {sparql}",
                    self.label
                ));
                None
            }
            None => None,
        }
    }

    /// Assert that `sparql` fails (parse/lowering/budget error) on every configuration.
    pub fn assert_query_error(
        &self,
        case_label: &str,
        sparql: &str,
        expected_substr: Option<&str>,
        report: &mut SuiteReport,
    ) {
        report.cases += 1;
        for inst in &self.instances {
            report.matrix_runs += 1;
            match eval_query(&inst.rete, sparql) {
                Ok(out) => report.fail(format!(
                    "{} [{case_label}] [{}]: expected error, got {out:?}",
                    self.label, inst.name
                )),
                Err(e) => {
                    let msg = e.to_string();
                    if let Some(sub) = expected_substr.filter(|s| !s.is_empty()) {
                        report.check(
                            msg.to_ascii_lowercase().contains(&sub.to_ascii_lowercase()),
                            || {
                                format!(
                                    "{} [{case_label}] [{}]: error `{msg}` did not contain `{sub}`",
                                    self.label, inst.name
                                )
                            },
                        );
                    } else {
                        report.pass();
                    }
                }
            }
        }
    }
}

pub fn normalize_rete_output(out: QueryOutput, ordered: bool) -> NormalizedOutput {
    match out {
        QueryOutput::Select(vars, bindings) => {
            let mut rows: Vec<Vec<Option<String>>> = bindings
                .into_iter()
                .map(|b| vars.iter().map(|v| b.get(v).cloned()).collect())
                .collect();
            if !ordered {
                rows.sort();
            }
            NormalizedOutput::Select { vars, rows }
        }
        QueryOutput::Ask(b) => NormalizedOutput::Ask(b),
        QueryOutput::Construct(mut triples) => {
            triples.sort();
            triples.dedup();
            NormalizedOutput::Graph(triples)
        }
        other => panic!("unexpected QueryOutput variant: {other:?}"),
    }
}

fn oxi_subject_to_rete(sub: &OxiSubject) -> String {
    match sub {
        OxiSubject::NamedNode(n) => format!("<{}>", n.as_str()),
        OxiSubject::BlankNode(b) => format!("_:{}", b.as_str()),
    }
}

fn oxi_term_to_rete(term: &OxiTerm) -> String {
    match term {
        OxiTerm::NamedNode(n) => format!("<{}>", n.as_str()),
        OxiTerm::BlankNode(b) => format!("_:{}", b.as_str()),
        OxiTerm::Literal(l) => rete_core::dir_token(&l.to_string()).into_owned(),
        OxiTerm::Triple(t) => format!(
            "<<{} <{}> {}>>",
            oxi_subject_to_rete(&t.subject),
            t.predicate.as_str(),
            oxi_term_to_rete(&t.object)
        ),
    }
}

pub fn eval_oxigraph(
    store: &Store,
    sparql: &str,
    ordered: bool,
) -> Result<NormalizedOutput, String> {
    let q_spelled = spell_triple_terms(sparql);
    let prepared = SparqlEvaluator::new()
        .parse_query(&q_spelled)
        .map_err(|e| format!("oxigraph parse: {e}"))?;
    let res = prepared
        .on_store(store)
        .execute()
        .map_err(|e| format!("oxigraph exec: {e}"))?;

    match res {
        OxiQueryResults::Solutions(sols) => {
            let vars: Vec<String> = sols
                .variables()
                .iter()
                .map(|v| v.as_str().to_string())
                .collect();
            let mut rows = Vec::new();
            for sol in sols {
                let sol = sol.map_err(|e| format!("oxigraph solution: {e}"))?;
                let row = vars
                    .iter()
                    .map(|v| sol.get(v.as_str()).map(oxi_term_to_rete))
                    .collect();
                rows.push(row);
            }
            if !ordered {
                rows.sort();
            }
            Ok(NormalizedOutput::Select { vars, rows })
        }
        OxiQueryResults::Boolean(b) => Ok(NormalizedOutput::Ask(b)),
        OxiQueryResults::Graph(triples) => {
            let mut out = Vec::new();
            for t in triples {
                let t = t.map_err(|e| format!("oxigraph triple: {e}"))?;
                out.push((
                    oxi_subject_to_rete(&t.subject),
                    format!("<{}>", t.predicate.as_str()),
                    oxi_term_to_rete(&t.object),
                ));
            }
            out.sort();
            out.dedup();
            Ok(NormalizedOutput::Graph(out))
        }
    }
}

/// Normalize floating-point, decimal, language-tag, and blank-node surface
/// formatting differences when comparing `rete` against `Oxigraph 0.5`.
fn canonicalize_cross_engine_row(row: &[Option<String>]) -> Vec<Option<String>> {
    let mut bnode_map: HashMap<String, String> = HashMap::new();
    row.iter()
        .map(|cell| {
            cell.as_ref()
                .map(|tok| canonicalize_cross_engine_term(tok, &mut bnode_map))
        })
        .collect()
}

fn parse_typed_literal(tok: &str) -> Option<(&str, &str)> {
    let rest = tok.strip_prefix('"')?;
    let (lex, dt_part) = rest.rsplit_once("\"^^<")?;
    let dt = dt_part.strip_suffix('>')?;
    Some((lex, dt))
}

fn parse_xsd_float64(lex: &str) -> Option<f64> {
    match lex.trim() {
        "INF" | "+INF" | "Infinity" | "+Infinity" => Some(f64::INFINITY),
        "-INF" | "-Infinity" => Some(f64::NEG_INFINITY),
        "NaN" => Some(f64::NAN),
        s => s.parse::<f64>().ok(),
    }
}

fn canonicalize_decimal_lex(lex: &str) -> String {
    let s = lex.trim();
    let (neg, body) = if let Some(r) = s.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = s.strip_prefix('+') {
        (false, r)
    } else {
        (false, s)
    };
    let (int_part, frac_part) = body.split_once('.').unwrap_or((body, ""));
    let int_trimmed = int_part.trim_start_matches('0');
    let int_norm = if int_trimmed.is_empty() {
        "0"
    } else {
        int_trimmed
    };
    let frac_trimmed = frac_part.trim_end_matches('0');
    // Round to 16 decimal places when comparing against Oxigraph's 18-digit fixed-point Decimal.
    let frac_capped = if frac_trimmed.len() > 15 {
        &frac_trimmed[..15]
    } else {
        frac_trimmed
    };
    if int_norm == "0" && frac_capped.is_empty() {
        return "0".to_string();
    }
    let sign = if neg { "-" } else { "" };
    if frac_capped.is_empty() {
        format!("{sign}{int_norm}")
    } else {
        format!("{sign}{int_norm}.{frac_capped}")
    }
}

fn canonicalize_cross_engine_term(tok: &str, bnode_map: &mut HashMap<String, String>) -> String {
    if tok.starts_with("_:") {
        let next_id = bnode_map.len();
        return bnode_map
            .entry(tok.to_string())
            .or_insert_with(|| format!("_:bn{next_id}"))
            .clone();
    }
    if let Some((lex, dt)) = parse_typed_literal(tok) {
        if let Some(xsd_local) = dt.strip_prefix(XSD_NS) {
            match xsd_local {
                "double" | "float" => {
                    if let Some(v) = parse_xsd_float64(lex) {
                        let norm = if v.is_nan() {
                            "NaN".to_string()
                        } else if v == f64::INFINITY {
                            "INF".to_string()
                        } else if v == f64::NEG_INFINITY {
                            "-INF".to_string()
                        } else if v == 0.0 {
                            // Normalize ±0.0 lexical representation across engines unless sign tested inside engine
                            "0.0".to_string()
                        } else {
                            // 11 significant digits absorbs 1-2 ULP libm differences across engines
                            format!("{v:.10e}")
                        };
                        return format!("\"{norm}\"^^<{dt}>");
                    }
                }
                "decimal" => {
                    let norm = canonicalize_decimal_lex(lex);
                    return format!("\"{norm}\"^^<{dt}>");
                }
                "integer" => {
                    let trimmed = lex.trim().trim_start_matches('+');
                    return format!("\"{trimmed}\"^^<{dt}>");
                }
                _ => {}
            }
        }
    }
    // Normalize language tag case (`"hi"@en-US` -> `"hi"@en-us`)
    if tok.starts_with('"') && !tok.ends_with('>') {
        if let Some(at_pos) = tok.rfind("\"@") {
            let head = &tok[..at_pos + 2];
            let tag = tok[at_pos + 2..].to_ascii_lowercase();
            return format!("{head}{tag}");
        }
    }
    tok.to_string()
}

#[allow(clippy::too_many_arguments)]
fn compare_engine_results(
    matrix_label: &str,
    case_label: &str,
    base_name: &str,
    base: &Result<NormalizedOutput, String>,
    other_name: &str,
    other: &Result<NormalizedOutput, String>,
    cross_engine: bool,
    ordered: bool,
    report: &mut SuiteReport,
) {
    match (base, other) {
        (Ok(b), Ok(o)) => {
            if !cross_engine {
                report.check(b == o, || {
                    format!(
                        "{matrix_label} [{case_label}]: mismatch between {base_name} and {other_name}\n  {base_name}: {b:?}\n  {other_name}: {o:?}"
                    )
                });
            } else {
                match (b, o) {
                    (
                        NormalizedOutput::Select {
                            vars: bv,
                            rows: br,
                        },
                        NormalizedOutput::Select {
                            vars: ov,
                            rows: or,
                        },
                    ) => {
                        let mut b_norm: Vec<Vec<Option<String>>> =
                            br.iter().map(|r| canonicalize_cross_engine_row(r)).collect();
                        let mut o_norm: Vec<Vec<Option<String>>> =
                            or.iter().map(|r| canonicalize_cross_engine_row(r)).collect();
                        if !ordered {
                            b_norm.sort();
                            o_norm.sort();
                        }
                        report.check(bv == ov && b_norm == o_norm, || {
                            format!(
                                "{matrix_label} [{case_label}]: mismatch between {base_name} and {other_name}\n  {base_name} ({} rows): {:?}\n  {other_name} ({} rows): {:?}",
                                b_norm.len(),
                                &b_norm[..b_norm.len().min(5)],
                                o_norm.len(),
                                &o_norm[..o_norm.len().min(5)]
                            )
                        });
                    }
                    (NormalizedOutput::Ask(ba), NormalizedOutput::Ask(oa)) => {
                        report.check(ba == oa, || {
                            format!(
                                "{matrix_label} [{case_label}]: ASK mismatch {base_name}={ba} vs {other_name}={oa}"
                            )
                        });
                    }
                    (NormalizedOutput::Graph(bg), NormalizedOutput::Graph(og)) => {
                        let norm_g = |g: &[(String, String, String)]| {
                            let mut v: Vec<Vec<Option<String>>> = g
                                .iter()
                                .map(|(s, p, o)| {
                                    canonicalize_cross_engine_row(&[
                                        Some(s.clone()),
                                        Some(p.clone()),
                                        Some(o.clone()),
                                    ])
                                })
                                .collect();
                            v.sort();
                            v
                        };
                        let bg_n = norm_g(bg);
                        let og_n = norm_g(og);
                        report.check(bg_n == og_n, || {
                            format!(
                                "{matrix_label} [{case_label}]: GRAPH mismatch {base_name} ({} triples) vs {other_name} ({} triples)\n  {base_name}: {:?}\n  {other_name}: {:?}",
                                bg_n.len(),
                                og_n.len(),
                                &bg_n[..bg_n.len().min(5)],
                                &og_n[..og_n.len().min(5)]
                            )
                        });
                    }
                    _ => report.fail(format!(
                        "{matrix_label} [{case_label}]: output kind mismatch between {base_name} and {other_name}"
                    )),
                }
            }
        }
        (Err(_), Err(_)) => {
            report.pass();
        }
        (Ok(b), Err(e)) => {
            report.fail(format!(
                "{matrix_label} [{case_label}]: {base_name} succeeded ({b:?}), but {other_name} errored: {e}"
            ));
        }
        (Err(e), Ok(o)) => {
            report.fail(format!(
                "{matrix_label} [{case_label}]: {base_name} errored ({e}), but {other_name} succeeded: {o:?}"
            ));
        }
    }
}
