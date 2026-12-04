"""``rete.federate``: union over several graphs, routing, merged modifiers."""

from __future__ import annotations

import pytest

import rete_graph as rete

EX = "http://ex.org/"
A = f'<{EX}a1> <{EX}name> "Ann" .\n<{EX}shared> <{EX}name> "Both" .\n'
B = f'<{EX}b1> <{EX}name> "Bea" .\n<{EX}shared> <{EX}name> "Both" .\n<{EX}b1> <{EX}age> "7" .\n'
C = f'<{EX}c1> <{EX}other> "x" .\n'
Q = f"SELECT ?n WHERE {{ ?s <{EX}name> ?n }}"


@pytest.fixture(scope="module")
def graphs():
    return [rete.open(rete.build(t, "nt")) for t in (A, B, C)]


def names(res):
    return sorted(r["n"].value for r in res)


def test_select_unions_and_dedups(graphs):
    got = rete.federate(graphs[:2], Q)
    assert names(got.result) == ["Ann", "Bea", "Both"]
    assert [s["contributed"] for s in got.sources] == [2, 1]


def test_routing_prunes_disjoint_source(graphs):
    got = rete.federate(graphs, Q)
    assert [s["pruned"] for s in got.sources] == [False, False, True]
    off = rete.federate(graphs, Q, route=False)
    assert not any(s["pruned"] for s in off.sources)
    assert names(off.result) == names(got.result)


def test_ask_is_or(graphs):
    ask = f'ASK {{ ?s <{EX}age> "7" }}'
    assert rete.federate(graphs, ask).result is True
    assert rete.federate(graphs[:1], ask).result is False


def test_accepts_paths(tmp_path):
    paths = []
    for i, t in enumerate((A, B)):
        p = tmp_path / f"{i}.rete"
        p.write_bytes(rete.build(t, "nt"))
        paths.append(str(p))
    assert names(rete.federate(paths, Q).result) == ["Ann", "Bea", "Both"]


def test_limit_and_order_apply_to_the_merged_rows(graphs):
    got = rete.federate(graphs[:2], Q + " ORDER BY ?n LIMIT 2")
    assert [r["n"].value for r in got.result] == ["Ann", "Bea"]


def test_count_needs_disjoint(graphs):
    q = f"SELECT (COUNT(*) AS ?c) WHERE {{ ?s <{EX}name> ?n }}"
    with pytest.raises(ValueError, match="disjoint"):
        rete.federate(graphs[:2], q)
    got = rete.federate(graphs[:2], q, disjoint=True)
    assert [r["c"].value for r in got.result] == ["4"]


def test_unmergeable_aggregate_is_refused(graphs):
    q = f"SELECT (AVG(?a) AS ?m) WHERE {{ ?s <{EX}age> ?a }}"
    # Routing would prune the source without `age`, leaving one source to answer.
    with pytest.raises(ValueError):
        rete.federate(graphs[:2], q, route=False)
    assert rete.federate(graphs[:2], q).result is not None


def test_bad_query_raises(graphs):
    with pytest.raises(ValueError):
        rete.federate(graphs, "SELEKT nothing")


# --- bag semantics -----------------------------------------------------------


def people(who, names):
    return rete.open(
        rete.build(
            "".join(f'<http://{who}/{i}> <{EX}name> "{n}" .\n' for i, n in enumerate(names)),
            "nt",
        )
    )


def counts(res):
    out = {}
    for r in res:
        out[r["n"].value] = out.get(r["n"].value, 0) + 1
    return out


def test_a_single_source_answers_as_the_direct_query():
    a = people("a", ["Ana", "Ana", "Bo"])
    direct = [r["n"].value for r in a.query(Q)]
    assert sorted(direct) == ["Ana", "Ana", "Bo"]
    assert sorted(names(rete.federate([a], Q).result)) == sorted(direct)
    assert counts(rete.federate([a], Q, disjoint=True).result) == {"Ana": 2, "Bo": 1}


def test_a_sources_own_duplicates_are_kept():
    a, b = people("a", ["Ana", "Ana", "Bo"]), people("b", ["Cy"])
    for disjoint in (False, True):
        got = rete.federate([a, b], Q, disjoint=disjoint)
        assert counts(got.result) == {"Ana": 2, "Bo": 1, "Cy": 1}


def test_the_same_row_across_sources():
    a = people("a", ["Ana", "Ana", "Bo"])
    b = people("b", ["Ana", "Ana", "Ana", "Cy"])
    # Default: the largest multiplicity (overlapping copies answer as one graph).
    assert counts(rete.federate([a, b], Q).result) == {"Ana": 3, "Bo": 1, "Cy": 1}
    # disjoint: a plain bag union.
    assert counts(rete.federate([a, b], Q, disjoint=True).result) == {
        "Ana": 5,
        "Bo": 1,
        "Cy": 1,
    }
    # DISTINCT: a set, either way.
    q = Q.replace("SELECT", "SELECT DISTINCT")
    for disjoint in (False, True):
        got = rete.federate([a, b], q, disjoint=disjoint)
        assert counts(got.result) == {"Ana": 1, "Bo": 1, "Cy": 1}


def test_order_by_and_limit_cut_the_merged_bag():
    a = people("a", ["Ana", "Ana", "Cy"])
    b = people("b", ["Ana", "Bo"])
    q = Q + " ORDER BY ?n LIMIT 3"
    assert [r["n"].value for r in rete.federate([a, b], q).result] == ["Ana", "Ana", "Bo"]
    got = rete.federate([a, b], q, disjoint=True)
    assert [r["n"].value for r in got.result] == ["Ana", "Ana", "Ana"]
