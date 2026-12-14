# Sealed values: rete_build(seal_key = ) is `rete build --seal-key`, and
# rete_open(keys = ) reads them back, per graph.

KEY <- "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
OTHER <- "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100"
XSD_B64 <- "<http://www.w3.org/2001/XMLSchema#base64Binary>"

seal_b64 <- function(n, seed) {
  set.seed(seed)
  gsub("[\r\n]", "", jsonlite::base64_enc(as.raw(sample(0:255, n, replace = TRUE))))
}

SEAL_BIG <- seal_b64(20000, 11)
SEAL_SMALL <- seal_b64(300, 12)
SEAL_NT <- paste0(
  '<http://ex/big> <http://ex/data> "', SEAL_BIG, '"^^', XSD_B64, " .\n",
  '<http://ex/small> <http://ex/data> "', SEAL_SMALL, '"^^', XSD_B64, " .\n",
  '<http://ex/small> <http://ex/name> "Small" .\n'
)
SEAL_Q <- "SELECT ?s ?d WHERE { ?s <http://ex/data> ?d } ORDER BY ?s"

test_that("a sealed build keeps no plaintext and opens with the key", {
  sealed <- rete_build(SEAL_NT, seal_key = KEY)
  expect_length(grepRaw(charToRaw(substr(SEAL_SMALL, 1, 40)), sealed, fixed = TRUE), 0L)
  want <- rete_query(rete_open(rete_build(SEAL_NT)), SEAL_Q)
  expect_identical(want$d, c(SEAL_BIG, SEAL_SMALL))
  got <- rete_query(rete_open(sealed, keys = KEY), SEAL_Q)
  expect_identical(got$d, want$d)
  # 32 raw bytes are a key too, and so is a key file's text with its newline
  raw_key <- as.raw(strtoi(substring(KEY, seq(1, 63, 2), seq(2, 64, 2)), 16L))
  expect_identical(rete_query(rete_open(sealed, keys = raw_key), SEAL_Q)$d, want$d)
  expect_identical(rete_query(rete_open(sealed, keys = paste0(KEY, "\n")), SEAL_Q)$d, want$d)
  expect_identical(rete_query(rete_open(rete_build(SEAL_NT, seal_key = raw_key), keys = KEY), SEAL_Q)$d, want$d)
})

test_that("without the key the values stay sealed", {
  sealed <- rete_build(SEAL_NT, seal_key = KEY)
  rows <- rete_query(rete_open(sealed), SEAL_Q)
  expect_equal(nrow(rows), 2L)
  expect_false(any(rows$d %in% c(SEAL_BIG, SEAL_SMALL)))
  q <- paste(
    "PREFIX fn: <https://w3id.org/rete/fn#>",
    "SELECT ?s (fn:isSealed(?d) AS ?x) (fn:blobSize(?d) AS ?n)",
    "WHERE { ?s <http://ex/data> ?d } ORDER BY ?s"
  )
  for (keys in list(NULL, KEY)) {
    got <- rete_query(rete_open(sealed, keys = keys), q)
    expect_true(all(got$x))
    expect_equal(got$n, c(20000L, 300L))
  }
})

test_that("keys belong to the graph, and a wrong or malformed key is named", {
  a <- rete_build(SEAL_NT, seal_key = KEY)
  b <- rete_build(SEAL_NT, seal_key = OTHER)
  ga <- rete_open(a, keys = KEY)
  gb <- rete_open(b, keys = OTHER)
  expect_identical(rete_query(ga, SEAL_Q)$d, c(SEAL_BIG, SEAL_SMALL))
  expect_identical(rete_query(gb, SEAL_Q)$d, c(SEAL_BIG, SEAL_SMALL))
  expect_error(rete_open(b, keys = KEY), "matches no slot")
  expect_error(rete_open(a, keys = "nonsense"), "64 hex")
  expect_error(rete_open(a, keys = as.raw(1:5)), "64 hex")
  expect_error(rete_build(SEAL_NT, seal_key = "nonsense"), "64 hex")
})

test_that("a sealed file opens from a path, and a damaged item fails by name", {
  sealed <- rete_build(SEAL_NT, seal_key = KEY)
  path <- tempfile(fileext = ".rete")
  on.exit(unlink(path))
  writeBin(sealed, path)
  expect_identical(rete_query(rete_open(path, keys = KEY), SEAL_Q)$d, c(SEAL_BIG, SEAL_SMALL))

  ref <- rete_query(rete_open(sealed, keys = KEY), paste(
    "PREFIX fn: <https://w3id.org/rete/fn#>",
    "SELECT ?r WHERE { <http://ex/big> <http://ex/data> ?d . BIND(fn:blobRef(?d) AS ?r) }"
  ))$r
  off <- as.integer(sub("^.*off=([0-9]+).*$", "\\1", ref))
  bad <- sealed
  bad[off + 101L] <- as.raw(bitwXor(as.integer(bad[off + 101L]), 1L))
  expect_error(rete_query(rete_open(bad, keys = KEY), SEAL_Q), "sealed item at slot 0 offset")
  expect_equal(nrow(rete_query(rete_open(bad), SEAL_Q)), 2L)
})

test_that("a value that cannot be sealed stops the build", {
  nt <- paste0(
    '<http://ex/ok> <http://ex/p> "ZmluZQ=="^^', XSD_B64, " .\n",
    '<http://ex/first> <http://ex/p> "QR=="^^', XSD_B64, " .\n"
  )
  expect_error(
    rete_build(nt, seal_key = KEY),
    "1 xsd:base64Binary literal\\(s\\) cannot be sealed.*first"
  )
  expect_s3_class(rete_open(rete_build(nt)), "rete_graph")
})
