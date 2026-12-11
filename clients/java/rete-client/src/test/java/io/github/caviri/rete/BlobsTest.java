package io.github.caviri.rete;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.Base64;
import java.util.Random;
import org.junit.jupiter.api.Test;

/**
 * Stored files: {@code build(rdf, format, syntax, blobsMin)} is
 * {@code rete build --blobs=MIN}. One large and one small
 * {@code xsd:base64Binary} literal, built with and without the blob section.
 */
class BlobsTest {

    private static final int BIG = 20_000;
    private static final int SMALL = 100;

    private static String base64(int size, long seed) {
        byte[] bytes = new byte[size];
        new Random(seed).nextBytes(bytes);
        return Base64.getEncoder().encodeToString(bytes);
    }

    private static final String NT =
            "<http://example.test/big> <http://example.test/data> \""
                    + base64(BIG, 1)
                    + "\"^^<http://www.w3.org/2001/XMLSchema#base64Binary> .\n"
                    + "<http://example.test/small> <http://example.test/data> \""
                    + base64(SMALL, 2)
                    + "\"^^<http://www.w3.org/2001/XMLSchema#base64Binary> .\n";

    private static final String BIG_ANSWER =
            "SELECT ?d WHERE { <http://example.test/big> <http://example.test/data> ?d }";

    private static final String SIZES =
            "PREFIX fn: <https://w3id.org/rete/fn#>\n"
                    + "SELECT ?s (fn:blobSize(?d) AS ?n) WHERE { ?s <http://example.test/data> ?d }";

    @Test
    void storedFileIsTheSameLiteralAndTheFileIsSmaller() {
        try (Rete rete = Rete.load()) {
            byte[] plain = rete.build(NT, "nt", "", 0L);
            byte[] stored = rete.build(NT, "nt", "", Rete.DEFAULT_BLOBS_MIN);
            assertTrue(stored.length < plain.length, stored.length + " >= " + plain.length);
            String inline = rete.query(plain, BIG_ANSWER);
            assertTrue(inline.contains(base64(BIG, 1)), "the literal comes back");
            assertEquals(inline, rete.query(stored, BIG_ANSWER));
        }
    }

    @Test
    void blobSizeIsTheDecodedSize() {
        try (Rete rete = Rete.load()) {
            String answer = rete.query(rete.build(NT, "nt", "", Rete.DEFAULT_BLOBS_MIN), SIZES);
            assertTrue(answer.contains("\\\"" + BIG + "\\\""), answer);
            assertTrue(answer.contains("\\\"" + SMALL + "\\\""), answer);
        }
    }

    @Test
    void explicitMinimum() {
        try (Rete rete = Rete.load()) {
            byte[] plain = rete.build(NT, "nt");
            // The large literal is under 64 KiB, so nothing is stored; only the build
            // record, which keeps the threshold, differs.
            byte[] high = rete.build(NT, "nt", "", 65_536L);
            assertTrue(Math.abs(high.length - plain.length) < 100);
            // 50 bytes catches both literals.
            byte[] low = rete.build(NT, "nt", "", 50L);
            assertTrue(low.length < plain.length);
            assertTrue(low.length < high.length);
            assertEquals(rete.query(plain, BIG_ANSWER), rete.query(low, BIG_ANSWER));
        }
    }

    @Test
    void byteInputTakesTheOption() {
        try (Rete rete = Rete.load()) {
            byte[] stored =
                    rete.build(
                            NT.getBytes(java.nio.charset.StandardCharsets.UTF_8),
                            "nt",
                            "",
                            Rete.DEFAULT_BLOBS_MIN);
            assertTrue(stored.length < rete.build(NT, "nt").length);
        }
    }

    @Test
    void badValuesAreRefused() {
        try (Rete rete = Rete.load()) {
            assertThrows(IllegalArgumentException.class, () -> rete.build(NT, "nt", "", -1L));
            assertThrows(
                    IllegalArgumentException.class, () -> rete.build(NT, "nt", "", 1L << 32));
        }
    }
}
