//! GQL AST → SPARQL text.
//!
//! A linear query becomes one `SELECT`. Each `MATCH` is a block of triple
//! patterns (an `OPTIONAL { … }` for `OPTIONAL MATCH`), `LET` is a `BIND` and
//! `FILTER` a `FILTER`, in statement order. A property `n.p` is a triple in the
//! block that first binds `n`: required when that block's `WHERE` already
//! rejects a missing value (`n.age > 30`), otherwise `OPTIONAL`, so a missing
//! property is NULL as in GQL.

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

use super::ast::*;
use super::vocab::{check_iri, local_name, Kind, Lazy};
use super::GqlError;

/// A predicate no file uses: `!<NONE>` is "any predicate" in a property path.
const NONE_IRI: &str = "urn:rete:gql:none";
/// The longest bounded quantifier spelled out as fixed-length alternatives.
const MAX_BOUND: u32 = 16;

fn unsupported(msg: impl Into<String>) -> GqlError {
    GqlError::Unsupported(msg.into())
}

pub(super) fn translate(q: &Query, vocab: &mut Lazy) -> Result<String, GqlError> {
    let mut shared = Shared {
        vocab,
        type_pred: None,
        resolved: HashMap::new(),
    };
    let first = Part1::new(&mut shared).run(&q.first)?;
    if q.rest.is_empty() {
        return Ok(first.text);
    }
    let all = q.rest.iter().all(|(a, _)| *a);
    let distinct = q.rest.iter().all(|(a, _)| !*a);
    if !all && !distinct {
        return Err(unsupported(
            "mixing UNION and UNION ALL in one query is not supported",
        ));
    }
    let mut parts = vec![first];
    for (_, p) in &q.rest {
        parts.push(Part1::new(&mut shared).run(p)?);
    }
    let cols = parts[0].columns.clone();
    for p in &parts[1..] {
        let mut a = cols.clone();
        let mut b = p.columns.clone();
        a.sort();
        b.sort();
        if a != b {
            return Err(unsupported(format!(
                "the queries joined by UNION return different columns ({} vs {})",
                cols.join(", "),
                p.columns.join(", ")
            )));
        }
    }
    let mut out = String::from("SELECT ");
    if distinct {
        out.push_str("DISTINCT ");
    }
    out.push_str(
        &cols
            .iter()
            .map(|c| format!("?{c}"))
            .collect::<Vec<_>>()
            .join(" "),
    );
    out.push_str(" WHERE {\n");
    for (i, p) in parts.iter().enumerate() {
        if i > 0 {
            out.push_str("  UNION\n");
        }
        out.push_str("  {\n");
        for line in p.text.lines() {
            let _ = writeln!(out, "    {line}");
        }
        out.push_str("  }\n");
    }
    out.push('}');
    Ok(out)
}

/// Name resolution shared by every branch of a UNION.
struct Shared<'v, 'a> {
    vocab: &'v mut Lazy<'a>,
    type_pred: Option<String>,
    resolved: HashMap<(Kind, Name), String>,
}

impl Shared<'_, '_> {
    fn resolve(&mut self, kind: Kind, n: &Name) -> Result<String, GqlError> {
        if let Some(iri) = self.resolved.get(&(kind, n.clone())) {
            return Ok(iri.clone());
        }
        let iri = match n {
            Name::Bare(b) => self.vocab.bare(kind, b)?,
            Name::Written(w) => self.vocab.written(kind, w)?,
        };
        self.resolved.insert((kind, n.clone()), iri.clone());
        Ok(iri)
    }

    fn type_pred(&mut self) -> String {
        if self.type_pred.is_none() {
            self.type_pred = Some(self.vocab.type_predicate());
        }
        self.type_pred.clone().unwrap_or_default()
    }
}

struct PartOut {
    text: String,
    columns: Vec<String>,
}

/// What `RETURN` becomes: the `SELECT` list, the column names, `BIND`s for
/// computed group keys, and the modifiers after the pattern.
struct Projected {
    select: String,
    columns: Vec<String>,
    binds: Vec<String>,
    tail: Vec<String>,
}

#[derive(Debug, Clone)]
enum VarKind {
    /// A node, first bound by MATCH block `block`.
    Node { block: usize },
    /// An edge: its predicate as a SPARQL term (`?e` or `<iri>`).
    Edge { ty: String },
    /// A LET value.
    Value,
}

/// One MATCH statement on its way to SPARQL.
#[derive(Default)]
struct Block<'q> {
    optional: bool,
    /// `VALUES` lines, first.
    values: Vec<String>,
    /// Triple patterns, paths and groups.
    patterns: Vec<String>,
    /// Filters still to translate (element and MATCH `WHERE`s).
    filter_exprs: Vec<&'q Expr>,
    /// Filters already in SPARQL.
    filters: Vec<String>,
    /// Variables some pattern of this block binds.
    mentioned: HashSet<String>,
    /// Node variables this block binds first.
    owned: Vec<String>,
}

enum Piece {
    Block(usize),
    Bind(String),
    Filter(String),
}

struct Part1<'s, 'v, 'a> {
    sh: &'s mut Shared<'v, 'a>,
    vars: HashMap<String, VarKind>,
    /// User variables in the order they appear (for `RETURN *`).
    order: Vec<String>,
    /// Every SPARQL variable the pattern uses.
    used: HashSet<String>,
    fresh: usize,
    /// `(variable, predicate IRI)` → its SPARQL variable, in first-use order.
    props: Vec<((String, String), String)>,
    required: HashSet<(String, String)>,
}

impl<'s, 'v, 'a> Part1<'s, 'v, 'a> {
    fn new(sh: &'s mut Shared<'v, 'a>) -> Self {
        Part1 {
            sh,
            vars: HashMap::new(),
            order: Vec::new(),
            used: HashSet::new(),
            fresh: 0,
            props: Vec::new(),
            required: HashSet::new(),
        }
    }

    fn fresh(&mut self, stem: &str) -> String {
        loop {
            self.fresh += 1;
            let v = format!("__{stem}{}", self.fresh);
            if self.used.insert(v.clone()) {
                return v;
            }
        }
    }

    fn user_var(&mut self, name: &str) -> Result<(), GqlError> {
        if name.starts_with("__") {
            return Err(unsupported(format!(
                "variable '{name}': names starting with __ are reserved"
            )));
        }
        if name.is_empty() || !name.chars().all(|c| c.is_alphanumeric() || c == '_') {
            return Err(unsupported(format!(
                "variable '{name}' must be letters, digits and _ only"
            )));
        }
        self.used.insert(name.to_string());
        Ok(())
    }

    fn prop_var(&self, var: &str, iri: &str) -> Option<&String> {
        self.props
            .iter()
            .find(|((v, p), _)| v == var && p == iri)
            .map(|(_, s)| s)
    }

    // ------------------------------------------------------------ pass A

    /// Declare every variable, in statement order.
    fn declare(&mut self, part: &Part) -> Result<(), GqlError> {
        let mut block = 0;
        for st in &part.stmts {
            match st {
                Stmt::Match { paths, .. } => {
                    for p in paths {
                        self.declare_node(&p.first, block)?;
                        for (e, n) in &p.steps {
                            self.declare_edge(e)?;
                            self.declare_node(n, block)?;
                        }
                    }
                    block += 1;
                }
                Stmt::Let(binds) => {
                    for (v, _) in binds {
                        if self.vars.contains_key(v) {
                            return Err(unsupported(format!("LET {v}: '{v}' is already bound")));
                        }
                        self.user_var(v)?;
                        self.vars.insert(v.clone(), VarKind::Value);
                        self.order.push(v.clone());
                    }
                }
                Stmt::Filter(_) => {}
            }
        }
        Ok(())
    }

    fn declare_node(&mut self, n: &NodePat, block: usize) -> Result<(), GqlError> {
        let Some(v) = &n.var else { return Ok(()) };
        match self.vars.get(v) {
            None => {
                self.user_var(v)?;
                self.vars.insert(v.clone(), VarKind::Node { block });
                self.order.push(v.clone());
                Ok(())
            }
            Some(VarKind::Node { .. }) => Ok(()),
            Some(VarKind::Edge { .. }) => Err(unsupported(format!(
                "'{v}' is an edge variable and cannot also be a node"
            ))),
            Some(VarKind::Value) => Err(unsupported(format!(
                "'{v}' is a LET value and cannot also be a node"
            ))),
        }
    }

    fn declare_edge(&mut self, e: &EdgePat) -> Result<(), GqlError> {
        let Some(v) = &e.var else { return Ok(()) };
        if self.vars.contains_key(v) {
            return Err(unsupported(format!(
                "'{v}' is used for two elements; an edge variable can be used once"
            )));
        }
        if e.quant.is_some() {
            return Err(unsupported(format!(
                "-[{v}…]-> with a quantifier: a variable on a repeated edge would be a list of \
                 edges, which is not supported. Drop the variable"
            )));
        }
        self.user_var(v)?;
        let ty = match &e.labels {
            Some(LabelExpr::All(names)) if names.len() == 1 => {
                format!("<{}>", self.sh.resolve(Kind::Edge, &names[0])?)
            }
            _ => format!("?{v}"),
        };
        self.vars.insert(v.clone(), VarKind::Edge { ty });
        Ok(())
    }

    // ------------------------------------------------------------ pass B

    /// Give every `n.p` its SPARQL variable, and note the ones a block's own
    /// `WHERE` makes required.
    fn collect_props(&mut self, part: &Part) -> Result<(), GqlError> {
        let mut refs: Vec<(String, Name)> = Vec::new();
        let mut push = |e: &Expr| {
            let mut v = Vec::new();
            e.props(&mut v);
            refs.extend(v.into_iter().map(|(a, b)| (a.to_string(), b.clone())));
        };
        let mut block = 0;
        let mut strict: Vec<(usize, String, Name)> = Vec::new();
        for st in &part.stmts {
            match st {
                Stmt::Match { paths, filter, .. } => {
                    let mut own: Vec<&Expr> = Vec::new();
                    for p in paths {
                        let nodes = std::iter::once(&p.first).chain(p.steps.iter().map(|(_, n)| n));
                        for n in nodes {
                            if let Some(f) = &n.filter {
                                own.push(f);
                            }
                            for (_, val) in &n.props {
                                push(val);
                            }
                        }
                        for (e, _) in &p.steps {
                            if let Some(f) = &e.filter {
                                own.push(f);
                            }
                        }
                    }
                    if let Some(f) = filter {
                        own.push(f);
                    }
                    for f in own {
                        push(f);
                        let mut conj = Vec::new();
                        split_and(f, &mut conj);
                        for c in conj {
                            for (v, n) in null_rejecting(c) {
                                strict.push((block, v.to_string(), n.clone()));
                            }
                        }
                    }
                    block += 1;
                }
                Stmt::Filter(e) => push(e),
                Stmt::Let(binds) => binds.iter().for_each(|(_, e)| push(e)),
            }
        }
        if let Projection::Items(items) = &part.projection {
            items.iter().for_each(|i| push(&i.expr));
        }
        part.group_by.iter().for_each(&mut push);
        part.order_by.iter().for_each(|s| push(&s.expr));

        for (v, name) in refs {
            let iri = match self.vars.get(&v) {
                Some(VarKind::Node { .. }) => self.sh.resolve(Kind::Property, &name)?,
                Some(VarKind::Edge { .. }) => {
                    return Err(unsupported(format!(
                        "{v}.{}: edge properties are not supported; an RDF triple has no \
                         properties of its own",
                        name_text(&name)
                    )))
                }
                Some(VarKind::Value) => {
                    return Err(unsupported(format!(
                        "{v}.{}: '{v}' is a LET value, not a node",
                        name_text(&name)
                    )))
                }
                None => return Err(unknown_var(&v)),
            };
            if self.prop_var(&v, &iri).is_some() {
                continue;
            }
            let stem = format!("{v}_{}", sanitize(local_name(&iri)));
            let mut var = stem.clone();
            let mut k = 1;
            while self.used.contains(&var) {
                k += 1;
                var = format!("{stem}_{k}");
            }
            self.used.insert(var.clone());
            self.props.push(((v, iri), var));
        }
        for (block, v, name) in strict {
            if let Some(VarKind::Node { block: owner }) = self.vars.get(&v) {
                if *owner == block {
                    let iri = self.sh.resolve(Kind::Property, &name)?;
                    self.required.insert((v, iri));
                }
            }
        }
        Ok(())
    }

    // ------------------------------------------------------------ pass C

    fn run(mut self, part: &Part) -> Result<PartOut, GqlError> {
        self.declare(part)?;
        self.collect_props(part)?;

        let mut blocks: Vec<Block> = Vec::new();
        let mut pieces = Vec::new();
        for st in &part.stmts {
            match st {
                Stmt::Match {
                    optional,
                    paths,
                    filter,
                } => {
                    let idx = blocks.len();
                    let mut b = Block {
                        optional: *optional,
                        ..Block::default()
                    };
                    for p in paths {
                        self.path(&mut b, p)?;
                    }
                    if let Some(f) = filter {
                        b.filter_exprs.push(f);
                    }
                    b.owned = self
                        .order
                        .iter()
                        .filter(|v| matches!(self.vars.get(*v), Some(VarKind::Node { block }) if *block == idx))
                        .cloned()
                        .collect();
                    blocks.push(b);
                    pieces.push(Piece::Block(idx));
                }
                Stmt::Let(binds) => {
                    for (v, e) in binds {
                        no_aggregate(e, "LET")?;
                        let s = self.expr(e, None)?;
                        pieces.push(Piece::Bind(format!("BIND({s} AS ?{v})")));
                    }
                }
                Stmt::Filter(e) => {
                    no_aggregate(e, "FILTER")?;
                    let s = self.expr(e, None)?;
                    pieces.push(Piece::Filter(format!("FILTER({s})")));
                }
            }
        }

        // Properties, then nodes no pattern binds, then the filters.
        for idx in 0..blocks.len() {
            let owned = blocks[idx].owned.clone();
            let mut optional_props = Vec::new();
            for v in &owned {
                let mine: Vec<(String, String)> = self
                    .props
                    .iter()
                    .filter(|((pv, _), _)| pv == v)
                    .map(|((_, iri), var)| (iri.clone(), var.clone()))
                    .collect();
                for (iri, var) in mine {
                    let line = format!("?{v} <{iri}> ?{var} .");
                    if self.required.contains(&(v.clone(), iri)) {
                        blocks[idx].patterns.push(line);
                        blocks[idx].mentioned.insert(v.clone());
                    } else {
                        optional_props.push(format!("OPTIONAL {{ {line} }}"));
                    }
                }
            }
            for v in &owned {
                let later_required = blocks[idx + 1..]
                    .iter()
                    .any(|b| !b.optional && b.mentioned.contains(v));
                if blocks[idx].mentioned.contains(v) || later_required {
                    continue;
                }
                let pinned = blocks[idx]
                    .filter_exprs
                    .iter()
                    .find_map(|f| pinned_iri(f, v))
                    .map(str::to_string);
                let lines = match pinned {
                    Some(iri) => {
                        check_iri(&iri)?;
                        let (s, p, o) = (self.fresh("s"), self.fresh("p"), self.fresh("o"));
                        vec![
                            format!("VALUES ?{v} {{ <{iri}> }}"),
                            format!(
                                "FILTER EXISTS {{ {{ ?{v} ?{p} ?{o} }} UNION {{ ?{s} ?{p} ?{v} }} }}"
                            ),
                        ]
                    }
                    None => vec![self.every_node(v)],
                };
                let b = &mut blocks[idx];
                for l in lines {
                    if l.starts_with("VALUES") {
                        b.values.push(l);
                    } else if l.starts_with("FILTER") {
                        b.filters.push(l);
                    } else {
                        b.patterns.push(l);
                    }
                }
                b.mentioned.insert(v.clone());
            }
            blocks[idx].patterns.extend(optional_props);
            let exprs = std::mem::take(&mut blocks[idx].filter_exprs);
            for f in exprs {
                no_aggregate(f, "WHERE")?;
                let s = self.expr(f, None)?;
                blocks[idx].filters.push(format!("FILTER({s})"));
            }
        }

        // The body.
        let mut body: Vec<String> = Vec::new();
        for piece in pieces {
            match piece {
                Piece::Block(idx) => {
                    let b = &blocks[idx];
                    let lines: Vec<&String> = b
                        .values
                        .iter()
                        .chain(&b.patterns)
                        .chain(&b.filters)
                        .collect();
                    if b.optional {
                        body.push("OPTIONAL {".into());
                        body.extend(lines.into_iter().map(|l| format!("  {l}")));
                        body.push("}".into());
                    } else {
                        body.extend(lines.into_iter().cloned());
                    }
                }
                Piece::Bind(s) | Piece::Filter(s) => body.push(s),
            }
        }
        let Projected {
            select,
            columns,
            binds,
            tail,
        } = self.projection(part)?;
        body.extend(binds);
        if let Some(g) = &part.graph {
            let iri = self.sh.resolve(Kind::Graph, g)?;
            let mut inner = vec![format!("GRAPH <{iri}> {{")];
            inner.extend(body.into_iter().map(|l| format!("  {l}")));
            inner.push("}".into());
            body = inner;
        }

        let mut text = String::new();
        let _ = writeln!(text, "SELECT {select} WHERE {{");
        for l in body {
            let _ = writeln!(text, "  {l}");
        }
        text.push('}');
        for t in tail {
            text.push('\n');
            text.push_str(&t);
        }
        Ok(PartOut { text, columns })
    }

    // ----------------------------------------------------------- patterns

    fn node_term(&mut self, b: &mut Block<'_>, n: &NodePat) -> Result<String, GqlError> {
        let v = match &n.var {
            Some(v) => v.clone(),
            None => self.fresh("n"),
        };
        if let Some(labels) = &n.labels {
            let tp = self.sh.type_pred();
            match labels {
                LabelExpr::All(names) => {
                    for name in names {
                        let c = self.sh.resolve(Kind::Class, name)?;
                        b.patterns.push(format!("?{v} <{tp}> <{c}> ."));
                    }
                }
                LabelExpr::Any(names) => {
                    let mut branches = Vec::new();
                    for name in names {
                        let c = self.sh.resolve(Kind::Class, name)?;
                        branches.push(format!("{{ ?{v} <{tp}> <{c}> }}"));
                    }
                    b.patterns.push(format!(
                        "{{ SELECT DISTINCT ?{v} WHERE {{ {} }} }}",
                        branches.join(" UNION ")
                    ));
                }
            }
            b.mentioned.insert(v.clone());
        }
        for (key, val) in &n.props {
            let p = self.sh.resolve(Kind::Property, key)?;
            match constant(val)? {
                Some(term) => b.patterns.push(format!("?{v} <{p}> {term} .")),
                None => {
                    no_aggregate(val, "a property map")?;
                    let x = self.fresh("v");
                    let e = self.expr(val, None)?;
                    b.patterns.push(format!("?{v} <{p}> ?{x} ."));
                    b.filters.push(format!("FILTER(?{x} = {e})"));
                }
            }
            b.mentioned.insert(v.clone());
        }
        Ok(v)
    }

    /// A pattern binding `v` to every node once: each subject, and each object
    /// that is not a literal.
    fn every_node(&mut self, v: &str) -> String {
        let (s, p, o) = (self.fresh("s"), self.fresh("p"), self.fresh("o"));
        format!(
            "{{ SELECT DISTINCT ?{v} WHERE {{ {{ ?{v} ?{p} ?{o} }} UNION {{ ?{s} ?{p} ?{v} FILTER(!isLiteral(?{v})) }} }} }}"
        )
    }

    fn path<'q>(&mut self, b: &mut Block<'q>, p: &'q PathPat) -> Result<(), GqlError> {
        let mut left = self.node_term(b, &p.first)?;
        if let Some(f) = &p.first.filter {
            b.filter_exprs.push(f);
        }
        // `()` alone: every node, under a name nothing else can see.
        let first = &p.first;
        if p.steps.is_empty()
            && first.var.is_none()
            && first.labels.is_none()
            && first.props.is_empty()
        {
            let all = self.every_node(&left);
            b.patterns.push(all);
            b.mentioned.insert(left.clone());
        }
        for (e, n) in &p.steps {
            let right = self.node_term(b, n)?;
            if let Some(f) = &n.filter {
                b.filter_exprs.push(f);
            }
            self.edge(b, e, &left, &right)?;
            if let Some(f) = &e.filter {
                b.filter_exprs.push(f);
            }
            left = right;
        }
        Ok(())
    }

    fn edge(&mut self, b: &mut Block<'_>, e: &EdgePat, l: &str, r: &str) -> Result<(), GqlError> {
        if e.has_props {
            return Err(unsupported(
                "edge properties ({…} on an edge) are not supported; an RDF triple has no \
                 properties of its own",
            ));
        }
        let preds: Option<Vec<String>> = match &e.labels {
            None => None,
            Some(LabelExpr::All(names)) if names.len() == 1 => {
                Some(vec![self.sh.resolve(Kind::Edge, &names[0])?])
            }
            Some(LabelExpr::All(_)) => {
                return Err(unsupported(
                    "an edge with two labels (A&B): an RDF triple has one predicate. Use A|B for either",
                ))
            }
            Some(LabelExpr::Any(names)) => Some(
                names
                    .iter()
                    .map(|n| self.sh.resolve(Kind::Edge, n))
                    .collect::<Result<_, _>>()?,
            ),
        };
        b.mentioned.insert(l.to_string());
        b.mentioned.insert(r.to_string());
        let (s, o) = match e.dir {
            Dir::Left => (r, l),
            _ => (l, r),
        };
        let alt = |ps: &[String]| -> String {
            if ps.len() == 1 {
                format!("<{}>", ps[0])
            } else {
                format!(
                    "({})",
                    ps.iter()
                        .map(|p| format!("<{p}>"))
                        .collect::<Vec<_>>()
                        .join("|")
                )
            }
        };

        if let Some(q) = e.quant {
            let base = match &preds {
                None => format!("!<{NONE_IRI}>"),
                Some(ps) => alt(ps),
            };
            let step = if e.dir == Dir::Any {
                format!("({base}|^{base})")
            } else {
                format!("({base})")
            };
            let path = quantified(&step, q)?;
            b.patterns.push(format!("?{s} {path} ?{o} ."));
            if preds.is_none() {
                b.filters.push(format!("FILTER(!isLiteral(?{o}))"));
            }
            return Ok(());
        }

        // The predicate as a term, or a path when it is one of several and
        // nothing names it.
        let (term, is_path) = match (&e.var, &preds) {
            (Some(v), None) => (format!("?{v}"), false),
            (Some(_), Some(ps)) if ps.len() == 1 => (format!("<{}>", ps[0]), false),
            (Some(v), Some(ps)) => {
                b.values.push(format!(
                    "VALUES ?{v} {{ {} }}",
                    ps.iter()
                        .map(|p| format!("<{p}>"))
                        .collect::<Vec<_>>()
                        .join(" ")
                ));
                (format!("?{v}"), false)
            }
            (None, None) => (format!("?{}", self.fresh("p")), false),
            (None, Some(ps)) => (alt(ps), ps.len() > 1),
        };
        if let Some(v) = &e.var {
            b.mentioned.insert(v.clone());
        }
        let not_lit = |x: &str| {
            if preds.is_none() {
                format!(" FILTER(!isLiteral(?{x}))")
            } else {
                String::new()
            }
        };
        match e.dir {
            Dir::Any if is_path => b.patterns.push(format!("?{l} ({term}|^{term}) ?{r} .")),
            Dir::Any => b.patterns.push(format!(
                "{{ ?{l} {term} ?{r} .{} }} UNION {{ ?{r} {term} ?{l} .{} }}",
                not_lit(r),
                not_lit(l)
            )),
            _ => {
                b.patterns.push(format!("?{s} {term} ?{o} ."));
                if preds.is_none() {
                    b.filters.push(format!("FILTER(!isLiteral(?{o}))"));
                }
            }
        }
        Ok(())
    }

    // --------------------------------------------------------- projection

    /// `SELECT` clause, column names, and the modifiers after `}`.
    fn projection(&mut self, part: &Part) -> Result<Projected, GqlError> {
        let items: Vec<ReturnItem> = match &part.projection {
            Projection::Items(items) => items.clone(),
            Projection::Star => {
                let vars: Vec<String> = self
                    .order
                    .iter()
                    .filter(|v| !matches!(self.vars.get(*v), Some(VarKind::Edge { .. })))
                    .cloned()
                    .collect();
                if vars.is_empty() {
                    return Err(unsupported("RETURN * with no variables to return"));
                }
                vars.into_iter()
                    .map(|v| ReturnItem {
                        expr: Expr::Var(v),
                        alias: None,
                    })
                    .collect()
            }
        };

        // Column names.
        let mut cols: Vec<String> = Vec::new();
        let mut exprs: Vec<String> = Vec::new();
        for item in &items {
            if let Expr::Var(v) = &item.expr {
                if let Some(VarKind::Edge { .. }) = self.vars.get(v) {
                    return Err(unsupported(format!(
                        "RETURN {v}: an RDF edge has no identity of its own; RETURN type({v}) for its predicate"
                    )));
                }
            }
            let e = self.expr(&item.expr, None)?;
            let natural = match &item.expr {
                Expr::Var(v) => Some(v.clone()),
                Expr::Prop(..) => e.strip_prefix('?').map(str::to_string),
                _ => None,
            };
            let col = match (&item.alias, &natural) {
                (Some(a), _) => {
                    if !a.chars().all(|c| c.is_alphanumeric() || c == '_') || a.is_empty() {
                        return Err(unsupported(format!(
                            "column name '{a}' must be letters, digits and _ only"
                        )));
                    }
                    if cols.contains(a) {
                        return Err(unsupported(format!("two columns are named '{a}'")));
                    }
                    if self.used.contains(a) && e != format!("?{a}") {
                        return Err(unsupported(format!(
                            "AS {a}: '{a}' is already a variable of the pattern; pick another name"
                        )));
                    }
                    a.clone()
                }
                (None, Some(n)) if !cols.contains(n) => n.clone(),
                _ => {
                    let stem = auto_name(&item.expr);
                    let mut c = stem.clone();
                    let mut k = 1;
                    while cols.contains(&c) || self.used.contains(&c) {
                        k += 1;
                        c = format!("{stem}_{k}");
                    }
                    c
                }
            };
            cols.push(col);
            exprs.push(e);
        }

        let grouped = items.iter().any(|i| i.expr.has_aggregate())
            || !part.group_by.is_empty()
            || part.order_by.iter().any(|s| s.expr.has_aggregate());
        let mut select = Vec::new();
        let mut group = Vec::new();
        let mut binds = Vec::new();
        if grouped {
            let mut is_key = vec![false; items.len()];
            if part.group_by.is_empty() {
                for (k, item) in items.iter().enumerate() {
                    is_key[k] = !item.expr.has_aggregate();
                }
            } else {
                for g in &part.group_by {
                    let hit = items.iter().enumerate().position(|(k, item)| {
                        matches!(g, Expr::Var(n) if *n == cols[k]) || item.expr == *g
                    });
                    match hit {
                        Some(k) => is_key[k] = true,
                        None => {
                            no_aggregate(g, "GROUP BY")?;
                            let s = self.expr(g, None)?;
                            group.push(if s.starts_with('?') {
                                s
                            } else {
                                format!("({s})")
                            });
                        }
                    }
                }
            }
            for (k, item) in items.iter().enumerate() {
                let simple = exprs[k] == format!("?{}", cols[k]);
                if is_key[k] {
                    if item.expr.has_aggregate() {
                        return Err(unsupported(format!(
                            "GROUP BY {}: an aggregate cannot be a group key",
                            cols[k]
                        )));
                    }
                    // A computed key is bound in the pattern and grouped by
                    // name: SPARQL parsers disagree on `GROUP BY (e AS ?v)`.
                    if !simple {
                        binds.push(format!("BIND({} AS ?{})", exprs[k], cols[k]));
                    }
                    group.push(format!("?{}", cols[k]));
                    select.push(format!("?{}", cols[k]));
                } else if item.expr.has_aggregate() {
                    select.push(format!("({} AS ?{})", exprs[k], cols[k]));
                } else {
                    return Err(unsupported(format!(
                        "RETURN {}: with an aggregate, every other column must be in GROUP BY",
                        cols[k]
                    )));
                }
            }
        } else {
            for k in 0..items.len() {
                if exprs[k] == format!("?{}", cols[k]) {
                    select.push(exprs[k].clone());
                } else {
                    select.push(format!("({} AS ?{})", exprs[k], cols[k]));
                }
            }
        }

        let mut tail = Vec::new();
        if !group.is_empty() {
            tail.push(format!("GROUP BY {}", group.join(" ")));
        }
        if !part.order_by.is_empty() {
            let named: HashMap<String, String> =
                cols.iter().map(|c| (c.clone(), c.clone())).collect();
            let mut keys = Vec::new();
            for s in &part.order_by {
                let e = match items.iter().position(|i| i.expr == s.expr) {
                    Some(k) => format!("?{}", cols[k]),
                    None => self.expr(&s.expr, Some(&named))?,
                };
                keys.push(if s.desc {
                    format!("DESC({e})")
                } else {
                    format!("ASC({e})")
                });
            }
            tail.push(format!("ORDER BY {}", keys.join(" ")));
        }
        if let Some(n) = part.offset {
            tail.push(format!("OFFSET {n}"));
        }
        if let Some(n) = part.limit {
            tail.push(format!("LIMIT {n}"));
        }
        let mut head = String::new();
        if part.distinct {
            head.push_str("DISTINCT ");
        }
        head.push_str(&select.join(" "));
        Ok(Projected {
            select: head,
            columns: cols,
            binds,
            tail,
        })
    }

    // -------------------------------------------------------- expressions

    /// `columns`: names a bare variable may refer to (ORDER BY sees RETURN's).
    fn expr(
        &mut self,
        e: &Expr,
        columns: Option<&HashMap<String, String>>,
    ) -> Result<String, GqlError> {
        Ok(match e {
            Expr::Lit(Lit::Null) => {
                return Err(unsupported(
                    "NULL as a value is not supported; test for it with IS NULL / IS NOT NULL",
                ))
            }
            Expr::Lit(l) => lit(l),
            Expr::Iri(i) => {
                check_iri(i)?;
                format!("<{i}>")
            }
            Expr::Var(v) => {
                if let Some(c) = columns.and_then(|m| m.get(v)) {
                    return Ok(format!("?{c}"));
                }
                match self.vars.get(v) {
                    Some(VarKind::Node { .. }) | Some(VarKind::Value) => format!("?{v}"),
                    Some(VarKind::Edge { .. }) => {
                        return Err(unsupported(format!(
                            "'{v}' is an edge: compare its predicate with type({v})"
                        )))
                    }
                    None => return Err(unknown_var(v)),
                }
            }
            Expr::Prop(v, n) => {
                let iri = self.sh.resolve(Kind::Property, n)?;
                match self.prop_var(v, &iri) {
                    Some(p) => format!("?{p}"),
                    None => return Err(unknown_var(v)),
                }
            }
            Expr::Not(x) => format!("!({})", self.expr(x, columns)?),
            Expr::Neg(x) => format!("-({})", self.expr(x, columns)?),
            Expr::Bin(op, a, b) => {
                let (x, y) = (self.expr(a, columns)?, self.expr(b, columns)?);
                match op {
                    BinOp::Or => format!("({x} || {y})"),
                    BinOp::And => format!("({x} && {y})"),
                    BinOp::Xor => format!("(({x} || {y}) && !({x} && {y}))"),
                    BinOp::Eq => format!("({x} = {y})"),
                    BinOp::Ne => format!("({x} != {y})"),
                    BinOp::Lt => format!("({x} < {y})"),
                    BinOp::Le => format!("({x} <= {y})"),
                    BinOp::Gt => format!("({x} > {y})"),
                    BinOp::Ge => format!("({x} >= {y})"),
                    BinOp::Add => format!("({x} + {y})"),
                    BinOp::Sub => format!("({x} - {y})"),
                    BinOp::Mul => format!("({x} * {y})"),
                    BinOp::Div => format!("({x} / {y})"),
                    BinOp::Concat => format!("CONCAT(STR({x}), STR({y}))"),
                    BinOp::StartsWith => format!("STRSTARTS(STR({x}), STR({y}))"),
                    BinOp::EndsWith => format!("STRENDS(STR({x}), STR({y}))"),
                    BinOp::Contains => format!("CONTAINS(STR({x}), STR({y}))"),
                }
            }
            Expr::IsNull(x, null) => {
                let s = self.expr(x, columns)?;
                let bound = if s.starts_with('?')
                    && s[1..].chars().all(|c| c.is_alphanumeric() || c == '_')
                {
                    format!("BOUND({s})")
                } else {
                    format!("!sameTerm(COALESCE({s}, <{NONE_IRI}>), <{NONE_IRI}>)")
                };
                if *null {
                    format!("!{bound}")
                } else {
                    bound
                }
            }
            Expr::In(x, list) => {
                if list.is_empty() {
                    return Ok("false".into());
                }
                let s = self.expr(x, columns)?;
                let items = list
                    .iter()
                    .map(|i| self.expr(i, columns))
                    .collect::<Result<Vec<_>, _>>()?;
                format!("({s} IN ({}))", items.join(", "))
            }
            Expr::CountStar => "COUNT(*)".into(),
            Expr::Agg {
                func,
                distinct,
                arg,
            } => {
                if arg.has_aggregate() {
                    return Err(unsupported(
                        "an aggregate inside an aggregate is not supported",
                    ));
                }
                let a = self.expr(arg, columns)?;
                let d = if *distinct { "DISTINCT " } else { "" };
                format!("{}({d}{a})", func.to_ascii_uppercase())
            }
            Expr::Call(name, args) => self.call(name, args, columns)?,
        })
    }

    fn call(
        &mut self,
        name: &str,
        args: &[Expr],
        columns: Option<&HashMap<String, String>>,
    ) -> Result<String, GqlError> {
        let arity = |n: usize| -> Result<(), GqlError> {
            if args.len() == n {
                Ok(())
            } else {
                Err(GqlError::Syntax {
                    offset: 0,
                    message: format!("{name}() takes {n} argument(s), got {}", args.len()),
                })
            }
        };
        if name == "type" {
            arity(1)?;
            return match &args[0] {
                Expr::Var(v) => match self.vars.get(v) {
                    Some(VarKind::Edge { ty }) => Ok(ty.clone()),
                    Some(_) => Err(unsupported(format!("type({v}): '{v}' is not an edge"))),
                    None => Err(unknown_var(v)),
                },
                _ => Err(unsupported("type() takes an edge variable")),
            };
        }
        if matches!(name, "labels" | "label") {
            return Err(unsupported(
                "labels() is not supported; match the class instead: (n:Person), or a type edge",
            ));
        }
        let mut a = Vec::new();
        for x in args {
            a.push(self.expr(x, columns)?);
        }
        let one = |f: &str| -> Result<String, GqlError> {
            arity(1)?;
            Ok(format!("{f}({})", a[0]))
        };
        match name {
            "upper" | "toupper" => one("UCASE"),
            "lower" | "tolower" => one("LCASE"),
            "char_length" | "character_length" => {
                arity(1)?;
                Ok(format!("STRLEN(STR({}))", a[0]))
            }
            "abs" => one("ABS"),
            "ceil" | "ceiling" => one("CEIL"),
            "floor" => one("FLOOR"),
            "round" => one("ROUND"),
            "str" | "tostring" | "element_id" | "id" => one("STR"),
            "lang" => one("LANG"),
            "trim" | "btrim" => {
                arity(1)?;
                Ok(format!(r#"REPLACE(STR({}), "^\\s+|\\s+$", "")"#, a[0]))
            }
            "ltrim" => {
                arity(1)?;
                Ok(format!(r#"REPLACE(STR({}), "^\\s+", "")"#, a[0]))
            }
            "rtrim" => {
                arity(1)?;
                Ok(format!(r#"REPLACE(STR({}), "\\s+$", "")"#, a[0]))
            }
            "left" => {
                arity(2)?;
                Ok(format!("SUBSTR(STR({}), 1, {})", a[0], a[1]))
            }
            "right" => {
                arity(2)?;
                Ok(format!(
                    "SUBSTR(STR({0}), STRLEN(STR({0})) - ({1}) + 1)",
                    a[0], a[1]
                ))
            }
            "substring" => match a.len() {
                2 => Ok(format!("SUBSTR(STR({}), ({}) + 1)", a[0], a[1])),
                3 => Ok(format!("SUBSTR(STR({}), ({}) + 1, {})", a[0], a[1], a[2])),
                _ => arity(3).map(|_| String::new()),
            },
            "coalesce" => {
                if a.is_empty() {
                    return arity(1).map(|_| String::new());
                }
                Ok(format!("COALESCE({})", a.join(", ")))
            }
            other => Err(unsupported(format!("function {other}() is not supported"))),
        }
    }
}

fn unknown_var(v: &str) -> GqlError {
    unsupported(format!("unknown variable '{v}'"))
}

fn no_aggregate(e: &Expr, place: &str) -> Result<(), GqlError> {
    if e.has_aggregate() {
        Err(unsupported(format!(
            "aggregates are only allowed in RETURN and ORDER BY, not in {place}"
        )))
    } else {
        Ok(())
    }
}

fn name_text(n: &Name) -> String {
    match n {
        Name::Bare(s) => s.clone(),
        Name::Written(s) => format!("`{s}`"),
    }
}

fn sanitize(s: &str) -> String {
    let out: String = s
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if out.is_empty() {
        "p".into()
    } else {
        out
    }
}

fn auto_name(e: &Expr) -> String {
    match e {
        Expr::CountStar => "count".into(),
        Expr::Agg { func, .. } => func.clone(),
        Expr::Call(name, _) => sanitize(name),
        _ => "expr".into(),
    }
}

fn split_and<'e>(e: &'e Expr, out: &mut Vec<&'e Expr>) {
    match e {
        Expr::Bin(BinOp::And, a, b) => {
            split_and(a, out);
            split_and(b, out);
        }
        other => out.push(other),
    }
}

/// The `v.p` a conjunct fails without: operands of a comparison.
fn null_rejecting(c: &Expr) -> Vec<(&str, &Name)> {
    fn strict<'e>(e: &'e Expr, out: &mut Vec<(&'e str, &'e Name)>) {
        match e {
            Expr::Prop(v, n) => out.push((v, n)),
            Expr::Neg(x) => strict(x, out),
            Expr::Bin(BinOp::Add | BinOp::Sub | BinOp::Mul | BinOp::Div | BinOp::Concat, a, b) => {
                strict(a, out);
                strict(b, out);
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    match c {
        Expr::Bin(
            BinOp::Eq
            | BinOp::Ne
            | BinOp::Lt
            | BinOp::Le
            | BinOp::Gt
            | BinOp::Ge
            | BinOp::StartsWith
            | BinOp::EndsWith
            | BinOp::Contains,
            a,
            b,
        ) => {
            strict(a, &mut out);
            strict(b, &mut out);
        }
        Expr::In(x, _) => strict(x, &mut out),
        Expr::IsNull(x, false) => strict(x, &mut out),
        _ => {}
    }
    out
}

/// `v = <iri>` (or `<iri> = v`) among the conjuncts of `f`.
fn pinned_iri<'e>(f: &'e Expr, v: &str) -> Option<&'e str> {
    let mut conj = Vec::new();
    split_and(f, &mut conj);
    conj.into_iter().find_map(|c| match c {
        Expr::Bin(BinOp::Eq, a, b) => match (a.as_ref(), b.as_ref()) {
            (Expr::Var(x), Expr::Iri(i)) | (Expr::Iri(i), Expr::Var(x)) if x == v => {
                Some(i.as_str())
            }
            _ => None,
        },
        _ => None,
    })
}

/// A property-map value that is an RDF term already.
fn constant(e: &Expr) -> Result<Option<String>, GqlError> {
    Ok(match e {
        Expr::Lit(Lit::Null) => {
            return Err(unsupported(
                "{k: NULL} is not supported; use WHERE n.k IS NULL",
            ))
        }
        Expr::Lit(l) => Some(lit(l)),
        Expr::Iri(i) => {
            check_iri(i)?;
            Some(format!("<{i}>"))
        }
        Expr::Neg(x) => match x.as_ref() {
            Expr::Lit(Lit::Int(n)) | Expr::Lit(Lit::Num(n)) => Some(format!("-{n}")),
            _ => None,
        },
        _ => None,
    })
}

fn lit(l: &Lit) -> String {
    match l {
        Lit::Str(s) => quote(s),
        Lit::Int(n) | Lit::Num(n) => n.clone(),
        Lit::Bool(b) => b.to_string(),
        Lit::Typed(dt, s) => format!("{}^^<{dt}>", quote(s)),
        Lit::Null => String::new(),
    }
}

fn quote(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A repeated step as a SPARQL property path.
fn quantified(step: &str, q: Quant) -> Result<String, GqlError> {
    let seq = |n: u32| vec![step; n as usize].join("/");
    Ok(match (q.min, q.max) {
        (0, Some(0)) => {
            return Err(unsupported(
                "{0}: an edge repeated zero times matches nothing",
            ))
        }
        (0, Some(1)) => format!("{step}?"),
        (0, None) => format!("{step}*"),
        (1, None) => format!("{step}+"),
        (m, None) => format!("{}/{step}+", seq(m - 1)),
        (m, Some(n)) if m == n => {
            if n > MAX_BOUND {
                return Err(unsupported(format!(
                    "{{{n}}}: at most {MAX_BOUND} repetitions"
                )));
            }
            seq(n)
        }
        (m, Some(n)) => {
            if n > MAX_BOUND {
                return Err(unsupported(format!(
                    "{{{m},{n}}}: a bounded quantifier goes up to {MAX_BOUND}; use + or * for more"
                )));
            }
            let mut alts = Vec::new();
            let mut from = m;
            if m == 0 {
                alts.push(format!("{step}?"));
                from = 2;
            }
            for k in from.max(1)..=n {
                alts.push(if k == 1 {
                    step.to_string()
                } else {
                    format!("({})", seq(k))
                });
            }
            format!("({})", alts.join("|"))
        }
    })
}
