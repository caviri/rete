package io.github.caviri.rete;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * What a graph needs to be read: seal keys for sealed values
 * ({@code rete build --seal-key}), and an age identity or a passphrase for an
 * encrypted file ({@code .rete.age}). Immutable; each method returns a new
 * object.
 *
 * <pre>{@code
 * OpenOptions keys = OpenOptions.none()
 *     .sealKey("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff")
 *     .identity(Files.readString(Path.of("age-key.txt")));
 * try (Rete rete = Rete.openFile(Path.of("graph.rete.age"), keys)) { ... }
 * }</pre>
 *
 * <p>The options belong to the {@link Rete} they are given to, so two graphs
 * with different keys work in one JVM. A key that fits no slot of the file is
 * an error at open, naming its id; a sealed item that does not open makes the
 * call that reads it throw {@link ReteException}, naming the item. An age file
 * opened without an identity or passphrase throws, saying so. The secrets are
 * never part of {@link #toString()} or of an exception message.
 */
public final class OpenOptions {

    private static final OpenOptions NONE = new OpenOptions(List.of(), List.of(), "");

    private final List<String> sealKeys;
    private final List<String> identities;
    private final String passphrase;

    private OpenOptions(List<String> sealKeys, List<String> identities, String passphrase) {
        this.sealKeys = sealKeys;
        this.identities = identities;
        this.passphrase = passphrase;
    }

    /** No keys: what {@link Rete#openFile(java.nio.file.Path)} uses. */
    public static OpenOptions none() {
        return NONE;
    }

    /**
     * Add a seal key: 64 hex characters (surrounding whitespace is ignored, so
     * the text of a key file works).
     *
     * @throws IllegalArgumentException if it is not 64 hex characters
     */
    public OpenOptions sealKey(String hex) {
        String key = hex == null ? "" : hex.strip();
        if (!key.matches("[0-9a-fA-F]{64}")) {
            throw new IllegalArgumentException("a seal key is 64 hex characters or 32 bytes");
        }
        return new OpenOptions(plus(sealKeys, key), identities, passphrase);
    }

    /**
     * Add a seal key given as its 32 raw bytes.
     *
     * @throws IllegalArgumentException if it is not 32 bytes
     */
    public OpenOptions sealKey(byte[] key) {
        if (key == null || key.length != 32) {
            throw new IllegalArgumentException("a seal key is 64 hex characters or 32 bytes");
        }
        StringBuilder hex = new StringBuilder(64);
        for (byte b : key) {
            hex.append(String.format("%02x", b & 0xFF));
        }
        return sealKey(hex.toString());
    }

    /**
     * Add an age identity: an {@code AGE-SECRET-KEY-1...} line, or the text of
     * an identity file (comment lines are ignored).
     *
     * @throws IllegalArgumentException if it is empty
     */
    public OpenOptions identity(String identity) {
        if (identity == null || identity.isBlank()) {
            throw new IllegalArgumentException(
                    "an identity is an AGE-SECRET-KEY-1... string or the text of an identity file");
        }
        return new OpenOptions(sealKeys, plus(identities, identity), passphrase);
    }

    /** The passphrase of a file encrypted to a passphrase. */
    public OpenOptions passphrase(String passphrase) {
        return new OpenOptions(
                sealKeys, identities, passphrase == null ? "" : passphrase);
    }

    /** Whether nothing is set. */
    public boolean isEmpty() {
        return sealKeys.isEmpty() && identities.isEmpty() && passphrase.isEmpty();
    }

    /** The framing {@code rete_set_crypto} reads: counted, length-prefixed UTF-8 strings. */
    byte[] frame() {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        list(out, sealKeys);
        list(out, identities);
        string(out, passphrase);
        return out.toByteArray();
    }

    private static void list(ByteArrayOutputStream out, List<String> items) {
        le32(out, items.size());
        for (String item : items) {
            string(out, item);
        }
    }

    private static void string(ByteArrayOutputStream out, String s) {
        byte[] b = s.getBytes(StandardCharsets.UTF_8);
        le32(out, b.length);
        out.writeBytes(b);
    }

    private static void le32(ByteArrayOutputStream out, int v) {
        for (int i = 0; i < 4; i++) {
            out.write((v >>> (8 * i)) & 0xFF);
        }
    }

    private static List<String> plus(List<String> items, String item) {
        List<String> out = new ArrayList<>(items);
        out.add(item);
        return List.copyOf(out);
    }

    @Override
    public String toString() {
        return "OpenOptions[sealKeys=" + sealKeys.size() + ", identities=" + identities.size()
                + ", passphrase=" + (passphrase.isEmpty() ? "no" : "yes") + "]";
    }
}
