"""End-to-end tests over every open path: bytes, file, HTTP range, custom
reader — all four must answer identically."""

from __future__ import annotations

import os

import pytest

import rete_graph as rete

KNOWS_Q = "SELECT ?s ?o WHERE { ?s <http://example.org/knows> ?o }"
LABELS_Q = "SELECT ?label WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?label }"


def test_build_and_open_bytes(rete_bytes):
    g = rete.open(rete_bytes)
    assert g.quads == 6
    assert g.info()["quads"] == 6
    assert len(g.content_hash()) == 32

    rows = g.query(KNOWS_Q)
    assert len(rows) == 1
    assert rows[0]["s"].kind == "iri"
    assert rows[0]["s"].value == "http://example.org/bob"
    assert rows[0]["o"].value == "http://example.org/alice"


def test_term_parsing(rete_bytes):
    g = rete.open(rete_bytes)
    labels = {t["label"].value: t["label"] for t in g.query(LABELS_Q)}

    quoted = labels['Alice "the researcher"']  # N-Triples escapes resolved
    assert quoted.kind == "literal" and quoted.lang is None

    bob = labels["Bob"]
    assert bob.lang == "en"
    assert bob.n3 == '"Bob"@en'

    (age_row,) = g.query(
        "SELECT ?age WHERE { <http://example.org/alice> <http://example.org/age> ?age }"
    )
    age = age_row["age"]
    assert age.datatype == "http://www.w3.org/2001/XMLSchema#integer"
    assert age.to_python() == 42


def test_ask_and_construct(rete_bytes):
    g = rete.open(rete_bytes)
    assert g.query("ASK { ?s <http://example.org/knows> ?o }") is True
    assert g.query("ASK { ?s <http://example.org/hates> ?o }") is False

    triples = g.query(
        "CONSTRUCT { ?o <http://example.org/knownBy> ?s } "
        "WHERE { ?s <http://example.org/knows> ?o }"
    )
    assert len(triples) == 1
    s, p, o = triples[0]
    assert p.value == "http://example.org/knownBy"
    assert s.value == "http://example.org/alice"


def test_open_path(tmp_path, rete_bytes):
    path = tmp_path / "example.rete"
    path.write_bytes(rete_bytes)
    g = rete.open(path)
    assert g.query(KNOWS_Q) == rete.open(rete_bytes).query(KNOWS_Q)


def test_open_url_lazy(serve_bytes, rete_bytes):
    url = serve_bytes(rete_bytes)
    g = rete.open(url)
    assert g.query(KNOWS_Q) == rete.open(rete_bytes).query(KNOWS_Q)

    stats = g.stats()
    assert stats["fileLength"] == len(rete_bytes)
    assert stats["requests"] >= 1
    assert 0 < stats["bytes"]


def test_open_custom_reader(rete_bytes):
    class MemReader:
        def __init__(self, data):
            self.data = data
            self.calls = 0

        def len(self):
            return len(self.data)

        def read_at(self, offset, length):
            self.calls += 1
            return self.data[offset : offset + length]

    r = MemReader(rete_bytes)
    g = rete.open(reader=r)
    assert g.query(KNOWS_Q) == rete.open(rete_bytes).query(KNOWS_Q)
    assert r.calls >= 1


SHAPES_PREFIX = """\
@prefix sh: <http://www.w3.org/ns/shacl#> .
@prefix ex: <http://example.org/> .
@prefix rdfs: <http://www.w3.org/2000/01/rdf-schema#> .
"""


def test_shacl_validation(rete_bytes, serve_bytes):
    g = rete.open(rete_bytes)

    labeled = SHAPES_PREFIX + """
ex:PersonShape a sh:NodeShape ;
  sh:targetClass ex:Person ;
  sh:property [ sh:path rdfs:label ; sh:minCount 1 ] .
"""
    report = g.shacl(labeled)
    assert report["conforms"] is True
    assert report["results"] == []

    emailed = SHAPES_PREFIX + """
ex:PersonShape a sh:NodeShape ;
  sh:targetClass ex:Person ;
  sh:property [ sh:path ex:email ; sh:minCount 1 ] .
"""
    report = g.shacl(emailed)
    assert report["conforms"] is False
    assert len(report["results"]) == 2  # alice and bob both lack ex:email

    ttl = g.shacl(emailed, format="ttl")
    assert "ValidationReport" in ttl

    # Lazy path: same verdicts over HTTP range reads.
    remote = rete.open(serve_bytes(rete_bytes))
    assert remote.shacl(labeled)["conforms"] is True
    assert remote.shacl(emailed)["conforms"] is False


def test_schema_and_search(rete_bytes):
    g = rete.open(rete_bytes)
    classes = dict(g.schema()["classes"])
    assert classes.get("http://example.org/Person") == 2
    # prefix_search needs the pyramid label index; empty results are fine for
    # a synthetic micro-graph, but the call itself must work end to end.
    assert isinstance(g.prefix_search("Ali", limit=5), list)


def test_query_error_is_python_error(rete_bytes):
    g = rete.open(rete_bytes)
    with pytest.raises(ValueError):
        g.query("SELECT WHERE this is not sparql")


def test_build_rejects_garbage():
    with pytest.raises(ValueError):
        rete.build("")


# A tiny Jelly 1.1 file (3 quads, one in the default graph), written by hand and
# checked against jelly-cli: the same fixture the other clients use.
JELLY = bytes.fromhex(
    "bb010a0e0a0c1002481050085808700278020a1752151213687474703a2f2f6578616d706c652e6f72672f0a094a071205616c6963650a094a0712056b6e6f77730a074a051203626f620a084a0612046e616d650a064a04120267310a2c5a2a1228687474703a2f2f7777772e77332e6f72672f323030312f584d4c536368656d6123696e74656765720a0c1a0a0a0208012a004a007a000a171a152a0210045a0b0a05416c6963651202656e6a0210050a0a1a085a060a0234321801"
)


def test_build_from_jelly_bytes():
    g = rete.open(rete.build(JELLY, "jelly"))
    assert g.quads == 3
    assert g.graph_names() == ["http://example.org/g1"]
    rows = g.query(
        "SELECT ?o WHERE { GRAPH <http://example.org/g1> { <http://example.org/alice> "
        "<http://example.org/name> ?o } }"
    )
    assert sorted(r["o"].n3 for r in rows) == [
        '"42"^^<http://www.w3.org/2001/XMLSchema#integer>',
        '"Alice"@en',
    ]


def test_build_jelly_needs_bytes_and_valid_input():
    with pytest.raises(ValueError, match="binary"):
        rete.build("not text", "jelly")
    with pytest.raises(ValueError, match="truncated"):
        rete.build(JELLY[:-5], "jelly")


def test_builder_add_file_reads_jelly(tmp_path):
    path = tmp_path / "tiny.jelly"
    path.write_bytes(JELLY)
    builder = rete.Builder().add_file(path)
    assert rete.open(builder.run()).quads == 3


def test_build_from_rdflib_graph():
    rdflib = pytest.importorskip("rdflib")
    g = rdflib.Graph()
    alice = rdflib.URIRef("http://example.org/alice")
    g.add((alice, rdflib.RDFS.label, rdflib.Literal("Alice")))
    g.add((alice, rdflib.URIRef("http://example.org/age"), rdflib.Literal(42)))

    rg = rete.open(rete.build(g))
    assert rg.quads == 2
    (row,) = rg.query(
        "SELECT ?age WHERE { <http://example.org/alice> <http://example.org/age> ?age }"
    )
    assert row["age"].to_python() == 42


def test_build_from_rdflib_dataset_keeps_named_graphs():
    rdflib = pytest.importorskip("rdflib")
    ds = rdflib.Dataset()
    alice = rdflib.URIRef("http://example.org/alice")
    named = rdflib.URIRef("http://example.org/graph1")
    ds.add((alice, rdflib.RDFS.label, rdflib.Literal("Alice")))  # default graph
    ds.graph(named).add(
        (alice, rdflib.URIRef("http://example.org/inGraph"), rdflib.Literal("yes"))
    )

    rg = rete.open(rete.build(ds))
    assert rg.quads == 2
    # The named graph survives; rdflib's synthetic default-graph label must not.
    assert rg.graph_names() == ["http://example.org/graph1"]
    assert rg.query("ASK { <http://example.org/alice> ?p ?o }") is True


def test_query_df(rete_bytes):
    pandas = pytest.importorskip("pandas")
    g = rete.open(rete_bytes)
    df = g.query_df(LABELS_Q)
    assert isinstance(df, pandas.DataFrame)
    assert set(df["label"]) == {'Alice "the researcher"', "Bob"}


def test_builder_end_to_end(tmp_path, nt_text):
    builder = (
        rete.Builder()
        .add(nt_text)
        .card(
            title="Tiny people graph",
            description="Two people who know each other.",
            license="CC0-1.0",
            source="https://example.org/people",
            created="2026-07-16",
            example_queries=[KNOWS_Q],
            keywords=["people", "demo"],
        )
        .text_index()
        .pyramid(algo="louvain")
    )

    data = builder.run()
    assert builder.stats["statements"] == 6
    assert builder.stats["terms"] > 0
    assert builder.run() is data  # cached: same object, no rebuild

    g = rete.open(data)
    card = g.card()
    assert card["title"] == "Tiny people graph"
    assert card["license"] == "CC0-1.0"
    assert card["example_queries"] == [KNOWS_Q]
    # `keywords` is a rete-defined field: it routes to the card's top level,
    # never into the `extra` bag (this client writes the card verbatim).
    assert card["keywords"] == ["people", "demo"]
    assert "extra" not in card
    # Counts + format_version are stamped automatically at build time.
    assert card["quad_count"] == 6
    assert card["term_count"] == g.terms
    assert card["format_version"] == 8  # the client writes the 0x08 layout

    # The opt-in text index was actually built and is queryable.
    assert "http://example.org/alice" in g.text_search("researcher")

    # export() writes the same immutable image; a lazy reopen reads the card
    # through the ranged metadata path.
    path = builder.export(tmp_path / "people.rete")
    g2 = rete.open(path)
    assert g2.content_hash() == g.content_hash()
    assert g2.card()["title"] == "Tiny people graph"


def test_builder_card_is_curated_only_by_default(nt_text):
    """The published default must not change under an upgrade.

    `derive_card()` is opt-in precisely so a caller who wrote `.card(...)` last
    release gets the same bytes this one: the curated fields verbatim, the four
    counts, the format version — and *none* of the derived profile.
    """
    card = (
        rete.Builder()
        .add(nt_text)
        .card(title="Curated only", keywords=["zeta", "alpha"])
        .graph()
        .card()
    )
    for derived in ("predicates", "classes", "vocabularies", "queries", "top_n"):
        assert derived not in card, f"a default build derived {derived}"
    # `signals` holds only what `card()` measures from the header at read time
    # (never stored — see test_rdf12.py); no derived signal was written.
    assert set(card["signals"]) == {"quoted_triples"}, card["signals"]
    # Pass-through, not canonicalization: the default path writes what it is
    # given (canonicalizing here would itself be a behaviour change).
    assert card["keywords"] == ["zeta", "alpha"]


def test_builder_derive_card_matches_the_cli(nt_text):
    """`.derive_card()` computes the profile `rete build --card` computes."""
    builder = (
        rete.Builder()
        .add(nt_text)
        .card(title="Derived", keywords=["zeta", "alpha"])
        .example("ASK { ?s ?p ?o }", title="Anything at all?")
        .derive_card()
    )
    g = builder.graph()
    card = g.card()

    # The derived half is present and measured, not asserted.
    assert card["top_n"] == 100
    assert card["predicates"], "no predicate histogram"
    assert card["vocabularies"], "no vocabulary list"
    assert card["signals"]["label_predicate"].endswith("rdf-schema#label>")
    assert card["quad_count"] == 6

    # The curated half went through the CLI's write-time gates: `keywords` is
    # canonicalized (sorted + deduplicated) the way `--card-file` canonicalizes it.
    assert card["keywords"] == ["alpha", "zeta"]

    # The generated starter-query library is there, every query runs, and a
    # hand-written `.example()` is appended rather than dropped.
    ids = [q["id"] for q in g.examples()]
    assert len(ids) > 5, ids
    assert "ex-1" in ids, "a hand-written example was dropped by derivation"
    for example in g.examples():
        g.query(example["sparql"])


def test_builder_derive_card_enforces_the_cli_card_rules(nt_text):
    """Deriving means being held to the rules the CLI holds a card file to."""
    with pytest.raises(ValueError, match="not an IRI"):
        rete.Builder().add(nt_text).card(theme=["physics"]).derive_card().run()
    # …and the same document is accepted with a controlled-vocabulary IRI.
    card = (
        rete.Builder()
        .add(nt_text)
        .card(theme=["http://publications.europa.eu/resource/authority/data-theme/EDUC"])
        .derive_card()
        .graph()
        .card()
    )
    assert card["theme"] == [
        "http://publications.europa.eu/resource/authority/data-theme/EDUC"
    ]


def test_builder_no_pyramid(nt_text):
    g = rete.Builder().add(nt_text).pyramid(False).graph()
    assert g.info()["pyramidLevels"] == 0
    assert g.query("ASK { ?s ?p ?o }") is True  # still fully queryable


def test_builder_reruns_after_config_change(nt_text):
    builder = rete.Builder().add(nt_text)
    first = rete.open(builder.run()).quads
    builder.add("<http://example.org/x> <http://example.org/p> <http://example.org/y> .")
    assert rete.open(builder.run()).quads == first + 1


def test_builder_requires_sources():
    with pytest.raises(ValueError):
        rete.Builder().run()


def test_builder_rejects_unknown_pyramid_algo(nt_text):
    with pytest.raises(ValueError):
        rete.Builder().add(nt_text).pyramid(algo="voronoi").run()


def test_no_card_means_none(rete_bytes):
    assert rete.open(rete_bytes).card() is None
    assert rete.open(rete_bytes).examples() == []


def test_embedded_example_queries(tmp_path, nt_text):
    builder = (
        rete.Builder()
        .add(nt_text)
        .card(title="With examples", example_queries=[LABELS_Q])  # legacy strings
        .example(
            KNOWS_Q,
            title="Who knows whom?",
            question="Which people know each other?",
        )
        .example("ASK { ?s ?p ?o }", title="Anything at all?")
    )
    g = builder.graph()

    examples = g.examples()
    assert len(examples) == 3  # two rich + one legacy
    rich = examples[0]
    assert rich["title"] == "Who knows whom?"
    assert rich["question"] == "Which people know each other?"
    assert rich["sparql"] == KNOWS_Q
    assert rich["id"] == "ex-1" and rich["tier"] == "index"
    assert examples[2] == {"sparql": LABELS_Q}  # legacy entry, sparql only

    # The whole point: every example embedded in the file actually runs.
    for example in examples:
        g.query(example["sparql"])

    # And they survive export + a lazy reopen (ranged card read).
    path = builder.export(tmp_path / "examples.rete")
    assert rete.open(path).examples() == examples


# --- lazy quad dump -------------------------------------------------------


def test_iter_quads_round_trips_the_default_graph(rete_bytes):
    g = rete.open(rete_bytes)
    quads = list(g.iter_quads())

    assert len(quads) == g.quads == 6
    assert all(graph is None for *_spo, graph in quads)

    # Differential check against an independent engine path: the same triples
    # the BGP evaluator sees, in the same canonical token form.
    rows = g.query_raw("SELECT ?s ?p ?o WHERE { ?s ?p ?o }")["rows"]
    assert sorted(tuple(spo) for *spo, _ in quads) == sorted(
        (r["s"], r["p"], r["o"]) for r in rows
    )

    # Tokens are the lossless N-Triples surface form, so they re-parse.
    by_predicate = {p: o for _s, p, o, _g in quads}
    label = "<http://www.w3.org/2000/01/rdf-schema#label>"
    labels = {rete.Term.parse(o).value for _s, p, o, _g in quads if p == label}
    assert labels == {'Alice "the researcher"', "Bob"}
    assert rete.Term.parse(by_predicate["<http://example.org/age>"]).to_python() == 42


def test_iter_quads_covers_blank_node_and_quoted_triple_subjects():
    """The walk is driven by subject ids, and blank nodes and RDF-star quoted
    triples share that id space with IRIs — none of them may be skipped."""
    exotic = (
        "_:b0 <http://example.org/p> <http://example.org/o> .\n"
        "_:b0 <http://example.org/q> _:b1 .\n"
        "<http://example.org/s> <http://example.org/p> _:b1 .\n"
        "<<<http://example.org/s> <http://example.org/p> <http://example.org/o>>>"
        ' <http://example.org/certainty> "0.9" .\n'
        "<http://example.org/s> <http://example.org/p> <http://example.org/o> .\n"
    )
    g = rete.open(rete.build(exotic))
    quads = sorted(g.iter_quads())

    assert len(quads) == g.quads == 5
    kinds = {rete.Term.parse(s).kind for s, _p, _o, _g in quads}
    assert kinds == {"iri", "bnode", "triple"}
    rows = g.query_raw("SELECT ?s ?p ?o WHERE { ?s ?p ?o }")["rows"]
    assert sorted((r["s"], r["p"], r["o"]) for r in rows) == [q[:3] for q in quads]


def test_iter_quads_preserves_named_graphs(nq_bytes):
    g = rete.open(nq_bytes)
    quads = list(g.iter_quads())

    assert len(quads) == g.quads == 5
    by_graph = {}
    for s, p, o, graph in quads:
        by_graph.setdefault(graph, set()).add((s, p, o))
    assert set(by_graph) == {
        None,
        "<http://example.org/g1>",
        "<http://example.org/g2>",
    }
    assert len(by_graph[None]) == 2
    assert len(by_graph["<http://example.org/g1>"]) == 2
    assert by_graph["<http://example.org/g2>"] == {
        (
            "<http://example.org/bob>",
            "<http://example.org/knows>",
            "<http://example.org/alice>",
        )
    }

    # Scoping: the default graph alone, one named graph alone (bare IRI or
    # `<token>`), and an IRI that is not in the file.
    assert {q[3] for q in g.iter_quads(rete.DEFAULT_GRAPH)} == {None}
    assert len(list(g.iter_quads(rete.DEFAULT_GRAPH))) == 2
    named = list(g.iter_quads("http://example.org/g1"))
    assert len(named) == 2
    assert named == list(g.iter_quads("<http://example.org/g1>"))
    assert list(g.iter_quads("http://example.org/nope")) == []


def test_iter_quads_filters_are_the_full_dump_filtered(nq_bytes):
    """A filtered dump must return exactly the quads the unfiltered dump
    returns, filtered — the correctness half of the pruning it does.

    The saving comes from *not fetching* index tiles a synopsis rejects, and a
    pruning bug loses rows without erroring, so the expectation here is computed
    from the unfiltered walk rather than written out by hand.
    """
    g = rete.open(nq_bytes)
    everything = list(g.iter_quads())

    knows = "http://example.org/knows"
    assert sorted(g.iter_quads(predicate=knows)) == sorted(
        q for q in everything if q[1] == f"<{knows}>"
    )
    # A bare IRI, an `<iri>` token and a Term are the same filter.
    assert sorted(g.iter_quads(predicate=f"<{knows}>")) == sorted(
        g.iter_quads(predicate=knows)
    )
    assert sorted(g.iter_quads(predicate=rete.Term("iri", knows))) == sorted(
        g.iter_quads(predicate=knows)
    )

    alice = "http://example.org/alice"
    assert sorted(g.iter_quads(subject=alice)) == sorted(
        q for q in everything if q[0] == f"<{alice}>"
    )
    assert sorted(g.iter_quads(object=alice)) == sorted(
        q for q in everything if q[2] == f"<{alice}>"
    )

    # Filters compose with each other and with the graph scope.
    assert sorted(g.iter_quads(subject=alice, predicate=knows)) == sorted(
        q for q in everything if q[0] == f"<{alice}>" and q[1] == f"<{knows}>"
    )
    assert sorted(g.iter_quads("http://example.org/g1", predicate=knows)) == sorted(
        q
        for q in everything
        if q[1] == f"<{knows}>" and q[3] == "<http://example.org/g1>"
    )

    # A term the file does not contain yields nothing — not everything.
    assert list(g.iter_quads(predicate="http://example.org/nope")) == []
    assert list(g.iter_quads(subject="http://example.org/nobody")) == []
    assert list(g.iter_quads(object='"no such literal"')) == []


def test_to_nquads_takes_the_same_filters(nq_bytes):
    import io

    g = rete.open(nq_bytes)
    out = io.StringIO()
    written = g.to_nquads(out, predicate="http://example.org/knows")
    lines = [line for line in out.getvalue().splitlines() if line]
    assert written == len(lines)
    assert all("<http://example.org/knows>" in line for line in lines)
    assert len(lines) == len(list(g.iter_quads(predicate="http://example.org/knows")))


def test_a_filtered_dump_over_a_remote_graph_agrees_and_costs_no_more(
    serve_bytes, multiblock_rete_bytes
):
    """Over a lazily range-read remote graph, a filtered dump must return
    exactly the unfiltered dump filtered, and fetch no more than it.

    Deliberately *not* asserting a byte ratio here. The filter prunes the index,
    not the dictionary, and on this fixture — 200 000 quads whose objects are
    200 000 distinct literals — resolving a fifth of the rows still needs a
    fifth of the object dictionary, while the physical counter reports
    block-aligned fetches over a 3.4 MB file. Measured: 1,048,576 B for the
    whole dump and the same for the slice; on a 17 MB build of the same shape,
    3,932,160 B vs 3,145,728 B. The byte proof belongs where it can be made
    exact, and is: `a_predicate_scoped_dump_fetches_less_than_the_graph` in
    rete-core. What this guards is that the client wires the filter to the
    engine's scan at all, over the remote path, without losing rows.
    """
    url = serve_bytes(multiblock_rete_bytes)

    whole = rete.open(url)
    everything = list(whole.iter_quads())
    assert len(everything) == whole.quads
    whole_bytes = whole.stats()["bytes"]

    sliced = rete.open(url)
    rows = list(sliced.iter_quads(predicate="http://example.org/p0"))
    # Sorted, not positional: a filtered walk streams in the ROUTED
    # permutation's order (a bound predicate routes to POS), so the rows are the
    # same set in a different order. See `iter_quads`.
    assert sorted(rows) == sorted(
        q for q in everything if q[1] == "<http://example.org/p0>"
    )
    assert 0 < len(rows) < whole.quads
    assert sliced.stats()["bytes"] <= whole_bytes

    one = rete.open(url)
    assert sorted(one.iter_quads(subject="http://example.org/s7")) == sorted(
        q for q in everything if q[0] == "<http://example.org/s7>"
    )
    assert one.stats()["bytes"] <= whole_bytes


def test_iter_quads_batching_is_invisible(big_rete_bytes):
    """Any batch size yields the same quads in the same order — batching is an
    implementation detail of *how much* is resolved per call, never of what."""
    g = rete.open(big_rete_bytes)
    reference = list(g.iter_quads(batch_size=10_000))
    assert len(reference) == g.quads
    for batch_size in (1, 7, 999):
        assert list(g.iter_quads(batch_size=batch_size)) == reference


def test_iter_quads_memory_is_bounded_by_the_batch(big_rete_bytes):
    """The point of the whole exercise: streaming N quads must not cost N
    quads of RAM. tracemalloc counts Python allocations exactly, so this is a
    measurement, not a vibe."""
    import tracemalloc

    g = rete.open(big_rete_bytes)
    total = g.quads

    tracemalloc.start()
    try:
        tracemalloc.reset_peak()
        assert sum(1 for _ in g.iter_quads(batch_size=1_000)) == total
        small_batch = tracemalloc.get_traced_memory()[1]

        tracemalloc.reset_peak()
        assert sum(1 for _ in g.iter_quads(batch_size=20_000)) == total
        big_batch = tracemalloc.get_traced_memory()[1]

        tracemalloc.reset_peak()
        materialized = list(g.iter_quads(batch_size=1_000))
        whole_list = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    del materialized

    # Streaming peaks at one batch; the list peaks at the whole graph. With
    # 40 000 quads vs a 1 000-quad batch the gap is ~40×, so 5× is a wide
    # margin that still fails loudly if laziness ever regresses.
    assert small_batch * 5 < whole_list, (small_batch, whole_list)
    # And the bound really is the batch: 20× the batch, ~20× the peak.
    assert big_batch > small_batch * 4, (small_batch, big_batch)


def test_iter_quads_over_a_lazy_remote_graph_is_ranged(serve_bytes, multiblock_rete_bytes):
    """A lazy (HTTP range) open must stay ranged all the way through a dump —
    the walk faults index tiles and dictionary chunks as it needs them, so it
    never degenerates into "download the file, then iterate"."""
    import itertools

    url = serve_bytes(multiblock_rete_bytes)

    peek = rete.open(url)
    opened_bytes = peek.stats()["bytes"]
    first = list(itertools.islice(peek.iter_quads(), 1))
    assert len(first) == 1 and first[0][0].startswith("<http://example.org/s")
    peeked_bytes = peek.stats()["bytes"]

    full = rete.open(url)
    assert sum(1 for _ in full.iter_quads()) == full.quads == 200_000
    dumped_bytes = full.stats()["bytes"]

    # Never a download: 200 000 quads come out of a fraction of the file.
    assert dumped_bytes < len(multiblock_rete_bytes) / 2, dumped_bytes
    # And the walk is incremental — one quad costs no more than all of them,
    # and no more than the open that preceded it plus what it actually read.
    assert opened_bytes <= peeked_bytes <= dumped_bytes


def test_iter_quads_early_exit_stops_the_walk(big_rete_bytes):
    """Abandoning the generator must abandon the scan: no thread to join, no
    background work, nothing left running."""
    import itertools

    g = rete.open(big_rete_bytes)
    walk = g.iter_quads(batch_size=16)
    assert len(list(itertools.islice(walk, 3))) == 3
    walk.close()  # a plain generator: closing it is the whole cleanup

    # `break` out of a for-loop is the same thing, and the graph stays usable.
    for i, _quad in enumerate(g.iter_quads()):
        if i == 2:
            break
    assert sum(1 for _ in g.iter_quads()) == g.quads


def test_iter_quads_matches_across_every_open_path(rete_bytes, tmp_path, serve_bytes):
    path = tmp_path / "example.rete"
    path.write_bytes(rete_bytes)

    class MemReader:
        def __init__(self, data):
            self.data = data

        def len(self):
            return len(self.data)

        def read_at(self, offset, length):
            return self.data[offset : offset + length]

    reference = sorted(rete.open(rete_bytes).iter_quads())
    assert sorted(rete.open(path).iter_quads()) == reference
    assert sorted(rete.open(serve_bytes(rete_bytes)).iter_quads()) == reference
    assert sorted(rete.open(reader=MemReader(rete_bytes)).iter_quads()) == reference


def test_to_nquads_round_trips_through_a_file(tmp_path, nq_bytes):
    g = rete.open(nq_bytes)
    out = tmp_path / "dump.nq"

    assert g.to_nquads(out) == g.quads
    text = out.read_text(encoding="utf-8")
    assert len(text.splitlines()) == 5
    assert text.endswith(" .\n")

    # The real proof: rebuild from the dump and get the same graph back.
    rebuilt = rete.open(rete.build(text, "nq"))
    assert rebuilt.quads == g.quads
    assert sorted(rebuilt.iter_quads()) == sorted(g.iter_quads())
    assert rebuilt.graph_names() == g.graph_names()


def test_to_nquads_accepts_text_and_binary_streams(nq_bytes, tmp_path):
    import gzip
    import io as _io

    g = rete.open(nq_bytes)

    text_sink = _io.StringIO()
    assert g.to_nquads(text_sink) == 5
    binary_sink = _io.BytesIO()
    assert g.to_nquads(binary_sink) == 5
    assert binary_sink.getvalue().decode("utf-8") == text_sink.getvalue()
    assert not text_sink.closed  # a caller's stream is never closed for them

    gz = tmp_path / "dump.nq.gz"
    with gzip.open(gz, "wb") as fh:
        g.to_nquads(fh)
    with gzip.open(gz, "rt", encoding="utf-8") as fh:
        assert fh.read() == text_sink.getvalue()


def test_to_nquads_scopes_and_escapes(rete_bytes, nq_bytes):
    # Default-graph-only scoping writes plain N-Triples lines (no graph term).
    g = rete.open(nq_bytes)
    only_default = _io_text(g, rete.DEFAULT_GRAPH)
    assert len(only_default.splitlines()) == 2
    assert "http://example.org/g1" not in only_default

    # Escapes and language tags survive verbatim into the serialization.
    text = _io_text(rete.open(rete_bytes), None)
    assert '"Alice \\"the researcher\\""' in text
    assert '"Bob"@en' in text


def _io_text(graph, scope):
    import io as _io

    sink = _io.StringIO()
    graph.to_nquads(sink, graph=scope)
    return sink.getvalue()


def test_to_nquads_streams_a_big_graph_in_bounded_memory(big_rete_bytes, tmp_path):
    import tracemalloc

    g = rete.open(big_rete_bytes)
    out = tmp_path / "big.nq"

    def peak_writing(batch_size):
        tracemalloc.reset_peak()
        assert g.to_nquads(out, batch_size=batch_size) == g.quads
        return tracemalloc.get_traced_memory()[1]

    tracemalloc.start()
    try:
        small_batch = peak_writing(1_000)
        big_batch = peak_writing(20_000)
    finally:
        tracemalloc.stop()

    written = out.stat().st_size
    assert len(out.read_text(encoding="utf-8").splitlines()) == g.quads
    # Peak Python memory tracks the batch, not the 5 MB serialization.
    assert small_batch < written / 3, (small_batch, written)
    assert big_batch > small_batch * 3, (small_batch, big_batch)


@pytest.mark.skipif(
    not os.environ.get("RETE_REMOTE_URL"),
    reason="set RETE_REMOTE_URL to a public .rete URL for the live smoke test",
)
def test_live_remote_smoke():
    g = rete.open(os.environ["RETE_REMOTE_URL"])
    assert g.quads > 0
    rows = g.query("SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 3")
    assert 0 < len(rows) <= 3
    assert g.stats()["bytes"] < g.stats()["fileLength"]  # lazy, not a download


# --- format 0x08 and the build record: every writer writes both -------------


_RECORD_NT = (
    "<http://example.org/a> <http://example.org/p> <http://example.org/b> .\n"
    "<http://example.org/a> <http://example.org/name> \"A\" .\n"
)


def test_build_writes_0x08_with_a_build_record():
    data = rete.build(_RECORD_NT)
    # The header's format byte: 0x08, and the file verifies (content hash and
    # every section digest).
    assert data[:4] == b"RETE" and data[4] == 8
    assert rete.verify(data)
    rec = rete.build_record(data)
    assert rec is not None
    assert rec["front_end"] == "python"
    assert rec["builder"].startswith("rete-python ")
    assert rec["engine"]["name"] == "rete-core"
    assert rec["engine"]["version"] == rete.__engine_version__
    assert rec["params"]["command"] == "build"
    assert rec["params"]["format"] == "nt"
    inp = rec["inputs"][0]
    assert inp["bytes"] == len(_RECORD_NT.encode())
    assert len(inp["blake3"]) == 64
    assert rec["counts"]["statements_unique"] == 2
    # The record is outside the content hash: opening the file is unchanged.
    g = rete.open(data)
    assert g.quads == 2


def test_build_dataset_record_names_its_options():
    b = rete.Builder().add(_RECORD_NT).text_index()
    data = b.run()
    assert data[4] == 8 and rete.verify(data)
    rec = rete.build_record(data)
    assert rec["front_end"] == "python"
    assert rec["params"]["command"] == "build_dataset"
    assert rec["params"]["text_index"] is True
    assert rec["params"]["pyramid_algo"] == "louvain"



def test_the_record_counts_the_duplicates_it_dropped():
    nt = _RECORD_NT + _RECORD_NT.splitlines()[0] + "\n"  # one statement twice
    c = rete.build_record(rete.build(nt))["counts"]
    assert (c["statements_read"], c["statements_unique"], c["duplicates_dropped"]) == (3, 2, 1)
    c = rete.build_record(rete.Builder().add(nt).run())["counts"]
    assert (c["statements_read"], c["statements_unique"], c["duplicates_dropped"]) == (3, 2, 1)


# -- G40: card(base_iri=...) and unknown keywords --------------------------------


def test_card_base_iri_is_the_curated_field(nt_text):
    """`base_iri` overrides the derived `signals.base_iri`; it is not an `extra` field."""
    b = rete.Builder().add(nt_text).card(title="t", base_iri="https://doi.org/")
    assert b._card["base_iri"] == "https://doi.org/"
    assert "extra" not in b._card
    card = b.derive_card().graph().card()
    assert card["signals"]["base_iri"] == "https://doi.org/"
    assert "extra" not in card


def test_card_base_iri_must_be_an_absolute_iri(nt_text):
    with pytest.raises(ValueError, match="base_iri"):
        rete.Builder().add(nt_text).card(base_iri="not an iri").derive_card().run()


def test_card_base_iri_without_derive_card_is_refused(nt_text):
    """Without derivation there is no `signals` to override: say so, do not drop it."""
    with pytest.raises(ValueError, match="derive_card"):
        rete.Builder().add(nt_text).card(base_iri="https://doi.org/").run()


def test_card_refuses_unknown_keywords(nt_text):
    with pytest.raises(TypeError) as err:
        rete.Builder().add(nt_text).card(title="t", pipeline="x", seed=7)
    msg = str(err.value)
    assert "'pipeline'" in msg and "'seed'" in msg
    assert "extra={...}" in msg  # where a publisher's own field goes
    assert "base_iri" in msg  # and the curated names are listed


def test_card_extra_dict_still_carries_custom_fields(nt_text):
    card = (
        rete.Builder()
        .add(nt_text)
        .card(title="t", extra={"pipeline": {"seed": 7}})
        .graph()
        .card()
    )
    assert card["extra"] == {"pipeline": {"seed": 7}}


# -- G41: the Python build record has the CLI's run block and input names --------


def test_build_record_has_a_run_block(nt_text):
    for image in (rete.build(nt_text), rete.Builder().add(nt_text).run()):
        run = rete.build_record(image)["run"]
        assert isinstance(run["wall_ms"], int) and run["wall_ms"] >= 0
        assert run["peak_rss_bytes"] is None or run["peak_rss_bytes"] > 0
        assert run["memory_limit_bytes"] is None or run["memory_limit_bytes"] > 0
        assert run["cpus"] is None or run["cpus"] >= 1
        assert isinstance(run["phases"], list)
        assert all({"phase", "ms"} <= set(p) for p in run["phases"])
        assert "parse" in [p["phase"] for p in run["phases"]]


def test_reproducible_record_has_no_run_block(nt_text, monkeypatch):
    """As in the CLI: the figures that differ between two builds of one input
    are left out under RETE_BUILD_RECORD=reproducible."""
    monkeypatch.setenv("RETE_BUILD_RECORD", "reproducible")
    assert "run" not in rete.build_record(rete.Builder().add(nt_text).run())
    assert "run" not in rete.build_record(rete.build(nt_text))


def test_build_record_names_a_file_input_by_its_file_name(tmp_path, nt_text):
    path = tmp_path / "sub" / "people.nt"
    path.parent.mkdir()
    path.write_text(nt_text, encoding="utf-8")
    rec = rete.build_record(rete.Builder().add_file(path).run())
    (inp,) = rec["inputs"]
    assert inp["name"] == "people.nt"  # the name, never the path
    assert inp["format"] == "nt"
    assert inp["bytes"] == len(nt_text.encode())


def test_build_record_input_name_can_be_given_for_in_memory_text(nt_text):
    rec = rete.build_record(rete.Builder().add(nt_text, name="people.nt").run())
    assert rec["inputs"][0]["name"] == "people.nt"
    # Unnamed in-memory text keeps its label.
    rec = rete.build_record(rete.Builder().add(nt_text).run())
    assert rec["inputs"][0]["name"] == "string"


def test_gql(rete_bytes, serve_bytes):
    q = "MATCH (p:Person)-[:knows]->(f:Person) RETURN p, f.age AS age"
    for g in (rete.open(rete_bytes), rete.open(serve_bytes(rete_bytes))):
        (row,) = g.gql(q)
        assert row["p"].value == "http://example.org/bob"
        assert row["age"].to_python() == 42
        assert "<http://example.org/knows>" in g.gql_to_sparql(q)

    g = rete.open(rete_bytes)
    rows = g.gql("MATCH (p:Person) RETURN p.age ORDER BY p.age")
    # bob has no age: the column is absent from his row (NULL).
    assert [("p_age" in r) for r in rows] == [False, True]
    with pytest.raises(ValueError, match="no edge label named `hates`"):
        g.gql("MATCH (a)-[:hates]->(b) RETURN b")


def test_gql_takes_the_query_options(rete_bytes):
    g = rete.open(rete_bytes)
    q = "MATCH (p:Person) RETURN p.age ORDER BY p.age"
    plain = g.gql(q)
    assert len(plain) == 2
    # The same options as query(): reasoning, union default graph, quoted-triple reading.
    for kw in ({"reason": True}, {"union_default_graph": True}, {"quoted_triple_syntax": "rdf-star"}):
        assert g.gql(q, **kw) == plain
    # gql_df takes them too.
    pd = pytest.importorskip("pandas")
    df = g.gql_df(q, quoted_triple_syntax="rdf12")
    assert isinstance(df, pd.DataFrame) and len(df) == 2


TEXT_PREFIX = "PREFIX text: <http://jena.apache.org/text#> "


def test_text_query_property_function(nt_text, rete_bytes):
    """Jena's `text:query` is part of the SPARQL engine, so this client has it."""
    g = rete.open(rete.Builder().add(nt_text).text_index().run())
    rows = g.query(
        TEXT_PREFIX
        + 'SELECT ?s ?score WHERE { (?s ?score) text:query "researcher" }'
    )
    assert [r["s"].value for r in rows] == ["http://example.org/alice"]
    assert rows[0]["score"].datatype == "http://www.w3.org/2001/XMLSchema#double"
    assert rows[0]["score"].to_python() > 0

    # A file built without a text index says how to build one, not "no rows".
    with pytest.raises(ValueError, match="no text index"):
        rete.open(rete_bytes).query(
            TEXT_PREFIX + 'SELECT ?s WHERE { ?s text:query "researcher" }'
        )
