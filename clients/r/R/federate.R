#' Query several graphs as one
#'
#' Runs one SPARQL query over several `.rete` files and merges the results:
#' the same union federation as `rete federate`. There are no joins across
#' sources; each source answers the whole query itself.
#'
#' A SELECT is a bag, like the query on one file: a row a source returns twice
#' is two rows. The same row from different sources counts once under
#' `DISTINCT`; with `disjoint = TRUE` the rows are simply added; by default its
#' count is the largest over the sources, which is what overlapping copies of
#' one graph give. ASK is `TRUE` if any source says so, and CONSTRUCT triples
#' are unioned.
#'
#' With `route = TRUE` a source whose predicates cannot match the query's is
#' skipped. Over two or more sources, `ORDER BY`, `OFFSET` and `LIMIT` apply to
#' the merged rows, and `COUNT`, `SUM`, `MIN` and `MAX` merge (`COUNT` and `SUM`
#' only with `disjoint = TRUE`). What cannot merge (`AVG`, `GROUP_CONCAT`,
#' `HAVING`, an `ORDER BY` on an expression) is an error that says why. See
#' <https://caviri.github.io/rete/docs/federation.html>.
#'
#' @inheritParams rete_query
#' @param sources A list of graphs from [rete_open()], or of anything
#'   [rete_open()] takes (a path, an `http(s)://` URL, a raw vector). All of
#'   them are open for the whole call.
#' @param route Skip a source whose predicates cannot match the query's.
#' @param disjoint `TRUE` if no triple is stored in two sources.
#' @param limits `NULL`, or a named list with any of `max_rows_held`,
#'   `max_fetch_bytes`, `timeout` (seconds) and `max_result_rows`. They bound
#'   the federation as a whole; a limit run past is an error and returns nothing
#'   in part. The bytes of opening a source count only when `rete_federate()`
#'   opens it, not for a graph you pass already open.
#' @return A `rete_federation`: a list with `result`, the merged answer as
#'   [rete_query()] returns it (a `data.frame`, or a logical for ASK), and
#'   `sources`, a `data.frame` with one row per source: `name`, `pruned`,
#'   `contributed` and `routing_error` (`NA` unless routing could not read the
#'   source's predicates).
#' @examples
#' \dontrun{
#' fed <- rete_federate(
#'   list("cites-2021.rete", "cites-2024.rete"),
#'   "SELECT ?citing WHERE { ?citing <http://purl.org/spar/cito/cites> ?x } LIMIT 5"
#' )
#' fed$result
#' fed$sources
#' }
#' @export
rete_federate <- function(sources, query, route = TRUE, disjoint = FALSE,
                          union_default_graph = FALSE, limits = NULL) {
  stopifnot(is.list(sources), length(sources) > 0L, is.character(query), length(query) == 1L)
  unknown <- setdiff(names(limits), c("max_rows_held", "max_fetch_bytes", "timeout", "max_result_rows"))
  if (length(unknown) > 0L) {
    stop("unknown limits: ", paste(unknown, collapse = ", "),
      "; known: max_rows_held, max_fetch_bytes, timeout, max_result_rows",
      call. = FALSE
    )
  }
  graphs <- lapply(sources, function(s) if (inherits(s, "rete_graph")) s else rete_open(s))
  limit <- function(name) {
    value <- limits[[name]]
    if (is.null(value)) -1 else as.numeric(value)
  }
  env <- jsonlite::fromJSON(
    federate_graphs(
      lapply(graphs, function(g) g$ptr),
      vapply(graphs, function(g) g$source, character(1)),
      query, isTRUE(route), isTRUE(disjoint), isTRUE(union_default_graph),
      limit("max_rows_held"), limit("max_fetch_bytes"), limit("timeout"), limit("max_result_rows")
    ),
    simplifyVector = FALSE
  )
  report <- env$federation$sources
  structure(
    list(
      result = switch(env$kind,
        ask = env$boolean,
        select = select_to_df(env),
        construct = construct_to_df(env),
        stop("unexpected result kind: ", env$kind)
      ),
      sources = data.frame(
        name = vapply(report, function(s) s$name, character(1)),
        pruned = vapply(report, function(s) isTRUE(s$pruned), logical(1)),
        contributed = vapply(report, function(s) as.integer(s$contributed), integer(1)),
        routing_error = vapply(report, function(s) if (is.null(s$routingError)) NA_character_ else s$routingError, character(1)),
        stringsAsFactors = FALSE
      )
    ),
    class = "rete_federation"
  )
}

#' @export
print.rete_federation <- function(x, ...) {
  queried <- sum(!x$sources$pruned)
  cat(sprintf(
    "<rete federation> %d source(s): %d queried, %d pruned\n",
    nrow(x$sources), queried, nrow(x$sources) - queried
  ))
  print(x$sources[, c("name", "pruned", "contributed")], row.names = FALSE)
  cat("\n")
  print(x$result)
  invisible(x)
}
