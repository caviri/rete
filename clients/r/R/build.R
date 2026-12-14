#' Build a .rete file image from RDF text
#'
#' Assembles a complete, immutable `.rete` file — dictionary, triple indexes,
#' pyramid, and optionally an embedded Dataset Card — from RDF text. Handy
#' for tests and small graphs; for large datasets use the `rete build` CLI,
#' which streams and compresses.
#'
#' @param text RDF text: N-Triples (`"nt"`), N-Quads (`"nq"` — named graphs
#'   become a dataset), Turtle (`"ttl"`), TriG (`"trig"`), RDF/XML
#'   (`"rdfxml"`), JSON-LD (`"jsonld"`, inline contexts only), or YAML-LD
#'   (`"yamlld"`). Jelly (`"jelly"`), a binary format, takes the file's bytes
#'   as a raw vector instead: `readBin(path, "raw", file.size(path))`.
#' @param format The RDF serialization of `text`.
#' @param card Optional Dataset Card as a named list (curated fields such as
#'   `title`, `description`, `license`, `created`, `example_queries`; counts
#'   are stamped automatically). Read it back with [rete_card()].
#' @param pyramid Community pyramid algorithm: `"louvain"` (topological,
#'   default), `"types"` (one community per `rdf:type` class), or `"none"`.
#' @param text_index If `TRUE`, add the opt-in full-text word index that
#'   powers [rete_text_search()].
#' @param derive_card If `TRUE`, also compute the card's **auto-derived
#'   profile** — predicate and class histograms, vocabularies, datatypes,
#'   languages, the class-link quotient, top hubs, the affordance signals and
#'   the tiered starter-query library — exactly as `rete build --card` does.
#'   `FALSE` (the default) writes the curated fields only, so an existing call
#'   keeps producing the bytes it always produced; derivation walks the graph
#'   twice more, which is a cost to opt into. Turning it on also holds the
#'   curated half to the CLI's write-time rules (reserved top level, `theme`
#'   must be a controlled-vocabulary IRI, the `extra` bag is bounded).
#' @param quoted_triple_syntax What Turtle/TriG `<< s p o >>` means, with the
#'   values and default of `rete build --quoted-triple-syntax`: `"rdf12"`
#'   (the default) reads RDF 1.2 — `<<( s p o )>>` is a triple term,
#'   `<< s p o >>` a reifier, `{| … |}` an annotation; `"rdf-star"` reads
#'   `<< s p o >>` as a quoted triple, which is what releases before 0.8 did by
#'   default. The same bytes are two different graphs under the two, so it is
#'   chosen, not detected. N-Triples, N-Quads and RDF/XML ignore it. RDF 1.2
#'   Turtle read as `"rdf-star"` is an error that names `"rdf12"`.
#' @param blobs Store files inside the `.rete`, as `rete build --blobs[=MIN]`
#'   does. `TRUE` moves every `xsd:base64Binary` literal of at least 16 KiB
#'   (decoded) out of the dictionary into a blob section; a whole number sets
#'   that minimum in bytes (at least 1). Queries return the same literals, and
#'   `fn:blobSize`, `fn:blobType` and `fn:blobRef` describe the stored file.
#'   `FALSE` or `NULL` (the default) writes no blob section. Readers before
#'   0.8.1 refuse a file that has one.
#' @param seal_key Seal every `xsd:base64Binary` object under this key, as
#'   `rete build --seal-key`: 64 hex characters, or a raw vector of 32 bytes.
#'   Each such literal, whatever its size, is encrypted into the blob section and
#'   the graph keeps a `rete:sealed` reference. Read it back with
#'   `rete_open(file, keys = key)`. A value that cannot be sealed (not canonical
#'   base64, or inside a quoted triple) stops the build with an error that
#'   counts them and names the first subject. `NULL` (the default) seals
#'   nothing.
#' @return A raw vector holding the file image — pass it to [rete_open()] or
#'   write it with `writeBin()`.
#' @examples
#' nt <- '<urn:a> <urn:knows> <urn:b> .'
#' g <- rete_open(rete_build(nt, card = list(title = "Tiny demo")))
#' rete_query(g, "SELECT ?o WHERE { <urn:a> <urn:knows> ?o }")
#' @export
rete_build <- function(text, format = "nt", card = NULL,
                       pyramid = c("louvain", "types", "none"),
                       text_index = FALSE, derive_card = FALSE,
                       quoted_triple_syntax = c("rdf12", "rdf-star"),
                       blobs = FALSE, seal_key = NULL) {
  seal_key <- as_seal_keys(seal_key)
  if (length(seal_key) > 1L) stop("`seal_key` is one key")
  pyramid <- match.arg(pyramid)
  quoted_triple_syntax <- match.arg(quoted_triple_syntax)
  card_json <- if (is.null(card)) {
    ""
  } else {
    if (!is.list(card)) stop("`card` must be a named list")
    as.character(jsonlite::toJSON(card, auto_unbox = TRUE))
  }
  blobs_min <- if (is.null(blobs) || identical(blobs, FALSE)) {
    0
  } else if (identical(blobs, TRUE)) {
    16384
  } else if (is.numeric(blobs) && length(blobs) == 1L && is.finite(blobs) &&
             blobs >= 1 && blobs == trunc(blobs)) {
    as.numeric(blobs)
  } else {
    stop("`blobs` must be TRUE, FALSE or a whole number of bytes, at least 1")
  }
  build_dataset(text, format, card_json, pyramid, isTRUE(text_index),
                isTRUE(derive_card), quoted_triple_syntax, blobs_min,
                if (length(seal_key)) seal_key else "")
}
