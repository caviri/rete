//! A read-only **Cypher subset** that runs against `.rete` files by translating
//! Cypher to SPARQL and reusing [`crate::eval_query`].
//!
//! This is a *prototype*. It does not implement a second query engine: it parses
//! a small, documented subset of Cypher into an AST, emits an equivalent SPARQL
//! `SELECT` query string, and hands that to the existing SPARQL engine — so it
//! inherits BGP/join, property-path, and FILTER evaluation for free. The CLI
//! (`rete cypher`) and the browser bindings (`cypher_to_sparql` in rete-wasm,
//! the playground's Cypher mode) share this one translator.
//!
//! # Supported subset (read-only)
//!
//! ```text
//! query      := MATCH patterns [WHERE conditions] RETURN items [LIMIT n] [";"]
//! patterns   := pattern ("," pattern)*
//! pattern    := node (rel node)*
//! node       := "(" [var] [":" name] ")"
//! rel        := "-" "[" ":" name ["*"] "]" "->"     (forward)
//!             | "<-" "[" ":" name ["*"] "]" "-"     (reverse)
//! conditions := condition (("AND" | "OR") condition)*
//! condition  := var "." name  OP  value             (property comparison)
//!             | var          "=" value              (identity)
//! OP         := "=" | "<>" | "!=" | "<" | "<=" | ">" | ">="
//! value      := number | "string" | <iri>
//! items      := item ("," item)*
//! item       := var | var "." name
//! name       := identifier | `quoted name` | `full IRI` | <iri>
//! ```
//!
//! `//` starts a comment that runs to the end of the line.
//!
//! # Name → IRI
//!
//! How a label, relationship type or property name becomes an IRI is set by
//! [`CypherNames`]:
//!
//! * **Base** ([`CypherNames::with_base`], the CLI's `--base`): a bare name `X`
//!   is `<BASE + X>`. With the default `http://ex/`:
//!   `(a:Library)` → `?a a <http://ex/Library>`, `-[:dependsOn]->` →
//!   `<http://ex/dependsOn>`, `a.name` → `?a <http://ex/name> ?a_name`.
//! * **Vocabulary** ([`CypherNames::from_vocabulary`]): names are looked up in
//!   the classes and predicates the file's schema lists. A label matches a class,
//!   a relationship type or property matches a predicate, by local name (the part
//!   after the last `#`, `/` or `:`) or by a human label, exact first, then
//!   ignoring case and punctuation. A name that matches nothing, or more than one
//!   term, is an error that lists what the schema has.
//!
//! In both modes a backticked name holding a full IRI (`` (n:`http://xmlns.com/foaf/0.1/Person`) ``)
//! or an `<iri>` is used as written.
//!
//! # What a match returns
//!
//! A node is anything with at least one outgoing triple. A node pattern with no
//! label, no relationship and no property (`MATCH (n) RETURN n`) is anchored on
//! `?n ?p ?o`, and the query becomes `SELECT DISTINCT` so each node comes back
//! once. Text comparisons compare the value's lexical form (`STR(?v) = "Alice"`),
//! so a language-tagged `"Alice"@en` matches `"Alice"`, as a property graph's
//! plain string would.
//!
//! # Out of scope (rejected with a clear error, never a panic)
//!
//! Writes (`CREATE`/`MERGE`/`SET`/`DELETE`), `OPTIONAL MATCH`, `WITH`,
//! aggregations, `AS`, `ORDER BY`, relationship variables/properties
//! (`[r:REL {since: 2020}]`), and multiple labels per node.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use crate::{eval_query, QueryOutput, Rete};

/// The default base IRI for bare names (overridable with `--base`).
pub const DEFAULT_BASE: &str = "http://ex/";

/// A Cypher translation/parse error. Always carries what wasn't understood.
#[derive(Debug, thiserror::Error)]
#[error("Cypher error: {0}")]
pub struct CypherError(pub String);

impl CypherError {
    fn new(msg: impl Into<String>) -> Self {
        CypherError(msg.into())
    }
}

type Result<T> = std::result::Result<T, CypherError>;

// ---------------------------------------------------------------------------
// Names → IRIs
// ---------------------------------------------------------------------------

/// One schema term a name can resolve to.
#[derive(Debug, Clone)]
struct Term {
    /// The IRI, without angle brackets.
    iri: String,
    /// A human label for it (e.g. Wikidata's "instance of" for `wdt:P31`).
    label: Option<String>,
}

/// How the bare names in a Cypher query (labels, relationship types,
/// properties) become IRIs. See the module docs.
#[derive(Debug, Clone)]
pub struct CypherNames {
    base: String,
    /// The typing predicate a label stands for; `None` = `rdf:type` (`a`).
    type_predicate: Option<String>,
    /// `Some` = look names up here instead of prefixing `base`.
    vocabulary: Option<(Vec<Term>, Vec<Term>)>,
}

impl Default for CypherNames {
    fn default() -> Self {
        CypherNames::with_base(DEFAULT_BASE)
    }
}

impl CypherNames {
    /// Bare names become `<base + name>`.
    pub fn with_base(base: &str) -> Self {
        CypherNames {
            base: base.to_string(),
            type_predicate: None,
            vocabulary: None,
        }
    }

    /// Bare names are looked up among these class and predicate IRIs (with or
    /// without angle brackets), typically the file's schema summary.
    pub fn from_vocabulary<C, P>(classes: C, predicates: P) -> Self
    where
        C: IntoIterator,
        C::Item: AsRef<str>,
        P: IntoIterator,
        P::Item: AsRef<str>,
    {
        let terms = |items: Vec<String>| -> Vec<Term> {
            let mut seen = BTreeSet::new();
            items
                .into_iter()
                .map(|s| strip_brackets(&s).to_string())
                .filter(|iri| !iri.is_empty() && seen.insert(iri.clone()))
                .map(|iri| Term { iri, label: None })
                .collect()
        };
        let classes = terms(
            classes
                .into_iter()
                .map(|s| s.as_ref().to_string())
                .collect(),
        );
        let predicates = terms(
            predicates
                .into_iter()
                .map(|s| s.as_ref().to_string())
                .collect(),
        );
        CypherNames {
            base: DEFAULT_BASE.to_string(),
            type_predicate: None,
            vocabulary: Some((classes, predicates)),
        }
    }

    /// Human labels for vocabulary terms (`iri → label`), so `occupation` or
    /// `` `instance of` `` can name `wdt:P106` / `wdt:P31`. Labels of IRIs that
    /// are not in the vocabulary are ignored.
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
        if let Some((classes, predicates)) = &mut self.vocabulary {
            for t in classes.iter_mut().chain(predicates.iter_mut()) {
                if let Some(l) = labels.get(&t.iri) {
                    if !l.trim().is_empty() {
                        t.label = Some(l.trim().to_string());
                    }
                }
            }
        }
        self
    }

    /// The predicate a label types with, when it is not `rdf:type` (Wikidata's
    /// `wdt:P31`, for example).
    pub fn with_type_predicate(mut self, iri: &str) -> Self {
        let iri = strip_brackets(iri);
        self.type_predicate = if iri.is_empty() || iri == RDF_TYPE {
            None
        } else {
            Some(iri.to_string())
        };
        self
    }

    fn type_predicate_token(&self) -> String {
        match &self.type_predicate {
            Some(iri) => format!("<{iri}>"),
            None => "a".to_string(),
        }
    }

    /// Resolve a name to an `<iri>` token.
    fn resolve(&self, kind: NameKind, name: &Name) -> Result<String> {
        let bare = match name {
            Name::Iri(iri) => {
                check_iri(iri)?;
                return Ok(format!("<{iri}>"));
            }
            Name::Bare(n) => n,
        };
        let Some((classes, predicates)) = &self.vocabulary else {
            let iri = format!("{}{bare}", self.base);
            check_iri(&iri)?;
            return Ok(format!("<{iri}>"));
        };
        let terms = match kind {
            NameKind::Label => classes,
            NameKind::Relationship | NameKind::Property => predicates,
        };
        if terms.is_empty() {
            return Err(CypherError::new(format!(
                "this file lists no {} in its schema, so `{bare}` cannot be looked up; write the \
                 IRI instead, e.g. {}",
                kind.plural(),
                kind.example()
            )));
        }
        let want = norm(bare);
        // Exact local name, then exact label, then either ignoring case and
        // punctuation. The first pass with a hit decides.
        for pass in 0..3 {
            let hits: Vec<&Term> = terms
                .iter()
                .filter(|t| match pass {
                    0 => local_name(&t.iri) == bare.as_str(),
                    1 => t.label.as_deref() == Some(bare.as_str()),
                    _ => {
                        !want.is_empty()
                            && (norm(local_name(&t.iri)) == want
                                || t.label.as_deref().map(norm).as_deref() == Some(want.as_str()))
                    }
                })
                .collect();
            match hits.len() {
                0 => continue,
                1 => return Ok(format!("<{}>", hits[0].iri)),
                _ => {
                    let list: Vec<String> = hits
                        .iter()
                        .take(6)
                        .map(|t| format!("<{}>", t.iri))
                        .collect();
                    return Err(CypherError::new(format!(
                        "the {} `{bare}` could mean {}; write the one you mean in backticks, \
                         e.g. `{}`",
                        kind.word(),
                        list.join(" or "),
                        hits[0].iri
                    )));
                }
            }
        }
        // Nothing matched: suggest near names, else the first few the schema has.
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
        Err(CypherError::new(format!(
            "no {} named `{bare}` in this file's schema ({lead}: {}). A term the schema does not \
             list can be written as an IRI, e.g. {}",
            kind.word(),
            shown.join(", "),
            kind.example()
        )))
    }
}

const RDF_TYPE: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#type";

/// Where a name appears, which decides what it can resolve to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NameKind {
    Label,
    Relationship,
    Property,
}

impl NameKind {
    fn word(self) -> &'static str {
        match self {
            NameKind::Label => "label",
            NameKind::Relationship => "relationship type",
            NameKind::Property => "property",
        }
    }
    fn plural(self) -> &'static str {
        match self {
            NameKind::Label => "classes",
            NameKind::Relationship | NameKind::Property => "predicates",
        }
    }
    fn plural_cap(self) -> &'static str {
        match self {
            NameKind::Label => "its classes",
            NameKind::Relationship | NameKind::Property => "its predicates",
        }
    }
    fn example(self) -> &'static str {
        match self {
            NameKind::Label => "(n:`http://xmlns.com/foaf/0.1/Person`)",
            NameKind::Relationship => "-[:`http://xmlns.com/foaf/0.1/knows`]->",
            NameKind::Property => "n.`http://xmlns.com/foaf/0.1/name`",
        }
    }
}

fn strip_brackets(s: &str) -> &str {
    let s = s.trim();
    s.strip_prefix('<')
        .and_then(|r| r.strip_suffix('>'))
        .unwrap_or(s)
}

/// The part of an IRI after its last `#`, `/` or `:`.
fn local_name(iri: &str) -> &str {
    iri.rsplit(['#', '/', ':']).next().unwrap_or(iri)
}

/// Lowercase, letters and digits only: `instance of`, `instanceOf` and
/// `instance_of` all read `instanceof`.
fn norm(s: &str) -> String {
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

/// An IRI must not carry characters SPARQL's IRIREF forbids.
fn check_iri(iri: &str) -> Result<()> {
    if iri.is_empty()
        || iri
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "<>\"{}|^`\\".contains(c))
    {
        return Err(CypherError::new(format!(
            "`{iri}` is not a usable IRI; a name with spaces or punctuation needs a schema to look \
             it up in, or the full IRI"
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

/// A name as written: a bare (or backticked) name to resolve, or an IRI.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Name {
    Bare(String),
    /// Without angle brackets.
    Iri(String),
}

impl Name {
    /// A SPARQL-variable-safe fragment for result column names (`?a_name`).
    fn var_fragment(&self) -> String {
        let raw = match self {
            Name::Bare(n) => n.as_str(),
            Name::Iri(i) => local_name(i),
        };
        let s: String = raw
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();
        if s.is_empty() {
            "p".to_string()
        } else {
            s
        }
    }
}

/// A node pattern: an optional variable and an optional single label.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Node {
    var: Option<String>,
    label: Option<Name>,
}

/// Relationship direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Dir {
    /// `(a)-[:REL]->(b)` — edge points from the left node to the right node.
    Forward,
    /// `(a)<-[:REL]-(b)` — edge points from the right node to the left node.
    Reverse,
}

/// A relationship pattern between two adjacent nodes.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Rel {
    rel_type: Name,
    dir: Dir,
    /// Variable-length (`*`) → SPARQL `REL+` (one-or-more) for the prototype.
    var_length: bool,
}

/// One `MATCH` path: a node, then zero or more `(rel, node)` steps.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Path {
    first: Node,
    steps: Vec<(Rel, Node)>,
}

/// A comparison operator in `WHERE`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CmpOp {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

impl CmpOp {
    fn sparql(self) -> &'static str {
        match self {
            CmpOp::Eq => "=",
            CmpOp::Ne => "!=",
            CmpOp::Lt => "<",
            CmpOp::Le => "<=",
            CmpOp::Gt => ">",
            CmpOp::Ge => ">=",
        }
    }
}

/// The left-hand side of a `WHERE` condition.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Lhs {
    /// `a.prop` — a node property.
    Prop(String, Name),
    /// `a` — node identity.
    Ident(String),
}

/// A literal value on the right-hand side of a condition.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Value {
    Number(String),
    Str(String),
    /// An explicit `<iri>` literal.
    Iri(String),
}

/// A single `WHERE` condition.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Condition {
    lhs: Lhs,
    op: CmpOp,
    value: Value,
}

/// Conditions joined by a single boolean connective (kept flat for the subset).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BoolOp {
    And,
    Or,
}

/// A `RETURN` item.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ReturnItem {
    Var(String),
    Prop(String, Name),
}

/// A fully parsed Cypher query.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CypherQuery {
    paths: Vec<Path>,
    /// `(conditions, connective)` — the connective joins all conditions; with one
    /// condition it is unused.
    where_: Vec<Condition>,
    where_op: BoolOp,
    returns: Vec<ReturnItem>,
    limit: Option<usize>,
}

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    /// An identifier or bare keyword (case-insensitive keywords handled later).
    Ident(String),
    /// A backticked name, without the backticks (` `` ` inside is one backtick).
    Quoted(String),
    /// A quoted string literal (contents, unescaped of surrounding quotes only).
    Str(String),
    /// A numeric literal (kept as text).
    Num(String),
    /// An `<iri>` literal including the angle brackets.
    Iri(String),
    /// Punctuation / multi-char operators.
    Punct(String),
}

/// Tokenize a Cypher query string. Recognizes identifiers, backticked names,
/// numbers, quoted strings, `<iri>` literals, `//` comments, and the
/// punctuation/operator set the grammar uses (including multi-char `->`, `<-`,
/// `<=`, `>=`, `<>`, `!=`).
fn tokenize(src: &str) -> Result<Vec<Tok>> {
    let chars: Vec<char> = src.chars().collect();
    let mut i = 0;
    let mut toks = Vec::new();
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        // `// comment` to the end of the line.
        if c == '/' && i + 1 < chars.len() && chars[i + 1] == '/' {
            while i < chars.len() && chars[i] != '\n' {
                i += 1;
            }
            continue;
        }
        // `<iri>` vs the `<-` / `<=` / `<>` operators: an `<` that begins an IRI
        // is followed by a non-operator char and contains a closing `>`.
        if c == '<' {
            // Try to read an IRI: `<...>` with no whitespace inside.
            if let Some(end) = find_iri_end(&chars, i) {
                let iri: String = chars[i..=end].iter().collect();
                toks.push(Tok::Iri(iri));
                i = end + 1;
                continue;
            }
            // Operators starting with `<`.
            if i + 1 < chars.len() && (chars[i + 1] == '-') {
                toks.push(Tok::Punct("<-".into()));
                i += 2;
                continue;
            }
            if i + 1 < chars.len() && (chars[i + 1] == '=') {
                toks.push(Tok::Punct("<=".into()));
                i += 2;
                continue;
            }
            if i + 1 < chars.len() && (chars[i + 1] == '>') {
                toks.push(Tok::Punct("<>".into()));
                i += 2;
                continue;
            }
            toks.push(Tok::Punct("<".into()));
            i += 1;
            continue;
        }
        if c == '-' {
            if i + 1 < chars.len() && chars[i + 1] == '>' {
                toks.push(Tok::Punct("->".into()));
                i += 2;
            } else {
                toks.push(Tok::Punct("-".into()));
                i += 1;
            }
            continue;
        }
        if c == '>' {
            if i + 1 < chars.len() && chars[i + 1] == '=' {
                toks.push(Tok::Punct(">=".into()));
                i += 2;
            } else {
                toks.push(Tok::Punct(">".into()));
                i += 1;
            }
            continue;
        }
        if c == '!' {
            if i + 1 < chars.len() && chars[i + 1] == '=' {
                toks.push(Tok::Punct("!=".into()));
                i += 2;
                continue;
            }
            return Err(CypherError::new("unexpected '!' (did you mean '!='?)"));
        }
        if c == '`' {
            let mut s = String::new();
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '`' {
                    if i + 1 < chars.len() && chars[i + 1] == '`' {
                        s.push('`');
                        i += 2;
                        continue;
                    }
                    closed = true;
                    i += 1;
                    break;
                }
                s.push(chars[i]);
                i += 1;
            }
            if !closed {
                return Err(CypherError::new("unterminated `backticked name`"));
            }
            if s.trim().is_empty() {
                return Err(CypherError::new("empty `backticked name`"));
            }
            toks.push(Tok::Quoted(s));
            continue;
        }
        if c == '"' || c == '\'' {
            let quote = c;
            let mut s = String::new();
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    // Pass through the escaped char (kept simple for the subset).
                    s.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                if chars[i] == quote {
                    closed = true;
                    i += 1;
                    break;
                }
                s.push(chars[i]);
                i += 1;
            }
            if !closed {
                return Err(CypherError::new("unterminated string literal"));
            }
            toks.push(Tok::Str(s));
            continue;
        }
        if c.is_ascii_digit() || (c == '-' && i + 1 < chars.len() && chars[i + 1].is_ascii_digit())
        {
            let start = i;
            i += 1;
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == '.') {
                i += 1;
            }
            toks.push(Tok::Num(chars[start..i].iter().collect()));
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            toks.push(Tok::Ident(chars[start..i].iter().collect()));
            continue;
        }
        if "()[]{}:,.*=;".contains(c) {
            toks.push(Tok::Punct(c.to_string()));
            i += 1;
            continue;
        }
        return Err(CypherError::new(format!("unexpected character {c:?}")));
    }
    Ok(toks)
}

/// If a `<` at index `start` begins a well-formed `<iri>` (no whitespace, a
/// closing `>`), return the index of the `>`. Else `None` (it's an operator).
fn find_iri_end(chars: &[char], start: usize) -> Option<usize> {
    let mut j = start + 1;
    // An IRI body has no spaces and is not empty; `<-`/`<=`/`<>` are operators.
    if j >= chars.len() {
        return None;
    }
    if chars[j] == '-' || chars[j] == '=' || chars[j] == '>' {
        return None;
    }
    while j < chars.len() {
        match chars[j] {
            '>' => return Some(j),
            c if c.is_whitespace() => return None,
            _ => j += 1,
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    fn new(toks: Vec<Tok>) -> Self {
        Parser { toks, pos: 0 }
    }

    fn peek(&self) -> Option<&Tok> {
        self.toks.get(self.pos)
    }

    fn next(&mut self) -> Option<Tok> {
        let t = self.toks.get(self.pos).cloned();
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    /// Consume an identifier matching `kw` case-insensitively.
    fn eat_keyword(&mut self, kw: &str) -> bool {
        if let Some(Tok::Ident(s)) = self.peek() {
            if s.eq_ignore_ascii_case(kw) {
                self.pos += 1;
                return true;
            }
        }
        false
    }

    /// True if the next token is the keyword `kw` (case-insensitive), no consume.
    fn is_keyword(&self, kw: &str) -> bool {
        matches!(self.peek(), Some(Tok::Ident(s)) if s.eq_ignore_ascii_case(kw))
    }

    fn eat_punct(&mut self, p: &str) -> bool {
        if matches!(self.peek(), Some(Tok::Punct(s)) if s == p) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect_punct(&mut self, p: &str) -> Result<()> {
        if self.eat_punct(p) {
            Ok(())
        } else {
            Err(CypherError::new(format!(
                "expected {p:?}, found {}",
                self.describe_next()
            )))
        }
    }

    fn describe_next(&self) -> String {
        describe(self.peek())
    }

    /// A variable: a plain identifier.
    fn ident(&mut self) -> Result<String> {
        match self.next() {
            Some(Tok::Ident(s)) => Ok(s),
            other => Err(CypherError::new(format!(
                "expected a name, found {}",
                describe(other.as_ref())
            ))),
        }
    }

    /// A label, relationship type or property: an identifier, a backticked
    /// name (an IRI when it holds `://` or starts with `urn:`), or an `<iri>`.
    fn name(&mut self) -> Result<Name> {
        match self.next() {
            Some(Tok::Ident(s)) => Ok(Name::Bare(s)),
            Some(Tok::Quoted(s)) => {
                let t = s.trim();
                if t.contains("://") || t.starts_with("urn:") {
                    Ok(Name::Iri(strip_brackets(t).to_string()))
                } else {
                    Ok(Name::Bare(s))
                }
            }
            Some(Tok::Iri(s)) => Ok(Name::Iri(strip_brackets(&s).to_string())),
            other => Err(CypherError::new(format!(
                "expected a name, found {}",
                describe(other.as_ref())
            ))),
        }
    }

    fn parse_query(&mut self) -> Result<CypherQuery> {
        // Reject unsupported leading clauses with a clear message.
        for unsupported in ["CREATE", "MERGE", "SET", "DELETE", "WITH"] {
            if self.is_keyword(unsupported) {
                return Err(CypherError::new(format!(
                    "{unsupported} is not supported (this is a read-only Cypher subset)"
                )));
            }
        }
        if self.is_keyword("OPTIONAL") {
            return Err(CypherError::new("OPTIONAL MATCH is not supported"));
        }
        if !self.eat_keyword("MATCH") {
            return Err(CypherError::new(format!(
                "expected MATCH, found {}",
                self.describe_next()
            )));
        }
        let paths = self.parse_paths()?;

        let mut where_ = Vec::new();
        let mut where_op = BoolOp::And;
        if self.eat_keyword("WHERE") {
            let (conds, op) = self.parse_where()?;
            where_ = conds;
            where_op = op;
        }

        if !self.eat_keyword("RETURN") {
            return Err(CypherError::new(format!(
                "expected RETURN, found {}",
                self.describe_next()
            )));
        }
        let returns = self.parse_return()?;

        let mut limit = None;
        if self.eat_keyword("LIMIT") {
            match self.next() {
                Some(Tok::Num(n)) => {
                    let n: usize = n
                        .parse()
                        .map_err(|_| CypherError::new(format!("invalid LIMIT value {n:?}")))?;
                    limit = Some(n);
                }
                other => {
                    return Err(CypherError::new(format!(
                        "expected a number after LIMIT, found {}",
                        describe(other.as_ref())
                    )))
                }
            }
        }
        // One trailing `;` ends a statement, as in cypher-shell.
        self.eat_punct(";");

        if let Some(t) = self.peek() {
            let hint = match t {
                Tok::Ident(s) if s.eq_ignore_ascii_case("ORDER") => {
                    " (ORDER BY is not supported yet)"
                }
                Tok::Ident(s) if s.eq_ignore_ascii_case("AS") => " (AS is not supported yet)",
                Tok::Ident(s) if s.eq_ignore_ascii_case("SKIP") => " (SKIP is not supported yet)",
                _ => "",
            };
            return Err(CypherError::new(format!(
                "unexpected trailing input: {}{hint}",
                describe(Some(t))
            )));
        }
        Ok(CypherQuery {
            paths,
            where_,
            where_op,
            returns,
            limit,
        })
    }

    fn parse_paths(&mut self) -> Result<Vec<Path>> {
        let mut paths = vec![self.parse_path()?];
        while self.eat_punct(",") {
            paths.push(self.parse_path()?);
        }
        Ok(paths)
    }

    fn parse_path(&mut self) -> Result<Path> {
        let first = self.parse_node()?;
        let mut steps = Vec::new();
        while self.at_rel_start() {
            let rel = self.parse_rel()?;
            let node = self.parse_node()?;
            steps.push((rel, node));
        }
        Ok(Path { first, steps })
    }

    /// True if the next tokens begin a relationship (`-[` or `<-[`).
    fn at_rel_start(&self) -> bool {
        matches!(self.peek(), Some(Tok::Punct(s)) if s == "-" || s == "<-")
    }

    fn parse_node(&mut self) -> Result<Node> {
        self.expect_punct("(")?;
        let mut var = None;
        let mut label = None;
        if let Some(Tok::Ident(_)) = self.peek() {
            var = Some(self.ident()?);
        }
        if self.eat_punct(":") {
            label = Some(self.name()?);
            // A second label (`:A:B`) is out of scope.
            if self.eat_punct(":") {
                return Err(CypherError::new(
                    "multiple labels per node are not supported",
                ));
            }
        }
        // Inline node properties `{...}` are out of scope.
        if matches!(self.peek(), Some(Tok::Punct(s)) if s == "{") {
            return Err(CypherError::new(
                "inline node properties {...} are not supported; use WHERE n.prop = value",
            ));
        }
        self.expect_punct(")")?;
        Ok(Node { var, label })
    }

    fn parse_rel(&mut self) -> Result<Rel> {
        // Either `-[...]->` (forward) or `<-[...]-` (reverse).
        let dir = if self.eat_punct("<-") {
            Dir::Reverse
        } else if self.eat_punct("-") {
            Dir::Forward
        } else {
            return Err(CypherError::new(format!(
                "expected a relationship, found {}",
                self.describe_next()
            )));
        };
        self.expect_punct("[")?;
        // A relationship variable (`[r:REL]`) is out of scope — only `[:REL]`.
        if let Some(Tok::Ident(_)) = self.peek() {
            return Err(CypherError::new(
                "relationship variables ([r:REL]) are not supported; use [:REL]",
            ));
        }
        self.expect_punct(":")?;
        let rel_type = self.name()?;
        let var_length = self.eat_punct("*");
        // `*N..M` bounds are out of scope; reject digits after `*` clearly.
        if var_length && matches!(self.peek(), Some(Tok::Num(_))) {
            return Err(CypherError::new(
                "bounded variable-length (*N..M) is not supported; use * (one-or-more)",
            ));
        }
        // Relationship properties `[:REL {since: 2020}]` are out of scope.
        if matches!(self.peek(), Some(Tok::Punct(s)) if s == "{") {
            return Err(CypherError::new(
                "relationship properties ([:REL {...}]) are not supported",
            ));
        }
        self.expect_punct("]")?;
        match dir {
            Dir::Forward => {
                if !self.eat_punct("->") {
                    if matches!(self.peek(), Some(Tok::Punct(s)) if s == "-") {
                        return Err(CypherError::new(
                            "undirected relationships (a)-[:REL]-(b) are not supported; \
                             give a direction: -[:REL]-> or <-[:REL]-",
                        ));
                    }
                    self.expect_punct("->")?;
                }
            }
            Dir::Reverse => self.expect_punct("-")?,
        }
        Ok(Rel {
            rel_type,
            dir,
            var_length,
        })
    }

    fn parse_where(&mut self) -> Result<(Vec<Condition>, BoolOp)> {
        let mut conds = vec![self.parse_condition()?];
        let mut op: Option<BoolOp> = None;
        loop {
            let next_op = if self.eat_keyword("AND") {
                BoolOp::And
            } else if self.eat_keyword("OR") {
                BoolOp::Or
            } else {
                break;
            };
            if let Some(prev) = op {
                if prev != next_op {
                    return Err(CypherError::new(
                        "mixing AND and OR is not supported; use one connective",
                    ));
                }
            }
            op = Some(next_op);
            conds.push(self.parse_condition()?);
        }
        Ok((conds, op.unwrap_or(BoolOp::And)))
    }

    fn parse_condition(&mut self) -> Result<Condition> {
        let var = self.ident()?;
        let lhs = if self.eat_punct(".") {
            let prop = self.name()?;
            Lhs::Prop(var, prop)
        } else {
            Lhs::Ident(var)
        };
        let op = self.parse_cmp_op()?;
        let value = self.parse_value()?;
        // Identity conditions only make sense with = / != .
        if matches!(lhs, Lhs::Ident(_)) && !matches!(op, CmpOp::Eq | CmpOp::Ne) {
            return Err(CypherError::new(
                "node identity supports only = and <> comparisons",
            ));
        }
        Ok(Condition { lhs, op, value })
    }

    fn parse_cmp_op(&mut self) -> Result<CmpOp> {
        let op = match self.peek() {
            Some(Tok::Punct(s)) => match s.as_str() {
                "=" => CmpOp::Eq,
                "<>" | "!=" => CmpOp::Ne,
                "<" => CmpOp::Lt,
                "<=" => CmpOp::Le,
                ">" => CmpOp::Gt,
                ">=" => CmpOp::Ge,
                other => {
                    return Err(CypherError::new(format!(
                        "expected a comparison operator, found {other:?}"
                    )))
                }
            },
            other => {
                let hint = match other {
                    Some(Tok::Ident(s))
                        if ["CONTAINS", "STARTS", "ENDS", "IN", "IS"]
                            .iter()
                            .any(|k| s.eq_ignore_ascii_case(k)) =>
                    {
                        format!(" ({} is not supported yet)", s.to_uppercase())
                    }
                    _ => String::new(),
                };
                return Err(CypherError::new(format!(
                    "expected a comparison operator, found {}{hint}",
                    describe(other)
                )));
            }
        };
        self.pos += 1;
        Ok(op)
    }

    fn parse_value(&mut self) -> Result<Value> {
        match self.next() {
            Some(Tok::Num(n)) => Ok(Value::Number(n)),
            Some(Tok::Str(s)) => Ok(Value::Str(s)),
            Some(Tok::Iri(iri)) => Ok(Value::Iri(iri)),
            other => Err(CypherError::new(format!(
                "expected a value (number, string, or <iri>), found {}",
                describe(other.as_ref())
            ))),
        }
    }

    fn parse_return(&mut self) -> Result<Vec<ReturnItem>> {
        if self.eat_punct("*") {
            return Err(CypherError::new(
                "RETURN * is not supported; list variables explicitly",
            ));
        }
        if self.is_keyword("DISTINCT") {
            return Err(CypherError::new("RETURN DISTINCT is not supported yet"));
        }
        let mut items = vec![self.parse_return_item()?];
        while self.eat_punct(",") {
            items.push(self.parse_return_item()?);
        }
        Ok(items)
    }

    fn parse_return_item(&mut self) -> Result<ReturnItem> {
        let var = self.ident()?;
        if matches!(self.peek(), Some(Tok::Punct(s)) if s == "(") {
            return Err(CypherError::new(format!(
                "functions such as {var}() are not supported yet; return variables or properties"
            )));
        }
        if self.eat_punct(".") {
            let prop = self.name()?;
            Ok(ReturnItem::Prop(var, prop))
        } else {
            Ok(ReturnItem::Var(var))
        }
    }
}

fn describe(t: Option<&Tok>) -> String {
    match t {
        None => "end of input".to_string(),
        Some(Tok::Ident(s)) => format!("{s:?}"),
        Some(Tok::Quoted(s)) => format!("`{s}`"),
        Some(Tok::Str(s)) => format!("string {s:?}"),
        Some(Tok::Num(s)) => format!("number {s:?}"),
        Some(Tok::Iri(s)) => format!("IRI {s}"),
        Some(Tok::Punct(s)) => format!("{s:?}"),
    }
}

// ---------------------------------------------------------------------------
// Translation: AST → SPARQL
// ---------------------------------------------------------------------------

/// Generate a fresh, deterministic variable name for anonymous nodes/properties.
struct VarGen {
    counter: usize,
}

impl VarGen {
    fn new() -> Self {
        VarGen { counter: 0 }
    }
    fn fresh(&mut self, hint: &str) -> String {
        let v = format!("__{hint}{}", self.counter);
        self.counter += 1;
        v
    }
}

/// Every variable a pattern names, in order of appearance.
fn pattern_vars(q: &CypherQuery) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |n: &Node| {
        if let Some(v) = &n.var {
            if !out.contains(v) {
                out.push(v.clone());
            }
        }
    };
    for path in &q.paths {
        push(&path.first);
        for (_, node) in &path.steps {
            push(node);
        }
    }
    out
}

/// Translate a parsed Cypher query into an equivalent SPARQL `SELECT` string.
fn translate(q: &CypherQuery, names: &CypherNames) -> Result<String> {
    // A variable used in WHERE or RETURN must come from MATCH.
    let defined = pattern_vars(q);
    let used = q
        .returns
        .iter()
        .map(|r| match r {
            ReturnItem::Var(v) | ReturnItem::Prop(v, _) => v,
        })
        .chain(q.where_.iter().map(|c| match &c.lhs {
            Lhs::Prop(v, _) | Lhs::Ident(v) => v,
        }));
    for v in used {
        if !defined.contains(v) {
            return Err(CypherError::new(format!(
                "variable `{v}` is not defined; name it in MATCH, e.g. MATCH ({v}) ..."
            )));
        }
    }

    let mut gen = VarGen::new();
    let mut triples: Vec<String> = Vec::new();
    let type_pred = names.type_predicate_token();

    // Each node's SPARQL variable (named or freshly generated for anonymous).
    let node_var = |n: &Node, gen: &mut VarGen| -> String {
        match &n.var {
            Some(v) => format!("?{v}"),
            None => format!("?{}", gen.fresh("n")),
        }
    };
    let label_triple = |node: &Node, var: &str| -> Result<Option<String>> {
        match &node.label {
            Some(label) => Ok(Some(format!(
                "{var} {type_pred} {} .",
                names.resolve(NameKind::Label, label)?
            ))),
            None => Ok(None),
        }
    };

    for path in &q.paths {
        // Build per-step, materializing each node's variable once. A named var is
        // stable across the path; anonymous nodes get a fresh var each.
        let mut prev_var = node_var(&path.first, &mut gen);
        triples.extend(label_triple(&path.first, &prev_var)?);

        for (rel, node) in &path.steps {
            let cur_var = node_var(node, &mut gen);
            triples.extend(label_triple(node, &cur_var)?);

            let pred = names.resolve(NameKind::Relationship, &rel.rel_type)?;
            let pred = if rel.var_length {
                format!("{pred}+")
            } else {
                pred
            };
            match rel.dir {
                Dir::Forward => triples.push(format!("{prev_var} {pred} {cur_var} .")),
                Dir::Reverse => triples.push(format!("{cur_var} {pred} {prev_var} .")),
            }
            prev_var = cur_var;
        }
    }

    // RETURN property items need a triple binding `?a <prop> ?a_prop`.
    let mut projection: Vec<String> = Vec::new();
    for item in &q.returns {
        let col = match item {
            ReturnItem::Var(v) => format!("?{v}"),
            ReturnItem::Prop(v, prop) => {
                let pvar = format!("?{v}_{}", prop.var_fragment());
                triples.push(format!(
                    "?{v} {} {pvar} .",
                    names.resolve(NameKind::Property, prop)?
                ));
                pvar
            }
        };
        if !projection.contains(&col) {
            projection.push(col);
        }
    }

    // WHERE → FILTER. Property comparisons need the property bound as a variable.
    let mut filters: Vec<String> = Vec::new();
    for cond in &q.where_ {
        match &cond.lhs {
            Lhs::Prop(v, prop) => {
                let pvar = format!("?__w_{v}_{}", prop.var_fragment());
                triples.push(format!(
                    "?{v} {} {pvar} .",
                    names.resolve(NameKind::Property, prop)?
                ));
                // Text compares the lexical form, so "Alice"@en matches "Alice".
                let lhs = match cond.value {
                    Value::Str(_) => format!("STR({pvar})"),
                    _ => pvar,
                };
                filters.push(format!(
                    "{lhs} {} {}",
                    cond.op.sparql(),
                    value_to_sparql(&cond.value)
                ));
            }
            Lhs::Ident(v) => {
                filters.push(format!(
                    "?{v} {} {}",
                    cond.op.sparql(),
                    value_to_sparql(&cond.value)
                ));
            }
        }
    }

    // A named node nothing else constrains (`MATCH (n) RETURN n`) would leave its
    // variable unbound: anchor it on any outgoing triple, and return each node
    // once.
    let mut distinct = false;
    for v in &defined {
        let token = format!("?{v}");
        let bound = triples
            .iter()
            .any(|t| t.split_whitespace().any(|tok| tok == token));
        if !bound {
            let p = gen.fresh("p");
            let o = gen.fresh("o");
            triples.push(format!("{token} ?{p} ?{o} ."));
            distinct = true;
        }
    }

    // The same pattern twice (two conditions on one property) is one pattern.
    let mut seen = BTreeSet::new();
    triples.retain(|t| seen.insert(t.clone()));

    let mut sparql = String::new();
    write!(
        sparql,
        "SELECT {}{} WHERE {{",
        if distinct { "DISTINCT " } else { "" },
        projection.join(" ")
    )
    .unwrap();
    for t in &triples {
        write!(sparql, " {t}").unwrap();
    }
    if !filters.is_empty() {
        let joiner = match q.where_op {
            BoolOp::And => " && ",
            BoolOp::Or => " || ",
        };
        write!(sparql, " FILTER({})", filters.join(joiner)).unwrap();
    }
    sparql.push_str(" }");
    if let Some(n) = q.limit {
        write!(sparql, " LIMIT {n}").unwrap();
    }
    Ok(sparql)
}

/// Render a value as a SPARQL term: numbers verbatim, strings quoted, IRIs as-is.
fn value_to_sparql(v: &Value) -> String {
    match v {
        Value::Number(n) => n.clone(),
        Value::Str(s) => format!(
            "\"{}\"",
            s.replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
        ),
        Value::Iri(iri) => iri.clone(),
    }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/// Translate a Cypher query string into an equivalent SPARQL `SELECT` string,
/// using `base` for the bare-name → IRI convention. Returns a clear error (never
/// a panic) if the query is outside the supported subset.
pub fn cypher_to_sparql(cypher: &str, base: &str) -> Result<String> {
    cypher_to_sparql_with(cypher, &CypherNames::with_base(base))
}

/// Translate a Cypher query string into SPARQL, resolving names with `names`
/// (a base IRI, or a vocabulary such as the file's schema).
pub fn cypher_to_sparql_with(cypher: &str, names: &CypherNames) -> Result<String> {
    let toks = tokenize(cypher)?;
    if toks.is_empty() {
        return Err(CypherError::new("empty query"));
    }
    let mut parser = Parser::new(toks);
    let query = parser.parse_query()?;
    translate(&query, names)
}

/// Translate a Cypher query to SPARQL and evaluate it against an open `.rete`.
pub fn eval_cypher(rete: &Rete, cypher: &str, base: &str) -> Result<QueryOutput> {
    let sparql = cypher_to_sparql(cypher, base)?;
    eval_query(rete, &sparql)
        .map_err(|e| CypherError::new(format!("{e} (translated to: {sparql})")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tr(cypher: &str) -> String {
        cypher_to_sparql(cypher, DEFAULT_BASE).unwrap()
    }

    #[test]
    fn translate_labeled_node_match() {
        assert_eq!(
            tr("MATCH (a:Library) RETURN a"),
            "SELECT ?a WHERE { ?a a <http://ex/Library> . }"
        );
    }

    #[test]
    fn translate_relationship() {
        assert_eq!(
            tr("MATCH (a)-[:dependsOn]->(b) RETURN a, b"),
            "SELECT ?a ?b WHERE { ?a <http://ex/dependsOn> ?b . }"
        );
    }

    #[test]
    fn translate_reverse_relationship() {
        assert_eq!(
            tr("MATCH (a)<-[:dependsOn]-(b) RETURN a, b"),
            "SELECT ?a ?b WHERE { ?b <http://ex/dependsOn> ?a . }"
        );
    }

    #[test]
    fn translate_variable_length_to_plus_path() {
        assert_eq!(
            tr("MATCH (a)-[:dependsOn*]->(b) RETURN a, b"),
            "SELECT ?a ?b WHERE { ?a <http://ex/dependsOn>+ ?b . }"
        );
    }

    #[test]
    fn translate_where_filter() {
        assert_eq!(
            tr("MATCH (a:Person) WHERE a.age > 30 RETURN a"),
            "SELECT ?a WHERE { ?a a <http://ex/Person> . ?a <http://ex/age> ?__w_a_age . \
             FILTER(?__w_a_age > 30) }"
        );
    }

    #[test]
    fn translate_identity_filter() {
        assert_eq!(
            tr("MATCH (a)-[:knows]->(b) WHERE a = <http://ex/Alice> RETURN b"),
            "SELECT ?b WHERE { ?a <http://ex/knows> ?b . FILTER(?a = <http://ex/Alice>) }"
        );
    }

    #[test]
    fn translate_string_property_filter_compares_the_lexical_form() {
        assert_eq!(
            tr(r#"MATCH (a) WHERE a.name = "Alice" RETURN a"#),
            "SELECT ?a WHERE { ?a <http://ex/name> ?__w_a_name . \
             FILTER(STR(?__w_a_name) = \"Alice\") }"
        );
    }

    #[test]
    fn translate_return_property_and_limit() {
        assert_eq!(
            tr("MATCH (a:Person) RETURN a, a.name LIMIT 5"),
            "SELECT ?a ?a_name WHERE { ?a a <http://ex/Person> . ?a <http://ex/name> ?a_name . } \
             LIMIT 5"
        );
    }

    #[test]
    fn translate_and_conditions_share_one_pattern() {
        assert_eq!(
            tr("MATCH (a) WHERE a.age > 18 AND a.age < 65 RETURN a"),
            "SELECT ?a WHERE { ?a <http://ex/age> ?__w_a_age . \
             FILTER(?__w_a_age > 18 && ?__w_a_age < 65) }"
        );
    }

    #[test]
    fn translate_multiple_patterns() {
        assert_eq!(
            tr("MATCH (a)-[:knows]->(b), (b)-[:knows]->(c) RETURN a, c"),
            "SELECT ?a ?c WHERE { ?a <http://ex/knows> ?b . ?b <http://ex/knows> ?c . }"
        );
    }

    #[test]
    fn custom_base_iri() {
        assert_eq!(
            cypher_to_sparql("MATCH (a:Library) RETURN a", "http://my/").unwrap(),
            "SELECT ?a WHERE { ?a a <http://my/Library> . }"
        );
    }

    #[test]
    fn bare_node_is_anchored_and_distinct() {
        // `MATCH (n) RETURN n` used to leave ?n unbound: one empty row.
        assert_eq!(
            tr("MATCH (n) RETURN n LIMIT 25"),
            "SELECT DISTINCT ?n WHERE { ?n ?__p0 ?__o1 . } LIMIT 25"
        );
        assert_eq!(
            tr("MATCH (n) WHERE n = <http://ex/app> RETURN n"),
            "SELECT DISTINCT ?n WHERE { ?n ?__p0 ?__o1 . FILTER(?n = <http://ex/app>) }"
        );
    }

    #[test]
    fn comments_and_a_trailing_semicolon() {
        assert_eq!(
            tr("// every library\nMATCH (a:Library) RETURN a;"),
            "SELECT ?a WHERE { ?a a <http://ex/Library> . }"
        );
    }

    #[test]
    fn iri_names_in_backticks_or_brackets() {
        assert_eq!(
            tr("MATCH (p:`http://xmlns.com/foaf/0.1/Person`)-[:<http://xmlns.com/foaf/0.1/knows>]->(q) \
                RETURN p.`http://xmlns.com/foaf/0.1/name`"),
            "SELECT ?p_name WHERE { ?p a <http://xmlns.com/foaf/0.1/Person> . \
             ?p <http://xmlns.com/foaf/0.1/knows> ?q . ?p <http://xmlns.com/foaf/0.1/name> ?p_name . }"
        );
    }

    // --- vocabulary lookup ------------------------------------------------

    fn vocab() -> CypherNames {
        CypherNames::from_vocabulary(
            [
                "<http://xmlns.com/foaf/0.1/Person>",
                "http://schema.org/Organization",
                "http://www.wikidata.org/entity/Q5",
            ],
            [
                "http://xmlns.com/foaf/0.1/name",
                "http://xmlns.com/foaf/0.1/knows",
                "http://schema.org/name",
                "http://www.wikidata.org/prop/direct/P106",
                "http://www.wikidata.org/prop/direct/P31",
            ],
        )
        .with_labels([
            ("http://www.wikidata.org/entity/Q5", "human"),
            ("http://www.wikidata.org/prop/direct/P106", "occupation"),
            ("http://www.wikidata.org/prop/direct/P31", "instance of"),
        ])
    }

    #[test]
    fn vocabulary_resolves_local_names_and_labels() {
        let names = vocab();
        assert_eq!(
            cypher_to_sparql_with("MATCH (p:Person)-[:knows]->(q) RETURN q", &names).unwrap(),
            "SELECT ?q WHERE { ?p a <http://xmlns.com/foaf/0.1/Person> . \
             ?p <http://xmlns.com/foaf/0.1/knows> ?q . }"
        );
        // Case and punctuation do not matter once the exact passes miss.
        assert_eq!(
            cypher_to_sparql_with("MATCH (o:organization) RETURN o", &names).unwrap(),
            "SELECT ?o WHERE { ?o a <http://schema.org/Organization> . }"
        );
        // Labels name opaque IRIs; a label with a space needs backticks.
        let wd = names
            .clone()
            .with_type_predicate("<http://www.wikidata.org/prop/direct/P31>");
        assert_eq!(
            cypher_to_sparql_with("MATCH (h:human)-[:occupation]->(o) RETURN h, o", &wd).unwrap(),
            "SELECT ?h ?o WHERE { ?h <http://www.wikidata.org/prop/direct/P31> \
             <http://www.wikidata.org/entity/Q5> . ?h <http://www.wikidata.org/prop/direct/P106> ?o . }"
        );
        assert_eq!(
            cypher_to_sparql_with("MATCH (h)-[:`instance of`]->(c) RETURN c", &wd).unwrap(),
            "SELECT ?c WHERE { ?h <http://www.wikidata.org/prop/direct/P31> ?c . }"
        );
        assert_eq!(
            cypher_to_sparql_with("MATCH (h)-[:instanceOf]->(c) RETURN c", &wd).unwrap(),
            "SELECT ?c WHERE { ?h <http://www.wikidata.org/prop/direct/P31> ?c . }"
        );
    }

    #[test]
    fn vocabulary_reports_ambiguous_and_unknown_names() {
        let names = vocab();
        let err = cypher_to_sparql_with("MATCH (p) WHERE p.name = 'x' RETURN p", &names)
            .unwrap_err()
            .to_string();
        assert!(err.contains("could mean"), "{err}");
        assert!(err.contains("<http://schema.org/name>"), "{err}");
        assert!(err.contains("<http://xmlns.com/foaf/0.1/name>"), "{err}");

        let err = cypher_to_sparql_with("MATCH (p:Persn) RETURN p", &names)
            .unwrap_err()
            .to_string();
        assert!(err.contains("no label named `Persn`"), "{err}");
        assert!(err.contains("Person"), "{err}");

        // A backticked IRI always works, listed or not.
        assert_eq!(
            cypher_to_sparql_with("MATCH (p:`http://ex/Thing`) RETURN p", &names).unwrap(),
            "SELECT ?p WHERE { ?p a <http://ex/Thing> . }"
        );
    }

    #[test]
    fn empty_vocabulary_asks_for_an_iri() {
        let names = CypherNames::from_vocabulary(Vec::<String>::new(), Vec::<String>::new());
        let err = cypher_to_sparql_with("MATCH (p:Person) RETURN p", &names)
            .unwrap_err()
            .to_string();
        assert!(err.contains("lists no classes"), "{err}");
    }

    // --- error handling: clear messages, never panics ---------------------

    #[test]
    fn rejects_writes() {
        let err = cypher_to_sparql("CREATE (a:Person) RETURN a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("CREATE"), "{err}");
    }

    #[test]
    fn rejects_relationship_variable() {
        let err = cypher_to_sparql("MATCH (a)-[r:knows]->(b) RETURN a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("relationship variable"), "{err}");
    }

    #[test]
    fn rejects_relationship_property() {
        let err = cypher_to_sparql(
            "MATCH (a)-[:knows {since: 2020}]->(b) RETURN a",
            DEFAULT_BASE,
        )
        .unwrap_err();
        assert!(err.to_string().contains("relationship properties"), "{err}");
    }

    #[test]
    fn rejects_multiple_labels() {
        let err = cypher_to_sparql("MATCH (a:Person:Admin) RETURN a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("multiple labels"), "{err}");
    }

    #[test]
    fn rejects_missing_return() {
        let err = cypher_to_sparql("MATCH (a:Person)", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("RETURN"), "{err}");
    }

    #[test]
    fn rejects_garbage() {
        let err = cypher_to_sparql("not a query at all", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("MATCH"), "{err}");
    }

    #[test]
    fn rejects_optional_match() {
        let err = cypher_to_sparql("OPTIONAL MATCH (a) RETURN a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("OPTIONAL"), "{err}");
    }

    #[test]
    fn rejects_undefined_variables_and_names_what_is_missing() {
        let err = cypher_to_sparql("MATCH (a) RETURN b", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("`b` is not defined"), "{err}");
        let err = cypher_to_sparql("MATCH (a) RETURN a ORDER BY a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("ORDER BY"), "{err}");
        let err = cypher_to_sparql("MATCH (a) RETURN count(a)", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("count()"), "{err}");
        let err = cypher_to_sparql("MATCH (a) WHERE a.name CONTAINS 'x' RETURN a", DEFAULT_BASE)
            .unwrap_err();
        assert!(err.to_string().contains("CONTAINS"), "{err}");
        let err = cypher_to_sparql("MATCH (a)-[:knows]-(b) RETURN a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("undirected"), "{err}");
        let err = cypher_to_sparql("MATCH (a:`Big Thing`) RETURN a", DEFAULT_BASE).unwrap_err();
        assert!(err.to_string().contains("not a usable IRI"), "{err}");
    }

    // --- end-to-end: translate + eval against a built graph ----------------

    fn build_deps() -> Vec<u8> {
        use crate::{
            build_pyramid_meta, write_dataset_v05 as write_dataset, DictionaryBuilder,
            GraphIndexBuilder, DEFAULT_TILE_BUDGET,
        };
        // The dependency graph from examples/deps.nt (subset sufficient for tests).
        let triples_nt: &[(&str, &str, &str)] = &[
            (
                "<http://ex/app>",
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
                "<http://ex/Application>",
            ),
            (
                "<http://ex/web>",
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
                "<http://ex/Library>",
            ),
            (
                "<http://ex/auth>",
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
                "<http://ex/Library>",
            ),
            (
                "<http://ex/logging>",
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
                "<http://ex/Library>",
            ),
            (
                "<http://ex/log4x>",
                "<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>",
                "<http://ex/Library>",
            ),
            (
                "<http://ex/log4x>",
                "<http://ex/hasVulnerability>",
                "<http://ex/CVE-2099-0001>",
            ),
            (
                "<http://ex/app>",
                "<http://ex/dependsOn>",
                "<http://ex/web>",
            ),
            (
                "<http://ex/app>",
                "<http://ex/dependsOn>",
                "<http://ex/auth>",
            ),
            (
                "<http://ex/web>",
                "<http://ex/dependsOn>",
                "<http://ex/logging>",
            ),
            (
                "<http://ex/auth>",
                "<http://ex/dependsOn>",
                "<http://ex/logging>",
            ),
            (
                "<http://ex/logging>",
                "<http://ex/dependsOn>",
                "<http://ex/log4x>",
            ),
        ];
        let mut db = DictionaryBuilder::new();
        for (s, p, o) in triples_nt {
            db.observe(s, p, o);
        }
        let dict = db.build();
        let mut def = GraphIndexBuilder::new();
        let mut encoded = Vec::new();
        for (s, p, o) in triples_nt {
            let t = dict.encode(s, p, o).unwrap();
            def.push(t);
            encoded.push(t);
        }
        let (meta, levels) = build_pyramid_meta(&dict, &encoded, DEFAULT_TILE_BUDGET);
        write_dataset(&dict, &def.build(), &[], false, &meta, levels)
    }

    fn rows(out: &QueryOutput) -> Vec<std::collections::BTreeMap<String, String>> {
        match out {
            QueryOutput::Select(_, sols) => sols
                .iter()
                .map(|b| b.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
                .collect(),
            _ => panic!("expected SELECT output"),
        }
    }

    #[test]
    fn end_to_end_labeled_match() {
        let bytes = build_deps();
        let rete = Rete::open(&bytes).unwrap();
        let out = eval_cypher(&rete, "MATCH (a:Application) RETURN a", DEFAULT_BASE).unwrap();
        let r = rows(&out);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0]["a"], "<http://ex/app>");
    }

    #[test]
    fn end_to_end_every_node_once() {
        let bytes = build_deps();
        let rete = Rete::open(&bytes).unwrap();
        let out = eval_cypher(&rete, "MATCH (n) RETURN n", DEFAULT_BASE).unwrap();
        let mut got: Vec<String> = rows(&out).into_iter().map(|m| m["n"].clone()).collect();
        got.sort();
        // Every subject, once: app, auth, log4x, logging, web.
        assert_eq!(
            got,
            vec![
                "<http://ex/app>".to_string(),
                "<http://ex/auth>".to_string(),
                "<http://ex/log4x>".to_string(),
                "<http://ex/logging>".to_string(),
                "<http://ex/web>".to_string(),
            ]
        );
        let out = eval_cypher(&rete, "MATCH (n) RETURN n LIMIT 2", DEFAULT_BASE).unwrap();
        assert_eq!(rows(&out).len(), 2);
    }

    #[test]
    fn end_to_end_variable_length_path() {
        let bytes = build_deps();
        let rete = Rete::open(&bytes).unwrap();
        // What transitively depends on log4x? (reverse-style: a -[:dependsOn*]-> log4x)
        let out = eval_cypher(
            &rete,
            "MATCH (a)-[:dependsOn*]->(b) WHERE b = <http://ex/log4x> RETURN a",
            DEFAULT_BASE,
        )
        .unwrap();
        let mut got: Vec<String> = rows(&out).into_iter().map(|m| m["a"].clone()).collect();
        got.sort();
        // app → web/auth → logging → log4x : everything but log4x itself reaches it.
        assert_eq!(
            got,
            vec![
                "<http://ex/app>".to_string(),
                "<http://ex/auth>".to_string(),
                "<http://ex/logging>".to_string(),
                "<http://ex/web>".to_string(),
            ]
        );
    }

    #[test]
    fn end_to_end_direct_relationship() {
        let bytes = build_deps();
        let rete = Rete::open(&bytes).unwrap();
        let out = eval_cypher(
            &rete,
            "MATCH (a)-[:dependsOn]->(b) WHERE a = <http://ex/app> RETURN b",
            DEFAULT_BASE,
        )
        .unwrap();
        let mut got: Vec<String> = rows(&out).into_iter().map(|m| m["b"].clone()).collect();
        got.sort();
        assert_eq!(
            got,
            vec![
                "<http://ex/auth>".to_string(),
                "<http://ex/web>".to_string()
            ]
        );
    }
}
