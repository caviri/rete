//! **GQL** (ISO/IEC 39075) read queries over a `.rete` file.
//!
//! GQL is the ISO query language for property graphs. This module reads the
//! read-only part of it (`MATCH … RETURN`) and translates it to SPARQL, which the
//! existing engine then evaluates. There is no second query engine: a GQL query
//! gets the same planner, indexes, range reads and limits as the SPARQL query it
//! becomes, and [`gql_to_sparql`] shows that query.
//!
//! ```text
//! MATCH (p:Person)-[:knows]->(f:Person)
//! WHERE p.age > 30
//! RETURN p.name, count(f) AS friends
//! ORDER BY friends DESC LIMIT 10
//! ```
//!
//! # Reading RDF as a property graph
//!
//! | GQL | SPARQL |
//! |---|---|
//! | `(n:Person)` | `?n a <…Person>` (the file's type predicate) |
//! | `(a)-[:knows]->(b)` | `?a <…knows> ?b` |
//! | `(a)-[e]->(b)` | `?a ?e ?b`, `b` not a literal; `type(e)` is the predicate |
//! | `-[:knows]->{1,3}`, `+`, `*` | SPARQL property paths |
//! | `n.name` | `OPTIONAL { ?n <…name> ?n_name }` (missing = NULL) |
//! | `OPTIONAL MATCH` | `OPTIONAL { … }` |
//! | `LET x = …`, `FILTER …` | `BIND`, `FILTER` |
//! | `USE <g>` | `GRAPH <g> { … }` |
//!
//! A node is an IRI or blank node, an edge is a triple whose object is not a
//! literal, and a property is a triple whose object is a literal. A property with
//! several values gives one row per value.
//!
//! # Names
//!
//! A bare name is looked up in the file itself, so nothing is configured per
//! dataset: a label (`:Person`) against the classes in its schema section, an
//! edge label or property (`:knows`, `.name`) against its predicates. The match
//! is on the IRI's local name, exactly first, then ignoring case, `_` and `-`
//! (so `:KNOWS` finds `knows` and `:DEPENDS_ON` finds `dependsOn`). A name that
//! matches nothing, or more than one IRI, is an error that lists what it found.
//! A backticked name is an IRI or a well-known prefixed name:
//! ``(n:`http://schema.org/Person`)``, ``n.`rdfs:label` ``.
//!
//! # Not supported
//!
//! Writes (`INSERT`, `SET`, `DELETE`: the file is immutable), path variables
//! (`p = …`), path modes and search prefixes (`TRAIL`, `SHORTEST`, …), edge
//! properties, `labels()` and graph types. Each is refused with an error that
//! says so, never answered wrongly. An unbounded quantifier (`+`, `*`) answers
//! reachability: one row per pair of end nodes, like GQL's `ANY`.

mod ast;
#[cfg(test)]
mod cases;
mod lexer;
mod parser;
mod translate;
mod vocab;

pub use vocab::Vocabulary;

use crate::file::Rete;
use crate::sparql::{eval_query_with, QueryOpts, QueryOutput, SparqlError};

/// Why a GQL query could not be translated or run.
#[derive(Debug, thiserror::Error)]
pub enum GqlError {
    /// The text is not GQL this module reads; `offset` is a byte offset into
    /// the query.
    #[error("GQL syntax error at offset {offset}: {message}")]
    Syntax {
        /// Byte offset of the problem in the query text.
        offset: usize,
        /// What was expected, and what was found.
        message: String,
    },
    /// Valid GQL that is not supported over RDF (yet); the message says what
    /// and, where there is one, what to write instead.
    #[error("GQL: {0}")]
    Unsupported(String),
    /// A bare name matched no IRI, or more than one, in the file.
    #[error("GQL name: {0}")]
    Name(String),
    /// The translated SPARQL failed to run.
    #[error(transparent)]
    Sparql(#[from] SparqlError),
}

/// Translate a GQL query to SPARQL, resolving its bare names against `rete`.
///
/// The file is read only when the query has a bare name, and then only its
/// predicate list and schema section (a few small range reads on a remote
/// file). Every client's `gql` call is this followed by its own SPARQL call.
pub fn gql_to_sparql(rete: &Rete, gql: &str) -> Result<String, GqlError> {
    let query = parser::parse(gql)?;
    let mut vocab = vocab::Lazy::File(rete);
    translate::translate(&query, &mut vocab)
}

/// [`gql_to_sparql`] against an explicit [`Vocabulary`] instead of a file — for
/// tests, and for a caller that already knows the file's names.
pub fn gql_to_sparql_with(vocab: &Vocabulary, gql: &str) -> Result<String, GqlError> {
    let query = parser::parse(gql)?;
    let mut lazy = vocab::Lazy::Given(vocab);
    translate::translate(&query, &mut lazy)
}

/// Translate a GQL query and evaluate it: [`gql_to_sparql`], then
/// [`eval_query_with`].
pub fn eval_gql(rete: &Rete, gql: &str) -> Result<QueryOutput, GqlError> {
    eval_gql_with(rete, gql, QueryOpts::default())
}

/// [`eval_gql`] with explicit [`QueryOpts`] (reasoning, union default graph).
pub fn eval_gql_with(rete: &Rete, gql: &str, opts: QueryOpts) -> Result<QueryOutput, GqlError> {
    let sparql = gql_to_sparql(rete, gql)?;
    Ok(eval_query_with(rete, &sparql, opts)?)
}

#[cfg(test)]
mod tests;
