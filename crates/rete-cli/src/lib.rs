//! Direct-open access to a local Rete graph.
// CLI memory-accounting tests use the allocator installed by the executable.
#[cfg(all(test, feature = "jemalloc"))]
mod allocator;
mod cli;
mod commands;
mod cypher;
mod http;

#[doc(hidden)]
pub use cli::run_cli;
pub(crate) use cli::{NonConformance, JSON_SCHEMA_VERSION};
pub use commands::serve::local::{local_error_kind, LocalErrorKind, LocalGraph, UpdateReceipt};
