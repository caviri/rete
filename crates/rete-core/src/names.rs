//! Turning the bare names of a property-graph query into IRIs.
//!
//! Both front ends ([`crate::cypher`] and [`crate::gql`]) read a label
//! (`:Person`), an edge label (`:knows`) and a property (`.name`) and need the
//! IRI each stands for. This module is the one place that decides it, so a name
//! resolves the same way in both languages and a mistake is reported in the same
//! words. The two languages differ only in what they call an edge ("relationship
//! type" in Cypher, "edge label" in GQL), which the caller passes in.
//!
//! A name is looked up among the file's classes (for a label) or predicates (for
//! an edge label or a property), by the IRI's local name (the part after the last
//! `#`, `/` or `:`) or by a human label, exact first, then ignoring case and
//! punctuation. A name that matches nothing, or more than one term, is an error
//! that lists what the file has.

use std::collections::{BTreeMap, BTreeSet};

pub(crate) const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/// One class or predicate a name can resolve to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Term {
    /// The IRI, without angle brackets.
    pub iri: String,
    /// A human label for it (e.g. Wikidata's "instance of" for `wdt:P31`).
    pub label: Option<String>,
}

/// The classes and predicates a query's bare names are looked up in.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Names {
    pub classes: Vec<Term>,
    pub predicates: Vec<Term>,
}

/// Where a name appears, which decides what it can resolve to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NameKind {
    Label,
    Edge,
    Property,
}

impl NameKind {
    fn word(self, edge: &'static str) -> &'static str {
        match self {
            NameKind::Label => "label",
            NameKind::Edge => edge,
            NameKind::Property => "property",
        }
    }
    fn plural(self) -> &'static str {
        match self {
            NameKind::Label => "classes",
            NameKind::Edge | NameKind::Property => "predicates",
        }
    }
    fn plural_cap(self) -> &'static str {
        match self {
            NameKind::Label => "its classes",
            NameKind::Edge | NameKind::Property => "its predicates",
        }
    }
    fn example(self) -> &'static str {
        match self {
            NameKind::Label => "(n:`http://xmlns.com/foaf/0.1/Person`)",
            NameKind::Edge => "-[:`http://xmlns.com/foaf/0.1/knows`]->",
            NameKind::Property => "n.`http://xmlns.com/foaf/0.1/name`",
        }
    }
}

pub(crate) fn strip_brackets(s: &str) -> &str {
    let s = s.trim();
    s.strip_prefix('<')
        .and_then(|r| r.strip_suffix('>'))
        .unwrap_or(s)
}

/// The part of an IRI after its last `#`, `/` or `:` (a trailing `/` is
/// ignored, so `http://x/y/` is `y`).
pub(crate) fn local_name(iri: &str) -> &str {
    let cut = iri
        .rfind('#')
        .or_else(|| iri.trim_end_matches('/').rfind('/'))
        .or_else(|| iri.rfind(':'));
    match cut {
        Some(n) => iri[n + 1..].trim_end_matches('/'),
        None => iri,
    }
}

/// Lowercase, letters and digits only: `instance of`, `instanceOf`,
/// `instance_of` and `DEPENDS_ON` / `dependsOn` meet.
pub(crate) fn norm(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn display_term(t: &Term) -> String {
    let local = local_name(&t.iri);
    let shown = if local.is_empty() {
        format!("<{}>", t.iri)
    } else if local.chars().all(|c| c.is_alphanumeric() || c == '_') {
        local.to_string()
    } else {
        format!("`{local}`")
    };
    match &t.label {
        Some(l) if norm(l) != norm(local) => format!("{shown} ({l})"),
        _ => shown,
    }
}

/// An IRI must not carry characters SPARQL's IRIREF forbids; with
/// `need_scheme`, it must also start with a scheme (`http:`).
pub(crate) fn check_iri(iri: &str, need_scheme: bool) -> Result<(), String> {
    let bad = iri
        .chars()
        .find(|c| c.is_whitespace() || c.is_control() || "<>\"{}|^`\\".contains(*c));
    if iri.is_empty() || bad.is_some() {
        return Err(format!(
            "`{iri}` is not a usable IRI; a name with spaces or punctuation needs a schema to look \
             it up in, or the full IRI"
        ));
    }
    if need_scheme {
        let scheme = iri.split_once(':').map(|(s, _)| s).unwrap_or("");
        let ok = scheme
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        if !ok {
            return Err(format!(
                "`{iri}` is not a usable IRI: it has no scheme such as http:, and is not a known \
                 prefixed name"
            ));
        }
    }
    Ok(())
}

impl Names {
    /// Terms from lists of IRIs (with or without `<>`), de-duplicated.
    pub fn new<C, P>(classes: C, predicates: P) -> Self
    where
        C: IntoIterator,
        C::Item: AsRef<str>,
        P: IntoIterator,
        P::Item: AsRef<str>,
    {
        fn terms<I: IntoIterator>(items: I) -> Vec<Term>
        where
            I::Item: AsRef<str>,
        {
            let mut seen = BTreeSet::new();
            items
                .into_iter()
                .map(|s| strip_brackets(s.as_ref()).to_string())
                .filter(|iri| {
                    !iri.is_empty()
                        && !iri.starts_with("_:")
                        && !iri.starts_with('"')
                        && seen.insert(iri.clone())
                })
                .map(|iri| Term { iri, label: None })
                .collect()
        }
        Names {
            classes: terms(classes),
            predicates: terms(predicates),
        }
    }

    /// Human labels for terms (`iri → label`). Labels of IRIs that are not in
    /// the lists are ignored.
    pub fn with_labels<I, K, V>(mut self, labels: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: AsRef<str>,
        V: AsRef<str>,
    {
        let labels: BTreeMap<String, String> = labels
            .into_iter()
            .map(|(k, v)| {
                (
                    strip_brackets(k.as_ref()).to_string(),
                    v.as_ref().to_string(),
                )
            })
            .collect();
        for t in self.classes.iter_mut().chain(self.predicates.iter_mut()) {
            if let Some(l) = labels.get(&t.iri) {
                if !l.trim().is_empty() {
                    t.label = Some(l.trim().to_string());
                }
            }
        }
        self
    }

    /// Does the file list this class IRI?
    pub fn has_class(&self, iri: &str) -> bool {
        self.classes.iter().any(|t| t.iri == iri)
    }

    /// Does the file list this predicate IRI?
    pub fn has_predicate(&self, iri: &str) -> bool {
        self.predicates.iter().any(|t| t.iri == iri)
    }

    /// The IRI (without `<>`) the bare `name` stands for. `edge` is the
    /// language's word for an edge, used in the error text.
    pub fn resolve(
        &self,
        kind: NameKind,
        edge: &'static str,
        name: &str,
    ) -> Result<String, String> {
        let terms = match kind {
            NameKind::Label => &self.classes,
            NameKind::Edge | NameKind::Property => &self.predicates,
        };
        if terms.is_empty() {
            return Err(format!(
                "this file lists no {} in its schema, so `{name}` cannot be looked up; write the \
                 IRI instead, e.g. {}",
                kind.plural(),
                kind.example()
            ));
        }
        let want = norm(name);
        // Exact local name, then exact label, then either ignoring case and
        // punctuation. The first pass with a hit decides.
        for pass in 0..3 {
            let hits: Vec<&Term> = terms
                .iter()
                .filter(|t| match pass {
                    0 => local_name(&t.iri) == name,
                    1 => t.label.as_deref() == Some(name),
                    _ => {
                        !want.is_empty()
                            && (norm(local_name(&t.iri)) == want
                                || t.label.as_deref().map(norm).as_deref() == Some(want.as_str()))
                    }
                })
                .collect();
            match hits.len() {
                0 => continue,
                1 => return Ok(hits[0].iri.clone()),
                _ => {
                    let list: Vec<String> = hits
                        .iter()
                        .take(6)
                        .map(|t| format!("<{}>", t.iri))
                        .collect();
                    return Err(format!(
                        "the {} `{name}` could mean {}; write the one you mean in backticks, \
                         e.g. `{}`",
                        kind.word(edge),
                        list.join(" or "),
                        hits[0].iri
                    ));
                }
            }
        }
        // Nothing matched: suggest near names, else the first few the file has.
        let near: Vec<&Term> = if want.len() >= 3 {
            terms
                .iter()
                .filter(|t| {
                    let l = norm(local_name(&t.iri));
                    let lab = t.label.as_deref().map(norm).unwrap_or_default();
                    l.contains(&want)
                        || (!l.is_empty() && want.contains(&l))
                        || (!lab.is_empty() && (lab.contains(&want) || want.contains(&lab)))
                })
                .take(6)
                .collect()
        } else {
            Vec::new()
        };
        let (lead, shown) = if near.is_empty() {
            (
                format!("{} include", kind.plural_cap()),
                terms.iter().take(8).collect::<Vec<_>>(),
            )
        } else {
            ("did you mean".to_string(), near)
        };
        let shown: Vec<String> = shown.into_iter().map(display_term).collect();
        Err(format!(
            "no {} named `{name}` in this file's schema ({lead}: {}). A term the schema does not \
             list can be written as an IRI, e.g. {}",
            kind.word(edge),
            shown.join(", "),
            kind.example()
        ))
    }
}
