package io.github.caviri.rete;

import java.util.List;

/**
 * The outcome of {@link Rete#federate(List, String)}: the merged result and the
 * account of what each source did.
 *
 * @param result the merged result as the JSON envelope {@link Rete#query(String)}
 *     returns ({@code select}, {@code ask} or {@code construct})
 * @param sources one report per source, in the order they were passed
 */
public record Federation(String result, List<SourceReport> sources) {

    /**
     * What happened to one source.
     *
     * @param name the source's path or URL
     * @param pruned skipped because its predicates cannot match the query's
     * @param contributed rows (or triples; for ASK, 1 if it answered true) this
     *     source added to the merge, 0 for a pruned source
     * @param routingError set when routing could not read the source's
     *     predicates, so it was queried unpruned; otherwise {@code null}
     */
    public record SourceReport(String name, boolean pruned, int contributed, String routingError) {}
}
