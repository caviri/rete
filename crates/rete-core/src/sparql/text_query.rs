//! `text:query` — full-text search inside SPARQL, the way Apache Jena's
//! property function of the same IRI works.
//!
//! ```sparql
//! (?s ?score ?literal) text:query (schema:name "data AND science" 20)
//! ```
//!
//! The file's text index (`rete build --text-index`) maps a word to the sorted
//! ids of the subjects whose literals carry it. It stores no predicate, no
//! position and no frequency, so this module uses it for what it can answer
//! alone (which subjects carry which words) and **verifies** the rest: a
//! candidate subject's literal objects are read and tokenized with the same
//! [`tokenize`](crate::text_index::tokenize) the builder used, and the query is
//! matched against each literal. A match is a property of one literal, as in
//! Jena where every literal is a document; the subject matches when one of its
//! literals does.
//!
//! The pieces:
//! * [`parse`] — the query string (words, `AND`/`OR`/`NOT`, `+`/`-`, phrases,
//!   `prefix*`, parentheses) into a [`TextExpr`]; what is not supported is
//!   refused by name;
//! * [`extract`] — the lowering step that finds `text:query` triples and the
//!   `rdf:first`/`rdf:rest` lists the parser turned their arguments into;
//! * [`iter`] / [`join_bound`] — evaluation: candidates from posting lists,
//!   verification when needed, scores, ordering, limit.

use std::collections::HashMap;
use std::sync::Arc;

use spargebra::term::{NamedNodePattern, TermPattern, TriplePattern as SpTriplePattern};

use super::eval::{certain_bound, eval_plan_iter, text_index_covers, RowIter};
use super::{Plan, SparqlError};
use crate::bgp::PatternTerm;
use crate::guard;
use crate::index::{GraphIndex, Pattern};
use crate::row::{merge_rows, Ctx, Row, Val};
use crate::terms::{is_literal, literal_lexical};
use crate::text_index::{tokenize, TextIndex};

/// The property function's IRI, so Jena queries run unchanged.
pub const TEXT_QUERY_IRI: &str = "http://jena.apache.org/text#query";

const RDF_FIRST: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#first";
const RDF_REST: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#rest";
const RDF_NIL: &str = "http://www.w3.org/1999/02/22-rdf-syntax-ns#nil";
const XSD_DOUBLE: &str = "http://www.w3.org/2001/XMLSchema#double";

/// The most distinct words one `prefix*` may expand to. Each word is a posting
/// read (a range request on a remote file), so a broader prefix is refused by
/// name; it never silently covers only some of the words.
pub const MAX_PREFIX_WORDS: usize = 1024;

/// BM25's term-frequency saturation.
const K1: f64 = 1.2;

/// Candidate subjects verified per step (their tiles are warmed together).
const STEP: usize = 256;

/// The most left rows whose subjects restrict a `text:query` (more, and the
/// whole hit list is built and hash-joined instead).
const RESTRICT_MAX_ROWS: usize = 4096;

/// The deepest nesting of parentheses a query string may have.
const MAX_DEPTH: usize = 32;

/// Marks a recorded evaluation error as this feature's, so the entry points
/// raise [`SparqlError::TextQuery`] instead of a federation error.
pub(crate) const ERROR_MARK: &str = "\u{1}text:query\u{1}";

/// The accepted shapes, named in every argument error.
const FORMS: &str = "?s text:query \"q\" | ?s text:query (prop \"q\") | \
     ?s text:query (prop \"q\" limit) | ?s text:query (\"q\" limit), \
     with ?s, (?s ?score) or (?s ?score ?literal) on the left";

/// A parsed `text:query` query string.
#[derive(Debug, Clone, PartialEq)]
pub enum TextExpr {
    /// One word (already lowercased by the index's tokenizer).
    Term(String),
    /// `prefix*`: any word that starts with it.
    Prefix(String),
    /// Consecutive words, in order, within one literal.
    Phrase(Vec<String>),
    /// A group in Lucene's terms: every `must` clause matches, no `must_not`
    /// clause does, and when there is no `must` clause at least one `should`
    /// clause does. With a `must` clause, `should` clauses only add to the score.
    Bool {
        /// Clauses that must match (`+word`, the sides of `AND`).
        must: Vec<TextExpr>,
        /// Clauses of which one must match when there is no `must` clause.
        should: Vec<TextExpr>,
        /// Clauses that must not match (`-word`, `NOT word`).
        must_not: Vec<TextExpr>,
    },
}

/// One lowered `text:query` pattern.
#[derive(Debug, Clone)]
pub struct TextQuerySpec {
    /// The matched subject: a variable, or a constant IRI token to test.
    pub subject: PatternTerm,
    /// The variable bound to the score, if asked for.
    pub score: Option<String>,
    /// The variable bound to the matching literal, if asked for.
    pub literal: Option<String>,
    /// The property whose literals are searched (`<iri>`), or every predicate
    /// the index covers.
    pub prop: Option<String>,
    /// The query string as written.
    pub query: String,
    /// The query string, parsed.
    pub expr: TextExpr,
    /// The most rows to keep (the best by score), if given.
    pub limit: Option<usize>,
}

fn err(msg: impl std::fmt::Display) -> SparqlError {
    SparqlError::TextQuery(format!("text:query: {msg}"))
}

// ---------------------------------------------------------------------------
// The query string
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    LParen,
    RParen,
    And,
    Or,
    Not,
    Plus,
    Minus,
    Word(String),
    Quoted(String),
}

fn refused(c: char) -> Option<&'static str> {
    Some(match c {
        '~' => "fuzzy and proximity search (~)",
        '^' => "boosts (^)",
        ':' => "field syntax (field:word); give the property as the first argument",
        '[' | ']' | '{' | '}' => "range queries",
        '?' => "the ? wildcard",
        '\\' => "backslash escapes; quote the text instead",
        '!' | '&' | '|' => "!, && and || (write NOT, AND, OR)",
        _ => return None,
    })
}

fn lex(q: &str) -> Result<Vec<Tok>, String> {
    let mut out = Vec::new();
    let chars: Vec<char> = q.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match c {
            c if c.is_whitespace() => i += 1,
            '(' => {
                out.push(Tok::LParen);
                i += 1;
            }
            ')' => {
                out.push(Tok::RParen);
                i += 1;
            }
            '"' => {
                let Some(end) = chars[i + 1..].iter().position(|&c| c == '"') else {
                    return Err("a quote is not closed".into());
                };
                out.push(Tok::Quoted(chars[i + 1..i + 1 + end].iter().collect()));
                i += end + 2;
            }
            '+' | '-' if chars.get(i + 1).is_some_and(|n| !n.is_whitespace()) => {
                out.push(if c == '+' { Tok::Plus } else { Tok::Minus });
                i += 1;
            }
            // A lone sign between spaces separates, like any punctuation.
            '+' | '-' => i += 1,
            _ => {
                let start = i;
                while i < chars.len()
                    && !chars[i].is_whitespace()
                    && !matches!(chars[i], '(' | ')' | '"')
                {
                    i += 1;
                }
                let word: String = chars[start..i].iter().collect();
                for ch in word.chars() {
                    if let Some(what) = refused(ch) {
                        return Err(format!("{what} is not supported (in `{word}`)"));
                    }
                }
                let body = word.strip_suffix('*').unwrap_or(&word);
                if body.contains('*') || (body.is_empty() && word.ends_with('*')) {
                    return Err(format!(
                        "leading and inner wildcards are not supported (in `{word}`); \
                         only a trailing `*` is (`prefix*`)"
                    ));
                }
                out.push(match word.as_str() {
                    "AND" => Tok::And,
                    "OR" => Tok::Or,
                    "NOT" => Tok::Not,
                    _ => Tok::Word(word),
                });
            }
        }
    }
    Ok(out)
}

/// One operand of a level, with its modifiers.
struct Operand {
    node: Option<TextExpr>,
    neg: bool,
    plus: bool,
}

struct Parser {
    toks: Vec<Tok>,
    pos: usize,
}

impl Parser {
    /// A word or phrase as a node; `None` when nothing in it is indexable.
    fn leaf(word: &str, quoted: bool) -> Result<Option<TextExpr>, String> {
        if !quoted {
            if let Some(stem) = word.strip_suffix('*') {
                let ok = !stem.is_empty() && stem.chars().all(char::is_alphanumeric);
                if !ok {
                    return Err(format!(
                        "the stem of `{word}` must be one word of letters and digits"
                    ));
                }
                return Ok(Some(TextExpr::Prefix(stem.to_lowercase())));
            }
        }
        let toks: Vec<String> = tokenize(word).collect();
        Ok(match toks.len() {
            0 => None,
            1 => Some(TextExpr::Term(toks.into_iter().next().unwrap_or_default())),
            _ => Some(TextExpr::Phrase(toks)),
        })
    }

    fn level(&mut self, depth: usize) -> Result<Option<TextExpr>, String> {
        if depth > MAX_DEPTH {
            return Err(format!("parentheses nest deeper than {MAX_DEPTH}"));
        }
        // Chains of operands joined by AND; chains are joined by OR or by
        // juxtaposition (Lucene's default operator).
        let mut chains: Vec<Vec<Operand>> = Vec::new();
        let mut and_next = false;
        let mut have_operand = false;
        loop {
            let (mut neg, mut plus) = (false, false);
            // Prefix operators.
            loop {
                match self.toks.get(self.pos) {
                    Some(Tok::And) | Some(Tok::Or) if !have_operand || self.dangling() => {
                        return Err("AND / OR needs a word on each side".into())
                    }
                    Some(Tok::And) => {
                        and_next = true;
                        self.pos += 1;
                    }
                    Some(Tok::Or) => {
                        and_next = false;
                        self.pos += 1;
                    }
                    Some(Tok::Not) | Some(Tok::Minus) => {
                        if neg {
                            return Err("NOT is repeated".into());
                        }
                        neg = true;
                        self.pos += 1;
                    }
                    Some(Tok::Plus) => {
                        plus = true;
                        self.pos += 1;
                    }
                    _ => break,
                }
            }
            let node = match self.toks.get(self.pos) {
                None | Some(Tok::RParen) => {
                    if neg || plus || and_next {
                        return Err("an operator at the end of the query has no word".into());
                    }
                    break;
                }
                Some(Tok::LParen) => {
                    self.pos += 1;
                    let inner = self.level(depth + 1)?;
                    if self.toks.get(self.pos) != Some(&Tok::RParen) {
                        return Err("a parenthesis is not closed".into());
                    }
                    self.pos += 1;
                    inner
                }
                Some(Tok::Word(w)) => {
                    let w = w.clone();
                    self.pos += 1;
                    Self::leaf(&w, false)?
                }
                Some(Tok::Quoted(w)) => {
                    let w = w.clone();
                    self.pos += 1;
                    Self::leaf(w.as_str(), true)?
                }
                Some(_) => return Err("an operator is out of place".into()),
            };
            if and_next {
                if let Some(chain) = chains.last_mut() {
                    chain.push(Operand { node, neg, plus });
                } else {
                    chains.push(vec![Operand { node, neg, plus }]);
                }
            } else {
                chains.push(vec![Operand { node, neg, plus }]);
            }
            and_next = false;
            have_operand = true;
        }
        if self.pos == 0 && self.toks.is_empty() {
            return Ok(None);
        }
        build_level(chains)
    }

    /// Is the operator at `pos` followed by nothing that can be its operand?
    fn dangling(&self) -> bool {
        matches!(self.toks.get(self.pos + 1), None | Some(Tok::RParen))
    }
}

/// Fold a level's chains into one expression (see [`TextExpr::Bool`]).
fn build_level(chains: Vec<Vec<Operand>>) -> Result<Option<TextExpr>, String> {
    let (mut must, mut should, mut must_not) = (Vec::new(), Vec::new(), Vec::new());
    let mut saw_negative = false;
    for chain in chains {
        // A dropped operand (a one-letter word) leaves no clause behind.
        let live: Vec<Operand> = chain.into_iter().filter(|o| o.node.is_some()).collect();
        if live.is_empty() {
            continue;
        }
        if live.len() == 1 {
            let o = live.into_iter().next().ok_or("empty chain")?;
            let node = o.node.ok_or("empty operand")?;
            if o.neg {
                saw_negative = true;
                must_not.push(node);
            } else if o.plus {
                must.push(node);
            } else {
                should.push(node);
            }
            continue;
        }
        let (mut c_must, mut c_not) = (Vec::new(), Vec::new());
        for o in live {
            let node = o.node.ok_or("empty operand")?;
            if o.neg {
                saw_negative = true;
                c_not.push(node);
            } else {
                c_must.push(node);
            }
        }
        if c_must.is_empty() {
            return Err("NOT needs at least one word that must match".into());
        }
        should.push(collapse(c_must, Vec::new(), c_not));
    }
    if must.is_empty() && should.is_empty() {
        return if saw_negative {
            Err("a query of only NOT / - words matches nothing; add a word that must match".into())
        } else {
            Ok(None)
        };
    }
    Ok(Some(collapse(must, should, must_not)))
}

/// A one-clause group is that clause.
fn collapse(must: Vec<TextExpr>, should: Vec<TextExpr>, must_not: Vec<TextExpr>) -> TextExpr {
    if must_not.is_empty() {
        if must.len() == 1 && should.is_empty() {
            return must
                .into_iter()
                .next()
                .unwrap_or(TextExpr::Term(String::new()));
        }
        if should.len() == 1 && must.is_empty() {
            return should
                .into_iter()
                .next()
                .unwrap_or(TextExpr::Term(String::new()));
        }
    }
    TextExpr::Bool {
        must,
        should,
        must_not,
    }
}

/// Parse a `text:query` query string. An error names what is not supported.
pub fn parse(q: &str) -> Result<TextExpr, String> {
    let toks = lex(q)?;
    let mut p = Parser { toks, pos: 0 };
    let expr = p.level(0)?;
    if p.pos < p.toks.len() {
        return Err("a closing parenthesis has no opening one".into());
    }
    expr.ok_or_else(|| {
        format!(
            "the query `{q}` has no indexable word (words shorter than 2 characters are ignored)"
        )
    })
}

impl TextExpr {
    /// Is the subject-level answer from the index alone the exact answer? True
    /// for an OR of single words and prefixes: a subject carries one of them
    /// exactly when one of its literals does. Anything that relates words to
    /// one literal (AND, a phrase, NOT) needs the literals.
    fn exact_from_index(&self) -> bool {
        match self {
            TextExpr::Term(_) | TextExpr::Prefix(_) => true,
            TextExpr::Phrase(_) => false,
            TextExpr::Bool {
                must,
                should,
                must_not,
            } => {
                must.is_empty() && must_not.is_empty() && should.iter().all(Self::exact_from_index)
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Lowering
// ---------------------------------------------------------------------------

fn is_named(t: &TermPattern, iri: &str) -> bool {
    matches!(t, TermPattern::NamedNode(n) if n.as_str() == iri)
}

/// The elements of the RDF list whose head is `head`, marking its triples
/// consumed.
fn read_list(
    head: &TermPattern,
    patterns: &[SpTriplePattern],
    consumed: &mut [bool],
) -> Result<Vec<TermPattern>, String> {
    let mut items = Vec::new();
    let mut at = head.clone();
    for _ in 0..8 {
        if is_named(&at, RDF_NIL) {
            return Ok(items);
        }
        let TermPattern::BlankNode(b) = &at else {
            return Err("an argument list is malformed".into());
        };
        let find = |pred: &str| {
            patterns.iter().position(|t| {
                matches!(&t.subject, TermPattern::BlankNode(x) if x == b)
                    && matches!(&t.predicate, NamedNodePattern::NamedNode(n) if n.as_str() == pred)
            })
        };
        let (Some(f), Some(r)) = (find(RDF_FIRST), find(RDF_REST)) else {
            return Err("an argument list is malformed".into());
        };
        consumed[f] = true;
        consumed[r] = true;
        items.push(patterns[f].object.clone());
        at = patterns[r].object.clone();
    }
    Err("an argument list has more than 3 elements".into())
}

fn string_of(t: &TermPattern) -> Option<String> {
    match t {
        TermPattern::Literal(l)
            if l.datatype().as_str() == "http://www.w3.org/2001/XMLSchema#string"
                || l.language().is_some() =>
        {
            Some(l.value().to_string())
        }
        _ => None,
    }
}

fn var_of(t: &TermPattern) -> Option<String> {
    match t {
        TermPattern::Variable(v) => Some(v.as_str().to_string()),
        _ => None,
    }
}

/// The `text:query` patterns of a BGP, and the patterns left over.
pub(super) type Extracted = (Vec<TextQuerySpec>, Vec<SpTriplePattern>);

/// Find the `text:query` patterns of a BGP. `None` when there are none;
/// otherwise the specs and the BGP's remaining patterns (the ones that are not
/// `text:query` and not the argument lists' triples).
pub(super) fn extract(patterns: &[SpTriplePattern]) -> Result<Option<Extracted>, SparqlError> {
    let is_tq = |t: &SpTriplePattern| matches!(&t.predicate, NamedNodePattern::NamedNode(n) if n.as_str() == TEXT_QUERY_IRI);
    if !patterns.iter().any(is_tq) {
        return Ok(None);
    }
    let bad = |why: &str| err(format!("{why}; accepted forms: {FORMS}"));
    let mut consumed = vec![false; patterns.len()];
    let mut specs = Vec::new();
    for (i, tp) in patterns.iter().enumerate() {
        if !is_tq(tp) {
            continue;
        }
        consumed[i] = true;
        // The left side: ?s, or a list (?s ?score ?literal).
        let left: Vec<TermPattern> = match &tp.subject {
            TermPattern::BlankNode(_) => {
                read_list(&tp.subject, patterns, &mut consumed).map_err(|e| bad(&e))?
            }
            t => vec![t.clone()],
        };
        if left.is_empty() || left.len() > 3 {
            return Err(bad("the left side has 1 to 3 elements"));
        }
        let subject = match &left[0] {
            TermPattern::Variable(v) => PatternTerm::Var(v.as_str().to_string()),
            TermPattern::NamedNode(n) => PatternTerm::Const(n.to_string()),
            _ => return Err(bad("the subject must be a variable or an IRI")),
        };
        let score = match left.get(1) {
            None => None,
            Some(t) => Some(var_of(t).ok_or_else(|| bad("the score must be a variable"))?),
        };
        let literal = match left.get(2) {
            None => None,
            Some(t) => Some(var_of(t).ok_or_else(|| bad("the literal must be a variable"))?),
        };
        let mut names = vec![&score, &literal]
            .into_iter()
            .flatten()
            .cloned()
            .collect::<Vec<_>>();
        if let PatternTerm::Var(v) = &subject {
            names.push(v.clone());
        }
        let mut sorted = names.clone();
        sorted.sort();
        sorted.dedup();
        if sorted.len() != names.len() {
            return Err(bad(
                "the subject, score and literal must be different variables",
            ));
        }
        // The right side: "q", or a list.
        let args: Vec<TermPattern> = match &tp.object {
            TermPattern::BlankNode(_) => {
                read_list(&tp.object, patterns, &mut consumed).map_err(|e| bad(&e))?
            }
            t => vec![t.clone()],
        };
        let mut rest = args.as_slice();
        let mut prop = None;
        if let Some(TermPattern::NamedNode(n)) = rest.first() {
            prop = Some(n.to_string());
            rest = &rest[1..];
        }
        let (q, limit) = match rest {
            [q] => (q, None),
            [q, l] => (q, Some(l)),
            _ => return Err(bad("the right side is not one of the accepted lists")),
        };
        let query = string_of(q).ok_or_else(|| {
            bad("the query must be a string literal (a variable is not supported)")
        })?;
        let limit = match limit {
            None => None,
            Some(TermPattern::Literal(l))
                if l.datatype().as_str() == "http://www.w3.org/2001/XMLSchema#integer" =>
            {
                match l.value().parse::<usize>() {
                    Ok(n) if n > 0 => Some(n),
                    _ => return Err(bad("the limit must be a positive integer")),
                }
            }
            Some(_) => return Err(bad("the limit must be an integer literal")),
        };
        let expr = parse(&query).map_err(|e| err(format!("{e} (in \"{query}\")")))?;
        specs.push(TextQuerySpec {
            subject,
            score,
            literal,
            prop,
            query,
            expr,
            limit,
        });
    }
    let rest = patterns
        .iter()
        .zip(&consumed)
        .filter(|(_, &used)| !used)
        .map(|(t, _)| t.clone())
        .collect();
    Ok(Some((specs, rest)))
}

/// Does a spargebra triple pattern belong to the property function (the
/// `text:query` triple itself)? For the predicate lists that ignore it.
pub(super) fn is_text_query_predicate(iri: &str) -> bool {
    iri == TEXT_QUERY_IRI
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

/// A query expression with the statistics scoring needs.
enum Prep {
    Term(String, f64),
    Prefix(String, f64),
    Phrase(Vec<String>, f64),
    Bool {
        must: Vec<Prep>,
        should: Vec<Prep>,
        must_not: Vec<Prep>,
    },
}

fn sort_merge_and(a: &[u32], b: &[u32]) -> Vec<u32> {
    let (mut i, mut j) = (0, 0);
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

fn sort_merge_or(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len() + b.len());
    out.extend_from_slice(a);
    out.extend_from_slice(b);
    out.sort_unstable();
    out.dedup();
    out
}

/// BM25's idf (Lucene's form) for a word held by `df` of `n` subjects.
fn idf(df: usize, n: f64) -> f64 {
    let df = (df as f64).min(n);
    (1.0 + (n - df + 0.5) / (df + 0.5)).ln()
}

/// Term-frequency saturation, without length normalisation.
fn saturate(tf: usize) -> f64 {
    let tf = tf as f64;
    tf * (K1 + 1.0) / (tf + K1)
}

/// Candidate subjects of `expr` (a superset of the subjects with a matching
/// literal) and its [`Prep`].
fn prepare(ti: &TextIndex, expr: &TextExpr, n: f64) -> Result<(Prep, Vec<u32>), String> {
    Ok(match expr {
        TextExpr::Term(t) => {
            let posting = ti.lookup(t);
            (Prep::Term(t.clone(), idf(posting.len(), n)), posting)
        }
        TextExpr::Prefix(p) => {
            let posting = ti.prefix_limited(p, MAX_PREFIX_WORDS).ok_or_else(|| {
                format!(
                    "the prefix `{p}*` matches more than {MAX_PREFIX_WORDS} distinct words; \
                     give a longer prefix"
                )
            })?;
            (Prep::Prefix(p.clone(), idf(posting.len(), n)), posting)
        }
        TextExpr::Phrase(words) => {
            let mut cands: Option<Vec<u32>> = None;
            let mut weight = 0.0;
            for w in words {
                let posting = ti.lookup(w);
                weight += idf(posting.len(), n);
                cands = Some(match cands {
                    None => posting,
                    Some(c) => sort_merge_and(&c, &posting),
                });
            }
            (
                Prep::Phrase(words.clone(), weight),
                cands.unwrap_or_default(),
            )
        }
        TextExpr::Bool {
            must,
            should,
            must_not,
        } => {
            let mut p_must = Vec::new();
            let mut p_should = Vec::new();
            let mut cands: Option<Vec<u32>> = None;
            for m in must {
                let (p, c) = prepare(ti, m, n)?;
                p_must.push(p);
                cands = Some(match cands {
                    None => c,
                    Some(acc) => sort_merge_and(&acc, &c),
                });
            }
            let mut any: Vec<u32> = Vec::new();
            for s in should {
                let (p, c) = prepare(ti, s, n)?;
                p_should.push(p);
                if must.is_empty() {
                    any = sort_merge_or(&any, &c);
                }
            }
            // Excluded clauses only filter literals; their words are never read.
            let p_not = must_not.iter().map(unweighted).collect();
            (
                Prep::Bool {
                    must: p_must,
                    should: p_should,
                    must_not: p_not,
                },
                cands.unwrap_or(any),
            )
        }
    })
}

fn unweighted(expr: &TextExpr) -> Prep {
    match expr {
        TextExpr::Term(t) => Prep::Term(t.clone(), 0.0),
        TextExpr::Prefix(p) => Prep::Prefix(p.clone(), 0.0),
        TextExpr::Phrase(w) => Prep::Phrase(w.clone(), 0.0),
        TextExpr::Bool {
            must,
            should,
            must_not,
        } => Prep::Bool {
            must: must.iter().map(unweighted).collect(),
            should: should.iter().map(unweighted).collect(),
            must_not: must_not.iter().map(unweighted).collect(),
        },
    }
}

/// The score of one literal (its words, in order) for `p`, or `None` when the
/// literal does not match.
fn score(p: &Prep, words: &[String]) -> Option<f64> {
    match p {
        Prep::Term(t, w) => {
            let tf = words.iter().filter(|x| *x == t).count();
            (tf > 0).then(|| w * saturate(tf))
        }
        Prep::Prefix(pre, w) => {
            let tf = words.iter().filter(|x| x.starts_with(pre.as_str())).count();
            (tf > 0).then(|| w * saturate(tf))
        }
        Prep::Phrase(ph, w) => {
            let tf = if ph.is_empty() {
                0
            } else {
                words
                    .windows(ph.len())
                    .filter(|win| *win == ph.as_slice())
                    .count()
            };
            (tf > 0).then(|| w * saturate(tf))
        }
        Prep::Bool {
            must,
            should,
            must_not,
        } => {
            if must_not.iter().any(|m| score(m, words).is_some()) {
                return None;
            }
            let mut total = 0.0;
            for m in must {
                total += score(m, words)?;
            }
            let mut any = false;
            for s in should {
                if let Some(x) = score(s, words) {
                    total += x;
                    any = true;
                }
            }
            (any || !must.is_empty()).then_some(total)
        }
    }
}

/// Why this `text:query` cannot run against `index`, or the text index.
fn check<'a>(
    ctx: &'a Ctx<'a>,
    index: &GraphIndex,
    spec: &TextQuerySpec,
) -> Result<&'a TextIndex, String> {
    let rete = ctx.rete;
    if rete.has_delta() {
        return Err(
            "this is an edited view (a delta laid over the file) and the text index was built \
             with the file, so it cannot see the edits; query the file without the delta"
                .into(),
        );
    }
    if !rete.has_text_index() {
        return Err("this file has no text index; build one with `rete build --text-index`".into());
    }
    let Some(ti) = rete.text_index() else {
        return Err("the text index could not be read".into());
    };
    let scope = ti.scope();
    if let Some(p) = &spec.prop {
        if !scope.covers_predicate(p) {
            return Err(format!(
                "the text index does not cover {p} ({}); rebuild it with that property included",
                scope.describe()
            ));
        }
    }
    if !text_index_covers(ctx, index) {
        return Err(format!(
            "the pattern is evaluated in a named graph (or a union of graphs) and the text \
             index covers only the default graph ({}); rebuild with `--text-index-graphs all`",
            scope.describe()
        ));
    }
    Ok(ti)
}

/// One matching literal of one subject.
struct Hit {
    sid: u32,
    oid: u32,
    score: f64,
}

struct Run<'q> {
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    spec: &'q TextQuerySpec,
    prep: Prep,
    pred: Option<u32>,
    restricts_predicates: bool,
    covered: HashMap<u32, bool>,
    slots: (Option<usize>, Option<usize>, Option<usize>),
}

impl Run<'_> {
    /// The matching literals of `ids`, in subject order. With `?literal` every
    /// matching literal is a hit; without it each subject has its best one.
    fn verify(&mut self, ids: &[u32]) -> Vec<Hit> {
        let ctx = self.ctx;
        let dict = ctx.rete.dictionary();
        let scope = ctx.rete.text_index().map(TextIndex::scope);
        let pats: Vec<Pattern> = ids.iter().map(|&s| (Some(s), self.pred, None)).collect();
        self.index.prefetch_probe_tiles(&pats);
        let mut found: Vec<(u32, u32)> = Vec::new();
        for &sid in ids {
            if guard::check() {
                break;
            }
            for (_, p, o) in self.index.scan_iter((Some(sid), self.pred, None)) {
                if self.pred.is_none() && self.restricts_predicates {
                    let ok = *self.covered.entry(p).or_insert_with(|| {
                        match (scope, dict.predicate_term(p)) {
                            (Some(sc), Some(t)) => sc.covers_predicate(&t),
                            _ => false,
                        }
                    });
                    if !ok {
                        continue;
                    }
                }
                found.push((sid, o));
            }
        }
        found.sort_unstable();
        found.dedup();
        let nodes: Vec<u32> = found.iter().map(|&(_, o)| dict.object_node(o)).collect();
        dict.prefetch_node_terms(&nodes);
        let mut hits: Vec<Hit> = Vec::new();
        for (k, &(sid, oid)) in found.iter().enumerate() {
            if k % 256 == 0 && guard::check() {
                break;
            }
            let Some(term) = dict.object_term(oid) else {
                continue;
            };
            if !is_literal(&term) {
                continue;
            }
            let Some(text) = literal_lexical(&term) else {
                continue;
            };
            let words: Vec<String> = tokenize(&text).collect();
            if let Some(s) = score(&self.prep, &words) {
                hits.push(Hit { sid, oid, score: s });
            }
        }
        if self.spec.literal.is_none() {
            // One hit per subject: the best literal (the first on a tie).
            let mut best: Vec<Hit> = Vec::with_capacity(hits.len());
            for h in hits {
                match best.last_mut() {
                    Some(b) if b.sid == h.sid => {
                        if h.score > b.score {
                            *b = h;
                        }
                    }
                    _ => best.push(h),
                }
            }
            return best;
        }
        hits
    }

    fn row(&self, h: &Hit) -> Row {
        let dict = self.ctx.rete.dictionary();
        let mut r = self.ctx.slots.empty_row();
        if let Some(i) = self.slots.0 {
            r[i] = Some(Val::Id(i64::from(dict.subject_node(h.sid))));
        }
        if let Some(i) = self.slots.1 {
            r[i] = Some(Val::Str(Arc::from(format_score(h.score).as_str())));
        }
        if let Some(i) = self.slots.2 {
            r[i] = Some(Val::Id(i64::from(dict.object_node(h.oid))));
        }
        r
    }
}

/// A score as an `xsd:double` term token.
fn format_score(x: f64) -> String {
    let x = if x.is_finite() {
        (x * 1e6).round() / 1e6
    } else {
        0.0
    };
    format!("\"{x}\"^^<{XSD_DOUBLE}>")
}

fn fail<'q>(ctx: &Ctx, msg: &str) -> RowIter<'q> {
    ctx.rete
        .record_service_error(&format!("{ERROR_MARK}text:query: {msg}"));
    Box::new(std::iter::empty())
}

/// Evaluate one `text:query` over the active graph `index`. `restrict`: when
/// given, only these subject ids can match (the membership test of a subject
/// already bound by the other side of a join).
pub(super) fn iter<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    spec: &'q TextQuerySpec,
    restrict: Option<&[u32]>,
) -> RowIter<'q> {
    let ti = match check(ctx, index, spec) {
        Ok(ti) => ti,
        Err(e) => return fail(ctx, &e),
    };
    let dict = ctx.rete.dictionary();
    let n = f64::from(dict.shared_count()) + f64::from(dict.subject_only_count());
    let (prep, mut cands) = match prepare(ti, &spec.expr, n.max(1.0)) {
        Ok(x) => x,
        Err(e) => return fail(ctx, &e),
    };
    if guard::check() {
        return Box::new(std::iter::empty());
    }
    // A constant subject is a membership test of its own.
    let mut only: Option<Vec<u32>> = restrict.map(<[u32]>::to_vec);
    if let PatternTerm::Const(t) = &spec.subject {
        match dict.subject_id(t) {
            Some(id) => {
                only = Some(match only {
                    Some(o) => sort_merge_and(&o, &[id]),
                    None => vec![id],
                });
            }
            None => return Box::new(std::iter::empty()),
        }
    }
    if let Some(o) = &only {
        cands = sort_merge_and(&cands, o);
    }
    let pred = match &spec.prop {
        Some(p) => match dict.predicate_id(p) {
            Some(id) => Some(id),
            None => return Box::new(std::iter::empty()),
        },
        None => None,
    };
    let slot_of = |v: &Option<String>| v.as_ref().and_then(|v| ctx.slots.slot(v));
    let subject_slot = match &spec.subject {
        PatternTerm::Var(v) => ctx.slots.slot(v),
        PatternTerm::Const(_) => None,
    };
    let slots = (subject_slot, slot_of(&spec.score), slot_of(&spec.literal));
    let scope = ti.scope();
    // The index alone is exact only for what it recorded: the default graph's
    // literals, every predicate in scope, no property, no word relations.
    let exact = spec.prop.is_none()
        && spec.score.is_none()
        && spec.literal.is_none()
        && spec.expr.exact_from_index()
        && !scope.covers_named_graphs()
        && std::ptr::eq(index, ctx.rete.default_index());
    let limit = spec.limit.unwrap_or(usize::MAX);
    if exact {
        let rows = cands.into_iter().take(limit).map(move |sid| {
            let mut r = ctx.slots.empty_row();
            if let Some(i) = slots.0 {
                r[i] = Some(Val::Id(i64::from(ctx.rete.dictionary().subject_node(sid))));
            }
            r
        });
        return Box::new(rows);
    }
    let mut run = Run {
        ctx,
        index,
        spec,
        prep,
        pred,
        restricts_predicates: scope.restricts_predicates(),
        covered: HashMap::new(),
        slots,
    };
    if spec.score.is_some() {
        // Ranked: every candidate is read, the best `limit` are kept.
        let mut kept: Vec<Hit> = Vec::new();
        let trim = limit.saturating_mul(4).max(1024);
        for chunk in cands.chunks(STEP) {
            if guard::check() {
                break;
            }
            kept.extend(run.verify(chunk));
            if kept.len() > trim {
                rank(&mut kept);
                kept.truncate(limit);
            }
            if guard::rows_held(kept.len()) {
                break;
            }
        }
        rank(&mut kept);
        kept.truncate(limit);
        let rows: Vec<Row> = kept.iter().map(|h| run.row(h)).collect();
        return Box::new(rows.into_iter());
    }
    // Unranked: subject order, a chunk at a time, and no further than `limit`.
    let mut ids = cands.into_iter().peekable();
    let mut emitted = 0usize;
    let mut buf: std::vec::IntoIter<Row> = Vec::new().into_iter();
    Box::new(std::iter::from_fn(move || loop {
        if let Some(r) = buf.next() {
            emitted += 1;
            return Some(r);
        }
        if emitted >= limit || guard::check() {
            return None;
        }
        let chunk: Vec<u32> = ids.by_ref().take(STEP).collect();
        if chunk.is_empty() {
            return None;
        }
        let mut hits = run.verify(&chunk);
        hits.truncate(limit - emitted);
        let rows: Vec<Row> = hits.iter().map(|h| run.row(h)).collect();
        buf = rows.into_iter();
    }))
}

/// Best score first; ties in subject, then literal, order.
fn rank(hits: &mut [Hit]) {
    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.sid.cmp(&b.sid))
            .then(a.oid.cmp(&b.oid))
    });
}

/// `l ⋈ text:query` where `l` certainly binds the `text:query`'s subject: the
/// subjects of `l` bound the hits, so the index answers a membership test, not
/// the whole hit list. `None` when the shape does not apply.
pub(super) fn join_bound<'q>(
    ctx: &'q Ctx<'q>,
    index: &'q GraphIndex,
    nf: Option<&'q [String]>,
    l: &'q Plan,
    spec: &'q TextQuerySpec,
) -> Option<RowIter<'q>> {
    let PatternTerm::Var(sv) = &spec.subject else {
        return None;
    };
    let slot = ctx.slots.slot(sv)?;
    if !certain_bound(ctx, l, ctx.slots.len())[slot] || ctx.shard.active() {
        return None;
    }
    let mut left = eval_plan_iter(ctx, index, nf, l);
    let mut head: Vec<Row> = Vec::new();
    let exhausted = loop {
        if head.len() > RESTRICT_MAX_ROWS {
            break false;
        }
        if guard::check() {
            return Some(Box::new(std::iter::empty()));
        }
        match left.next() {
            Some(r) => head.push(r),
            None => break true,
        }
    };
    let dict = ctx.rete.dictionary();
    let restrict: Option<Vec<u32>> = exhausted.then(|| {
        let mut ids: Vec<u32> = head
            .iter()
            .filter_map(|r| match r[slot] {
                Some(Val::Id(n)) if n >= 0 => dict.node_as_subject_id(n as u32),
                _ => None,
            })
            .collect();
        ids.sort_unstable();
        ids.dedup();
        ids
    });
    let hits: Vec<Row> = guard::collect_held(iter(ctx, index, spec, restrict.as_deref()));
    let mut by_subject: HashMap<Val, Vec<usize>> = HashMap::new();
    for (i, h) in hits.iter().enumerate() {
        if let Some(v) = &h[slot] {
            by_subject.entry(v.clone()).or_default().push(i);
        }
    }
    let rows = head.into_iter().chain(left).flat_map(move |lr| {
        let found: Vec<Row> = match &lr[slot] {
            Some(v) => by_subject
                .get(v)
                .map(|ix| {
                    ix.iter()
                        .filter_map(|&i| merge_rows(&lr, &hits[i]))
                        .collect()
                })
                .unwrap_or_default(),
            None => Vec::new(),
        };
        found.into_iter()
    });
    Some(Box::new(rows))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn t(s: &str) -> TextExpr {
        TextExpr::Term(s.to_string())
    }

    #[test]
    fn words_default_to_or_and_and_binds_tighter() {
        assert_eq!(
            parse("data science").unwrap(),
            TextExpr::Bool {
                must: vec![],
                should: vec![t("data"), t("science")],
                must_not: vec![]
            }
        );
        assert_eq!(
            parse("data AND science").unwrap(),
            TextExpr::Bool {
                must: vec![t("data"), t("science")],
                should: vec![],
                must_not: vec![]
            }
        );
        // AND binds tighter than the implicit OR: `a b AND c` = a OR (b AND c).
        let TextExpr::Bool { should, .. } = parse("alpha beta AND gamma").unwrap() else {
            panic!("not a group");
        };
        assert_eq!(should.len(), 2);
    }

    #[test]
    fn phrases_prefixes_and_signs() {
        assert_eq!(
            parse("\"data science\"").unwrap(),
            TextExpr::Phrase(vec!["data".into(), "science".into()])
        );
        assert_eq!(parse("Sci*").unwrap(), TextExpr::Prefix("sci".into()));
        assert_eq!(
            parse("+data -noise").unwrap(),
            TextExpr::Bool {
                must: vec![t("data")],
                should: vec![],
                must_not: vec![t("noise")]
            }
        );
        // A hyphenated word is the phrase of its parts; a one-letter word is dropped.
        assert_eq!(
            parse("data-science").unwrap(),
            TextExpr::Phrase(vec!["data".into(), "science".into()])
        );
        assert_eq!(parse("a data").unwrap(), t("data"));
    }

    #[test]
    fn what_is_not_supported_is_refused_by_name() {
        for (q, what) in [
            ("data~", "fuzzy"),
            ("data^2", "boosts"),
            ("title:data", "field syntax"),
            ("[a TO z]", "range"),
            ("*data", "wildcards"),
            ("da*ta", "wildcards"),
            ("d?ta", "? wildcard"),
            ("NOT data", "NOT"),
            ("-data", "NOT"),
            ("a", "no indexable word"),
            ("(data", "not closed"),
            ("data)", "closing parenthesis"),
            ("\"data", "quote"),
            ("data AND", "needs a word"),
            ("AND data", "needs a word"),
        ] {
            let e = parse(q).expect_err(q);
            assert!(e.contains(what), "{q}: {e}");
        }
    }

    #[test]
    fn scoring_counts_each_matched_clause_once_per_literal() {
        let words: Vec<String> = "the data science of data"
            .split(' ')
            .map(String::from)
            .collect();
        let p = Prep::Bool {
            must: vec![Prep::Term("data".into(), 2.0)],
            should: vec![
                Prep::Term("science".into(), 1.0),
                Prep::Term("zzz".into(), 9.0),
            ],
            must_not: vec![Prep::Term("noise".into(), 0.0)],
        };
        let want = 2.0 * saturate(2) + 1.0 * saturate(1);
        assert!((score(&p, &words).unwrap() - want).abs() < 1e-12);
        let excluded: Vec<String> = vec!["data".into(), "noise".into()];
        assert!(score(&p, &excluded).is_none());
    }
}
