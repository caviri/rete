EX <- "http://ex.org/"
A <- paste0("<", EX, "a1> <", EX, "name> \"Ann\" .\n<", EX, "shared> <", EX, "name> \"Both\" .\n")
B <- paste0(
  "<", EX, "b1> <", EX, "name> \"Bea\" .\n<", EX, "shared> <", EX, "name> \"Both\" .\n",
  "<", EX, "b1> <", EX, "age> \"7\" .\n"
)
C <- paste0("<", EX, "c1> <", EX, "other> \"x\" .\n")
Q <- paste0("SELECT ?n WHERE { ?s <", EX, "name> ?n }")

graphs <- function(...) lapply(list(...), function(nt) rete_open(rete_build(nt)))

test_that("SELECT unions the sources and a shared row counts once", {
  fed <- rete_federate(graphs(A, B), Q)
  expect_s3_class(fed, "rete_federation")
  expect_equal(sort(fed$result$n), c("Ann", "Bea", "Both"))
  expect_equal(fed$sources$contributed, c(2L, 1L))
  expect_false(any(fed$sources$pruned))
  expect_true(all(is.na(fed$sources$routing_error)))
})

test_that("routing prunes a source with no matching predicate", {
  g <- graphs(A, B, C)
  fed <- rete_federate(g, Q)
  expect_equal(fed$sources$pruned, c(FALSE, FALSE, TRUE))
  expect_equal(fed$sources$contributed[3], 0L)
  off <- rete_federate(g, Q, route = FALSE)
  expect_false(any(off$sources$pruned))
  expect_equal(sort(off$result$n), sort(fed$result$n))
})

test_that("ASK is OR, and a fully pruned query keeps its form", {
  g <- graphs(A, B, C)
  ask <- paste0("ASK { ?s <", EX, "age> \"7\" }")
  expect_true(rete_federate(g, ask)$result)
  expect_false(rete_federate(g[1], ask)$result)
  none <- rete_federate(g[1:2], paste0("ASK { ?s <", EX, "nothing> ?o }"))
  expect_false(none$result)
  expect_true(all(none$sources$pruned))
})

test_that("ORDER BY and LIMIT apply to the merged rows", {
  fed <- rete_federate(graphs(A, B), paste(Q, "ORDER BY ?n LIMIT 2"))
  expect_equal(fed$result$n, c("Ann", "Bea"))
})

test_that("COUNT needs disjoint, AVG is refused", {
  g <- graphs(A, B)
  count <- paste0("SELECT (COUNT(*) AS ?c) WHERE { ?s <", EX, "name> ?n }")
  expect_error(rete_federate(g, count), "disjoint")
  expect_equal(rete_federate(g, count, disjoint = TRUE)$result$c, 4L)

  avg <- paste0("SELECT (AVG(?a) AS ?m) WHERE { ?s <", EX, "age> ?a }")
  # With routing on, one source is left and it answers the query itself.
  expect_no_error(rete_federate(g, avg))
  expect_error(rete_federate(g, avg, route = FALSE), "AVG")
})

test_that("a limit is run past, or not", {
  g <- graphs(A, B)
  expect_error(rete_federate(g, Q, limits = list(max_result_rows = 1)), "budget")
  expect_equal(nrow(rete_federate(g, Q, limits = list(max_result_rows = 10))$result), 3L)
  expect_error(rete_federate(g, Q, limits = list(max_rows = 1)), "unknown limits")
})

test_that("sources may be paths, and a bad query is an error", {
  paths <- vapply(list(A, B), function(nt) {
    p <- tempfile(fileext = ".rete")
    writeBin(rete_build(nt), p)
    p
  }, character(1))
  on.exit(unlink(paths))
  fed <- rete_federate(as.list(paths), Q)
  expect_equal(sort(fed$result$n), c("Ann", "Bea", "Both"))
  expect_equal(fed$sources$name, paths)
  expect_error(rete_federate(graphs(A, B), "SELEKT nothing"))
  expect_error(rete_federate(list(1, 2), Q), "path")
})

test_that("a federation prints", {
  expect_output(print(rete_federate(graphs(A, B), Q)), "2 source\\(s\\): 2 queried, 0 pruned")
})
