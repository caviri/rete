//! GQL tokens. Arrows are not tokens: `-`, `<`, `>` and `~` come out one by one
//! and the parser puts edges together, because `<-` inside an expression is
//! "less than minus".

use super::GqlError;

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Tok {
    /// A regular identifier or keyword (keywords are matched case-insensitively).
    Ident(String),
    /// A backtick-delimited identifier, without the backticks.
    Delimited(String),
    /// A string literal and the quote it used (`'` or `"`).
    Str(String, char),
    Int(String),
    /// A decimal (`3.5`) or a float with an exponent (`1e3`).
    Num(String),
    /// `<scheme:…>` — an IRI written in place (a rete extension).
    Iri(String),
    /// `$name` — a query parameter (refused by the parser).
    Param(String),
    Punct(&'static str),
}

#[derive(Debug, Clone)]
pub(super) struct Token {
    pub tok: Tok,
    pub offset: usize,
}

fn syntax(offset: usize, message: impl Into<String>) -> GqlError {
    GqlError::Syntax {
        offset,
        message: message.into(),
    }
}

/// Two-character punctuation first, so `<=` is never `<` then `=`.
const PUNCT2: [&str; 6] = ["<=", ">=", "<>", "!=", "..", "||"];
const PUNCT1: [&str; 21] = [
    "(", ")", "[", "]", "{", "}", ",", ".", ":", "-", "<", ">", "~", "|", "&", "!", "*", "+", "?",
    "=", "/",
];

pub(super) fn tokenize(src: &str) -> Result<Vec<Token>, GqlError> {
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Comments: `// …` to the end of the line, `/* … */`. (GQL's `--`
        // comment is not read: `(a)-->(b)` is a far commoner thing to write.)
        if src[i..].starts_with("//") {
            i = src[i..].find('\n').map_or(bytes.len(), |n| i + n + 1);
            continue;
        }
        if src[i..].starts_with("/*") {
            match src[i + 2..].find("*/") {
                Some(n) => i += 2 + n + 2,
                None => return Err(syntax(i, "unterminated /* comment")),
            }
            continue;
        }
        let start = i;
        if c == b'_' || c.is_ascii_alphabetic() || c >= 0x80 {
            let end = ident_end(src, i);
            out.push(Token {
                tok: Tok::Ident(src[i..end].to_string()),
                offset: start,
            });
            i = end;
            continue;
        }
        if c == b'$' {
            let end = ident_end(src, i + 1);
            out.push(Token {
                tok: Tok::Param(src[i + 1..end].to_string()),
                offset: start,
            });
            i = end;
            continue;
        }
        if c.is_ascii_digit() {
            let (tok, end) = number(src, i);
            out.push(Token { tok, offset: start });
            i = end;
            continue;
        }
        if c == b'\'' || c == b'"' {
            let (s, end) = quoted(src, i, c as char)?;
            out.push(Token {
                tok: Tok::Str(s, c as char),
                offset: start,
            });
            i = end;
            continue;
        }
        if c == b'`' {
            let (s, end) = quoted(src, i, '`')?;
            out.push(Token {
                tok: Tok::Delimited(s),
                offset: start,
            });
            i = end;
            continue;
        }
        if c == b'<' {
            if let Some(end) = iri_end(src, i) {
                out.push(Token {
                    tok: Tok::Iri(src[i + 1..end].to_string()),
                    offset: start,
                });
                i = end + 1;
                continue;
            }
        }
        if let Some(p) = PUNCT2.iter().find(|p| src[i..].starts_with(**p)) {
            out.push(Token {
                tok: Tok::Punct(p),
                offset: start,
            });
            i += 2;
            continue;
        }
        if let Some(p) = PUNCT1.iter().find(|p| src[i..].starts_with(**p)) {
            out.push(Token {
                tok: Tok::Punct(p),
                offset: start,
            });
            i += 1;
            continue;
        }
        if c == b'%' {
            out.push(Token {
                tok: Tok::Punct("%"),
                offset: start,
            });
            i += 1;
            continue;
        }
        let ch = src[i..].chars().next().unwrap_or('?');
        return Err(syntax(i, format!("unexpected character '{ch}'")));
    }
    Ok(out)
}

fn ident_end(src: &str, from: usize) -> usize {
    src[from..]
        .char_indices()
        .find(|(_, ch)| !(ch.is_alphanumeric() || *ch == '_'))
        .map_or(src.len(), |(n, _)| from + n)
}

/// `12`, `3.5`, `1e9`, `2.5E-3`. `1..3` is `1`, `..`, `3` (a Cypher range).
fn number(src: &str, from: usize) -> (Tok, usize) {
    let b = src.as_bytes();
    let digits = |mut j: usize| {
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        j
    };
    let mut j = digits(from);
    let mut float = false;
    if j + 1 < b.len() && b[j] == b'.' && b[j + 1].is_ascii_digit() {
        j = digits(j + 1);
        float = true;
    }
    if j < b.len() && (b[j] == b'e' || b[j] == b'E') {
        let mut k = j + 1;
        if k < b.len() && (b[k] == b'+' || b[k] == b'-') {
            k += 1;
        }
        if k < b.len() && b[k].is_ascii_digit() {
            j = digits(k);
            float = true;
        }
    }
    let text = src[from..j].to_string();
    (
        if float {
            Tok::Num(text)
        } else {
            Tok::Int(text)
        },
        j,
    )
}

/// A quoted run: `\`-escapes inside `'…'` and `"…"`, a doubled quote anywhere.
fn quoted(src: &str, from: usize, q: char) -> Result<(String, usize), GqlError> {
    let mut out = String::new();
    let mut chars = src[from + 1..].char_indices().peekable();
    while let Some((n, ch)) = chars.next() {
        if ch == q {
            if chars.peek().map(|(_, c)| *c) == Some(q) {
                out.push(q);
                chars.next();
                continue;
            }
            return Ok((out, from + 1 + n + 1));
        }
        if ch == '\\' && q != '`' {
            let (_, esc) = chars
                .next()
                .ok_or_else(|| syntax(from, "unterminated string"))?;
            out.push(match esc {
                'n' => '\n',
                't' => '\t',
                'r' => '\r',
                other => other,
            });
            continue;
        }
        out.push(ch);
    }
    Err(syntax(
        from,
        if q == '`' {
            "unterminated `identifier`"
        } else {
            "unterminated string"
        },
    ))
}

/// The closing `>` of an IRI written in place, or `None` when this `<` is an
/// operator or the start of an edge. An IRI needs a scheme (`http:`, `urn:`)
/// and no whitespace before its `>`.
fn iri_end(src: &str, lt: usize) -> Option<usize> {
    let rest = &src[lt + 1..];
    let first = rest.chars().next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    let scheme_len = rest
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')))
        .unwrap_or(rest.len());
    if !rest[scheme_len..].starts_with(':') {
        return None;
    }
    let end = rest.find(|c: char| c == '>' || c.is_whitespace() || c == '<')?;
    if !rest[end..].starts_with('>') {
        return None;
    }
    Some(lt + 1 + end)
}
