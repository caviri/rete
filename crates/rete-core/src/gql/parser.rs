//! Recursive-descent parser for the GQL read subset (see `ast.rs`).
//!
//! It also reads three Cypher spellings, since most people arrive from Cypher:
//! `-[:R*1..3]->` (a quantifier inside the brackets), `(n:A:B)` (two labels) and
//! `SKIP n`.

use super::ast::*;
use super::lexer::{tokenize, Tok, Token};
use super::GqlError;

pub(super) fn parse(src: &str) -> Result<Query, GqlError> {
    let toks = tokenize(src)?;
    let mut p = Parser {
        toks,
        pos: 0,
        end: src.len(),
    };
    let q = p.query()?;
    if let Some(t) = p.peek() {
        let what = describe(&t.tok);
        return Err(p.err(format!("unexpected {what} after the query")));
    }
    Ok(q)
}

/// Words that end an expression or a pattern, so they are never variables.
const RESERVED: &[&str] = &[
    "MATCH",
    "OPTIONAL",
    "WHERE",
    "RETURN",
    "LET",
    "FILTER",
    "ORDER",
    "BY",
    "LIMIT",
    "OFFSET",
    "SKIP",
    "UNION",
    "ALL",
    "DISTINCT",
    "AS",
    "AND",
    "OR",
    "XOR",
    "NOT",
    "IS",
    "NULL",
    "TRUE",
    "FALSE",
    "IN",
    "STARTS",
    "ENDS",
    "CONTAINS",
    "USE",
    "GROUP",
    "ASC",
    "DESC",
    "ASCENDING",
    "DESCENDING",
    "EXCEPT",
    "INTERSECT",
    "OTHERWISE",
    "WITH",
    "NEXT",
    "YIELD",
    "INSERT",
    "SET",
    "REMOVE",
    "DELETE",
    "DETACH",
    "CREATE",
    "MERGE",
    "CALL",
    "UNWIND",
    "FOR",
    "KEEP",
];

const WRITES: &[&str] = &[
    "INSERT", "SET", "REMOVE", "DELETE", "DETACH", "CREATE", "MERGE",
];
const PATH_WORDS: &[&str] = &[
    "ANY",
    "SHORTEST",
    "WALK",
    "TRAIL",
    "ACYCLIC",
    "SIMPLE",
    "PATH",
    "PATHS",
    "KEEP",
    "DIFFERENT",
    "REPEATABLE",
];
const TYPED_LITERALS: &[(&str, &str)] = &[
    ("DATE", "http://www.w3.org/2001/XMLSchema#date"),
    ("DATETIME", "http://www.w3.org/2001/XMLSchema#dateTime"),
    (
        "ZONED_DATETIME",
        "http://www.w3.org/2001/XMLSchema#dateTime",
    ),
    (
        "LOCAL_DATETIME",
        "http://www.w3.org/2001/XMLSchema#dateTime",
    ),
    ("TIMESTAMP", "http://www.w3.org/2001/XMLSchema#dateTime"),
    ("TIME", "http://www.w3.org/2001/XMLSchema#time"),
    ("ZONED_TIME", "http://www.w3.org/2001/XMLSchema#time"),
    ("LOCAL_TIME", "http://www.w3.org/2001/XMLSchema#time"),
    ("DURATION", "http://www.w3.org/2001/XMLSchema#duration"),
];

fn describe(t: &Tok) -> String {
    match t {
        Tok::Ident(s) => format!("'{s}'"),
        Tok::Delimited(s) => format!("`{s}`"),
        Tok::Str(s, q) => format!("{q}{s}{q}"),
        Tok::Int(s) | Tok::Num(s) => s.clone(),
        Tok::Iri(s) => format!("<{s}>"),
        Tok::Param(s) => format!("${s}"),
        Tok::Punct(p) => format!("'{p}'"),
    }
}

/// A delimited name: `<…>` or anything with a `:` is written out, anything
/// else (`` `has-part` ``) is still a bare name to look up.
fn delimited_name(s: &str) -> Name {
    let s = s.trim();
    if let Some(inner) = s.strip_prefix('<').and_then(|x| x.strip_suffix('>')) {
        return Name::Written(inner.to_string());
    }
    if s.contains(':') {
        Name::Written(s.to_string())
    } else {
        Name::Bare(s.to_string())
    }
}

struct Parser {
    toks: Vec<Token>,
    pos: usize,
    end: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Token> {
        self.toks.get(self.pos)
    }

    fn peek_tok(&self, n: usize) -> Option<&Tok> {
        self.toks.get(self.pos + n).map(|t| &t.tok)
    }

    fn offset(&self) -> usize {
        self.peek().map_or(self.end, |t| t.offset)
    }

    fn err(&self, message: impl Into<String>) -> GqlError {
        GqlError::Syntax {
            offset: self.offset(),
            message: message.into(),
        }
    }

    fn unsupported(&self, message: impl Into<String>) -> GqlError {
        GqlError::Unsupported(message.into())
    }

    fn is_kw_at(&self, n: usize, kw: &str) -> bool {
        matches!(self.peek_tok(n), Some(Tok::Ident(s)) if s.eq_ignore_ascii_case(kw))
    }

    fn is_kw(&self, kw: &str) -> bool {
        self.is_kw_at(0, kw)
    }

    fn kw_in(&self, set: &[&str]) -> Option<String> {
        match self.peek_tok(0) {
            Some(Tok::Ident(s)) if set.iter().any(|k| s.eq_ignore_ascii_case(k)) => {
                Some(s.to_ascii_uppercase())
            }
            _ => None,
        }
    }

    fn eat_kw(&mut self, kw: &str) -> bool {
        if self.is_kw(kw) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect_kw(&mut self, kw: &str) -> Result<(), GqlError> {
        if self.eat_kw(kw) {
            Ok(())
        } else {
            Err(self.err(format!("expected {kw}, found {}", self.found())))
        }
    }

    fn is_p_at(&self, n: usize, p: &str) -> bool {
        matches!(self.peek_tok(n), Some(Tok::Punct(q)) if *q == p)
    }

    fn is_p(&self, p: &str) -> bool {
        self.is_p_at(0, p)
    }

    fn eat_p(&mut self, p: &str) -> bool {
        if self.is_p(p) {
            self.pos += 1;
            true
        } else {
            false
        }
    }

    fn expect_p(&mut self, p: &str) -> Result<(), GqlError> {
        if self.eat_p(p) {
            Ok(())
        } else {
            Err(self.err(format!("expected '{p}', found {}", self.found())))
        }
    }

    fn found(&self) -> String {
        self.peek()
            .map_or_else(|| "the end of the query".to_string(), |t| describe(&t.tok))
    }

    fn uint(&mut self, what: &str) -> Result<u64, GqlError> {
        match self.peek_tok(0) {
            Some(Tok::Int(s)) => {
                let v = s
                    .parse::<u64>()
                    .map_err(|_| self.err(format!("{what} is too large")))?;
                self.pos += 1;
                Ok(v)
            }
            Some(Tok::Param(_)) => Err(self.unsupported(
                "query parameters ($name) are not supported; write the value in the query",
            )),
            _ => Err(self.err(format!(
                "expected a whole number for {what}, found {}",
                self.found()
            ))),
        }
    }

    fn u32(&mut self, what: &str) -> Result<u32, GqlError> {
        let v = self.uint(what)?;
        u32::try_from(v).map_err(|_| self.err(format!("{what} is too large")))
    }

    /// A variable name: a non-reserved identifier, or a delimited one.
    fn var(&mut self) -> Option<String> {
        match self.peek_tok(0) {
            Some(Tok::Ident(s)) if !RESERVED.iter().any(|k| s.eq_ignore_ascii_case(k)) => {
                let s = s.clone();
                self.pos += 1;
                Some(s)
            }
            _ => None,
        }
    }

    fn alias(&mut self) -> Result<String, GqlError> {
        match self.peek_tok(0).cloned() {
            Some(Tok::Ident(s)) | Some(Tok::Delimited(s)) | Some(Tok::Str(s, '"')) => {
                self.pos += 1;
                Ok(s)
            }
            _ => Err(self.err(format!("expected a name after AS, found {}", self.found()))),
        }
    }

    // ---------------------------------------------------------------- query

    fn query(&mut self) -> Result<Query, GqlError> {
        let first = self.part()?;
        let mut rest = Vec::new();
        loop {
            if self.eat_kw("UNION") {
                let all = self.eat_kw("ALL");
                if !all {
                    self.eat_kw("DISTINCT");
                }
                rest.push((all, self.part()?));
                continue;
            }
            if let Some(k) = self.kw_in(&["EXCEPT", "INTERSECT", "OTHERWISE"]) {
                return Err(self.unsupported(format!(
                    "{k} between queries is not supported; UNION and UNION ALL are"
                )));
            }
            break;
        }
        Ok(Query { first, rest })
    }

    fn part(&mut self) -> Result<Part, GqlError> {
        let graph = if self.eat_kw("USE") {
            Some(self.graph_name()?)
        } else {
            None
        };
        let mut stmts = Vec::new();
        loop {
            if self.is_kw("MATCH") || self.is_kw("OPTIONAL") {
                stmts.push(self.match_stmt()?);
            } else if self.eat_kw("FILTER") {
                self.eat_kw("WHERE");
                stmts.push(Stmt::Filter(self.expr()?));
            } else if self.eat_kw("LET") {
                stmts.push(self.let_stmt()?);
            } else if self.is_kw("RETURN") {
                break;
            } else if self.is_kw("USE") {
                return Err(self.unsupported(
                    "USE is read once, at the start of a query (or of each UNION branch)",
                ));
            } else if let Some(k) = self.kw_in(WRITES) {
                return Err(self.unsupported(format!(
                    "{k}: a .rete file is read-only, so GQL here is read-only (MATCH … RETURN)"
                )));
            } else if let Some(k) = self.kw_in(&["WITH", "NEXT", "YIELD", "CALL", "UNWIND", "FOR"])
            {
                return Err(self.unsupported(format!(
                    "{k} is not supported; chain MATCH, LET and FILTER statements before RETURN"
                )));
            } else {
                return Err(self.err(format!(
                    "expected MATCH, OPTIONAL MATCH, LET, FILTER or RETURN, found {}",
                    self.found()
                )));
            }
        }
        self.expect_kw("RETURN")?;
        let distinct = self.eat_kw("DISTINCT");
        if !distinct {
            self.eat_kw("ALL");
        }
        let projection = if self.eat_p("*") {
            Projection::Star
        } else {
            let mut items = vec![self.return_item()?];
            while self.eat_p(",") {
                items.push(self.return_item()?);
            }
            Projection::Items(items)
        };
        let mut group_by = Vec::new();
        if self.eat_kw("GROUP") {
            self.expect_kw("BY")?;
            group_by.push(self.expr()?);
            while self.eat_p(",") {
                group_by.push(self.expr()?);
            }
        }
        let mut order_by = Vec::new();
        if self.eat_kw("ORDER") {
            self.expect_kw("BY")?;
            order_by.push(self.sort()?);
            while self.eat_p(",") {
                order_by.push(self.sort()?);
            }
        }
        let (mut offset, mut limit) = (None, None);
        for _ in 0..2 {
            if offset.is_none() && (self.eat_kw("OFFSET") || self.eat_kw("SKIP")) {
                offset = Some(self.uint("OFFSET")?);
            } else if limit.is_none() && self.eat_kw("LIMIT") {
                limit = Some(self.uint("LIMIT")?);
            }
        }
        Ok(Part {
            graph,
            stmts,
            distinct,
            projection,
            group_by,
            order_by,
            offset,
            limit,
        })
    }

    fn graph_name(&mut self) -> Result<Name, GqlError> {
        let bad = |s: &str| {
            GqlError::Name(format!(
                "USE needs the graph's IRI, like USE <http://example.org/graph>; '{s}' is not one"
            ))
        };
        match self.peek_tok(0).cloned() {
            Some(Tok::Iri(s)) => {
                self.pos += 1;
                Ok(Name::Written(s))
            }
            Some(Tok::Delimited(s)) | Some(Tok::Str(s, '"')) => {
                self.pos += 1;
                match delimited_name(&s) {
                    n @ Name::Written(_) => Ok(n),
                    Name::Bare(b) => Err(bad(&b)),
                }
            }
            Some(Tok::Ident(s)) => Err(bad(&s)),
            _ => Err(self.err(format!(
                "expected a graph IRI after USE, found {}",
                self.found()
            ))),
        }
    }

    fn match_stmt(&mut self) -> Result<Stmt, GqlError> {
        let optional = self.eat_kw("OPTIONAL");
        self.expect_kw("MATCH")?;
        let mut paths = vec![self.path()?];
        while self.eat_p(",") {
            paths.push(self.path()?);
        }
        if self.is_kw("KEEP") {
            return Err(self.unsupported("KEEP is not supported"));
        }
        let filter = if self.eat_kw("WHERE") {
            Some(self.expr()?)
        } else {
            None
        };
        Ok(Stmt::Match {
            optional,
            paths,
            filter,
        })
    }

    fn let_stmt(&mut self) -> Result<Stmt, GqlError> {
        let mut out = Vec::new();
        loop {
            let v = self.var().ok_or_else(|| {
                self.err(format!(
                    "expected a variable after LET, found {}",
                    self.found()
                ))
            })?;
            self.expect_p("=")?;
            out.push((v, self.expr()?));
            if !self.eat_p(",") {
                break;
            }
        }
        Ok(Stmt::Let(out))
    }

    fn return_item(&mut self) -> Result<ReturnItem, GqlError> {
        let expr = self.expr()?;
        let alias = if self.eat_kw("AS") {
            Some(self.alias()?)
        } else {
            None
        };
        Ok(ReturnItem { expr, alias })
    }

    fn sort(&mut self) -> Result<Sort, GqlError> {
        let expr = self.expr()?;
        let desc = if self.eat_kw("DESC") || self.eat_kw("DESCENDING") {
            true
        } else {
            let _ = self.eat_kw("ASC") || self.eat_kw("ASCENDING");
            false
        };
        if self.is_kw("NULLS") {
            return Err(self.unsupported("NULLS FIRST / NULLS LAST is not supported"));
        }
        Ok(Sort { expr, desc })
    }

    // ------------------------------------------------------------- patterns

    fn path(&mut self) -> Result<PathPat, GqlError> {
        if let Some(k) = self.kw_in(PATH_WORDS).or_else(|| self.kw_in(&["ALL"])) {
            return Err(self.unsupported(format!(
                "{k}: path search prefixes and path modes are not supported. A quantified edge \
                 (-[:R]->+) already returns one row per pair of end nodes, like ANY"
            )));
        }
        if matches!(self.peek_tok(0), Some(Tok::Ident(_))) && self.is_p_at(1, "=") {
            return Err(self.unsupported(
                "path variables (p = …) are not supported: SPARQL property paths do not return the path",
            ));
        }
        if self.is_p("(") && self.is_p_at(1, "(") {
            return Err(self.unsupported(
                "parenthesized path patterns ((a)-[…]->(b)){n} are not supported; quantify a single edge",
            ));
        }
        let first = self.node()?;
        let mut steps = Vec::new();
        while self.is_p("-")
            || self.is_p("~")
            || (self.is_p("<") && (self.is_p_at(1, "-") || self.is_p_at(1, "~")))
        {
            let edge = self.edge()?;
            let node = self.node()?;
            steps.push((edge, node));
        }
        Ok(PathPat { first, steps })
    }

    fn node(&mut self) -> Result<NodePat, GqlError> {
        if !self.is_p("(") {
            return Err(self.err(format!(
                "expected a node pattern '(…)', found {}",
                self.found()
            )));
        }
        self.pos += 1;
        let var = self.var();
        let labels = self.label_expr()?;
        let props = if self.is_p("{") {
            self.prop_map()?
        } else {
            Vec::new()
        };
        let filter = if self.eat_kw("WHERE") {
            Some(self.expr()?)
        } else {
            None
        };
        self.expect_p(")")?;
        Ok(NodePat {
            var,
            labels,
            props,
            filter,
        })
    }

    fn label_expr(&mut self) -> Result<Option<LabelExpr>, GqlError> {
        if !(self.eat_p(":") || self.eat_kw("IS")) {
            return Ok(None);
        }
        let first = self.label_name()?;
        if self.is_p("&") || self.is_p(":") {
            let mut all = vec![first];
            while self.eat_p("&") || self.eat_p(":") {
                all.push(self.label_name()?);
            }
            if self.is_p("|") {
                return Err(
                    self.unsupported("mixing & and | in one label expression is not supported")
                );
            }
            return Ok(Some(LabelExpr::All(all)));
        }
        if self.is_p("|") {
            let mut any = vec![first];
            while self.eat_p("|") {
                self.eat_p(":"); // Cypher's [:A|:B]
                any.push(self.label_name()?);
            }
            if self.is_p("&") {
                return Err(
                    self.unsupported("mixing & and | in one label expression is not supported")
                );
            }
            return Ok(Some(LabelExpr::Any(any)));
        }
        Ok(Some(LabelExpr::All(vec![first])))
    }

    fn label_name(&mut self) -> Result<Name, GqlError> {
        match self.peek_tok(0).cloned() {
            Some(Tok::Ident(s)) => {
                self.pos += 1;
                Ok(Name::Bare(s))
            }
            Some(Tok::Delimited(s)) | Some(Tok::Str(s, '"')) => {
                self.pos += 1;
                Ok(delimited_name(&s))
            }
            Some(Tok::Iri(s)) => {
                self.pos += 1;
                Ok(Name::Written(s))
            }
            Some(Tok::Punct("!")) => {
                Err(self.unsupported("label negation (!Label) is not supported"))
            }
            Some(Tok::Punct("%")) => {
                Err(self.unsupported("the label wildcard % is not supported; leave the label out"))
            }
            Some(Tok::Punct("(")) => {
                Err(self.unsupported("parenthesized label expressions are not supported"))
            }
            _ => Err(self.err(format!("expected a label, found {}", self.found()))),
        }
    }

    fn prop_name(&mut self) -> Result<Name, GqlError> {
        match self.peek_tok(0).cloned() {
            Some(Tok::Ident(s)) => {
                self.pos += 1;
                Ok(Name::Bare(s))
            }
            Some(Tok::Delimited(s)) | Some(Tok::Str(s, '"')) => {
                self.pos += 1;
                Ok(delimited_name(&s))
            }
            Some(Tok::Iri(s)) => {
                self.pos += 1;
                Ok(Name::Written(s))
            }
            _ => Err(self.err(format!("expected a property name, found {}", self.found()))),
        }
    }

    fn prop_map(&mut self) -> Result<Vec<(Name, Expr)>, GqlError> {
        self.expect_p("{")?;
        let mut out = Vec::new();
        if self.eat_p("}") {
            return Ok(out);
        }
        loop {
            let name = self.prop_name()?;
            self.expect_p(":")?;
            out.push((name, self.expr()?));
            if !self.eat_p(",") {
                break;
            }
        }
        self.expect_p("}")?;
        Ok(out)
    }

    fn edge(&mut self) -> Result<EdgePat, GqlError> {
        let mut e = EdgePat {
            var: None,
            labels: None,
            dir: Dir::Any,
            quant: None,
            has_props: false,
            filter: None,
        };
        if self.eat_p("<") {
            // `<-[…]-`, `<-`, `<--`, `<-[…]->` / `<->` (either way), `<~[…]~`.
            let tilde = self.eat_p("~");
            if !tilde {
                self.expect_p("-")?;
            }
            e.dir = if tilde { Dir::Any } else { Dir::Left };
            if self.eat_p("[") {
                self.filler(&mut e)?;
                self.expect_p("]")?;
                self.expect_p(if tilde { "~" } else { "-" })?;
            } else if !tilde {
                self.eat_p("-");
            }
            if self.eat_p(">") {
                e.dir = Dir::Any;
            }
        } else if self.eat_p("~") {
            if self.eat_p("[") {
                self.filler(&mut e)?;
                self.expect_p("]")?;
                self.expect_p("~")?;
            }
            self.eat_p(">");
            e.dir = Dir::Any;
        } else {
            self.expect_p("-")?;
            if self.eat_p("[") {
                self.filler(&mut e)?;
                self.expect_p("]")?;
                self.expect_p("-")?;
            } else {
                self.eat_p("-"); // Cypher's `--` / `-->`
            }
            e.dir = if self.eat_p(">") {
                Dir::Right
            } else {
                Dir::Any
            };
        }
        if let Some(q) = self.quantifier()? {
            if e.quant.is_some() {
                return Err(self.err("an edge has two quantifiers"));
            }
            e.quant = Some(q);
        }
        Ok(e)
    }

    /// Inside `[…]`: `[e:R*1..3 {k: v} WHERE …]`.
    fn filler(&mut self, e: &mut EdgePat) -> Result<(), GqlError> {
        e.var = self.var();
        e.labels = self.label_expr()?;
        if self.eat_p("*") {
            // Cypher: `*` = 1.., `*n` = n..n, `*n..` / `*..m` / `*n..m`.
            let mut min = 1;
            let mut max = None;
            if matches!(self.peek_tok(0), Some(Tok::Int(_))) {
                min = self.u32("a repetition count")?;
                max = Some(min);
            }
            if self.eat_p("..") {
                max = if matches!(self.peek_tok(0), Some(Tok::Int(_))) {
                    Some(self.u32("a repetition count")?)
                } else {
                    None
                };
            }
            e.quant = Some(Quant { min, max });
        }
        if self.is_p("{") {
            self.prop_map()?;
            e.has_props = true;
        }
        if self.eat_kw("WHERE") {
            e.filter = Some(self.expr()?);
        }
        Ok(())
    }

    fn quantifier(&mut self) -> Result<Option<Quant>, GqlError> {
        if self.eat_p("*") {
            return Ok(Some(Quant { min: 0, max: None }));
        }
        if self.eat_p("+") {
            return Ok(Some(Quant { min: 1, max: None }));
        }
        if self.eat_p("?") {
            return Ok(Some(Quant {
                min: 0,
                max: Some(1),
            }));
        }
        if !self.eat_p("{") {
            return Ok(None);
        }
        let min = if matches!(self.peek_tok(0), Some(Tok::Int(_))) {
            Some(self.u32("a repetition count")?)
        } else {
            None
        };
        let q = if self.eat_p(",") {
            let max = if matches!(self.peek_tok(0), Some(Tok::Int(_))) {
                Some(self.u32("a repetition count")?)
            } else {
                None
            };
            Quant {
                min: min.unwrap_or(0),
                max,
            }
        } else {
            let n = min.ok_or_else(|| self.err("expected a repetition count in {…}"))?;
            Quant {
                min: n,
                max: Some(n),
            }
        };
        self.expect_p("}")?;
        if let Some(max) = q.max {
            if max < q.min {
                return Err(self.err(format!(
                    "{{{},{}}}: the upper bound is below the lower",
                    q.min, max
                )));
            }
        }
        Ok(Some(q))
    }

    // ---------------------------------------------------------- expressions

    fn expr(&mut self) -> Result<Expr, GqlError> {
        let mut lhs = self.xor_expr()?;
        while self.eat_kw("OR") {
            let rhs = self.xor_expr()?;
            lhs = Expr::Bin(BinOp::Or, Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn xor_expr(&mut self) -> Result<Expr, GqlError> {
        let mut lhs = self.and_expr()?;
        while self.eat_kw("XOR") {
            let rhs = self.and_expr()?;
            lhs = Expr::Bin(BinOp::Xor, Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn and_expr(&mut self) -> Result<Expr, GqlError> {
        let mut lhs = self.not_expr()?;
        while self.eat_kw("AND") {
            let rhs = self.not_expr()?;
            lhs = Expr::Bin(BinOp::And, Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn not_expr(&mut self) -> Result<Expr, GqlError> {
        if self.eat_kw("NOT") {
            return Ok(Expr::Not(Box::new(self.not_expr()?)));
        }
        self.comparison()
    }

    fn comparison(&mut self) -> Result<Expr, GqlError> {
        let lhs = self.additive()?;
        let op = match self.peek_tok(0) {
            Some(Tok::Punct("=")) => Some(BinOp::Eq),
            Some(Tok::Punct("<>")) | Some(Tok::Punct("!=")) => Some(BinOp::Ne),
            Some(Tok::Punct("<")) => Some(BinOp::Lt),
            Some(Tok::Punct("<=")) => Some(BinOp::Le),
            Some(Tok::Punct(">")) => Some(BinOp::Gt),
            Some(Tok::Punct(">=")) => Some(BinOp::Ge),
            _ => None,
        };
        if let Some(op) = op {
            self.pos += 1;
            let rhs = self.additive()?;
            return Ok(Expr::Bin(op, Box::new(lhs), Box::new(rhs)));
        }
        if self.eat_kw("IS") {
            let not = self.eat_kw("NOT");
            if self.eat_kw("NULL") {
                return Ok(Expr::IsNull(Box::new(lhs), !not));
            }
            return Err(self.unsupported(format!(
                "IS {}{} is not supported; IS NULL and IS NOT NULL are",
                if not { "NOT " } else { "" },
                self.found()
            )));
        }
        if self.is_kw("STARTS") || self.is_kw("ENDS") {
            let op = if self.eat_kw("STARTS") {
                BinOp::StartsWith
            } else {
                self.pos += 1;
                BinOp::EndsWith
            };
            self.expect_kw("WITH")?;
            let rhs = self.additive()?;
            return Ok(Expr::Bin(op, Box::new(lhs), Box::new(rhs)));
        }
        if self.eat_kw("CONTAINS") {
            let rhs = self.additive()?;
            return Ok(Expr::Bin(BinOp::Contains, Box::new(lhs), Box::new(rhs)));
        }
        let negated_in = self.is_kw("NOT") && self.is_kw_at(1, "IN");
        if negated_in {
            self.pos += 1;
        }
        if self.eat_kw("IN") {
            let close = if self.eat_p("[") {
                "]"
            } else {
                self.expect_p("(")?;
                ")"
            };
            let mut list = Vec::new();
            if !self.is_p(close) {
                list.push(self.expr()?);
                while self.eat_p(",") {
                    list.push(self.expr()?);
                }
            }
            self.expect_p(close)?;
            let e = Expr::In(Box::new(lhs), list);
            return Ok(if negated_in {
                Expr::Not(Box::new(e))
            } else {
                e
            });
        }
        Ok(lhs)
    }

    fn additive(&mut self) -> Result<Expr, GqlError> {
        let mut lhs = self.multiplicative()?;
        loop {
            let op = if self.eat_p("+") {
                BinOp::Add
            } else if self.eat_p("-") {
                BinOp::Sub
            } else if self.eat_p("||") {
                BinOp::Concat
            } else {
                break;
            };
            let rhs = self.multiplicative()?;
            lhs = Expr::Bin(op, Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn multiplicative(&mut self) -> Result<Expr, GqlError> {
        let mut lhs = self.unary()?;
        loop {
            let op = if self.eat_p("*") {
                BinOp::Mul
            } else if self.eat_p("/") {
                BinOp::Div
            } else if self.is_p("%") {
                return Err(self.unsupported("% (modulo) is not supported"));
            } else {
                break;
            };
            let rhs = self.unary()?;
            lhs = Expr::Bin(op, Box::new(lhs), Box::new(rhs));
        }
        Ok(lhs)
    }

    fn unary(&mut self) -> Result<Expr, GqlError> {
        if self.eat_p("-") {
            return Ok(Expr::Neg(Box::new(self.unary()?)));
        }
        if self.eat_p("+") {
            return self.unary();
        }
        self.primary()
    }

    fn primary(&mut self) -> Result<Expr, GqlError> {
        let Some(tok) = self.peek_tok(0).cloned() else {
            return Err(self.err("expected an expression, found the end of the query"));
        };
        match tok {
            Tok::Punct("(") => {
                self.pos += 1;
                let e = self.expr()?;
                self.expect_p(")")?;
                Ok(e)
            }
            Tok::Int(s) => {
                self.pos += 1;
                Ok(Expr::Lit(Lit::Int(s)))
            }
            Tok::Num(s) => {
                self.pos += 1;
                Ok(Expr::Lit(Lit::Num(s)))
            }
            Tok::Str(s, _) => {
                self.pos += 1;
                Ok(Expr::Lit(Lit::Str(s)))
            }
            Tok::Iri(s) => {
                self.pos += 1;
                Ok(Expr::Iri(s))
            }
            Tok::Param(_) => Err(self.unsupported(
                "query parameters ($name) are not supported; write the value in the query",
            )),
            Tok::Punct("[") => Err(self.unsupported("list values are only supported after IN")),
            Tok::Delimited(s) => {
                self.pos += 1;
                self.after_var(s)
            }
            Tok::Ident(word) => {
                let upper = word.to_ascii_uppercase();
                match upper.as_str() {
                    "TRUE" | "FALSE" => {
                        self.pos += 1;
                        return Ok(Expr::Lit(Lit::Bool(upper == "TRUE")));
                    }
                    "NULL" => {
                        self.pos += 1;
                        return Ok(Expr::Lit(Lit::Null));
                    }
                    "CASE" | "EXISTS" | "CAST" => {
                        return Err(self.unsupported(format!("{upper} is not supported")));
                    }
                    _ => {}
                }
                if let Some((_, xsd)) = TYPED_LITERALS.iter().find(|(k, _)| *k == upper) {
                    if let Some(Tok::Str(s, _)) = self.peek_tok(1).cloned() {
                        self.pos += 2;
                        return Ok(Expr::Lit(Lit::Typed(xsd, s)));
                    }
                }
                if self.is_p_at(1, "(") {
                    self.pos += 2;
                    return self.call(word.to_ascii_lowercase());
                }
                if RESERVED.iter().any(|k| *k == upper) {
                    return Err(self.err(format!("expected an expression, found '{word}'")));
                }
                self.pos += 1;
                self.after_var(word)
            }
            other => Err(self.err(format!(
                "expected an expression, found {}",
                describe(&other)
            ))),
        }
    }

    /// `v`, or `v.prop`.
    fn after_var(&mut self, v: String) -> Result<Expr, GqlError> {
        if !self.eat_p(".") {
            return Ok(Expr::Var(v));
        }
        let name = self.prop_name()?;
        if self.is_p(".") {
            return Err(self.unsupported("a property of a property (a.b.c) is not supported"));
        }
        Ok(Expr::Prop(v, name))
    }

    /// After `name(`.
    fn call(&mut self, name: String) -> Result<Expr, GqlError> {
        if AGGREGATES.contains(&name.as_str()) {
            if name == "count" && self.eat_p("*") {
                self.expect_p(")")?;
                return Ok(Expr::CountStar);
            }
            let distinct = self.eat_kw("DISTINCT");
            if !distinct {
                self.eat_kw("ALL");
            }
            let arg = self.expr()?;
            self.expect_p(")")?;
            return Ok(Expr::Agg {
                func: name,
                distinct,
                arg: Box::new(arg),
            });
        }
        let mut args = Vec::new();
        if !self.is_p(")") {
            args.push(self.expr()?);
            while self.eat_p(",") {
                args.push(self.expr()?);
            }
        }
        self.expect_p(")")?;
        Ok(Expr::Call(name, args))
    }
}
