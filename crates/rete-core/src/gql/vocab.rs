//! Turning GQL names into IRIs, from the file's own classes and predicates.
//!
//! The lookup itself (local name, then label, then ignoring case and
//! punctuation; ambiguity and unknown-name errors) is the one `rete confirms`
//! shares with the Cypher front end, in the crate's `names` module. This file
//! adds what is GQL's own: reading the file, and the well-known prefixes a
//! backticked name may use.

use super::GqlError;
use crate::file::Rete;
use crate::names::{self, NameKind, Names, RDF_TYPE};

/// Prefixes understood in a backticked name (`` `schema:Person` ``). Where a
/// prefix has two namespaces in common use, the one the file uses wins.
const PREFIXES: &[(&str, &[&str])] = &[
    ("rdf", &["http://www.w3.org/1999/02/22-rdf-syntax-ns#"]),
    ("rdfs", &["http://www.w3.org/2000/01/rdf-schema#"]),
    ("owl", &["http://www.w3.org/2002/07/owl#"]),
    ("xsd", &["http://www.w3.org/2001/XMLSchema#"]),
    ("skos", &["http://www.w3.org/2004/02/skos/core#"]),
    ("dc", &["http://purl.org/dc/elements/1.1/"]),
    ("dcterms", &["http://purl.org/dc/terms/"]),
    ("dct", &["http://purl.org/dc/terms/"]),
    ("foaf", &["http://xmlns.com/foaf/0.1/"]),
    ("schema", &["http://schema.org/", "https://schema.org/"]),
    ("prov", &["http://www.w3.org/ns/prov#"]),
    ("dcat", &["http://www.w3.org/ns/dcat#"]),
    ("void", &["http://rdfs.org/ns/void#"]),
    ("sh", &["http://www.w3.org/ns/shacl#"]),
    ("geo", &["http://www.opengis.net/ont/geosparql#"]),
    ("wd", &["http://www.wikidata.org/entity/"]),
    ("wdt", &["http://www.wikidata.org/prop/direct/"]),
];

/// The names a GQL query can use: the file's classes (for labels) and
/// predicates (for edge labels and properties), as IRIs without `<>`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Vocabulary {
    names: Names,
    type_predicate: Option<String>,
}

fn strip(term: &str) -> Option<&str> {
    term.strip_prefix('<').and_then(|t| t.strip_suffix('>'))
}

fn bare(term: String) -> Option<String> {
    if term.starts_with('<') {
        strip(&term).map(str::to_string)
    } else if term.starts_with("_:") || term.starts_with('"') || term.is_empty() {
        None
    } else {
        Some(term)
    }
}

impl Vocabulary {
    /// A vocabulary from lists of IRIs (with or without `<>`).
    pub fn new<C, P>(classes: C, predicates: P) -> Self
    where
        C: IntoIterator,
        C::Item: Into<String>,
        P: IntoIterator,
        P::Item: Into<String>,
    {
        let tidy = |v: Vec<String>| -> Vec<String> { v.into_iter().filter_map(bare).collect() };
        let mut names = Names::new(
            tidy(classes.into_iter().map(Into::into).collect()),
            tidy(predicates.into_iter().map(Into::into).collect()),
        );
        names.classes.sort_by(|a, b| a.iri.cmp(&b.iri));
        names.predicates.sort_by(|a, b| a.iri.cmp(&b.iri));
        Vocabulary {
            names,
            type_predicate: None,
        }
    }

    /// Human labels for terms (`iri → label`), so a label such as `occupation`
    /// can name an opaque IRI, as in the Cypher front end.
    pub fn with_labels<I, K, V>(mut self, labels: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: AsRef<str>,
    {
        self.names = self.names.with_labels(labels);
        self
    }

    /// Use `iri` for node labels instead of `rdf:type`.
    pub fn with_type_predicate(mut self, iri: impl Into<String>) -> Self {
        self.type_predicate = bare(iri.into());
        self
    }

    /// Every predicate in the file's dictionary, and the classes of its schema
    /// section (or, for an older file, its pyramid-meta).
    pub fn from_rete(rete: &Rete) -> Self {
        let dict = rete.dictionary();
        let predicates: Vec<String> = (1..=dict.predicate_count())
            .filter_map(|id| dict.predicate_term(id))
            .collect();
        let mut classes: Vec<String> = Vec::new();
        let mut type_predicate = None;
        if let Some(schema) = rete.schema_or_pyramid() {
            for level in &schema.level_rollups {
                classes.extend(level.classes.iter().map(|(c, _)| c.clone()));
            }
            classes.extend(schema.class_hierarchy.iter().map(|n| n.class.clone()));
            classes.extend(
                schema
                    .class_hierarchy
                    .iter()
                    .flat_map(|n| n.parents.clone()),
            );
            type_predicate = schema.type_predicate.clone();
        }
        let v = Vocabulary::new(classes, predicates);
        match type_predicate {
            Some(t) => v.with_type_predicate(t),
            None => v,
        }
    }

    /// The classes, sorted.
    pub fn classes(&self) -> impl Iterator<Item = &str> {
        self.names.classes.iter().map(|t| t.iri.as_str())
    }

    /// The predicates, sorted.
    pub fn predicates(&self) -> impl Iterator<Item = &str> {
        self.names.predicates.iter().map(|t| t.iri.as_str())
    }

    /// The predicate a node label stands for (`rdf:type` unless the file was
    /// built with another).
    pub fn type_predicate(&self) -> &str {
        self.type_predicate.as_deref().unwrap_or(RDF_TYPE)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(super) enum Kind {
    Class,
    Edge,
    Property,
    Graph,
}

/// A vocabulary read from a file only when a bare name needs one.
pub(super) enum Lazy<'a> {
    File(&'a Rete),
    Given(&'a Vocabulary),
    Loaded(Box<Vocabulary>),
}

impl Lazy<'_> {
    fn get(&mut self) -> &Vocabulary {
        if let Lazy::File(rete) = *self {
            *self = Lazy::Loaded(Box::new(Vocabulary::from_rete(rete)));
        }
        match self {
            Lazy::Given(v) => v,
            Lazy::Loaded(v) => v,
            Lazy::File(_) => unreachable!("loaded above"),
        }
    }

    /// The type predicate, reading only the schema section.
    pub fn type_predicate(&mut self) -> String {
        match self {
            Lazy::File(rete) => rete
                .schema()
                .and_then(|s| s.type_predicate.clone())
                .and_then(bare)
                .unwrap_or_else(|| RDF_TYPE.to_string()),
            Lazy::Given(v) => v.type_predicate().to_string(),
            Lazy::Loaded(v) => v.type_predicate().to_string(),
        }
    }

    /// The IRI (without `<>`) a written name stands for.
    pub fn written(&mut self, kind: Kind, s: &str) -> Result<String, GqlError> {
        if let Some((pfx, local)) = s.split_once(':') {
            if let Some((_, spaces)) = PREFIXES.iter().find(|(p, _)| *p == pfx) {
                if !local.starts_with("//") {
                    let iri = if spaces.len() == 1 || kind == Kind::Graph {
                        format!("{}{local}", spaces[0])
                    } else {
                        let v = self.get();
                        spaces
                            .iter()
                            .map(|ns| format!("{ns}{local}"))
                            .find(|iri| match kind {
                                Kind::Class => v.names.has_class(iri),
                                _ => v.names.has_predicate(iri),
                            })
                            .unwrap_or_else(|| format!("{}{local}", spaces[0]))
                    };
                    return check_iri(&iri).map(|_| iri);
                }
            }
        }
        check_iri(s)?;
        Ok(s.to_string())
    }

    /// The IRI (without `<>`) a bare name stands for, by local name.
    pub fn bare(&mut self, kind: Kind, name: &str) -> Result<String, GqlError> {
        let kind = match kind {
            Kind::Class => NameKind::Label,
            Kind::Edge => NameKind::Edge,
            Kind::Property => NameKind::Property,
            Kind::Graph => {
                return Err(GqlError::Name(format!(
                    "`{name}` is not a graph: a graph is named by its IRI, USE <http://…>"
                )))
            }
        };
        self.get()
            .names
            .resolve(kind, "edge label", name)
            .map_err(GqlError::Name)
    }
}

/// The part of an IRI after its last `#`, `/` or `:`.
pub(super) fn local_name(iri: &str) -> &str {
    names::local_name(iri)
}

/// An IRI must have a scheme and none of the characters N-Triples forbids.
pub(super) fn check_iri(iri: &str) -> Result<(), GqlError> {
    names::check_iri(iri, true).map_err(GqlError::Name)
}
