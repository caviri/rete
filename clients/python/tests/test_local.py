"""Direct-open local editing: ``rete.open_local`` over a base ``.rete``.

The edits live in the adjacent ``<base>.sqlite``, shared with ``rete local``
(the CLI) and Rust programs; the base file itself is never modified.
"""

from __future__ import annotations

import multiprocessing
import os
import shutil
import subprocess
import sys

import pytest

import rete_graph as rete

pytestmark = pytest.mark.skipif(
    not hasattr(rete._rete, "LocalGraph"), reason="local editing is native-only"
)

BASE_NT = '<urn:a> <urn:p> "one" .\n<urn:b> <urn:p> "two" .\n'

INCREMENT = (
    "DELETE { <urn:counter> <urn:n> ?old } INSERT { <urn:counter> <urn:n> ?new } "
    "WHERE { <urn:counter> <urn:n> ?old . BIND(?old + 1 AS ?new) }"
)


@pytest.fixture
def base(tmp_path):
    path = tmp_path / "base.rete"
    path.write_bytes(rete.build(BASE_NT))
    return path


def _values(g, query):
    return sorted(next(iter(row.values())).value for row in g.query(query))


def test_update_then_query(base):
    g = rete.open_local(base)
    receipt = g.update('INSERT DATA { <urn:c> <urn:p> "three" }')
    assert receipt == (1, 0)
    assert receipt.inserted == 1 and receipt.deleted == 0 and receipt.changes == 1
    assert _values(g, "SELECT ?o WHERE { ?s <urn:p> ?o }") == ["one", "three", "two"]
    receipt = g.update('DELETE WHERE { <urn:a> <urn:p> ?o }')
    assert (receipt.inserted, receipt.deleted) == (0, 1)
    assert _values(g, "SELECT ?o WHERE { ?s <urn:p> ?o }") == ["three", "two"]
    assert g.query("ASK { <urn:a> <urn:p> ?o }") is False
    assert g.update('INSERT DATA { <urn:b> <urn:p> "two" }').changes == 0
    # Query results use the same types as Graph.query.
    assert g.query_raw("SELECT ?o WHERE { <urn:b> <urn:p> ?o }")["kind"] == "select"


def test_query_df(base):
    pytest.importorskip("pandas")
    g = rete.open_local(base)
    g.update('INSERT DATA { <urn:c> <urn:p> "three" }')
    df = g.query_df("SELECT ?o WHERE { ?s <urn:p> ?o } ORDER BY ?o")
    assert list(df["o"]) == ["one", "three", "two"]


def test_the_base_file_is_never_modified(base):
    before = base.read_bytes()
    g = rete.LocalGraph(str(base))
    g.update("INSERT DATA { <urn:c> <urn:p> 1 }")
    assert base.read_bytes() == before
    assert os.path.exists(str(base) + ".sqlite")


def test_a_failing_update_rolls_back_and_is_a_value_error(base):
    g = rete.open_local(base)
    with pytest.raises(ValueError):
        g.update("INSERT DATA { <urn:x> <urn:p> 1 }; LOAD <urn:unsupported>")
    assert g.query("ASK { <urn:x> <urn:p> 1 }") is False
    with pytest.raises(ValueError):
        g.update("INSERT DATA {")
    # The handle still works afterwards.
    assert g.update("INSERT DATA { <urn:x> <urn:p> 1 }").inserted == 1


def test_named_graphs_stay_separate(base):
    g = rete.open_local(base)
    g.update("INSERT DATA { GRAPH <urn:g1> { <urn:a> <urn:p> 1 } GRAPH <urn:g2> { <urn:a> <urn:p> 2 } }")
    assert g.query("SELECT ?o WHERE { GRAPH <urn:g1> { <urn:a> <urn:p> ?o } }")[0]["o"].value == "1"
    assert g.query("ASK { <urn:a> <urn:p> 1 }") is False
    g.update("DROP GRAPH <urn:g1>")
    assert g.query("ASK { GRAPH <urn:g1> { ?s ?p ?o } }") is False
    assert g.query("ASK { GRAPH <urn:g2> { <urn:a> <urn:p> 2 } }") is True
    assert rete.open_local(base).snapshot().graph_names() == ["urn:g2"]


def test_a_snapshot_stays_pinned_while_a_later_update_commits(base):
    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:s> <urn:p> 1 }")
    pinned = g.snapshot()
    assert isinstance(pinned, rete.Graph)
    other = rete.open_local(base)  # a second handle on the same base
    other.update("INSERT DATA { <urn:s> <urn:p> 2 }")
    assert _values(pinned, "SELECT ?o WHERE { <urn:s> <urn:p> ?o }") == ["1"]
    assert _values(g, "SELECT ?o WHERE { <urn:s> <urn:p> ?o }") == ["1", "2"]


def test_export_round_trips_through_open(base, tmp_path):
    g = rete.open_local(base)
    g.update('INSERT DATA { <urn:c> <urn:p> "three" }; DELETE WHERE { <urn:a> <urn:p> ?o }')
    out = tmp_path / "published.rete"
    assert g.export(out) == str(out)
    exported = rete.open(str(out))
    assert _values(exported, "SELECT ?o WHERE { ?s <urn:p> ?o }") == ["three", "two"]
    # The sidecar is not needed to read it, and an export never overwrites.
    with pytest.raises(RuntimeError):
        g.export(out)


def test_a_replaced_base_is_refused(base):
    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:c> <urn:p> 1 }")
    base.write_bytes(rete.build("<urn:d> <urn:p> <urn:b> .\n"))
    with pytest.raises(RuntimeError, match="different base"):
        g.update("INSERT DATA { <urn:c> <urn:p> 2 }")
    with pytest.raises(RuntimeError, match="different base"):
        g.snapshot()


def test_a_missing_base_is_a_runtime_error(tmp_path):
    with pytest.raises(RuntimeError):
        rete.open_local(tmp_path / "absent.rete")


HOLD_LOCK = (
    "import sqlite3, sys\n"
    "db = sqlite3.connect(sys.argv[1], isolation_level=None)\n"
    "db.execute('BEGIN IMMEDIATE')\n"
    "print('locked', flush=True)\n"
    "sys.stdin.readline()\n"
    "db.execute('ROLLBACK')\n"
)


def test_a_held_write_lock_is_a_busy_error(base):
    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:c> <urn:p> 1 }")
    # The lock is held by ANOTHER process: POSIX advisory locks do not conflict
    # between two SQLite libraries inside one process.
    holder = subprocess.Popen(
        [sys.executable, "-c", HOLD_LOCK, str(base) + ".sqlite"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    try:
        assert holder.stdout.readline().strip() == "locked"
        with pytest.raises(rete.BusyError) as info:
            g.update("INSERT DATA { <urn:c> <urn:p> 2 }")
        assert isinstance(info.value, RuntimeError)
        # Readers are not blocked by the writer.
        assert g.query("ASK { <urn:c> <urn:p> 1 }") is True
    finally:
        holder.stdin.write("\n")
        holder.stdin.flush()
        holder.wait(30)
    assert g.update("INSERT DATA { <urn:c> <urn:p> 2 }").inserted == 1


def _increment(path, times):
    g = rete.open_local(path)
    for _ in range(times):
        while True:
            try:
                g.update(INCREMENT)
                break
            except rete.BusyError:
                continue


def test_two_processes_increment_one_counter_without_losing_updates(base):
    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:counter> <urn:n> 0 }")
    ctx = multiprocessing.get_context("spawn")
    procs = [ctx.Process(target=_increment, args=(str(base), 10)) for _ in range(2)]
    for p in procs:
        p.start()
    for p in procs:
        p.join(120)
        assert p.exitcode == 0
    rows = g.query("SELECT ?n WHERE { <urn:counter> <urn:n> ?n }")
    assert [r["n"].to_python() for r in rows] == [20]


def test_threads_can_share_one_handle(base):
    import threading

    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:counter> <urn:n> 0 }")
    errors = []

    def work():
        try:
            for _ in range(5):
                g.update(INCREMENT)
        except Exception as e:  # pragma: no cover - failure path
            errors.append(e)

    threads = [threading.Thread(target=work) for _ in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert g.query("SELECT ?n WHERE { <urn:counter> <urn:n> ?n }")[0]["n"].to_python() == 15


def _cli():
    exe = os.environ.get("RETE_BIN") or shutil.which("rete")
    if not exe:
        pytest.skip("the rete CLI is not available (set RETE_BIN)")
    probe = subprocess.run([exe, "local", "--help"], capture_output=True)
    if probe.returncode != 0:
        pytest.skip("this rete CLI has no `local` command")
    return exe


def test_the_cli_and_python_edit_the_same_base(base):
    exe = _cli()
    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:counter> <urn:n> 1 }")
    done = subprocess.run(
        [exe, "local", "update", str(base), INCREMENT], capture_output=True, text=True
    )
    assert done.returncode == 0, done.stderr
    assert g.query("SELECT ?n WHERE { <urn:counter> <urn:n> ?n }")[0]["n"].to_python() == 2
    g.update(INCREMENT)
    out = subprocess.run(
        [exe, "local", "query", str(base), "SELECT ?n WHERE { <urn:counter> <urn:n> ?n }", "--json"],
        capture_output=True,
        text=True,
    )
    assert out.returncode == 0, out.stderr
    assert '"value": "3"' in out.stdout or '"value":"3"' in out.stdout


def _view(path):
    g = rete.open_local(path).snapshot()
    return g.quads, g.info()["quads"], g.view_id(), g.content_hash()


def test_a_snapshot_describes_the_edited_view_not_the_base(base):
    g = rete.open_local(base)
    quads0, info0, view0, hash0 = _view(base)
    assert (quads0, info0) == (2, 2)
    assert view0 == hash0 == rete.open(base).content_hash()

    g.update('INSERT DATA { <urn:c> <urn:p> "three" . GRAPH <urn:g> { <urn:c> <urn:p> "x" } }')
    quads1, info1, view1, hash1 = _view(base)
    assert (quads1, info1) == (4, 4)
    assert view1 != view0
    assert hash1 == hash0, "the file's bytes did not change"
    assert g.snapshot().info()["viewId"] == view1
    assert g.snapshot().info()["contentHash"] == hash0

    g.update('DELETE DATA { <urn:a> <urn:p> "one" }')
    quads2, _, view2, _ = _view(base)
    assert quads2 == 3 and view2 not in (view0, view1)

    # Another process opening the same base sees the same values.
    code = (
        "import sys, rete_graph as r; g = r.open_local(sys.argv[1]).snapshot();"
        "print(g.quads, g.view_id(), g.content_hash())"
    )
    out = subprocess.run(
        [sys.executable, "-c", code, str(base)], capture_output=True, text=True, check=True
    ).stdout.split()
    assert out == [str(quads2), view2, hash0]

    # Undo both edits: the sidecar holds no row, the view is the base again.
    g.update('INSERT DATA { <urn:a> <urn:p> "one" }')
    g.update('DELETE DATA { <urn:c> <urn:p> "three" . GRAPH <urn:g> { <urn:c> <urn:p> "x" } }')
    assert _view(base) == (2, 2, view0, hash0)
    # The same edits again are the same view.
    g.update('INSERT DATA { <urn:c> <urn:p> "three" . GRAPH <urn:g> { <urn:c> <urn:p> "x" } }')
    assert _view(base)[2] == view1


def test_the_edit_limit_is_its_own_exception(base, monkeypatch):
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "1")
    g = rete.open_local(base)
    with pytest.raises(rete.EditLimitError) as err:
        g.update("INSERT DATA { <urn:x> <urn:p> 1 . <urn:y> <urn:p> 2 }")
    assert "rete local snapshot" in str(err.value)
    # Still a RuntimeError, so code written before the class keeps working,
    # and not a ValueError (a bad request) nor a BusyError (retry later).
    assert isinstance(err.value, RuntimeError)
    assert not isinstance(err.value, (ValueError, rete.BusyError))
    assert g.update("INSERT DATA { <urn:x> <urn:p> 1 }").changes == 1
    with pytest.raises(rete.EditLimitError):
        g.update("INSERT DATA { <urn:y> <urn:p> 2 }")
    # A sidecar past the limit refuses to be read, and can still be exported.
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "100")
    g = rete.open_local(base)
    g.update("INSERT DATA { <urn:y> <urn:p> 2 }")
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "1")
    g = rete.open_local(base)
    with pytest.raises(rete.EditLimitError):
        g.snapshot()
    out = base.parent / "out.rete"
    g.export(out)
    assert rete.open(out).quads == 4
    # A replaced base is neither.
    base.write_bytes(rete.build("<urn:d> <urn:p> <urn:b> .\n", "nt"))
    with pytest.raises(RuntimeError) as err:
        rete.open_local(base).update("DELETE WHERE { ?s ?p ?o }")
    assert not isinstance(err.value, rete.EditLimitError)
