//! Ingestion: parse RDF text (N-Triples / N-Quads / Turtle) and assemble a
//! complete `.rete` file image. Shared by the CLI's `build`/`validate` commands
//! and the wasm bindings (the playground's in-browser builder).
//!
//! The N-Triples/N-Quads reader is line-based and keeps terms as their exact
//! canonical token strings (`<iri>`, `_:bnode`, `"lit"`, `"lit"^^<dt>`,
//! `"lit"@lang`) so they double as dictionary keys and so a `query` can match
//! by the same string. This is not a full RDF 1.1 parser — it covers the
//! canonical N-Triples surface (and is deliberately tolerant of IRIs a strict
//! parser would reject), enough for v0 ingestion. Turtle goes through `oxttl`.
//!
//! That tolerance is *measured*, not silent: pass an [`IriAudit`] to any of the
//! `*_audited` entry points and the parse counts every IRI outside the
//! N-Triples `IRIREF` grammar / RFC 3987 (see [`crate::iri`]) — or, with
//! `strict`, refuses the input on the first one. `rete build` always audits.
//!
//! Assembly degrades with the build features: without the `compression`
//! feature (e.g. on wasm) sections are written with the `NONE` codec — larger
//! files, byte-compatible readers.

use crate::{Dictionary, DictionaryBuilder, GraphIndexBuilder, PyramidAlgo, DEFAULT_TILE_BUDGET};

mod jelly;
mod jsonld;
mod reifier_scan;

pub use reifier_scan::{reifier_notice, ReifierScan, RDF12_REIFIER_NOTICE};

pub use jsonld::{ContextLoader, JsonLdOptions};

/// A parsed triple as three canonical term tokens.
pub type RawTriple = (String, String, String);

/// A parsed quad: the triple plus an optional graph term (`None` = default graph).
pub type RawQuad = (String, String, String, Option<String>);

/// Which **surface** a `<< … >>` in Turtle/TriG input is read as — the input
/// half of `rete export --quoted-triple-syntax`, same vocabulary, same two
/// values. The default is [`Rdf12`](Self::Rdf12).
///
/// The two standards give one piece of syntax two meanings, and the bytes alone
/// cannot tell them apart:
///
/// | written            | under [`Rdf12`](Self::Rdf12)          | under [`RdfStar`](Self::RdfStar) |
/// |--------------------|---------------------------------------|----------------------------------|
/// | `<< s p o >>`      | a **reifier**: `_:r rdf:reifies <<( s p o )>>`, plus a blank node standing where it was | a **quoted triple**, one term |
/// | `<<( s p o )>>`    | a **triple term**, object position only | a syntax error                 |
/// | `{\| … \|}`         | an annotation on the statement before it | a syntax error                 |
///
/// One file, two readings, two different graphs — see the round-trip matrix in
/// `crates/rete-cli/tests/quoted_triple_surfaces.rs`.
///
/// Reading an RDF-star file as RDF 1.2 succeeds with a different graph, so the
/// default is not silent about it: an input that uses `<< s p o >>` and carries
/// no `VERSION` directive is reported by [`reifier_notice`] (or, while
/// streaming, [`IriAudit::scan_reifier`]), and the caller — the CLI, the
/// clients — says so unless the surface was named explicitly.
///
/// **N-Triples and N-Quads ignore this entirely.** Their reader is rete's own
/// (`take_term`), it has accepted both `<< s p o >>` and `<<( s p o )>>` since
/// #262, and RDF 1.2 N-Triples has no reifier syntax for `<< … >>` to be — so
/// there is no ambiguity to resolve and nothing to choose. The same goes for
/// RDF/XML.
///
/// Whichever surface reads the file, what gets **stored** is the same canonical
/// token `<<s p o>>`. rete's term model is a superset of both: a triple term is
/// a term, and RDF 1.2 reification is ordinary RDF — a blank node, a predicate
/// and a term — which rete already stored before this flag existed.
///
/// A build without the `rdf12-turtle` feature has no RDF 1.2 Turtle parser: it
/// reads plain Turtle/TriG under this surface and refuses `<<`, `{|` and the
/// rest by name, rather than read them as RDF-star.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, Hash)]
pub enum QuotedTripleSurface {
    /// `<<( s p o )>>` is a **triple term** and `<< s p o >>` is a **reifier**
    /// (RDF 1.2), with `{| … |}` annotations read too. The default.
    #[default]
    Rdf12,
    /// `<< s p o >>` is a **quoted triple** (RDF-star), in subject or object
    /// position — rete's own storage token, and what every release before 0.8
    /// read by default.
    RdfStar,
}

impl QuotedTripleSurface {
    /// Parse the `--quoted-triple-syntax` value, `None` for anything else.
    /// Shared by `rete build`, `rete validate` and `rete export` so the flag
    /// cannot come to mean two things in two directions.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            crate::card_derive::QUOTED_TRIPLE_SURFACE_RDF12 => Some(Self::Rdf12),
            crate::card_derive::QUOTED_TRIPLE_SURFACE_RDF_STAR => Some(Self::RdfStar),
            _ => None,
        }
    }

    /// The flag spelling of this surface — the inverse of [`Self::parse`].
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Rdf12 => crate::card_derive::QUOTED_TRIPLE_SURFACE_RDF12,
            Self::RdfStar => crate::card_derive::QUOTED_TRIPLE_SURFACE_RDF_STAR,
        }
    }
}

/// The one-line hint appended to a Turtle/TriG parse error when the input looks
/// like RDF 1.2 and was read as RDF-star (the explicit opt-out).
pub const RDF12_SURFACE_HINT: &str = "\nhint: this input contains `<<(`, the RDF 1.2 triple-term \
     syntax, which `--quoted-triple-syntax rdf-star` does not read. Leave the flag off (rdf12 \
     is the default) to read it.";

/// Does `text` look like it carries RDF 1.2 triple terms? A deliberately dumb
/// substring test: `<<(` cannot begin anything else in Turtle, and this is only
/// ever consulted to *explain a parse that already failed*, never to decide how
/// to read a file. A `<<(` inside a string literal would make it a false
/// positive on some other error's hint, which costs one confusing sentence and
/// nothing else.
fn looks_like_rdf12(text: &str) -> bool {
    text.contains("<<(")
}

/// Why an ingest failed. Parser errors from `oxttl`/`oxrdfxml` and I/O errors
/// are flattened to their `Display` string rather than wrapped: the variants
/// then carry no foreign types, which keeps the error usable from the wasm
/// bindings and stable across upstream parser upgrades.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum IngestError {
    /// A malformed N-Triples/N-Quads line: its 1-based line number and a short
    /// reason (`"bad subject"`, `"missing trailing '.'"`, …).
    #[error("line {0}: {1}")]
    Line(usize, &'static str),
    /// The Turtle parser rejected the input.
    #[error("turtle: {0}")]
    Turtle(String),
    /// The TriG parser rejected the input.
    #[error("trig: {0}")]
    TriG(String),
    /// The RDF/XML parser rejected the input.
    #[error("rdf/xml: {0}")]
    RdfXml(String),
    /// The requested format is not one this crate can parse.
    #[error(
        "unknown input format: {0} (expected nt, nq, ttl, trig, rdf/xml, jelly, jsonld, or yamlld)"
    )]
    UnknownFormat(String),
    /// A Jelly file that is malformed, uses a feature this reader refuses, or
    /// breaks a rule of the specification.
    #[error("jelly: {0}")]
    Jelly(String),
    /// A JSON-LD or YAML-LD document that is malformed or that the JSON-LD
    /// processor refuses. Also what a build without the `jsonld` feature, or a
    /// streaming reader (JSON-LD is expanded whole), answers.
    #[error("{0}")]
    JsonLd(String),
    /// A JSON-LD or YAML-LD document names a remote `@context` (the IRI) and no
    /// [`ContextLoader`] was given, so it cannot be expanded.
    #[error(
        "json-ld: the document needs the remote context {0}, and remote contexts are not loaded"
    )]
    JsonLdRemoteContext(String),
    /// A Turtle/TriG input failed to parse in a build of `rete-core` with the
    /// `rdf12-turtle` feature off, where only plain Turtle/TriG can be read.
    /// The payload is the parser's own message. If the input used `<<`, `<<(`
    /// or `{|`, that is why; it is refused by name rather than read as
    /// RDF-star, which would be a different graph told in silence.
    #[error(
        "{0}\nhint: if this input uses RDF 1.2 syntax (`<< s p o >>`, `<<( s p o )>>`, `{{| |}}`), \
         this build cannot read it: rete-core was compiled without the `rdf12-turtle` feature, \
         so only plain Turtle/TriG is read. N-Triples/N-Quads still accept `<<( s p o )>>`; \
         `--quoted-triple-syntax rdf-star` reads the RDF-star surface."
    )]
    Rdf12TurtleUnavailable(String),
    /// The input could not be read (streaming builds surface the path here).
    #[error("io: {0}")]
    Io(String),
    /// An IRI outside the N-Triples/N-Quads `IRIREF` grammar / RFC 3987, refused
    /// because the caller asked for a strict [`IriAudit`] (`rete build
    /// --strict`). Without `strict` the same finding is only counted.
    /// `location` is `line N` for the line-based syntaxes, the format name for
    /// the others (oxttl reports its own positions).
    #[error("{location}: invalid IRI {token} — {reason}")]
    InvalidIri {
        /// Where it was seen: `line 42`, or the format name.
        location: String,
        /// The offending term token, verbatim.
        token: String,
        /// Which rule it breaks ([`crate::iri::IriDefect::reason`]).
        reason: &'static str,
    },
}

/// Policy **and** tally for the invalid-IRI check that runs during ingest.
///
/// rete's reader is deliberately tolerant of IRIs a strict parser rejects (see
/// [`crate::iri`]), which is what lets it hold every published dataset — and
/// also what let three of the `scholar/` exports produce N-Quads Oxigraph
/// refuses to load. Passing an audit makes the tolerance *visible*: the build
/// still succeeds and stores exactly what it was given, but it can now say how
/// much of what it stored is not valid RDF. `strict` turns the same finding into
/// a refusal, on the first offending statement.
#[derive(Debug, Default)]
pub struct IriAudit {
    /// Fail the parse on the first invalid IRI instead of counting it.
    pub strict: bool,
    /// What the parse saw. Constant memory — see [`crate::iri::IriReport`].
    pub report: crate::iri::IriReport,
    /// Ask the Turtle/TriG reader to watch for `<< s p o >>` in an input with
    /// no version directive (see [`reifier_notice`]). Only the RDF 1.2 surface
    /// can raise [`reifier_notice`](Self::reifier_notice); left off, it costs
    /// nothing.
    pub scan_reifier: bool,
    /// Set after an input that [`scan_reifier`](Self::scan_reifier) flagged.
    /// The caller reads it after each input and clears it, so one input is
    /// one notice.
    pub reifier_notice: bool,
}

impl IriAudit {
    /// Count invalid IRIs; never fail (`rete build`'s default).
    pub fn counting() -> Self {
        Self::default()
    }

    /// Refuse the input at the first invalid IRI (`rete build --strict`).
    pub fn refusing() -> Self {
        Self {
            strict: true,
            ..Self::default()
        }
    }
}

/// Run one statement past the audit: record any invalid IRI, and in `strict`
/// mode turn it into an error naming the offending token. `location` is only
/// called on the error path, so the common case allocates nothing.
fn audit_quad<F: FnOnce() -> String>(
    audit: Option<&mut IriAudit>,
    s: &str,
    p: &str,
    o: &str,
    g: Option<&str>,
    location: F,
) -> Result<(), IngestError> {
    let Some(a) = audit else { return Ok(()) };
    let Some(defect) = a.report.observe_quad(s, p, o, g) else {
        return Ok(());
    };
    if !a.strict {
        return Ok(());
    }
    let token = [Some(s), Some(p), Some(o), g]
        .into_iter()
        .flatten()
        .find(|t| crate::iri::term_defect(t).is_some())
        .unwrap_or("<?>")
        .to_string();
    Err(IngestError::InvalidIri {
        location: location(),
        token,
        reason: defect.reason(),
    })
}

/// Estimate the statement count of an N-Triples/N-Quads text from its newline
/// count, so the output `Vec` can be pre-sized — a big build otherwise pays
/// repeated `Vec` doublings, each briefly holding ~2× the (large) spine. An
/// over-estimate by a few blank/comment lines is harmless (it's a capacity hint).
fn estimate_statements(input: &str) -> usize {
    bytecount_newlines(input).max(1)
}

/// Count `\n` bytes — one linear pass, far cheaper than the parse it sizes.
fn bytecount_newlines(input: &str) -> usize {
    input.as_bytes().iter().filter(|&&b| b == b'\n').count()
}

/// The statement with its closing `.` taken off: the line, or the line without a
/// trailing `# comment`, which N-Triples and N-Quads allow after the dot. The
/// comment is looked for only when the line does not end in a dot, so the common
/// line costs nothing.
fn strip_final_dot(line: &str) -> Option<&str> {
    if let Some(s) = line.strip_suffix('.') {
        return Some(s.trim_end());
    }
    let b = line.as_bytes();
    let (mut i, mut in_iri, mut in_str) = (0, false, false);
    while i < b.len() {
        match b[i] {
            b'\\' if in_str => i += 1,
            b'"' if !in_iri => in_str = !in_str,
            b'<' if !in_str => in_iri = true,
            b'>' if !in_str => in_iri = false,
            b'#' if !in_str && !in_iri => {
                return line[..i].trim_end().strip_suffix('.').map(str::trim_end);
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// Parse one N-Quads line into a quad, or `None` for a blank/comment line.
/// Shared by the whole-text [`parse_quads`] and the streaming [`parse_reader`].
fn parse_nq_line(
    raw: &str,
    lineno: usize,
    audit: Option<&mut IriAudit>,
) -> Result<Option<RawQuad>, IngestError> {
    let line = raw.trim();
    if line.is_empty() || line.starts_with('#') {
        return Ok(None);
    }
    let stripped =
        strip_final_dot(line).ok_or(IngestError::Line(lineno, "missing trailing '.'"))?;
    let (s, rest) = take_term(stripped).ok_or(IngestError::Line(lineno, "bad subject"))?;
    let (p, rest) =
        take_term(rest.trim_start()).ok_or(IngestError::Line(lineno, "bad predicate"))?;
    let (o, rest) = take_term(rest.trim_start()).ok_or(IngestError::Line(lineno, "bad object"))?;
    let rest = rest.trim();
    let graph = if rest.is_empty() {
        None
    } else {
        let (g, tail) = take_term(rest).ok_or(IngestError::Line(lineno, "bad graph"))?;
        if !tail.trim().is_empty() {
            return Err(IngestError::Line(lineno, "trailing content after graph"));
        }
        Some(g)
    };
    audit_quad(audit, &s, &p, &o, graph.as_deref(), || {
        format!("line {lineno}")
    })?;
    Ok(Some((s, p, o, graph)))
}

/// Parse one N-Triples line into a triple, or `None` for a blank/comment line.
fn parse_nt_line(
    raw: &str,
    lineno: usize,
    audit: Option<&mut IriAudit>,
) -> Result<Option<RawTriple>, IngestError> {
    let line = raw.trim();
    if line.is_empty() || line.starts_with('#') {
        return Ok(None);
    }
    let stripped =
        strip_final_dot(line).ok_or(IngestError::Line(lineno, "missing trailing '.'"))?;
    let (s, rest) = take_term(stripped).ok_or(IngestError::Line(lineno, "bad subject"))?;
    let (p, rest) =
        take_term(rest.trim_start()).ok_or(IngestError::Line(lineno, "bad predicate"))?;
    let (o, rest) = take_term(rest.trim_start()).ok_or(IngestError::Line(lineno, "bad object"))?;
    if !rest.trim().is_empty() {
        return Err(IngestError::Line(lineno, "trailing content after object"));
    }
    audit_quad(audit, &s, &p, &o, None, || format!("line {lineno}"))?;
    Ok(Some((s, p, o)))
}

/// Parse N-Quads text: `subject predicate object [graph] .` per line.
pub fn parse_quads(input: &str) -> Result<Vec<RawQuad>, IngestError> {
    parse_quads_audited(input, None)
}

/// [`parse_quads`] with an optional [`IriAudit`].
pub fn parse_quads_audited(
    input: &str,
    mut audit: Option<&mut IriAudit>,
) -> Result<Vec<RawQuad>, IngestError> {
    let mut out = Vec::with_capacity(estimate_statements(input));
    for (i, raw) in input.lines().enumerate() {
        if let Some(q) = parse_nq_line(raw, i + 1, audit.as_deref_mut())? {
            out.push(q);
        }
    }
    Ok(out)
}

/// Parse N-Triples text into raw term-token triples, skipping blank/comment lines.
pub fn parse(input: &str) -> Result<Vec<RawTriple>, IngestError> {
    parse_audited(input, None)
}

/// [`parse`] with an optional [`IriAudit`].
pub fn parse_audited(
    input: &str,
    mut audit: Option<&mut IriAudit>,
) -> Result<Vec<RawTriple>, IngestError> {
    let mut out = Vec::with_capacity(estimate_statements(input));
    for (i, raw) in input.lines().enumerate() {
        if let Some(t) = parse_nt_line(raw, i + 1, audit.as_deref_mut())? {
            out.push(t);
        }
    }
    Ok(out)
}

/// **Stream-parse** N-Triples (`"nt"`) or N-Quads (`"nq"`) from a reader, one
/// line at a time, so the whole input text is **never resident** — the big-build
/// memory win over reading the file into a `String` first (each line String is
/// transient, freed every iteration). `cap` pre-sizes the output `Vec` (e.g.
/// `file_len / 64`) to avoid reallocation doublings of the large spine. Turtle is
/// not streamable here (oxttl needs the whole input); callers use the text path
/// for `"ttl"`.
pub fn parse_reader<R: std::io::BufRead>(
    reader: R,
    format: &str,
    cap: usize,
) -> Result<Vec<RawQuad>, IngestError> {
    parse_reader_audited(reader, format, cap, None)
}

/// [`parse_reader`] with an optional [`IriAudit`].
pub fn parse_reader_audited<R: std::io::BufRead>(
    reader: R,
    format: &str,
    cap: usize,
    audit: Option<&mut IriAudit>,
) -> Result<Vec<RawQuad>, IngestError> {
    parse_reader_audited_surface(reader, format, cap, audit, QuotedTripleSurface::default())
}

/// [`parse_reader_audited`] reading `<< … >>` in the given
/// [`QuotedTripleSurface`] (Turtle/TriG only — see the enum).
pub fn parse_reader_audited_surface<R: std::io::BufRead>(
    reader: R,
    format: &str,
    cap: usize,
    audit: Option<&mut IriAudit>,
    surface: QuotedTripleSurface,
) -> Result<Vec<RawQuad>, IngestError> {
    let mut out = Vec::with_capacity(cap);
    stream_reader_audited_surface(reader, format, audit, surface, &mut |q| out.push(q))?;
    Ok(out)
}

/// **Stream** N-Triples (`"nt"`) / N-Quads (`"nq"`) from a reader, invoking `f`
/// once per parsed quad — like [`parse_reader`] but **without collecting** into a
/// `Vec`. Each quad's term Strings are owned by `f` (and dropped when it returns
/// if it doesn't retain them), so a caller that only needs to *observe* every
/// term — e.g. the two-pass [`assemble_dataset_streaming`] building its
/// dictionary — never materializes the whole quad multiset. The big-graph,
/// low-RAM ingest primitive. Blank/comment lines are skipped; a parse error stops
/// the stream and is returned.
///
/// Every format streams: the line-based ones a line at a time, Turtle / TriG /
/// RDF-XML through their `oxttl`/`oxrdfxml` reader parsers, which pull from the
/// reader incrementally. Nothing here holds the input text — so a 60 GB Turtle
/// file is as ingestible as a 60 GB `.nt` one, which is what lets the external
/// (memory-bounded) build accept them.
pub fn stream_reader<R: std::io::BufRead>(
    reader: R,
    format: &str,
    f: &mut dyn FnMut(RawQuad),
) -> Result<(), IngestError> {
    stream_reader_audited(reader, format, None, f)
}

/// [`stream_reader`] with an optional [`IriAudit`].
///
/// Every syntax is audited, not only the line-based ones. `oxttl`/`oxrdfxml`
/// validate IRIs themselves and reject an invalid one before it reaches us, so
/// in practice the Turtle/TriG/RDF-XML tallies stay at zero — but auditing them
/// too means the count is a property of the *file*, not of which reader happened
/// to produce it, and a future parser change cannot silently reopen the hole.
pub fn stream_reader_audited<R: std::io::BufRead>(
    reader: R,
    format: &str,
    audit: Option<&mut IriAudit>,
    f: &mut dyn FnMut(RawQuad),
) -> Result<(), IngestError> {
    stream_reader_audited_surface(reader, format, audit, QuotedTripleSurface::default(), f)
}

/// [`stream_reader_audited`] reading `<< … >>` in the given
/// [`QuotedTripleSurface`].
///
/// The surface reaches only the `"ttl"` and `"trig"` arms: the line-based
/// readers are rete's own and take both spellings unconditionally, and RDF/XML
/// has no syntax for either. Under [`QuotedTripleSurface::Rdf12`] Turtle/TriG go
/// through `oxttl` 0.2 instead of 0.1, and the RDF 1.2 triple terms it hands
/// back (`<<( s p o )>>`) are folded to rete's stored token on the way out, so
/// the dictionary a file lands in does not depend on which reader read it.
///
/// **This entry point does not carry the RDF 1.2 hint** that the text path adds
/// to a failed `rdf-star` parse: it is handed a reader, not a string, and sniffing
/// the input would mean buffering the 60 GB file this function exists to avoid
/// buffering. `rete build --memory-budget-mb file.ttl` therefore reports the raw
/// parser error; every other route reports the hint.
pub fn stream_reader_audited_surface<R: std::io::BufRead>(
    reader: R,
    format: &str,
    mut audit: Option<&mut IriAudit>,
    surface: QuotedTripleSurface,
    f: &mut dyn FnMut(RawQuad),
) -> Result<(), IngestError> {
    if surface == QuotedTripleSurface::Rdf12 && matches!(format, "ttl" | "trig") {
        // The version-directive scan rides along on the bytes the parser reads:
        // no second pass over the input.
        if audit.as_deref().is_some_and(|a| a.scan_reifier) {
            let mut scan = ReifierScan::new();
            let r = rdf12::stream(
                reifier_scan::ScanRead {
                    inner: reader,
                    scan: &mut scan,
                },
                format,
                audit.as_deref_mut(),
                f,
            );
            if r.is_ok() && scan.notice() {
                if let Some(a) = audit {
                    a.reifier_notice = true;
                }
            }
            return r;
        }
        return rdf12::stream(reader, format, audit, f);
    }
    match format {
        "nt" | "nq" => {
            for (i, line) in reader.lines().enumerate() {
                let line = line.map_err(|e| IngestError::Io(e.to_string()))?;
                if format == "nq" {
                    if let Some(q) = parse_nq_line(&line, i + 1, audit.as_deref_mut())? {
                        f(q);
                    }
                } else if let Some((s, p, o)) = parse_nt_line(&line, i + 1, audit.as_deref_mut())? {
                    f((s, p, o, None));
                }
            }
            Ok(())
        }
        "ttl" => turtle_star(reader, true, audit, f),
        "trig" => trig_star(reader, true, audit, f),
        "jelly" => jelly::stream(reader, audit, f),
        "jsonld" | "yamlld" => Err(IngestError::JsonLd(format!(
            "{format}: a JSON-LD document is expanded whole, so it cannot be streamed from a \
             reader; build without --memory-budget-mb, or convert it to N-Quads first"
        ))),
        "rdfxml" => rdf12::rdfxml_stream(reader, audit, f),
        other => Err(IngestError::UnknownFormat(other.to_string())),
    }
}

/// Stream **RDF-star** Turtle: `with_quoted_triples` accepts `<< s p o >>` in
/// subject/object position, and oxrdf 0.2's `Term::Triple` Displays as the
/// canonical `<<…>>` token rete's own N-Triples-star tokenizer emits — so no
/// translation is needed on the way out.
///
/// Its own function, and called directly from both the reader path and the text
/// path, so that the wasm engine — which reaches only the text path and has no
/// RDF 1.2 reader compiled in — links this and nothing else.
fn turtle_star<R: std::io::Read>(
    reader: R,
    quoted: bool,
    mut audit: Option<&mut IriAudit>,
    f: &mut dyn FnMut(RawQuad),
) -> Result<(), IngestError> {
    let parser = oxttl::TurtleParser::new();
    let parser = if quoted {
        parser.with_quoted_triples()
    } else {
        parser
    };
    for r in parser.for_reader(reader) {
        let t = r.map_err(|e| IngestError::Turtle(e.to_string()))?;
        let q = (
            t.subject.to_string(),
            t.predicate.to_string(),
            t.object.to_string(),
            None,
        );
        audit_quad(audit.as_deref_mut(), &q.0, &q.1, &q.2, None, || {
            "turtle".into()
        })?;
        f(q);
    }
    Ok(())
}

/// [`turtle_star`] for TriG — Turtle plus named-graph blocks (`<g> { … }`), the
/// shape most large RDF dumps ship in.
fn trig_star<R: std::io::Read>(
    reader: R,
    quoted: bool,
    mut audit: Option<&mut IriAudit>,
    f: &mut dyn FnMut(RawQuad),
) -> Result<(), IngestError> {
    let parser = oxttl::TriGParser::new();
    let parser = if quoted {
        parser.with_quoted_triples()
    } else {
        parser
    };
    for r in parser.for_reader(reader) {
        let q = r.map_err(|e| IngestError::TriG(e.to_string()))?;
        let q = (
            q.subject.to_string(),
            q.predicate.to_string(),
            q.object.to_string(),
            graph_token(&q.graph_name),
        );
        audit_quad(
            audit.as_deref_mut(),
            &q.0,
            &q.1,
            &q.2,
            q.3.as_deref(),
            || "trig".into(),
        )?;
        f(q);
    }
    Ok(())
}

/// The canonical graph token for a parsed quad — `None` for the default graph,
/// otherwise the same `<iri>` / `_:b` spelling the N-Quads reader produces, so
/// TriG and N-Quads inputs land identical dictionary keys. `GraphName`'s own
/// `Display` renders the default graph as `DEFAULT`, which must never become a
/// term, hence the explicit match.
fn graph_token(g: &oxrdf::GraphName) -> Option<String> {
    match g {
        oxrdf::GraphName::DefaultGraph => None,
        other => Some(other.to_string()),
    }
}

/// The **RDF 1.2** Turtle/TriG reader — `oxttl` 0.2 with its `rdf-12` feature,
/// living beside the `oxttl` 0.1 reader above rather than replacing it.
///
/// Everything RDF 1.2 adds over RDF 1.1 arrives through this one module:
/// `<<( s p o )>>` triple terms, `<< s p o >>` reifiers (which expand to
/// `_:r rdf:reifies <<( s p o )>>` plus the statement that mentioned them),
/// `{| … |}` annotations, and `"…"@lang--dir` directional literals. None of it
/// needs a storage change, which is the point: a reifier is a blank node, an
/// IRI and a term, and rete has stored those since v0.
///
/// The one translation is at the term boundary. `oxrdf` 0.3 renders a triple
/// term as `<<( s p o )>>`; rete's dictionary key is `<<s p o>>`. [`take_term`]
/// already reads both — that is what made RDF 1.2 N-Quads ingestible in #262 —
/// so the fold is a re-scan of a token oxttl has already validated.
#[cfg(feature = "rdf12-turtle")]
mod rdf12 {
    use super::{audit_quad, take_term, IngestError, IriAudit, RawQuad};

    /// Fold `oxrdf` 0.3's `<<( s p o )>>` rendering of a triple term into rete's
    /// stored `<<s p o>>`, recursively (a nested triple term folds with it).
    /// Every other token — the overwhelming majority, and all of them in a file
    /// with no triple terms — is returned untouched, not even copied.
    pub(super) fn fold_triple_term(t: String) -> String {
        if !t.starts_with("<<(") {
            return t;
        }
        match take_term(&t) {
            Some((token, rest)) if rest.trim().is_empty() => token,
            // oxttl only ever hands back a well-formed term, so this is
            // unreachable; returning the original beats mangling it silently.
            _ => t,
        }
    }

    /// Stream RDF/XML **1.2** (`oxrdfxml` 0.2 with `rdf-12`): `rdf:parseType="Triple"`
    /// triple terms, `rdf:annotation` reifiers, `its:dir` base directions and
    /// `rdf:version`, on top of RDF/XML 1.1. A 1.1 document reads the same.
    pub(super) fn rdfxml_stream<R: std::io::Read>(
        reader: R,
        mut audit: Option<&mut IriAudit>,
        f: &mut dyn FnMut(RawQuad),
    ) -> Result<(), IngestError> {
        for r in oxrdfxml12::RdfXmlParser::new().for_reader(reader) {
            let t = r.map_err(|e| IngestError::RdfXml(e.to_string()))?;
            let q = (
                t.subject.to_string(),
                t.predicate.to_string(),
                fold_triple_term(t.object.to_string()),
                None,
            );
            audit_quad(audit.as_deref_mut(), &q.0, &q.1, &q.2, None, || {
                "rdf/xml".into()
            })?;
            f(q);
        }
        Ok(())
    }

    /// `super::graph_token` for `oxrdf` 0.3's `GraphName` — the same rule, a
    /// different crate version, which is exactly why it cannot be shared.
    fn graph_token(g: &oxrdf12::GraphName) -> Option<String> {
        match g {
            oxrdf12::GraphName::DefaultGraph => None,
            other => Some(other.to_string()),
        }
    }

    /// Stream one RDF 1.2 Turtle (`"ttl"`) or TriG (`"trig"`) input, auditing
    /// every quad the way the RDF-star reader does.
    pub(super) fn stream<R: std::io::Read>(
        reader: R,
        format: &str,
        mut audit: Option<&mut IriAudit>,
        f: &mut dyn FnMut(RawQuad),
    ) -> Result<(), IngestError> {
        if format == "ttl" {
            for r in oxttl12::TurtleParser::new().for_reader(reader) {
                let t = r.map_err(|e| IngestError::Turtle(e.to_string()))?;
                let q = (
                    t.subject.to_string(),
                    t.predicate.to_string(),
                    fold_triple_term(t.object.to_string()),
                    None,
                );
                audit_quad(audit.as_deref_mut(), &q.0, &q.1, &q.2, None, || {
                    "turtle".into()
                })?;
                f(q);
            }
        } else {
            for r in oxttl12::TriGParser::new().for_reader(reader) {
                let q = r.map_err(|e| IngestError::TriG(e.to_string()))?;
                let q = (
                    q.subject.to_string(),
                    q.predicate.to_string(),
                    fold_triple_term(q.object.to_string()),
                    graph_token(&q.graph_name),
                );
                audit_quad(
                    audit.as_deref_mut(),
                    &q.0,
                    &q.1,
                    &q.2,
                    q.3.as_deref(),
                    || "trig".into(),
                )?;
                f(q);
            }
        }
        Ok(())
    }
}

/// The stand-in for [`rdf12`] in a build with `rdf12-turtle` off: plain
/// Turtle/TriG still reads (a file with no quoted triples is the same under every
/// surface), and anything that needs the RDF 1.2 grammar fails with an error that
/// names the feature. The parser here is told NOT to accept `<< … >>`, so an
/// RDF-star reading is never substituted in silence.
#[cfg(not(feature = "rdf12-turtle"))]
mod rdf12 {
    use super::{audit_quad, IngestError, IriAudit, RawQuad};

    /// RDF/XML 1.1 only: a document that uses a 1.2 construct is refused by the
    /// parser as malformed.
    pub(super) fn rdfxml_stream<R: std::io::Read>(
        reader: R,
        mut audit: Option<&mut IriAudit>,
        f: &mut dyn FnMut(RawQuad),
    ) -> Result<(), IngestError> {
        for r in oxrdfxml::RdfXmlParser::new().for_reader(reader) {
            let t = r.map_err(|e| IngestError::RdfXml(e.to_string()))?;
            let q = (
                t.subject.to_string(),
                t.predicate.to_string(),
                t.object.to_string(),
                None,
            );
            audit_quad(audit.as_deref_mut(), &q.0, &q.1, &q.2, None, || {
                "rdf/xml".into()
            })?;
            f(q);
        }
        Ok(())
    }

    pub(super) fn stream<R: std::io::Read>(
        reader: R,
        format: &str,
        audit: Option<&mut IriAudit>,
        f: &mut dyn FnMut(RawQuad),
    ) -> Result<(), IngestError> {
        let r = if format == "ttl" {
            super::turtle_star(reader, false, audit, f)
        } else {
            super::trig_star(reader, false, audit, f)
        };
        r.map_err(|e| match e {
            IngestError::Turtle(m) | IngestError::TriG(m) => IngestError::Rdf12TurtleUnavailable(m),
            other => other,
        })
    }
}

/// Parse Turtle into canonical N-Triples-token triples via oxttl, reading
/// `<< s p o >>` as an RDF 1.2 reifier. [`parse_turtle_surface`] chooses.
pub fn parse_turtle(text: &str) -> Result<Vec<RawTriple>, IngestError> {
    parse_turtle_surface(text, QuotedTripleSurface::default())
}

/// [`parse_turtle`] in the given [`QuotedTripleSurface`].
pub fn parse_turtle_surface(
    text: &str,
    surface: QuotedTripleSurface,
) -> Result<Vec<RawTriple>, IngestError> {
    Ok(parse_text_surface(text, "ttl", surface)?
        .into_iter()
        .map(|(s, p, o, _)| (s, p, o))
        .collect())
}

/// Parse TriG into canonical quads via oxttl — Turtle plus named-graph blocks
/// (`<g> { … }`), the shape most large RDF dumps ship in. Reads `<< s p o >>` as
/// an RDF 1.2 reifier; [`parse_trig_surface`] chooses.
pub fn parse_trig(text: &str) -> Result<Vec<RawQuad>, IngestError> {
    parse_trig_surface(text, QuotedTripleSurface::default())
}

/// [`parse_trig`] in the given [`QuotedTripleSurface`].
pub fn parse_trig_surface(
    text: &str,
    surface: QuotedTripleSurface,
) -> Result<Vec<RawQuad>, IngestError> {
    parse_text_surface(text, "trig", surface)
}

/// The shared Turtle/TriG text path: stream the string through whichever reader
/// `surface` selects, and — this is the part only the text path can do, because
/// only it holds the input — say so when an RDF-star parse fails on what is
/// plainly RDF 1.2.
///
/// It does not audit: the Turtle/TriG text callers audit over the finished quads
/// (see [`parse_statements_audited_surface`]), and auditing here too would count
/// every IRI twice.
///
/// The RDF-star arm calls `oxttl` 0.1 **directly** rather than routing through
/// [`stream_reader_audited_surface`]. That is not style: this is the only ingest
/// path the wasm engine reaches, and going through the generic reader would
/// monomorphize it over `&[u8]` and pull the whole `match format` — every
/// syntax's reader — into a module that previously linked one Turtle parser.
/// Measured at +17 KB of wasm for code no browser can run, since the RDF 1.2
/// reader is not compiled there at all. Keeping the arm direct keeps the
/// browser artifacts what they were.
fn parse_text_surface(
    text: &str,
    format: &str,
    surface: QuotedTripleSurface,
) -> Result<Vec<RawQuad>, IngestError> {
    let mut out = Vec::new();
    let r = if surface == QuotedTripleSurface::Rdf12 {
        rdf12::stream(text.as_bytes(), format, None, &mut |q| out.push(q))
    } else if format == "ttl" {
        turtle_star(text.as_bytes(), true, None, &mut |q| out.push(q))
    } else {
        trig_star(text.as_bytes(), true, None, &mut |q| out.push(q))
    };
    match r {
        Ok(()) => Ok(out),
        // The RDF-star opt-out met `<<(`: an RDF 1.2 file read as RDF-star, and
        // the parse error alone ("unexpected character") would send the reader
        // hunting for a typo that is not there.
        Err(IngestError::Turtle(m))
            if surface == QuotedTripleSurface::RdfStar && looks_like_rdf12(text) =>
        {
            Err(IngestError::Turtle(format!("{m}{RDF12_SURFACE_HINT}")))
        }
        Err(IngestError::TriG(m))
            if surface == QuotedTripleSurface::RdfStar && looks_like_rdf12(text) =>
        {
            Err(IngestError::TriG(format!("{m}{RDF12_SURFACE_HINT}")))
        }
        Err(e) => Err(e),
    }
}

/// Parse RDF/XML into canonical N-Triples-token triples via oxrdfxml. This is how
/// most OWL ontologies ship (`.rdf`/`.owl`/`.xml` with an `rdf:RDF` root) — so rete
/// ingests them directly, no external conversion. (OWL/XML — the non-RDF functional
/// XML serialization — is a different language; convert it with owlready2 first.)
pub fn parse_rdfxml(text: &str) -> Result<Vec<RawTriple>, IngestError> {
    let mut out = Vec::new();
    rdf12::rdfxml_stream(text.as_bytes(), None, &mut |(s, p, o, _)| {
        out.push((s, p, o))
    })?;
    Ok(out)
}

/// Parse one text input by format name (`"nt"`, `"nq"`, `"ttl"`, `"trig"`, or
/// `"rdfxml"`) into quads (triples land in the default graph).
pub fn parse_statements(text: &str, format: &str) -> Result<Vec<RawQuad>, IngestError> {
    parse_statements_audited(text, format, None)
}

/// [`parse_statements`] with an optional [`IriAudit`]. The line-based syntaxes
/// audit as they parse (so `strict` fails on the offending line); the others are
/// audited over the parsed quads, which is where `oxttl` has already had its say.
pub fn parse_statements_audited(
    text: &str,
    format: &str,
    audit: Option<&mut IriAudit>,
) -> Result<Vec<RawQuad>, IngestError> {
    parse_statements_audited_surface(text, format, audit, QuotedTripleSurface::default())
}

/// [`parse_statements_audited`] reading `<< … >>` in the given
/// [`QuotedTripleSurface`]. This is the entry point `rete build` and
/// `rete validate` use for everything but a streamed line-based input, and the
/// one that turns "RDF 1.2 file, RDF-star reader" into an error that names the
/// flag instead of a bare syntax complaint.
pub fn parse_statements_audited_surface(
    text: &str,
    format: &str,
    mut audit: Option<&mut IriAudit>,
    surface: QuotedTripleSurface,
) -> Result<Vec<RawQuad>, IngestError> {
    let quads = match format {
        "nq" => return parse_quads_audited(text, audit),
        "nt" => {
            return Ok(parse_audited(text, audit)?
                .into_iter()
                .map(|(s, p, o)| (s, p, o, None))
                .collect())
        }
        // Straight to the quad path for both: going via `parse_turtle_surface`
        // would build a `Vec<RawQuad>`, rebuild it as a `Vec<RawTriple>` to
        // satisfy that function's signature, and rebuild it as quads again —
        // three copies of every term String on the biggest input rete takes.
        "ttl" | "trig" => {
            let quads = parse_text_surface(text, format, surface)?;
            if surface == QuotedTripleSurface::Rdf12 {
                if let Some(a) = audit.as_deref_mut().filter(|a| a.scan_reifier) {
                    a.reifier_notice = reifier_notice(text);
                }
            }
            quads
        }
        "rdfxml" => parse_rdfxml(text)?
            .into_iter()
            .map(|(s, p, o)| (s, p, o, None))
            .collect(),
        // Inline contexts only here; `parse_jsonld_audited` takes a loader.
        "jsonld" | "yamlld" => {
            return parse_jsonld_audited(text, format == "yamlld", &JsonLdOptions::default(), audit)
        }
        "jelly" => {
            return Err(IngestError::Jelly(
                "Jelly is a binary format, so it cannot come in as text; \
                 use parse_jelly_bytes or stream_reader"
                    .into(),
            ))
        }
        other => return Err(IngestError::UnknownFormat(other.to_string())),
    };
    for (s, p, o, g) in &quads {
        audit_quad(audit.as_deref_mut(), s, p, o, g.as_deref(), || {
            format.to_string()
        })?;
    }
    Ok(quads)
}

/// Parse one JSON-LD (`yaml == false`) or YAML-LD document into quads. Named
/// graphs stay named. Remote contexts come from `options`; with none, a document
/// that needs one fails with [`IngestError::JsonLdRemoteContext`].
pub fn parse_jsonld_audited(
    text: &str,
    yaml: bool,
    options: &JsonLdOptions,
    audit: Option<&mut IriAudit>,
) -> Result<Vec<RawQuad>, IngestError> {
    let mut out = Vec::new();
    jsonld::parse(text, yaml, options, audit, &mut |q| out.push(q))?;
    Ok(out)
}

/// Parse a whole Jelly file held in memory (`"jelly"` is binary, so it has no
/// text entry point). The streaming path is [`stream_reader`] with `"jelly"`;
/// this is for callers that already hold the bytes, such as the browser engine.
pub fn parse_jelly_bytes(bytes: &[u8]) -> Result<Vec<RawQuad>, IngestError> {
    parse_jelly_bytes_audited(bytes, None)
}

/// [`parse_jelly_bytes`] with an optional [`IriAudit`].
pub fn parse_jelly_bytes_audited(
    bytes: &[u8],
    audit: Option<&mut IriAudit>,
) -> Result<Vec<RawQuad>, IngestError> {
    let mut out = Vec::new();
    jelly::stream(bytes, audit, &mut |q| out.push(q))?;
    Ok(out)
}

/// Take one term from the front of `s`, returning `(term, remainder)`.
pub(crate) fn take_term(s: &str) -> Option<(String, &str)> {
    let bytes = s.as_bytes();
    let first = *bytes.first()?;
    match first {
        // A quoted triple / triple term, in EITHER surface — the inner terms are
        // themselves terms (so this recurses; nesting works). `<<` starts with `<`
        // and an IRI scan would stop at the first inner `>`, so it must be handled
        // before the plain-IRI case.
        //   * RDF-star:  `<< subject predicate object >>`
        //   * RDF 1.2:   `<<( subject predicate object )>>`  (triple term)
        // Both re-emit the SAME canonical token `<<s p o>>`, so a file written in
        // either surface — and a query written either way — dedupe and match. This
        // makes RDF 1.2 N-Triples interoperable with the RDF-star we already store,
        // with no format change and no dependency swap.
        b'<' if bytes.get(1) == Some(&b'<') => {
            // Distinguish `<<(` (RDF 1.2) from `<<` (RDF-star) by the char after `<<`.
            let (inner, rdf12) = match s[2..].strip_prefix('(') {
                Some(after) => (after.trim_start(), true),
                None => (s[2..].trim_start(), false),
            };
            let (subj, r) = take_term(inner)?;
            let (pred, r) = take_term(r.trim_start())?;
            let (obj, r) = take_term(r.trim_start())?;
            let r = r.trim_start();
            // RDF 1.2: `ttSubject ::= iri | BlankNode`, `predicate ::= iri`; the
            // RDF-star spelling is more permissive and stays so.
            if rdf12 {
                let node =
                    |t: &str| t.starts_with('<') && !t.starts_with("<<") || t.starts_with("_:");
                if !node(&subj) || !pred.starts_with('<') || pred.starts_with("<<") {
                    return None;
                }
            }
            let rest = if rdf12 {
                r.strip_prefix(")>>")?
            } else {
                r.strip_prefix(">>")?
            };
            // Canonical surface = oxrdf's `Triple` Display: `<<s p o>>` (tight
            // brackets, single spaces between components) — the same token for both
            // input surfaces, so N-Triples-star, Turtle-star, and RDF 1.2 triple
            // terms all resolve to one dictionary entry.
            Some((format!("<<{subj} {pred} {obj}>>"), rest))
        }
        b'<' => {
            // IRI ref: up to the closing '>'.
            let end = s.find('>')?;
            Some((s[..=end].to_string(), &s[end + 1..]))
        }
        b'_' => {
            // Blank node: up to whitespace, or to the `)` / `>` that closes the
            // triple term it ends (`<<( <s> <p> _:o )>>` may be written `_:o)>>`).
            let end = s
                .find(|c: char| c.is_whitespace() || matches!(c, ')' | '<' | '>'))
                .unwrap_or(s.len());
            Some((s[..end].to_string(), &s[end..]))
        }
        b'"' => {
            // Literal: closing unescaped quote, then optional ^^<dt> or @lang.
            let mut i = 1;
            let b = s.as_bytes();
            while i < b.len() {
                match b[i] {
                    b'\\' => i += 2, // skip escaped char
                    b'"' => break,
                    _ => i += 1,
                }
            }
            if i >= b.len() {
                return None; // unterminated
            }
            let mut end = i + 1; // past closing quote
            if s[end..].starts_with("^^<") {
                let close = s[end..].find('>')? + end;
                // RDF 1.1: `"x"^^xsd:string` IS `"x"`; keep the one canonical
                // spelling, so the two never become two dictionary terms and
                // a plain query constant matches either input.
                let datatype = &s[end + 3..close];
                if datatype == "http://www.w3.org/2001/XMLSchema#string" {
                    return Some((s[..end].to_string(), &s[close + 1..]));
                }
                // These two are the datatypes of language-tagged literals, which
                // are written with `@`, never `^^`.
                if datatype == "http://www.w3.org/1999/02/22-rdf-syntax-ns#langString"
                    || datatype == "http://www.w3.org/1999/02/22-rdf-syntax-ns#dirLangString"
                {
                    return None;
                }
                end = close + 1;
            } else if s[end..].starts_with('@') {
                // Language tag: '@' then BCP-47 subtags `[a-zA-Z0-9-]+`. Stop at
                // the first char that can't be part of a tag — normally the
                // whitespace before the predicate, but ALSO the `>>` that closes
                // a quoted triple when this literal is its object (`"x"@en>>`),
                // where there is no separating whitespace.
                let mut j = end + 1; // past '@'
                while j < b.len() && (b[j].is_ascii_alphanumeric() || b[j] == b'-') {
                    j += 1;
                }
                if !is_lang_dir_tag(&s[end + 1..j]) {
                    return None;
                }
                end = j;
            }
            Some((s[..end].to_string(), &s[end..]))
        }
        _ => None,
    }
}

/// A language tag, optionally with an RDF 1.2 base direction: `en`, `en-GB`,
/// `ar--rtl`. The tag is `[a-zA-Z]{1,8}(-[a-zA-Z0-9]{1,8})*` (BCP 47's subtag
/// lengths), the direction exactly `ltr` or `rtl`.
fn is_lang_dir_tag(tag: &str) -> bool {
    let (lang, dir) = match tag.split_once("--") {
        Some((l, d)) => (l, Some(d)),
        None => (tag, None),
    };
    if dir.is_some_and(|d| d != "ltr" && d != "rtl") {
        return false;
    }
    let mut parts = lang.split('-');
    let first = parts.next().unwrap_or("");
    (1..=8).contains(&first.len())
        && first.bytes().all(|c| c.is_ascii_alphabetic())
        && parts.all(|p| (1..=8).contains(&p.len()) && p.bytes().all(|c| c.is_ascii_alphanumeric()))
}

/// Split a canonical quoted-triple token `<<s p o>>` (RDF-star) into its three
/// component term tokens, or `None` if `t` is not a quoted triple. Reuses
/// [`take_term`] for term-boundary scanning, so nested quoting parses correctly.
/// The inverse of the `<<…>>` construction; used by the SUBJECT/PREDICATE/OBJECT
/// SPARQL-star builtins.
pub(crate) fn quoted_triple_parts(t: &str) -> Option<(String, String, String)> {
    let inner = t.strip_prefix("<<")?.strip_suffix(">>")?.trim();
    let (s, r) = take_term(inner)?;
    let (p, r) = take_term(r.trim_start())?;
    let (o, r) = take_term(r.trim_start())?;
    if !r.trim().is_empty() {
        return None;
    }
    Some((s, p, o))
}

/// Counts describing an assembled file, for status lines and UIs.
///
/// In the [`BuildStats`] a metadata callback receives, `statements` and
/// `default_triples` are the counts **ingested** — the input multiset, before
/// the index deduplicates it. In the `BuildStats` an assemble function
/// *returns*, they are the counts actually **written** (see
/// [`FinalCounts`]), so a status line reports what the file holds. Use
/// [`FinalCounts`] rather than these when a payload must agree with the header.
#[derive(Debug, Clone, Copy)]
pub struct BuildStats {
    /// Total statements, across the default graph and every named one.
    pub statements: usize,
    /// Statements that landed in the default graph.
    pub default_triples: usize,
    /// How many named graphs the input mentioned; one index is written per graph.
    pub named_graphs: usize,
    /// Distinct terms in the shared dictionary.
    pub terms: usize,
    /// Levels in the community pyramid, or `0` when the build skipped it.
    pub pyramid_levels: u16,
    /// Whether the file got a label index. The record says so even when the
    /// caller (a binding) set no option for it.
    pub label_index: bool,
}

/// How a build stores the **named graphs** (the default graph is unaffected).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum GraphLayout {
    /// One permutation index per graph, in the NAMED_GRAPHS section (kind 5):
    /// the graph IRI as text, then a full container per graph. What every rete
    /// before 0.4 writes and reads.
    #[default]
    PerGraph,
    /// The **quad index** (kind 10, SPEC.md §6.5): every named-graph quad
    /// stored once, the graph as a fourth column of graph-leading permutations
    /// in shared tiles, behind a sorted graph directory; graph names become
    /// dictionary terms. Far smaller and randomly addressable when graphs are
    /// many and small. Readers before 0.4.0 refuse these files (loudly — see
    /// `docs/compatibility.md`). Needs the 3- or 6-permutation set.
    Quad,
}

/// One pass's named-graph quads, in the layout being built.
enum NamedQuads {
    PerGraph(std::collections::BTreeMap<String, Vec<(u32, u32, u32)>>),
    Quad {
        /// `(graph subject id, s, p, o)`.
        quads: Vec<[u32; 4]>,
        /// Distinct graphs seen (a bitset over subject ids).
        seen: Vec<u64>,
        graphs: usize,
        /// The last graph name and its id: N-Quads dumps keep a graph's
        /// statements together, so most quads skip the dictionary lookup.
        last: Option<(String, u32)>,
    },
}

impl NamedQuads {
    fn new(layout: GraphLayout, dict: &Dictionary) -> Self {
        match layout {
            GraphLayout::PerGraph => NamedQuads::PerGraph(Default::default()),
            GraphLayout::Quad => NamedQuads::Quad {
                quads: Vec::new(),
                seen: vec![
                    0u64;
                    (dict.shared_count() as usize + dict.subject_only_count() as usize) / 64
                        + 2
                ],
                graphs: 0,
                last: None,
            },
        }
    }

    fn push(&mut self, dict: &Dictionary, graph: String, t: (u32, u32, u32)) {
        match self {
            NamedQuads::PerGraph(m) => m.entry(graph).or_default().push(t),
            NamedQuads::Quad {
                quads,
                seen,
                graphs,
                last,
            } => {
                let g = match last {
                    Some((name, id)) if *name == graph => *id,
                    _ => {
                        let id = dict.subject_id(&graph).expect("observed graph name");
                        *last = Some((graph, id));
                        id
                    }
                };
                let (w, b) = (g as usize / 64, g % 64);
                if let Some(word) = seen.get_mut(w) {
                    if *word & (1 << b) == 0 {
                        *word |= 1 << b;
                        *graphs += 1;
                    }
                }
                quads.push([g, t.0, t.1, t.2]);
            }
        }
    }

    fn graph_count(&self) -> usize {
        match self {
            NamedQuads::PerGraph(m) => m.len(),
            NamedQuads::Quad { graphs, .. } => *graphs,
        }
    }

    fn quad_count(&self) -> usize {
        match self {
            NamedQuads::PerGraph(m) => m.values().map(Vec::len).sum(),
            NamedQuads::Quad { quads, .. } => quads.len(),
        }
    }
}

/// The **deduplicated** counts of the file being written — what the header
/// records, and therefore what any embedded metadata has to report.
///
/// The input multiset is not the file: every permutation index sorts and
/// deduplicates, so a harvest that pages with overlapping windows writes fewer
/// quads than it ingested. These counts are known only once the indexes exist,
/// which is why a payload that carries them is derived in two stages (see
/// [`IntoMetadata`]).
#[derive(Debug, Clone, Copy)]
pub struct FinalCounts {
    /// Unique triples in the default graph.
    pub default_triples: u64,
    /// Unique quads across the default graph and every named graph — exactly
    /// the header's `quad_count`.
    pub quads: u64,
}

/// What a build's metadata callback may return.
///
/// A `Vec<u8>` is the payload verbatim — the common case (no metadata, or a
/// payload that carries no counts). [`DeferredMetadata`] is a payload that
/// *does* carry counts: the callback derives everything it needs while the
/// source quads are still resident, and returns a finalizer that the writer
/// calls with the [`FinalCounts`], which only exist once the indexes have
/// deduplicated the input. Without that second stage a card can only report the
/// ingested count, which over-reports any input containing duplicates.
pub trait IntoMetadata {
    /// Produce the metadata section payload for a file with these counts.
    fn into_metadata(self, counts: FinalCounts) -> Vec<u8>;
}

impl IntoMetadata for Vec<u8> {
    fn into_metadata(self, _counts: FinalCounts) -> Vec<u8> {
        self
    }
}

/// A metadata payload whose final form needs the written (deduplicated) counts.
/// See [`IntoMetadata`].
pub struct DeferredMetadata(Box<dyn FnOnce(FinalCounts) -> Vec<u8>>);

impl DeferredMetadata {
    /// Defer `f` until the indexes are built and the true counts are known.
    pub fn new(f: impl FnOnce(FinalCounts) -> Vec<u8> + 'static) -> Self {
        DeferredMetadata(Box::new(f))
    }

    /// No metadata section — byte-identical to a metadata-free build. Lets one
    /// `match` arm opt out while the other defers, without a type mismatch.
    pub fn none() -> Self {
        DeferredMetadata::new(|_| Vec::new())
    }
}

impl IntoMetadata for DeferredMetadata {
    fn into_metadata(self, counts: FinalCounts) -> Vec<u8> {
        (self.0)(counts)
    }
}

/// [`assemble_dataset`] for the writers that finish as format `0x06` (the
/// bindings and the browser): named graphs go in the quad index, the only
/// layout `0x06` has. Everything else is `assemble_dataset`'s.
pub fn assemble_dataset_quad(quads: Vec<RawQuad>, metadata: &[u8]) -> (Vec<u8>, BuildStats) {
    let blob = metadata.to_vec();
    assemble_dataset_with_quad(quads, move |_, _| blob)
}

/// [`assemble_dataset_with`] with the named graphs in the quad index.
pub fn assemble_dataset_with_quad<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    assemble_dataset_with_opts_algo_quad(quads, true, false, None, PyramidAlgo::Louvain, metadata)
}

/// [`assemble_dataset_with_opts_algo`] for the `0x06` writers, with **the layout
/// `rete build --label-index` writes**: the named graphs in the quad index, the
/// pyramid block carrying only the community material, the SCHEMA section and
/// the label index. The browser engine and the Python, R and Java clients all
/// assemble through this, so one input and one set of options is one content
/// hash whichever front end built it (the browser and Java, having no zstd
/// encoder, write their sections uncompressed and so differ in bytes). The label
/// index is on because label prefix search is what a graph built in memory is
/// opened to do (the playground, the MCP server), and the legacy label block it
/// replaces is gone from the community-only pyramid block.
pub fn assemble_dataset_with_opts_algo_quad<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    let text_index = crate::text_index::IntoTextIndex::into_text_index(with_text_index);
    let opts = AssembleOptions {
        with_pyramid,
        with_text_index: text_index.is_some(),
        text_index_scope: text_index.as_ref(),
        type_override,
        algo,
        ..AssembleOptions::bindings()
    };
    assemble_dataset_opts(quads, &opts, metadata)
}

/// Assemble a complete `.rete` file image from parsed quads: one shared
/// dictionary, the default-graph index, one index per named graph, and the
/// community pyramid. `metadata` is the opaque metadata-section payload (the
/// CLI puts a JSON Dataset Card there); pass `&[]` for none — that is
/// byte-identical to a metadata-free build.
pub fn assemble_dataset(quads: Vec<RawQuad>, metadata: &[u8]) -> (Vec<u8>, BuildStats) {
    let blob = metadata.to_vec();
    assemble_dataset_with(quads, move |_, _| blob)
}

/// Like [`assemble_dataset`], but the metadata payload is derived from the
/// [`BuildStats`] and the source quads while they are still resident — for
/// metadata that describes the graph (the Dataset Card). Returning an empty
/// `Vec` is byte-identical to a metadata-free build; return a
/// [`DeferredMetadata`] for a payload that must also carry the file's
/// deduplicated counts, which exist only once the indexes are built.
pub fn assemble_dataset_with<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    assemble_dataset_with_opts(quads, true, false, None, metadata)
}

/// Like [`assemble_dataset_with`], but `with_pyramid = false` skips the Louvain
/// community pyramid entirely — no pyramid section is written (header length 0).
/// SPARQL / SHACL / triple / reachability queries don't use the pyramid, so a
/// pyramid-less file is fully queryable and markedly smaller (the pyramid is the
/// largest section on highly-connected graphs). Only the community / summary /
/// progressive paths need it.
pub fn assemble_dataset_with_opts<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    assemble_dataset_with_opts_algo(
        quads,
        with_pyramid,
        with_text_index,
        type_override,
        PyramidAlgo::Louvain,
        metadata,
    )
}

/// Like [`assemble_dataset_with_opts`], but selects the community [`PyramidAlgo`]
/// (the in-memory build path for `rete build --pyramid-algo …`).
#[allow(clippy::too_many_arguments)]
pub fn assemble_dataset_with_opts_algo<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    assemble_dataset_with_perms(
        quads,
        with_pyramid,
        with_text_index,
        type_override,
        algo,
        crate::index::PermSet::ALL,
        metadata,
    )
}

/// Like [`assemble_dataset_with_opts_algo`], but writes only the permutations in
/// `perms` (`rete build --permutations 3`). Every other byte of the file is
/// unchanged; [`crate::index::PermSet::ALL`] reproduces the default build
/// exactly, down to the header byte.
#[allow(clippy::too_many_arguments)]
pub fn assemble_dataset_with_perms<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    perms: crate::index::PermSet,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    assemble_dataset_with_layout(
        quads,
        with_pyramid,
        with_text_index,
        type_override,
        algo,
        perms,
        GraphLayout::PerGraph,
        metadata,
    )
}

/// Like [`assemble_dataset_with_perms`], storing the named graphs in `graphs`
/// layout. [`GraphLayout::PerGraph`] reproduces it exactly.
///
/// # Panics
///
/// With [`GraphLayout::Quad`] and a permutation set other than
/// [`PermSet::CORE`](crate::index::PermSet::CORE) or
/// [`PermSet::ALL`](crate::index::PermSet::ALL), when the input has named graphs.
#[allow(clippy::too_many_arguments)]
pub fn assemble_dataset_with_layout<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    perms: crate::index::PermSet,
    graphs: GraphLayout,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    let text_index = crate::text_index::IntoTextIndex::into_text_index(with_text_index);
    let opts = AssembleOptions {
        with_pyramid,
        with_text_index: text_index.is_some(),
        text_index_scope: text_index.as_ref(),
        type_override,
        algo,
        perms,
        graph_layout: graphs,
        ..AssembleOptions::legacy()
    };
    assemble_dataset_opts(quads, &opts, metadata)
}

/// Everything an in-memory build decides besides its input. The fields the
/// older `assemble_*` entry points take positionally, plus the sections added
/// after the generation-1 freeze.
#[derive(Debug, Clone, Copy)]
pub struct AssembleOptions<'a> {
    /// Build the community pyramid (kind 4).
    pub with_pyramid: bool,
    /// Build the full-text index (kind 6, or kind 11 when its scope leaves
    /// out some predicates).
    pub with_text_index: bool,
    /// The scope of that index (`--text-index-graphs`, `--text-index-include`,
    /// `--text-index-exclude`); `None` is the default scope, the only one
    /// before 0.4.0: the default graph, every predicate.
    pub text_index_scope: Option<&'a crate::text_index::TextIndexScope>,
    /// The type predicate for the schema (e.g. `wdt:P31`); `rdf:type` if `None`.
    pub type_override: Option<&'a str>,
    /// The community algorithm of the pyramid.
    pub algo: PyramidAlgo,
    /// Which index permutations to write.
    pub perms: crate::index::PermSet,
    /// How the named graphs are stored: one index per graph (kind 5) or the
    /// quad index (kind 10, `rete build --named-graphs quad`).
    pub graph_layout: GraphLayout,
    /// What the pyramid-meta carries besides the summary.
    pub pyramid_layout: crate::file::PyramidLayout,
    /// Write the LABEL_INDEX section (kind 8, `rete build --label-index`).
    pub label_index: bool,
    /// Write the SCHEMA section (kind 9; `rete build` writes it unless
    /// `--no-schema`).
    pub schema: bool,
    /// Write the blob section ([`crate::blob`], `rete build --blobs[=MIN]`):
    /// `xsd:base64Binary` objects of at least this many decoded bytes are
    /// stored raw, once per content, the same file the external build writes
    /// with [`crate::extbuild::ExternalBuildOptions::blobs`]. `None`: no section.
    pub blobs: Option<usize>,
    /// What to seal ([`crate::seal`], `rete build --seal-key`): canonical
    /// `xsd:base64Binary` objects whatever their size, and the literal objects of
    /// the predicates the plan names. It implies the blob section; `blobs` then
    /// applies only to the values sealing leaves alone. Use
    /// [`assemble_dataset_checked`]: a value that cannot be sealed is an error
    /// there, and a panic in [`assemble_dataset_opts`].
    pub seal: Option<&'a crate::seal::SealPlan>,
    /// Write the spatial WKB + Hilbert R-tree index (`0x08`, `--spatial-index`).
    pub spatial_index: bool,
    /// Write the quantized IVF vector ANN index (`0x08`, `--vector-index`).
    pub vector_index: Option<&'a crate::vector_index::VectorIndexOptions>,
    /// Directory for external binary file attachment (`rete build --blobs-dir <DIR>`):
    /// `"relative/path"^^<https://w3id.org/rete/ns#file>` objects are validated,
    /// hashed, stored in the blob section, and rewritten to `rete:blob` references.
    pub blobs_dir: Option<&'a std::path::Path>,
    /// Build and store the paged CSR adjacency section ([`crate::csr_section`],
    /// `rete build --csr`). `None`: no section.
    pub csr: Option<crate::csr_section::CsrBuildOpts>,
}

impl AssembleOptions<'_> {
    /// What every `assemble_*` entry point wrote before kinds 8 and 9 existed:
    /// a Louvain pyramid with the combined pyramid-meta, no text index, all six
    /// permutations, one index per named graph, no LABEL_INDEX or SCHEMA
    /// section.
    pub fn legacy() -> Self {
        AssembleOptions {
            with_pyramid: true,
            with_text_index: false,
            text_index_scope: None,
            type_override: None,
            algo: PyramidAlgo::Louvain,
            perms: crate::index::PermSet::ALL,
            graph_layout: GraphLayout::PerGraph,
            pyramid_layout: crate::file::PyramidLayout::Combined,
            label_index: false,
            schema: false,
            blobs: None,
            seal: None,
            spatial_index: false,
            vector_index: None,
            blobs_dir: None,
            csr: None,
        }
    }

    /// What `rete build` writes: the pyramid-meta carries only the community
    /// material, the schema has its own section, and the label index is
    /// opt-in.
    pub fn sectioned() -> Self {
        AssembleOptions {
            pyramid_layout: crate::file::PyramidLayout::CommunityOnly,
            schema: true,
            ..Self::legacy()
        }
    }

    /// What the bindings and the browser write
    /// ([`assemble_dataset_with_opts_algo_quad`] with its defaults): the
    /// sectioned layout with the named graphs in the quad index and the label
    /// index on. A binding that takes an option the positional entry points do
    /// not (`blobs`) starts from this and calls [`assemble_dataset_opts`].
    pub fn bindings() -> Self {
        AssembleOptions {
            graph_layout: GraphLayout::Quad,
            label_index: true,
            ..Self::sectioned()
        }
    }
}

/// Assemble a file image from parsed quads under explicit [`AssembleOptions`].
///
/// # Panics
///
/// With `opts.seal` and a value that cannot be sealed (see
/// [`assemble_dataset_checked`], which returns it as an error).
///
/// With [`GraphLayout::Quad`] and a permutation set other than
/// [`PermSet::CORE`](crate::index::PermSet::CORE) or
/// [`PermSet::ALL`](crate::index::PermSet::ALL), when the input has named graphs,
/// or if [`AssembleOptions::blobs_dir`] rejects an external `ns#file` attachment
/// (use [`try_assemble_dataset_opts`] to receive an [`IngestError`] instead).
pub fn assemble_dataset_opts<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    opts: &AssembleOptions<'_>,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> (Vec<u8>, BuildStats) {
    try_assemble_dataset_opts(quads, opts, metadata).unwrap_or_else(|e| panic!("{e}"))
}

/// [`assemble_dataset_opts`], returning the values a sealing build refuses (or
/// `--blobs-dir` path/IO errors) as an [`IngestError`] instead of panicking.
pub fn assemble_dataset_checked<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    opts: &AssembleOptions<'_>,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError> {
    try_assemble_dataset_opts(quads, opts, metadata)
}

/// Fallible twin of [`assemble_dataset_opts`], returning [`IngestError`] when an
/// external `ns#file` attachment under [`AssembleOptions::blobs_dir`] fails path
/// validation or I/O, or when `--seal-key` refuses an unsealable value.
pub fn try_assemble_dataset_opts<M: IntoMetadata>(
    quads: Vec<RawQuad>,
    opts: &AssembleOptions<'_>,
    metadata: impl FnOnce(&BuildStats, &[RawQuad]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError> {
    use crate::build_progress::{self as progress, Stat, Ticker, Unit};
    use crate::build_trace::Phase;
    let graphs = opts.graph_layout;
    let n = Some(quads.len() as u64);
    // Stored files first: every later step (dictionary, card, file) sees the
    // reference terms, as in the external build.
    let mut quads = quads;
    let mut blobs = crate::blob::BlobBuf::from_options_with_seal(
        opts.blobs,
        opts.blobs_dir,
        opts.seal.cloned(),
    )
    .map_err(|e| IngestError::Io(e.to_string()))?;
    if let Some(b) = blobs.as_mut() {
        for q in quads.iter_mut() {
            if let Some(t) = b
                .try_rewrite_stmt(&q.0, &q.1, &q.2)
                .map_err(|e| IngestError::Io(e.to_string()))?
            {
                q.2 = t;
            }
        }
        if let Some(m) = b.refused.message(true) {
            return Err(IngestError::Io(m));
        }
    }
    progress::begin(Phase::Dictionary, n, Unit::Statements);
    let mut ticker = Ticker::new();
    let mut db = DictionaryBuilder::new();
    for (s, p, o, g) in &quads {
        db.observe(s, p, o);
        if let (GraphLayout::Quad, Some(g)) = (graphs, g) {
            db.observe_graph(g);
        }
        ticker.tick(1);
    }
    ticker.flush();
    let dict = db.build();
    crate::build_trace::lap(Phase::Dictionary);
    progress::set_stat(Stat::Terms, dict.term_count());

    progress::begin(Phase::Encode, n, Unit::Statements);
    let mut default_triples = Vec::new();
    let mut named = NamedQuads::new(graphs, &dict);
    for (s, p, o, g) in &quads {
        let t = dict.encode(s, p, o).expect("observed term");
        match g {
            None => default_triples.push(t),
            Some(graph) => named.push(&dict, graph.clone(), t),
        }
        ticker.tick(1);
    }
    drop(ticker);
    crate::build_trace::lap(Phase::Encode);

    // Derive the metadata blob (the Dataset Card) from the raw quads NOW, while
    // they are resident — then DROP them before the memory-heavy pyramid + index
    // phases. On a big build the string quads are the largest working set (every
    // term an owned String, heavily duplicated) and are fully redundant with the
    // dictionary + id-triples once encoded, so freeing them here cuts peak RAM by
    // their whole size. `pyramid_levels` is not known yet (0 in the callback);
    // it is filled into the returned `stats` by `finish_assembly`, and no metadata
    // callback depends on it (the card derives from the quads + term/graph counts).
    let stats = BuildStats {
        statements: quads.len(),
        default_triples: default_triples.len(),
        named_graphs: named.graph_count(),
        terms: dict.term_count() as usize,
        pyramid_levels: 0,
        label_index: opts.label_index,
    };
    let pending = metadata(&stats, &quads);
    crate::build_trace::lap(crate::build_trace::Phase::CardDerive);
    drop(quads);

    finish_assembly(dict, default_triples, named, opts, pending, stats, blobs)
}

/// **Two-pass, low-RAM** assembly: build a `.rete` by **streaming** the input(s)
/// twice instead of holding every parsed quad in memory. `stream` is invoked
/// **twice** and MUST replay the exact same quads in the same order each time —
/// pass 1 observes every term into the dictionary; pass 2 encodes them to
/// id-triples. The raw string quads (every term an owned String, heavily
/// duplicated — by far the largest working set on a big graph) are **never
/// collected**, so peak RAM is bounded by the dictionary + id-triples + index
/// rather than the string-quad multiset. Output is **byte-identical** to
/// [`assemble_dataset_with_opts`] on the same quads (same dictionary, same
/// id-triples in file order, same downstream pipeline).
///
/// The metadata callback derives the Dataset Card from the built dictionary +
/// default-graph id-triples (resolving terms through the dictionary), since the
/// raw quads were never retained. `stream` propagates parse/IO errors.
pub fn assemble_dataset_streaming<S, M: IntoMetadata>(
    stream: S,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    metadata: impl FnOnce(&BuildStats, &Dictionary, &[(u32, u32, u32)]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError>
where
    S: FnMut(&mut dyn FnMut(RawQuad)) -> Result<(), IngestError>,
{
    assemble_dataset_streaming_algo(
        stream,
        with_pyramid,
        with_text_index,
        type_override,
        PyramidAlgo::Louvain,
        metadata,
    )
}

/// Like [`assemble_dataset_streaming`], but selects the community [`PyramidAlgo`]
/// (the streaming, low-RAM build path for `rete build --pyramid-algo …`).
#[allow(clippy::too_many_arguments)]
pub fn assemble_dataset_streaming_algo<S, M: IntoMetadata>(
    stream: S,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    metadata: impl FnOnce(&BuildStats, &Dictionary, &[(u32, u32, u32)]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError>
where
    S: FnMut(&mut dyn FnMut(RawQuad)) -> Result<(), IngestError>,
{
    assemble_dataset_streaming_with_perms(
        stream,
        with_pyramid,
        with_text_index,
        type_override,
        algo,
        crate::index::PermSet::ALL,
        metadata,
    )
}

/// Like [`assemble_dataset_streaming_algo`], but writes only the permutations in
/// `perms` — the two-pass low-RAM twin of [`assemble_dataset_with_perms`].
#[allow(clippy::too_many_arguments)]
pub fn assemble_dataset_streaming_with_perms<S, M: IntoMetadata>(
    stream: S,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    perms: crate::index::PermSet,
    metadata: impl FnOnce(&BuildStats, &Dictionary, &[(u32, u32, u32)]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError>
where
    S: FnMut(&mut dyn FnMut(RawQuad)) -> Result<(), IngestError>,
{
    assemble_dataset_streaming_with_layout(
        stream,
        with_pyramid,
        with_text_index,
        type_override,
        algo,
        perms,
        GraphLayout::PerGraph,
        metadata,
    )
}

/// Like [`assemble_dataset_streaming_with_perms`], storing the named graphs in
/// `graphs` layout — the two-pass low-RAM twin of
/// [`assemble_dataset_with_layout`]. [`GraphLayout::Quad`] with a permutation
/// set other than the 3- or 6-permutation one is an error.
#[allow(clippy::too_many_arguments)]
pub fn assemble_dataset_streaming_with_layout<S, M: IntoMetadata>(
    stream: S,
    with_pyramid: bool,
    with_text_index: impl crate::text_index::IntoTextIndex,
    type_override: Option<&str>,
    algo: PyramidAlgo,
    perms: crate::index::PermSet,
    graphs: GraphLayout,
    metadata: impl FnOnce(&BuildStats, &Dictionary, &[(u32, u32, u32)]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError>
where
    S: FnMut(&mut dyn FnMut(RawQuad)) -> Result<(), IngestError>,
{
    let text_index = crate::text_index::IntoTextIndex::into_text_index(with_text_index);
    let opts = AssembleOptions {
        with_pyramid,
        with_text_index: text_index.is_some(),
        text_index_scope: text_index.as_ref(),
        type_override,
        algo,
        perms,
        graph_layout: graphs,
        ..AssembleOptions::legacy()
    };
    assemble_dataset_streaming_opts(stream, &opts, metadata)
}

/// The two-pass low-RAM twin of [`assemble_dataset_opts`]. A quad-index layout
/// with a permutation set other than the 3- or 6-permutation one is an error.
pub fn assemble_dataset_streaming_opts<S, M: IntoMetadata>(
    mut stream: S,
    opts: &AssembleOptions<'_>,
    metadata: impl FnOnce(&BuildStats, &Dictionary, &[(u32, u32, u32)]) -> M,
) -> Result<(Vec<u8>, BuildStats), IngestError>
where
    S: FnMut(&mut dyn FnMut(RawQuad)) -> Result<(), IngestError>,
{
    let graphs = opts.graph_layout;
    if graphs == GraphLayout::Quad
        && crate::build_record::writes_legacy()
        && crate::quad::check_perms(opts.perms).is_err()
    {
        return Err(IngestError::Io(
            "the quad index needs the 3- or 6-permutation set".into(),
        ));
    }
    // Pass 1: observe every term (the dictionary dedups; the string quads are
    // freed line by line and never collected). With the quad index, graph
    // names are terms too. The stream sets each pass's progress total (the
    // input bytes it will read).
    use crate::build_progress::{self as progress, Stat, Unit};
    use crate::build_trace::Phase;
    progress::begin(Phase::ParseDictionary, None, Unit::None);
    let mut db = DictionaryBuilder::new();
    // Stored files: pass 1 stores each one at its first read, in input order
    // (the external build's order), pass 2 finds the same reference terms.
    let mut blobs = crate::blob::BlobBuf::from_options_with_seal(
        opts.blobs,
        opts.blobs_dir,
        opts.seal.cloned(),
    )
    .map_err(|e| IngestError::Io(e.to_string()))?;
    let mut blob_err: Option<IngestError> = None;
    let r1 = stream(&mut |(s, p, o, g)| {
        if blob_err.is_some() {
            return;
        }
        let o = match blobs.as_mut() {
            Some(b) => match b.try_rewrite_stmt(&s, &p, &o) {
                Ok(Some(t)) => t,
                Ok(None) => o,
                Err(e) => {
                    blob_err = Some(IngestError::Io(e.to_string()));
                    return;
                }
            },
            None => o,
        };
        db.observe(&s, &p, &o);
        if let (GraphLayout::Quad, Some(g)) = (graphs, g) {
            db.observe_graph(&g);
        }
    });
    if let Some(e) = blob_err {
        return Err(e);
    }
    r1?;
    if let Some(m) = blobs.as_ref().and_then(|b| b.refused.message(true)) {
        return Err(IngestError::Io(m));
    }
    let dict = db.build();
    crate::build_trace::lap(Phase::ParseDictionary);
    progress::set_stat(Stat::Terms, dict.term_count());

    // Pass 2: encode each quad to an id-triple, bucketing named graphs.
    progress::begin(Phase::ParseEncode, None, Unit::None);
    let mut default_triples: Vec<(u32, u32, u32)> = Vec::new();
    let mut named = NamedQuads::new(graphs, &dict);
    stream(&mut |(s, p, o, g)| {
        let o = match blobs.as_ref() {
            Some(b) => b.token_of(&p, &o).unwrap_or(o),
            None => o,
        };
        let t = dict.encode(&s, &p, &o).expect("observed term");
        match g {
            None => default_triples.push(t),
            Some(graph) => named.push(&dict, graph, t),
        }
    })?;
    crate::build_trace::lap(crate::build_trace::Phase::ParseEncode);

    let statements = default_triples.len() + named.quad_count();
    let stats = BuildStats {
        statements,
        default_triples: default_triples.len(),
        named_graphs: named.graph_count(),
        terms: dict.term_count() as usize,
        pyramid_levels: 0,
        label_index: opts.label_index,
    };
    let pending = metadata(&stats, &dict, &default_triples);
    crate::build_trace::lap(crate::build_trace::Phase::CardDerive);
    finish_assembly(dict, default_triples, named, opts, pending, stats, blobs)
}

/// The shared tail of every build path: from a finished dictionary + encoded
/// id-triples (default graph + named), build the community pyramid, the optional
/// full-text index, the permutation indexes, and serialize the file image. Takes
/// the id-triples **by value** so they are freed as the permutations consume them.
fn finish_assembly<M: IntoMetadata>(
    dict: Dictionary,
    mut default_triples: Vec<(u32, u32, u32)>,
    named: NamedQuads,
    opts: &AssembleOptions<'_>,
    pending: M,
    mut stats: BuildStats,
    blobs: Option<crate::blob::BlobBuf>,
) -> Result<(Vec<u8>, BuildStats), IngestError> {
    use crate::build_progress::{self as progress, Unit};
    use crate::build_trace::Phase;
    let has_named = named.graph_count() > 0;
    let perms = opts.perms;

    // The pyramid and the full-text index are built FIRST, while the dictionary and
    // the default id-triples are both still resident — both need the two together.
    // The pyramid sees the triples in input order (Louvain is order-sensitive).
    let (meta, levels) = if opts.with_pyramid {
        progress::begin(Phase::Pyramid, None, Unit::None);
        crate::file::build_pyramid_meta_layout(
            &dict,
            &default_triples,
            DEFAULT_TILE_BUDGET,
            opts.type_override,
            opts.algo,
            opts.pyramid_layout,
        )
    } else {
        (Vec::new(), 0)
    };
    stats.pyramid_levels = levels;
    if opts.with_pyramid {
        crate::build_trace::lap(crate::build_trace::Phase::Pyramid);
    }

    // The full-text index over the literals of the requested scope: the
    // default graph's (the only scope before 0.4.0), optionally every named
    // graph's too, optionally only some predicates'.
    let with_text_index = opts
        .with_text_index
        .then(|| opts.text_index_scope.cloned().unwrap_or_default());
    // The named graphs' triples, for an index whose scope covers them: per
    // graph, or (in the quad layout) the quads' `(s, p, o)`, copied only when
    // the scope needs them; the index does not care which graph a word came
    // from.
    let quad_spo: Vec<(u32, u32, u32)>;
    let named_triples: Vec<&[(u32, u32, u32)]> = match &named {
        NamedQuads::PerGraph(m) => m.values().map(Vec::as_slice).collect(),
        NamedQuads::Quad { quads, .. } => {
            quad_spo = if with_text_index
                .as_ref()
                .is_some_and(crate::text_index::TextIndexScope::covers_named_graphs)
            {
                quads.iter().map(|q| (q[1], q[2], q[3])).collect()
            } else {
                Vec::new()
            };
            vec![quad_spo.as_slice()]
        }
    };
    if with_text_index.is_some() {
        progress::begin(Phase::TextIndex, None, Unit::None);
    }
    let text_index = match &with_text_index {
        Some(scope) => crate::text_index::build_section(
            &dict,
            scope,
            &default_triples,
            named_triples.into_iter(),
            crate::file::writer_codec(),
        ),
        None => Vec::new(),
    };
    if with_text_index.is_some() {
        crate::build_trace::lap(crate::build_trace::Phase::TextIndex);
    }
    let text_index_v2 = with_text_index
        .as_ref()
        .is_some_and(crate::text_index::TextIndexScope::is_postings);
    let text_index_partial = !text_index_v2
        && with_text_index
            .as_ref()
            .is_some_and(crate::text_index::TextIndexScope::restricts_predicates);
    let text_index_named = with_text_index
        .as_ref()
        .is_some_and(crate::text_index::TextIndexScope::covers_named_graphs);

    // The LABEL_INDEX and SCHEMA sections are computed over the DEDUPLICATED
    // default graph in SPO order (and the schema's second pass in POS order),
    // the order every index build re-sorts into anyway — which is what lets
    // the memory-bounded build, reading its sorted permutation streams, write
    // the very same bytes. Both need the dictionary, so they run before it is
    // dropped. Without either section the triples stay in input order.
    let mut label_section = Vec::new();
    let mut schema_section = Vec::new();
    let mut spatial_section = Vec::new();
    let mut vector_section = Vec::new();
    if opts.label_index || opts.schema || opts.spatial_index || opts.vector_index.is_some() {
        if opts.label_index || opts.schema {
            progress::begin(Phase::LabelsSchema, None, Unit::None);
        }
        crate::schema_section::sort_dedup_spo(&mut default_triples);
        if opts.label_index {
            let entries = crate::label_index::entries_from_sorted_triples(&dict, &default_triples);
            label_section =
                crate::label_index::encode_section(&entries, crate::file::writer_codec());
        }
        if opts.schema {
            schema_section = crate::schema_section::compute_in_memory(
                &dict,
                &mut default_triples,
                opts.type_override,
            )
            .encode();
        }
        if opts.label_index || opts.schema {
            crate::build_trace::lap(crate::build_trace::Phase::LabelsSchema);
        }
        if opts.spatial_index {
            spatial_section = crate::spatial_index::build_in_ram_carrier(
                &dict,
                &default_triples,
                crate::file::writer_codec(),
            );
        }
        if let Some(vopts) = opts.vector_index {
            vector_section = crate::vector_index::build_in_ram_carrier(
                &dict,
                &default_triples,
                vopts,
                crate::file::writer_codec(),
            )
            .map_err(|e| IngestError::Io(e.to_string()))?;
        }
    }

    // From here the dictionary is only needed for its own serialized bytes. Encode
    // it, capture the header term count, then DROP it before building the
    // permutation indexes — which work purely on id-triples and never touch the
    // dictionary. On a large graph this frees the single biggest resident structure
    // (the dictionary) right when the index sort needs the headroom. The output is
    // byte-for-byte identical to serializing the dictionary inline.
    let codec = crate::file::writer_codec();
    let dict_codec = crate::file::writer_dict_codec();
    progress::begin(Phase::DictionarySection, None, Unit::None);
    let dict_container = crate::file::encode_dict_container(&dict, dict_codec);
    let term_count = dict.term_count();
    // The blind index of sealed literals: the dictionary has their ids now.
    let seal_index = match (&blobs, opts.seal) {
        (Some(b), Some(plan)) if b.sealed_literals > 0 => {
            let slots: Vec<u8> = plan.keys().map(|(s, _)| s).collect();
            crate::seal::build_index(&dict, &slots, |rel| {
                let at = usize::try_from(rel)
                    .map_err(|_| "a sealed item offset is too large".to_string())?;
                let head = b
                    .bytes()
                    .get(at..at.saturating_add(crate::seal::HEADER_LEN))
                    .ok_or_else(|| "a sealed item lies outside the blob section".to_string())?;
                crate::seal::salt_of_stored(head)
            })
            .expect("the in-memory dictionary and blob section are readable")
            .unwrap_or_default()
        }
        _ => Vec::new(),
    };
    let has_quoted_triples = dict.has_quoted_triples();
    let term_order = dict.order();
    drop(dict);
    crate::build_trace::lap(crate::build_trace::Phase::DictionarySection);

    // Build each graph's six permutations one-at-a-time on a large graph (a single
    // permuted copy resident at a time, each sort still parallel) instead of all
    // six concurrently; below the threshold the faster all-permutations-parallel
    // build is used (its 6x transient copy is negligible there). `build_seq` is
    // byte-identical to `build`.
    // Every graph's triples, once per permutation (the quad index's quads
    // once, as it finishes).
    let (per_graph, quad_rows): (u64, u64) = match &named {
        NamedQuads::PerGraph(m) => (m.values().map(|t| t.len() as u64).sum(), 0),
        NamedQuads::Quad { quads, .. } => (0, quads.len() as u64),
    };
    let omit_spo_09 = perms == crate::index::PermSet::POS_OSP;
    assert!(
        !(omit_spo_09 && crate::build_record::writes_legacy()),
        "POS+OSP without SPO requires format 0x09 (--subject-layout shape)"
    );
    let build_perms = if omit_spo_09 {
        crate::index::PermSet::CORE
    } else {
        perms
    };
    let rows = (default_triples.len() as u64 + per_graph) * build_perms.len() as u64 + quad_rows;
    progress::begin(Phase::IndexPermutations, Some(rows), Unit::Records);
    let build_index = |triples: Vec<(u32, u32, u32)>| -> crate::GraphIndex {
        let n = triples.len();
        let b = GraphIndexBuilder::from_triples(triples)
            .with_perms(build_perms)
            .with_progress();
        if n > LOWMEM_TRIPLE_THRESHOLD {
            b.build_seq()
        } else {
            b.build()
        }
    };
    let def = build_index(default_triples);
    // The named graphs: one index per graph, or one quad index for all of them
    // (no per-graph index is ever built on that path).
    let (named_indexes, quad_index): (Vec<(String, crate::GraphIndex)>, _) = match named {
        NamedQuads::PerGraph(named) => (
            named
                .into_iter()
                .map(|(g, ts)| (g, build_index(ts)))
                .collect(),
            None,
        ),
        NamedQuads::Quad { quads, .. } => {
            let n = quads.len() as u64;
            // `0x07` derives every other order from GSPO, so the in-RAM image
            // carries that one; the legacy `0x05` output (a test hook) keeps
            // the file's whole permutation set.
            let q = if crate::build_record::writes_legacy() {
                crate::quad::encode_quad_index(quads, build_perms, codec)
            } else {
                crate::quad::encode_quad_gspo(quads, codec)
            }
            .expect("the quad index needs the 3- or 6-permutation set");
            progress::advance(n);
            (Vec::new(), Some(q))
        }
    };
    let named_quads = match &quad_index {
        Some(q) => q.quad_count,
        None => named_indexes
            .iter()
            .map(|(_, ix)| ix.triple_count() as u64)
            .sum::<u64>(),
    };
    crate::build_trace::lap(crate::build_trace::Phase::IndexPermutations);

    // Only now is the DEDUPLICATED size of the file known: every index sorts and
    // dedups, so an input containing duplicate statements (a harvest that pages
    // with overlapping windows, a merge of overlapping dumps) writes fewer quads
    // than it ingested. `write_dataset_from_parts` stamps exactly this sum into
    // the header, so a metadata payload finalized with it cannot disagree with
    // the header — which is what an embedded Dataset Card used to do.
    let counts = FinalCounts {
        default_triples: def.triple_count() as u64,
        quads: def.triple_count() as u64 + named_quads,
    };
    let blob = pending.into_metadata(counts);
    progress::begin(Phase::Serialize, None, Unit::None);
    // Report what was WRITTEN, not what was read: the returned stats drive the
    // CLI's "wrote …: N quads" line, which described the file, not the input.
    stats.statements = counts.quads as usize;
    stats.default_triples = counts.default_triples as usize;

    let bytes = crate::file::write_dataset_from_parts(
        &dict_container,
        term_count,
        &def,
        match &quad_index {
            Some(q) => crate::file::NamedPart::Quad(q),
            None => crate::file::NamedPart::PerGraph(&named_indexes),
        },
        has_named,
        has_quoted_triples,
        &meta,
        levels,
        &blob,
        &text_index,
        text_index_partial,
        text_index_v2,
        text_index_named,
        dict_codec,
        codec,
        term_order,
    );
    // Kinds 8 and 9 go after everything else: they are outside the content
    // hash, so appending them moves nothing and changes no hash. The blob
    // section rides along the same way, for `finish_in_ram` to carry to `0x08`.
    let blob_section = blobs
        .map(crate::blob::BlobBuf::into_bytes)
        .unwrap_or_default();
    // A sealing build with sealed values names the key slots, for the seal section.
    let seal_section = match (opts.seal, blob_section.is_empty()) {
        (Some(plan), false) => plan.section(),
        _ => Vec::new(),
    };
    let csr_marker = opts
        .csr
        .map(|c| c.to_marker_bytes().to_vec())
        .unwrap_or_default();
    let appended: Vec<(crate::header::SectionKind, &[u8])> = [
        (crate::header::SectionKind::LabelIndex, &label_section[..]),
        (crate::header::SectionKind::Schema, &schema_section[..]),
        (crate::header::BLOB_DATA_05, &blob_section[..]),
        (crate::header::SEAL_05, &seal_section[..]),
        (crate::header::SEAL_INDEX_05, &seal_index[..]),
        (crate::header::SPATIAL_INDEX_05, &spatial_section[..]),
        (crate::header::VECTOR_INDEX_05, &vector_section[..]),
        (crate::header::CSR_OPT_05, &csr_marker[..]),
    ]
    .into_iter()
    .filter(|(k, b)| {
        !b.is_empty()
            || !matches!(
                *k,
                crate::header::BLOB_DATA_05
                    | crate::header::SEAL_05
                    | crate::header::SEAL_INDEX_05
                    | crate::header::SPATIAL_INDEX_05
                    | crate::header::VECTOR_INDEX_05
                    | crate::header::CSR_OPT_05
            )
    })
    .collect();
    let mut bytes = if label_section.is_empty()
        && schema_section.is_empty()
        && blob_section.is_empty()
        && spatial_section.is_empty()
        && vector_section.is_empty()
        && csr_marker.is_empty()
    {
        bytes
    } else {
        crate::file::append_sections(&bytes, &appended)
            .expect("appending to an image this function just wrote")
    };
    if omit_spo_09 {
        bytes[5] |= crate::header::FLAG_OMIT_SPO_09;
    }
    crate::build_trace::lap(crate::build_trace::Phase::Serialize);
    Ok((bytes, stats))
}

/// Above this default-graph triple count, the index is built one permutation at a
/// time (low peak RAM) instead of all six in parallel. Chosen so typical builds
/// keep the faster parallel path while multi-hundred-million-triple graphs stay
/// within a bounded memory budget.
const LOWMEM_TRIPLE_THRESHOLD: usize = 30_000_000;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Rete;

    #[test]
    fn parses_iris_bnodes_literals() {
        let input = r#"
            # a comment
            <http://ex/Alice> <http://ex/knows> <http://ex/Bob> .
            <http://ex/Alice> <http://ex/age> "30"^^<http://www.w3.org/2001/XMLSchema#integer> .
            <http://ex/Bob> <http://ex/label> "Bob"@en .
            _:b0 <http://ex/p> "plain" .
        "#;
        let t = parse(input).unwrap();
        assert_eq!(t.len(), 4);
        assert_eq!(t[0].0, "<http://ex/Alice>");
        assert_eq!(t[0].2, "<http://ex/Bob>");
        assert_eq!(t[1].2, "\"30\"^^<http://www.w3.org/2001/XMLSchema#integer>");
        assert_eq!(t[2].2, "\"Bob\"@en");
        assert_eq!(t[3].0, "_:b0");
        assert_eq!(t[3].2, "\"plain\"");
    }

    #[test]
    fn literal_with_spaces_and_escaped_quote() {
        let input = r#"<http://ex/s> <http://ex/p> "a \"quoted\" phrase here" ."#;
        let t = parse(input).unwrap();
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].2, r#""a \"quoted\" phrase here""#);
    }

    /// RDF-star: a quoted triple whose object is a **language-tagged literal**
    /// sits directly against the closing `>>` with no separating whitespace
    /// (`"name"@fr>>`). The language-tag scan must stop at `>` — a regression
    /// guard for the greedy scan-to-whitespace that swallowed `@fr>>` as the tag.
    #[test]
    fn quoted_triple_langtagged_object() {
        let s = r#"<<<http://ex/sp> <http://ex/name> "Hirondelle rustique"@fr>>"#;
        let (tok, rest) = take_term(s).unwrap();
        assert_eq!(
            tok,
            r#"<<<http://ex/sp> <http://ex/name> "Hirondelle rustique"@fr>>"#
        );
        assert_eq!(rest, "");
        // and it round-trips through a full annotation line
        let line = r#"<<<http://ex/sp> <http://ex/name> "Oreneta vulgar"@ca>> <http://purl.org/dc/terms/source> "Catalogue of Life" ."#;
        let t = parse(line).unwrap();
        assert_eq!(t.len(), 1);
        assert_eq!(
            t[0].0,
            r#"<<<http://ex/sp> <http://ex/name> "Oreneta vulgar"@ca>>"#
        );
        assert_eq!(t[0].2, r#""Catalogue of Life""#);
        // a plain lang-tagged object still terminates at whitespace
        assert_eq!(take_term(r#""x"@pt-BR ."#).unwrap().0, r#""x"@pt-BR"#);
    }

    /// RDF 1.2 triple-term surface `<<( s p o )>>` parses to the SAME canonical
    /// token as the RDF-star `<< s p o >>`, so the two are interoperable (a query
    /// written either way matches data ingested either way).
    #[test]
    fn rdf12_triple_term_same_token_as_rdf_star() {
        let rdf12 = r#"<http://ex/r> <http://ex/p> <<( <http://ex/s> <http://ex/q> "o" )>> ."#;
        let star = r#"<http://ex/r> <http://ex/p> << <http://ex/s> <http://ex/q> "o" >> ."#;
        let a = parse(rdf12).unwrap();
        let b = parse(star).unwrap();
        assert_eq!(a.len(), 1);
        assert_eq!(a[0].2, r#"<<<http://ex/s> <http://ex/q> "o">>"#);
        assert_eq!(
            a[0].2, b[0].2,
            "RDF 1.2 and RDF-star must dedupe to one token"
        );
        // take_term consumes exactly the triple term (nothing left dangling).
        let (tok, rest) =
            take_term(r#"<<( <http://ex/s> <http://ex/q> <http://ex/o> )>>"#).unwrap();
        assert_eq!(tok, "<<<http://ex/s> <http://ex/q> <http://ex/o>>>");
        assert_eq!(rest, "");
    }

    /// Plain Turtle reads under the default surface in every build, with or
    /// without the RDF 1.2 parser.
    #[test]
    fn plain_turtle_reads_under_the_default_surface() {
        assert_eq!(QuotedTripleSurface::default(), QuotedTripleSurface::Rdf12);
        let t = parse_turtle("@prefix ex: <http://ex/> . ex:a ex:p ex:b , ex:c .").unwrap();
        assert_eq!(t.len(), 2);
    }

    /// With the feature, `<< s p o >>` under the default is a reifier and the
    /// notice is raised through an audit; the RDF-star opt-out keeps one term.
    #[cfg(feature = "rdf12-turtle")]
    #[test]
    fn default_turtle_surface_is_rdf12_and_notes_an_undeclared_reifier() {
        let text = "@prefix ex: <http://ex/> . ex:s ex:p << ex:a ex:b ex:c >> .";
        assert_eq!(parse_turtle(text).unwrap().len(), 2);
        let star = parse_turtle_surface(text, QuotedTripleSurface::RdfStar).unwrap();
        assert_eq!(star.len(), 1);

        let mut audit = IriAudit::counting();
        audit.scan_reifier = true;
        parse_statements_audited_surface(text, "ttl", Some(&mut audit), QuotedTripleSurface::Rdf12)
            .unwrap();
        assert!(audit.reifier_notice);
        // The streaming reader raises it from the bytes it reads.
        let mut audit = IriAudit::counting();
        audit.scan_reifier = true;
        stream_reader_audited_surface(
            text.as_bytes(),
            "ttl",
            Some(&mut audit),
            QuotedTripleSurface::Rdf12,
            &mut |_| {},
        )
        .unwrap();
        assert!(audit.reifier_notice);
        // Not asked, or the opt-out, or a directive: nothing.
        let mut audit = IriAudit::counting();
        parse_statements_audited_surface(text, "ttl", Some(&mut audit), QuotedTripleSurface::Rdf12)
            .unwrap();
        assert!(!audit.reifier_notice);
        let declared = format!("VERSION \"1.2\"\n{text}");
        let mut audit = IriAudit::counting();
        audit.scan_reifier = true;
        parse_statements_audited_surface(
            &declared,
            "ttl",
            Some(&mut audit),
            QuotedTripleSurface::Rdf12,
        )
        .unwrap();
        assert!(!audit.reifier_notice);
    }

    /// Without the feature, `<<` is refused by name, never read as RDF-star.
    #[cfg(not(feature = "rdf12-turtle"))]
    #[test]
    fn without_the_feature_rdf12_syntax_is_refused_by_name() {
        let e = parse_turtle("@prefix ex: <http://ex/> . ex:s ex:p << ex:a ex:b ex:c >> .")
            .unwrap_err();
        assert!(matches!(e, IngestError::Rdf12TurtleUnavailable(_)), "{e}");
        assert!(e.to_string().contains("rdf12-turtle"), "{e}");
        // The explicit opt-out still reads RDF-star.
        let star = parse_turtle_surface(
            "@prefix ex: <http://ex/> . ex:s ex:p << ex:a ex:b ex:c >> .",
            QuotedTripleSurface::RdfStar,
        )
        .unwrap();
        assert_eq!(star.len(), 1);
    }

    #[test]
    fn rejects_missing_dot() {
        assert!(parse("<a> <b> <c>").is_err());
    }

    #[test]
    fn parses_quads_with_and_without_graph() {
        let input = "<http://ex/a> <http://ex/p> <http://ex/b> .\n\
                     <http://ex/a> <http://ex/p> <http://ex/c> <http://ex/g> .";
        let q = parse_quads(input).unwrap();
        assert_eq!(q.len(), 2);
        assert_eq!(q[0].3, None); // default graph
        assert_eq!(q[1].3, Some("<http://ex/g>".to_string()));
    }

    #[test]
    fn parse_reader_matches_text_parse() {
        // The streaming reader must produce exactly the same quads as parsing the
        // whole text — including blank/comment skipping, a named graph, and CRLF.
        let nt = "<http://ex/a> <http://ex/p> <http://ex/b> .\r\n\
                  # comment\n\
                  \n\
                  _:b0 <http://ex/q> \"lit\"@en .\n";
        let via_text = parse_statements(nt, "nt").unwrap();
        let via_reader = parse_reader(std::io::Cursor::new(nt), "nt", 0).unwrap();
        assert_eq!(via_text, via_reader);

        let nq = "<http://ex/a> <http://ex/p> <http://ex/b> .\n\
                  <http://ex/a> <http://ex/p> <http://ex/c> <http://ex/g> .\n";
        assert_eq!(
            parse_quads(nq).unwrap(),
            parse_reader(std::io::Cursor::new(nq), "nq", 0).unwrap()
        );
        // Turtle and TriG stream too — that is what lets the external build take a
        // multi-gigabyte `.ttl.gz` without expanding it to N-Triples first. Reading
        // a structured syntax from a reader must agree with parsing its whole text.
        let ttl = "@prefix ex: <http://ex/> .\nex:A ex:knows ex:B , ex:C .\n";
        assert_eq!(
            parse_statements(ttl, "ttl").unwrap(),
            parse_reader(std::io::Cursor::new(ttl), "ttl", 0).unwrap()
        );
        let trig = "@prefix ex: <http://ex/> .\nex:g { ex:A ex:knows ex:B . }\n";
        let streamed = parse_reader(std::io::Cursor::new(trig), "trig", 0).unwrap();
        assert_eq!(parse_statements(trig, "trig").unwrap(), streamed);
        assert_eq!(streamed[0].3.as_deref(), Some("<http://ex/g>"));
        // An unknown format is still a hard error, not a silent guess.
        assert!(parse_reader(std::io::Cursor::new(nt), "jsonld", 0).is_err());
    }

    #[test]
    fn parse_statements_dispatches_by_format() {
        let nt = "<http://ex/a> <http://ex/p> <http://ex/b> .";
        assert_eq!(parse_statements(nt, "nt").unwrap().len(), 1);
        let ttl = "@prefix ex: <http://ex/> .\nex:A ex:knows ex:B , ex:C .";
        assert_eq!(parse_statements(ttl, "ttl").unwrap().len(), 2);
        // N-Triples is a subset of both Turtle and TriG, so the same text parses
        // under all three — and lands in the default graph under each.
        assert_eq!(parse_statements(nt, "trig").unwrap().len(), 1);
        assert!(parse_statements(nt, "trig").unwrap()[0].3.is_none());
        assert!(parse_statements(nt, "jsonld").is_err());
    }

    /// A TriG graph block carries its graph name through as the same canonical
    /// token N-Quads would produce — so the two syntaxes agree on dictionary keys
    /// and a `.trig` shard federates with a `.nq` one.
    #[test]
    fn trig_graph_names_match_nquads() {
        let trig = "@prefix ex: <http://ex/> .\nex:g { ex:a ex:p ex:b . }\nex:a ex:p ex:c .\n";
        let nq = "<http://ex/a> <http://ex/p> <http://ex/b> <http://ex/g> .\n\
                  <http://ex/a> <http://ex/p> <http://ex/c> .\n";
        let mut from_trig = parse_statements(trig, "trig").unwrap();
        let mut from_nq = parse_statements(nq, "nq").unwrap();
        from_trig.sort();
        from_nq.sort();
        assert_eq!(from_trig, from_nq);
    }

    /// RDF/XML (how most OWL ontologies ship) parses to the same canonical tokens,
    /// including the abbreviated typed-node syntax and `rdf:resource` references.
    #[test]
    fn parses_rdfxml_owl() {
        let xml = r#"<?xml version="1.0"?>
            <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
                     xmlns:rdfs="http://www.w3.org/2000/01/rdf-schema#"
                     xmlns:owl="http://www.w3.org/2002/07/owl#">
              <owl:Class rdf:about="http://ex/Dog">
                <rdfs:subClassOf rdf:resource="http://ex/Animal"/>
                <rdfs:label>Dog</rdfs:label>
              </owl:Class>
            </rdf:RDF>"#;
        let triples = parse_rdfxml(xml).unwrap();
        // rdf:type owl:Class, rdfs:subClassOf, rdfs:label = 3 triples.
        assert_eq!(triples.len(), 3);
        assert!(triples.iter().any(|(s, p, o)| s == "<http://ex/Dog>"
            && p == "<http://www.w3.org/2000/01/rdf-schema#subClassOf>"
            && o == "<http://ex/Animal>"));
        // Same data through the format dispatcher (triples → default graph).
        assert_eq!(parse_statements(xml, "rdfxml").unwrap().len(), 3);
        // Malformed XML is a clear RdfXml error, not a silent empty parse.
        assert!(matches!(
            parse_statements("<rdf:RDF><not closed", "rdfxml"),
            Err(IngestError::RdfXml(_))
        ));
    }

    /// Regression coverage for RUSTSEC-2026-0195: namespace declarations from
    /// an untrusted RDF/XML document must not make parsing panic or exhaust the
    /// bounded test process.
    #[test]
    fn rdfxml_namespace_fanout_is_bounded() {
        let declarations = (0..2_000)
            .map(|i| format!(r#" xmlns:p{i}="http://example.test/{i}/""#))
            .collect::<String>();
        let xml = format!(
            r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"{declarations}/>"#
        );
        let result = parse_statements(&xml, "rdfxml");
        assert!(result.is_ok() || result.unwrap_err().to_string().contains("namespace"));
    }

    /// Regression coverage for RUSTSEC-2026-0194: duplicate-name checking must
    /// complete for a large valid start tag without panicking or exhausting the
    /// bounded test process.
    #[test]
    fn rdfxml_attribute_fanout_completes() {
        let attributes = (0..2_000)
            .map(|i| format!(r#" p:a{i}="{i}""#))
            .collect::<String>();
        let xml = format!(
            r#"<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:p="http://example.test/"><rdf:Description rdf:about="http://example.test/s"{attributes}/></rdf:RDF>"#
        );
        assert!(parse_statements(&xml, "rdfxml").is_ok());
    }

    /// Text in, queryable file image out — the whole in-memory build path the
    /// wasm `build()` binding uses, including a named graph.
    #[test]
    fn assemble_dataset_round_trips() {
        let text = "<http://ex/a> <http://ex/knows> <http://ex/b> .\n\
                    <http://ex/b> <http://ex/knows> <http://ex/c> .\n\
                    <http://ex/a> <http://ex/age> \"30\"^^<http://www.w3.org/2001/XMLSchema#integer> .\n\
                    <http://ex/a> <http://ex/p> <http://ex/d> <http://ex/g1> .";
        let quads = parse_statements(text, "nq").unwrap();
        let (bytes, stats) = assemble_dataset(quads, &[]);
        assert_eq!(stats.statements, 4);
        assert_eq!(stats.default_triples, 3);
        assert_eq!(stats.named_graphs, 1);
        assert!(stats.terms >= 7);

        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(
            rete.query(None, Some("<http://ex/knows>"), None).len(),
            2,
            "default-graph pattern query"
        );
        assert_eq!(rete.graph_names(), vec!["<http://ex/g1>"]);
        let out = crate::eval_query(
            &rete,
            "SELECT ?x WHERE { ?x <http://ex/knows> ?y . ?y <http://ex/knows> ?z }",
        )
        .unwrap();
        match out {
            crate::QueryOutput::Select(_, rows) => assert_eq!(rows.len(), 1),
            other => panic!("expected select result, got {other:?}"),
        }
    }

    /// The exact minimal input the playground Build tab uses: two triples, no
    /// literals, no rdf:type, no named graph — the smallest graph that still
    /// builds a community pyramid. (The wasm `build()` panic this guards was a
    /// `std::time::Instant::now()` in the pyramid timing path; native has a clock
    /// so this passes here, while the playground harness exercises the wasm path.)
    #[test]
    fn assemble_minimal_typeless_graph() {
        let text = "<http://ex/A> <http://ex/knows> <http://ex/B> .\n\
                    <http://ex/B> <http://ex/knows> <http://ex/C> .\n";
        let quads = parse_statements(text, "nt").unwrap();
        let (bytes, stats) = assemble_dataset(quads, &[]);
        assert_eq!(stats.default_triples, 2);
        let rete = Rete::open(&bytes).unwrap();
        assert_eq!(rete.query(None, Some("<http://ex/knows>"), None).len(), 2);
    }
}
