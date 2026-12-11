package io.github.caviri.rete;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/**
 * {@link Rete#federate}: union over several open files, routing, merged
 * modifiers, refusals and limits. Mirrors the Python client's federate tests.
 */
class ReteFederateTest {

    private static final String EX = "http://ex.org/";
    private static final String A =
            "<" + EX + "a1> <" + EX + "name> \"Ann\" .\n<" + EX + "shared> <" + EX + "name> \"Both\" .\n";
    private static final String B =
            "<" + EX + "b1> <" + EX + "name> \"Bea\" .\n<" + EX + "shared> <" + EX + "name> \"Both\" .\n"
                    + "<" + EX + "b1> <" + EX + "age> \"7\" .\n";
    private static final String C = "<" + EX + "c1> <" + EX + "other> \"x\" .\n";
    private static final String Q = "SELECT ?n WHERE { ?s <" + EX + "name> ?n }";

    private static final Pattern N = Pattern.compile("\"n\":\"\\\\\"([^\"\\\\]*)\\\\\"\"");

    @TempDir Path dir;

    private final List<Rete> open = new ArrayList<>();
    private Rete a;
    private Rete b;
    private Rete c;

    @BeforeEach
    void openFixtures() throws IOException {
        a = fixture("a.rete", A);
        b = fixture("b.rete", B);
        c = fixture("c.rete", C);
    }

    @AfterEach
    void closeAll() {
        open.forEach(Rete::close);
    }

    private Rete fixture(String name, String nt) throws IOException {
        byte[] image;
        try (Rete builder = Rete.load()) {
            image = builder.build(nt, "nt");
        }
        Path file = dir.resolve(name);
        Files.write(file, image);
        Rete rete = Rete.openFile(file);
        open.add(rete);
        return rete;
    }

    /** The bound {@code ?n} values of a SELECT envelope, in row order. */
    private static List<String> names(String envelope) {
        List<String> out = new ArrayList<>();
        Matcher m = N.matcher(envelope);
        while (m.find()) {
            out.add(m.group(1));
        }
        return out;
    }

    private static List<String> sorted(List<String> l) {
        List<String> copy = new ArrayList<>(l);
        copy.sort(null);
        return copy;
    }

    @Test
    void selectUnionsTheSourcesAndTheSharedRowCountsOnce() {
        Federation got = Rete.federate(List.of(a, b), Q);
        assertEquals(List.of("Ann", "Bea", "Both"), sorted(names(got.result())));
        assertEquals(2, got.sources().size());
        assertEquals(2, got.sources().get(0).contributed());
        assertEquals(1, got.sources().get(1).contributed());
        assertTrue(got.sources().get(0).name().endsWith("a.rete"), got.sources().get(0).name());
        assertEquals(null, got.sources().get(0).routingError());
    }

    @Test
    void routingPrunesASourceWithNoMatchingPredicate() {
        Federation got = Rete.federate(List.of(a, b, c), Q);
        assertEquals(
                List.of(false, false, true),
                got.sources().stream().map(Federation.SourceReport::pruned).toList());
        assertEquals(0, got.sources().get(2).contributed());

        Federation off = Rete.federate(List.of(a, b, c), Q, FederateOptions.defaults().withRoute(false));
        assertFalse(off.sources().stream().anyMatch(Federation.SourceReport::pruned));
        assertEquals(sorted(names(got.result())), sorted(names(off.result())));
    }

    @Test
    void askIsTrueIfAnySourceSaysSo() {
        String ask = "ASK { ?s <" + EX + "age> \"7\" }";
        assertTrue(Rete.federate(List.of(a, b, c), ask).result().contains("\"boolean\":true"));
        assertTrue(Rete.federate(List.of(a), ask).result().contains("\"boolean\":false"));
    }

    @Test
    void aFullyPrunedQueryKeepsItsForm() {
        String ask = "ASK { ?s <" + EX + "nothing> ?o }";
        Federation got = Rete.federate(List.of(a, b), ask);
        assertTrue(got.result().contains("\"kind\":\"ask\""), got.result());
        assertTrue(got.result().contains("\"boolean\":false"), got.result());
        assertTrue(got.sources().stream().allMatch(Federation.SourceReport::pruned));
    }

    @Test
    void orderByAndLimitApplyToTheMergedRows() {
        Federation got = Rete.federate(List.of(a, b), Q + " ORDER BY ?n LIMIT 2");
        assertEquals(List.of("Ann", "Bea"), names(got.result()));
    }

    @Test
    void countNeedsDisjointAndThenAddsUp() {
        String q = "SELECT (COUNT(*) AS ?c) WHERE { ?s <" + EX + "name> ?n }";
        ReteException e = assertThrows(ReteException.class, () -> Rete.federate(List.of(a, b), q));
        assertTrue(e.getMessage().contains("disjoint"), e.getMessage());
        Federation got = Rete.federate(List.of(a, b), q, FederateOptions.defaults().withDisjoint(true));
        assertTrue(got.result().contains("\"c\":\"\\\"4\\\"^^"), got.result());
    }

    @Test
    void anAggregateThatCannotMergeIsRefused() {
        String q = "SELECT (AVG(?a) AS ?m) WHERE { ?s <" + EX + "age> ?a }";
        // With routing on, only one source is left and it answers the query itself.
        assertTrue(Rete.federate(List.of(a, b), q).result().contains("\"kind\":\"select\""));
        ReteException e =
                assertThrows(
                        ReteException.class,
                        () -> Rete.federate(List.of(a, b), q, FederateOptions.defaults().withRoute(false)));
        assertTrue(e.getMessage().contains("AVG"), e.getMessage());
    }

    @Test
    void aBadQueryIsAnError() {
        assertThrows(ReteException.class, () -> Rete.federate(List.of(a, b), "SELEKT nothing"));
    }

    @Test
    void aResultRowLimitIsRunPast() {
        FederateOptions tight = FederateOptions.defaults().withMaxResultRows(1);
        ReteException e = assertThrows(ReteException.class, () -> Rete.federate(List.of(a, b), Q, tight));
        assertTrue(e.getMessage().contains("budget"), e.getMessage());
        // A limit that is not reached changes nothing.
        Federation ok = Rete.federate(List.of(a, b), Q, FederateOptions.defaults().withMaxResultRows(10));
        assertEquals(3, names(ok.result()).size());
    }

    @Test
    void theFetchedBytesAreOneBudget() throws IOException {
        // Big enough that the query reads past what opening the file read.
        StringBuilder nt = new StringBuilder();
        for (int i = 0; i < 20_000; i++) {
            nt.append("<http://ex/s").append(i).append("> <").append(EX).append("name> \"n").append(i).append("\" .\n");
        }
        Rete big = fixture("big.rete", nt.toString());
        FederateOptions tiny = FederateOptions.defaults().withMaxFetchBytes(1);
        ReteException e = assertThrows(ReteException.class, () -> Rete.federate(List.of(a, big), Q, tiny));
        assertTrue(e.getMessage().contains("bytes fetched"), e.getMessage());
        assertEquals(20_002, names(Rete.federate(List.of(a, big), Q).result()).size());
    }

    @Test
    void anEngineWithNoFileIsNotASource() {
        try (Rete bare = Rete.load()) {
            assertThrows(IllegalArgumentException.class, () -> Rete.federate(List.of(a, bare), Q));
        }
    }

    @Test
    void theSourcesStayUsable() {
        Rete.federate(List.of(a, b), Q);
        assertTrue(a.query(Q).contains("Ann"));
    }
}
