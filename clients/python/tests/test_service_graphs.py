"""``SERVICE <iri>`` answered by another open graph: two files joined on
terms, no server."""

from __future__ import annotations

import rete_graph as rete

PEOPLE = "\n".join(
    [
        '<http://ex/person/1> <http://ex/name> "Ann" .',
        '<http://ex/person/2> <http://ex/name> "Bob" .',
    ]
)
WORKS = "\n".join(
    [
        '<http://ex/filler> <http://ex/p> "x" .',
        "<http://ex/person/1> <http://ex/wrote> <http://ex/work/a> .",
        "<http://ex/person/9> <http://ex/wrote> <http://ex/work/z> .",
    ]
)
Q = (
    "SELECT ?n ?w WHERE { ?p <http://ex/name> ?n . "
    "SERVICE <urn:works> { ?p <http://ex/wrote> ?w } }"
)


def test_services_argument_joins_two_open_graphs():
    people = rete.open(rete.build(PEOPLE))
    works = rete.open(rete.build(WORKS))
    rows = people.query(Q, services={"urn:works": works})
    assert [(r["n"].value, r["w"].value) for r in rows] == [
        ("Ann", "http://ex/work/a")
    ]


def test_register_service_stays_for_later_queries():
    people = rete.open(rete.build(PEOPLE))
    works = rete.open(rete.build(WORKS))
    people.register_service("urn:works", works)
    assert len(people.query(Q)) == 1
    assert len(people.query(Q)) == 1
