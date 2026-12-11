"""``limits=`` on every call that runs a query: ``query``, ``query_raw``,
``query_df``, ``gql``, ``gql_df``, ``LocalGraph.query*`` and ``federate``.

A spent budget raises ``QueryBudgetError``, a ``ValueError`` of its own that
the edge calls raise too, so it can be told from a query that does not parse.
"""

from __future__ import annotations

import pytest

import rete_graph as rete

N = 300
NT = "".join(
    f"<http://ex/s{i}> <http://ex/p> <http://ex/o{i % 7}> .\n"
    f"<http://ex/s{i}> <http://ex/n> \"{i}\" .\n"
    for i in range(N)
)
ALL = "SELECT ?s ?o WHERE { ?s <http://ex/p> ?o }"
SORTED = "SELECT ?s ?n WHERE { ?s <http://ex/n> ?n } ORDER BY DESC(?n)"


@pytest.fixture(scope="module")
def image():
    return rete.build(NT)


@pytest.fixture
def g(image):
    return rete.open(image)


BIG = 40_000


@pytest.fixture
def lazy(tmp_path):
    """A graph too big for the first block, opened from disk and read by ranges."""
    text = "".join(
        f"<http://ex/s{i}> <http://ex/n> \"{i}\" .\n"
        f"<http://ex/s{i}> <http://ex/p> <http://ex/o{i % 97}> .\n"
        for i in range(BIG)
    )
    path = tmp_path / "limits.rete"
    path.write_bytes(rete.build(text))
    return rete.open(path)


def test_the_class_is_a_value_error_of_its_own():
    assert issubclass(rete.QueryBudgetError, ValueError)
    assert rete.QueryBudgetError is not ValueError


def test_result_rows(g):
    assert len(g.query(ALL, limits={"max_result_rows": N})) == N
    with pytest.raises(rete.QueryBudgetError, match="result rows") as e:
        g.query(ALL, limits={"max_result_rows": N - 1})
    err = e.value
    assert (err.budget, err.limit) == ("max_result_rows", N - 1)
    assert err.reached >= N
    # Nothing in part, and the graph is fine afterwards.
    assert len(g.query(ALL)) == N


def test_rows_held(g):
    assert len(g.query(SORTED, limits={"max_rows_held": 10_000})) == N
    with pytest.raises(rete.QueryBudgetError, match="intermediate rows") as e:
        g.query(SORTED, limits={"max_rows_held": 10})
    assert e.value.budget == "max_rows_held" and e.value.limit == 10


def test_timeout_is_in_seconds(g):
    with pytest.raises(rete.QueryBudgetError, match="elapsed time") as e:
        g.query(ALL, limits={"timeout": 0})
    assert e.value.budget == "timeout" and e.value.limit == 0
    assert isinstance(e.value.reached, float)
    assert len(g.query(ALL, limits={"timeout": 60})) == N


def test_fetched_bytes_on_a_lazy_open(lazy):
    with pytest.raises(rete.QueryBudgetError, match="bytes fetched") as e:
        lazy.query(SORTED, limits={"max_fetch_bytes": 1})
    assert e.value.budget == "max_fetch_bytes"
    assert len(lazy.query(SORTED, limits={"max_fetch_bytes": 1 << 30})) == BIG


def test_a_budget_is_not_a_syntax_error(g):
    with pytest.raises(ValueError) as e:
        g.query("SELEKT nonsense", limits={"max_result_rows": 1})
    assert not isinstance(e.value, rete.QueryBudgetError)
    with pytest.raises(rete.QueryBudgetError):
        g.query(ALL, limits={"max_result_rows": 1})


def test_unknown_and_empty_limits(g):
    with pytest.raises(ValueError, match="unknown limits"):
        g.query(ALL, limits={"max_row": 1})
    try:
        g.query(ALL, limits={"max_row": 1})
    except ValueError as e:
        assert not isinstance(e, rete.QueryBudgetError)
    assert len(g.query(ALL, limits={})) == N
    assert len(g.query(ALL, limits=None)) == N


def test_query_raw_and_query_df_take_them_too(g):
    with pytest.raises(rete.QueryBudgetError):
        g.query_raw(ALL, limits={"max_result_rows": 2})
    assert g.query_raw(ALL, limits={"max_result_rows": N})["kind"] == "select"
    pytest.importorskip("pandas")
    with pytest.raises(rete.QueryBudgetError):
        g.query_df(ALL, limits={"max_result_rows": 2})
    assert len(g.query_df(ALL, limits={"max_result_rows": N})) == N


def test_gql_takes_them(g):
    q = "MATCH (s) RETURN s"
    with pytest.raises(rete.QueryBudgetError):
        g.gql(q, limits={"max_result_rows": 2})
    pytest.importorskip("pandas")
    with pytest.raises(rete.QueryBudgetError):
        g.gql_df(q, limits={"max_result_rows": 2})
    assert len(g.gql(q, limits={"max_result_rows": 10 * N})) >= N


def test_a_construct_is_bounded_by_its_triples(g):
    q = "CONSTRUCT { ?s <http://ex/q> ?o } WHERE { ?s <http://ex/p> ?o }"
    assert len(g.query(q, limits={"max_result_rows": N})) == N
    with pytest.raises(rete.QueryBudgetError):
        g.query(q, limits={"max_result_rows": 5})


def test_the_edge_calls_raise_the_same_class(g):
    with pytest.raises(rete.QueryBudgetError, match="result rows"):
        g.edges(limits={"max_result_rows": 1})
    with pytest.raises(rete.QueryBudgetError):
        g.query_edges(ALL, limits={"max_result_rows": 1})


def test_a_local_graph_takes_them_on_every_query_call(tmp_path, image):
    path = tmp_path / "local.rete"
    path.write_bytes(image)
    g = rete.open_local(path)
    g.update("INSERT DATA { <urn:new> <http://ex/p> <http://ex/o0> }")
    assert len(g.query(ALL, limits={"max_result_rows": N + 1})) == N + 1
    with pytest.raises(rete.QueryBudgetError):
        g.query(ALL, limits={"max_result_rows": N})
    with pytest.raises(rete.QueryBudgetError):
        g.query_raw(ALL, limits={"max_result_rows": N})
    pytest.importorskip("pandas")
    with pytest.raises(rete.QueryBudgetError):
        g.query_df(ALL, limits={"max_result_rows": N})
    # The snapshot is an ordinary Graph.
    with pytest.raises(rete.QueryBudgetError):
        g.snapshot().query(ALL, limits={"max_result_rows": N})
    assert g.last_warnings() == [] or isinstance(g.last_warnings(), list)


def test_federate_bounds_the_whole_federation(image):
    a, b = rete.open(image), rete.open(image)
    fed = rete.federate([a, b], ALL, disjoint=True, limits={"max_result_rows": 2 * N})
    assert len(fed.result) == 2 * N
    with pytest.raises(rete.QueryBudgetError, match="result rows"):
        rete.federate([a, b], ALL, disjoint=True, limits={"max_result_rows": N})
    with pytest.raises(rete.QueryBudgetError, match="elapsed time"):
        rete.federate([a, b], ALL, limits={"timeout": 0})
    with pytest.raises(ValueError, match="unknown limits"):
        rete.federate([a], ALL, limits={"bogus": 1})
    assert len(rete.federate([a], ALL).result) == N
