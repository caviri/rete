//! The GQL subset this module reads, as data.

/// A label, edge label or property name as written.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) enum Name {
    /// `Person`, `knows`: looked up in the file.
    Bare(String),
    /// `` `http://…` ``, `` `schema:Person` ``: an IRI, or a well-known prefixed
    /// name, written out.
    Written(String),
}

/// A conjunction (`A&B`, or Cypher's `:A:B`) or a disjunction (`A|B`) of labels.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum LabelExpr {
    All(Vec<Name>),
    Any(Vec<Name>),
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct NodePat {
    pub var: Option<String>,
    pub labels: Option<LabelExpr>,
    pub props: Vec<(Name, Expr)>,
    pub filter: Option<Expr>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Dir {
    /// `-[…]->`, `->`
    Right,
    /// `<-[…]-`, `<-`
    Left,
    /// `-[…]-`, `~[…]~`, `-`, `~`: either way round.
    Any,
}

/// How many times an edge repeats: `{min,max}`, `max = None` for unbounded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Quant {
    pub min: u32,
    pub max: Option<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct EdgePat {
    pub var: Option<String>,
    pub labels: Option<LabelExpr>,
    pub dir: Dir,
    pub quant: Option<Quant>,
    pub has_props: bool,
    pub filter: Option<Expr>,
}

/// `(a)-[…]->(b)<-[…]-(c)`: a first node and `(edge, node)` steps.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct PathPat {
    pub first: NodePat,
    pub steps: Vec<(EdgePat, NodePat)>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Stmt {
    Match {
        optional: bool,
        paths: Vec<PathPat>,
        filter: Option<Expr>,
    },
    Filter(Expr),
    Let(Vec<(String, Expr)>),
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct ReturnItem {
    pub expr: Expr,
    pub alias: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Projection {
    Star,
    Items(Vec<ReturnItem>),
}

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Sort {
    pub expr: Expr,
    pub desc: bool,
}

/// One linear query: statements, then `RETURN` and its modifiers.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Part {
    pub graph: Option<Name>,
    pub stmts: Vec<Stmt>,
    pub distinct: bool,
    pub projection: Projection,
    pub group_by: Vec<Expr>,
    pub order_by: Vec<Sort>,
    pub offset: Option<u64>,
    pub limit: Option<u64>,
}

/// Linear queries joined by `UNION` (`all` = `UNION ALL`, keep duplicates).
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Query {
    pub first: Part,
    pub rest: Vec<(bool, Part)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BinOp {
    Or,
    Xor,
    And,
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Add,
    Sub,
    Mul,
    Div,
    Concat,
    StartsWith,
    EndsWith,
    Contains,
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Lit {
    Str(String),
    Int(String),
    Num(String),
    Bool(bool),
    Null,
    /// `DATE '…'`, `DATETIME '…'`, `TIME '…'`, `DURATION '…'`: (xsd type, text).
    Typed(&'static str, String),
}

#[derive(Debug, Clone, PartialEq)]
pub(super) enum Expr {
    Lit(Lit),
    Iri(String),
    Var(String),
    Prop(String, Name),
    Not(Box<Expr>),
    Neg(Box<Expr>),
    Bin(BinOp, Box<Expr>, Box<Expr>),
    IsNull(Box<Expr>, bool),
    In(Box<Expr>, Vec<Expr>),
    /// A function call; the name is lower-cased.
    Call(String, Vec<Expr>),
    /// `count(*)`.
    CountStar,
    /// `count(DISTINCT x)`, `sum(DISTINCT x)`, …
    Agg {
        func: String,
        distinct: bool,
        arg: Box<Expr>,
    },
}

/// The aggregate functions, as GQL names them.
pub(super) const AGGREGATES: [&str; 5] = ["count", "sum", "avg", "min", "max"];

impl Expr {
    pub fn has_aggregate(&self) -> bool {
        match self {
            Expr::CountStar | Expr::Agg { .. } => true,
            Expr::Lit(_) | Expr::Iri(_) | Expr::Var(_) | Expr::Prop(..) => false,
            Expr::Not(e) | Expr::Neg(e) | Expr::IsNull(e, _) => e.has_aggregate(),
            Expr::Bin(_, a, b) => a.has_aggregate() || b.has_aggregate(),
            Expr::In(e, list) => e.has_aggregate() || list.iter().any(Expr::has_aggregate),
            Expr::Call(_, args) => args.iter().any(Expr::has_aggregate),
        }
    }

    /// Every `var.prop` in this expression, in order.
    pub fn props<'a>(&'a self, out: &mut Vec<(&'a str, &'a Name)>) {
        match self {
            Expr::Prop(v, n) => out.push((v, n)),
            Expr::Lit(_) | Expr::Iri(_) | Expr::Var(_) | Expr::CountStar => {}
            Expr::Not(e) | Expr::Neg(e) | Expr::IsNull(e, _) => e.props(out),
            Expr::Agg { arg, .. } => arg.props(out),
            Expr::Bin(_, a, b) => {
                a.props(out);
                b.props(out);
            }
            Expr::In(e, list) => {
                e.props(out);
                list.iter().for_each(|x| x.props(out));
            }
            Expr::Call(_, args) => args.iter().for_each(|x| x.props(out)),
        }
    }
}
