# Stored files: rete_build(blobs = ) is `rete build --blobs[=MIN]`. One large
# and one small xsd:base64Binary literal, built with and without the section.

b64 <- function(n, seed) {
  set.seed(seed)
  gsub("[\r\n]", "", jsonlite::base64_enc(as.raw(sample(0:255, n, replace = TRUE))))
}


BIG <- 20000
SMALL <- 100
big_b64 <- b64(BIG, 1)
small_b64 <- b64(SMALL, 2)
XSD <- "<http://www.w3.org/2001/XMLSchema#base64Binary>"
NT_BLOBS <- paste0(
  '<http://example.test/big> <http://example.test/data> "', big_b64, '"^^', XSD, " .\n",
  '<http://example.test/small> <http://example.test/data> "', small_b64, '"^^', XSD, " .\n"
)
BIG_ANSWER <- "SELECT ?d WHERE { <http://example.test/big> <http://example.test/data> ?d }"
SIZES <- paste(
  "PREFIX fn: <https://w3id.org/rete/fn#>",
  "SELECT ?s (fn:blobSize(?d) AS ?n) WHERE { ?s <http://example.test/data> ?d }",
  sep = "\n"
)

REF <- paste(
  "PREFIX fn: <https://w3id.org/rete/fn#>",
  "SELECT ?r WHERE { <http://example.test/big> <http://example.test/data> ?d .",
  "BIND(fn:blobRef(?d) AS ?r) }"
)
ref_of <- function(bytes) rete_query(rete_open(bytes), REF)$r[1]

test_that("a stored file is the same literal, stored once, raw", {
  plain <- rete_build(NT_BLOBS)
  stored <- rete_build(NT_BLOBS, blobs = TRUE)
  # The R build compresses its sections, and base64 of random bytes compresses
  # to the size of the bytes: the stored file is no bigger, not smaller. What
  # the section buys is a byte range to read the file by (fn:blobRef).
  expect_lt(length(stored), length(plain) * 1.01)
  expect_match(ref_of(stored), "off=", fixed = TRUE)
  expect_true(is.na(ref_of(plain)))
  inline <- rete_query(rete_open(plain), BIG_ANSWER)
  expect_true(grepl(big_b64, inline$d[1], fixed = TRUE))
  expect_identical(rete_query(rete_open(stored), BIG_ANSWER), inline)
})

test_that("fn:blobSize is the decoded size on a blobs build", {
  got <- rete_query(rete_open(rete_build(NT_BLOBS, blobs = TRUE)), SIZES)
  n <- setNames(as.numeric(gsub('^"?([0-9]+).*$', "\\1", got$n)), basename(got$s))
  expect_equal(n[["big"]], BIG)
  expect_equal(n[["small"]], SMALL)
})

test_that("an explicit minimum decides what is stored", {
  plain <- rete_build(NT_BLOBS)
  # The large literal is under 64 KiB, so nothing is stored. Only the build
  # record, which keeps the threshold, differs.
  high <- rete_build(NT_BLOBS, blobs = 65536)
  expect_lt(abs(length(high) - length(plain)), 100)
  expect_true(is.na(ref_of(high)))
  expect_identical(rete_build(NT_BLOBS, blobs = FALSE), plain)
  expect_identical(rete_build(NT_BLOBS, blobs = NULL), plain)
  low <- rete_build(NT_BLOBS, blobs = 50)
  expect_match(ref_of(low), "off=", fixed = TRUE)
  expect_lt(length(low), length(plain) * 1.01)
  expect_identical(
    rete_query(rete_open(low), BIG_ANSWER),
    rete_query(rete_open(plain), BIG_ANSWER)
  )
})

test_that("blobs works with a card and the derived card", {
  g <- rete_open(rete_build(NT_BLOBS, card = list(title = "t"), derive_card = TRUE, blobs = TRUE))
  expect_equal(rete_info(g)$quads, 2)
})

test_that("bad blobs values are refused", {
  for (bad in list(0, -1, 1.5, NA, NA_real_, Inf, "big", c(1, 2), list(1))) {
    expect_error(rete_build(NT_BLOBS, blobs = bad), "blobs")
  }
})
