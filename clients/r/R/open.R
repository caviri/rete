#' Open a .rete graph
#'
#' Opens a `.rete` file for SPARQL querying: a local path, an `http(s)://`
#' URL, or a raw vector holding a complete file image. Local and remote opens
#' are lazy — remote files are read over HTTP range requests, fetching only
#' the byte ranges each query touches (the host must honor `Range`).
#'
#' A file with sealed values (`rete build --seal-key`) needs its seal key to read
#' them back; an age-encrypted file (`.rete.age`) needs an age identity or a
#' passphrase to open at all. Both belong to the graph this call returns, so two
#' graphs with different keys work in one session.
#'
#' @param source A file path, an `http(s)://` URL, or a raw vector.
#' @param keys Seal keys of a sealed file: a character vector of 64 hex
#'   characters each (a key file read with `readLines()` works), or a raw
#'   vector of 32 bytes for one key. With the key a sealed value reads back as
#'   the original `xsd:base64Binary` literal; without it, as a `rete:sealed`
#'   term. A key that fits no slot of the file is an error at open, naming its
#'   id, and a sealed item that does not open makes the query that reads it
#'   fail, naming the item.
#' @param identity An age identity, `AGE-SECRET-KEY-1...`, or a character
#'   vector of them. The text of an identity file works too:
#'   `paste(readLines("key.txt"), collapse = "\\n")`. A remote or local age file
#'   is read by range, as a plain one: only the 64 KiB chunks a query touches are
#'   fetched and decrypted.
#' @param passphrase The passphrase of a file encrypted to a passphrase.
#'   Without `identity` or `passphrase` an age file is an error that says why (no
#'   identity, a wrong one, a damaged chunk). A sealed file inside an age file
#'   needs both `identity` or `passphrase`, and `keys`.
#' @return A `rete_graph` object.
#' @examples
#' \dontrun{
#' g <- rete_open("https://data.graphplaza.com/boe/boe-2026-07-07.rete")
#' rete_query(g, "SELECT ?s ?p ?o WHERE { ?s ?p ?o } LIMIT 5")
#'
#' # sealed values, and an encrypted file
#' g <- rete_open("sealed.rete", keys = readLines("seal.key"))
#' g <- rete_open("graph.rete.age", identity = paste(readLines("age.txt"), collapse = "\\n"))
#' }
#' @export
rete_open <- function(source, keys = NULL, identity = NULL, passphrase = NULL) {
  keys <- as_seal_keys(keys)
  identity <- as_identities(identity)
  passphrase <- as_passphrase(passphrase)
  if (is.raw(source)) {
    ptr <- RGraph$from_bytes(source, keys, identity, passphrase)
    label <- "<raw>"
  } else if (is.character(source) && length(source) == 1L) {
    if (grepl("^https?://", source)) {
      ptr <- RGraph$from_url(source, keys, identity, passphrase)
      label <- source
    } else {
      ptr <- RGraph$from_path(path.expand(source), keys, identity, passphrase)
      label <- source
    }
  } else {
    stop("`source` must be a single path, an http(s) URL, or a raw vector")
  }
  structure(list(ptr = ptr, source = label), class = "rete_graph")
}

# Seal keys as the engine takes them: a character vector of 64 hex characters.
as_seal_keys <- function(keys) {
  if (is.null(keys)) return(character(0))
  if (is.raw(keys)) {
    if (length(keys) != 32L) stop("a seal key is 64 hex characters or 32 bytes")
    return(paste(as.character(keys), collapse = ""))
  }
  if (!is.character(keys) || anyNA(keys)) {
    stop("`keys` is a character vector of seal keys (64 hex characters each)")
  }
  trimws(keys)
}

# Age identities: a character vector of AGE-SECRET-KEY-1... lines or file text.
as_identities <- function(identity) {
  if (is.null(identity)) return(character(0))
  if (!is.character(identity) || anyNA(identity)) {
    stop("`identity` is an AGE-SECRET-KEY-1... string (or a character vector of them)")
  }
  identity
}

as_passphrase <- function(passphrase) {
  if (is.null(passphrase)) return("")
  if (!is.character(passphrase) || length(passphrase) != 1L || is.na(passphrase)) {
    stop("`passphrase` is a single string")
  }
  passphrase
}

#' @export
print.rete_graph <- function(x, ...) {
  info <- jsonlite::fromJSON(x$ptr$info())
  cat(sprintf(
    "<rete graph> %s\n  %s quads, %s terms, %s pyramid level(s), %s named graph(s)\n",
    x$source,
    format(info$quads, big.mark = ","), format(info$terms, big.mark = ","),
    info$pyramidLevels, info$namedGraphs
  ))
  invisible(x)
}

#' Graph size and header counts
#'
#' @param graph A `rete_graph`.
#' @return A list with `quads`, `terms`, `pyramidLevels`, and `namedGraphs`.
#' @export
rete_info <- function(graph) {
  stopifnot(inherits(graph, "rete_graph"))
  jsonlite::fromJSON(graph$ptr$info())
}

#' Physical fetch counters
#'
#' Cumulative bytes and range requests actually fetched since the graph was
#' opened — the number that shows how lazy a remote query really is.
#'
#' @param graph A `rete_graph`.
#' @return A list with `fileLength`, `bytes`, and `requests`.
#' @export
rete_stats <- function(graph) {
  stopifnot(inherits(graph, "rete_graph"))
  jsonlite::fromJSON(graph$ptr$stats())
}

#' Content hash
#'
#' @param graph A `rete_graph`.
#' @return The file's blake3-16 content hash as a hex string.
#' @export
rete_content_hash <- function(graph) {
  stopifnot(inherits(graph, "rete_graph"))
  graph$ptr$content_hash()
}
