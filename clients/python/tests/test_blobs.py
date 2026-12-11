"""The blob section from Python (``rete build --blobs[=MIN]``): ``build`` and
``Builder.blobs`` store big ``xsd:base64Binary`` objects once, raw; queries
return the literal that went in; the record keeps the threshold; off unless
asked."""

from __future__ import annotations

import base64
import random

import pytest

import rete_graph as rete

B64 = "http://www.w3.org/2001/XMLSchema#base64Binary"
FN = "https://w3id.org/rete/fn#"


def _payload(magic: bytes, n: int, seed: int) -> bytes:
    rng = random.Random(seed)  # incompressible, like a real picture
    return magic + bytes(rng.getrandbits(8) for _ in range(n - len(magic)))


JPEG = _payload(b"\xff\xd8\xff\xe0", 40_000, 1)
SMALL = _payload(b"\x89PNG\r\n\x1a\n", 300, 2)


def _lit(data: bytes) -> str:
    return f'"{base64.b64encode(data).decode()}"^^<{B64}>'


NT = (
    f"<http://ex/a> <http://ex/data> {_lit(JPEG)} .\n"
    f"<http://ex/b> <http://ex/data> {_lit(JPEG)} .\n"  # the same file twice
    f"<http://ex/s> <http://ex/data> {_lit(SMALL)} .\n"
    '<http://ex/a> <http://ex/title> "a picture" .\n'
)


def _rows(data: bytes):
    q = (
        f"SELECT ?s ?d (<{FN}blobSize>(?d) AS ?n) (<{FN}blobType>(?d) AS ?t) "
        f"(<{FN}blobRef>(?d) AS ?r) WHERE {{ ?s <http://ex/data> ?d }} ORDER BY ?s"
    )
    return rete.open(data).query(q)


def test_build_stores_files_when_asked():
    plain = rete.build(NT)
    stored = rete.build(NT, blobs=True)
    # The picture is in the file once, raw.
    assert len(stored) < len(JPEG) + 20_000
    assert rete.verify(stored)
    rows = _rows(stored)
    assert [r["d"].value for r in rows] == [
        base64.b64encode(JPEG).decode(),
        base64.b64encode(JPEG).decode(),
        base64.b64encode(SMALL).decode(),
    ]
    assert all(r["d"].datatype == B64 for r in rows)
    assert rows[0]["n"].value == str(len(JPEG))
    assert rows[0]["t"].value == "image/jpeg"
    # blobRef is the stored file's byte range; the 300-byte file stays inline
    # at the default 16 KiB threshold, so it has none.
    assert rows[0]["r"].value.startswith("off=") and rows[0]["r"].value == rows[1]["r"].value
    assert "r" not in rows[2]
    assert rete.build_record(stored)["params"]["blobs"] == 16384
    # Same answers without the section, and no threshold in the record.
    assert [r["d"].value for r in _rows(plain)] == [r["d"].value for r in rows]
    assert "blobs" not in rete.build_record(plain)["params"]
    assert "blobs" not in rete.build_record(rete.build(NT, blobs=False))["params"]


def test_the_threshold_is_the_argument():
    data = rete.build(NT, blobs=100)
    rows = _rows(data)
    assert "r" in rows[2] and rows[2]["n"].value == str(len(SMALL))
    assert rete.build_record(data)["params"]["blobs"] == 100


def test_builder_blobs():
    b = rete.Builder().add(NT).blobs()
    data = b.run()
    assert rete.build_record(data)["params"]["blobs"] == 16384
    assert "r" in _rows(data)[0]
    data = b.blobs(100).run()
    assert rete.build_record(data)["params"]["blobs"] == 100
    data = b.blobs(False).run()
    assert "blobs" not in rete.build_record(data)["params"]
    assert "r" not in _rows(data)[0]


@pytest.mark.parametrize("bad", [0, -5, 1.5, "16k"])
def test_a_bad_threshold_is_refused_by_name(bad):
    with pytest.raises((ValueError, TypeError), match="blobs"):
        rete.build(NT, blobs=bad)
