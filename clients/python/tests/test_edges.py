"""The graph as integers: ``edges``, ``edge_chunks``, ``csr``, ``query_edges``
and ``node_terms``. Every result is checked against the string path: the same
edges as ``SELECT ?s ?o``, after decoding.

The fixture has named graphs, blank nodes, literal objects (plain, typed,
language-tagged) and a quoted triple.
"""

from __future__ import annotations

import sys

import pytest

import rete_graph as rete

NQ = """\
<http://ex/a> <http://ex/knows> <http://ex/b> .
<http://ex/b> <http://ex/knows> <http://ex/c> .
<http://ex/a> <http://ex/likes> <http://ex/c> .
<http://ex/a> <http://ex/likes> <http://ex/b> .
<http://ex/a> <http://ex/name> "Alice" .
<http://ex/a> <http://ex/age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .
<http://ex/a> <http://ex/label> "Alicia"@es .
_:x <http://ex/knows> _:y .
_:y <http://ex/knows> <http://ex/a> .
<http://ex/c> <http://ex/knows> _:x .
<< <http://ex/a> <http://ex/knows> <http://ex/b> >> <http://ex/source> <http://ex/wiki> .
<http://ex/a> <http://ex/knows> <http://ex/z> <http://ex/g1> .
<http://ex/z> <http://ex/name> "Zed" <http://ex/g1> .
<http://ex/a> <http://ex/knows> <http://ex/b> <http://ex/g1> .
<http://ex/z> <http://ex/knows> <http://ex/a> <http://ex/g2> .
"""


@pytest.fixture(scope="module")
def g():
    return rete.open(rete.build(NQ, "nq"))


def _decoded(g, src, dst, nodes=None):
    s = g.node_terms(src, nodes=nodes)
    d = g.node_terms(dst, nodes=nodes)
    return sorted(zip(s, d))


def _string_pairs(g, query, **kw):
    rows = g.query(query, **kw)
    return sorted((r["s"].n3, r["o"].n3) for r in rows)


ALL = "SELECT ?s ?o WHERE { ?s ?p ?o FILTER(!isLiteral(?o)) }"


def test_default_graph_edges_equal_the_string_projection(g):
    want = _string_pairs(g, ALL)
    assert len(want) >= 8
    dense = g.edges()
    assert len(dense) == len(want) == len(dense.dst)
    assert _decoded(g, dense.src, dense.dst, dense.nodes) == want
    dic = g.edges(ids="dictionary")
    assert dic.nodes is None
    assert _decoded(g, dic.src, dic.dst) == want
    assert dic.node_count == g.node_count
    assert dense.node_count == len(dense.nodes) < g.node_count
    assert dense.pred is None
    # Dense ids are the ranks of the file ids.
    assert list(dense.nodes) == sorted(set(dic.src) | set(dic.dst))
    assert all(dense.nodes[a] == b for a, b in zip(dense.src, dic.src))


def test_graph_selectors_follow_the_query_flags(g):
    union = g.edges(union_default_graph=True)
    assert _decoded(g, union.src, union.dst, union.nodes) == _string_pairs(
        g, ALL, union_default_graph=True
    )
    assert len(union) > len(g.edges())
    one = g.edges(graph="http://ex/g1")
    assert _decoded(g, one.src, one.dst, one.nodes) == [
        ("<http://ex/a>", "<http://ex/b>"),
        ("<http://ex/a>", "<http://ex/z>"),
    ]
    both = g.edges(graph=["<http://ex/g1>", "http://ex/g2"])
    assert len(both) == 3
    assert len(g.edges(graph="http://ex/nope")) == 0
    with pytest.raises(ValueError, match="two ways"):
        g.edges(graph="http://ex/g1", union_default_graph=True)


def test_predicates_and_the_predicate_column(g):
    knows = g.edges(predicate="http://ex/knows")
    want = _string_pairs(g, "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }")
    assert _decoded(g, knows.src, knows.dst, knows.nodes) == want
    two = g.edges(predicate=["http://ex/knows", "<http://ex/likes>", "http://ex/missing"],
                  with_predicate=True)
    assert two.missing_predicates == ["http://ex/missing"]
    names = g.predicate_terms(two.pred)
    assert set(names) == {"<http://ex/knows>", "<http://ex/likes>"}
    assert names.count("<http://ex/likes>") == 2
    assert len(g.edges(predicate="http://ex/missing")) == 0


def test_chunks_are_the_whole(g):
    whole = g.edges(union_default_graph=True, with_predicate=True)
    want = sorted(zip(whole.src, whole.dst, whole.pred))
    for size in (1, 3, 1000):
        chunks = g.edge_chunks(size, union_default_graph=True, with_predicate=True)
        got = []
        for s, d, p in chunks:
            assert len(s) == len(d) == len(p) > 0
            got.extend(zip(s, d, p))
        assert sorted(got) == want, size
        assert list(chunks.nodes) == list(whole.nodes)
        assert chunks.node_count == whole.node_count
    plain = list(g.edge_chunks(2, ids="dictionary"))
    assert all(len(c) == 2 for c in plain)


def test_csr_matches_the_edges(g):
    e = g.edges(union_default_graph=True)
    adj = {}
    for s, d in zip(e.src, e.dst):
        adj.setdefault(int(s), []).append(int(d))
    out = g.csr(union_default_graph=True)
    assert out.direction == "out" and out.rows_in_index_order
    assert len(out.indptr) == out.node_count + 1 == e.node_count + 1
    assert out.indptr[-1] == len(out.indices) == len(e)
    for r in range(out.node_count):
        row = sorted(out.indices[out.indptr[r]: out.indptr[r + 1]])
        assert row == sorted(adj.get(r, []))
    inn = g.csr(union_default_graph=True, direction="in")
    assert inn.direction == "in"
    back = out.transpose()
    assert back.direction == "in"
    assert list(back.indptr) == list(inn.indptr)
    for r in range(inn.node_count):
        assert sorted(back.indices[back.indptr[r]: back.indptr[r + 1]]) == sorted(
            inn.indices[inn.indptr[r]: inn.indptr[r + 1]]
        )
    simple = g.csr(simple=True)
    for r in range(simple.node_count):
        row = list(simple.indices[simple.indptr[r]: simple.indptr[r + 1]])
        assert row == sorted(set(row))
    assert not g.csr(predicate=["http://ex/knows", "http://ex/likes"]).rows_in_index_order
    assert g.csr(predicate="http://ex/knows").rows_in_index_order
    with pytest.raises(ValueError, match="direction"):
        g.csr(direction="sideways")


def test_query_columns_and_nulls(g):
    q = g.query_edges("SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }")
    assert q.vars == ["s", "o"]
    assert _decoded(g, q["s"], q["o"], q.nodes) == _string_pairs(
        g, "SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }"
    )
    assert q.nulls == 0 and len(q) == q.query_rows
    q = g.query_edges("SELECT ?s ?o WHERE { ?s ?p ?o }", vars=["?o", "s"], nulls="drop")
    assert q.vars == ["o", "s"]
    assert q.nulls > 0 and len(q) == q.query_rows - q.nulls
    with pytest.raises(ValueError, match=r"\?o is a literal"):
        g.query_edges("SELECT ?s ?o WHERE { ?s <http://ex/name> ?o }")
    kept = g.query_edges("SELECT ?s ?o WHERE { ?s <http://ex/name> ?o }", nulls="keep", ids="dictionary")
    assert set(kept["o"]) == {rete.NO_NODE}
    with pytest.raises(ValueError, match="computed"):
        g.query_edges(
            'SELECT ?s ?o WHERE { ?s <http://ex/likes> ?x BIND(IRI("http://nowhere/q") AS ?o) }'
        )
    with pytest.raises(ValueError, match="unbound"):
        g.query_edges("SELECT ?s ?o WHERE { ?s <http://ex/likes> ?x OPTIONAL { ?x <http://ex/likes> ?o } }")
    with pytest.raises(ValueError, match="nulls"):
        g.query_edges("SELECT ?s WHERE { ?s ?p ?o }", nulls="maybe")
    with pytest.raises(ValueError, match="does not project"):
        g.query_edges("SELECT ?s WHERE { ?s ?p ?o }", vars=["nope"])


def test_node_terms_and_unknown_ids(g):
    e = g.edges()
    terms = e.terms([0, 1])
    assert all(t.startswith(("<", "_:")) for t in terms)
    assert g.node_terms([g.node_count, 2**32 - 1]) == [None, None]
    assert g.node_terms([]) == []
    with pytest.raises(TypeError):
        g.node_terms([0.5])


def test_limits_stop_with_a_named_budget(g):
    n = len(g.edges())
    with pytest.raises(ValueError, match="result rows"):
        g.edges(limits={"max_result_rows": n - 1})
    assert len(g.edges(limits={"max_result_rows": n})) == n
    with pytest.raises(ValueError, match="unknown limits"):
        g.edges(limits={"max_rows": 1})
    with pytest.raises(ValueError, match="elapsed time"):
        g.edges(limits={"timeout": 0})
    with pytest.raises(ValueError, match="result rows"):
        for _ in g.edge_chunks(1, limits={"max_result_rows": 2}):
            pass
    with pytest.raises(ValueError, match="result rows"):
        g.query_edges(ALL, limits={"max_result_rows": 1})


def test_a_remote_file_reads_ranges_and_reports_them(serve_bytes):
    lines = []
    for i in range(40000):
        lines.append(f"<http://ex/n{i}> <http://ex/next> <http://ex/n{(i + 1) % 40000}> .")
        lines.append(f"<http://ex/n{i}> <http://ex/skip> <http://ex/n{(i * 7 + 3) % 40000}> .")
        lines.append(f'<http://ex/n{i}> <http://ex/label> "node {i}" .')
    image = rete.build("\n".join(lines) + "\n", "nt")
    local = rete.open(image)
    remote = rete.open(serve_bytes(image))
    want = local.edges(predicate="http://ex/skip")
    got = remote.edges(predicate="http://ex/skip")
    assert list(got.src) == list(want.src) and list(got.dst) == list(want.dst)
    assert 0 < got.fetched["bytes"] < len(image)
    assert got.fetched["requests"] >= 1
    assert want.fetched == {"bytes": 0, "requests": 0}
    # A few terms cost a few chunks, not the dictionary.
    before = remote.stats()["bytes"]
    assert remote.node_terms(got.nodes[:3]) == local.node_terms(want.nodes[:3])
    assert remote.stats()["bytes"] - before < len(image) // 2



def test_arrays_are_numpy_views_when_numpy_is_there(g):
    np = pytest.importorskip("numpy")
    e = g.edges(with_predicate=True)
    for a in (e.src, e.dst, e.pred, e.nodes):
        assert isinstance(a, np.ndarray) and a.dtype == np.dtype("<u4")
        assert not a.flags.writeable and a.base is not None
    assert e.src.max() < e.node_count
    c = g.csr()
    assert c.indptr.dtype == np.dtype("<u8") and c.indices.dtype == np.dtype("<u4")
    # The CSR a user builds from it in two lines (SciPy is the user's).
    adj = {int(r): list(map(int, c.indices[c.indptr[r]: c.indptr[r + 1]])) for r in range(c.node_count)}
    assert sum(len(v) for v in adj.values()) == len(c)
    # numpy ids go in, mapped through the dense nodes.
    assert g.node_terms(np.array([0, 1], dtype="int64"), nodes=e.nodes) == g.node_terms(e.nodes[:2])


def test_arrow_when_pyarrow_is_there(g):
    pytest.importorskip("numpy")
    pa = pytest.importorskip("pyarrow")
    e = g.edges(with_predicate=True)
    t = e.to_arrow()
    assert isinstance(t, pa.Table) and t.column_names == ["src", "dst", "pred"]
    assert t.num_rows == len(e)
    assert t.column("src").to_pylist() == list(map(int, e.src))
    q = g.query_edges("SELECT ?s ?o WHERE { ?s <http://ex/knows> ?o }").to_arrow()
    assert q.column_names == ["s", "o"]

    c64 = g.csr(index_width=64)
    assert c64.index_width == 64
    arr64 = c64.to_arrow()
    indptr64, indices64 = arr64
    assert isinstance(indptr64, pa.UInt64Array) and indptr64.type == pa.uint64()
    assert isinstance(indices64, pa.UInt64Array) and indices64.type == pa.uint64()
    assert indptr64.null_count == 0 and indices64.null_count == 0
    assert indptr64.to_pylist() == list(map(int, c64.indptr))
    assert indices64.to_pylist() == list(map(int, c64.indices))
    t64 = c64.transpose()
    assert t64.index_width == 64

    c32 = g.csr(index_width=32)
    assert c32.index_width == 32
    assert c32.to_arrow().indices.type == pa.uint32()
    assert list(map(int, c64.indices)) == list(map(int, c32.indices))
    with pytest.raises(ValueError, match="index_width"):
        g.csr(index_width=16)


def test_without_numpy_the_arrays_are_memoryviews(g, monkeypatch):
    monkeypatch.setitem(sys.modules, "numpy", None)  # import numpy -> ImportError
    e = g.edges()
    assert isinstance(e.src, memoryview) and e.src.format == "I" and e.src.readonly
    assert _decoded(g, e.src, e.dst, e.nodes) == _string_pairs(g, ALL)
    c = g.csr()
    assert c.indptr.format == "Q" and c.indices.format == "I"
    assert c.indptr[-1] == len(c.indices)
    c64 = g.csr(index_width=64)
    assert c64.indptr.format == "Q" and c64.indices.format == "Q"
    assert list(c64.indices) == list(c.indices)
