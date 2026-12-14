package io.github.caviri.rete.rdf4j;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.github.caviri.rete.OpenOptions;
import io.github.caviri.rete.Rete;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.eclipse.rdf4j.query.BindingSet;
import org.eclipse.rdf4j.query.TupleQueryResult;
import org.eclipse.rdf4j.repository.Repository;
import org.eclipse.rdf4j.repository.RepositoryConnection;
import org.eclipse.rdf4j.repository.sail.SailRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

/** Sealed values through the RDF4J Sail and engine: the keys ride on {@link OpenOptions}. */
class ReteSealedTest {

    private static final String KEY =
            "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    private static final String B64 = "http://www.w3.org/2001/XMLSchema#base64Binary";
    private static final String DATA = "QUJDREVGR0g="; // "ABCDEFGH"
    private static final String NT =
            "<http://ex/a> <http://ex/data> \"" + DATA + "\"^^<" + B64 + "> .\n";
    private static final String Q = "SELECT ?d WHERE { <http://ex/a> <http://ex/data> ?d }";

    private static byte[] sealed() {
        try (Rete rete = Rete.load()) {
            return rete.build(NT, "nt", "", 0L, KEY);
        }
    }

    private static String sailValue(ReteSail sail) {
        Repository repo = new SailRepository(sail);
        try (RepositoryConnection conn = repo.getConnection();
                TupleQueryResult r = conn.prepareTupleQuery(Q).evaluate()) {
            return r.next().getValue("d").stringValue();
        } finally {
            repo.shutDown();
        }
    }

    @Test
    void theSailReadsSealedValuesWithTheKey(@TempDir Path dir) throws IOException {
        byte[] image = sealed();
        OpenOptions keys = OpenOptions.none().sealKey(KEY);
        assertEquals(DATA, sailValue(new ReteSail(image, keys)));
        Path file = dir.resolve("sealed.rete");
        Files.write(file, image);
        assertEquals(DATA, sailValue(new ReteSail(file, keys)));
        // without the key the value is the sealed term, not the plaintext
        assertTrue(!DATA.equals(sailValue(new ReteSail(file))));
    }

    @Test
    void theEngineReadsSealedValuesWithTheKey(@TempDir Path dir) throws IOException {
        byte[] image = sealed();
        OpenOptions keys = OpenOptions.none().sealKey(KEY);
        try (ReteEngine engine = ReteEngine.open(image, keys)) {
            List<BindingSet> rows = engine.select(Q);
            assertEquals(DATA, rows.get(0).getValue("d").stringValue());
        }
        Path file = dir.resolve("sealed.rete");
        Files.write(file, image);
        try (ReteEngine engine = ReteEngine.openFile(file, keys)) {
            assertEquals(DATA, engine.select(Q).get(0).getValue("d").stringValue());
        }
    }
}
