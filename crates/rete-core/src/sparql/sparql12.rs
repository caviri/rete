//! SPARQL 1.2 on the pinned SPARQL-star parser.
//!
//! `spargebra` 0.3 (the parser rete lowers from) reads the SPARQL-star
//! community-group syntax: `<< s p o >>` is a quoted triple, `<<( s p o )>>`
//! does not parse, and the SPARQL 1.2 functions are unknown. SPARQL 1.2 changed
//! all of that: `<<( s p o )>>` is a **triple term**, `<< s p o ~ r >>` and
//! `s p o ~ r {| … |}` are **reifiers** (sugar for `?r rdf:reifies <<( s p o )>>`),
//! and `LANGDIR`, `STRLANGDIR`, `hasLANG`, `hasLANGDIR` exist. rete stores a
//! triple term and a quoted triple as the same token (`<<s p o>>`), so the data
//! side reads and writes both spellings; this module brings the query side level
//! with it by translating the query TEXT before the pinned parser sees it.
//!
//! Which reading a query gets is the **surface**, the same choice
//! `--quoted-triple-syntax` makes for Turtle:
//!
//! - [`QuotedTripleSurface::Rdf12`] (the default). `<< s p o >>`, `~ r` and
//!   `{| … |}` are the SPARQL 1.2 reifier forms. Text that uses one is handed to
//!   `spargebra` 0.4 with the `sparql-12` grammar, which expands it to ordinary
//!   triple patterns over `rdf:reifies` and triple terms, and the result is
//!   printed back as text for the pinned parser. Text that uses none of them
//!   (the great majority) never makes the trip.
//! - [`QuotedTripleSurface::RdfStar`]. `<< s p o >>` stays a SPARQL-star quoted
//!   triple, matching a subject-position token, the way a file built with
//!   `--quoted-triple-syntax rdf-star` stores it; `{| … |}` keeps the
//!   SPARQL-star meaning too.
//!
//! A `VERSION "1.2"` in the prologue selects the first for that query and `VERSION "1.1"`
//! the second; without one the caller's surface applies. In both surfaces:
//!
//! - `<<( s p o )>>` → `<< s p o >>`: a triple-term pattern, matching the stored
//!   token. Valid SPARQL 1.1 + star queries never contain `<<(`.
//! - `LANGDIR(`, `STRLANGDIR(`, `hasLANG(` and `hasLANGDIR(` become calls to
//!   private function IRIs, which the lowering maps to built-ins.
//!
//! All of it happens outside strings, IRIs and comments.

use std::borrow::Cow;

use super::SparqlError;
use crate::ingest::QuotedTripleSurface;

/// How a base direction travels through the pinned parser, which reads a
/// language tag as `[a-z]+(-[a-z0-9]+)*` and so rejects `"x"@ar--rtl`: as the
/// private-use tag `ar-x-retedir-rtl`. [`lexical`] writes it in the query text and
/// [`dir_token`] turns it back into `ar--rtl` in the token the engine matches on.
const DIR_MARK: &str = "-x-retedir-";

/// A term token as the engine compares it: a literal that came through the
/// parser with a direction marker (`"x"@ar-x-retedir-rtl`) written `"x"@ar--rtl`.
pub fn dir_token(token: &str) -> Cow<'_, str> {
    if !token.contains(DIR_MARK) {
        return Cow::Borrowed(token);
    }
    let mut out = String::with_capacity(token.len());
    let mut rest = token;
    while let Some(i) = rest.find(DIR_MARK) {
        let head = &rest[..i];
        // A language tag: after `"@`, tag characters only up to the marker.
        let in_tag = head.rfind('@').is_some_and(|a| {
            a > 0
                && head.as_bytes()[a - 1] == b'"'
                && head[a + 1..]
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
        });
        out.push_str(head);
        out.push_str(if in_tag { "--" } else { DIR_MARK });
        rest = &rest[i + DIR_MARK.len()..];
    }
    out.push_str(rest);
    Cow::Owned(out)
}

/// The private IRIs the SPARQL 1.2 functions are spelled as for the pinned
/// parser, which reads an unknown function name as a call to an IRI.
pub(super) const FN_LANGDIR: &str = "urn:rete:sparql12:LANGDIR";
pub(super) const FN_STRLANGDIR: &str = "urn:rete:sparql12:STRLANGDIR";
pub(super) const FN_HASLANG: &str = "urn:rete:sparql12:hasLANG";
pub(super) const FN_HASLANGDIR: &str = "urn:rete:sparql12:hasLANGDIR";

/// A `VERSION "…"` declaration in the prologue (the `BASE`, `PREFIX` and
/// `VERSION` lines before the query form): the byte range of the whole
/// declaration, and of the quoted value inside it.
struct VersionDecl {
    start: usize,
    end: usize,
    value: (usize, usize),
}

fn find_version(query: &str) -> Option<VersionDecl> {
    let b = query.as_bytes();
    let mut i = 0;
    loop {
        while i < b.len() {
            if b[i].is_ascii_whitespace() {
                i += 1;
            } else if b[i] == b'#' {
                i = query[i..].find('\n').map_or(b.len(), |n| i + n);
            } else {
                break;
            }
        }
        let rest = &query[i..];
        let kw = |k: &str| {
            rest.len() > k.len()
                && rest.is_char_boundary(k.len())
                && rest[..k.len()].eq_ignore_ascii_case(k)
        };
        if kw("VERSION") {
            let mut j = i + 7;
            while j < b.len() && b[j].is_ascii_whitespace() {
                j += 1;
            }
            let q = *b.get(j).filter(|c| **c == b'"' || **c == b'\'')?;
            let close = j + 1 + query[j + 1..].find(q as char)?;
            return Some(VersionDecl {
                start: i,
                end: close + 1,
                value: (j + 1, close),
            });
        } else if kw("PREFIX") || kw("BASE") {
            let lt = rest.find('<')?;
            i += lt + rest[lt..].find('>')? + 1;
        } else {
            return None;
        }
    }
}

/// The value of a `VERSION "…"` declaration in the prologue, if the query has one.
pub(super) fn version(query: &str) -> Option<&str> {
    find_version(query).map(|d| &query[d.value.0..d.value.1])
}

/// The surface a query is read under: its own `VERSION` declaration if it has
/// a recognised one, else `default`.
pub(super) fn surface_of(query: &str, default: QuotedTripleSurface) -> QuotedTripleSurface {
    match version(query) {
        Some(v) if v.starts_with("1.2") => QuotedTripleSurface::Rdf12,
        Some(v) if v.starts_with("1.1") => QuotedTripleSurface::RdfStar,
        _ => default,
    }
}

/// Translate a SPARQL query (or update, `update`) as written into the text the
/// pinned parser reads. `query` still carries its `VERSION` declaration. See
/// the module docs.
pub(super) fn translate(
    query: &str,
    default: QuotedTripleSurface,
    update: bool,
) -> Result<Cow<'_, str>, SparqlError> {
    let surface = surface_of(query, default);
    // SPARQL 1.2's `VERSION` is advisory to the pinned parser, which rejects
    // it: drop it, wherever the prologue has it.
    let body = match find_version(query) {
        Some(d) => Cow::Owned(format!("{}{}", &query[..d.start], &query[d.end..])),
        None => Cow::Borrowed(query),
    };
    if surface == QuotedTripleSurface::Rdf12 && needs_front_end(&body) {
        let expanded = front_end(&body, update)?;
        return Ok(Cow::Owned(lexical(&expanded).into_owned()));
    }
    Ok(match body {
        Cow::Borrowed(b) => lexical(b),
        Cow::Owned(o) => Cow::Owned(lexical(&o).into_owned()),
    })
}

#[cfg(feature = "rdf12-turtle")]
/// `SELECT *` projects the variables in the order they first appear in the
/// query; the SPARQL 1.2 parser spells the projection out in its own order.
/// Put it back so the columns do not depend on which parser read the query.
fn restore_select_star(original: &str, printed: String) -> String {
    let Some(head) = printed.strip_prefix("SELECT ") else {
        return printed;
    };
    let (distinct, vars_and_rest) = ["DISTINCT ", "REDUCED "]
        .iter()
        .find_map(|k| head.strip_prefix(k).map(|r| (*k, r)))
        .unwrap_or(("", head));
    let Some(end) = vars_and_rest.find(" WHERE ") else {
        return printed;
    };
    let (list, rest) = vars_and_rest.split_at(end);
    // Only a bare variable list: an expression projection is not `SELECT *`.
    if list.contains('(') || !top_level_select_is_star(original) {
        return printed;
    }
    let order = variables_in_order(original);
    let mut vars: Vec<&str> = list.split(' ').filter(|v| !v.is_empty()).collect();
    vars.sort_by_key(|v| {
        order
            .iter()
            .position(|o| o == &v[1..])
            .unwrap_or(usize::MAX)
    });
    format!("SELECT {distinct}{}{rest}", vars.join(" "))
}

#[cfg(feature = "rdf12-turtle")]
/// Whether the first `SELECT` of `query` (outside strings, IRIs and comments)
/// is followed by `*` (after an optional `DISTINCT` / `REDUCED`).
fn top_level_select_is_star(query: &str) -> bool {
    let b = query.as_bytes();
    let mut i = 0;
    while i < b.len() {
        match skip_opaque(query, i) {
            Some(end) => i = end,
            None => {
                if b[i..].len() >= 6
                    && query.is_char_boundary(i + 6)
                    && query[i..i + 6].eq_ignore_ascii_case("SELECT")
                    && (i == 0 || !b[i - 1].is_ascii_alphanumeric())
                {
                    let rest = query[i + 6..].trim_start();
                    let rest = ["DISTINCT", "REDUCED"]
                        .iter()
                        .find_map(|k| {
                            rest.get(..k.len())
                                .filter(|h| h.eq_ignore_ascii_case(k))
                                .map(|_| rest[k.len()..].trim_start())
                        })
                        .unwrap_or(rest);
                    return rest.starts_with('*');
                }
                i += utf8_len(Some(b[i]));
            }
        }
    }
    false
}

#[cfg(feature = "rdf12-turtle")]
/// Variable names (without `?`/`$`) in order of first appearance.
fn variables_in_order(query: &str) -> Vec<String> {
    let b = query.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if let Some(end) = skip_opaque(query, i) {
            i = end;
        } else if b[i] == b'?' || b[i] == b'$' {
            let start = i + 1;
            let mut j = start;
            while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'_' || b[j] >= 0x80) {
                j += 1;
            }
            if j > start && !out.iter().any(|v| v == &query[start..j]) {
                out.push(query[start..j].to_string());
            }
            i = j.max(i + 1);
        } else {
            i += utf8_len(Some(b[i]));
        }
    }
    out
}

/// One open `<<` construct while scanning.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Open {
    /// `<<(` — a triple term.
    TripleTerm,
    /// `<<` — a quoted triple (SPARQL-star) or a reified triple (1.2).
    Quoted,
}

/// Whether `query` uses a form only the SPARQL 1.2 grammar reads: a reified
/// triple `<< … >>` (not `<<( … )>>`), an annotation `{| … |}` or a bare
/// reifier `s p o ~ r`.
fn needs_front_end(query: &str) -> bool {
    if !query.contains("<<")
        && !query.contains("{|")
        && !query.contains('~')
        && !query.contains("!!")
    {
        return false;
    }
    let b = query.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if let Some(end) = skip_opaque(query, i) {
            i = end;
            continue;
        }
        match b[i] {
            b'<' if b.get(i + 1) == Some(&b'<') => {
                if b.get(i + 2) != Some(&b'(') {
                    return true;
                }
                i += 3;
            }
            b'{' if b.get(i + 1) == Some(&b'|') => return true,
            // A reifier after an object: `s p o ~ r`.
            b'~' => return true,
            // `!!?x`: SPARQL 1.2 allows a negation of a negation.
            b'!' if b.get(i + 1) == Some(&b'!') => return true,
            _ => i += utf8_len(Some(b[i])),
        }
    }
    false
}

/// Expand SPARQL 1.2 reifier and annotation syntax to plain triple patterns
/// over `rdf:reifies` and triple terms, by reading the text with the SPARQL 1.2
/// grammar and printing it back.
#[cfg(feature = "rdf12-turtle")]
fn front_end(text: &str, update: bool) -> Result<String, SparqlError> {
    let parser = spargebra12::SparqlParser::new();
    if update {
        let mut u = parser
            .parse_update(text)
            .map_err(|e| SparqlError::Parse(e.to_string()))?;
        protect::update(&mut u);
        Ok(rename_template_blank_nodes(u.to_string()))
    } else {
        let mut q = parser
            .parse_query(text)
            .map_err(|e| SparqlError::Parse(e.to_string()))?;
        protect::query(&mut q);
        Ok(rename_template_blank_nodes(restore_select_star(
            text,
            q.to_string(),
        )))
    }
}

/// `spargebra` prints `Subtract(a, Subtract(b, c))` as `a - b - c`: an
/// `Expression` writes `+ - * /` with no parentheses of its own. The text this
/// front end hands on is read again, so every arithmetic operand that is itself
/// arithmetic is wrapped in a one-argument `COALESCE`, which prints as
/// `COALESCE(b - c)` and means `b - c`; the lowering unwraps it. Without this,
/// `10 - (3 - 2)` came back as `10 - 3 - 2` and `(1 + 2) * 3` as `1 + 2 * 3`.
#[cfg(feature = "rdf12-turtle")]
mod protect {
    use spargebra12::algebra::{AggregateExpression, Expression, GraphPattern, OrderExpression};
    use spargebra12::{GraphUpdateOperation, Query, Update};

    fn is_arith(e: &Expression) -> bool {
        matches!(
            e,
            Expression::Add(..)
                | Expression::Subtract(..)
                | Expression::Multiply(..)
                | Expression::Divide(..)
        )
    }

    fn operand(e: &mut Expression) {
        expr(e);
        if is_arith(e) {
            let inner = std::mem::replace(e, Expression::Coalesce(Vec::new()));
            *e = Expression::Coalesce(vec![inner]);
        }
    }

    fn expr(e: &mut Expression) {
        match e {
            Expression::Add(a, b)
            | Expression::Subtract(a, b)
            | Expression::Multiply(a, b)
            | Expression::Divide(a, b) => {
                operand(a);
                operand(b);
            }
            Expression::UnaryPlus(a) | Expression::UnaryMinus(a) => operand(a),
            Expression::Or(a, b)
            | Expression::And(a, b)
            | Expression::Equal(a, b)
            | Expression::SameTerm(a, b)
            | Expression::Greater(a, b)
            | Expression::GreaterOrEqual(a, b)
            | Expression::Less(a, b)
            | Expression::LessOrEqual(a, b) => {
                expr(a);
                expr(b);
            }
            Expression::In(a, list) => {
                expr(a);
                list.iter_mut().for_each(expr);
            }
            Expression::Not(a) => expr(a),
            Expression::Exists(p) => pattern(p),
            Expression::If(a, b, c) => {
                expr(a);
                expr(b);
                expr(c);
            }
            Expression::Coalesce(v) | Expression::FunctionCall(_, v) => v.iter_mut().for_each(expr),
            _ => {}
        }
    }

    fn pattern(p: &mut GraphPattern) {
        match p {
            GraphPattern::Join { left, right }
            | GraphPattern::Union { left, right }
            | GraphPattern::Minus { left, right } => {
                pattern(left);
                pattern(right);
            }
            GraphPattern::LeftJoin {
                left,
                right,
                expression,
            } => {
                pattern(left);
                pattern(right);
                if let Some(e) = expression {
                    expr(e);
                }
            }
            GraphPattern::Filter { expr: e, inner } => {
                expr(e);
                pattern(inner);
            }
            GraphPattern::Extend {
                inner, expression, ..
            } => {
                expr(expression);
                pattern(inner);
            }
            GraphPattern::OrderBy { inner, expression } => {
                for o in expression.iter_mut() {
                    match o {
                        OrderExpression::Asc(e) | OrderExpression::Desc(e) => expr(e),
                    }
                }
                pattern(inner);
            }
            GraphPattern::Group {
                inner, aggregates, ..
            } => {
                for (_, a) in aggregates.iter_mut() {
                    if let AggregateExpression::FunctionCall { expr: e, .. } = a {
                        expr(e);
                    }
                }
                pattern(inner);
            }
            GraphPattern::Graph { inner, .. }
            | GraphPattern::Project { inner, .. }
            | GraphPattern::Distinct { inner }
            | GraphPattern::Reduced { inner }
            | GraphPattern::Slice { inner, .. }
            | GraphPattern::Service { inner, .. } => pattern(inner),
            _ => {}
        }
    }

    pub(super) fn query(q: &mut Query) {
        match q {
            Query::Select { pattern: p, .. }
            | Query::Construct { pattern: p, .. }
            | Query::Describe { pattern: p, .. }
            | Query::Ask { pattern: p, .. } => pattern(p),
        }
    }

    pub(super) fn update(u: &mut Update) {
        for op in u.operations.iter_mut() {
            if let GraphUpdateOperation::DeleteInsert { pattern: p, .. } = op {
                pattern(p);
            }
        }
    }
}

/// `CONSTRUCT WHERE { << :a :b :c >> :q ?v }` expands to a template and a
/// pattern that share the reifier's blank node, and so does `INSERT { << … ~ _:r >> … }
/// WHERE { << … ~ _:r >> … }`. The pinned parser refuses that (a blank node label
/// belongs to one place), and they are two things: the pattern's is a variable, the
/// template's a fresh node per solution. Rename the labels inside every
/// `CONSTRUCT { }`, `INSERT { }` and `DELETE { }` template (`INSERT DATA` has no
/// pattern to share with).
#[cfg(feature = "rdf12-turtle")]
fn rename_template_blank_nodes(printed: String) -> String {
    let b = printed.as_bytes();
    let mut out = String::with_capacity(printed.len() + 16);
    let mut i = 0;
    while i < b.len() {
        if let Some(end) = skip_opaque(&printed, i) {
            out.push_str(&printed[i..end]);
            i = end;
            continue;
        }
        let word_start =
            b[i].is_ascii_alphabetic() && (i == 0 || !b[i - 1].is_ascii_alphanumeric());
        if word_start {
            let mut j = i;
            while j < b.len() && b[j].is_ascii_alphabetic() {
                j += 1;
            }
            let word = &printed[i..j];
            let mut k = j;
            while k < b.len() && b[k].is_ascii_whitespace() {
                k += 1;
            }
            let template = ["CONSTRUCT", "INSERT", "DELETE"]
                .iter()
                .any(|w| word.eq_ignore_ascii_case(w))
                && b.get(k) == Some(&b'{');
            if template {
                // The matching brace.
                let (mut depth, mut m) = (0usize, k);
                while m < b.len() {
                    if let Some(end) = skip_opaque(&printed, m) {
                        m = end;
                        continue;
                    }
                    match b[m] {
                        b'{' => depth += 1,
                        b'}' => {
                            depth -= 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        _ => {}
                    }
                    m += 1;
                }
                let tpl = &printed[k..m.min(b.len())];
                out.push_str(&printed[i..k]);
                out.push_str(&rename_labels(tpl));
                i = m.min(b.len());
                continue;
            }
            out.push_str(word);
            i = j;
            continue;
        }
        let n = utf8_len(Some(b[i]));
        out.push_str(&printed[i..(i + n).min(b.len())]);
        i += n;
    }
    out
}

/// `_:x` → `_:tx` outside strings, IRIs and comments.
#[cfg(feature = "rdf12-turtle")]
fn rename_labels(tpl: &str) -> String {
    let tb = tpl.as_bytes();
    let mut template = String::with_capacity(tpl.len() + 8);
    let mut k = 0;
    while k < tb.len() {
        if let Some(end) = skip_opaque(tpl, k) {
            template.push_str(&tpl[k..end]);
            k = end;
        } else if tb[k] == b'_' && tb.get(k + 1) == Some(&b':') {
            template.push_str("_:t");
            k += 2;
        } else {
            let n = utf8_len(Some(tb[k]));
            template.push_str(&tpl[k..(k + n).min(tb.len())]);
            k += n;
        }
    }
    template
}

#[cfg(not(feature = "rdf12-turtle"))]
fn front_end(_text: &str, _update: bool) -> Result<String, SparqlError> {
    Err(SparqlError::Unsupported(
        "SPARQL 1.2 reifiers (`<< s p o >>`, `~ r`, `{| … |}`) need the `rdf12-turtle` \
         feature, which this build lacks; write `?r rdf:reifies <<( s p o )>>`",
    ))
}

/// Query text the engine itself produced from a parsed algebra (a SERVICE block,
/// a chunk, the WHERE of an update), with every quoted triple `<< s p o >>`
/// respelled as the triple term `<<( s p o )>>`.
///
/// Inside the engine `<< s p o >>` is a quoted-triple token, but as text it is
/// a SPARQL 1.2 reified triple under the default surface, so text that is read
/// again must not carry it: `<<( … )>>` reads the same under both surfaces.
/// A remote SPARQL 1.2 endpoint reads it right too.
pub fn spell_triple_terms(text: &str) -> Cow<'_, str> {
    if !text.contains("<<") {
        return Cow::Borrowed(text);
    }
    let b = text.as_bytes();
    let mut out = String::with_capacity(text.len() + 16);
    let mut open = 0usize;
    let mut i = 0;
    while i < b.len() {
        if let Some(end) = skip_opaque(text, i) {
            out.push_str(&text[i..end]);
            i = end;
            continue;
        }
        match b[i] {
            b'<' if b.get(i + 1) == Some(&b'<') && b.get(i + 2) != Some(&b'(') => {
                open += 1;
                out.push_str("<<(");
                i += 2;
            }
            b'>' if open > 0 && b.get(i + 1) == Some(&b'>') => {
                open -= 1;
                out.push_str(")>>");
                i += 2;
            }
            _ => {
                let n = utf8_len(Some(b[i]));
                out.push_str(&text[i..(i + n).min(b.len())]);
                i += n;
            }
        }
    }
    Cow::Owned(out)
}

/// The lexical pass both surfaces share: triple terms and the 1.2 functions.
/// Borrowed when there is nothing to rewrite.
fn lexical(query: &str) -> Cow<'_, str> {
    if !query.contains("<<(")
        && !has_function_candidate(query)
        && !query.contains("--ltr")
        && !query.contains("--rtl")
        && !query.contains("!!")
    {
        return Cow::Borrowed(query);
    }
    let b = query.as_bytes();
    let mut out = String::with_capacity(query.len() + 32);
    let mut stack: Vec<Open> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if let Some(end) = skip_opaque(query, i) {
            out.push_str(&query[i..end]);
            i = end;
            // A string followed by `@lang--dir`: the tag the pinned parser reads.
            if matches!(b[i - 1], b'"' | b'\'') && b.get(i) == Some(&b'@') {
                let tag_end = (i + 1..b.len())
                    .find(|&k| !(b[k].is_ascii_alphanumeric() || b[k] == b'-'))
                    .unwrap_or(b.len());
                let tag = &query[i..tag_end];
                match tag.split_once("--") {
                    Some((lang, dir)) if dir == "ltr" || dir == "rtl" => {
                        out.push_str(lang);
                        out.push_str(DIR_MARK);
                        out.push_str(dir);
                        i = tag_end;
                    }
                    _ => {}
                }
            }
            continue;
        }
        match b[i] {
            b'<' if b.get(i + 1) == Some(&b'<') => {
                if b.get(i + 2) == Some(&b'(') {
                    stack.push(Open::TripleTerm);
                    out.push_str("<<");
                    i += 3;
                } else {
                    stack.push(Open::Quoted);
                    out.push_str("<<");
                    i += 2;
                }
            }
            b')' if b.get(i + 1) == Some(&b'>')
                && b.get(i + 2) == Some(&b'>')
                && stack.last() == Some(&Open::TripleTerm) =>
            {
                stack.pop();
                out.push_str(">>");
                i += 3;
            }
            b'>' if b.get(i + 1) == Some(&b'>') && stack.last() == Some(&Open::Quoted) => {
                stack.pop();
                out.push_str(">>");
                i += 2;
            }
            // `!!?x`: the pinned grammar takes one `!` before a primary
            // expression, so each further `!` wraps the rest in parentheses.
            b'!' if b.get(i + 1) == Some(&b'!') => {
                let mut bangs = 0;
                while b.get(i + bangs) == Some(&b'!') && b.get(i + bangs + 1) != Some(&b'=') {
                    bangs += 1;
                }
                let end = primary_end(query, i + bangs);
                if bangs < 2 || end == i + bangs {
                    out.push('!');
                    i += 1;
                } else {
                    let inner = lexical(&query[i + bangs..end]);
                    for _ in 0..bangs {
                        out.push_str("!(");
                    }
                    out.push_str(&inner);
                    for _ in 0..bangs {
                        out.push(')');
                    }
                    i = end;
                }
            }
            c if c.is_ascii_alphabetic() => {
                // A whole word, so a name like `FOOLANGDIR` is not split.
                let start = i;
                let continues =
                    start > 0 && matches!(b[start - 1], b':' | b'?' | b'$' | b'_' | b'-' | b'@');
                while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                    i += 1;
                }
                let word = &query[start..i];
                let call = query[i..].trim_start().starts_with('(');
                match (!continues && call).then(|| function_iri(word)).flatten() {
                    Some(iri) => {
                        out.push('<');
                        out.push_str(iri);
                        out.push('>');
                    }
                    None => out.push_str(word),
                }
            }
            _ => {
                let n = utf8_len(Some(b[i]));
                out.push_str(&query[i..(i + n).min(b.len())]);
                i += n;
            }
        }
    }
    Cow::Owned(out)
}

/// The end of the primary expression starting at `start` (after any spaces):
/// a variable, a parenthesised expression, a string, an IRI, or a name or
/// number with an optional argument list. `start` itself when there is none.
fn primary_end(query: &str, start: usize) -> usize {
    let b = query.as_bytes();
    let mut i = start;
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    let balanced = |from: usize| -> usize {
        // `b[from]` is `(`: the index after its `)`.
        let (mut depth, mut k) = (0usize, from);
        while k < b.len() {
            if let Some(end) = skip_opaque(query, k) {
                k = end;
                continue;
            }
            match b[k] {
                b'(' => depth += 1,
                b')' => {
                    depth -= 1;
                    if depth == 0 {
                        return k + 1;
                    }
                }
                _ => {}
            }
            k += 1;
        }
        b.len()
    };
    match b.get(i) {
        Some(b'(') => balanced(i),
        Some(b'"' | b'\'') | Some(b'<') => skip_opaque(query, i).unwrap_or(start),
        Some(c)
            if c.is_ascii_alphanumeric()
                || matches!(c, b'?' | b'$' | b'_' | b':' | b'.' | b'+' | b'-') =>
        {
            let mut k = i + 1;
            while k < b.len()
                && (b[k].is_ascii_alphanumeric()
                    || matches!(b[k], b'_' | b':' | b'-' | b'.' | b'?'))
            {
                k += 1;
            }
            // A function call: the name, then its arguments.
            let mut j = k;
            while j < b.len() && b[j] == b' ' {
                j += 1;
            }
            if b.get(j) == Some(&b'(') {
                balanced(j)
            } else {
                k
            }
        }
        _ => start,
    }
}

/// Whether `query` might call one of the SPARQL 1.2 functions (a cheap
/// case-insensitive test that lets the common query skip the scan).
fn has_function_candidate(query: &str) -> bool {
    let up = query.to_ascii_uppercase();
    up.contains("LANGDIR") || up.contains("HASLANG")
}

fn function_iri(word: &str) -> Option<&'static str> {
    [
        ("LANGDIR", FN_LANGDIR),
        ("STRLANGDIR", FN_STRLANGDIR),
        ("HASLANG", FN_HASLANG),
        ("HASLANGDIR", FN_HASLANGDIR),
    ]
    .iter()
    .find(|(name, _)| word.eq_ignore_ascii_case(name))
    .map(|(_, iri)| *iri)
}

/// If a comment, string literal, IRI reference or local-name escape starts at
/// `i`, the end (exclusive) of it; `None` otherwise.
fn skip_opaque(query: &str, i: usize) -> Option<usize> {
    let b = query.as_bytes();
    match b[i] {
        b'#' => Some(query[i..].find('\n').map_or(b.len(), |n| i + n)),
        b'"' | b'\'' => Some(string_end(b, i)),
        // A local-name escape (`ex:a\~b`): the escaped char is literal.
        b'\\' => Some((i + 1 + utf8_len(b.get(i + 1).copied())).min(b.len())),
        // An IRI, but not `<<` or the `<` operator.
        b'<' if b.get(i + 1) != Some(&b'<') => {
            let end = iri_end(b, i);
            (end > i + 1).then_some(end)
        }
        _ => None,
    }
}

/// The byte length of the UTF-8 sequence led by `lead` (1 for ASCII).
fn utf8_len(lead: Option<u8>) -> usize {
    match lead {
        Some(c) if c >= 0xF0 => 4,
        Some(c) if c >= 0xE0 => 3,
        Some(c) if c >= 0xC0 => 2,
        _ => 1,
    }
}

/// The end (exclusive) of the string literal opening at `start` (`"`, `'`, or a
/// triple-quoted long form), honoring `\` escapes. An unterminated string runs
/// to the end; the parser reports it.
fn string_end(b: &[u8], start: usize) -> usize {
    let q = b[start];
    let long = b.get(start + 1) == Some(&q) && b.get(start + 2) == Some(&q);
    let mut i = start + if long { 3 } else { 1 };
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            c if c == q => {
                if !long {
                    return i + 1;
                }
                if b.get(i + 1) == Some(&q) && b.get(i + 2) == Some(&q) {
                    return i + 3;
                }
                i += 1;
            }
            b'\n' | b'\r' if !long => return i,
            _ => i += 1,
        }
    }
    b.len()
}

/// The end (exclusive) of an IRI reference opening at `start` (`<…>`), or
/// `start + 1` when the `<` opens no IRI (the less-than operator).
fn iri_end(b: &[u8], start: usize) -> usize {
    let mut i = start + 1;
    while i < b.len() {
        match b[i] {
            b'>' => return i + 1,
            b'<' | b'"' | b'{' | b'}' | b'|' | b'^' | b'`' | b'\\' => return start + 1,
            c if c <= b' ' => return start + 1,
            _ => i += 1,
        }
    }
    start + 1
}

#[cfg(test)]
mod tests {
    use super::*;
    use QuotedTripleSurface::{Rdf12, RdfStar};

    fn tr(q: &str, s: QuotedTripleSurface) -> String {
        translate(q, s, false).unwrap().into_owned()
    }

    #[test]
    fn triple_terms_become_quoted_triples_in_either_surface() {
        let q = "SELECT * WHERE { ?s <http://ex/p> <<( ?a ?b \"x)>>\" )>> }";
        let want = "SELECT * WHERE { ?s <http://ex/p> << ?a ?b \"x)>>\" >> }";
        assert_eq!(tr(q, RdfStar), want);
        assert_eq!(tr(q, Rdf12), want);
        assert_eq!(
            tr("<<( <<( :a :b :c )>> :d :e )>>", RdfStar),
            "<< << :a :b :c >> :d :e >>"
        );
    }

    #[test]
    fn rdf_star_surface_leaves_quoted_triples_alone() {
        let q = "SELECT * WHERE { << ?s ?p ?o >> <http://ex/source> ?src }";
        assert!(matches!(
            translate(q, RdfStar, false).unwrap(),
            Cow::Borrowed(_)
        ));
        assert!(!needs_front_end(
            "SELECT * WHERE { ?s ?p <<( ?a ?b ?c )>> }"
        ));
        assert!(needs_front_end(q));
        assert!(needs_front_end("SELECT * WHERE { ?s ?p ?o {| ?x ?y |} }"));
    }

    #[test]
    fn version_declaration_picks_the_surface() {
        assert_eq!(surface_of("VERSION \"1.2\" ASK {}", RdfStar), Rdf12);
        assert_eq!(surface_of("VERSION \"1.1\" ASK {}", Rdf12), RdfStar);
        assert_eq!(surface_of("ASK {}", RdfStar), RdfStar);
        assert_eq!(surface_of("ASK {}", Rdf12), Rdf12);
        assert_eq!(version("VERSION \"1.2\" SELECT * {}"), Some("1.2"));
        assert_eq!(
            version("# c\n  version '1.2-basic'\nASK {}"),
            Some("1.2-basic")
        );
        assert_eq!(version("SELECT * { ?s ?p \"VERSION\" }"), None);
    }

    #[test]
    fn strings_iris_comments_and_operators_are_left_alone() {
        let q = "# << not a triple\nSELECT * WHERE { ?s ?p \"<<x>>\" , '''a <<( b'''. \
                 FILTER(?a < ?b && ?c<<http://ex/x>) }";
        let out = tr(q, RdfStar);
        assert!(out.starts_with("# << not a triple\n"));
        assert!(out.contains("\"<<x>>\""));
        assert!(out.contains("'''a <<( b'''"));
        // Nothing here is a reifier: the `<<` of the FILTER is `<` and an IRI.
        assert!(!needs_front_end(
            "SELECT * WHERE { ?s ?p \"<<x>>\" } # << c"
        ));
    }

    #[test]
    fn engine_text_spells_quoted_triples_as_triple_terms() {
        let t = spell_triple_terms(
            "SELECT * WHERE { <<<http://a> <http://b> \"x>>\">> <http://p> ?o . ?s ?p << <http://a> ?b << ?c ?d ?e >> >> . FILTER(?a >> 1) }",
        );
        assert_eq!(
            t,
            "SELECT * WHERE { <<(<http://a> <http://b> \"x>>\")>> <http://p> ?o . ?s ?p <<( <http://a> ?b <<( ?c ?d ?e )>> )>> . FILTER(?a >> 1) }"
        );
        // Nothing to respell: borrowed. And it reads the same under both surfaces.
        assert!(matches!(
            spell_triple_terms("SELECT * { ?s ?p ?o }"),
            Cow::Borrowed(_)
        ));
        for surface in [Rdf12, RdfStar] {
            assert_eq!(
                tr(
                    &spell_triple_terms("SELECT * { ?s ?p << ?a ?b ?c >> }"),
                    surface
                ),
                "SELECT * { ?s ?p << ?a ?b ?c >> }"
            );
        }
    }

    #[cfg(feature = "rdf12-turtle")]
    #[test]
    fn directions_and_double_negations_are_spelled_for_the_pinned_parser() {
        let out = tr(
            "SELECT * { ?s ?p \"a\"@ar--rtl FILTER(?x = 'b'@en-GB--ltr && !!?y && !!(?z) && ?a != ?b) }",
            Rdf12,
        );
        assert!(out.contains("\"a\"@ar-x-retedir-rtl"), "{out}");
        assert!(out.contains("@en-gb-x-retedir-ltr"), "{out}");
        assert!(out.contains("!(!(?y))"), "{out}");
        assert!(out.contains("!(!(?z))"), "{out}");
        assert!(out.contains("!(?a = ?b)"), "{out}");
        // The marker goes back to a direction in the token the engine matches.
        assert_eq!(dir_token("\"a\"@ar-x-retedir-rtl"), "\"a\"@ar--rtl");
        assert_eq!(
            dir_token("<<<s> <p> \"a\"@en-x-retedir-ltr>>"),
            "<<<s> <p> \"a\"@en--ltr>>"
        );
        // ... and only there: not in a lexical form.
        assert_eq!(dir_token("\"x-x-retedir-y\""), "\"x-x-retedir-y\"");
        // A language tag with no direction is left alone.
        assert_eq!(
            tr("SELECT * { ?s ?p \"a\"@en }", Rdf12),
            "SELECT * { ?s ?p \"a\"@en }"
        );
    }

    #[test]
    fn the_1_2_functions_become_function_iris() {
        let out = tr(
            "SELECT (LANGDIR(?l) AS ?d) (STRLANGDIR(\"a\", \"en\", \"ltr\") AS ?z) WHERE { \
             ?s ?p ?l FILTER(hasLANG(?l) && hasLangDir (?l) && ex:LANGDIR(?l) && ?LANGDIR) }",
            Rdf12,
        );
        assert!(out.contains(&format!("<{FN_LANGDIR}>(?l)")), "{out}");
        assert!(out.contains(&format!("<{FN_STRLANGDIR}>(\"a\"")), "{out}");
        assert!(out.contains(&format!("<{FN_HASLANG}>(?l)")), "{out}");
        assert!(out.contains(&format!("<{FN_HASLANGDIR}> (?l)")), "{out}");
        // A prefixed name and a variable keep their spelling.
        assert!(
            out.contains("ex:LANGDIR(?l)") && out.contains("?LANGDIR"),
            "{out}"
        );
        // A string mentioning one is not touched.
        assert_eq!(
            tr("SELECT * { ?s ?p \"LANGDIR(\" }", Rdf12),
            "SELECT * { ?s ?p \"LANGDIR(\" }"
        );
    }

    #[cfg(feature = "rdf12-turtle")]
    #[test]
    fn reifiers_and_annotations_expand_under_rdf12() {
        let reifies = "<http://www.w3.org/1999/02/22-rdf-syntax-ns#reifies>";
        let out = tr("SELECT * WHERE { << ?a ?b ?c >> ?p ?o }", Rdf12);
        assert!(out.starts_with("SELECT ?a ?b ?c ?p ?o WHERE {"), "{out}");
        assert!(out.contains(&format!("{reifies} << ?a ?b ?c >>")), "{out}");
        let named = tr(
            "PREFIX : <http://ex/> SELECT * WHERE { ?a ?b ?c ~ ?r {| :src ?w |} . ?r :y ?z }",
            Rdf12,
        );
        assert!(
            named.contains(&format!("?r {reifies} << ?a ?b ?c >>")),
            "{named}"
        );
        assert!(named.contains("?a ?b ?c ."), "{named}");
        // The same text under the RDF-star surface is not rewritten.
        let star = tr("SELECT * WHERE { << ?a ?b ?c >> ?p ?o }", RdfStar);
        assert_eq!(star, "SELECT * WHERE { << ?a ?b ?c >> ?p ?o }");
        // A reifier in an update.
        let u = translate(
            "PREFIX : <http://ex/> INSERT DATA { << :a :b :c ~ :r >> :q 1 }",
            Rdf12,
            true,
        )
        .unwrap();
        assert!(
            u.contains(&format!("<http://ex/r> {reifies} << <http://ex/a>")),
            "{u}"
        );
    }
}
