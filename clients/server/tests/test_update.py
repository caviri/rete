"""SPARQL Update on POST /sparql/<dataset>: off by default, never without a
token, never for a remote file.

Every test works on its own copy of a small file: an update writes a sidecar
next to the file it edits, and the shared fixtures must stay as they are.
"""
from __future__ import annotations

import json
from urllib.parse import quote

import pytest
import rete_graph as rete

from conftest import PEOPLE, PEOPLE_NT, TOKEN, serve

pytestmark = pytest.mark.skipif(not hasattr(rete, "open_local"),
                                reason="this rete-graph build has no local editing")

BEARER = {"Authorization": f"Bearer {TOKEN}"}
INSERT = "INSERT DATA { <http://ex.org/carol> <http://ex.org/name> 'Carol' }"
ASK_CAROL = "ASK { <http://ex.org/carol> <http://ex.org/name> 'Carol' }"
UPDATE = {"content-type": "application/sparql-update"}


@pytest.fixture
def data(tmp_path):
    folder = tmp_path / "data"
    folder.mkdir()
    (folder / "people.rete").write_bytes(rete.build(PEOPLE_NT, "nt"))
    return folder


def edit_server(data, **overrides):
    options = {"data_dir": data, "catalogs": [], "allow_updates": True, "tokens": [TOKEN], **overrides}
    return serve(**options)


def ask(c, query=ASK_CAROL, headers=BEARER):
    r = c.get(f"/sparql/{PEOPLE}?query={quote(query)}", headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["boolean"]


def test_updates_are_off_by_default(data):
    with serve(data_dir=data, catalogs=[], tokens=[TOKEN]) as c:
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 403
        assert ask(c) is False
    assert not (data / "people.rete.sqlite").exists()


def test_the_opt_in_without_a_token_still_refuses(data):
    """The public Space runs with no token: it must never accept a write."""
    with serve(data_dir=data, catalogs=[], allow_updates=True, tokens=[]) as c:
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers=UPDATE)
        assert r.status_code == 403, r.text
        r = c.post(f"/sparql/{PEOPLE}", data={"update": INSERT})
        assert r.status_code == 403
        assert ask(c, headers={}) is False
    assert not (data / "people.rete.sqlite").exists()


def test_an_update_needs_the_bearer_token(data):
    with edit_server(data) as c:
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers=UPDATE)
        assert r.status_code == 401
        assert ask(c) is False


def test_an_update_body_is_committed_and_read_back(data):
    base = (data / "people.rete").read_bytes()
    with edit_server(data) as c:
        assert ask(c) is False
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 204, r.text
        assert r.headers["x-rete-inserted"] == "1" and r.headers["x-rete-deleted"] == "0"
        assert ask(c) is True
        r = c.post(f"/sparql/{PEOPLE}", content="DELETE WHERE { <http://ex.org/carol> ?p ?o }",
                   headers={**UPDATE, **BEARER})
        assert r.status_code == 204 and r.headers["x-rete-deleted"] == "1"
        assert ask(c) is False
    assert (data / "people.rete").read_bytes() == base


def test_the_form_encoding_works_too(data):
    with edit_server(data) as c:
        r = c.post(f"/sparql/{PEOPLE}", data={"update": INSERT}, headers=BEARER)
        assert r.status_code == 204, r.text
        assert ask(c) is True
        # The REST query route sees it as well.
        r = c.post("/api/query", json={"dataset": PEOPLE, "query": ASK_CAROL}, headers=BEARER)
        assert r.json()["boolean"] is True


def test_edits_survive_a_restart(data):
    with edit_server(data) as c:
        assert c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER}).status_code == 204
    with edit_server(data) as c:
        assert ask(c) is True


def test_a_bad_update_is_a_400_and_commits_nothing(data):
    with edit_server(data) as c:
        r = c.post(f"/sparql/{PEOPLE}", content="INSERT DATA {", headers={**UPDATE, **BEARER})
        assert r.status_code == 400
        r = c.post(f"/sparql/{PEOPLE}", headers={**UPDATE, **BEARER},
                   content=INSERT + "; LOAD <urn:unsupported>")
        assert r.status_code == 400
        assert ask(c) is False


def test_query_and_update_together_are_refused(data):
    with edit_server(data) as c:
        r = c.post(f"/sparql/{PEOPLE}", data={"query": ASK_CAROL, "update": INSERT}, headers=BEARER)
        assert r.status_code == 400
        assert ask(c) is False


def test_a_url_is_never_writable(data):
    with edit_server(data) as c:
        r = c.post("/sparql/https://example.org/any.rete", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 400
        r = c.post("/sparql/http:/example.org/any.rete", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 400


def test_a_remote_catalog_entry_is_never_writable(data, tmp_path):
    catalog = tmp_path / "catalog.json"
    catalog.write_text(json.dumps({"datasets": [{
        "key": "remote", "label": "Remote", "url": "https://example.org/remote.rete", "triples": 1,
    }]}), encoding="utf-8")
    with edit_server(data, catalogs=[str(catalog)]) as c:
        r = c.post("/sparql/remote", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 400
        assert "local file" in r.text


def test_an_unknown_dataset_is_a_404(data):
    with edit_server(data) as c:
        r = c.post("/sparql/local/absent.rete", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 404


def test_a_replaced_base_is_a_409(data):
    with edit_server(data) as c:
        assert c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER}).status_code == 204
        (data / "people.rete").write_bytes(rete.build("<urn:d> <urn:p> <urn:b> .\n", "nt"))
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 409, r.text


def test_the_dataset_info_describes_the_edited_view(data):
    """After an update the schema route's info counts the edited graph and has
    a view id of its own, while the content hash is still the base file's."""
    def info(c):
        r = c.get(f"/api/datasets/{PEOPLE}/schema", headers=BEARER)
        assert r.status_code == 200, r.text
        return r.json()["info"]

    with edit_server(data) as c:
        before = info(c)
        assert before["viewId"] == before["contentHash"]
        assert c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER}).status_code == 204
        after = info(c)
        assert after["quads"] == before["quads"] + 1
        assert after["contentHash"] == before["contentHash"]
        assert after["viewId"] != before["viewId"]
        c.post(f"/sparql/{PEOPLE}", content="DELETE WHERE { <http://ex.org/carol> ?p ?o }",
               headers={**UPDATE, **BEARER})
        assert info(c) == before


def test_the_edit_limit_is_a_507_with_its_own_error_kind(data, monkeypatch):
    """A file at its edit limit is neither a bad request (400), a busy file
    (503) nor a replaced base (409): the update is well formed, a retry cannot
    succeed, and the answer says which way out there is."""
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "1")
    two = "INSERT DATA { <urn:a> <urn:p> 1 . <urn:b> <urn:p> 2 }"
    with edit_server(data) as c:
        r = c.post(f"/sparql/{PEOPLE}", content=two, headers={**UPDATE, **BEARER})
        assert r.status_code == 507, r.text
        assert r.headers["x-rete-error"] == "edit-limit"
        assert "rete local snapshot" in r.text
        assert ask(c) is False, "nothing was committed"
        # Within the limit the same route still works, then fills up.
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 204, r.text
        r = c.post(f"/sparql/{PEOPLE}", content="INSERT DATA { <urn:a> <urn:p> 1 }",
                   headers={**UPDATE, **BEARER})
        assert r.status_code == 507 and r.headers["x-rete-error"] == "edit-limit"
        # Deleting what was added is allowed: it frees room.
        r = c.post(f"/sparql/{PEOPLE}", content="DELETE WHERE { <http://ex.org/carol> ?p ?o }",
                   headers={**UPDATE, **BEARER})
        assert r.status_code == 204, r.text
    # A sidecar already past the limit (it was lowered) refuses reads by name too.
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "100")
    with edit_server(data) as c:
        assert c.post(f"/sparql/{PEOPLE}", content=two, headers={**UPDATE, **BEARER}).status_code == 204
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "1")
    with edit_server(data) as c:
        r = c.get(f"/sparql/{PEOPLE}?query={quote(ASK_CAROL)}", headers=BEARER)
        assert r.status_code == 507 and r.headers["x-rete-error"] == "edit-limit"


def test_a_busy_file_and_a_replaced_base_keep_their_statuses(data, monkeypatch):
    monkeypatch.setenv("RETE_LOCAL_MAX_EDITS", "1")
    with edit_server(data) as c:
        assert c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER}).status_code == 204
        (data / "people.rete").write_bytes(rete.build("<urn:d> <urn:p> <urn:b> .\n", "nt"))
        r = c.post(f"/sparql/{PEOPLE}", content=INSERT, headers={**UPDATE, **BEARER})
        assert r.status_code == 409 and "x-rete-error" not in r.headers
