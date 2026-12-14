# Encrypted files: rete_open(identity = , passphrase = ) reads a .rete.age (an
# age v1 file around a .rete), local and in memory, with the same answers as
# the plain file. The fixtures are made by the real `age` and live with the
# Rust tests; the identity is a TEST key.

AGE_DIR <- normalizePath(
  file.path("..", "..", "..", "..", "crates", "rete-core", "tests", "fixtures", "age"),
  mustWork = FALSE
)
AGE_PASS <- "rete-test-passphrase"
skip_if_no_age <- function() {
  skip_if_not(file.exists(file.path(AGE_DIR, "test-identity.txt")), "age fixtures not in this checkout")
}
age_file <- function(name) {
  p <- file.path(AGE_DIR, name)
  readBin(p, "raw", file.size(p))
}
age_identity <- function() paste(readLines(file.path(AGE_DIR, "test-identity.txt")), collapse = "\n")

AGE_QUERIES <- c(
  "SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }",
  "SELECT ?o WHERE { <http://example.org/item/17> <http://example.org/size> ?o }",
  paste0(
    "SELECT ?s WHERE { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?l . ",
    'FILTER(CONTAINS(?l, "river")) } ORDER BY ?s LIMIT 20'
  )
)
age_answers <- function(g) lapply(AGE_QUERIES, function(q) rete_query(g, q))

test_that("an identity opens an age image, a path and a passphrase file", {
  skip_if_no_age()
  want <- age_answers(rete_open(age_file("age-test.plain.bin")))
  expect_equal(want[[1]]$n, 7800L)
  x25519 <- age_file("age-test.x25519.rete.age")
  expect_identical(age_answers(rete_open(x25519, identity = age_identity())), want)
  line <- grep("^AGE-SECRET-KEY-1", readLines(file.path(AGE_DIR, "test-identity.txt")), value = TRUE)
  expect_identical(age_answers(rete_open(x25519, identity = line)), want)
  expect_identical(age_answers(rete_open(x25519, identity = c(line, line))), want)

  path <- file.path(AGE_DIR, "age-test.x25519.rete.age")
  g <- rete_open(path, identity = age_identity())
  expect_identical(age_answers(g), want)
  # read by range: the counters see the ciphertext
  expect_gt(rete_stats(g)$bytes, 0)

  scrypt <- file.path(AGE_DIR, "age-test.scrypt.rete.age")
  expect_identical(age_answers(rete_open(scrypt, passphrase = AGE_PASS)), want)
  expect_identical(age_answers(rete_open(age_file("age-test.scrypt.rete.age"), passphrase = AGE_PASS)), want)
})

test_that("without the key it fails and says why", {
  skip_if_no_age()
  x25519 <- age_file("age-test.x25519.rete.age")
  scrypt <- age_file("age-test.scrypt.rete.age")
  expect_error(rete_open(x25519), "age-encrypted.*identity")
  expect_error(rete_open(file.path(AGE_DIR, "age-test.x25519.rete.age")), "age-encrypted.*identity")
  expect_error(rete_open(scrypt, identity = age_identity()), "passphrase")
  expect_error(rete_open(scrypt, passphrase = "wrong"), "no identity or passphrase given opens")
  other <- "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ"
  expect_error(rete_open(x25519, identity = other))
  expect_error(rete_open(x25519, identity = 1), "AGE-SECRET-KEY-1")
  expect_error(rete_open(x25519, passphrase = c("a", "b")), "single string")
})

test_that("a damaged or truncated file fails by name", {
  skip_if_no_age()
  x25519 <- age_file("age-test.x25519.rete.age")
  start <- grepRaw(charToRaw("\n--- "), x25519, fixed = TRUE)
  bad <- x25519
  i <- start + 5 + 10 # one-based: the same byte the other clients flip
  bad[i] <- if (bad[i] == charToRaw("A")) charToRaw("B") else charToRaw("A")
  expect_error(rete_open(bad, identity = age_identity()), "MAC")
  bad <- x25519
  n <- length(bad)
  bad[n - 4L] <- as.raw(bitwXor(as.integer(bad[n - 4L]), 1L))
  expect_error(rete_open(bad, identity = age_identity()), "chunk")
  expect_error(rete_open(x25519[seq_len(n - 100L)], identity = age_identity()))
})

test_that("an armored file is refused with the reason", {
  skip_if_no_age()
  p <- tempfile(fileext = ".age")
  on.exit(unlink(p))
  writeLines(c("-----BEGIN AGE ENCRYPTED FILE-----", "YWdl", "-----END AGE ENCRYPTED FILE-----"), p)
  expect_error(rete_open(p), "armored")
})

test_that("a plain file ignores an identity", {
  skip_if_no_age()
  plain <- age_file("age-test.plain.bin")
  expect_identical(age_answers(rete_open(plain, identity = age_identity())), age_answers(rete_open(plain)))
})
