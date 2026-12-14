//! Subcommand handlers for the `rete` CLI, one module per command group. The
//! crate root (`main.rs`) keeps only the Clap definitions + dispatch; each module
//! here owns one command's logic, and `render` holds the result-formatting
//! helpers shared across the query/export/communities commands.

pub(crate) mod age;
pub(crate) mod blob;
pub(crate) mod build;
pub(crate) mod build_folder;
pub(crate) mod buildinfo;
pub(crate) mod card;
pub(crate) mod card_jsonld;
pub(crate) mod communities;
pub(crate) mod compress;
pub(crate) mod cost;
pub(crate) mod edges;
pub(crate) mod estimate;
pub(crate) mod export;
pub(crate) mod federate;
pub(crate) mod hdt;
pub(crate) mod inspect;
pub(crate) mod iri_report;
pub(crate) mod jsonld_ctx;
pub(crate) mod manifest;
pub(crate) mod memtrace;
pub(crate) mod merge;
pub(crate) mod progress;
pub(crate) mod progressive;
pub(crate) mod query;
pub(crate) mod query_text;
pub(crate) mod range_source;
pub(crate) mod reach;
pub(crate) mod reason;
pub(crate) mod render;
pub(crate) mod seal;
pub(crate) mod serve;
pub(crate) mod service_http;
pub(crate) mod shacl;
pub(crate) mod turtle;
pub(crate) mod url;
pub(crate) mod v06;
pub(crate) mod write_args;
