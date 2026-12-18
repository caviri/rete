import importlib.util
import unittest
from pathlib import Path


SCRIPT = Path(__file__).parents[1] / "check_dataset_catalog.py"


def load_checker():
    spec = importlib.util.spec_from_file_location("check_dataset_catalog", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def stable_header(content_hash=bytes.fromhex("00112233445566778899aabbccddeeff")):
    header = bytearray(1024)
    header[0:4] = b"RETE"
    header[4] = 5
    header[8:24] = content_hash
    return bytes(header)


def header06(version, presence=0):
    """A 0x06-family header (0x06..0x09): 128-byte header, no root, no card."""
    header = bytearray(1024)
    header[0:4] = b"RETE"
    header[4] = version
    header[6:8] = (128).to_bytes(2, "little")
    header[8:24] = bytes(range(16))
    header[78:80] = presence.to_bytes(2, "little")
    return bytes(header)


RANGED_HEADERS = {
    "Accept-Ranges": "bytes",
    "Content-Range": "bytes 0-1023/4096",
    "Content-Length": "1024",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range",
}


class ProbeValidationTests(unittest.TestCase):
    def test_stable_ranged_object_with_browser_cors_passes(self):
        checker = load_checker()
        result = checker.validate_probe(
            url="https://data.graphplaza.com/demo/demo.rete",
            final_url="https://data.graphplaza.com/demo/demo.rete",
            status=206,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Range": "bytes 0-1023/4096",
                "Content-Length": "1024",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": (
                    "Content-Range, Content-Length, Accept-Ranges, ETag"
                ),
            },
            body=stable_header(),
        )
        self.assertEqual(result["errors"], [])
        self.assertEqual(result["formatVersion"], 5)
        self.assertEqual(result["size"], 4096)
        self.assertEqual(result["contentHash"], "00112233445566778899aabbccddeeff")

    def test_redirect_status_cors_version_and_length_are_gated(self):
        checker = load_checker()
        body = bytearray(stable_header())
        body[4] = 4
        result = checker.validate_probe(
            url="https://data.graphplaza.com/demo/demo.rete",
            final_url="https://cdn.example/demo.rete",
            status=200,
            headers={
                "Content-Range": "bytes 0-1023/999",
                "Content-Length": "1000",
                "Access-Control-Expose-Headers": "ETag",
            },
            body=bytes(body[:1000]),
        )
        joined = "\n".join(result["errors"])
        self.assertIn("redirected", joined)
        self.assertIn("expected HTTP 206", joined)
        self.assertIn("Accept-Ranges", joined)
        self.assertIn("Access-Control-Allow-Origin", joined)
        self.assertIn("expose Content-Range", joined)
        self.assertIn("1024-byte range", joined)
        self.assertIn("format byte 5 to 9", joined)
        self.assertIn("Content-Range total 999 is smaller", joined)

    def test_format_09_reads_like_the_other_0x06_headers(self):
        checker = load_checker()
        for version in (6, 7, 8, 9):
            result = checker.validate_probe(
                url="https://data.graphplaza.com/demo/demo.rete",
                final_url="https://data.graphplaza.com/demo/demo.rete",
                status=206,
                headers=RANGED_HEADERS,
                body=header06(version, presence=8),
            )
            self.assertEqual(result["errors"], [], version)
            self.assertEqual(result["formatVersion"], version)
            self.assertEqual(result["sections"], ["Schema"])

    def test_postings_text_index_counts_as_a_text_index(self):
        # Presence bit6 is the postings full-text index, written instead of
        # bit0: a file carrying only it still has a text index.
        checker = load_checker()
        result = checker.validate_probe(
            url="https://data.graphplaza.com/demo/demo.rete",
            final_url="https://data.graphplaza.com/demo/demo.rete",
            status=206,
            headers=RANGED_HEADERS,
            body=header06(8, presence=64 | 8),
        )
        self.assertEqual(result["errors"], [])
        self.assertTrue(result["hasTextIndex"])
        self.assertIn("PostingsTextIndex", result["sections"])

    def test_lock_mismatches_are_reported(self):
        checker = load_checker()
        result = checker.validate_probe(
            url="https://data.graphplaza.com/demo/demo.rete",
            final_url="https://data.graphplaza.com/demo/demo.rete",
            status=206,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Range": "bytes 0-1023/4096",
                "Content-Length": "1024",
                "Access-Control-Allow-Origin": "*",
                "Access-Control-Expose-Headers": "Content-Range",
            },
            body=stable_header(),
            expected={
                "formatVersion": 5,
                "contentHash": "ffffffffffffffffffffffffffffffff",
                "size": 8192,
            },
        )
        self.assertEqual(
            result["errors"],
            [
                "content hash does not match datasets.lock.json",
                "size does not match datasets.lock.json (4096 != 8192)",
            ],
        )


class CatalogTargetTests(unittest.TestCase):
    def test_derived_explicit_and_sharded_urls_are_collected(self):
        checker = load_checker()
        catalog = {
            "remoteBase": "https://data.graphplaza.com",
            "datasets": [
                {"key": "embedded", "format": 8},
                {"key": "explicit", "url": "https://elsewhere.test/x.rete", "textIndex": True},
                {
                    "key": "sharded",
                    "format": 9,
                    "shards": [
                        "https://data.graphplaza.com/sharded/part-1.rete",
                        "https://data.graphplaza.com/sharded/part-2.rete",
                    ],
                },
            ],
        }
        self.assertEqual(
            checker.catalog_targets(catalog),
            [
                {
                    "key": "embedded",
                    "dataset": "embedded",
                    "textIndex": False,
                    "format": 8,
                    "url": "https://data.graphplaza.com/embedded/embedded.rete",
                },
                {
                    "key": "explicit",
                    "dataset": "explicit",
                    "textIndex": True,
                    "format": None,
                    "url": "https://elsewhere.test/x.rete",
                },
                {
                    "key": "sharded#1",
                    "dataset": "sharded",
                    "textIndex": False,
                    "format": 9,
                    "url": "https://data.graphplaza.com/sharded/part-1.rete",
                },
                {
                    "key": "sharded#2",
                    "dataset": "sharded",
                    "textIndex": False,
                    "format": 9,
                    "url": "https://data.graphplaza.com/sharded/part-2.rete",
                },
            ],
        )


class FormatClaimTests(unittest.TestCase):
    def result(self, key, version, errors=()):
        return {"key": key, "formatVersion": version, "errors": list(errors)}

    def test_matching_formats_pass(self):
        checker = load_checker()
        targets = [
            {"key": "a", "dataset": "a", "format": 8},
            {"key": "s#1", "dataset": "s", "format": 9},
            {"key": "s#2", "dataset": "s", "format": 9},
        ]
        results = [self.result("a", 8), self.result("s#1", 9), self.result("s#2", 9)]
        self.assertEqual(checker.format_failures(targets, results), [])

    def test_a_converted_file_names_the_stale_entry(self):
        checker = load_checker()
        targets = [{"key": "a", "dataset": "a", "format": 8}]
        failures = checker.format_failures(targets, [self.result("a", 9)])
        self.assertEqual(
            failures,
            ["a: the catalog declares format 0x08 but the published file is 0x09 — update `format`"],
        )

    def test_a_missing_declaration_is_named_with_the_value_to_add(self):
        checker = load_checker()
        targets = [{"key": "a", "dataset": "a", "format": None}]
        failures = checker.format_failures(targets, [self.result("a", 8)])
        self.assertEqual(
            failures,
            ["a: the catalog declares no `format`; the published file is 0x08 — add `format: 8`"],
        )

    def test_shards_in_different_formats_fail(self):
        checker = load_checker()
        targets = [
            {"key": "s#1", "dataset": "s", "format": 8},
            {"key": "s#2", "dataset": "s", "format": 8},
        ]
        failures = checker.format_failures(targets, [self.result("s#1", 8), self.result("s#2", 9)])
        self.assertEqual(failures, ["s: its shards are in different formats (0x08, 0x09)"])

    def test_an_unreachable_object_is_not_judged(self):
        # The probe already fails it; the claim cannot be checked against nothing.
        checker = load_checker()
        targets = [{"key": "a", "dataset": "a", "format": 8}]
        failures = checker.format_failures(targets, [self.result("a", None, ["HTTP 404"])])
        self.assertEqual(failures, [])


if __name__ == "__main__":
    unittest.main()
