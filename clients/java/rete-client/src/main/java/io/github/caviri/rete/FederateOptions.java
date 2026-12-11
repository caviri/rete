package io.github.caviri.rete;

/**
 * Options of {@link Rete#federate(java.util.List, String, FederateOptions)}.
 * Immutable; start from {@link #defaults()} and change what you need:
 *
 * <pre>{@code
 * FederateOptions opts = FederateOptions.defaults().withDisjoint(true).withMaxResultRows(1000);
 * }</pre>
 *
 * <p>The limits bound the federation as a whole, as in the other clients: the
 * bytes fetched are one budget the sources spend from in turn, the rows held
 * bound each source's working rows and the merged rows, the result rows bound
 * the merged result. A limit that is run past raises a {@link ReteException}
 * and returns nothing in part. There is no time limit: the wasm engine has no
 * clock in the JVM.
 *
 * @param route skip a source whose predicates cannot match the query's (on by default)
 * @param disjoint no triple is stored in two sources, so {@code COUNT} and
 *     {@code SUM} add up across them and equal rows from different sources are
 *     all kept (off by default)
 * @param unionDefaultGraph a pattern outside {@code GRAPH} matches the default
 *     graph and every named graph, in every source
 * @param maxRowsHeld most working rows held at once, or {@link #NO_LIMIT}
 * @param maxFetchBytes most bytes fetched from all sources together, or {@link #NO_LIMIT}
 * @param maxResultRows most rows in the merged result, or {@link #NO_LIMIT}
 */
public record FederateOptions(
        boolean route,
        boolean disjoint,
        boolean unionDefaultGraph,
        long maxRowsHeld,
        long maxFetchBytes,
        long maxResultRows) {

    /** The value of a limit that is not set. */
    public static final long NO_LIMIT = -1L;

    /** Routing on, no flags, no limits. */
    public static FederateOptions defaults() {
        return new FederateOptions(true, false, false, NO_LIMIT, NO_LIMIT, NO_LIMIT);
    }

    public FederateOptions withRoute(boolean value) {
        return new FederateOptions(
                value, disjoint, unionDefaultGraph, maxRowsHeld, maxFetchBytes, maxResultRows);
    }

    public FederateOptions withDisjoint(boolean value) {
        return new FederateOptions(
                route, value, unionDefaultGraph, maxRowsHeld, maxFetchBytes, maxResultRows);
    }

    public FederateOptions withUnionDefaultGraph(boolean value) {
        return new FederateOptions(
                route, disjoint, value, maxRowsHeld, maxFetchBytes, maxResultRows);
    }

    public FederateOptions withMaxRowsHeld(long value) {
        return new FederateOptions(
                route, disjoint, unionDefaultGraph, value, maxFetchBytes, maxResultRows);
    }

    public FederateOptions withMaxFetchBytes(long value) {
        return new FederateOptions(
                route, disjoint, unionDefaultGraph, maxRowsHeld, value, maxResultRows);
    }

    public FederateOptions withMaxResultRows(long value) {
        return new FederateOptions(
                route, disjoint, unionDefaultGraph, maxRowsHeld, maxFetchBytes, value);
    }
}
