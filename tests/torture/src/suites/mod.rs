//! Registered on-demand SQLite/TH3-style torture test suites.

use anyhow::Result;

use crate::harness::{SuiteCtx, SuiteReport};

pub mod anomaly_and_fuzz;
pub mod blobs;
pub mod crypto_and_encodings;
pub mod geosparql;
pub mod ingest_and_cli;
pub mod languages_and_federation;
pub mod multimodal;
pub mod operations;
pub mod playground;
pub mod reasoning_and_shacl;

pub struct SuiteEntry {
    pub name: &'static str,
    pub description: &'static str,
    pub run: fn(&SuiteCtx) -> Result<SuiteReport>,
}

pub const SUITES: &[SuiteEntry] = &[
    SuiteEntry {
        name: "playground",
        description: "All 721 Playground catalog queries, 10 embedded .rete datasets, Dataset Cards, answers.json & StorageMatrix rebuild parity",
        run: playground::run,
    },
    SuiteEntry {
        name: "operations",
        description: "Exhaustive SPARQL 1.1 & 1.2 operator, XSD numeric/temporal/Kleene/Unicode/algebra torture suite across StorageMatrix & Oxigraph",
        run: operations::run,
    },
    SuiteEntry {
        name: "blobs",
        description: "Embedded & file-backed blobs (--blobs, --blobs-dir), 36-format MIME sniffer, multi-chunk range slicing, path safety & crash resume",
        run: blobs::run,
    },
    SuiteEntry {
        name: "geosparql",
        description: "All 7 OGC WKT/WKB geometry types, polar/antimeridian Haversine, 2D/3D spatial functions & Hilbert R-tree differential oracle",
        run: geosparql::run,
    },
    SuiteEntry {
        name: "crypto",
        description: "NIST FIPS cryptographic hashes, live #639 seal-v1 (RSL1) & #640 .rete.age range encryption, typed value zone maps, FSST, triple terms & hybrid u64 IDs",
        run: crypto_and_encodings::run,
    },
    SuiteEntry {
        name: "multimodal",
        description: "Positional BM25 full-text (phrases & accent folding), IVF vector ANN (SQ8/F32, cosine/l2/dot) & single-page streaming PagedCsr",
        run: multimodal::run,
    },
    SuiteEntry {
        name: "reasoning",
        description: "RDFS & OWL 2 QL query rewriting vs materialized closure, OWL-RL fixpoint, and full SHACL Core constraint & path validation",
        run: reasoning_and_shacl::run,
    },
    SuiteEntry {
        name: "languages",
        description: "ISO GQL & OpenCypher vs SPARQL differential checks, SERVICE <file.rete> & federate(), delta overlays & Manifest v2 revisions",
        run: languages_and_federation::run,
    },
    SuiteEntry {
        name: "ingest",
        description: "10-format RDF 1.1 & 1.2 surface equivalence (incl. Jelly, JSON-LD, YAML-LD), bnode isolation, IRI defects/sanitizer & recard",
        run: ingest_and_cli::run,
    },
    SuiteEntry {
        name: "anomaly",
        description: "Seeded metamorphic query fuzzer, systematic byte-flip/truncation corruption, FaultyRangeReader I/O errors & QueryLimits guards",
        run: anomaly_and_fuzz::run,
    },
];
