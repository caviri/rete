"""Sealed values from Python (``rete build --seal-key``): ``build(seal_key=)`` and
``Builder.seal_key`` encrypt every ``xsd:base64Binary`` object into the blob
section; ``open(keys=)`` reads them back, per graph; an item that does not open
raises; a value that cannot be sealed stops the build."""

from __future__ import annotations

import base64
import random

import pytest

import rete_graph as rete

B64 = "http://www.w3.org/2001/XMLSchema#base64Binary"
SEALED = "https://w3id.org/rete/ns#sealed"
FN = "https://w3id.org/rete/fn#"
KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
OTHER = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100"


def _payload(magic: bytes, n: int, seed: int) -> bytes:
    rng = random.Random(seed)
    return magic + bytes(rng.getrandbits(8) for _ in range(n - len(magic)))


BIG = _payload(b"\xff\xd8\xff\xe0", 150_000, 1)
SMALL = _payload(b"\x89PNG\r\n\x1a\n", 300, 2)


def _lit(data: bytes) -> str:
    return f'"{base64.b64encode(data).decode()}"^^<{B64}>'


NT = (
    f"<http://ex/big> <http://ex/data> {_lit(BIG)} .\n"
    f"<http://ex/small> <http://ex/data> {_lit(SMALL)} .\n"
    '<http://ex/small> <http://ex/name> "Small" .\n'
)
Q = "SELECT ?s ?d WHERE { ?s <http://ex/data> ?d } ORDER BY ?s"


def _values(rows):
    return [r["d"].value for r in rows]


def test_build_seals_and_open_reads_with_the_key():
    sealed = rete.build(NT, seal_key=KEY)
    assert SMALL[:64] not in sealed and base64.b64encode(SMALL).decode().encode() not in sealed
    want = _values(rete.open(rete.build(NT)).query(Q))
    assert _values(rete.open(sealed, keys=[KEY]).query(Q)) == want
    # without the key: the sealed terms
    plain_rows = rete.open(sealed).query(Q)
    assert len(plain_rows) == 2
    for r in plain_rows:
        assert getattr(r["d"], "datatype", None) == SEALED
    # 32 raw bytes are a key too
    assert _values(rete.open(sealed, keys=[bytes.fromhex(KEY)]).query(Q)) == want


def test_functions_work_with_and_without_the_key():
    sealed = rete.build(NT, seal_key=KEY)
    q = (
        f"SELECT ?s (<{FN}isSealed>(?d) AS ?x) (<{FN}blobSize>(?d) AS ?n) "
        f"(<{FN}blobType>(?d) AS ?t) (<{FN}blobRef>(?d) AS ?r) "
        "WHERE { ?s <http://ex/data> ?d } ORDER BY ?s"
    )
    for keys in (None, [KEY]):
        rows = rete.open(sealed, keys=keys).query(q)
        assert rows[0]["x"].value == "true"
        assert rows[0]["n"].value == "150000"
        assert rows[0]["t"].value == "image/jpeg"
        assert "&seal=rsl1&slot=0&rel=" in rows[0]["r"].value


def test_keys_belong_to_the_graph_not_the_process():
    a = rete.build(NT, seal_key=KEY)
    b = rete.build(NT, seal_key=OTHER)
    ga, gb = rete.open(a, keys=[KEY]), rete.open(b, keys=[OTHER])
    want = _values(rete.open(rete.build(NT)).query(Q))
    assert _values(ga.query(Q)) == want
    assert _values(gb.query(Q)) == want
    assert getattr(rete.open(a).query(Q)[0]["d"], "datatype", None) == SEALED
    with pytest.raises(RuntimeError, match="matches no slot"):
        rete.open(b, keys=[KEY])
    with pytest.raises(ValueError, match="64 hex"):
        rete.open(a, keys=["nonsense"])


def test_an_item_that_does_not_open_raises_naming_it():
    sealed = bytearray(rete.build(NT, seal_key=KEY))
    g = rete.open(bytes(sealed), keys=[KEY])
    q = (
        f"SELECT ?r WHERE {{ <http://ex/big> <http://ex/data> ?d "
        f"BIND(<{FN}blobRef>(?d) AS ?r) }}"
    )
    ref = g.query(q)[0]["r"].value
    off = int(ref.split("off=")[1].split("&")[0])
    sealed[off + 100] ^= 1
    bad = rete.open(bytes(sealed), keys=[KEY])
    with pytest.raises(RuntimeError, match=r"sealed item at slot 0 offset \d+"):
        bad.query(Q)
    # without the key nothing is opened
    assert len(rete.open(bytes(sealed)).query(Q)) == 2


def test_open_a_file_and_a_builder(tmp_path):
    b = rete.Builder().add(NT).seal_key(KEY)
    data = b.run()
    path = tmp_path / "sealed.rete"
    path.write_bytes(data)
    want = _values(rete.open(rete.build(NT)).query(Q))
    assert _values(rete.open(str(path), keys=[KEY]).query(Q)) == want
    assert getattr(rete.open(str(path)).query(Q)[0]["d"], "datatype", None) == SEALED


def test_a_value_that_cannot_be_sealed_stops_the_build():
    nt = (
        f'<http://ex/ok> <http://ex/p> "{base64.b64encode(b"fine").decode()}"^^<{B64}> .\n'
        f'<http://ex/first> <http://ex/p> "QR=="^^<{B64}> .\n'
    )
    with pytest.raises(ValueError, match=r"1 xsd:base64Binary literal\(s\) cannot be sealed.*first"):
        rete.build(nt, seal_key=KEY)
    # without a key the same input builds
    rete.build(nt)
