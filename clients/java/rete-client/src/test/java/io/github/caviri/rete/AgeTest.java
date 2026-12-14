package io.github.caviri.rete;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * Encrypted files: {@link Rete#openFile(Path, OpenOptions)} reads a
 * {@code .rete.age} (an age v1 file around a {@code .rete}) by range, as a
 * plain one, and an image through {@link Rete#load(OpenOptions)}. The fixtures
 * are made by the real {@code age} and live with the Rust tests; the identity
 * is a TEST key.
 */
class AgeTest {

    private static final String PASSPHRASE = "rete-test-passphrase";
    private static final String COUNT = "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }";
    private static final String ONE =
            "SELECT ?o WHERE { <http://example.org/item/17> <http://example.org/size> ?o }";
    private static final String TEXT =
            "SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l . "
                    + "FILTER(CONTAINS(?l, \"river\")) } ORDER BY ?s LIMIT 20";

    private static Path dir;
    private static String identity;

    @BeforeAll
    static void findFixtures() throws IOException {
        Path at = Path.of("").toAbsolutePath();
        for (; at != null; at = at.getParent()) {
            Path candidate = at.resolve("crates/rete-core/tests/fixtures/age");
            if (Files.exists(candidate.resolve("test-identity.txt"))) {
                dir = candidate;
                identity = Files.readString(candidate.resolve("test-identity.txt"));
                return;
            }
        }
        assumeTrue(false, "the age fixtures are not in this checkout");
    }

    private static byte[] bytes(String name) throws IOException {
        return Files.readAllBytes(dir.resolve(name));
    }

    private static List<String> answers(Rete rete, byte[] image) {
        return List.of(run(rete, image, COUNT), run(rete, image, ONE), run(rete, image, TEXT));
    }

    private static String run(Rete rete, byte[] image, String q) {
        return image == null ? rete.query(q) : rete.query(image, q);
    }

    private static List<String> want() throws IOException {
        try (Rete rete = Rete.load()) {
            return answers(rete, bytes("age-test.plain.bin"));
        }
    }

    @Test
    void anIdentityOpensAnImageAndAPathAndAPassphraseFile() throws IOException {
        List<String> want = want();
        assertTrue(want.get(0).contains("7800"), want.get(0));
        OpenOptions byIdentity = OpenOptions.none().identity(identity);
        try (Rete rete = Rete.load(byIdentity)) {
            assertEquals(want, answers(rete, bytes("age-test.x25519.rete.age")));
        }
        String line =
                identity.lines().filter(l -> l.startsWith("AGE-SECRET-KEY-1")).findFirst().orElseThrow();
        try (Rete rete = Rete.load(OpenOptions.none().identity(line))) {
            assertEquals(want, answers(rete, bytes("age-test.x25519.rete.age")));
        }
        try (Rete rete = Rete.openFile(dir.resolve("age-test.x25519.rete.age"), byIdentity)) {
            assertEquals(want, answers(rete, null));
        }
        OpenOptions byPassphrase = OpenOptions.none().passphrase(PASSPHRASE);
        try (Rete rete = Rete.openFile(dir.resolve("age-test.scrypt.rete.age"), byPassphrase)) {
            assertEquals(want, answers(rete, null));
        }
        try (Rete rete = Rete.load(byPassphrase)) {
            assertEquals(want, answers(rete, bytes("age-test.scrypt.rete.age")));
        }
    }

    @Test
    void aFileIsReadByRange() {
        try (Rete rete =
                Rete.openFile(
                        dir.resolve("age-test.x25519.rete.age"),
                        OpenOptions.none().identity(identity))) {
            rete.query(ONE);
            // the host reads ciphertext, through the range seam
            assertTrue(rete.bytesRead() > 0);
        }
    }

    @Test
    void withoutTheKeyItFailsAndSaysWhy() throws IOException {
        Path x25519 = dir.resolve("age-test.x25519.rete.age");
        ReteException e = assertThrows(ReteException.class, () -> Rete.openFile(x25519).close());
        assertTrue(e.getMessage().matches("(?s).*age-encrypted.*identity.*"), e.getMessage());
        try (Rete rete = Rete.load()) {
            byte[] image = bytes("age-test.x25519.rete.age");
            e = assertThrows(ReteException.class, () -> rete.info(image));
            assertTrue(e.getMessage().matches("(?s).*age-encrypted.*identity.*"), e.getMessage());
        }
        // a passphrase file asks for a passphrase, and a wrong one is refused
        Path scrypt = dir.resolve("age-test.scrypt.rete.age");
        e =
                assertThrows(
                        ReteException.class,
                        () -> Rete.openFile(scrypt, OpenOptions.none().identity(identity)).close());
        assertTrue(e.getMessage().contains("passphrase"), e.getMessage());
        e =
                assertThrows(
                        ReteException.class,
                        () -> Rete.openFile(scrypt, OpenOptions.none().passphrase("wrong")).close());
        assertTrue(e.getMessage().contains("no identity or passphrase given opens"), e.getMessage());
        assertThrows(IllegalArgumentException.class, () -> OpenOptions.none().identity(" "));
    }

    @Test
    void aDamagedOrTruncatedFileFailsByName(@TempDir Path tmp) throws IOException {
        byte[] good = bytes("age-test.x25519.rete.age");
        OpenOptions options = OpenOptions.none().identity(identity);
        // a flipped bit in the MAC line
        int at = new String(good, StandardCharsets.ISO_8859_1).indexOf("\n--- ") + 5 + 10;
        byte[] badMac = good.clone();
        badMac[at] = (byte) (badMac[at] == 'A' ? 'B' : 'A');
        Path macFile = tmp.resolve("mac.rete.age");
        Files.write(macFile, badMac);
        ReteException e =
                assertThrows(ReteException.class, () -> Rete.openFile(macFile, options).close());
        assertTrue(e.getMessage().contains("MAC"), e.getMessage());
        // An image is decrypted whole, so a flipped bit in the last chunk and a cut
        // file fail at open. (A file read by range reads a chunk when a query needs it.)
        byte[] badChunk = good.clone();
        badChunk[badChunk.length - 5] ^= 1;
        byte[] cut = java.util.Arrays.copyOf(good, good.length - 100);
        try (Rete rete = Rete.load(options)) {
            ReteException chunk = assertThrows(ReteException.class, () -> rete.info(badChunk));
            assertTrue(chunk.getMessage().contains("chunk"), chunk.getMessage());
            assertThrows(ReteException.class, () -> rete.info(cut));
        }
    }

    @Test
    void anArmoredFileIsRefusedWithTheReason(@TempDir Path tmp) throws IOException {
        Path p = tmp.resolve("a.age");
        Files.writeString(
                p, "-----BEGIN AGE ENCRYPTED FILE-----\nYWdl\n-----END AGE ENCRYPTED FILE-----\n");
        ReteException e = assertThrows(ReteException.class, () -> Rete.openFile(p).close());
        assertTrue(e.getMessage().contains("armored"), e.getMessage());
    }

    @Test
    void aPlainFileIgnoresAnIdentity() throws IOException {
        List<String> want = want();
        try (Rete rete = Rete.load(OpenOptions.none().identity(identity))) {
            assertEquals(want, answers(rete, bytes("age-test.plain.bin")));
        }
    }
}
