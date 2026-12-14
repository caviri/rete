package io.github.caviri.rete;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.HexFormat;
import java.util.List;
import java.util.Random;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Sealed values: {@code build(.., sealKey)} is {@code rete build --seal-key},
 * and {@link OpenOptions#sealKey(String)} reads them back, per graph.
 */
class SealedTest {

    private static final String KEY =
            "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    private static final String OTHER =
            "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
    private static final String B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";

    private static String base64(int size, long seed) {
        byte[] bytes = new byte[size];
        new Random(seed).nextBytes(bytes);
        return Base64.getEncoder().encodeToString(bytes);
    }

    private static final String BIG = base64(20_000, 1);
    private static final String SMALL = base64(300, 2);
    private static final String NT =
            "<http://ex/big> <http://ex/data> \"" + BIG + "\"^^<" + B64 + "> .\n"
                    + "<http://ex/small> <http://ex/data> \"" + SMALL + "\"^^<" + B64 + "> .\n"
                    + "<http://ex/small> <http://ex/name> \"Small\" .\n";
    private static final String Q = "SELECT ?s ?d WHERE { ?s <http://ex/data> ?d } ORDER BY ?s";

    private static byte[] build(String key) {
        try (Rete rete = Rete.load()) {
            return rete.build(NT, "nt", "", 0L, key);
        }
    }

    private static String query(byte[] image, OpenOptions options, String sparql) {
        try (Rete rete = Rete.load(options)) {
            return rete.query(image, sparql);
        }
    }

    private static boolean contains(byte[] haystack, byte[] needle) {
        return new String(haystack, StandardCharsets.ISO_8859_1)
                        .indexOf(new String(needle, StandardCharsets.ISO_8859_1))
                >= 0;
    }

    @Test
    void sealedBuildKeepsNoPlaintextAndOpensWithTheKey() {
        byte[] sealed = build(KEY);
        assertFalse(contains(sealed, SMALL.substring(0, 40).getBytes(StandardCharsets.US_ASCII)));
        byte[] plain = build(null);
        String want = query(plain, OpenOptions.none(), Q);
        assertTrue(want.contains(BIG) && want.contains(SMALL));
        assertEquals(want, query(sealed, OpenOptions.none().sealKey(KEY), Q));
        // 32 raw bytes are a key too, and so is a key file's text with its newline
        assertEquals(
                want, query(sealed, OpenOptions.none().sealKey(HexFormat.of().parseHex(KEY)), Q));
        assertEquals(want, query(sealed, OpenOptions.none().sealKey(KEY + "\n"), Q));
    }

    @Test
    void withoutTheKeyTheValuesStaySealed() {
        byte[] sealed = build(KEY);
        String rows = query(sealed, OpenOptions.none(), Q);
        assertFalse(rows.contains(BIG) || rows.contains(SMALL), rows);
        assertTrue(rows.contains("https://w3id.org/rete/ns#sealed"), rows);
        String fn =
                "PREFIX fn: <https://w3id.org/rete/fn#>\n"
                        + "SELECT ?s (fn:isSealed(?d) AS ?x) (fn:blobSize(?d) AS ?n) "
                        + "WHERE { ?s <http://ex/data> ?d } ORDER BY ?s";
        for (OpenOptions options : List.of(OpenOptions.none(), OpenOptions.none().sealKey(KEY))) {
            String answer = query(sealed, options, fn);
            assertTrue(answer.contains("true"), answer);
            assertTrue(answer.contains("20000"), answer);
        }
    }

    @Test
    void keysBelongToTheGraphAndAWrongOneIsNamed() {
        byte[] a = build(KEY);
        byte[] b = build(OTHER);
        try (Rete ra = Rete.load(OpenOptions.none().sealKey(KEY));
                Rete rb = Rete.load(OpenOptions.none().sealKey(OTHER))) {
            assertTrue(ra.query(a, Q).contains(BIG));
            assertTrue(rb.query(b, Q).contains(BIG));
            ReteException e = assertThrows(ReteException.class, () -> ra.query(b, Q));
            assertTrue(e.getMessage().contains("matches no slot"), e.getMessage());
        }
        assertThrows(
                IllegalArgumentException.class, () -> OpenOptions.none().sealKey("nonsense"));
        assertThrows(IllegalArgumentException.class, () -> OpenOptions.none().sealKey(new byte[5]));
        try (Rete rete = Rete.load()) {
            assertThrows(
                    IllegalArgumentException.class, () -> rete.build(NT, "nt", "", 0L, "nonsense"));
        }
    }

    @Test
    void aSealedFileOpensByRangeAndAlsoInAFederation(@TempDir Path dir) throws IOException {
        byte[] sealed = build(KEY);
        Path file = dir.resolve("sealed.rete");
        Files.write(file, sealed);
        OpenOptions keys = OpenOptions.none().sealKey(KEY);
        try (Rete rete = Rete.openFile(file, keys)) {
            String answer = rete.query(Q);
            assertTrue(answer.contains(BIG) && answer.contains(SMALL));
            // a federation reads each source with that source's own keys
            String fed = Rete.federate(List.of(rete), Q).result();
            assertTrue(fed.contains(BIG) && fed.contains(SMALL), fed);
        }
        try (Rete rete = Rete.openFile(file)) {
            assertFalse(rete.query(Q).contains(BIG));
        }
        // a file that was sealed with another key names the problem at open
        ReteException e =
                assertThrows(
                        ReteException.class,
                        () -> Rete.openFile(file, OpenOptions.none().sealKey(OTHER)).close());
        assertTrue(e.getMessage().contains("matches no slot"), e.getMessage());
    }

    @Test
    void aDamagedItemFailsByName() {
        byte[] sealed = build(KEY);
        String ref;
        try (Rete rete = Rete.load(OpenOptions.none().sealKey(KEY))) {
            ref =
                    rete.query(
                            sealed,
                            "PREFIX fn: <https://w3id.org/rete/fn#>\n"
                                    + "SELECT ?r WHERE { <http://ex/big> <http://ex/data> ?d "
                                    + "BIND(fn:blobRef(?d) AS ?r) }");
        }
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("off=(\\d+)").matcher(ref);
        assertTrue(m.find(), ref);
        int off = Integer.parseInt(m.group(1));
        byte[] bad = sealed.clone();
        bad[off + 100] ^= 1;
        try (Rete rete = Rete.load(OpenOptions.none().sealKey(KEY))) {
            ReteException e = assertThrows(ReteException.class, () -> rete.query(bad, Q));
            assertTrue(e.getMessage().matches("(?s).*sealed item at slot 0 offset \\d+.*"), e.getMessage());
        }
        // without the key nothing is opened
        assertTrue(query(bad, OpenOptions.none(), Q).contains("sealed"));
    }

    @Test
    void aValueThatCannotBeSealedStopsTheBuild() {
        String nt =
                "<http://ex/ok> <http://ex/p> \"ZmluZQ==\"^^<" + B64 + "> .\n"
                        + "<http://ex/first> <http://ex/p> \"QR==\"^^<" + B64 + "> .\n";
        try (Rete rete = Rete.load()) {
            ReteException e =
                    assertThrows(ReteException.class, () -> rete.build(nt, "nt", "", 0L, KEY));
            assertTrue(
                    e.getMessage().matches("(?s).*1 xsd:base64Binary literal\\(s\\) cannot be sealed.*first.*"),
                    e.getMessage());
            assertTrue(rete.build(nt, "nt").length > 0);
        }
    }

    @Test
    void optionsNeverPrintTheirSecrets() {
        String shown = OpenOptions.none().sealKey(KEY).identity("AGE-SECRET-KEY-1ABC").passphrase("hunter2").toString();
        assertFalse(shown.contains(KEY) || shown.contains("AGE-SECRET") || shown.contains("hunter2"), shown);
    }
}
