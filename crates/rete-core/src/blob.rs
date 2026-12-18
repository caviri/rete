//! The **blob section** (`0x08` data kind 24, [`crate::v06::kind::BLOB_DATA`],
//! header flag [`crate::v06::F_BLOBS`]): files stored in a graph, as raw bytes a
//! reader can range-read.
//!
//! The section is opt-in: `rete build --blobs[=MIN]`, which sets
//! [`crate::ingest::AssembleOptions::blobs`] or
//! [`crate::extbuild::ExternalBuildOptions::blobs`] (both builds write the same
//! file). The build record and the resume fingerprint keep the threshold. An
//! `xsd:base64Binary` literal of at least that many decoded bytes
//! ([`DEFAULT_MIN`] when the flag has no value) is decoded while the build
//! reads it. Its bytes go into the blob section, once per distinct content
//! (BLAKE3), and the dictionary holds a small **reference term**
//! in its place: `"<rel>:<len>:<blake3-128 hex>:<MIME>"^^<https://w3id.org/rete/ns#blob>`.
//! `rel` is the byte offset in the blob section, and the MIME type is sniffed
//! from the content's first bytes, so the decision depends on the data alone.
//!
//! Query answers keep their meaning: the output boundary expands a reference
//! back to the `xsd:base64Binary` literal it came from ([`BlobStore::expand`]),
//! and `STR` and `DATATYPE` see the original literal. Three functions expose the
//! stored file without copying it into the answer:
//!
//! - `<https://w3id.org/rete/fn#blobSize>(?d)`: the decoded size, `xsd:integer`;
//! - `<https://w3id.org/rete/fn#blobType>(?d)`: the sniffed MIME type;
//! - `<https://w3id.org/rete/fn#blobRef>(?d)`: `"off=<absolute file offset>&len=<n>&type=<MIME>"`,
//!   so a client reads the bytes with one HTTP range request, without the
//!   engine on that path: an `<img>`, `<video>` or `<audio>` can stream and seek.
//!
//! **Sealed values** ([`crate::seal`], `rete build --seal-key`) live in the same
//! section: every canonical `xsd:base64Binary` literal is encrypted as one item
//! and the dictionary holds `"<slot>:<rel>:<len>:<mime>"^^rete:sealed`. Without
//! the key that term is the answer; with it the output boundary expands it like
//! a stored file.
//!
//! An inline base64 literal (under the threshold, or a file without the
//! section) answers `blobSize` and `blobType` from its decoded bytes and leaves
//! `blobRef` unbound.

use std::collections::HashMap;
use std::io::{BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use crate::reader::RangeReader;
use crate::seal::{self, SealKey, SealPlan, SealedRef};

/// Datatype of a reference term.
pub const BLOB_DT: &str = "https://w3id.org/rete/ns#blob";
/// Datatype of an external binary file reference (`rete build --blobs-dir <DIR>`).
pub const FILE_DT: &str = "https://w3id.org/rete/ns#file";
/// `xsd:base64Binary`.
pub const XSD_BASE64: &str = "http://www.w3.org/2001/XMLSchema#base64Binary";
/// `blobSize(?d)`.
pub const FN_SIZE: &str = "https://w3id.org/rete/fn#blobSize";
/// `blobType(?d)`.
pub const FN_TYPE: &str = "https://w3id.org/rete/fn#blobType";
/// `blobRef(?d)`.
pub const FN_REF: &str = "https://w3id.org/rete/fn#blobRef";
/// The default threshold: decoded bytes from which a literal becomes a blob.
pub const DEFAULT_MIN: usize = 16 * 1024;
/// Range-chunk size (`256 KiB`) for streaming blob reads and external file ingestion.
pub const STREAM_CHUNK_BYTES: u64 = 256 * 1024;

const REF_TAIL: &str = "\"^^<https://w3id.org/rete/ns#blob>";
const FILE_TAIL: &str = "\"^^<https://w3id.org/rete/ns#file>";
const B64_TAIL: &str = "\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>";

/// The decoded bytes of `o` and their content key, when `o` becomes a blob at
/// threshold `min`: an `xsd:base64Binary` literal in canonical base64 of at
/// least `min` decoded bytes. A non-canonical spelling (line breaks, missing
/// padding) would not come back with the same lexical form, so it stays
/// inline. Both builds decide with this one function.
fn candidate(o: &str, min: usize) -> Option<(Vec<u8>, [u8; 16])> {
    let lex = base64_lexical(o)?;
    if lex.len() / 4 * 3 < min {
        return None;
    }
    let bytes = decode_canonical(lex)?;
    if bytes.len() < min {
        return None;
    }
    let mut key = [0u8; 16];
    key.copy_from_slice(&blake3::hash(&bytes).as_bytes()[..16]);
    Some((bytes, key))
}

/// The bytes of `lex` when it is exactly the canonical padded base64 of them:
/// re-encoding gives `lex` back. Bits left over in the last character, or a
/// different spelling, do not round-trip, so the literal stays as written.
fn decode_canonical(lex: &str) -> Option<Vec<u8>> {
    let bytes = b64_decode(lex)?;
    if b64_encoded_len(bytes.len()) != lex.len() {
        return None;
    }
    let mut again = String::with_capacity(lex.len());
    b64_encode_into(&bytes, &mut again);
    (again == lex).then_some(bytes)
}

/// What a build that seals finds in the statement `(s, p, o)`: a file to seal,
/// a literal to seal, or a value it must refuse.
enum Sealable {
    /// The decoded bytes of a canonical base64Binary object, to seal as a file.
    Bytes(u8, Vec<u8>),
    /// A literal object of a sealed predicate (or a base64 value that is not
    /// canonical), to seal as a literal under this slot.
    Literal(u8),
    NotCanonical,
    InsideQuoted,
    /// An IRI, blank node or quoted triple as the object of a sealed predicate.
    NotLiteral,
}

fn sealable(plan: &SealPlan, s: &str, p: &str, o: &str, has_dir: bool) -> Option<Sealable> {
    if let Some(slot) = plan.slot_of_predicate(p) {
        if let Some(lex) = base64_lexical(o) {
            return Some(match decode_canonical(lex) {
                Some(b) => Sealable::Bytes(slot, b),
                None => Sealable::Literal(slot),
            });
        }
        if o.starts_with('"') {
            return Some(Sealable::Literal(slot));
        }
        return Some(Sealable::NotLiteral);
    }
    if let Some(slot) = plan.base64() {
        if let Some(lex) = base64_lexical(o) {
            return Some(match decode_canonical(lex) {
                Some(b) => Sealable::Bytes(slot, b),
                None => Sealable::NotCanonical,
            });
        }
    }
    // A literal inside a quoted triple is part of the term's text: it cannot
    // be replaced by a reference, so it would stay in the dictionary in clear.
    let quoted = |t: &str| {
        t.starts_with("<<")
            && ((plan.base64().is_some()
                && (t.contains(B64_TAIL) || (has_dir && t.contains(FILE_TAIL))))
                || plan.quoted_names_sealed_predicate(t))
    };
    (quoted(o) || quoted(s)).then_some(Sealable::InsideQuoted)
}

/// The slot that seals the `ns#file` attachment of a statement with predicate
/// `p`: the predicate's slot, else the base64 slot. `None`: stored in clear.
fn file_slot(plan: Option<&SealPlan>, p: &str) -> Option<u8> {
    let plan = plan?;
    plan.slot_of_predicate(p).or(plan.base64())
}

/// Values a sealing build refused, and the first subject: the build fails once
/// it has read everything, with the count.
#[derive(Debug, Default, Clone)]
pub struct Refused {
    /// Canonical-base64 failures.
    pub not_canonical: u64,
    /// base64Binary literals (or sealed predicates) inside quoted triples.
    pub inside_quoted: u64,
    /// Objects of sealed predicates that are not literals.
    pub not_literal: u64,
    /// Subject of the first one.
    pub first_subject: Option<String>,
    /// Predicate of the first object that was not a literal.
    pub first_predicate: Option<String>,
}

impl Refused {
    fn note(&mut self, s: &str, p: &str, kind: &Sealable) {
        match kind {
            Sealable::NotCanonical => self.not_canonical += 1,
            Sealable::InsideQuoted => self.inside_quoted += 1,
            Sealable::NotLiteral => {
                self.not_literal += 1;
                if self.first_predicate.is_none() {
                    self.first_predicate = Some(p.to_string());
                }
            }
            Sealable::Bytes(..) | Sealable::Literal(_) => return,
        }
        if self.first_subject.is_none() {
            self.first_subject = Some(s.to_string());
        }
    }

    /// The message of the build error, `None` when nothing was refused.
    /// `complete`: the whole input was read, so the count is final; a
    /// checkpoint that stops the build earlier gives a lower bound.
    pub fn message(&self, complete: bool) -> Option<String> {
        let n = self.not_canonical + self.inside_quoted + self.not_literal;
        if n == 0 {
            return None;
        }
        let n = if complete {
            n.to_string()
        } else {
            format!("at least {n}")
        };
        let mut why = Vec::new();
        if self.not_canonical > 0 {
            why.push(format!(
                "{} not in canonical base64 (line breaks, missing padding or stray bits)",
                self.not_canonical
            ));
        }
        if self.inside_quoted > 0 {
            why.push(format!(
                "{} inside a quoted triple, where it cannot be replaced",
                self.inside_quoted
            ));
        }
        if self.not_literal > 0 {
            return Some(format!(
                "--seal-predicate: {n} value(s) cannot be sealed: the predicate {} has an IRI, blank node or quoted triple as an object, and only literals can be sealed; the first is on subject {}. Leaving them in clear would break the promise of --seal-predicate, so the build stops{}",
                self.first_predicate.as_deref().unwrap_or("?"),
                self.first_subject.as_deref().unwrap_or("?"),
                if why.is_empty() {
                    String::new()
                } else {
                    format!(" (and {})", why.join("; "))
                }
            ));
        }
        Some(format!(
            "--seal-key: {n} xsd:base64Binary literal(s) cannot be sealed ({}); the first is on subject {}. Leaving them in clear would break the promise of --seal-key, so the build stops",
            why.join("; "),
            self.first_subject.as_deref().unwrap_or("?")
        ))
    }
}

fn new_ref_meta(rel: u64, len: u64, head: &[u8], key: &[u8; 16]) -> BlobRef {
    BlobRef {
        rel,
        len,
        hash: key.iter().map(|b| format!("{b:02x}")).collect(),
        mime: sniff(head).to_string(),
    }
}

fn new_ref(rel: u64, bytes: &[u8], key: &[u8; 16]) -> BlobRef {
    new_ref_meta(rel, bytes.len() as u64, bytes, key)
}

/// The still-escaped lexical form of a `"relative/path"^^<https://w3id.org/rete/ns#file>`
/// literal token.
pub fn file_lexical(t: &str) -> Option<&str> {
    t.strip_prefix('"')?.strip_suffix(FILE_TAIL)
}

/// Canonicalize `--blobs-dir <DIR>` and verify it is an existing directory.
pub fn canonicalize_blobs_dir(dir: &Path) -> std::io::Result<PathBuf> {
    let canon = std::fs::canonicalize(dir).map_err(|e| {
        std::io::Error::new(e.kind(), format!("--blobs-dir {}: {e}", dir.display()))
    })?;
    let meta = std::fs::metadata(&canon).map_err(|e| {
        std::io::Error::new(e.kind(), format!("--blobs-dir {}: {e}", dir.display()))
    })?;
    if !meta.is_dir() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("--blobs-dir {} is not a directory", dir.display()),
        ));
    }
    Ok(canon)
}

/// Validate and resolve a relative `ns#file` literal body against an already
/// canonicalized `--blobs-dir`, strictly rejecting `..`, absolute/prefixed
/// paths, NUL bytes, and symlink escapes outside `canonical_dir`.
pub fn resolve_blob_file(canonical_dir: &Path, escaped_body: &str) -> std::io::Result<PathBuf> {
    use std::io::{Error, ErrorKind};

    let rel = crate::terms::unescape_literal(escaped_body);
    if rel.is_empty() || rel.contains('\0') {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            format!("invalid ns#file path {rel:?}: path must be non-empty and contain no NUL"),
        ));
    }
    if rel.starts_with('/')
        || rel.starts_with('\\')
        || rel.contains(':')
        || Path::new(&rel).is_absolute()
    {
        return Err(Error::new(
            ErrorKind::PermissionDenied,
            format!("refusing ns#file path {rel:?}: absolute or prefixed path outside --blobs-dir"),
        ));
    }
    for seg in rel.split(['/', '\\']) {
        if seg == ".." {
            return Err(Error::new(
                ErrorKind::PermissionDenied,
                format!("refusing ns#file path {rel:?}: path traversal ('..') outside --blobs-dir"),
            ));
        }
    }
    let mut clean_rel = PathBuf::new();
    for comp in Path::new(&rel).components() {
        match comp {
            Component::Normal(part) => clean_rel.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(Error::new(
                    ErrorKind::PermissionDenied,
                    format!(
                        "refusing ns#file path {rel:?}: path traversal or non-relative component outside --blobs-dir"
                    ),
                ));
            }
        }
    }
    if clean_rel.as_os_str().is_empty() {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            format!("invalid ns#file path {rel:?}: resolves to directory root, not a file"),
        ));
    }
    let joined = canonical_dir.join(&clean_rel);
    let target = std::fs::canonicalize(&joined)
        .map_err(|e| Error::new(e.kind(), format!("ns#file {rel:?}: {e}")))?;
    if !target.starts_with(canonical_dir) {
        return Err(Error::new(
            ErrorKind::PermissionDenied,
            format!("refusing ns#file path {rel:?}: symlink or target escapes --blobs-dir"),
        ));
    }
    let meta = std::fs::metadata(&target)
        .map_err(|e| Error::new(e.kind(), format!("ns#file {rel:?}: {e}")))?;
    if !meta.is_file() {
        return Err(Error::new(
            ErrorKind::InvalidInput,
            format!("ns#file {rel:?}: not a regular file"),
        ));
    }
    Ok(target)
}

struct HashedFile {
    file: std::fs::File,
    total: u64,
    head: [u8; SNIFF_HEAD],
    head_len: usize,
    key: [u8; 16],
}

fn stream_hash_file(path: &Path) -> std::io::Result<HashedFile> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES as usize];
    let mut head = [0u8; SNIFF_HEAD];
    let mut head_len = 0usize;
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        if head_len < head.len() {
            let take = (head.len() - head_len).min(n);
            head[head_len..head_len + take].copy_from_slice(&buf[..take]);
            head_len += take;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    let mut key = [0u8; 16];
    key.copy_from_slice(&hasher.finalize().as_bytes()[..16]);
    Ok(HashedFile {
        file,
        total,
        head,
        head_len,
        key,
    })
}

/// The in-memory build's blob section: the decisions of [`BlobSpill`], with the
/// bytes kept in memory. Blobs are laid out in the order their literals are
/// first read, as the external build lays them out, so the two builds give the
/// same file.
#[derive(Debug, Default)]
pub struct BlobBuf {
    bytes: Vec<u8>,
    seen: HashMap<[u8; 16], BlobRef>,
    /// Sealed items by (slot, item flags, item salt).
    seen_sealed: HashMap<(u8, u8, [u8; 16]), SealedRef>,
    seal: Option<SealPlan>,
    /// What a sealing build refused.
    pub refused: Refused,
    min: Option<usize>,
    dir: Option<PathBuf>,
    /// `ns#file` tokens by (seal slot, escaped path): one path is another
    /// value under a sealed predicate than under an open one.
    file_tokens: HashMap<(Option<u8>, String), String>,
    /// Distinct blobs stored.
    pub blobs: u64,
    /// Literals that pointed at a blob already stored.
    pub dedup: u64,
    /// Distinct sealed literals stored (the blind index lists them).
    pub sealed_literals: u64,
}

impl BlobBuf {
    /// Literals of at least `min` decoded bytes become blobs.
    pub fn new(min: usize) -> Self {
        BlobBuf {
            min: Some(min.max(1)),
            ..Default::default()
        }
    }

    /// Seal what `plan` names, whatever its size ([`crate::seal`]). With
    /// `--blobs-dir`, an `ns#file` attachment is a file value like a base64
    /// one: sealed under its predicate's slot, else under the base64 slot.
    pub fn with_seal(mut self, plan: SealPlan) -> Self {
        self.seal = Some(plan);
        self
    }

    /// Does this buffer seal?
    pub fn seals(&self) -> bool {
        self.seal.is_some()
    }

    /// The bytes of the section so far.
    pub fn bytes(&self) -> &[u8] {
        &self.bytes
    }

    /// Build a [`BlobBuf`] when either `--blobs[=MIN]` or `--blobs-dir <DIR>` is enabled.
    pub fn from_options(min: Option<usize>, dir: Option<&Path>) -> std::io::Result<Option<Self>> {
        Self::from_options_with_seal(min, dir, None)
    }

    /// Build a [`BlobBuf`] when any of `--blobs[=MIN]`, `--blobs-dir <DIR>`, or
    /// a seal plan (`--seal-key`) is enabled.
    pub fn from_options_with_seal(
        min: Option<usize>,
        dir: Option<&Path>,
        seal: Option<SealPlan>,
    ) -> std::io::Result<Option<Self>> {
        if min.is_none() && dir.is_none() && seal.is_none() {
            return Ok(None);
        }
        let canon_dir = match dir {
            Some(d) => Some(canonicalize_blobs_dir(d)?),
            None => None,
        };
        Ok(Some(BlobBuf {
            min: min.map(|m| m.max(1)),
            dir: canon_dir,
            seal,
            ..Default::default()
        }))
    }

    fn put_sealed(&mut self, slot: u8, flags: u8, plain: &[u8], mime: String) -> String {
        let plan = self.seal.as_ref().expect("sealing");
        let key = plan.key(slot).expect("a validated plan has the key");
        let salt = key.item_salt(plain);
        if let Some(r) = self.seen_sealed.get(&(slot, flags, salt)) {
            self.dedup += 1;
            return r.token();
        }
        let rel = self.bytes.len() as u64;
        self.bytes
            .extend_from_slice(&seal::seal_item_flags(key, slot, flags, rel, plain));
        self.blobs += 1;
        if flags & seal::FLAG_LITERAL != 0 {
            self.sealed_literals += 1;
        }
        let r = SealedRef {
            slot,
            rel,
            len: plain.len() as u64,
            mime,
        };
        let t = r.token();
        self.seen_sealed.insert((slot, flags, salt), r);
        t
    }

    fn store_bytes(&mut self, bytes: &[u8], key: [u8; 16]) -> String {
        if let Some(r) = self.seen.get(&key) {
            self.dedup += 1;
            return r.token();
        }
        let r = new_ref(self.bytes.len() as u64, bytes, &key);
        self.bytes.extend_from_slice(bytes);
        self.blobs += 1;
        let t = r.token();
        self.seen.insert(key, r);
        t
    }

    /// Fallible rewrite supporting `xsd:base64Binary` (`min`), the seal plan, and
    /// external `ns#file` attachments (`--blobs-dir`).
    pub fn try_rewrite(&mut self, o: &str) -> std::io::Result<Option<String>> {
        self.try_rewrite_stmt("", "", o)
    }

    /// [`try_rewrite`](Self::try_rewrite) of the object of the statement `(s, p, _)`:
    /// a sealing buffer needs the predicate to know the slot, and the subject to
    /// name a value it refuses.
    pub fn try_rewrite_stmt(
        &mut self,
        s: &str,
        p: &str,
        o: &str,
    ) -> std::io::Result<Option<String>> {
        if let Some(canon_dir) = self.dir.as_deref() {
            if let Some(escaped_body) = file_lexical(o) {
                let target = resolve_blob_file(canon_dir, escaped_body)?;
                let slot = file_slot(self.seal.as_ref(), p);
                let tok = if let Some(slot) = slot {
                    let file_bytes = std::fs::read(&target)?;
                    let mime = sniff(&file_bytes).to_string();
                    self.put_sealed(slot, 0, &file_bytes, mime)
                } else {
                    let HashedFile {
                        mut file,
                        total,
                        head,
                        head_len,
                        key,
                    } = stream_hash_file(&target)?;
                    if let Some(r) = self.seen.get(&key) {
                        self.dedup += 1;
                        r.token()
                    } else {
                        let cap = usize::try_from(total).map_err(|_| {
                            std::io::Error::new(
                                std::io::ErrorKind::InvalidInput,
                                "ns#file exceeds addressable in-RAM size; use --memory-budget-mb",
                            )
                        })?;
                        file.seek(SeekFrom::Start(0))?;
                        let r =
                            new_ref_meta(self.bytes.len() as u64, total, &head[..head_len], &key);
                        self.bytes.reserve(cap);
                        let copied = std::io::copy(&mut file, &mut self.bytes)?;
                        if copied != total {
                            return Err(std::io::Error::new(
                                std::io::ErrorKind::UnexpectedEof,
                                "ns#file changed size during build",
                            ));
                        }
                        self.blobs += 1;
                        let t = r.token();
                        self.seen.insert(key, r);
                        t
                    }
                };
                self.file_tokens
                    .entry((slot, escaped_body.to_string()))
                    .or_insert_with(|| tok.clone());
                return Ok(Some(tok));
            }
        }
        if let Some(plan) = &self.seal {
            if let Some(k) = sealable(plan, s, p, o, self.dir.is_some()) {
                return Ok(match k {
                    Sealable::Bytes(slot, b) => {
                        Some(self.put_sealed(slot, 0, &b, sniff(&b).to_string()))
                    }
                    Sealable::Literal(slot) => Some(self.put_sealed(
                        slot,
                        seal::FLAG_LITERAL,
                        &seal::literal_plaintext(o),
                        seal::LITERAL_MIME.to_string(),
                    )),
                    other => {
                        self.refused.note(s, p, &other);
                        None
                    }
                });
            }
        }
        let Some(min) = self.min else {
            return Ok(None);
        };
        let Some((bytes, key)) = candidate(o, min) else {
            return Ok(None);
        };
        Ok(Some(self.store_bytes(&bytes, key)))
    }

    /// As [`BlobSpill::rewrite`]: the reference token that replaces `o`, its
    /// bytes stored once per content, or `None` when `o` stays as it is.
    pub fn rewrite(&mut self, o: &str) -> Option<String> {
        self.rewrite_stmt("", "", o)
    }

    /// [`rewrite`](Self::rewrite) of the object of the statement `(s, p, _)`: a
    /// sealing buffer needs the predicate to know the slot, and the subject to
    /// name a value it refuses. An `ns#file` that cannot be read panics; the
    /// build calls [`try_rewrite_stmt`](Self::try_rewrite_stmt).
    pub fn rewrite_stmt(&mut self, s: &str, p: &str, o: &str) -> Option<String> {
        self.try_rewrite_stmt(s, p, o)
            .unwrap_or_else(|e| panic!("{e}"))
    }

    /// The token [`BlobBuf::rewrite_stmt`] gave `o` of a statement with
    /// predicate `p`, without storing anything: for a second read of the same
    /// input.
    pub fn token_of(&self, p: &str, o: &str) -> Option<String> {
        if self.dir.is_some() {
            if let Some(escaped_body) = file_lexical(o) {
                let slot = file_slot(self.seal.as_ref(), p);
                return self
                    .file_tokens
                    .get(&(slot, escaped_body.to_string()))
                    .cloned();
            }
        }
        if let Some(plan) = &self.seal {
            if let Some(k) = sealable(plan, "", p, o, self.dir.is_some()) {
                let (slot, flags, plain) = match k {
                    Sealable::Bytes(slot, b) => (slot, 0, b),
                    Sealable::Literal(slot) => {
                        (slot, seal::FLAG_LITERAL, seal::literal_plaintext(o))
                    }
                    _ => return None,
                };
                let key = plan.key(slot)?;
                return self
                    .seen_sealed
                    .get(&(slot, flags, key.item_salt(&plain)))
                    .map(SealedRef::token);
            }
        }
        let min = self.min?;
        let (_, key) = candidate(o, min)?;
        self.seen.get(&key).map(BlobRef::token)
    }

    /// Bytes stored.
    pub fn len(&self) -> u64 {
        self.bytes.len() as u64
    }

    /// Whether nothing was stored.
    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    /// The section's bytes.
    pub fn into_bytes(self) -> Vec<u8> {
        self.bytes
    }
}

/// A reference term, parsed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobRef {
    /// Offset in the blob section.
    pub rel: u64,
    /// Length in bytes.
    pub len: u64,
    /// BLAKE3-128 of the bytes, hex.
    pub hash: String,
    /// Sniffed MIME type.
    pub mime: String,
}

impl BlobRef {
    /// The reference's lexical form.
    pub fn lexical(&self) -> String {
        format!("{}:{}:{}:{}", self.rel, self.len, self.hash, self.mime)
    }

    /// The reference as an N-Triples literal token.
    pub fn token(&self) -> String {
        format!("\"{}{}", self.lexical(), REF_TAIL)
    }

    /// Parse a literal token; `None` unless it is a reference term.
    pub fn parse_token(t: &str) -> Option<BlobRef> {
        let body = t.strip_prefix('"')?.strip_suffix(REF_TAIL)?;
        let mut it = body.splitn(4, ':');
        Some(BlobRef {
            rel: it.next()?.parse().ok()?,
            len: it.next()?.parse().ok()?,
            hash: it.next()?.to_string(),
            mime: it.next()?.to_string(),
        })
    }
}

/// Is this term token a reference term?
pub fn is_blob_token(t: &str) -> bool {
    t.ends_with(REF_TAIL)
}

/// Is this term token a stored file's reference, open or sealed?
pub fn is_ref_token(t: &str) -> bool {
    is_blob_token(t) || seal::is_sealed_token(t)
}

/// The plaintext length and MIME type a reference term carries, open or sealed.
/// A sealed literal is not a file: it has neither.
pub fn ref_len_mime(t: &str) -> Option<(u64, String)> {
    if let Some(r) = BlobRef::parse_token(t) {
        return Some((r.len, r.mime));
    }
    SealedRef::parse_token(t)
        .filter(|r| !r.is_literal())
        .map(|r| (r.len, r.mime))
}

/// The lexical form of an inline `xsd:base64Binary` literal token.
pub fn base64_lexical(t: &str) -> Option<&str> {
    t.strip_prefix('"')?.strip_suffix(B64_TAIL)
}

/// A small least-recently-used cache of opened sealed literals, by the item's
/// offset (one per term).
struct LiteralCache {
    map: HashMap<(u8, u64), (u64, Arc<str>)>,
    tick: u64,
}

/// Opened literals kept per file.
const LITERAL_CACHE: usize = 8192;

impl LiteralCache {
    fn get(&mut self, slot: u8, rel: u64) -> Option<Arc<str>> {
        self.tick += 1;
        let t = self.tick;
        self.map.get_mut(&(slot, rel)).map(|e| {
            e.0 = t;
            e.1.clone()
        })
    }

    fn put(&mut self, slot: u8, rel: u64, v: Arc<str>) {
        if self.map.len() >= LITERAL_CACHE {
            // drop the least recently used quarter
            let mut ticks: Vec<u64> = self.map.values().map(|e| e.0).collect();
            ticks.sort_unstable();
            let cut = ticks[ticks.len() / 4];
            self.map.retain(|_, e| e.0 > cut);
        }
        self.tick += 1;
        self.map.insert((slot, rel), (self.tick, v));
    }
}

/// The keys of a sealed file's slots, as opened.
struct SealState {
    slots: Vec<seal::Slot>,
    keys: std::sync::RwLock<HashMap<u8, SealKey>>,
    /// The first item of this file that failed to open.
    error: std::sync::Mutex<Option<String>>,
    literals: std::sync::Mutex<LiteralCache>,
    ahead: std::sync::Mutex<ReadAhead>,
}

/// Read-ahead for sealed items. A scan over a sealed column reads the items of a
/// column in the order of its subjects, which is not their order in the file, so
/// the 64 KiB blocks of the reader below are fetched one request each. After a few
/// reads that miss, a section small enough to hold whole (at most
/// [`AHEAD_SECTION_MAX`]) is read in [`AHEAD_WINDOW`] pieces and kept, so a scan
/// costs `section / window` requests and never reads a byte twice. A lookup that
/// touches an item or two never starts it; a bigger section keeps the plain reads.
#[derive(Default)]
struct ReadAhead {
    misses: u32,
    windows: HashMap<u64, Arc<Vec<u8>>>,
}

/// Bytes of one read-ahead window.
const AHEAD_WINDOW: u64 = 1 << 20;
/// The largest blob section read-ahead holds (32 windows).
const AHEAD_SECTION_MAX: u64 = 32 << 20;
/// Direct reads before read-ahead starts.
const AHEAD_AFTER: u32 = 8;

/// The blob section of an open file.
#[derive(Clone)]
pub struct BlobStore {
    reader: Arc<dyn RangeReader + Send + Sync>,
    offset: u64,
    len: u64,
    seal: Option<Arc<SealState>>,
    /// The blind index of a file with sealed literals (data kind 31).
    index: Option<seal::SealIndex>,
    /// The predicates whose literal objects the file seals.
    predicates: Arc<std::collections::HashSet<String>>,
}

impl std::fmt::Debug for BlobStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobStore")
            .field("offset", &self.offset)
            .field("len", &self.len)
            .field("sealed", &self.seal.is_some())
            .finish()
    }
}

impl BlobStore {
    /// The section at absolute `offset`, `len` bytes, read through `reader`.
    pub fn new(reader: Arc<dyn RangeReader + Send + Sync>, offset: u64, len: u64) -> Self {
        BlobStore {
            reader,
            offset,
            len,
            seal: None,
            index: None,
            predicates: Arc::default(),
        }
    }

    /// The file is sealed: its seal section lists these slots. Keys are given
    /// with [`set_keys`](Self::set_keys).
    pub fn with_slots(mut self, slots: Vec<seal::Slot>) -> Self {
        self.seal = Some(Arc::new(SealState {
            slots,
            keys: std::sync::RwLock::new(HashMap::new()),
            error: std::sync::Mutex::new(None),
            literals: std::sync::Mutex::new(LiteralCache {
                map: HashMap::new(),
                tick: 0,
            }),
            ahead: std::sync::Mutex::new(ReadAhead::default()),
        }));
        self
    }

    /// The predicates the file seals the literal objects of (`<iri>` tokens),
    /// from its seal section.
    pub fn with_sealed_predicates(mut self, predicates: &[(String, u8)]) -> Self {
        self.predicates = Arc::new(predicates.iter().map(|(p, _)| p.clone()).collect());
        self
    }

    /// Does the file seal the literal objects of this predicate (`<iri>`)?
    pub fn is_sealed_predicate(&self, predicate: &str) -> bool {
        self.predicates.contains(predicate)
    }

    /// The file has sealed literals: this is its blind index.
    pub fn with_index(mut self, index: seal::SealIndex) -> Self {
        self.index = Some(index);
        self
    }

    /// The blind index, when the file has sealed literals.
    pub fn index(&self) -> Option<&seal::SealIndex> {
        self.index.as_ref()
    }

    /// The `(slot, key)` pairs that were given, by slot.
    pub fn keys(&self) -> Vec<(u8, SealKey)> {
        let Some(s) = &self.seal else {
            return Vec::new();
        };
        let mut v: Vec<(u8, SealKey)> = s
            .keys
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|(k, v)| (*k, *v))
            .collect();
        v.sort_unstable_by_key(|(s, _)| *s);
        v
    }

    /// What the blind index says about the literal `token`: for each slot a key was
    /// given for, the object id its entry for that value names, found by the item
    /// salt without decrypting anything. **Not authenticated**: the index is plain
    /// data, so the caller checks each hit against the term it names
    /// ([`crate::Dictionary::node_of_sealed_literal`] does). A read error is
    /// noted as damage.
    pub fn index_candidates(&self, token: &str) -> Vec<(u8, u32)> {
        let Some(index) = self.index.as_ref() else {
            return Vec::new();
        };
        if !token.starts_with('"') || seal::is_sealed_token(token) {
            return Vec::new();
        }
        let mut out = Vec::new();
        for (slot, key) in self.keys() {
            if !index.has_slot(slot) {
                continue;
            }
            match index.lookup(slot, &seal::literal_salt(&key, token)) {
                Ok(Some(id)) => out.push((slot, id)),
                Ok(None) => {}
                Err(e) => self.note_damage(format!("seal index: cannot be read: {e}")),
            }
        }
        out
    }

    /// Record damage found in this file (the first one is kept), by the same
    /// channel as an item that does not open: the CLI fails at the end, naming it.
    pub fn note_damage(&self, msg: String) {
        if let Some(s) = &self.seal {
            let mut g = s.error.lock().unwrap_or_else(|x| x.into_inner());
            if g.is_none() {
                *g = Some(msg.clone());
            }
        }
        seal::note_open_error(msg);
    }

    /// The key slots of a sealed file, empty otherwise.
    pub fn slots(&self) -> &[seal::Slot] {
        self.seal.as_ref().map_or(&[], |s| &s.slots)
    }

    /// Give the store keys: each is matched by key id to a slot. With `strict`,
    /// a key that matches no slot is an error naming its id.
    pub fn set_keys(&self, keys: &[SealKey], strict: bool) -> Result<(), String> {
        let slots = self.slots();
        let matched = seal::match_keys(slots, keys, strict)?;
        if let Some(s) = &self.seal {
            *s.keys.write().unwrap_or_else(|e| e.into_inner()) = matched;
        }
        Ok(())
    }

    /// The first sealed item of this file that failed to open, once.
    pub fn take_error(&self) -> Option<String> {
        let s = self.seal.as_ref()?;
        s.error.lock().unwrap_or_else(|x| x.into_inner()).take()
    }

    /// The key given for `slot`, if any.
    pub fn key_for_slot(&self, slot: u8) -> Option<SealKey> {
        self.key_of(slot)
    }

    /// The key of `slot`, if one was given.
    fn key_of(&self, slot: u8) -> Option<SealKey> {
        let s = self.seal.as_ref()?;
        s.keys
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .get(&slot)
            .copied()
    }

    /// Is there a key for the slot of this sealed term?
    pub fn has_key_for(&self, t: &str) -> bool {
        SealedRef::parse_token(t).is_some_and(|r| self.key_of(r.slot).is_some())
    }

    /// The absolute file range of a sealed item: offset and stored length.
    pub fn sealed_range(&self, r: &SealedRef) -> Option<(u64, u64)> {
        let end = r.rel.checked_add(r.stored_len()?)?;
        (end <= self.len).then_some((self.offset + r.rel, r.stored_len()?))
    }

    /// Read `len` bytes at absolute `off` of the blob section, through the
    /// read-ahead windows once a scan has started.
    fn read_item(&self, off: u64, len: u64) -> std::io::Result<Vec<u8>> {
        let Some(state) = &self.seal else {
            return self.reader.read_at(off, len);
        };
        let mut a = state.ahead.lock().unwrap_or_else(|e| e.into_inner());
        let rel = off.saturating_sub(self.offset);
        let w = rel / AHEAD_WINDOW;
        let spans = (rel + len).saturating_sub(1) / AHEAD_WINDOW != w;
        if self.len > AHEAD_SECTION_MAX || spans || len == 0 {
            return self.reader.read_at(off, len);
        }
        if a.misses < AHEAD_AFTER && !a.windows.contains_key(&w) {
            a.misses += 1;
            return self.reader.read_at(off, len);
        }
        if let std::collections::hash_map::Entry::Vacant(slot) = a.windows.entry(w) {
            let start = w * AHEAD_WINDOW;
            let n = AHEAD_WINDOW.min(self.len.saturating_sub(start));
            slot.insert(Arc::new(self.reader.read_at(self.offset + start, n)?));
        }
        let buf = &a.windows[&w];
        let lo = (rel - w * AHEAD_WINDOW) as usize;
        buf.get(lo..lo + len as usize)
            .map(<[u8]>::to_vec)
            .ok_or_else(|| std::io::Error::other("sealed item outside its read-ahead window"))
    }

    /// Open a sealed item with the key of its slot: `None` without a key;
    /// `Some(Err)` when the item does not open. For a sealed literal the bytes
    /// are the padded plaintext ([`seal::literal_plaintext`]); [`Self::open_literal`]
    /// gives the token.
    pub fn open_sealed(&self, r: &SealedRef) -> Option<Result<Vec<u8>, String>> {
        let key = self.key_of(r.slot)?;
        let at = format!("sealed item at slot {} offset {}", r.slot, r.rel);
        let Some((off, len)) = self.sealed_range(r) else {
            return Some(Err(format!("{at}: outside the blob section")));
        };
        let stored = match self.read_item(off, len) {
            Ok(b) => b,
            Err(e) => return Some(Err(format!("{at}: {e}"))),
        };
        match seal::ItemHeader::parse(&stored) {
            Ok(h) if h.flags != r.flags() => {
                return Some(Err(format!(
                    "{at}: the item is a {} but its term says a {}",
                    if h.flags & seal::FLAG_LITERAL != 0 {
                        "literal"
                    } else {
                        "file"
                    },
                    if r.is_literal() { "literal" } else { "file" }
                )))
            }
            Ok(_) => {}
            Err(e) => return Some(Err(format!("{at}: {e}"))),
        }
        Some(match seal::open_item(&key, r.slot, r.rel, &stored) {
            Ok(p) if p.len() as u64 == r.len => Ok(p),
            Ok(_) => Err(format!("{at}: the length differs from the term's")),
            Err(e) => Err(format!("{at}: {e}")),
        })
    }

    /// The N-Triples token a sealed literal holds, opened with the key of its
    /// slot and kept in a small cache: `None` without a key (or for a file item).
    pub fn open_literal(&self, r: &SealedRef) -> Option<Result<Arc<str>, String>> {
        if !r.is_literal() {
            return None;
        }
        let state = self.seal.as_ref()?;
        self.key_of(r.slot)?;
        if let Some(hit) = state
            .literals
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(r.slot, r.rel)
        {
            return Some(Ok(hit));
        }
        let plain = match self.open_sealed(r)? {
            Ok(p) => p,
            Err(e) => return Some(Err(e)),
        };
        Some(match seal::parse_literal_plaintext(&plain) {
            // a sealed literal holds a literal token: anything else is a damaged item
            Ok(tok) if !tok.starts_with('"') => Err(format!(
                "sealed item at slot {} offset {}: the plaintext is not a literal token",
                r.slot, r.rel
            )),
            Ok(tok) => {
                let tok: Arc<str> = Arc::from(tok);
                state
                    .literals
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .put(r.slot, r.rel, tok.clone());
                Ok(tok)
            }
            Err(e) => Err(format!(
                "sealed item at slot {} offset {}: {e}",
                r.slot, r.rel
            )),
        })
    }

    /// Absolute file offset of the section.
    pub fn offset(&self) -> u64 {
        self.offset
    }

    /// Section length.
    pub fn len(&self) -> u64 {
        self.len
    }

    /// Whether the section is empty.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The absolute file range of a reference, checked against the section.
    pub fn range(&self, r: &BlobRef) -> Option<(u64, u64)> {
        let end = r.rel.checked_add(r.len)?;
        (end <= self.len).then_some((self.offset + r.rel, r.len))
    }

    /// The bytes of a reference.
    pub fn read(&self, r: &BlobRef) -> Option<Vec<u8>> {
        let (at, len) = self.range(r)?;
        self.reader.read_at(at, len).ok()
    }

    /// A sealed-literal reference term expanded to the literal token it stands
    /// for; `None` for any other term (a sealed file included), without the key
    /// of its slot, or when the item does not open (noted, as for
    /// [`expand`](Self::expand)). This is what the evaluator reads.
    pub fn expand_literal(&self, t: &str) -> Option<String> {
        let sr = SealedRef::parse_token(t).filter(SealedRef::is_literal)?;
        match self.open_literal(&sr)? {
            Ok(token) => Some(token.to_string()),
            Err(e) => {
                if let Some(s) = &self.seal {
                    let mut g = s.error.lock().unwrap_or_else(|x| x.into_inner());
                    if g.is_none() {
                        *g = Some(e.clone());
                    }
                }
                seal::note_open_error(e);
                None
            }
        }
    }

    /// Stream `sub_len` raw bytes starting at `sub_offset` inside the stored blob
    /// `[rel, rel + blob_len)` in `256 KiB` ([`STREAM_CHUNK_BYTES`]) range chunks,
    /// with zero base64 expansion.
    pub fn read_slice(
        &self,
        rel: u64,
        blob_len: u64,
        sub_offset: u64,
        sub_len: u64,
    ) -> std::io::Result<Vec<u8>> {
        let cap = usize::try_from(sub_len).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "blob slice length exceeds usize",
            )
        })?;
        let mut out = Vec::with_capacity(cap);
        self.copy_slice_to(rel, blob_len, sub_offset, sub_len, &mut out)?;
        Ok(out)
    }

    /// Stream `len` raw bytes starting at relative section offset `rel` into
    /// `out` in `256 KiB` ([`STREAM_CHUNK_BYTES`]) range chunks, holding at most
    /// one `256 KiB` chunk in RAM regardless of blob size.
    pub fn copy_to<W: Write>(&self, rel: u64, len: u64, out: &mut W) -> std::io::Result<u64> {
        self.copy_slice_to(rel, len, 0, len, out)
    }

    /// Stream `[sub_offset, sub_offset + sub_len)` of the stored blob
    /// `[rel, rel + blob_len)` into `out` in `256 KiB` ([`STREAM_CHUNK_BYTES`])
    /// range chunks.
    pub fn copy_slice_to<W: Write>(
        &self,
        rel: u64,
        blob_len: u64,
        sub_offset: u64,
        sub_len: u64,
        out: &mut W,
    ) -> std::io::Result<u64> {
        use std::io::{Error, ErrorKind};

        let blob_end = rel
            .checked_add(blob_len)
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "blob offset + length overflow"))?;
        if blob_end > self.len {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "blob range {}..{} exceeds blob section length {}",
                    rel, blob_end, self.len
                ),
            ));
        }
        let sub_end = sub_offset
            .checked_add(sub_len)
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "slice offset + length overflow"))?;
        if sub_end > blob_len {
            return Err(Error::new(
                ErrorKind::InvalidInput,
                format!(
                    "slice {}..{} exceeds blob length {}",
                    sub_offset, sub_end, blob_len
                ),
            ));
        }
        let base = self
            .offset
            .checked_add(rel)
            .and_then(|o| o.checked_add(sub_offset))
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "absolute file offset overflow"))?;

        let mut done = 0u64;
        while done < sub_len {
            let take = (sub_len - done).min(STREAM_CHUNK_BYTES);
            let chunk = self.reader.read_at(base + done, take)?;
            if chunk.len() as u64 != take {
                return Err(Error::new(
                    ErrorKind::UnexpectedEof,
                    format!(
                        "short blob range read: got {} of {} bytes",
                        chunk.len(),
                        take
                    ),
                ));
            }
            out.write_all(&chunk)?;
            done += take;
        }
        Ok(done)
    }

    /// A reference token expanded to the `xsd:base64Binary` literal token it
    /// stands for; `None` when `t` is not a reference or cannot be read. A
    /// sealed item expands with its slot's key, and stays a sealed term
    /// (`None`) without one. A key that does not open it is noted
    /// ([`seal::note_open_error`]): the answer path has no error channel, so
    /// the CLI reports it and fails at the end.
    pub fn expand(&self, t: &str) -> Option<String> {
        if let Some(sr) = SealedRef::parse_token(t) {
            let failed = |e: String| {
                if let Some(s) = &self.seal {
                    let mut g = s.error.lock().unwrap_or_else(|x| x.into_inner());
                    if g.is_none() {
                        *g = Some(e.clone());
                    }
                }
                seal::note_open_error(e);
                None
            };
            if sr.is_literal() {
                return match self.open_literal(&sr)? {
                    Ok(token) => Some(token.to_string()),
                    Err(e) => failed(e),
                };
            }
            return match self.open_sealed(&sr)? {
                Ok(bytes) => Some(b64_literal(&bytes)),
                Err(e) => failed(e),
            };
        }
        let r = BlobRef::parse_token(t)?;
        let bytes = self.read(&r)?;
        Some(b64_literal(&bytes))
    }
}

/// `bytes` as the `xsd:base64Binary` literal token.
fn b64_literal(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() / 3 * 4 + 64);
    out.push('"');
    b64_encode_into(bytes, &mut out);
    out.push_str(B64_TAIL);
    out
}

/// Every stored [`BlobRef`] in `rete`, ordered ascending by section offset
/// (`rel`) without reading or expanding `BLOB_DATA`.
pub fn stored_blobs(rete: &crate::Rete) -> Vec<BlobRef> {
    rete.dictionary().stored_blob_refs()
}

/// The blob section while a build writes it: a spill file, appended to as
/// literals arrive, with one copy per distinct content.
///
/// Beside it, `blobs.idx` lists every blob written (`rel len hash mime`, one
/// line each, after its bytes). A resumed build reads it back: the blobs the
/// stopped run wrote keep their place, and a literal seen again finds its first
/// copy, so the section, and the file, come out byte for byte as an
/// uninterrupted build writes them.
pub struct BlobSpill {
    path: PathBuf,
    out: BufWriter<std::fs::File>,
    idx: BufWriter<std::fs::File>,
    len: u64,
    idx_len: u64,
    /// BLAKE3 of the two files as written so far: a resumable build's
    /// checkpoint records them as growing files ([`Self::checkpoint`]).
    bin_hash: blake3::Hasher,
    idx_hash: blake3::Hasher,
    seen: HashMap<[u8; 16], BlobRef>,
    seen_sealed: HashMap<(u8, u8, [u8; 16]), SealedRef>,
    seal: Option<SealPlan>,
    /// What a sealing build refused.
    pub refused: Refused,
    min: Option<usize>,
    blobs_dir: Option<PathBuf>,
    /// Distinct sealed literals written.
    pub sealed_literals: u64,
    /// Distinct blobs written.
    pub blobs: u64,
    /// Literals that pointed at a blob already written.
    pub dedup: u64,
}

/// One line of `blobs.idx`, parsed.
enum IdxLine {
    Open(BlobRef, [u8; 16]),
    /// A sealed item: its term, and its keyed content hash (the item salt).
    Sealed(SealedRef, [u8; 16]),
}

impl BlobSpill {
    /// The spill file `blobs.bin` in `dir`; literals of at least `min` decoded
    /// bytes become blobs. `resume`: a resumed build, whose sealed chunks hold
    /// references into the file the stopped run wrote. Every blob its index
    /// lists whole is kept (and found again by content); a torn tail, bytes or
    /// index line, is cut. Otherwise both files start empty.
    pub fn create(dir: &Path, min: usize, resume: bool) -> std::io::Result<Self> {
        Self::create_with_seal(dir, Some(min), None, resume, None)
    }

    /// [`Self::create`] supporting optional `--blobs[=MIN]` and/or
    /// `--blobs-dir <DIR>` external file attachment.
    pub fn create_with(
        dir: &Path,
        min: Option<usize>,
        blobs_dir: Option<&Path>,
        resume: bool,
    ) -> std::io::Result<Self> {
        Self::create_with_seal(dir, min, blobs_dir, resume, None)
    }

    /// [`Self::create_with`], sealing what the plan `seal` names ([`crate::seal`]):
    /// base64 values and `--blobs-dir` `ns#file` attachments as files, the
    /// literals of sealed predicates as literals. The index then holds the keyed
    /// content hash of a sealed item, never a plain hash of its plaintext.
    pub fn create_with_seal(
        dir: &Path,
        min: Option<usize>,
        blobs_dir: Option<&Path>,
        resume: bool,
        seal: Option<SealPlan>,
    ) -> std::io::Result<Self> {
        let canon_blobs_dir = match blobs_dir {
            Some(d) => Some(canonicalize_blobs_dir(d)?),
            None => None,
        };
        let path = dir.join("blobs.bin");
        let idx_path = dir.join("blobs.idx");
        let mut seen = HashMap::new();
        let mut seen_sealed = HashMap::new();
        let mut len = 0u64;
        let mut kept = String::new();
        if resume {
            let have = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let text = std::fs::read_to_string(&idx_path).unwrap_or_default();
            for line in text.split_inclusive('\n') {
                let Some(entry) = line.strip_suffix('\n').and_then(parse_idx) else {
                    break;
                };
                let (rel, span) = match &entry {
                    IdxLine::Open(r, _) => (r.rel, Some(r.len)),
                    IdxLine::Sealed(r, _) => (r.rel, r.stored_len()),
                };
                let Some(span) = span else { break };
                if rel != len || rel + span > have {
                    break;
                }
                // a sealed line is only valid in a sealing build
                if let IdxLine::Sealed(r, _) = &entry {
                    if seal.as_ref().is_none_or(|p| p.key(r.slot).is_none()) {
                        break;
                    }
                }
                len += span;
                match entry {
                    IdxLine::Open(r, key) => {
                        seen.insert(key, r);
                    }
                    IdxLine::Sealed(r, salt) => {
                        seen_sealed.insert((r.slot, r.flags(), salt), r);
                    }
                }
                kept.push_str(line);
            }
        }
        let file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(&path)?;
        file.set_len(len)?;
        let mut file = file;
        // The kept bytes, hashed again: the checkpoints go on from them.
        let mut bin_hash = blake3::Hasher::new();
        if len > 0 {
            std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(0))?;
            let mut r = std::io::Read::take(&mut file, len);
            std::io::copy(&mut r, &mut bin_hash)?;
        }
        std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(len))?;
        // The index is cut, not rewritten: the kept lines are its prefix, and
        // the file is the one a checkpoint links.
        let mut idx = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
            .open(&idx_path)?;
        idx.set_len(kept.len() as u64)?;
        idx.seek(SeekFrom::Start(kept.len() as u64))?;
        let mut idx_hash = blake3::Hasher::new();
        idx_hash.update(kept.as_bytes());
        Ok(BlobSpill {
            path,
            out: BufWriter::with_capacity(8 << 20, file),
            idx: BufWriter::new(idx),
            len,
            idx_len: kept.len() as u64,
            bin_hash,
            idx_hash,
            seen,
            seen_sealed,
            seal,
            refused: Refused::default(),
            min: min.map(|m| m.max(1)),
            blobs_dir: canon_blobs_dir,
            sealed_literals: 0,
            blobs: 0,
            dedup: 0,
        })
    }

    /// Does this spill seal?
    pub fn seals(&self) -> bool {
        self.seal.is_some()
    }

    /// [`rewrite`](Self::rewrite) of the object of the statement `(s, p, _)`: a
    /// sealing spill needs the predicate to know the slot, and the subject to
    /// name a value it refuses.
    pub fn rewrite_stmt(&mut self, s: &str, p: &str, o: &str) -> std::io::Result<Option<String>> {
        if let Some(canon_dir) = self.blobs_dir.as_deref() {
            if let Some(escaped_body) = file_lexical(o) {
                let target = resolve_blob_file(canon_dir, escaped_body)?;
                if let Some(slot) = file_slot(self.seal.as_ref(), p) {
                    let file_bytes = std::fs::read(&target)?;
                    let mime = sniff(&file_bytes).to_string();
                    return self.write_sealed(slot, 0, &file_bytes, mime).map(Some);
                }
                let HashedFile {
                    mut file,
                    total,
                    head,
                    head_len,
                    key,
                } = stream_hash_file(&target)?;
                if let Some(r) = self.seen.get(&key) {
                    self.dedup += 1;
                    return Ok(Some(r.token()));
                }
                file.seek(SeekFrom::Start(0))?;
                let r = new_ref_meta(self.len, total, &head[..head_len], &key);
                let mut buf = vec![0u8; STREAM_CHUNK_BYTES as usize];
                let mut copied = 0u64;
                loop {
                    let n = file.read(&mut buf)?;
                    if n == 0 {
                        break;
                    }
                    self.out.write_all(&buf[..n])?;
                    self.bin_hash.update(&buf[..n]);
                    copied += n as u64;
                }
                if copied != total {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "ns#file changed size during build",
                    ));
                }
                return self.record_ref(r, key).map(Some);
            }
        }
        if let Some(plan) = &self.seal {
            if let Some(k) = sealable(plan, s, p, o, self.blobs_dir.is_some()) {
                return match k {
                    Sealable::Bytes(slot, b) => self
                        .write_sealed(slot, 0, &b, sniff(&b).to_string())
                        .map(Some),
                    Sealable::Literal(slot) => self
                        .write_sealed(
                            slot,
                            seal::FLAG_LITERAL,
                            &seal::literal_plaintext(o),
                            seal::LITERAL_MIME.to_string(),
                        )
                        .map(Some),
                    other => {
                        self.refused.note(s, p, &other);
                        Ok(None)
                    }
                };
            }
        }
        let Some(min) = self.min else {
            return Ok(None);
        };
        let Some((bytes, key)) = candidate(o, min) else {
            return Ok(None);
        };
        if let Some(r) = self.seen.get(&key) {
            self.dedup += 1;
            return Ok(Some(r.token()));
        }
        let r = new_ref(self.len, &bytes, &key);
        self.out.write_all(&bytes)?;
        self.bin_hash.update(&bytes);
        self.record_ref(r, key).map(Some)
    }

    fn write_sealed(
        &mut self,
        slot: u8,
        flags: u8,
        plain: &[u8],
        mime: String,
    ) -> std::io::Result<String> {
        let key = self
            .seal
            .as_ref()
            .and_then(|p| p.key(slot))
            .expect("a validated plan has the key");
        let salt = key.item_salt(plain);
        if let Some(r) = self.seen_sealed.get(&(slot, flags, salt)) {
            self.dedup += 1;
            return Ok(r.token());
        }
        let item = seal::seal_item_flags(key, slot, flags, self.len, plain);
        let r = SealedRef {
            slot,
            rel: self.len,
            len: plain.len() as u64,
            mime,
        };
        self.out.write_all(&item)?;
        self.bin_hash.update(&item);
        let hex: String = salt.iter().map(|b| format!("{b:02x}")).collect();
        let line = format!("s {} {} {} {} {}\n", r.slot, r.rel, r.len, hex, r.mime);
        self.idx.write_all(line.as_bytes())?;
        self.idx_hash.update(line.as_bytes());
        self.idx_len += line.len() as u64;
        self.len += item.len() as u64;
        self.blobs += 1;
        if flags & seal::FLAG_LITERAL != 0 {
            self.sealed_literals += 1;
        }
        let t = r.token();
        self.seen_sealed.insert((slot, flags, salt), r);
        Ok(t)
    }

    fn record_ref(&mut self, r: BlobRef, key: [u8; 16]) -> std::io::Result<String> {
        let line = format!("{} {} {} {}\n", r.rel, r.len, r.hash, r.mime);
        self.idx.write_all(line.as_bytes())?;
        self.idx_hash.update(line.as_bytes());
        self.idx_len += line.len() as u64;
        self.len += r.len;
        self.blobs += 1;
        let t = r.token();
        self.seen.insert(key, r);
        Ok(t)
    }

    /// If `o` is an external `"relative/path"^^<https://w3id.org/rete/ns#file>`
    /// (with `--blobs-dir`) or an `xsd:base64Binary` literal in canonical base64
    /// of at least the threshold (with `--blobs`), write its bytes (once per
    /// BLAKE3-128 content) and return the reference token that replaces it.
    pub fn rewrite(&mut self, o: &str) -> std::io::Result<Option<String>> {
        self.rewrite_stmt("", "", o)
    }

    /// Put every byte written so far on disk: called before a checkpoint
    /// records chunks whose references point into the file.
    pub fn flush(&mut self) -> std::io::Result<()> {
        // The bytes before the index lines that describe them.
        self.out.flush()?;
        self.out.get_ref().sync_data()?;
        self.idx.flush()?;
        self.idx.get_ref().sync_data()
    }

    /// [`flush`](Self::flush), and the two files' lengths and digests for a
    /// checkpoint that records them as growing: the build goes on appending,
    /// and a resume cuts them back to here.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn checkpoint(
        &mut self,
        grow: &mut crate::extbuild_resume::GrowingFiles,
    ) -> std::io::Result<()> {
        // A checkpoint after a refused value would let a resume skip it.
        if let Some(m) = self.refused.message(false) {
            return Err(std::io::Error::other(m));
        }
        self.flush()?;
        let hex = |h: &blake3::Hasher| h.finalize().to_hex().to_string();
        grow.insert("blobs.bin".into(), (self.len, hex(&self.bin_hash)));
        grow.insert("blobs.idx".into(), (self.idx_len, hex(&self.idx_hash)));
        Ok(())
    }

    /// Bytes written so far.
    pub fn len(&self) -> u64 {
        self.len
    }

    /// Whether nothing was written.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Flush; the spill file and its length, or `None` (file removed) when no
    /// literal became a blob.
    pub fn finish(mut self) -> std::io::Result<Option<(PathBuf, u64)>> {
        self.out.flush()?;
        self.idx.flush()?;
        drop(self.out);
        drop(self.idx);
        // The index stays: a build stopped after this point resumes from it.
        // The spill directory, and it with it, goes when the build is done.
        if self.len == 0 {
            let _ = std::fs::remove_file(&self.path);
            return Ok(None);
        }
        eprintln!(
            "extbuild: blob section — {} blob(s), {} byte(s); {} literal(s) shared a blob",
            self.blobs, self.len, self.dedup
        );
        Ok(Some((self.path, self.len)))
    }
}

/// One index line and the content key its hash spells; `None` for a line that
/// is not one the spill wrote, so a resume keeps the lines before it and cuts
/// the rest.
fn parse_idx(line: &str) -> Option<IdxLine> {
    if let Some(rest) = line.strip_prefix("s ") {
        // `s slot rel len salt mime`: a sealed item, its length the plaintext's
        let mut it = rest.splitn(5, ' ');
        let slot = it.next()?.parse().ok()?;
        let rel = it.next()?.parse().ok()?;
        let len = it.next()?.parse().ok()?;
        let salt = hash_key(it.next()?)?;
        let mime = it.next()?.to_string();
        return (!mime.is_empty()).then_some(IdxLine::Sealed(
            SealedRef {
                slot,
                rel,
                len,
                mime,
            },
            salt,
        ));
    }
    let mut it = line.splitn(4, ' ');
    let r = BlobRef {
        rel: it.next()?.parse().ok()?,
        len: it.next()?.parse().ok()?,
        hash: it.next()?.to_string(),
        mime: it.next()?.to_string(),
    };
    let key = hash_key(&r.hash)?;
    (!r.mime.is_empty()).then_some(IdxLine::Open(r, key))
}

/// The 16 bytes a 32-digit hex digest spells, or `None` for anything else.
fn hash_key(hex: &str) -> Option<[u8; 16]> {
    let b = hex.as_bytes();
    if b.len() != 32 {
        return None;
    }
    let nibble = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    let mut k = [0u8; 16];
    for (i, out) in k.iter_mut().enumerate() {
        *out = (nibble(b[2 * i])? << 4) | nibble(b[2 * i + 1])?;
    }
    Some(k)
}

/// The most bytes `sniff` reads: the longest MPEG audio frame (MPEG-2.5 layer
/// II at 160 kbit/s and 8 kHz, padded: 2,881 bytes) and the next frame's 4-byte
/// header. `fn:blobType` decodes this much of an inline literal.
pub const SNIFF_HEAD: usize = 2_885;

/// An MPEG audio frame header at `o`: the frame's length in bytes, and the
/// header bits that stay the same from frame to frame (version, layer, sample
/// rate). `None` unless every field holds a legal value.
fn mpeg_frame(b: &[u8], o: usize) -> Option<(usize, [u8; 2])> {
    let h = b.get(o..o.checked_add(4)?)?;
    if h[0] != 0xFF || h[1] & 0xE0 != 0xE0 {
        return None;
    }
    let version = (h[1] >> 3) & 3; // 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5, 1: reserved
    let layer = (h[1] >> 1) & 3; // 3: I, 2: II, 1: III, 0: reserved
    let bi = (h[2] >> 4) as usize;
    let si = ((h[2] >> 2) & 3) as usize;
    let pad = ((h[2] >> 1) & 1) as usize;
    if version == 1 || layer == 0 || bi == 0 || bi == 15 || si == 3 {
        return None;
    }
    const KBPS_V1: [[u16; 15]; 3] = [
        [
            0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448,
        ],
        [
            0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384,
        ],
        [
            0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
        ],
    ];
    const KBPS_V2: [[u16; 15]; 2] = [
        [
            0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256,
        ],
        [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    ];
    const HZ: [usize; 3] = [44100, 48000, 32000];
    let mpeg1 = version == 3;
    let l = 3 - layer as usize; // 0: layer I, 1: II, 2: III
    let bps = 1000
        * if mpeg1 {
            KBPS_V1[l][bi]
        } else {
            KBPS_V2[l.min(1)][bi]
        } as usize;
    let hz = HZ[si] >> [2, 0, 1, 0][version as usize];
    let len = match l {
        0 => (12 * bps / hz + pad) * 4,
        2 if !mpeg1 => 72 * bps / hz + pad,
        _ => 144 * bps / hz + pad,
    };
    Some((len, [h[1] & 0xFE, h[2] & 0x0C]))
}

/// An MP3 (or MP2) with no ID3 tag: two frame headers in a row, the second where
/// the first frame ends and with the same version, layer and sample rate. One
/// header alone is 11 sync bits and a few legal fields, which about one random
/// buffer in 5,500 has, so encrypted or compressed bytes would pass for audio.
fn mpeg_frames(b: &[u8]) -> bool {
    let Some((n, fixed)) = mpeg_frame(b, 0) else {
        return false;
    };
    matches!(mpeg_frame(b, n), Some((_, f)) if f == fixed)
}

/// The MIME type of a file, from its first bytes; `application/octet-stream`
/// when nothing matches. An MP3 needs an ID3 tag or two frames in a row: one
/// frame header turns up in random bytes.
pub fn sniff(b: &[u8]) -> &'static str {
    let at = |o: usize, s: &[u8]| b.len() >= o + s.len() && &b[o..o + s.len()] == s;
    if at(0, &[0xFF, 0xD8, 0xFF]) {
        return "image/jpeg";
    }
    if at(0, b"\x89PNG\r\n\x1a\n") {
        return "image/png";
    }
    if at(0, b"GIF87a") || at(0, b"GIF89a") {
        return "image/gif";
    }
    if at(0, b"RIFF") && at(8, b"WEBP") {
        return "image/webp";
    }
    if at(0, b"RIFF") && at(8, b"WAVE") {
        return "audio/wav";
    }
    if at(0, b"RIFF") && at(8, b"AVI ") {
        return "video/x-msvideo";
    }
    if at(0, &[0xFF, 0x0A]) || at(0, b"\0\0\0\x0cJXL \r\n\x87\n") {
        return "image/jxl";
    }
    if at(4, b"ftyp") {
        let brand = b.get(8..12).unwrap_or(&[]);
        return match brand {
            b"avif" | b"avis" => "image/avif",
            b"heic" | b"heix" | b"mif1" | b"msf1" => "image/heic",
            b"qt  " => "video/quicktime",
            b"M4A " | b"M4B " => "audio/mp4",
            _ => "video/mp4",
        };
    }
    if at(0, &[0x1A, 0x45, 0xDF, 0xA3]) {
        let head = &b[..b.len().min(64)];
        return if head.windows(4).any(|w| w == b"webm") {
            "video/webm"
        } else {
            "video/x-matroska"
        };
    }
    if at(0, b"OggS") {
        return "audio/ogg";
    }
    if at(0, b"fLaC") {
        return "audio/flac";
    }
    if at(0, b"ID3") || mpeg_frames(b) {
        return "audio/mpeg";
    }
    if at(0, b"glTF") {
        return "model/gltf-binary";
    }
    if at(0, b"%PDF-") {
        return "application/pdf";
    }
    if at(0, b"PK\x03\x04") {
        return "application/zip";
    }
    if at(0, &[0x1F, 0x8B, 0x08]) {
        return "application/gzip";
    }
    if at(0, &[0x28, 0xB5, 0x2F, 0xFD]) {
        return "application/zstd";
    }
    if at(0, b"PAR1") {
        return "application/vnd.apache.parquet";
    }
    if at(0, b"PMTiles") {
        return "application/vnd.pmtiles";
    }
    if at(0, b"SQLite format 3\0") {
        return "application/vnd.sqlite3";
    }
    if at(0, b"ply\n") || at(0, b"ply\r\n") {
        return "model/ply";
    }
    "application/octet-stream"
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Length of the padded base64 of `n` bytes.
pub fn b64_encoded_len(n: usize) -> usize {
    n.div_ceil(3) * 4
}

/// Standard padded base64 of `b`, appended to `out`.
pub fn b64_encode_into(b: &[u8], out: &mut String) {
    let mut chunks = b.chunks_exact(3);
    for c in &mut chunks {
        let n = (u32::from(c[0]) << 16) | (u32::from(c[1]) << 8) | u32::from(c[2]);
        for s in [18, 12, 6, 0] {
            out.push(B64[(n >> s & 63) as usize] as char);
        }
    }
    let r = chunks.remainder();
    if !r.is_empty() {
        let n = (u32::from(r[0]) << 16) | (u32::from(*r.get(1).unwrap_or(&0)) << 8);
        out.push(B64[(n >> 18 & 63) as usize] as char);
        out.push(B64[(n >> 12 & 63) as usize] as char);
        out.push(if r.len() == 2 {
            B64[(n >> 6 & 63) as usize] as char
        } else {
            '='
        });
        out.push('=');
    }
}

/// Standard padded base64, decoded; `None` on any other character or a bad
/// length.
pub fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let s = s.as_bytes();
    if !s.len().is_multiple_of(4) {
        return None;
    }
    let val = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    };
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    for (i, q) in s.chunks_exact(4).enumerate() {
        let last = i + 1 == s.len() / 4;
        let pad = if last {
            q.iter().rev().take_while(|&&c| c == b'=').count()
        } else {
            0
        };
        if pad > 2 {
            return None;
        }
        let mut n = 0u32;
        for (j, &c) in q.iter().enumerate() {
            n = (n << 6) | if j >= 4 - pad { 0 } else { val(c)? };
        }
        out.push((n >> 16) as u8);
        if pad < 2 {
            out.push((n >> 8) as u8);
        }
        if pad < 1 {
            out.push(n as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips() {
        for n in 0..70usize {
            let b: Vec<u8> = (0..n).map(|i| (i * 37 + 11) as u8).collect();
            let mut s = String::new();
            b64_encode_into(&b, &mut s);
            assert_eq!(s.len(), b64_encoded_len(n));
            assert_eq!(b64_decode(&s).unwrap(), b, "n={n}");
        }
        assert!(b64_decode("ab$=").is_none());
        assert!(b64_decode("abc").is_none());
        assert!(b64_decode("a===").is_none());
    }

    #[test]
    fn reference_tokens_parse() {
        let r = BlobRef {
            rel: 12,
            len: 34,
            hash: "00ff".into(),
            mime: "image/jpeg".into(),
        };
        assert!(is_blob_token(&r.token()));
        assert_eq!(BlobRef::parse_token(&r.token()), Some(r));
        assert_eq!(BlobRef::parse_token("\"x\"^^<http://example.org/dt>"), None);
    }

    #[test]
    fn spill_writes_once_per_content_and_leaves_small_or_odd_literals() {
        let dir = std::env::temp_dir().join(format!("rete-blob-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut sp = BlobSpill::create(&dir, 16, false).unwrap();
        let bytes: Vec<u8> = [&[0xFF, 0xD8, 0xFF][..], &[7u8; 40][..]].concat();
        let mut lex = String::new();
        b64_encode_into(&bytes, &mut lex);
        let lit = format!("\"{lex}{B64_TAIL}");
        let a = sp.rewrite(&lit).unwrap().unwrap();
        let b = sp.rewrite(&lit).unwrap().unwrap();
        assert_eq!(a, b);
        let r = BlobRef::parse_token(&a).unwrap();
        assert_eq!((r.rel, r.len, r.mime.as_str()), (0, 43, "image/jpeg"));
        assert_eq!(sp.dedup, 1);
        // small, non-canonical, or another datatype: untouched
        assert!(sp
            .rewrite("\"AAAA\"^^<http://www.w3.org/2001/XMLSchema#base64Binary>")
            .unwrap()
            .is_none());
        let wrapped = format!("\"{}\n{}{B64_TAIL}", &lex[..20], &lex[20..]);
        assert!(sp.rewrite(&wrapped).unwrap().is_none());
        assert!(sp.rewrite(&format!("\"{lex}\"")).unwrap().is_none());
        let (path, len) = sp.finish().unwrap().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(len, 43);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_resumed_spill_writes_what_an_uninterrupted_one_writes() {
        let lits: Vec<String> = (0..6u8)
            .map(|i| {
                let b: Vec<u8> = [&[0xFF, 0xD8, 0xFF][..], &vec![i; 30 + i as usize][..]].concat();
                let mut lex = String::new();
                b64_encode_into(&b, &mut lex);
                format!("\"{lex}{B64_TAIL}")
            })
            .collect();
        // a, b, c, a, d, e, b, f
        let order = [0, 1, 2, 0, 3, 4, 1, 5];
        let base = std::env::temp_dir().join(format!("rete-blob-resume-{}", std::process::id()));
        let (one, two) = (base.join("one"), base.join("two"));
        std::fs::create_dir_all(&one).unwrap();
        std::fs::create_dir_all(&two).unwrap();
        let mut sp = BlobSpill::create(&one, 16, false).unwrap();
        let want: Vec<String> = order
            .iter()
            .map(|&i| sp.rewrite(&lits[i]).unwrap().unwrap())
            .collect();
        let (p, _) = sp.finish().unwrap().unwrap();
        let want_bytes = std::fs::read(p).unwrap();
        // stopped after five literals, with a torn last blob on disk
        let mut sp = BlobSpill::create(&two, 16, false).unwrap();
        for &i in &order[..5] {
            sp.rewrite(&lits[i]).unwrap();
        }
        sp.flush().unwrap();
        drop(sp);
        let bin = two.join("blobs.bin");
        let n = std::fs::metadata(&bin).unwrap().len();
        let f = std::fs::OpenOptions::new().write(true).open(&bin).unwrap();
        f.set_len(n - 7).unwrap();
        drop(f);
        // resumed: the sealed chunks covered the first three literals
        let mut sp = BlobSpill::create(&two, 16, true).unwrap();
        let got: Vec<String> = order[3..]
            .iter()
            .map(|&i| sp.rewrite(&lits[i]).unwrap().unwrap())
            .collect();
        assert_eq!(got, want[3..]);
        let (p, _) = sp.finish().unwrap().unwrap();
        assert_eq!(std::fs::read(p).unwrap(), want_bytes);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_damaged_index_line_ends_what_a_resume_keeps() {
        let lits: Vec<String> = (0..3u8)
            .map(|i| {
                let b: Vec<u8> = [&[0xFF, 0xD8, 0xFF][..], &vec![i; 30 + i as usize][..]].concat();
                let mut lex = String::new();
                b64_encode_into(&b, &mut lex);
                format!("\"{lex}{B64_TAIL}")
            })
            .collect();
        let base = std::env::temp_dir().join(format!("rete-blob-badidx-{}", std::process::id()));
        // what an uninterrupted spill writes
        let whole = base.join("whole");
        std::fs::create_dir_all(&whole).unwrap();
        let mut sp = BlobSpill::create(&whole, 16, false).unwrap();
        let want: Vec<String> = lits
            .iter()
            .map(|l| sp.rewrite(l).unwrap().unwrap())
            .collect();
        let (p, _) = sp.finish().unwrap().unwrap();
        let want_bin = std::fs::read(p).unwrap();
        let want_idx = std::fs::read(whole.join("blobs.idx")).unwrap();
        // 32 bytes that are not ASCII, then 32 ASCII characters that are not hex
        for (n, bad) in ["\u{e9}".repeat(16), "zz".repeat(16)].iter().enumerate() {
            let dir = base.join(n.to_string());
            std::fs::create_dir_all(&dir).unwrap();
            let mut sp = BlobSpill::create(&dir, 16, false).unwrap();
            let first = sp.rewrite(&lits[0]).unwrap().unwrap();
            for l in &lits[1..] {
                sp.rewrite(l).unwrap();
            }
            sp.flush().unwrap();
            drop(sp);
            let idx = dir.join("blobs.idx");
            let text = std::fs::read_to_string(&idx).unwrap();
            let mut lines: Vec<String> = text.lines().map(String::from).collect();
            let f: Vec<String> = lines[1].splitn(4, ' ').map(String::from).collect();
            lines[1] = format!("{} {} {bad} {}", f[0], f[1], f[3]);
            std::fs::write(&idx, lines.join("\n") + "\n").unwrap();
            // resumed: the first blob is kept and found by content, the rest is cut
            let mut sp = BlobSpill::create(&dir, 16, true).unwrap();
            let kept = BlobRef::parse_token(&first).unwrap().len;
            assert_eq!(sp.len(), kept);
            assert_eq!(sp.rewrite(&lits[0]).unwrap().unwrap(), first);
            assert_eq!(sp.dedup, 1);
            // after the cut, the same tokens and the same two files as the
            // uninterrupted spill
            let got: Vec<String> = lits[1..]
                .iter()
                .map(|l| sp.rewrite(l).unwrap().unwrap())
                .collect();
            assert_eq!(got, want[1..]);
            let (p, _) = sp.finish().unwrap().unwrap();
            assert_eq!(std::fs::read(p).unwrap(), want_bin);
            assert_eq!(std::fs::read(&idx).unwrap(), want_idx);
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Two MPEG-1 layer III frames, 128 kbit/s at 44.1 kHz: 417 bytes each.
    fn two_mp3_frames() -> Vec<u8> {
        let mut b = vec![0u8; 834];
        for o in [0, 417] {
            b[o..o + 4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
        }
        b
    }

    #[test]
    fn mp3_needs_an_id3_tag_or_two_frames() {
        let two = two_mp3_frames();
        assert_eq!(sniff(&two), "audio/mpeg");
        assert_eq!(sniff(b"ID3\x04\0\0\0\0\0\0"), "audio/mpeg");
        // one header, and nothing where the next frame would start
        assert_eq!(sniff(&two[..417]), "application/octet-stream");
        let mut moved = two.clone();
        moved[417] = 0;
        assert_eq!(sniff(&moved), "application/octet-stream");
        // a second header at another sample rate is not the same stream
        let mut other = two.clone();
        other[419] = 0x94;
        assert_eq!(sniff(&other), "application/octet-stream");
        // a reserved version, layer, bitrate or sample rate is no header
        for h in [
            [0xFF, 0xEB, 0x90, 0],
            [0xFF, 0xF9, 0x90, 0],
            [0xFF, 0xFB, 0xF0, 0],
            [0xFF, 0xFB, 0x9C, 0],
        ] {
            let mut b = two.clone();
            b[..4].copy_from_slice(&h);
            assert_eq!(sniff(&b), "application/octet-stream", "{h:02x?}");
        }
    }

    #[test]
    fn sniff_head_covers_the_longest_mpeg_frame() {
        let mut longest = 0;
        for b1 in 0xE0..=0xFFu8 {
            for b2 in 0..=0xFFu8 {
                if let Some((n, _)) = mpeg_frame(&[0xFF, b1, b2, 0], 0) {
                    longest = longest.max(n);
                }
            }
        }
        assert_eq!(longest + 4, SNIFF_HEAD);
    }

    #[test]
    fn random_bytes_are_not_named_audio_or_gzip() {
        // xorshift64*: 20,000 buffers of 1,500 bytes; the one-header check named
        // about seven of them audio/mpeg.
        let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut buf = vec![0u8; 1500];
        for _ in 0..20_000 {
            for c in buf.chunks_mut(8) {
                x ^= x >> 12;
                x ^= x << 25;
                x ^= x >> 27;
                let v = x.wrapping_mul(0x2545_F491_4F6C_DD1D).to_le_bytes();
                c.copy_from_slice(&v[..c.len()]);
            }
            let t = sniff(&buf);
            assert!(
                t != "audio/mpeg" && t != "application/gzip",
                "{t}: {:02x?}",
                &buf[..4]
            );
        }
    }

    #[test]
    fn sniffs_common_types() {
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\nxxxx"), "image/png");
        assert_eq!(sniff(b"\0\0\0\x20ftypavif\0\0"), "image/avif");
        assert_eq!(sniff(b"\0\0\0\x20ftypisom\0\0"), "video/mp4");
        assert_eq!(sniff(b"OggS\0\x02"), "audio/ogg");
        assert_eq!(sniff(b"glTF\x02\0\0\0"), "model/gltf-binary");
        assert_eq!(sniff(b"\x1f\x8b\x08\0\0\0"), "application/gzip");
        assert_eq!(sniff(b"\x1f\x8b\x00\0\0\0"), "application/octet-stream");
        assert_eq!(sniff(b"hello"), "application/octet-stream");
    }
}
