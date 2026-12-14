"""Query local and remote ``.rete`` graph files with SPARQL.

A ``.rete`` file is a single, immutable, range-queryable RDF graph file: put it
on any HTTP host that supports ``Range`` requests and query it directly — no
server, no database. This package binds the same Rust engine that powers the
rete CLI and the browser playground.

    import rete_graph as rete

    g = rete.open("data/example.rete")                     # local file (lazy)
    g = rete.open("https://example.org/data.rete")         # remote (HTTP range)
    g = rete.open(rete.build(ntriples_text))               # in-memory build

    rows = g.query("SELECT ?s ?label WHERE { ?s rdfs:label ?label } LIMIT 10")
    for row in rows:
        print(row["s"].value, row["label"].to_python())
"""

from __future__ import annotations

import io
import json
import os
import sys
import warnings
from dataclasses import dataclass
from typing import Any, Dict, Iterator, List, Mapping, NamedTuple, Optional, Sequence, Tuple, Union

from . import _rete

__version__ = _rete.__version__
#: Version of the Rust engine compiled into this wheel. Tracks `__version__`'s
#: major.minor; the patch components move independently.
__engine_version__ = _rete.__engine_version__
#: The engine features compiled into this wheel. A native wheel lists
#: ``parallel`` (builds and dictionary decodes use every core; cap them with
#: ``RAYON_NUM_THREADS``) and ``http`` (the CLI's range reader behind
#: ``open(url)``); a Pyodide wheel lists neither.
__engine_features__ = tuple(_rete.__engine_features__)

#: Raised by :class:`LocalGraph` when another process held the write lock for
#: the whole 5 s wait. A ``RuntimeError``; retrying later is safe.
BusyError = _rete.BusyError
EditLimitError = _rete.EditLimitError
QueryBudgetError = _rete.QueryBudgetError
__all__ = [
    "open",
    "open_local",
    "LocalGraph",
    "UpdateReceipt",
    "BusyError",
    "EditLimitError",
    "QueryBudgetError",
    "build",
    "build_record",
    "verify",
    "Builder",
    "Graph",
    "federate",
    "Federation",
    "Term",
    "DEFAULT_GRAPH",
    "EdgeSet",
    "EdgeChunks",
    "Csr",
    "CsrArrow",
    "QueryEdges",
    "NO_NODE",
]


class _DefaultGraph:
    """Sentinel for ``graph=``: *the unnamed default graph only*.

    ``graph=None`` means "the whole dataset" (default graph + every named
    graph), so the default graph on its own needs a value of its own —
    :data:`DEFAULT_GRAPH`.
    """

    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - cosmetic
        return "rete_graph.DEFAULT_GRAPH"


#: Pass as ``graph=`` to restrict to the unnamed default graph (see
#: :meth:`Graph.iter_quads`).
DEFAULT_GRAPH = _DefaultGraph()

#: Quads resolved per underlying Rust call by :meth:`Graph.iter_quads` and
#: :meth:`Graph.to_nquads` — the memory ceiling of both. Defined by the
#: binding so the two cannot drift apart.
_BATCH = _rete.DUMP_BATCH

#: Serialized N-Quads lines :meth:`Graph.to_nquads` joins per ``write`` call.
#: Deliberately small and independent of ``batch_size``: joining only exists to
#: amortize write calls, and it costs a temporary as large as the run itself,
#: so a big buffer would inflate peak memory for no throughput.
_NQ_WRITE_LINES = 1024

_XSD = "http://www.w3.org/2001/XMLSchema#"
_INT_TYPES = frozenset(
    _XSD + t
    for t in (
        "integer", "long", "int", "short", "byte",
        "nonNegativeInteger", "nonPositiveInteger", "negativeInteger",
        "positiveInteger", "unsignedLong", "unsignedInt", "unsignedShort",
        "unsignedByte",
    )
)
_FLOAT_TYPES = frozenset(_XSD + t for t in ("decimal", "double", "float"))


@dataclass(frozen=True)
class Term:
    """One RDF term from a query solution.

    ``kind`` is ``"iri"``, ``"literal"``, ``"bnode"`` or ``"triple"`` (an
    RDF 1.2 triple term or RDF-star quoted triple, kept in its stored ``<<s p o>>`` form). ``value`` is
    the IRI, the literal's lexical form, the blank-node label, or the quoted
    triple text.
    """

    kind: str
    value: str
    datatype: Optional[str] = None
    lang: Optional[str] = None

    @staticmethod
    def parse(token: str) -> "Term":
        """Parse an N-Triples-style term token as emitted by the engine."""
        if token.startswith("<<"):
            return Term("triple", token)
        if token.startswith("<") and token.endswith(">"):
            return Term("iri", token[1:-1])
        if token.startswith("_:"):
            return Term("bnode", token)
        if token.startswith('"'):
            return _parse_literal(token)
        # Not a recognized token shape (shouldn't happen); keep it verbatim.
        return Term("literal", token)

    def to_python(self) -> Any:
        """The closest Python value: int/float/bool for the common XSD types,
        otherwise the string ``value`` (dates and times stay strings)."""
        if self.kind == "literal" and self.datatype:
            if self.datatype in _INT_TYPES:
                return int(self.value)
            if self.datatype in _FLOAT_TYPES:
                return float(self.value)
            if self.datatype == _XSD + "boolean":
                return self.value == "true"
        return self.value

    @property
    def n3(self) -> str:
        """The term back in N-Triples surface form."""
        if self.kind == "iri":
            return f"<{self.value}>"
        if self.kind in ("bnode", "triple"):
            return self.value
        body = (
            self.value.replace("\\", "\\\\")
            .replace('"', '\\"')
            .replace("\n", "\\n")
            .replace("\r", "\\r")
        )
        if self.lang:
            return f'"{body}"@{self.lang}'
        if self.datatype:
            return f'"{body}"^^<{self.datatype}>'
        return f'"{body}"'

    def __str__(self) -> str:
        return self.value


def _unescape(s: str) -> str:
    """Resolve N-Triples escape sequences in a literal body."""
    if "\\" not in s:
        return s
    out: List[str] = []
    i, n = 0, len(s)
    simple = {"t": "\t", "b": "\b", "n": "\n", "r": "\r", "f": "\f",
              '"': '"', "'": "'", "\\": "\\"}
    while i < n:
        c = s[i]
        if c != "\\" or i + 1 >= n:
            out.append(c)
            i += 1
            continue
        e = s[i + 1]
        if e in simple:
            out.append(simple[e])
            i += 2
        elif e == "u" and i + 6 <= n:
            out.append(chr(int(s[i + 2 : i + 6], 16)))
            i += 6
        elif e == "U" and i + 10 <= n:
            out.append(chr(int(s[i + 2 : i + 10], 16)))
            i += 10
        else:
            out.append(c)
            i += 1
    return "".join(out)


def _parse_literal(token: str) -> Term:
    # Find the closing quote of the lexical form, skipping escapes.
    i, n = 1, len(token)
    while i < n:
        c = token[i]
        if c == "\\":
            i += 2
            continue
        if c == '"':
            break
        i += 1
    lex = _unescape(token[1:i])
    rest = token[i + 1 :]
    if rest.startswith("@"):
        return Term("literal", lex, lang=rest[1:])
    if rest.startswith("^^<") and rest.endswith(">"):
        return Term("literal", lex, datatype=rest[3:-1])
    return Term("literal", lex)


def _term_token(value: Union[str, Term, None]) -> Optional[str]:
    """A dump filter value as the N-Triples token the engine's dictionary stores.

    Accepts a :class:`Term`, an already-canonical token (``<iri>``,
    ``'"x"@en'``, ``_:b``), or a bare IRI, which gets its angle brackets here.
    ``None`` stays ``None``, meaning unbound.
    """
    if value is None:
        return None
    if isinstance(value, Term):
        return value.n3
    if not isinstance(value, str):
        raise TypeError("a dump filter takes an IRI string, a Term, or None")
    return value if value.startswith(("<", '"', "_:")) else f"<{value}>"


Row = Dict[str, Term]
Triple = Tuple[Term, Term, Term]
#: One statement from :meth:`Graph.iter_quads`: subject, predicate, object as
#: N-Triples term tokens, plus the graph token (``None`` = default graph).
Quad = Tuple[str, str, str, Optional[str]]


class _EncodingWriter:
    """Adapts a binary stream to ``write(str)``, encoding as UTF-8 — what
    N-Quads requires, and what lets :meth:`Graph.to_nquads` accept
    ``io.BytesIO`` / ``gzip.open(...)`` alongside text streams."""

    __slots__ = ("_raw",)

    def __init__(self, raw: Any):
        self._raw = raw

    def write(self, text: str) -> int:
        return self._raw.write(text.encode("utf-8"))


def _rdf12_object(s: str, p: str, o: str) -> str:
    """The object token of one statement in the RDF 1.2 surface, or raise.

    Mirrors ``rete export --quoted-triple-syntax rdf12``: a triple term may
    stand in object position only (``ttSubject ::= iri | BlankNode``), so a
    quoted triple in the subject/predicate slot — or nested in the subject of
    another quoted triple — has no RDF 1.2 spelling and is refused by name
    rather than written as something no parser accepts.
    """
    if s.startswith("<<") or p.startswith("<<"):
        slot = "subject" if s.startswith("<<") else "predicate"
        raise ValueError(
            f"this graph has a quoted triple in the {slot} position of a statement, "
            "and RDF 1.2 has no syntax for one there: a triple term may stand in "
            f"OBJECT position only.\nstatement: {s} {p} {o} .\n"
            "hint: quoted_triple_syntax='rdf-star' writes the RDF-star surface "
            "<<s p o>>, which rete re-ingests losslessly"
        )
    if not o.startswith("<<"):
        return o
    out = _rete.rdf12_triple_term(o)
    if out is None:
        raise ValueError(
            "this graph has a quoted triple nested in the SUBJECT of another quoted "
            f"triple, and RDF 1.2 has no syntax for one there.\nstatement: {s} {p} {o} .\n"
            "hint: quoted_triple_syntax='rdf-star' writes the RDF-star surface <<s p o>>"
        )
    return out


def _open_text_sink(dest: Any) -> Tuple[Any, Any]:
    """``(writer, close)`` for a path or an already-open text/binary stream.

    Only a stream this function opened is closed again — a caller's
    ``sys.stdout`` or ``StringIO`` is left open.
    """
    if hasattr(dest, "write"):
        try:
            dest.write("")  # cheap probe: a no-op on text, TypeError on binary
        except TypeError:
            return _EncodingWriter(dest), lambda: None
        return dest, lambda: None
    handle = io.open(os.fspath(dest), "w", encoding="utf-8", newline="\n")
    return handle, handle.close


def _decode(env: Dict[str, Any]) -> Union[List[Row], bool, List[Triple]]:
    """A result envelope as Python values (see :meth:`Graph.query`)."""
    kind = env.get("kind")
    if kind == "select":
        return [
            {var: Term.parse(tok) for var, tok in row.items()}
            for row in env["rows"]
        ]
    if kind == "ask":
        return env["boolean"]
    if kind == "construct":
        return [tuple(Term.parse(t) for t in triple) for triple in env["triples"]]
    raise ValueError(f"unexpected result kind: {kind!r}")


class Graph:
    """A ``.rete`` graph opened for querying (local, remote, or in-memory)."""

    def __init__(self, inner: "_rete.Graph", source: str):
        self._g = inner
        self.source = source
        self._warnings: List[Dict[str, Any]] = []

    # -- querying ---------------------------------------------------------

    def register_service(self, iri: str, graph: "Graph") -> None:
        """Answer ``SERVICE <iri> { ... }`` in this graph's queries with the
        open graph ``graph``: two files joined on terms (their dictionaries
        differ), no server. The IRI is only a name. Replaces an earlier
        registration for the same IRI.
        """
        self._g.register_service(iri, graph._g)

    def query(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        services: Optional[Mapping[str, "Graph"]] = None,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ) -> Union[List[Row], bool, List[Triple]]:
        """Run a SPARQL query.

        Returns a list of ``{variable: Term}`` rows for SELECT, a ``bool`` for
        ASK, and a list of ``(s, p, o)`` Term triples for CONSTRUCT/DESCRIBE.
        ``reason=True`` turns on OWL 2 QL entailment (computed by query
        rewriting over the file's ontology — no materialization).
        ``union_default_graph=True`` lets a pattern outside ``GRAPH`` match the
        default graph and every named graph, a triple stored in several graphs
        counting once (not standard SPARQL, so off by default; a ``FROM`` in the
        query still wins). On a file with a quad index it is read in place; on
        another layout every graph is merged in memory, and
        :meth:`last_warnings` says so.
        ``services={iri: graph}`` registers open graphs for ``SERVICE <iri>``
        (see :meth:`register_service`); the registration stays.
        ``quoted_triple_syntax`` is how ``<< s p o >>``, ``~ r`` and ``{| … |}`` are
        read in a query with no ``VERSION``: ``"rdf12"`` (the default; a SPARQL 1.2
        reifier, ``?r rdf:reifies <<( s p o )>>``) or ``"rdf-star"`` (a quoted triple
        as a subject, which is what a file built with ``quoted_triple_syntax=
        "rdf-star"`` holds). ``VERSION "1.1"`` at the top of the query says the
        second per query.

        ``limits`` is a dict with any of ``max_rows_held`` (rows one
        intermediate result may hold: a join's build side, a sort, the groups of
        an aggregate), ``max_fetch_bytes`` (bytes a lazy open reads over the
        network or from disk for this query), ``timeout`` (seconds) and
        ``max_result_rows`` (rows of the answer), the same as the ``limits`` of
        :meth:`edges`. A query that runs past one is stopped, returns nothing in
        part and raises :class:`QueryBudgetError`, whose message, ``budget``,
        ``limit`` and ``reached`` say which and by how much. It is a
        ``ValueError`` subclass: catch it before ``ValueError`` to tell it from
        a query that does not parse. An unknown key raises ``ValueError``. The
        same limits stop a query on Pyodide, which cannot unwind: the engine
        marks the query stopped and its scans end.
        """
        return _decode(
            self.query_raw(
                query,
                reason=reason,
                union_default_graph=union_default_graph,
                services=services,
                quoted_triple_syntax=quoted_triple_syntax,
                limits=limits,
            )
        )

    def gql(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        services: Optional[Mapping[str, "Graph"]] = None,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ) -> List[Row]:
        """Run a GQL (ISO/IEC 39075) read query: ``MATCH … RETURN …``.

        The query is translated to SPARQL (see :meth:`gql_to_sparql`) and run
        by :meth:`query`, so it takes the same options and returns the same
        ``{column: Term}`` rows. Bare names resolve against this file: a label
        (``:Person``) to one of its classes, an edge label or a property
        (``:knows``, ``.name``) to one of its predicates, by local name. Write
        an IRI in backticks to use it as is: ``(n:`http://schema.org/Person`)``.
        A missing property is absent from the row, like any unbound SPARQL
        variable.
        """
        return self.query(
            self.gql_to_sparql(query),
            reason=reason,
            union_default_graph=union_default_graph,
            services=services,
            quoted_triple_syntax=quoted_triple_syntax,
            limits=limits,
        )

    def gql_to_sparql(self, query: str) -> str:
        """The SPARQL a GQL query translates to (raises ``ValueError`` on a
        name the file does not have, or GQL that is not supported)."""
        return self._g.gql_to_sparql(query)

    def gql_df(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        services: Optional[Mapping[str, "Graph"]] = None,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ):
        """:meth:`gql` results as a pandas DataFrame (needs the ``pandas`` extra)."""
        return self.query_df(
            self.gql_to_sparql(query),
            reason=reason,
            union_default_graph=union_default_graph,
            services=services,
            quoted_triple_syntax=quoted_triple_syntax,
            limits=limits,
        )

    def query_raw(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        services: Optional[Mapping[str, "Graph"]] = None,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ) -> Dict[str, Any]:
        """The engine's raw JSON result envelope, as a dict.

        Carries a ``warnings`` list when the query raised type errors (see
        :meth:`last_warnings`).
        """
        self._warnings = []
        native = {iri: g._g for iri, g in services.items()} if services else None
        env = json.loads(
            self._g.query(
                query,
                reason=reason,
                union_default_graph=union_default_graph,
                services=native,
                quoted_triple_syntax=quoted_triple_syntax,
                **_limit_kwargs(limits),
            )
        )
        self._warnings = env.get("warnings", [])
        return env

    def last_warnings(self) -> List[Dict[str, Any]]:
        """Diagnostics from the most recent :meth:`query` / :meth:`query_raw`.

        A FILTER that hits a SPARQL type error is false, silently:
        ``CONTAINS(?iri, "x")``, ``STRSTARTS(?year, "15")`` on an integer, a
        language-tag mismatch, an invalid regex. Results stay exactly as SPARQL
        defines them; each such error comes back here as a dict with
        ``severity``, ``function``, ``argument``, ``argKind``, ``count``,
        ``sample``, ``hint`` and ``message`` (plus an optional case-sensitivity
        hint, ``severity == "hint"``, for an empty result). Empty when there is
        nothing to report.
        """
        return [dict(w) for w in self._warnings]

    def query_df(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        services: Optional[Mapping[str, "Graph"]] = None,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ):
        """SELECT results as a pandas DataFrame (needs the ``pandas`` extra).

        Terms are converted with :meth:`Term.to_python`.
        """
        import pandas  # deferred: only needed by this method

        env = self.query_raw(
            query,
            reason=reason,
            union_default_graph=union_default_graph,
            services=services,
            quoted_triple_syntax=quoted_triple_syntax,
            limits=limits,
        )
        if env.get("kind") != "select":
            raise ValueError("query_df expects a SELECT query")
        vars_, rows = env["vars"], env["rows"]
        data = {
            v: [Term.parse(r[v]).to_python() if v in r else None for r in rows]
            for v in vars_
        }
        return pandas.DataFrame(data, columns=vars_)

    # -- streaming the whole graph out --------------------------------------

    def iter_quads(
        self,
        graph: Union[str, "_DefaultGraph", None] = None,
        *,
        subject: Optional[str] = None,
        predicate: Optional[str] = None,
        object: Optional[str] = None,  # noqa: A002 - the RDF term's name
        batch_size: int = _BATCH,
    ) -> Iterator[Quad]:
        """Lazily yield every quad as ``(s, p, o, g)`` **N-Triples tokens**.

        A generator, not a list: the graph is walked in slices of
        ``batch_size`` quads (default ``10_000``), so the quads in flight are
        one slice's worth however large the file is — flat in the quad count,
        where ``list(g.iter_quads())`` is linear in it. (Total process memory
        also carries the engine's faulted index tiles and dictionary chunks,
        which grow with the *file's* size, not with how far the walk has got.)
        Abandoning the iterator (``break``, :func:`itertools.islice`) stops the
        walk immediately; on a remote graph only the byte ranges actually
        consumed are fetched.

        ``s``/``p``/``o`` are canonical N-Triples tokens (``<iri>``,
        ``"lit"@en``, ``"lit"^^<dt>``, ``_:b0``) — the lossless surface form,
        ready to concatenate into N-Triples/N-Quads or hand to another parser.
        A quoted triple comes back as rete's stored RDF-star token
        ``<<s p o>>``; current RDF 1.2 parsers reject that spelling, so write
        files with :meth:`to_nquads`, which respells it ``<<( s p o )>>``.
        Use :meth:`Term.parse` for structure. ``g`` is ``None`` for the default
        graph, else the named graph's ``<iri>`` token.

        ``graph`` selects the scope: ``None`` (default) walks the **whole
        dataset** — default graph first, then each named graph;
        :data:`DEFAULT_GRAPH` walks only the unnamed default graph; an IRI
        (bare or ``<bracketed>``) walks only that named graph. An unknown IRI
        yields nothing.

            for subject, predicate, obj, named_graph in g.iter_quads():
                ...

        ``subject``/``predicate``/``object`` restrict the walk to a triple
        pattern — a bare IRI, an N-Triples token (``'"x"@en'``, ``_:b``), or a
        :class:`Term`. These **prune the index**, they are not a filter applied
        to the rows afterwards: the engine routes the scan to the permutation
        that sorts on the bound components and skips every tile whose recorded
        synopsis proves it cannot match, without fetching it. On a remote graph
        that is the difference between a predicate slice costing the slice and
        costing the graph — measured on an 801 MB file with six named graphs,
        one predicate of one graph read 16 MB where the graph's full dump read
        376 MB. A term the file's dictionary does not contain yields nothing.

        What it does *not* prune is the dictionary: resolving the surviving
        rows' terms still faults the chunks they live in, so on a graph whose
        payload is long literals the saving is much smaller (on that same file,
        a predicate whose objects are abstracts went 261 MB -> 213 MB, not
        23x).

        **Order.** An unfiltered walk yields subject-ascending order. A filtered
        one yields the order of the permutation it routed to — a bound predicate
        routes to POS, so its rows arrive predicate-then-object-then-subject.
        The *set* is identical either way; sort if you need a canonical order.

        ``batch_size`` is the granularity of the walk, so it is also what the
        *first* quad costs: peeking at a huge remote graph is much cheaper with
        a small batch (on a 221 MB / 15.9 M-quad file, five quads cost 1.1 MB
        of range reads at ``batch_size=1`` versus 44 MB at the default), while
        a full walk is fastest at the default. Quads are identical either way.
        """
        s_tok, p_tok, o_tok = (_term_token(t) for t in (subject, predicate, object))
        for name in self._dump_targets(graph):
            cursor, done = 0, False
            while not done:
                triples, cursor, done = self._g.dump_batch(
                    name, cursor, batch_size, s_tok, p_tok, o_tok
                )
                for s, p, o in triples:
                    yield (s, p, o, name)

    def to_nquads(
        self,
        dest: Any,
        *,
        graph: Union[str, "_DefaultGraph", None] = None,
        subject: Optional[str] = None,
        predicate: Optional[str] = None,
        object: Optional[str] = None,  # noqa: A002 - the RDF term's name
        batch_size: int = _BATCH,
        quoted_triple_syntax: str = "rdf12",
    ) -> int:
        """Serialize the graph as N-Quads to ``dest``; return the quad count.

        ``dest`` is a path (written UTF-8) or any open stream, text or binary —
        including ``io.StringIO``, ``sys.stdout``, and ``gzip.open(...)``.
        Streams the graph through :meth:`iter_quads`, so a file far larger than
        RAM serializes in bounded memory. N-Quads is the lossless interchange
        format every RDF toolchain reads, which makes handing a ``.rete`` to
        rdflib, Oxigraph, or Jena a three-liner:

            g.to_nquads("out.nq")
            store = pyoxigraph.Store()
            store.bulk_load(path="out.nq", format=pyoxigraph.RdfFormat.N_QUADS)

        ``quoted_triple_syntax`` is how an RDF-star quoted triple is written,
        with the values and default of ``rete export --quoted-triple-syntax``:

        * ``"rdf12"`` (default) — the RDF 1.2 triple term ``<<( s p o )>>``,
          which current parsers (Oxigraph/pyoxigraph 0.5, Jena 5) read. RDF 1.2
          allows a triple term in **object position only**, so a quoted triple
          in a statement's subject (or nested in another's subject) raises
          :class:`ValueError`, naming ``"rdf-star"``; lines already written
          stay written, as with the CLI.
        * ``"rdf-star"`` — ``<<s p o>>``, rete's stored token, read by
          RDF-star-mode tools and by rete itself.

        A graph with no quoted triples is written byte-for-byte the same
        either way.
        """
        if quoted_triple_syntax not in ("rdf12", "rdf-star"):
            raise ValueError(
                f"unknown quoted_triple_syntax {quoted_triple_syntax!r} "
                "(expected 'rdf12' or 'rdf-star')"
            )
        # The header's one-bit answer: with no quoted triple in the file the
        # per-quad check is skipped entirely.
        respell = (
            quoted_triple_syntax == "rdf12"
            and json.loads(self._g.quoted_triples_signal())["present"]
        )
        stream, close = _open_text_sink(dest)
        count = 0
        try:
            # Join lines in fixed-size runs: one write call per few thousand
            # quads instead of one per quad, without letting the formatted text
            # in flight outgrow the quads that produced it.
            lines: List[str] = []
            for s, p, o, g in self.iter_quads(
                graph,
                subject=subject,
                predicate=predicate,
                object=object,
                batch_size=batch_size,
            ):
                if respell:
                    o = _rdf12_object(s, p, o)
                lines.append(f"{s} {p} {o} .\n" if g is None else f"{s} {p} {o} {g} .\n")
                count += 1
                if len(lines) >= _NQ_WRITE_LINES:
                    stream.write("".join(lines))
                    lines.clear()
            if lines:
                stream.write("".join(lines))
        finally:
            close()
        return count

    def _dump_targets(self, graph: Union[str, "_DefaultGraph", None]) -> List[Optional[str]]:
        """The graphs one dump covers, as engine tokens (``None`` = default)."""
        if isinstance(graph, _DefaultGraph):
            return [None]
        if graph is None:
            return [None] + list(self._g.graph_names())
        # Accept a bare IRI as well as the `<iri>` token the engine stores.
        return [graph if graph.startswith(("<", "_:")) else f"<{graph}>"]

    # -- validation --------------------------------------------------------

    def shacl(
        self, shapes: str, *, graph: Optional[str] = None, format: str = "json"
    ) -> Union[Dict[str, Any], str]:
        """Validate the graph against SHACL Core shapes written in Turtle.

        Returns the validation report as a dict (``format="json"``, default)
        or as a Turtle string (``format="ttl"``). Lazy-aware: on a remote
        graph only the shapes' targets are fetched — validation reads the
        index in place, never the whole file. A named ``graph`` view
        materializes that graph first.
        """
        out = self._g.shacl(shapes, graph=graph, format=format)
        return json.loads(out) if format == "json" else out

    # -- search & overview -------------------------------------------------

    def prefix_search(self, prefix: str, limit: int = 20) -> List[Tuple[str, str]]:
        """Label prefix search: ``[(label, subject_iri), ...]``."""
        return [
            (label, Term.parse(subject).value)
            for label, subject in self._g.prefix_search(prefix, limit)
        ]

    def text_search(
        self,
        words: Union[str, List[str]],
        contains: Optional[str] = None,
        limit: int = 100,
    ) -> List[str]:
        """Full-text search over the file's TEXT_INDEX; returns subject IRIs.

        The index is opt-in at build time: ``Builder().text_index()`` here, or
        ``rete build --text-index`` in the CLI.
        """
        if isinstance(words, str):
            words = words.split()
        return [Term.parse(s).value for s in self._g.text_search(words, contains, limit)]

    def schema(self) -> Dict[str, Any]:
        """Class and predicate profile: which classes exist, how they relate.

        ``{"classes": [(iri, count), ...],
           "relations": [(s_class, predicate, o_class, count), ...]}``
        """
        env = json.loads(self._g.schema())
        value = lambda tok: Term.parse(tok).value  # engine emits `<iri>` tokens
        return {
            "classes": [(value(c), n) for c, n in env["classes"]],
            "relations": [
                (value(s), value(p), value(o), n) for s, p, o, n in env["relations"]
            ],
        }

    # -- metadata -----------------------------------------------------------

    @property
    def quads(self) -> int:
        return self._g.quads

    @property
    def terms(self) -> int:
        return self._g.terms

    def info(self) -> Dict[str, Any]:
        return json.loads(self._g.info())

    def graph_names(self) -> List[str]:
        # The engine emits `<iri>` tokens; hand back clean IRIs like Term does.
        return [Term.parse(name).value for name in self._g.graph_names()]

    def stats(self) -> Dict[str, Any]:
        """Cumulative physical fetch counters (bytes/requests) since open."""
        return json.loads(self._g.stats())

    def content_hash(self) -> str:
        """The hash of the file's bytes (blake3-16, 32 hex digits).

        A :meth:`LocalGraph.snapshot` with edits still answers with its base
        file's hash: the edits are not bytes of any file. Use :meth:`view_id`
        as a cache key.
        """
        return self._g.content_hash()

    def view_id(self) -> str:
        """What identifies the graph this handle shows (32 hex digits): a
        stable cache key.

        For a file it is :meth:`content_hash`. For a :meth:`LocalGraph.snapshot`
        with committed edits it is a hash of the base's content hash and the
        edits, so it changes whenever an edit changes what a query sees, is the
        same in every process that opens the same base and sees the same edits,
        and is the base's own hash again once the edits cancel out. It is not
        the hash of any file's bytes.
        """
        return self._g.view_id()

    def card(self) -> Optional[Dict[str, Any]]:
        """The embedded Dataset Card as a dict, or ``None`` if the file has
        none. On lazy opens only the metadata section's byte range is fetched."""
        raw = self._g.card()
        if not raw:
            return None
        card = json.loads(raw)
        # Measured from the header at read time, as `rete card` does — never
        # stored — so every existing file answers it: `{"present": bool,
        # "export_surfaces": [...], "export_default": "rdf12"}` (the last two
        # only when present).
        signals = card.get("signals")
        if not isinstance(signals, dict):
            signals = card["signals"] = {}
        signals["quoted_triples"] = json.loads(self._g.quoted_triples_signal())
        return card

    def examples(self) -> List[Dict[str, Any]]:
        """The example SPARQL queries embedded in the file's Dataset Card.

        Each entry has at least ``"sparql"``; rich entries (written by
        ``Builder.example()`` or generated by the ``rete build`` CLI) also
        carry ``"title"``, ``"question"``, ``"dimension"``, and ``"tier"``.
        Run one with ``g.query(g.examples()[0]["sparql"])``. Empty when the
        file has no card. On lazy/remote opens this costs one small ranged
        read of the metadata section.
        """
        card = self.card() or {}
        rich = [dict(q) for q in card.get("queries", [])]
        legacy = [{"sparql": s} for s in card.get("example_queries", [])]
        return rich + legacy

    # -- the graph as integers ------------------------------------------------

    @property
    def node_count(self) -> int:
        """How many nodes the file numbers. Its own node ids are ``0..node_count``
        (see :meth:`edges`, ``ids="dictionary"``)."""
        return self._g.node_count

    def edges(
        self,
        *,
        predicate: Union[str, Sequence[str], None] = None,
        graph: Union[str, Sequence[str], None] = None,
        union_default_graph: bool = False,
        with_predicate: bool = False,
        ids: str = "dense",
        limits: Optional[Mapping[str, float]] = None,
    ) -> "EdgeSet":
        """The edges as integer arrays, with no term decoded: every triple of
        the graph whose object is a node (an IRI, a blank node or a quoted
        triple, not a literal).

        ``predicate``: one IRI or a list, to keep their edges only. ``graph``: a
        named graph IRI or a list of them (merged); ``union_default_graph=True``:
        the default graph merged with every named graph, as the same flag of
        :meth:`query`. Neither: the default graph. ``with_predicate=True`` adds
        a predicate id per edge (:meth:`predicate_terms` decodes them).

        ``ids="dense"`` (default) numbers the nodes the edges touch ``0..n`` in
        the order of the file's ids, and the result's ``nodes`` array maps them
        back. ``ids="dictionary"`` keeps the file's own node ids (``0..node_count``,
        which also counts literals and nodes these edges do not touch).

        ``limits``: a dict with any of ``max_rows_held`` (edges buffered),
        ``max_result_rows`` (edges in all), ``max_fetch_bytes`` (a lazy open's
        range reads) and ``timeout`` (seconds); a call that runs past one raises
        :class:`QueryBudgetError` (a ``ValueError``) naming it, and returns
        nothing in part. The same keys, errors and behaviour as ``limits`` on
        :meth:`query`.
        """
        kw = _edge_kwargs(predicate, graph, union_default_graph, limits)
        before = self._fetch_mark()
        raw = self._g.edges_raw(with_predicate=with_predicate, dense=_dense(ids), **kw)
        return EdgeSet._from_raw(self, raw, ids, self._fetch_since(before))

    def edge_chunks(
        self,
        chunk_edges: int = 1 << 20,
        *,
        predicate: Union[str, Sequence[str], None] = None,
        graph: Union[str, Sequence[str], None] = None,
        union_default_graph: bool = False,
        with_predicate: bool = False,
        ids: str = "dense",
        limits: Optional[Mapping[str, float]] = None,
    ) -> "EdgeChunks":
        """The same edges in chunks, for a graph that should not be held whole:
        iterate it for ``(src, dst)`` arrays (``(src, dst, pred)`` with
        ``with_predicate``). Only a chunk is in memory. ``ids="dense"`` reads
        the index twice (the node set first); ``.nodes`` is the map back.
        ``limits`` as in :meth:`edges`: ``max_result_rows``, ``timeout`` and
        ``max_fetch_bytes`` run over the whole read, ``max_rows_held`` bounds a
        chunk.
        """
        kw = _edge_kwargs(predicate, graph, union_default_graph, limits)
        stream = self._g.edge_stream(with_predicate=with_predicate, dense=_dense(ids), **kw)
        return EdgeChunks(self, stream, chunk_edges, with_predicate, ids)

    def csr(
        self,
        *,
        predicate: Union[str, Sequence[str], None] = None,
        graph: Union[str, Sequence[str], None] = None,
        union_default_graph: bool = False,
        direction: str = "out",
        simple: bool = False,
        ids: str = "dense",
        index_width: int = 32,
        limits: Optional[Mapping[str, float]] = None,
    ) -> "Csr":
        """The graph as a CSR: ``indptr`` (``n + 1`` offsets, 64-bit) and
        ``indices``, built from the file's ``CSR_DATA`` section (when present)
        or sorted index without a comparison sort when it gives the rows in
        order (all predicates, or one). Several predicates, a union or a file
        without the permutation fall back to a linear counting sort;
        ``csr.rows_in_index_order`` says which happened.

        ``direction="out"``: a row per source, its targets in ``indices``;
        ``"in"``: a row per target. ``csr.transpose()`` gives the other from
        memory. ``simple=True`` sorts each row and drops repeats (parallel edges
        under different predicates, or one triple in several graphs).
        ``index_width=32`` (default) emits 32-bit ``uint32`` ``indices``;
        ``index_width=64`` emits 64-bit ``uint64`` ``indices`` directly from
        the engine without a 32-bit intermediate copy, so :meth:`Csr.to_arrow`
        yields single-chunk ``pyarrow.uint64()`` ``indptr`` & ``indices`` arrays
        ready for zero-copy ``icebug`` ``GraphR`` / GraphBLAS ingestion.
        Arguments otherwise as :meth:`edges`.
        """
        kw = _edge_kwargs(predicate, graph, union_default_graph, limits)
        before = self._fetch_mark()
        handle = self._g.csr_raw(
            dense=_dense(ids),
            direction=direction,
            simple=simple,
            index_width=index_width,
            **kw,
        )
        return Csr(self, handle, ids, self._fetch_since(before))

    def query_edges(
        self,
        query: str,
        *,
        vars: Optional[Sequence[str]] = None,
        nulls: str = "error",
        ids: str = "dense",
        reason: bool = False,
        union_default_graph: bool = False,
        limits: Optional[Mapping[str, float]] = None,
    ) -> "QueryEdges":
        """The columns of a SELECT as node-id arrays, with no term decoded:
        ``g.query_edges("SELECT ?s ?o WHERE { ... }")``. ``vars`` picks and orders
        the variables (default: all projected, in order); any number of columns.

        A cell that is not a stored node (an unbound OPTIONAL, a literal, a value
        BIND computed, a term the file uses only as a predicate) is handled as
        ``nulls`` says: ``"error"`` (default) raises ``ValueError`` naming the row
        and the variable; ``"keep"`` leaves :data:`NO_NODE` in the cell; ``"drop"``
        leaves the row out. The answer is held whole: for a very large one use
        :meth:`edges` or page the query.
        """
        before = self._fetch_mark()
        raw = self._g.query_edges_raw(
            query,
            vars=list(vars or ()),
            nulls=nulls,
            dense=_dense(ids),
            reason=reason,
            union_default_graph=union_default_graph,
            **_limit_kwargs(limits),
        )
        return QueryEdges(self, raw, ids, self._fetch_since(before))

    def node_terms(self, ids: Any, *, nodes: Any = None, limits: Optional[Mapping[str, float]] = None) -> List[Optional[str]]:
        """The terms (N-Triples tokens: ``<iri>``, ``_:b0``, ``"lit"``) of these
        node ids, in order; ``None`` for an id the file does not have. Only
        the dictionary chunks the ids fall in are read, in batches, which on a
        remote file is a few requests for a top-k result.

        ``ids`` are the file's ids, or dense ids when ``nodes`` (the ``nodes``
        array of the result they came from) is given.
        """
        arr = _ids_bytes(ids, nodes)
        lim = _limit_kwargs(limits)
        return self._g.node_terms(
            arr, max_fetch_bytes=lim.get("max_fetch_bytes"), timeout=lim.get("timeout")
        )

    def predicate_terms(self, ids: Any) -> List[Optional[str]]:
        """The predicate tokens of these predicate ids (the ``pred`` column of
        ``edges(with_predicate=True)``; ids are 1-based)."""
        return self._g.predicate_terms(_ids_bytes(ids, None))

    def _fetch_mark(self) -> Tuple[int, int]:
        s = self.stats()
        return s["bytes"], s["requests"]

    def _fetch_since(self, mark: Tuple[int, int]) -> Dict[str, int]:
        s = self.stats()
        return {"bytes": s["bytes"] - mark[0], "requests": s["requests"] - mark[1]}

    def __repr__(self) -> str:
        return f"<rete_graph.Graph source={self.source!r} quads={self.quads}>"


# -- the graph as integers: results ----------------------------------------

#: The id a null cell holds under ``nulls="keep"``: no node has it.
NO_NODE = 0xFFFFFFFF

_EDGE_IDS = ("dense", "dictionary")
_LIMIT_KEYS = ("max_rows_held", "max_fetch_bytes", "max_result_rows", "timeout")


def _dense(ids: str) -> bool:
    if ids not in _EDGE_IDS:
        raise ValueError(f'ids must be "dense" or "dictionary", not {ids!r}')
    return ids == "dense"


def _as_list(value: Union[str, Sequence[str], None]) -> Optional[List[str]]:
    if value is None:
        return None
    if isinstance(value, str):
        return [value]
    return list(value)


def _limit_kwargs(limits: Optional[Mapping[str, float]]) -> Dict[str, Any]:
    if not limits:
        return {}
    unknown = set(limits) - set(_LIMIT_KEYS)
    if unknown:
        raise ValueError(f"unknown limits {sorted(unknown)}; known: {list(_LIMIT_KEYS)}")
    return dict(limits)


def _edge_kwargs(predicate, graph, union_default_graph, limits) -> Dict[str, Any]:
    return dict(
        predicates=_as_list(predicate) or [],
        graph=_as_list(graph),
        union_default_graph=union_default_graph,
        **_limit_kwargs(limits),
    )


def _array(buf: Optional[bytes], width: int = 4):
    """A read-only array over the bytes the engine wrote: a numpy array when
    numpy is installed (no copy), else a ``memoryview`` of unsigned integers."""
    if buf is None:
        return None
    try:
        import numpy
    except ImportError:
        if sys.byteorder != "little":  # pragma: no cover - big-endian hosts
            import array

            a = array.array("I" if width == 4 else "Q")
            a.frombytes(buf)
            a.byteswap()
            return memoryview(a)
        return memoryview(buf).cast("I" if width == 4 else "Q")
    return numpy.frombuffer(buf, dtype="<u4" if width == 4 else "<u8")


def _ids_bytes(ids: Any, nodes: Any) -> bytes:
    """Ids (a numpy array, an array/memoryview or any iterable of ints) as
    little-endian ``u32`` bytes, mapped through ``nodes`` (dense -> file id)."""
    try:
        import numpy
    except ImportError:
        numpy = None
    if numpy is not None:
        a = numpy.asarray(ids)
        if a.size and a.dtype.kind not in "ui":
            raise TypeError("ids must be integers")
        if nodes is not None:
            a = numpy.asarray(nodes)[a.astype("int64", copy=False)]
        return numpy.ascontiguousarray(a, dtype="<u4").tobytes()
    import array

    seq = [int(i) for i in ids]
    if nodes is not None:
        seq = [int(nodes[i]) for i in seq]
    a = array.array("I", seq)
    if sys.byteorder != "little":  # pragma: no cover
        a.byteswap()
    return a.tobytes()


class _Arrays:
    """What the three results share: the arrays as numpy views (or memoryviews
    without numpy), the fetch counters of the call, and the decoding helpers."""

    _g: "Graph"
    nodes: Any
    ids: str
    #: ``{"bytes": N, "requests": N}`` physically fetched by the call (zero for
    #: a file opened in memory or from a local path read whole).
    fetched: Dict[str, int]

    def terms(self, ids: Any) -> List[Optional[str]]:
        """The terms of these ids of this result's numbering (dense ids when the
        result is dense, the file's ids otherwise); ``None`` for an unknown id."""
        return self._g.node_terms(ids, nodes=self.nodes if self.ids == "dense" else None)


class EdgeSet(_Arrays):
    """Edges as integer arrays (see :meth:`Graph.edges`).

    ``src``, ``dst`` (and ``pred`` with ``with_predicate``) are equal-length
    arrays of unsigned 32-bit integers, read-only views over the bytes the
    engine wrote. ``nodes[i]`` is the file's node id of dense id ``i`` (``None``
    for ``ids="dictionary"``); ``node_count`` is how many nodes the ids range
    over. ``missing_predicates`` lists requested predicates the file does not
    have. ``sorted_by_source`` is true when the edges come in source order.
    """

    def __init__(self, g, src, dst, pred, nodes, node_count, missing, sorted_by_source, ids, fetched):
        self._g = g
        self.src, self.dst, self.pred, self.nodes = src, dst, pred, nodes
        self.node_count = node_count
        self.missing_predicates = missing
        self.sorted_by_source = sorted_by_source
        self.ids = ids
        self.fetched = fetched

    @classmethod
    def _from_raw(cls, g, raw, ids, fetched):
        src, dst, pred, nodes, node_count, missing, sorted_by_source = raw
        return cls(g, _array(src), _array(dst), _array(pred), _array(nodes), node_count,
                   missing, sorted_by_source, ids, fetched)

    def __len__(self) -> int:
        return len(self.src)

    def to_arrow(self):
        """A ``pyarrow.Table`` of the columns ``src``, ``dst`` (and ``pred``),
        zero-copy over the same bytes (needs ``pyarrow`` and ``numpy``)."""
        import pyarrow

        cols = {"src": pyarrow.array(self.src), "dst": pyarrow.array(self.dst)}
        if self.pred is not None:
            cols["pred"] = pyarrow.array(self.pred)
        return pyarrow.table(cols)

    def __repr__(self) -> str:
        return f"<rete_graph.EdgeSet {len(self)} edges, {self.node_count} nodes, ids={self.ids!r}>"


class EdgeChunks(_Arrays):
    """A chunked read of the edges (see :meth:`Graph.edge_chunks`): iterate it
    for ``(src, dst)`` or ``(src, dst, pred)`` array tuples. ``nodes`` (dense
    numbering) and ``node_count`` are known from the start."""

    def __init__(self, g, stream, chunk_edges, with_predicate, ids):
        self._g = g
        self._stream = stream
        self._chunk = max(1, int(chunk_edges))
        self._with_predicate = with_predicate
        self.ids = ids
        self.nodes = _array(stream.nodes())
        self.node_count = stream.node_count
        self.missing_predicates = stream.missing_predicates
        self.fetched: Dict[str, int] = {"bytes": 0, "requests": 0}

    def __iter__(self) -> Iterator[Tuple[Any, ...]]:
        while True:
            before = self._g._fetch_mark()
            raw = self._stream.next_chunk(self._chunk)
            delta = self._g._fetch_since(before)
            self.fetched["bytes"] += delta["bytes"]
            self.fetched["requests"] += delta["requests"]
            if raw is None:
                return
            src, dst, pred = raw
            if self._with_predicate:
                yield _array(src), _array(dst), _array(pred)
            else:
                yield _array(src), _array(dst)


class CsrArrow(NamedTuple):
    """Zero-copy single-chunk ``pyarrow`` arrays for a :class:`Csr`.

    With ``index_width=64``, both ``indptr`` and ``indices`` are single-chunk
    ``pyarrow.UInt64Array`` instances ready for direct zero-copy ``icebug``
    ``GraphR`` / ``Graph.fromCSR(n, directed, indices, indptr)`` ingestion.
    """

    indptr: Any
    indices: Any


class Csr(_Arrays):
    """A graph in compressed sparse row form (see :meth:`Graph.csr`): the
    neighbours of node ``i`` are ``indices[indptr[i]:indptr[i + 1]]``.
    ``indptr`` is 64-bit (more than 2**32 edges are possible), ``indices`` is
    32-bit by default or 64-bit when ``index_width=64``."""

    def __init__(self, g, handle, ids, fetched):
        self._g = g
        self._h = handle
        self.ids = ids
        self.fetched = fetched
        self.index_width = handle.index_width
        self.indptr = _array(handle.indptr(), 8)
        self.indices = _array(handle.indices(), 8 if self.index_width == 64 else 4)
        self.nodes = _array(handle.nodes())
        self.node_count = handle.node_count
        self.direction = handle.direction
        self.rows_in_index_order = handle.rows_in_index_order
        self.missing_predicates = handle.missing_predicates

    def transpose(self) -> "Csr":
        """The same graph with its rows the other way round (``"out"`` <->
        ``"in"``), from memory: the file is not read again."""
        return Csr(self._g, self._h.transpose(), self.ids, {"bytes": 0, "requests": 0})

    def to_arrow(self) -> CsrArrow:
        """Zero-copy single-chunk ``pyarrow`` arrays ``(indptr, indices)`` as a
        :class:`CsrArrow` named tuple (needs ``pyarrow``).

        ``indptr`` is a single-chunk ``pyarrow.UInt64Array``; ``indices`` is a
        single-chunk ``pyarrow.UInt64Array`` when ``index_width=64`` (ready for
        zero-copy ``icebug`` ``GraphR`` construction) or ``pyarrow.UInt32Array``
        when ``index_width=32``.
        """
        import pyarrow as pa

        idx_type = pa.uint64() if self.index_width == 64 else pa.uint32()
        if sys.byteorder != "little":  # pragma: no cover - big-endian hosts
            return CsrArrow(
                indptr=pa.array(self.indptr, type=pa.uint64()),
                indices=pa.array(self.indices, type=idx_type),
            )
        indptr = pa.Array.from_buffers(
            pa.uint64(), len(self.indptr), [None, pa.py_buffer(self.indptr)]
        )
        indices = pa.Array.from_buffers(
            idx_type, len(self.indices), [None, pa.py_buffer(self.indices)]
        )
        return CsrArrow(indptr=indptr, indices=indices)

    def __len__(self) -> int:
        return len(self.indices)

    def __repr__(self) -> str:
        return (f"<rete_graph.Csr {self.node_count} nodes, {len(self)} edges, "
                f"direction={self.direction!r}, ids={self.ids!r}>")


class QueryEdges(_Arrays):
    """The columns of a SELECT as node ids (see :meth:`Graph.query_edges`):
    ``vars`` names them, ``columns`` holds the arrays in that order, and
    ``result["s"]`` is one by name. ``query_rows`` counts the query's rows and
    ``nulls`` the null cells kept (``nulls="keep"``) or rows dropped
    (``nulls="drop"``)."""

    def __init__(self, g, raw, ids, fetched):
        vars_, cols, nodes, node_count, query_rows, nulls = raw
        self._g = g
        self.vars = list(vars_)
        self.columns = [_array(c) for c in cols]
        self.nodes = _array(nodes)
        self.node_count = node_count
        self.query_rows = query_rows
        self.nulls = nulls
        self.ids = ids
        self.fetched = fetched

    def __getitem__(self, var: str):
        return self.columns[self.vars.index(var.lstrip("?$"))]

    def __len__(self) -> int:
        return len(self.columns[0]) if self.columns else 0

    def to_arrow(self):
        """A ``pyarrow.Table`` with one column per variable (needs ``pyarrow``
        and ``numpy``)."""
        import pyarrow

        return pyarrow.table({v: pyarrow.array(c) for v, c in zip(self.vars, self.columns)})


class _XhrRangeReader:
    """HTTP `Range` reader for Pyodide (JupyterLite, marimo WASM): synchronous
    ``XMLHttpRequest`` with a binary response, which browsers allow only in
    web workers — where those tools run their kernels. The server must answer
    206 and short bodies are errors. (The native reader also serves a host
    that ignores ``Range`` from its whole body, up to 256 MiB; this one does
    not.)"""

    def __init__(self, url: str, headers: Optional[Mapping[str, str]] = None):
        from js import XMLHttpRequest  # only importable under Pyodide

        self._xhr_cls = XMLHttpRequest
        self._url = url
        self._headers = dict(headers or {})
        probe = self._request("HEAD", None)
        length = probe.getResponseHeader("Content-Length")
        if length:
            self._len = int(length)
        else:
            # Some hosts omit Content-Length on HEAD; a 1-byte ranged GET's
            # `Content-Range: bytes 0-0/TOTAL` carries the total instead.
            probe = self._request("GET", (0, 0))
            content_range = probe.getResponseHeader("Content-Range") or ""
            if "/" not in content_range:
                raise IOError(f"could not determine the file length of {url}")
            self._len = int(content_range.rsplit("/", 1)[-1])

    def _request(self, method: str, byte_range: Optional[Tuple[int, int]]):
        xhr = self._xhr_cls.new()
        xhr.open(method, self._url, False)  # False = synchronous
        if method == "GET":
            xhr.responseType = "arraybuffer"
        for key, value in self._headers.items():
            xhr.setRequestHeader(key, value)
        if byte_range is not None:
            xhr.setRequestHeader("Range", f"bytes={byte_range[0]}-{byte_range[1]}")
        xhr.send()
        return xhr

    def len(self) -> int:
        return self._len

    def read_at(self, offset: int, length: int) -> bytes:
        if length == 0:
            return b""
        xhr = self._request("GET", (offset, offset + length - 1))
        if xhr.status != 206:
            raise IOError(
                f"server ignored Range (status {xhr.status}, expected 206) for "
                f"{self._url}; the host must support HTTP range requests"
            )
        import js

        data = bytes(js.Uint8Array.new(xhr.response).to_py())
        if len(data) != length:
            raise IOError(
                f"short range response: got {len(data)} of {length} bytes "
                f"at offset {offset} from {self._url}"
            )
        return data


def _key_hex(k: Union[str, bytes, bytearray, memoryview]) -> str:
    """A seal key as the engine takes it: 64 hex characters."""
    if isinstance(k, str):
        return k.strip()
    b = bytes(k)
    if len(b) != 32:
        raise ValueError("a seal key is 64 hex characters or 32 bytes")
    return b.hex()


_UNSET: Any = object()


def _seal_spec(
    seal_key: Union[str, bytes, None] = None,
    seal_keys: Optional[Dict[int, Union[str, bytes]]] = None,
    seal_predicates: Optional[Dict[str, int]] = None,
    seal_base64: Any = _UNSET,
) -> Optional[str]:
    """The seal argument of the engine's builders: one key (64 hex characters), or
    the JSON of a plan ``{keys, predicates, base64}``. ``None``: seal nothing."""
    if seal_keys is None and seal_predicates is None and seal_base64 is _UNSET:
        return None if seal_key is None else _key_hex(seal_key)
    if seal_key is not None and seal_keys is not None:
        raise ValueError("give seal_key or seal_keys, not both")
    if seal_keys is not None:
        keys = {str(int(s)): _key_hex(k) for s, k in seal_keys.items()}
    elif seal_key is not None:
        keys = {"0": _key_hex(seal_key)}
    else:
        raise ValueError("seal_predicates and seal_base64 need seal_keys (slot to key)")
    plan: Dict[str, Any] = {"keys": keys, "predicates": dict(seal_predicates or {})}
    if seal_base64 is not _UNSET:
        plan["base64"] = seal_base64
    elif seal_key is not None and seal_keys is None:
        plan["base64"] = 0
    return json.dumps(plan)


def _key_list(keys: Optional[Sequence[Union[str, bytes]]]) -> Optional[List[str]]:
    return None if keys is None else [_key_hex(k) for k in keys]


def _identity_list(identity: Union[str, Sequence[str], None]) -> Optional[List[str]]:
    """Age identities as the engine takes them: a list of strings, or nothing."""
    if identity is None:
        return None
    items = [identity] if isinstance(identity, str) else list(identity)
    for i in items:
        if not isinstance(i, str):
            raise TypeError("identity is an AGE-SECRET-KEY-1... string (or a list of them)")
    return items


def open(
    source: Union[str, bytes, bytearray, memoryview, "os.PathLike[str]", None] = None,
    *,
    headers: Optional[Mapping[str, str]] = None,
    reader: Any = None,
    keys: Optional[Sequence[Union[str, bytes]]] = None,
    identity: Union[str, Sequence[str], None] = None,
    passphrase: Optional[str] = None,
) -> Graph:
    """Open a ``.rete`` graph.

    ``source`` may be a local path, an ``http(s)://`` URL (queried lazily via
    HTTP range requests — only the byte ranges a query touches are fetched),
    or a ``bytes`` file image. Alternatively pass ``reader=``: any object with
    ``read_at(offset, length) -> bytes`` and ``len()`` (or ``__len__``), e.g.
    an fsspec file wrapper for authenticated S3/GCS.

    ``headers`` (URL sources only) ride on every HTTP request.

    ``keys`` are the seal keys of a sealed file (``rete build --seal-key``): 64 hex
    characters, or 32 bytes, each. They belong to the graph this call returns, so
    two graphs with different keys work in one process. With the key a sealed
    value reads back as the original ``xsd:base64Binary`` literal; without it, as
    a ``rete:sealed`` term. A key that fits no slot of the file raises at open,
    naming its id, and a sealed item that does not open makes the call that reads
    it raise :class:`RuntimeError`, naming the item.

    ``identity`` and ``passphrase`` open an **age-encrypted** file (``.rete.age``,
    an age v1 file around a ``.rete``). ``identity`` is an ``AGE-SECRET-KEY-1...``
    string (the text of an identity file works too), or a list of them;
    ``passphrase`` is for a file encrypted to a passphrase. They belong to the
    graph this call returns. A remote or local age file is read by range, as a
    plain one: only the 64 KiB chunks a query touches are fetched and decrypted.
    Without them an age file raises :class:`RuntimeError`, naming the reason (no
    identity, a wrong one, a failed MAC, a damaged or truncated chunk, an armored
    file). A sealed file inside an age file needs both ``identity`` and ``keys``.
    """
    hex_keys = _key_list(keys)
    age = (_identity_list(identity), passphrase)
    if reader is not None:
        if source is not None:
            raise TypeError("pass either source or reader=, not both")
        return Graph(_rete.open_reader(reader, hex_keys, *age), f"<reader {type(reader).__name__}>")
    if source is None:
        raise TypeError("open() needs a path, URL, bytes, or reader=")
    if isinstance(source, (bytes, bytearray, memoryview)):
        return Graph(_rete.open_bytes(bytes(source), hex_keys, *age), "<bytes>")
    path = os.fspath(source)
    if isinstance(path, str) and path.startswith(("http://", "https://")):
        if sys.platform == "emscripten":
            # Pyodide: no sockets, so the native HTTP reader is compiled out;
            # remote reads go through the sync-XHR reader instead.
            return Graph(_rete.open_reader(_XhrRangeReader(path, headers), hex_keys, *age), path)
        return Graph(_rete.open_url(path, dict(headers) if headers else None, hex_keys, *age), path)
    if headers:
        raise TypeError("headers= only applies to http(s) sources")
    return Graph(_rete.open_path(path, hex_keys, *age), path)


class UpdateReceipt(NamedTuple):
    """What one committed :meth:`LocalGraph.update` changed.

    A request's operations run in order, so a quad inserted and then deleted by
    the same request counts once in each.
    """

    inserted: int
    deleted: int

    @property
    def changes(self) -> int:
        """``inserted + deleted``."""
        return self.inserted + self.deleted


class LocalGraph:
    """A local ``.rete`` you can edit with SPARQL Update, without changing it.

    The base file is never modified. Edits live in an adjacent SQLite database
    (``<file>.sqlite``) pinned to the base's content hash; the CLI
    (``rete local``), Rust programs and other Python processes edit the same
    base through the same sidecar, and no committed update is lost. One
    :meth:`update` call is one transaction. Every read sees the latest
    committed state at the moment of the call.

    The graph is not loaded: a query reads the base as :func:`open` reads a
    file (lazily above 1 MiB) with the committed edits laid over it, and only
    the edits are held in memory (about 0.5 KiB per edited quad). A sidecar
    holds at most ``RETE_LOCAL_MAX_EDITS`` edited quads (default 2,000,000);
    past that, queries and updates that add edits are refused, and
    :meth:`export` still compiles them into a new file to edit instead.
    Needs a local filesystem with file locking (not a network share), and is
    not available in Pyodide.

    Errors: a malformed or failing update is a ``ValueError`` (nothing is
    committed); a busy database is :class:`BusyError`; more edited quads than
    the limit allows is :class:`EditLimitError`; anything else (a replaced
    base, I/O) is a ``RuntimeError``. Both are ``RuntimeError`` subclasses.
    """

    def __init__(self, path: Union[str, "os.PathLike[str]"]):
        if not hasattr(_rete, "LocalGraph"):
            raise ImportError(
                "local editing needs SQLite file locking, which this build "
                "does not have (Pyodide/browser); use a native rete-graph wheel"
            )
        self._l = _rete.LocalGraph(os.fspath(path))
        self.source = self._l.path
        self._warnings: List[Dict[str, Any]] = []

    def update(self, sparql: str, *, quoted_triple_syntax: str = "") -> UpdateReceipt:
        """Commit one SPARQL Update request (all its operations, or none).

        ``<< s p o >>``, ``~ r`` and ``{| … |}`` are SPARQL 1.2 reifiers unless
        ``quoted_triple_syntax="rdf-star"`` (or the text starts ``VERSION "1.1"``).
        """
        return UpdateReceipt(
            *self._l.update(sparql, quoted_triple_syntax=quoted_triple_syntax)
        )

    def snapshot(self) -> Graph:
        """An ordinary read-only :class:`Graph` pinned at the latest committed
        state: later updates, by anyone, do not change it."""
        return Graph(self._l.snapshot(), f"{self.source} (local snapshot)")

    def query(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ) -> Union[List[Row], bool, List[Triple]]:
        """Like :meth:`Graph.query`, on a fresh snapshot of the edited state."""
        g = self.snapshot()
        try:
            return g.query(
                query,
                reason=reason,
                union_default_graph=union_default_graph,
                quoted_triple_syntax=quoted_triple_syntax,
                limits=limits,
            )
        finally:
            self._warnings = g.last_warnings()

    def query_raw(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ) -> Dict[str, Any]:
        """Like :meth:`Graph.query_raw`, on a fresh snapshot."""
        g = self.snapshot()
        try:
            return g.query_raw(
                query,
                reason=reason,
                union_default_graph=union_default_graph,
                quoted_triple_syntax=quoted_triple_syntax,
                limits=limits,
            )
        finally:
            self._warnings = g.last_warnings()

    def query_df(
        self,
        query: str,
        *,
        reason: bool = False,
        union_default_graph: bool = False,
        quoted_triple_syntax: str = "",
        limits: Optional[Mapping[str, float]] = None,
    ):
        """Like :meth:`Graph.query_df`, on a fresh snapshot."""
        g = self.snapshot()
        try:
            return g.query_df(
                query,
                reason=reason,
                union_default_graph=union_default_graph,
                quoted_triple_syntax=quoted_triple_syntax,
                limits=limits,
            )
        finally:
            self._warnings = g.last_warnings()

    def last_warnings(self) -> List[Dict[str, Any]]:
        """Diagnostics from the most recent query (see :meth:`Graph.last_warnings`)."""
        return [dict(w) for w in self._warnings]

    def export(self, path: Union[str, "os.PathLike[str]"]) -> str:
        """Write the latest committed state to a new standalone ``.rete`` file
        that :func:`open` reads. Refuses to overwrite an existing path."""
        path = os.fspath(path)
        self._l.export(path)
        return path

    def __repr__(self) -> str:
        return f"<rete LocalGraph {self.source!r}>"


def open_local(path: Union[str, "os.PathLike[str]"]) -> LocalGraph:
    """Open a local ``.rete`` for editing with SPARQL Update (see :class:`LocalGraph`)."""
    return LocalGraph(path)
@dataclass
class Federation:
    """The outcome of :func:`federate`."""

    #: The merged result, shaped like :meth:`Graph.query`.
    result: Union[List[Row], bool, List[Triple]]
    #: One dict per source, in order: ``name``, ``pruned``, ``contributed`` and
    #: ``routingError`` (``None`` unless routing could not read its predicates).
    sources: List[Dict[str, Any]]


def federate(
    sources: "List[Union[Graph, str, os.PathLike[str]]]",
    query: str,
    *,
    route: bool = True,
    disjoint: bool = False,
    union_default_graph: bool = False,
    quoted_triple_syntax: str = "",
    limits: Optional[Mapping[str, float]] = None,
) -> Federation:
    """Run one SPARQL query over several graphs and merge the results.

    Each source is an open :class:`Graph` or anything :func:`open` takes (a path
    or ``http(s)://`` URL, both opened lazily). **Every source is opened up front
    and kept for the whole call** (the ``rete federate`` command opens one at a
    time): all of them are resident together, each with its handle and the
    caches its query faults in, and a graph built from bytes
    (:func:`build`) is whole in memory. For many or large sources, run the
    command line instead, or federate a few at a time yourself.

    A SELECT is a bag, like the query on one file: a row a source returns twice
    is two rows, and with one source the answer is exactly :meth:`Graph.query`'s.
    The same row from *different* sources counts once under ``DISTINCT`` (or
    ``REDUCED``); with ``disjoint=True`` the sources' rows are simply added; by
    default its count is the largest over the sources, which is what overlapping
    copies of one graph give (a triple stored in two files is not answered
    twice). ASK is true if any source says so, CONSTRUCT triples are unioned
    (a set). There are no joins across sources.

    ``route=True`` skips a source whose predicates (read from its summary)
    cannot match the query's.

    Over two or more sources, ``ORDER BY``, ``OFFSET`` and ``LIMIT`` apply to the
    merged rows, and ``COUNT``, ``SUM``, ``MIN`` and ``MAX`` merge across
    sources. ``COUNT`` and ``SUM`` only with ``disjoint=True`` (no triple is
    stored in two sources); otherwise a triple held twice would count twice.
    What cannot merge (``AVG``, ``GROUP_CONCAT``, ``HAVING``, an ``ORDER BY`` on
    an expression) raises :class:`ValueError`, naming why. A failing source
    raises :class:`RuntimeError`; no partial result is returned.

    ``union_default_graph`` and ``quoted_triple_syntax`` are passed to every
    source, as for :meth:`Graph.query`. ``limits`` bounds the federation as a
    whole (see :meth:`Graph.query`): the time is one deadline from the start,
    ``max_fetch_bytes`` is one budget that each source spends from what the
    earlier ones left (the bytes of opening a source count too, but a source is
    already open when you pass it, so those are not charged here),
    ``max_rows_held`` bounds each source's working rows and the merged rows,
    ``max_result_rows`` bounds the merged result. A spent budget raises
    :class:`QueryBudgetError` with nothing in part.
    """
    graphs = [s if isinstance(s, Graph) else open(s) for s in sources]
    env = json.loads(
        _rete.federate(
            [g._g for g in graphs],
            [g.source for g in graphs],
            query,
            route=route,
            disjoint=disjoint,
            union_default_graph=union_default_graph,
            quoted_triple_syntax=quoted_triple_syntax,
            **_limit_kwargs(limits),
        )
    )
    return Federation(_decode(env), env["federation"]["sources"])


# rdflib Datasets label their default graph with this IRI; when serialized to
# N-Quads it must not become a named graph in the .rete file.
_RDFLIB_DEFAULT_GRAPH = "<urn:x-rdflib:default>"


def _as_text_source(source: Any, format: str) -> Tuple[Union[str, bytes], str]:
    """Normalize a source to ``(rdf_text_or_bytes, format)``.

    Text passes through with its declared ``format``. A **graph object from
    another RDF library** — anything with a ``.serialize(format=...)`` method
    (duck-typed; no rdflib dependency here) — serializes as N-Triples, or as
    N-Quads when context-aware (rdflib ``Dataset``/``ConjunctiveGraph``) so
    its named graphs survive the round trip.
    """
    if hasattr(source, "serialize") and not isinstance(source, (str, bytes)):
        context_aware = bool(getattr(source, "context_aware", False))
        text = source.serialize(format="nquads" if context_aware else "nt")
        if isinstance(text, bytes):  # rdflib < 6 returned bytes
            text = text.decode("utf-8")
        if context_aware and _RDFLIB_DEFAULT_GRAPH in text:
            # Strip rdflib's synthetic default-graph label so those triples
            # land in the .rete default graph, not a bogus named graph.
            text = text.replace(f" {_RDFLIB_DEFAULT_GRAPH} .", " .")
        return text, ("nq" if context_aware else "nt")
    return source, format


def build_record(image: bytes) -> Optional[Dict[str, Any]]:
    """The build record of a ``.rete`` image as a dict, or ``None`` when it has
    none. It says how the file came to be: ``front_end`` (``"python"`` for a
    build made here), the ``engine`` (version, commit, target, features), the
    ``params`` of the build, the ``inputs`` (a label, length and BLAKE3 each)
    and the ``counts``. It is outside the content hash.

    ``query_costs`` describes the file as it is: when ``rete convert`` measured
    the starter queries on the converted file, its figures (their
    ``context.layout`` says ``"0x08 (converted)"``) are returned here, and the
    ones measured on the old layout move to ``source_query_costs``. Each entry
    of ``conversions`` keeps its own ``query_costs``."""
    raw = _rete.read_build_record(bytes(image))
    if not raw:
        return None
    record = json.loads(raw)
    for conversion in reversed(record.get("conversions") or []):
        if conversion.get("query_costs"):
            if "query_costs" in record:
                record["source_query_costs"] = record["query_costs"]
            record["query_costs"] = conversion["query_costs"]
            break
    return record


def verify(image: bytes) -> bool:
    """Check an image's content hash and, in format 0x08, every section digest
    against its bytes."""
    return _rete.verify_image(bytes(image))


def _surface(source: Any, fmt: str, quoted_triple_syntax: Optional[str]) -> str:
    """The value to hand the engine for ``quoted_triple_syntax``. Not given means
    the default, RDF 1.2 (``""``); and then a Turtle/TriG source that uses
    ``<< s p o >>`` with no ``VERSION`` directive earns a :class:`UserWarning`,
    because the same bytes mean a quoted triple to RDF-star."""
    if quoted_triple_syntax is not None:
        return quoted_triple_syntax
    if fmt in ("ttl", "trig") and isinstance(source, (str, bytes)):
        note = _rete.reifier_notice(source)
        if note:
            warnings.warn(
                f"{note}: pass quoted_triple_syntax='rdf-star'.",
                UserWarning,
                stacklevel=3,
            )
    return ""


def build(
    source: Any,
    format: str = "nt",
    *,
    quoted_triple_syntax: Optional[str] = None,
    blobs: Union[bool, int] = False,
    seal_key: Union[str, bytes, None] = None,
    seal_keys: Optional[Dict[int, Union[str, bytes]]] = None,
    seal_predicates: Optional[Dict[str, int]] = None,
    seal_base64: Any = _UNSET,
) -> bytes:
    """Build a complete ``.rete`` file image, ready for :func:`open`.

    ``source`` is either RDF **text** (``format`` = ``"nt"``, ``"nq"`` —
    named graphs become a dataset — ``"ttl"``, ``"trig"``, or ``"rdfxml"``),
    a Jelly file's **bytes** (``format="jelly"``; Jelly is binary, so it is
    never text), or a graph object from another RDF library (see
    :func:`_as_text_source`).

    ``quoted_triple_syntax`` decides what Turtle/TriG ``<< s p o >>`` means,
    with the values and default of ``rete build --quoted-triple-syntax``:
    ``"rdf12"`` (default) reads RDF 1.2 — ``<<( s p o )>>`` is a triple term,
    ``<< s p o >>`` a reifier, ``{| … |}`` an annotation; ``"rdf-star"`` reads
    ``<< s p o >>`` as a quoted triple, which is what releases before 0.8 did
    by default. The same bytes are two different graphs under the two, so a
    Turtle/TriG source that uses ``<< s p o >>`` with no ``VERSION "1.2"`` and
    no explicit ``quoted_triple_syntax`` raises a :class:`UserWarning`.
    N-Triples, N-Quads and RDF/XML ignore it (their reader takes both
    spellings). (The Pyodide wheel has no RDF 1.2 Turtle reader: it reads plain
    Turtle/TriG and refuses ``<<``, ``{|`` and the rest by name.)

    ``blobs`` is ``rete build --blobs[=MIN]``: ``True`` stores every
    ``xsd:base64Binary`` object of at least 16 KiB (decoded) once, raw, in the
    file's blob section; an ``int`` sets that threshold in bytes (at least 1).
    ``False`` (default): no blob section. Queries return the same base64
    literal either way.

    ``seal_key`` is ``rete build --seal-key``: 64 hex characters (or 32 bytes).
    Every canonical ``xsd:base64Binary`` object, whatever its size, is then
    encrypted into the blob section and the graph keeps a ``rete:sealed``
    reference; read it back with ``open(..., keys=[seal_key])``. A value that
    cannot be sealed (not canonical base64, or inside a quoted triple) raises
    :class:`ValueError`.

    To seal the literal values of chosen predicates, each under its own key, give
    ``seal_keys`` (slot number to key), ``seal_predicates`` (predicate IRI to
    slot) and ``seal_base64`` (the slot of the base64 values no predicate covers,
    or ``None`` to leave them in clear): ``build(text, seal_keys={0: k0, 1: k1},
    seal_predicates={"http://schema.org/email": 1}, seal_base64=0)``. Open it with
    ``keys=[k0, k1]``; a slot whose key is missing reads as ``rete:sealed``
    terms. A predicate with an IRI or blank node as an object raises
    :class:`ValueError`.

    This is the one-shot path with defaults. For step-by-step configuration —
    a Dataset Card, pyramid options, the full-text index — use :class:`Builder`.
    For large datasets prefer the ``rete build`` CLI, which streams,
    compresses harder, and never holds the whole graph in memory.
    """
    text, fmt = _as_text_source(source, format)
    return _rete.build(
        text,
        fmt,
        _surface(text, fmt, quoted_triple_syntax),
        blobs=blobs,
        seal_key=_seal_spec(seal_key, seal_keys, seal_predicates, seal_base64),
    )


_FORMAT_BY_SUFFIX = {
    ".nt": "nt",
    ".nq": "nq",
    ".nquads": "nq",
    ".ttl": "ttl",
    ".turtle": "ttl",
    ".trig": "trig",
    ".rdf": "rdfxml",
    ".owl": "rdfxml",
    ".xml": "rdfxml",
    ".jelly": "jelly",
    ".jsonld": "jsonld",
    ".yamlld": "yamlld",
}


class Builder:
    """Lazily configure a ``.rete`` build, then :meth:`run` and :meth:`export`.

    Every configuration step just records intent and returns ``self`` (so calls
    chain); nothing parses or builds until :meth:`run`. Changing any setting
    after a run invalidates the cached result, and the next :meth:`run`,
    :meth:`export`, or :meth:`graph` rebuilds.

        import rete_graph as rete

        builder = (
            rete.Builder()
            .add_file("people.ttl")
            .add(rdflib_graph)
            .card(title="People", license="CC0-1.0")
            .pyramid(algo="louvain")
            .text_index()
        )
        builder.run()                    # -> bytes; stats in builder.stats
        builder.export("people.rete")    # write the file
        g = builder.graph()              # or query it right away

    See the "Python: build a .rete" tutorial in the docs for the full
    walkthrough (card fields, pyramid trade-offs, verification).
    """

    def __init__(self) -> None:
        self._sources: List[Tuple[Union[str, bytes], str, str, Optional[str]]] = []
        self._card: Optional[Dict[str, Any]] = None
        self._pyramid: bool = True
        self._pyramid_algo: str = "louvain"
        self._text_index: bool = False
        self._type_predicate: Optional[str] = None
        self._derive_card: bool = False
        self._blobs: Union[bool, int] = False
        self._seal_key: Optional[str] = None
        self._seal_plan: Optional[str] = None
        self._bytes: Optional[bytes] = None
        #: Build statistics from the last :meth:`run` (``statements``,
        #: ``defaultTriples``, ``namedGraphs``, ``terms``, ``pyramidLevels``).
        self.stats: Optional[Dict[str, Any]] = None

    def _invalidate(self) -> None:
        self._bytes = None
        self.stats = None

    # -- sources ------------------------------------------------------------

    def add(
        self,
        source: Any,
        format: str = "nt",
        *,
        quoted_triple_syntax: Optional[str] = None,
        name: Optional[str] = None,
    ) -> "Builder":
        """Queue RDF text (``"nt"``/``"nq"``/``"ttl"``/``"trig"``/``"rdfxml"``),
        the bytes of a Jelly file (``"jelly"``), or a graph object from another
        RDF library. May be called many times;
        all sources merge into one graph (named graphs from N-Quads/TriG
        sources survive). ``quoted_triple_syntax`` is per source, as in
        :func:`build`. ``name`` is how the build record names this input
        (a file name, never a path); without it the record says ``string`` or
        ``bytes``."""
        text, fmt = _as_text_source(source, format)
        self._sources.append(
            (text, fmt, _surface(text, fmt, quoted_triple_syntax), name)
        )
        self._invalidate()
        return self

    def add_file(
        self,
        path: Union[str, "os.PathLike[str]"],
        format: Optional[str] = None,
        *,
        quoted_triple_syntax: Optional[str] = None,
    ) -> "Builder":
        """Queue an RDF file; the format is inferred from the suffix
        (``.nt``, ``.nq``, ``.ttl``, ``.trig``, ``.rdf``/``.owl``/``.xml``,
        ``.jelly``) unless given. ``quoted_triple_syntax`` as in :func:`build`.
        The build record names the input by the file's name (no directory),
        as the CLI's record does."""
        fspath = os.fspath(path)
        name = os.path.basename(fspath)
        fmt = format or _FORMAT_BY_SUFFIX.get(os.path.splitext(fspath)[1].lower())
        if fmt is None:
            raise ValueError(
                f"cannot infer RDF format from {fspath!r}; pass format='nt'|'nq'|'ttl'|'trig'|'rdfxml'|'jelly'|'jsonld'|'yamlld'"
            )
        if fmt == "jelly":  # binary: the file's bytes, not text
            with io.open(fspath, "rb") as fb:
                self._sources.append((fb.read(), fmt, quoted_triple_syntax or "", name))
        else:
            with io.open(fspath, "r", encoding="utf-8") as fh:
                text = fh.read()
                self._sources.append(
                    (text, fmt, _surface(text, fmt, quoted_triple_syntax), name)
                )
        self._invalidate()
        return self

    # -- the dataset card -----------------------------------------------------

    #: The rete-defined curated card fields settable as bare keywords beyond
    #: the named parameters of :meth:`card` (the list is the CLI's
    #: ``--card-file`` one). Any other keyword is refused: a publisher's own
    #: field goes in ``extra={...}``, the card's bounded custom bag — the top
    #: level stays rete's namespace, so a future official field can never
    #: collide with a custom one.
    _CARD_FIELDS = frozenset(
        {
            "base_iri",
            "version",
            "creators",
            "publisher",
            "canonical_url",
            "sparql_endpoint",
            "source_date",
            "derived_from",
            "doi",
            "cite_as",
            "keywords",
            "theme",
        }
    )

    def card(
        self,
        *,
        title: Optional[str] = None,
        description: Optional[str] = None,
        license: Optional[str] = None,
        source: Optional[str] = None,
        created: Optional[str] = None,
        example_queries: Optional[List[str]] = None,
        **extra: Any,
    ) -> "Builder":
        """Set the embedded Dataset Card's curated fields (repeat calls merge).

        Keywords naming a rete-defined field (``version``, ``creators``,
        ``publisher``, ``canonical_url``, ``sparql_endpoint``, ``source_date``,
        ``derived_from``, ``doi``, ``cite_as``, ``keywords`` [free-text tags →
        ``dcat:keyword``/``schema:keywords``], ``theme`` [controlled-vocabulary
        IRIs → ``dcat:theme``], ``base_iri`` [an absolute IRI that overrides the
        derived ``signals.base_iri``; needs :meth:`derive_card`]) set that
        field. **Any other keyword raises** ``TypeError``: publisher-defined
        custom fields go in ``extra={...}``, a dict merged into the card's
        ``extra`` bag (structured values included). The bag is bounded (8 KB serialized, ≤64 keys,
        ≤128-byte keys, nesting ≤3 levels — enforced by the ``rete build``
        CLI; this client writes the card it is given) and folds into the
        file's content hash like every curated field.

        The counts (``triple_count``, ``quad_count``, ``named_graph_count``,
        ``term_count``) and ``format_version`` are filled in automatically at
        build time — read the card back with :meth:`Graph.card` or the
        ``rete card`` CLI.

        This writes the *curated* half only. Add :meth:`derive_card` to also
        compute the auto-derived profile (predicates, classes, vocabularies,
        signals, the starter-query library) the way ``rete build --card`` does.
        """
        unknown = sorted(k for k in extra if k != "extra" and k not in self._CARD_FIELDS)
        if unknown:
            raise TypeError(
                "card() got unknown field(s) "
                + ", ".join(repr(k) for k in unknown)
                + ". Curated fields: title, description, license, source, created, "
                + "example_queries, "
                + ", ".join(sorted(self._CARD_FIELDS))
                + ". Put publisher-defined fields in extra={...}."
            )
        fields: Dict[str, Any] = {
            "title": title,
            "description": description,
            "license": license,
            "source": source,
            "created": created,
            "example_queries": example_queries,
        }
        bag: Dict[str, Any] = {}
        for key, value in extra.items():
            if value is None:
                continue
            if key == "extra":
                if not isinstance(value, dict):
                    raise ValueError("extra= must be a dict of custom fields")
                bag.update(value)
            else:
                fields[key] = value
        merged = dict(self._card or {})
        merged.update({k: v for k, v in fields.items() if v is not None})
        if bag:
            existing = dict(merged.get("extra") or {})
            existing.update(bag)
            merged["extra"] = existing
        self._card = merged
        self._invalidate()
        return self

    def example(
        self,
        sparql: str,
        *,
        title: Optional[str] = None,
        question: Optional[str] = None,
        dimension: str = "custom",
        id: Optional[str] = None,
    ) -> "Builder":
        """Attach a runnable example SPARQL query to the Dataset Card.

        Examples travel **inside** the file (the card's rich ``queries``
        library) and are read back by every client — :meth:`Graph.examples`
        here, ``rete card`` in the CLI, the playground's starter queries.
        ``title`` is the short human name, ``question`` the plain-language
        question it answers. May be called many times.

        For a full auto-generated query library — overview, labels, topology
        tiers instantiated from the data's own vocabulary — add
        :meth:`derive_card`; anything added here is appended to it.
        """
        merged = dict(self._card or {})
        queries = list(merged.get("queries", []))
        n = len(queries) + 1
        # Every field below is REQUIRED by the card schema readers — emitting
        # a partial entry would make `rete card` reject the whole card.
        queries.append(
            {
                "id": id or f"ex-{n}",
                "title": title or f"Example {n}",
                "dimension": dimension,
                "question": question or title or f"Example {n}",
                "sparql": sparql,
                "tier": "index",
                "requires": [],
            }
        )
        merged["queries"] = queries
        self._card = merged
        self._invalidate()
        return self

    # -- build options --------------------------------------------------------

    def pyramid(self, enabled: bool = True, *, algo: str = "louvain") -> "Builder":
        """Configure the community pyramid: ``algo="louvain"`` (topological
        communities, the default) or ``"types"`` (one community per
        ``rdf:type`` class). ``pyramid(False)`` skips it entirely — the file
        stays fully queryable and smaller, but loses the summary/progressive
        views and label prefix search."""
        self._pyramid = enabled
        self._pyramid_algo = algo
        self._invalidate()
        return self

    def text_index(self, enabled: bool = True) -> "Builder":
        """Add the opt-in full-text word index (powers
        :meth:`Graph.text_search` and fast ``CONTAINS`` filters)."""
        self._text_index = enabled
        self._invalidate()
        return self

    def blobs(self, min_bytes: Union[bool, int] = True) -> "Builder":
        """Store files in the blob section, as ``rete build --blobs[=MIN]``:
        every ``xsd:base64Binary`` object of at least ``min_bytes`` decoded
        bytes (``True``: 16 KiB) is kept once, raw, and range-readable, instead
        of as base64 in the dictionary. Queries return the same literal.
        ``blobs(False)`` turns it off again (the default)."""
        self._blobs = min_bytes
        self._invalidate()
        return self

    def seal_key(self, key: Union[str, bytes, None]) -> "Builder":
        """Seal every canonical ``xsd:base64Binary`` object under ``key`` (64 hex
        characters or 32 bytes), as ``rete build --seal-key``; see :func:`build`.
        ``seal_key(None)`` turns it off again (the default)."""
        self._seal_key = None if key is None else _key_hex(key)
        self._seal_plan = None
        self._invalidate()
        return self

    def seal_plan(
        self,
        keys: Dict[int, Union[str, bytes]],
        predicates: Optional[Dict[str, int]] = None,
        base64: Any = None,
    ) -> "Builder":
        """Seal the literal objects of ``predicates`` (IRI to slot), each under the
        key of its slot (``keys``: slot to key), and the base64 values no predicate
        covers under slot ``base64`` (``None``: leave them in clear); see
        :func:`build`. It replaces :meth:`seal_key`."""
        self._seal_plan = _seal_spec(None, keys, predicates, base64)
        self._seal_key = None
        self._invalidate()
        return self

    def type_predicate(self, predicate_iri: str) -> "Builder":
        """Force the typing predicate (default: auto-detected ``rdf:type``) —
        used by the ``types`` pyramid and the schema profile."""
        self._type_predicate = predicate_iri
        self._invalidate()
        return self

    def derive_card(self, enabled: bool = True) -> "Builder":
        """Also compute the card's **auto-derived profile**, exactly as
        ``rete build --card`` does.

            rete.Builder().add_file("people.ttl").card(title="People").derive_card()

        Adds the half a client build used to have to do without: the predicate
        and class histograms, the vocabulary list, the datatype and language
        distributions, the class-link quotient, the top hubs, the affordance
        signals (label predicate, base IRI, temporal/spatial extent, …) and the
        tiered starter-query library, instantiated with this graph's own
        vocabulary. Same code as the CLI, so the same graph and the same
        curated fields produce a byte-identical card.

        Anything :meth:`example` added is appended to the derived query library.

        **Off by default, deliberately.** Derivation walks the graph twice more
        and holds a subject→class map for the pass; that is a real cost on a
        large build, and leaving today's behaviour untouched means a caller who
        upgrades ``rete-graph`` gets the same bytes they got before.

        Turning it on also **tightens validation**: the curated half is then
        held to the exact rules ``rete build --card-file`` enforces (reserved
        top level, ``theme`` must be a controlled-vocabulary IRI, the ``extra``
        bag is bounded), so a card this accepts is one the CLI accepts.
        """
        self._derive_card = enabled
        self._invalidate()
        return self

    # -- execution --------------------------------------------------------------

    def run(self) -> bytes:
        """Build (or return the cached) ``.rete`` file image; fills
        :attr:`stats`."""
        if self._bytes is None:
            if not self._sources:
                raise ValueError("add at least one source before run()")
            if self._card and "base_iri" in self._card and not self._derive_card:
                raise ValueError(
                    "card(base_iri=...) overrides the derived signals.base_iri, "
                    "so it needs .derive_card(); without it the card has no "
                    "signals to override"
                )
            card_json = json.dumps(self._card) if self._card else None
            data, stats_json = _rete.build_dataset(
                self._sources,
                card_json,
                self._pyramid,
                self._pyramid_algo,
                self._text_index,
                self._type_predicate,
                self._derive_card,
                blobs=self._blobs,
                seal_key=self._seal_plan or self._seal_key,
            )
            self._bytes = bytes(data)
            self.stats = json.loads(stats_json)
        return self._bytes

    def export(self, path: Union[str, "os.PathLike[str]"]) -> str:
        """Write the built file to ``path`` (building first if needed) and
        return the path. The file is complete and immutable — host it anywhere
        that serves HTTP ``Range`` and it is queryable in place."""
        fspath = os.fspath(path)
        with io.open(fspath, "wb") as fh:
            fh.write(self.run())
        return fspath

    def graph(self) -> Graph:
        """Open the built image for querying (building first if needed)."""
        return open(self.run())

    def __repr__(self) -> str:
        built = f"built {self.stats['statements']} statements" if self.stats else "not built"
        return f"<rete_graph.Builder: {len(self._sources)} source(s), {built}>"
