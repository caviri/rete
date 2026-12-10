//! Differential test of the join planner: random BGP + OPTIONAL + FILTER +
//! UNION + MINUS + VALUES + GRAPH + LIMIT/ORDER BY queries over random small
//! graphs, answered by the engine under every join path and by a deliberately
//! naive evaluator written here from the algebra of the SPARQL specification
//! (nested loops over the quads, nothing planned, nothing indexed).
//!
//! Results are compared as multisets, and as sequences under ORDER BY. A fixed
//! seed makes a run repeatable; `RETE_DIFF_CASES=20000` runs more cases and
//! `RETE_DIFF_SEED=n` starts from another seed. A failure prints the case's own
//! seed, the data and the query.
//!
//! The graphs are tiny, so the planner's size thresholds are forced
//! ([`rete_core::bgp::with_forced_plan`]): each query runs once under the
//! defaults and once under each setting that sends every join down another
//! path (scan and hash, probe, stream, probe a left side seeded by its rows).

use rete_core::bgp::with_forced_plan;
use rete_core::ingest::{assemble_dataset, parse_statements};
use rete_core::{eval_query_with, QueryOpts, QueryOutput, Rete};
use std::collections::BTreeMap;

// ---------------------------------------------------------------- randomness

struct Rng(u64);

impl Rng {
    fn new(seed: u64) -> Self {
        Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ 0xD1B5_4A32_D192_ED03)
    }
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn chance(&mut self, percent: usize) -> bool {
        self.below(100) < percent
    }
    fn pick(&mut self, xs: &[&'static str]) -> &'static str {
        xs[self.below(xs.len())]
    }
}

// --------------------------------------------------------------------- terms

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Debug)]
enum T {
    Iri(String),
    Lit(String),
    Bn(String),
    Q(Box<(T, T, T)>),
}

impl T {
    fn token(&self) -> String {
        match self {
            T::Iri(i) => format!("<http://ex/{i}>"),
            T::Lit(l) => format!("\"{l}\""),
            T::Bn(b) => format!("_:{b}"),
            T::Q(q) => format!("<< {} {} {} >>", q.0.token(), q.1.token(), q.2.token()),
        }
    }
}

impl T {
    /// The spelling a result carries: a quoted triple without the inner spaces.
    fn result(&self) -> String {
        match self {
            T::Q(q) => format!("<<{} {} {}>>", q.0.result(), q.1.result(), q.2.result()),
            other => other.token(),
        }
    }
}

type Sol = BTreeMap<String, T>;

const ENT: &[&str] = &["a", "b", "c", "d", "e", "f"];
const PRED: &[&str] = &["p0", "p1", "p2", "p3"];
const LITS: &[&str] = &["x", "y", "z"];
const BNS: &[&str] = &["b0", "b1"];
const GRAPHS: &[&str] = &["g0", "g1"];

fn ent(n: &str) -> T {
    T::Iri(n.to_string())
}

// --------------------------------------------------------------------- data

#[derive(Clone)]
struct Quad {
    s: T,
    p: T,
    o: T,
    g: Option<String>,
}

fn gen_data(rng: &mut Rng) -> Vec<Quad> {
    let n = 4 + rng.below(36);
    let mut out: Vec<Quad> = Vec::new();
    // A hub makes shared variables meet often: a few subjects and objects get
    // most of the triples.
    let hubs = 2 + rng.below(3);
    let subj = |rng: &mut Rng| -> T {
        if rng.chance(8) {
            T::Bn(rng.pick(BNS).to_string())
        } else if rng.chance(60) {
            ent(ENT[rng.below(hubs)])
        } else {
            ent(rng.pick(ENT))
        }
    };
    for _ in 0..n {
        let s = subj(rng);
        let p = ent(rng.pick(PRED));
        let o = if rng.chance(25) {
            T::Lit(rng.pick(LITS).to_string())
        } else if rng.chance(10) {
            T::Bn(rng.pick(BNS).to_string())
        } else {
            subj(rng)
        };
        let g = rng.chance(25).then(|| rng.pick(GRAPHS).to_string());
        let q = Quad { s, p, o, g };
        if true {
            out.push(q);
        }
    }
    // Quoted subjects (RDF-star): `<< s p o >> :q x`.
    if rng.chance(40) {
        for _ in 0..1 + rng.below(4) {
            let inner = (subj(rng), ent(rng.pick(PRED)), subj(rng));
            // A quoted triple's own parts must not be blank nodes in a
            // subject-less position of the surface syntax.
            if matches!(inner.0, T::Bn(_)) || matches!(inner.2, T::Bn(_)) {
                continue;
            }
            let o = if rng.chance(50) {
                T::Lit(rng.pick(LITS).to_string())
            } else {
                ent(rng.pick(ENT))
            };
            out.push(Quad {
                s: T::Q(Box::new(inner)),
                p: ent("q"),
                o,
                g: None,
            });
        }
    }
    // RDF is a set.
    let mut seen = std::collections::BTreeSet::new();
    out.retain(|q| seen.insert((q.s.clone(), q.p.clone(), q.o.clone(), q.g.clone())));
    out
}

fn nquads(data: &[Quad]) -> String {
    let mut s = String::new();
    for q in data {
        s.push_str(&format!("{} {} {}", q.s.token(), q.p.token(), q.o.token()));
        if let Some(g) = &q.g {
            s.push_str(&format!(" <http://ex/{g}>"));
        }
        s.push_str(" .\n");
    }
    s
}

fn open(data: &[Quad]) -> Rete {
    let text = nquads(data);
    let quads = parse_statements(&text, "nq").expect("the data parses");
    let (bytes, _) = assemble_dataset(quads, &[]);
    Rete::open(&bytes).expect("opens")
}

// ------------------------------------------------------------------- queries

#[derive(Clone, Debug)]
enum PT {
    Var(String),
    Const(T),
    Quoted(Box<(PT, PT, PT)>),
}

impl PT {
    fn text(&self) -> String {
        match self {
            PT::Var(v) => format!("?{v}"),
            PT::Const(c) => c.token(),
            PT::Quoted(q) => format!("<< {} {} {} >>", q.0.text(), q.1.text(), q.2.text()),
        }
    }
}

#[derive(Clone, Debug)]
struct TP(PT, PT, PT);

#[derive(Clone, Debug)]
enum E {
    Eq(PT, PT),
    Ne(PT, PT),
    Bound(String),
    IsIri(String),
    IsLit(String),
    IsBlank(String),
    Not(Box<E>),
    And(Box<E>, Box<E>),
    Or(Box<E>, Box<E>),
}

impl E {
    fn text(&self) -> String {
        match self {
            E::Eq(a, b) => format!("({} = {})", a.text(), b.text()),
            E::Ne(a, b) => format!("({} != {})", a.text(), b.text()),
            E::Bound(v) => format!("BOUND(?{v})"),
            E::IsIri(v) => format!("isIRI(?{v})"),
            E::IsLit(v) => format!("isLiteral(?{v})"),
            E::IsBlank(v) => format!("isBlank(?{v})"),
            E::Not(e) => format!("!({})", e.text()),
            E::And(a, b) => format!("({} && {})", a.text(), b.text()),
            E::Or(a, b) => format!("({} || {})", a.text(), b.text()),
        }
    }
}

#[derive(Clone, Debug)]
enum GRef {
    Name(String),
    Var(String),
}

#[derive(Clone, Debug)]
enum Elem {
    Triples(Vec<TP>),
    Optional(Group),
    Union(Group, Group),
    Minus(Group),
    Filter(E),
    Values(Vec<String>, Vec<Vec<Option<T>>>),
    Graph(GRef, Group),
    Nested(Group),
}

#[derive(Clone, Debug, Default)]
struct Group(Vec<Elem>);

impl Group {
    fn text(&self) -> String {
        let mut s = String::from("{ ");
        for e in &self.0 {
            match e {
                Elem::Triples(tps) => {
                    for t in tps {
                        s.push_str(&format!("{} {} {} . ", t.0.text(), t.1.text(), t.2.text()));
                    }
                }
                Elem::Optional(g) => s.push_str(&format!("OPTIONAL {} ", g.text())),
                Elem::Union(a, b) => s.push_str(&format!("{} UNION {} ", a.text(), b.text())),
                Elem::Minus(g) => s.push_str(&format!("MINUS {} ", g.text())),
                Elem::Filter(f) => s.push_str(&format!("FILTER ({}) ", f.text())),
                Elem::Values(vars, rows) => {
                    let vs: Vec<String> = vars.iter().map(|v| format!("?{v}")).collect();
                    s.push_str(&format!("VALUES ({}) {{ ", vs.join(" ")));
                    for r in rows {
                        let cells: Vec<String> = r
                            .iter()
                            .map(|c| c.as_ref().map_or("UNDEF".into(), T::token))
                            .collect();
                        s.push_str(&format!("({}) ", cells.join(" ")));
                    }
                    s.push_str("} ");
                }
                Elem::Graph(g, inner) => {
                    let name = match g {
                        GRef::Name(n) => format!("<http://ex/{n}>"),
                        GRef::Var(v) => format!("?{v}"),
                    };
                    s.push_str(&format!("GRAPH {name} {} ", inner.text()));
                }
                Elem::Nested(g) => s.push_str(&format!("{} ", g.text())),
            }
        }
        s.push('}');
        s
    }
}

const VARS: &[&str] = &["v0", "v1", "v2", "v3", "v4"];

struct Gen<'a> {
    rng: &'a mut Rng,
    quoted: bool,
}

impl Gen<'_> {
    fn var(&mut self) -> String {
        let n = if self.rng.chance(70) { 3 } else { VARS.len() };
        VARS[self.rng.below(n)].to_string()
    }

    fn node(&mut self, allow_lit: bool) -> PT {
        if self.rng.chance(65) {
            PT::Var(self.var())
        } else if allow_lit && self.rng.chance(25) {
            PT::Const(T::Lit(self.rng.pick(LITS).to_string()))
        } else {
            PT::Const(ent(self.rng.pick(ENT)))
        }
    }

    fn tp(&mut self) -> TP {
        let s = if self.quoted && self.rng.chance(20) {
            let inner = (self.node(false), self.pred(), self.node(true));
            PT::Quoted(Box::new(inner))
        } else {
            self.node(false)
        };
        // A pattern with a quoted subject is about `:q`.
        let p = if matches!(s, PT::Quoted(_)) && self.rng.chance(70) {
            PT::Const(ent("q"))
        } else {
            self.pred()
        };
        TP(s, p, self.node(true))
    }

    fn pred(&mut self) -> PT {
        if self.rng.chance(12) {
            PT::Var(self.var())
        } else {
            PT::Const(ent(self.rng.pick(PRED)))
        }
    }

    fn expr(&mut self, depth: usize) -> E {
        match self.rng.below(if depth == 0 { 7 } else { 10 }) {
            0 => E::Eq(PT::Var(self.var()), PT::Var(self.var())),
            1 => E::Ne(PT::Var(self.var()), PT::Var(self.var())),
            2 => E::Eq(PT::Var(self.var()), PT::Const(ent(self.rng.pick(ENT)))),
            3 => E::Bound(self.var()),
            4 => E::IsIri(self.var()),
            5 => E::IsLit(self.var()),
            6 => E::IsBlank(self.var()),
            7 => E::Not(Box::new(self.expr(depth - 1))),
            8 => E::And(
                Box::new(self.expr(depth - 1)),
                Box::new(self.expr(depth - 1)),
            ),
            _ => E::Or(
                Box::new(self.expr(depth - 1)),
                Box::new(self.expr(depth - 1)),
            ),
        }
    }

    fn triples(&mut self) -> Elem {
        let n = 1 + self.rng.below(3);
        Elem::Triples((0..n).map(|_| self.tp()).collect())
    }

    fn group(&mut self, depth: usize, in_graph: bool) -> Group {
        let mut g = Group::default();
        g.0.push(self.triples());
        for _ in 0..self.rng.below(4) {
            let k = self.rng.below(100);
            let e = if depth == 0 || k < 30 {
                if self.rng.chance(50) {
                    self.triples()
                } else {
                    Elem::Filter(self.expr(2))
                }
            } else if k < 62 {
                Elem::Optional(self.group(depth - 1, in_graph))
            } else if k < 74 {
                Elem::Union(
                    self.group(depth - 1, in_graph),
                    self.group(depth - 1, in_graph),
                )
            } else if k < 80 {
                Elem::Minus(self.group(depth - 1, in_graph))
            } else if k < 88 {
                self.values()
            } else if k < 95 && !in_graph {
                let r = if self.rng.chance(50) {
                    GRef::Name(self.rng.pick(GRAPHS).to_string())
                } else {
                    GRef::Var(self.var())
                };
                Elem::Graph(r, self.group(depth - 1, true))
            } else {
                Elem::Nested(self.group(depth - 1, in_graph))
            };
            g.0.push(e);
        }
        g
    }

    fn values(&mut self) -> Elem {
        let nv = 1 + self.rng.below(2);
        let mut vars: Vec<String> = Vec::new();
        while vars.len() < nv {
            let v = self.var();
            if !vars.contains(&v) {
                vars.push(v);
            }
        }
        let rows = (0..1 + self.rng.below(3))
            .map(|_| {
                vars.iter()
                    .map(|_| {
                        if self.rng.chance(20) {
                            None
                        } else if self.rng.chance(20) {
                            Some(T::Lit(self.rng.pick(LITS).to_string()))
                        } else {
                            Some(ent(self.rng.pick(ENT)))
                        }
                    })
                    .collect()
            })
            .collect();
        Elem::Values(vars, rows)
    }
}

#[derive(Clone, Debug)]
struct Query {
    quoted: bool,
    distinct: bool,
    /// `None` is `SELECT *`.
    project: Option<Vec<String>>,
    group: Group,
    order: bool,
    limit: Option<usize>,
    offset: Option<usize>,
}

fn scope_vars(g: &Group, out: &mut Vec<String>) {
    let mut add = |v: &str, out: &mut Vec<String>| {
        if !out.iter().any(|x| x == v) {
            out.push(v.to_string());
        }
    };
    fn pt(p: &PT, out: &mut Vec<String>, add: &mut dyn FnMut(&str, &mut Vec<String>)) {
        match p {
            PT::Var(v) => add(v, out),
            PT::Const(_) => {}
            PT::Quoted(q) => {
                pt(&q.0, out, add);
                pt(&q.1, out, add);
                pt(&q.2, out, add);
            }
        }
    }
    for e in &g.0 {
        match e {
            Elem::Triples(tps) => {
                for t in tps {
                    pt(&t.0, out, &mut add);
                    pt(&t.1, out, &mut add);
                    pt(&t.2, out, &mut add);
                }
            }
            Elem::Optional(g) | Elem::Nested(g) => scope_vars(g, out),
            Elem::Union(a, b) => {
                scope_vars(a, out);
                scope_vars(b, out);
            }
            Elem::Minus(_) | Elem::Filter(_) => {}
            Elem::Values(vars, _) => {
                for v in vars {
                    add(v, out);
                }
            }
            Elem::Graph(r, g) => {
                if let GRef::Var(v) = r {
                    add(v, out);
                }
                scope_vars(g, out);
            }
        }
    }
}

fn gen_query(rng: &mut Rng) -> Query {
    let quoted = rng.chance(25);
    let mut gen = Gen { rng, quoted };
    let group = gen.group(2, false);
    let mut scope = Vec::new();
    scope_vars(&group, &mut scope);
    let rng = gen.rng;
    let project = if scope.is_empty() || rng.chance(25) {
        None
    } else {
        let mut v: Vec<String> = scope.iter().filter(|_| rng.chance(75)).cloned().collect();
        if v.is_empty() {
            v.push(scope[0].clone());
        }
        Some(v)
    };
    let order = rng.chance(25);
    let limited = rng.chance(25);
    Query {
        quoted,
        distinct: rng.chance(25),
        project,
        group,
        order,
        limit: limited.then(|| rng.below(8)),
        offset: (limited && rng.chance(40)).then(|| rng.below(4)),
    }
}

impl Query {
    fn vars(&self) -> Vec<String> {
        match &self.project {
            Some(p) => p.clone(),
            None => {
                let mut s = Vec::new();
                scope_vars(&self.group, &mut s);
                s
            }
        }
    }

    fn text(&self) -> String {
        let mut s = String::new();
        if self.quoted {
            s.push_str("VERSION \"1.1\" ");
        }
        s.push_str("SELECT ");
        if self.distinct {
            s.push_str("DISTINCT ");
        }
        match &self.project {
            Some(p) => {
                let vs: Vec<String> = p.iter().map(|v| format!("?{v}")).collect();
                s.push_str(&vs.join(" "));
            }
            None => s.push('*'),
        }
        s.push_str(" WHERE ");
        s.push_str(&self.group.text());
        if self.order {
            let vs: Vec<String> = self.vars().iter().map(|v| format!("?{v}")).collect();
            if !vs.is_empty() {
                s.push_str(&format!(" ORDER BY {}", vs.join(" ")));
            }
        }
        if let Some(l) = self.limit {
            s.push_str(&format!(" LIMIT {l}"));
        }
        if let Some(o) = self.offset {
            s.push_str(&format!(" OFFSET {o}"));
        }
        s
    }
}

// ------------------------------------------------------------ naive evaluator

struct Naive<'a> {
    data: &'a [Quad],
}

fn unify(p: &PT, t: &T, sol: &mut Sol) -> bool {
    match p {
        PT::Var(v) => match sol.get(v) {
            Some(x) => x == t,
            None => {
                sol.insert(v.clone(), t.clone());
                true
            }
        },
        PT::Const(c) => c == t,
        PT::Quoted(q) => match t {
            T::Q(d) => unify(&q.0, &d.0, sol) && unify(&q.1, &d.1, sol) && unify(&q.2, &d.2, sol),
            _ => false,
        },
    }
}

fn compatible(a: &Sol, b: &Sol) -> bool {
    a.iter().all(|(k, v)| b.get(k).is_none_or(|w| w == v))
}

fn merge(a: &Sol, b: &Sol) -> Sol {
    let mut m = a.clone();
    m.extend(b.iter().map(|(k, v)| (k.clone(), v.clone())));
    m
}

fn join(a: &[Sol], b: &[Sol]) -> Vec<Sol> {
    let mut out = Vec::new();
    for x in a {
        for y in b {
            if compatible(x, y) {
                out.push(merge(x, y));
            }
        }
    }
    out
}

/// Three-valued: `None` is an error.
fn ebv(e: &E, s: &Sol) -> Option<bool> {
    let term = |p: &PT| -> Option<T> {
        match p {
            PT::Var(v) => s.get(v).cloned(),
            PT::Const(c) => Some(c.clone()),
            PT::Quoted(_) => None,
        }
    };
    match e {
        E::Eq(a, b) => Some(term(a)? == term(b)?),
        E::Ne(a, b) => Some(term(a)? != term(b)?),
        E::Bound(v) => Some(s.contains_key(v)),
        E::IsIri(v) => Some(matches!(s.get(v)?, T::Iri(_))),
        E::IsLit(v) => Some(matches!(s.get(v)?, T::Lit(_))),
        E::IsBlank(v) => Some(matches!(s.get(v)?, T::Bn(_))),
        E::Not(x) => ebv(x, s).map(|b| !b),
        E::And(a, b) => match (ebv(a, s), ebv(b, s)) {
            (Some(false), _) | (_, Some(false)) => Some(false),
            (Some(true), Some(true)) => Some(true),
            _ => None,
        },
        E::Or(a, b) => match (ebv(a, s), ebv(b, s)) {
            (Some(true), _) | (_, Some(true)) => Some(true),
            (Some(false), Some(false)) => Some(false),
            _ => None,
        },
    }
}

impl Naive<'_> {
    fn graph_quads<'q>(&'q self, g: &Option<String>) -> impl Iterator<Item = &'q Quad> {
        let g = g.clone();
        self.data.iter().filter(move |q| q.g == g)
    }

    fn eval(&self, g: &Group, active: &Option<String>) -> Vec<Sol> {
        let mut acc: Vec<Sol> = vec![Sol::new()];
        let mut filters: Vec<&E> = Vec::new();
        for e in &g.0 {
            match e {
                Elem::Triples(tps) => {
                    for tp in tps {
                        let mut next = Vec::new();
                        for sol in &acc {
                            for q in self.graph_quads(active) {
                                let mut s2 = sol.clone();
                                if unify(&tp.0, &q.s, &mut s2)
                                    && unify(&tp.1, &q.p, &mut s2)
                                    && unify(&tp.2, &q.o, &mut s2)
                                {
                                    next.push(s2);
                                }
                            }
                        }
                        acc = next;
                    }
                }
                Elem::Optional(og) => {
                    // The group's own filters are the join's condition.
                    let (inner, cond) = split_filters(og);
                    let right = self.eval(&inner, active);
                    let mut next = Vec::new();
                    for l in &acc {
                        let mut any = false;
                        for r in &right {
                            if compatible(l, r) {
                                let m = merge(l, r);
                                if cond.iter().all(|f| ebv(f, &m) == Some(true)) {
                                    any = true;
                                    next.push(m);
                                }
                            }
                        }
                        if !any {
                            next.push(l.clone());
                        }
                    }
                    acc = next;
                }
                Elem::Union(a, b) => {
                    let mut u = self.eval(a, active);
                    u.extend(self.eval(b, active));
                    acc = join(&acc, &u);
                }
                Elem::Minus(mg) => {
                    let right = self.eval(mg, active);
                    acc.retain(|l| {
                        !right
                            .iter()
                            .any(|r| l.keys().any(|k| r.contains_key(k)) && compatible(l, r))
                    });
                }
                Elem::Filter(f) => filters.push(f),
                Elem::Values(vars, rows) => {
                    let sols: Vec<Sol> = rows
                        .iter()
                        .map(|r| {
                            vars.iter()
                                .zip(r)
                                .filter_map(|(v, c)| c.clone().map(|c| (v.clone(), c)))
                                .collect()
                        })
                        .collect();
                    acc = join(&acc, &sols);
                }
                Elem::Graph(r, inner) => {
                    let mut sols: Vec<Sol> = Vec::new();
                    match r {
                        GRef::Name(n) => sols = self.eval(inner, &Some(n.clone())),
                        GRef::Var(v) => {
                            let mut names: Vec<String> =
                                self.data.iter().filter_map(|q| q.g.clone()).collect();
                            names.sort();
                            names.dedup();
                            for n in names {
                                for mut s in self.eval(inner, &Some(n.clone())) {
                                    match s.get(v) {
                                        Some(x) if *x != ent(&n) => continue,
                                        _ => {
                                            s.insert(v.clone(), ent(&n));
                                            sols.push(s);
                                        }
                                    }
                                }
                            }
                        }
                    }
                    acc = join(&acc, &sols);
                }
                Elem::Nested(ng) => {
                    let sols = self.eval(ng, active);
                    acc = join(&acc, &sols);
                }
            }
        }
        acc.retain(|s| filters.iter().all(|f| ebv(f, s) == Some(true)));
        acc
    }
}

fn split_filters(g: &Group) -> (Group, Vec<E>) {
    let mut rest = Group::default();
    let mut fs = Vec::new();
    for e in &g.0 {
        match e {
            Elem::Filter(f) => fs.push(f.clone()),
            other => rest.0.push(other.clone()),
        }
    }
    (rest, fs)
}

// ------------------------------------------------------------------ comparing

fn row_key(vars: &[String], s: &BTreeMap<String, String>) -> String {
    let mut v: Vec<&String> = vars.iter().collect();
    v.sort();
    v.iter()
        .map(|k| match s.get(*k) {
            Some(t) => format!("{k}={t}"),
            None => format!("{k}=-"),
        })
        .collect::<Vec<_>>()
        .join(" ; ")
}

/// SPARQL's order of terms in ORDER BY: unbound, blank nodes, IRIs, literals.
fn order_rank(t: Option<&String>) -> (u8, String) {
    match t {
        None => (0, String::new()),
        Some(t) if t.starts_with("_:") => (1, t.clone()),
        Some(t) if t.starts_with("<<") => (1, t.clone()),
        Some(t) if t.starts_with('<') => (2, t.clone()),
        Some(t) => (3, t.clone()),
    }
}

struct Expect {
    /// Every row of the whole answer (before LIMIT/OFFSET), as keys.
    all: Vec<String>,
    /// The rows in ORDER BY order, when the order is fully determined.
    ordered: Option<Vec<String>>,
    /// How many rows the answer has after OFFSET and LIMIT.
    len: usize,
    distinct_or_plain_sorted: Vec<String>,
}

fn expected(q: &Query, data: &[Quad]) -> Expect {
    let naive = Naive { data };
    let vars = q.vars();
    let sols = naive.eval(&q.group, &None);
    let mut rows: Vec<BTreeMap<String, String>> = sols
        .iter()
        .map(|s| {
            vars.iter()
                .filter_map(|v| s.get(v).map(|t| (v.clone(), t.result())))
                .collect()
        })
        .collect();
    if q.distinct {
        let mut seen = std::collections::BTreeSet::new();
        rows.retain(|r| seen.insert(row_key(&vars, r)));
    }
    // The order is checked only where it is total: no quoted triples (their
    // order is the engine's own).
    let mut ordered = None;
    let untotal = rows.iter().any(|r| {
        r.values()
            .any(|t| t.starts_with("<<") || t.starts_with("_:"))
    });
    if q.order && !vars.is_empty() && !untotal {
        let mut o = rows.clone();
        o.sort_by(|a, b| {
            for v in &vars {
                let c = order_rank(a.get(v)).cmp(&order_rank(b.get(v)));
                if c != std::cmp::Ordering::Equal {
                    return c;
                }
            }
            std::cmp::Ordering::Equal
        });
        ordered = Some(o);
    }
    let keys = |rs: &[BTreeMap<String, String>]| -> Vec<String> {
        rs.iter().map(|r| row_key(&vars, r)).collect()
    };
    let all_rows = keys(&rows);
    let offset = q.offset.unwrap_or(0);
    let take = |n: usize| -> usize {
        let after = n.saturating_sub(offset);
        q.limit.map_or(after, |l| after.min(l))
    };
    let len = take(rows.len());
    let ordered = ordered.map(|o| {
        let k = keys(&o);
        k.into_iter().skip(offset).take(len).collect::<Vec<_>>()
    });
    let mut sorted = all_rows.clone();
    sorted.sort();
    Expect {
        all: all_rows,
        ordered,
        len,
        distinct_or_plain_sorted: sorted,
    }
}

fn check(q: &Query, data: &[Quad], rete: &Rete, label: &str) -> Result<(), String> {
    let text = q.text();
    let out = eval_query_with(rete, &text, QueryOpts::default())
        .map_err(|e| format!("{label}: the engine failed: {e}"))?;
    let QueryOutput::Select(_, rows) = out else {
        return Err("not a SELECT".into());
    };
    let vars = q.vars();
    let got: Vec<String> = rows.iter().map(|r| row_key(&vars, r)).collect();
    let want = expected(q, data);
    let bounded = q.limit.is_some() || q.offset.is_some();
    if got.len() != want.len {
        return Err(format!(
            "{label}: {} rows, the naive evaluator has {}",
            got.len(),
            want.len
        ));
    }
    if !bounded {
        let mut g = got.clone();
        g.sort();
        if g != want.distinct_or_plain_sorted {
            return Err(format!(
                "{label}: different rows\n engine: {g:#?}\n naive:  {:#?}",
                want.distinct_or_plain_sorted
            ));
        }
    } else {
        // A bounded answer without a total order is any sub-multiset.
        let mut pool = want.all.clone();
        for r in &got {
            match pool.iter().position(|x| x == r) {
                Some(i) => {
                    pool.swap_remove(i);
                }
                None => return Err(format!("{label}: a row the naive answer lacks: {r}")),
            }
        }
    }
    if let Some(o) = &want.ordered {
        if &got != o {
            return Err(format!(
                "{label}: different order\n engine: {got:#?}\n naive:  {o:#?}"
            ));
        }
    }
    Ok(())
}

/// The planner settings every query is answered under: the defaults, and each
/// that sends the joins down one path.
const PLANS: &[(&str, f64, f64, f64, f64)] = &[
    ("default", f64::NAN, 0.0, 0.0, 0.0),
    // (name, probe_floor, probe_ratio, stream_seed, hash_build)
    ("scan+hash", f64::MAX, 16.0, f64::MAX, f64::MAX),
    ("probe", 0.0, 1.0, f64::MAX, f64::MAX),
    ("probe eagerly", 0.0, 0.001, f64::MAX, f64::MAX),
    ("stream+hash", f64::MAX, 16.0, 0.0, f64::MAX),
    ("stream+probe", 0.0, 1.0, 0.0, 0.0),
];

fn run_case(seed: u64) -> Result<(), String> {
    let mut rng = Rng::new(seed);
    let data = gen_data(&mut rng);
    let rete = open(&data);
    let n_queries = 3;
    for qi in 0..n_queries {
        let q = gen_query(&mut rng);
        for &(name, floor, ratio, stream, hash) in PLANS {
            let r = if floor.is_nan() {
                check(&q, &data, &rete, name)
            } else {
                with_forced_plan(floor, ratio, stream, hash, || check(&q, &data, &rete, name))
            };
            if let Err(e) = r {
                return Err(format!(
                    "seed {seed}, query {qi}\n{e}\nquery: {}\ndata:\n{}",
                    q.text(),
                    nquads(&data)
                ));
            }
        }
    }
    Ok(())
}

fn env_u64(name: &str, default: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

#[test]
fn the_planner_agrees_with_the_naive_evaluator() {
    let cases = env_u64("RETE_DIFF_CASES", 2000);
    let seed0 = env_u64("RETE_DIFF_SEED", 20_261_209);
    let mut failures: Vec<String> = Vec::new();
    for i in 0..cases {
        if let Err(e) = run_case(seed0 + i) {
            failures.push(e);
            if failures.len() >= 3 {
                break;
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{} of the first {cases} cases differ:\n\n{}",
        failures.len(),
        failures.join("\n\n")
    );
}
