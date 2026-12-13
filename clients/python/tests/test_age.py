"""Whole-file encryption from Python: ``open(identity=, passphrase=)`` reads a
``.rete.age`` (an age v1 file around a ``.rete``), local, in memory and over
HTTP ranges, with the same answers as the plain file; without the key it raises
and says why. The fixtures are made by the real ``age`` and live with the Rust
tests; the identity is a TEST key."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

import rete_graph as rete

FIXTURES = Path(__file__).resolve().parents[3] / "crates/rete-core/tests/fixtures/age"
PASSPHRASE = "rete-test-passphrase"

COUNT_Q = "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }"
ONE_Q = "SELECT ?o WHERE { <http://example.org/item/17> <http://example.org/size> ?o }"
TEXT_Q = (
    "SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l . "
    'FILTER(CONTAINS(?l, "river")) } ORDER BY ?s LIMIT 20'
)

native = pytest.mark.skipif(
    sys.platform == "emscripten", reason="the Pyodide wheel has no sockets"
)


@pytest.fixture(scope="module")
def plain() -> bytes:
    return (FIXTURES / "age-test.plain.bin").read_bytes()


@pytest.fixture(scope="module")
def identity() -> str:
    return (FIXTURES / "test-identity.txt").read_text()


@pytest.fixture(scope="module")
def x25519() -> bytes:
    return (FIXTURES / "age-test.x25519.rete.age").read_bytes()


@pytest.fixture(scope="module")
def scrypt() -> bytes:
    return (FIXTURES / "age-test.scrypt.rete.age").read_bytes()


def _answers(g):
    return [
        [{k: v.value for k, v in row.items()} for row in g.query(q)]
        for q in (COUNT_Q, ONE_Q, TEXT_Q)
    ]


def test_bytes_open_with_an_identity_and_answer_like_the_plain_file(plain, x25519, identity):
    want = _answers(rete.open(plain))
    assert want[0][0]["n"] == "7800"
    assert _answers(rete.open(x25519, identity=identity)) == want
    # the identity line alone, and a list, work too
    line = next(l for l in identity.splitlines() if l.startswith("AGE-SECRET-KEY-1"))
    assert _answers(rete.open(x25519, identity=line)) == want
    assert _answers(rete.open(x25519, identity=[line])) == want


def test_a_path_opens_lazily_and_equal(tmp_path, plain, x25519, scrypt, identity):
    want = _answers(rete.open(plain))
    p = tmp_path / "g.rete.age"
    p.write_bytes(x25519)
    assert _answers(rete.open(p, identity=identity)) == want
    q = tmp_path / "pw.rete.age"
    q.write_bytes(scrypt)
    assert _answers(rete.open(q, passphrase=PASSPHRASE)) == want
    assert _answers(rete.open(scrypt, passphrase=PASSPHRASE)) == want


@native
def test_http_ranges_answer_like_the_plain_file(serve_bytes, plain, x25519, identity):
    want = _answers(rete.open(plain))
    url = serve_bytes(x25519)
    assert _answers(rete.open(url, identity=identity)) == want


def test_without_the_key_it_raises_and_says_why(tmp_path, x25519, scrypt, identity):
    with pytest.raises(RuntimeError, match="age-encrypted.*identity"):
        rete.open(x25519)
    p = tmp_path / "g.rete.age"
    p.write_bytes(x25519)
    with pytest.raises(RuntimeError, match="age-encrypted.*identity"):
        rete.open(p)
    # a passphrase file asks for a passphrase, an identity file for an identity
    with pytest.raises(RuntimeError, match="passphrase"):
        rete.open(scrypt, identity=identity)
    with pytest.raises(RuntimeError, match="no identity or passphrase given opens"):
        rete.open(scrypt, passphrase="wrong")
    # another identity
    other = (
        "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"
    )
    with pytest.raises((RuntimeError, ValueError)):
        rete.open(x25519, identity=other)


def test_a_damaged_or_truncated_file_raises_by_name(x25519, identity):
    # a flipped bit in the MAC line
    at = x25519.index(b"\n--- ") + 5 + 10
    bad = bytearray(x25519)
    bad[at] = ord("B") if bad[at] == ord("A") else ord("A")
    with pytest.raises(RuntimeError, match="MAC"):
        rete.open(bytes(bad), identity=identity)
    # a flipped bit in the last chunk
    bad = bytearray(x25519)
    bad[-5] ^= 1
    with pytest.raises(RuntimeError, match="chunk"):
        rete.open(bytes(bad), identity=identity)
    # a file cut inside a chunk
    with pytest.raises(RuntimeError):
        rete.open(x25519[: len(x25519) - 100], identity=identity)


def test_an_armored_file_is_refused_with_the_reason(tmp_path):
    p = tmp_path / "a.age"
    p.write_text("-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n")
    with pytest.raises(RuntimeError, match="armored"):
        rete.open(p)
    with pytest.raises(RuntimeError, match="armored"):
        rete.open(p.read_bytes())


def test_a_plain_file_ignores_an_identity(plain, identity):
    assert _answers(rete.open(plain, identity=identity)) == _answers(rete.open(plain))
