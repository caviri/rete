//! Whole-file encryption: a `.rete` inside a standard **age v1** file
//! (<https://c2sp.org/age>), read by range.
//!
//! [`AgeReader`] wraps any [`RangeReader`] over the ciphertext and serves the
//! plaintext, so the engine above it does not change. The payload is STREAM:
//! 64 KiB chunks, each its own AEAD message, so any byte range is a chunk span.
//!
//! Supported recipients: X25519 and scrypt (a passphrase). SSH and plugin
//! recipients are refused by name. The armored form cannot be read by range
//! and is refused with that reason.
//!
//! The read path draws no randomness. The writer ([`encrypt`]) takes the
//! random bytes from a caller-supplied closure, so no randomness crate is
//! needed here and the wasm build is unaffected.
//!
//! Every field of a file is untrusted: sizes are checked before use, the
//! header is capped at 64 KiB, and no failure panics.

use std::collections::{BTreeSet, HashMap};
use std::io::{self, Read, Write};
use std::sync::{Arc, Mutex, OnceLock};

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{ChaCha20Poly1305, Key, Nonce};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::reader::RangeReader;

/// The first line of an age file.
pub const MAGIC: &[u8] = b"age-encryption.org/v1\n";
/// The first line of an ASCII-armored age file.
pub const ARMOR_MAGIC: &[u8] = b"-----BEGIN AGE ENCRYPTED FILE-----";
/// Plaintext bytes per chunk.
pub const CHUNK: usize = 64 * 1024;
const TAG: usize = 16;
/// Ciphertext bytes per full chunk.
pub const CHUNK_CT: usize = CHUNK + TAG;
/// The header (version line to the MAC line) is at most this many bytes.
pub const MAX_HEADER: usize = 64 * 1024;
/// The largest scrypt work factor read (age writes 18). 2^22 needs 4 GiB, which
/// a 32-bit wasm engine cannot allocate, so there the cap is 2^20 (1 GiB).
#[cfg(not(target_arch = "wasm32"))]
pub const MAX_LOG_N: u64 = 22;
/// See the native constant: 2^20 needs 1 GiB.
#[cfg(target_arch = "wasm32")]
pub const MAX_LOG_N: u64 = 20;
/// What the work-factor error adds after its limit.
#[cfg(not(target_arch = "wasm32"))]
const WORK_FACTOR_NOTE: &str = "";
#[cfg(target_arch = "wasm32")]
const WORK_FACTOR_NOTE: &str = " (the browser engine opens up to 2^20; the CLI opens up to 2^22)";
/// The work factor written for a passphrase (the age default).
pub const WRITE_LOG_N: u8 = 18;
/// The first read of an open: the header (4 KiB allowed here, longer costs one
/// more read), the nonce and 128 KiB of plaintext with its two tags.
pub const OPEN_READ: u64 = 2 * CHUNK as u64 + 2 * TAG as u64 + 4096;
/// Chunks the reader keeps decrypted.
const LRU_CHUNKS: usize = 64;
/// A single ciphertext request spans at most this many chunks.
const MAX_RUN: u64 = 128;
/// Chunks held for good from the open's first read.
const PINNED_MAX: u64 = 4;

/// What the first bytes of a resource say it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Detect {
    /// Not age (the `.rete` itself, or anything else).
    Plain,
    /// Binary age v1.
    Age,
    /// ASCII-armored age.
    Armored,
}

/// Classify a resource by its first bytes.
pub fn detect(prefix: &[u8]) -> Detect {
    if prefix.starts_with(MAGIC) {
        Detect::Age
    } else if prefix.starts_with(ARMOR_MAGIC) {
        Detect::Armored
    } else {
        Detect::Plain
    }
}

/// Why an age file did not open or read. None of these is a panic.
#[derive(Debug, thiserror::Error)]
pub enum AgeError {
    /// ASCII-armored file.
    #[error(
        "this file is ASCII-armored age: range reads need the binary form \
         (decode it with `age -d`, or encrypt without --armor)"
    )]
    Armored,
    /// Age file, no identity or passphrase given.
    #[error(
        "this file is age-encrypted: give an identity or a passphrase \
         (CLI: --identity FILE or --passphrase-env VAR; JavaScript and Python: \
         identity or passphrase when opening)"
    )]
    NeedsKey,
    /// Passphrase file, none given.
    #[error(
        "this file is age-encrypted to a passphrase: give one \
         (CLI: --passphrase-env VAR; JavaScript and Python: passphrase when opening)"
    )]
    NeedsPassphrase,
    /// A malformed header.
    #[error("age header: {0}")]
    Header(String),
    /// No identity or passphrase opens any stanza.
    #[error("no identity or passphrase given opens this age file{0}")]
    NoMatch(String),
    /// The file is for recipients this build cannot open, and nothing else matched.
    #[error("this age file is encrypted to recipient type(s) rete does not read: {0}")]
    Unsupported(String),
    /// The header MAC did not verify.
    #[error("age header MAC does not verify: the header was altered, or the file key is wrong")]
    Mac,
    /// scrypt asks for too much work.
    #[error(
        "age scrypt work factor 2^{0} is above this build's limit 2^{limit}{note}",
        limit = MAX_LOG_N,
        note = WORK_FACTOR_NOTE
    )]
    WorkFactor(u64),
    /// The payload is malformed or truncated.
    #[error("age payload: {0}")]
    Payload(String),
    /// A chunk did not authenticate.
    #[error("age payload chunk {index}: authentication failed ({why})")]
    Chunk {
        /// Chunk number, from 0.
        index: u64,
        /// What was being checked.
        why: &'static str,
    },
    /// The reader below failed.
    #[error("{0}")]
    Io(#[from] io::Error),
}

impl AgeError {
    /// The class the C2SP test vectors use for this failure.
    pub fn class(&self) -> &'static str {
        match self {
            AgeError::Armored => "armor failure",
            AgeError::NeedsKey
            | AgeError::NeedsPassphrase
            | AgeError::NoMatch(_)
            | AgeError::Unsupported(_) => "no match",
            AgeError::Header(_) | AgeError::WorkFactor(_) => "header failure",
            AgeError::Mac => "HMAC failure",
            AgeError::Payload(_) | AgeError::Chunk { .. } => "payload failure",
            AgeError::Io(_) => "io failure",
        }
    }
}

impl From<AgeError> for io::Error {
    fn from(e: AgeError) -> io::Error {
        match e {
            AgeError::Io(e) => e,
            e => io::Error::new(io::ErrorKind::InvalidData, e),
        }
    }
}

fn header_err(msg: impl Into<String>) -> AgeError {
    AgeError::Header(msg.into())
}

// ---------------------------------------------------------------------------
// base64 (RFC 4648 section 4, unpadded and canonical, as age requires)
// ---------------------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = match c.len() {
            3 => (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32,
            2 => (c[0] as u32) << 16 | (c[1] as u32) << 8,
            _ => (c[0] as u32) << 16,
        };
        let chars = c.len() + 1;
        for i in 0..chars {
            out.push(B64[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

/// Decode canonical unpadded base64: no padding, no stray characters, and the
/// unused trailing bits are zero.
fn b64_decode(s: &[u8]) -> Option<Vec<u8>> {
    if s.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 4 * 3 + 2);
    let mut acc = 0u32;
    let mut bits = 0u32;
    for &ch in s {
        let v = match ch {
            b'A'..=b'Z' => ch - b'A',
            b'a'..=b'z' => ch - b'a' + 26,
            b'0'..=b'9' => ch - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    // What is left over must be zero bits: the encoding is canonical.
    if acc != 0 {
        return None;
    }
    Some(out)
}

// ---------------------------------------------------------------------------
// Keys given to a reader
// ---------------------------------------------------------------------------

/// The X25519 identities and passphrases a file may be opened with.
#[derive(Clone, Default)]
pub struct Identities {
    x25519: Vec<Zeroizing<[u8; 32]>>,
    passphrases: Vec<Zeroizing<String>>,
}

impl std::fmt::Debug for Identities {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Identities({} x25519, {} passphrase)",
            self.x25519.len(),
            self.passphrases.len()
        )
    }
}

impl Identities {
    /// No identities.
    pub fn new() -> Self {
        Self::default()
    }

    /// True when nothing can open a file.
    pub fn is_empty(&self) -> bool {
        self.x25519.is_empty() && self.passphrases.is_empty()
    }

    /// Add one `AGE-SECRET-KEY-1...` string.
    pub fn add_secret_key(&mut self, s: &str) -> Result<(), String> {
        let (hrp, data) =
            bech32::decode(s.trim()).map_err(|e| format!("not an age identity: {e}"))?;
        if !hrp.as_str().eq_ignore_ascii_case("age-secret-key-") {
            return Err("not an age identity (it must start AGE-SECRET-KEY-1)".to_string());
        }
        let key: [u8; 32] = data
            .try_into()
            .map_err(|_| "an age identity is 32 bytes".to_string())?;
        self.x25519.push(Zeroizing::new(key));
        Ok(())
    }

    /// Add every identity of an identity file: one per line, `#` comments and
    /// blank lines ignored (what `age-keygen` writes).
    pub fn add_identity_file(&mut self, text: &str) -> Result<(), String> {
        let before = self.x25519.len();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            self.add_secret_key(line)?;
        }
        if self.x25519.len() == before {
            return Err("no AGE-SECRET-KEY-1 line in the identity file".to_string());
        }
        Ok(())
    }

    /// Add a passphrase.
    pub fn add_passphrase(&mut self, p: String) {
        self.passphrases.push(Zeroizing::new(p));
    }
}

static INSTALLED: OnceLock<Mutex<Option<Identities>>> = OnceLock::new();

fn installed_cell() -> &'static Mutex<Option<Identities>> {
    INSTALLED.get_or_init(|| Mutex::new(None))
}

/// Set the identities every age file opened from now on is read with (the
/// CLI's `--identity` and `--passphrase-env`).
pub fn install_identities(i: Option<Identities>) {
    *installed_cell().lock().unwrap_or_else(|e| e.into_inner()) = i;
}

thread_local! {
    /// Identities for the opens that this thread makes inside [`with_identities`].
    static SCOPED: std::cell::RefCell<Option<Identities>> = const { std::cell::RefCell::new(None) };
}

/// Run `f` (an open) with `ids` as the identities this thread's age opens use,
/// then forget them. The identities belong to that open alone: another thread,
/// or another graph, never sees them, and the reader keeps only the payload key.
pub fn with_identities<T>(ids: Option<Identities>, f: impl FnOnce() -> T) -> T {
    struct Restore(Option<Identities>);
    impl Drop for Restore {
        fn drop(&mut self) {
            let prev = self.0.take();
            SCOPED.with(|c| *c.borrow_mut() = prev);
        }
    }
    let prev = SCOPED.with(|c| std::mem::replace(&mut *c.borrow_mut(), ids));
    let _restore = Restore(prev);
    f()
}

/// The identities an open uses: the ones of the enclosing
/// [`with_identities`], else the installed ones (the CLI's), if any.
pub fn installed_identities() -> Option<Identities> {
    if let Some(ids) = SCOPED.with(|c| c.borrow().clone()) {
        return Some(ids);
    }
    installed_cell()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// The recipient (public) string `age1...` of an identity's secret key bytes.
pub fn recipient_of_secret(secret: &str) -> Result<String, String> {
    let mut ids = Identities::new();
    ids.add_secret_key(secret)?;
    let pk = x25519_dalek::x25519(*ids.x25519[0], x25519_dalek::X25519_BASEPOINT_BYTES);
    encode_recipient(&pk)
}

/// `age1...` for a public key.
pub fn encode_recipient(pk: &[u8; 32]) -> Result<String, String> {
    let hrp = bech32::Hrp::parse("age").map_err(|e| e.to_string())?;
    bech32::encode::<bech32::Bech32>(hrp, pk).map_err(|e| e.to_string())
}

/// `AGE-SECRET-KEY-1...` for secret key bytes.
pub fn encode_secret(sk: &[u8; 32]) -> Result<String, String> {
    let hrp = bech32::Hrp::parse("age-secret-key-").map_err(|e| e.to_string())?;
    bech32::encode::<bech32::Bech32>(hrp, sk)
        .map(|s| s.to_uppercase())
        .map_err(|e| e.to_string())
}

/// Parse an `age1...` recipient.
pub fn parse_recipient(s: &str) -> Result<[u8; 32], String> {
    let (hrp, data) = bech32::decode(s.trim()).map_err(|e| format!("not an age recipient: {e}"))?;
    if hrp.as_str() != "age" {
        return Err(format!(
            "not an X25519 recipient (it must start age1; {} recipients are not supported)",
            hrp.as_str()
        ));
    }
    data.try_into()
        .map_err(|_| "an age recipient is 32 bytes".to_string())
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

#[derive(Debug)]
struct Stanza {
    ty: String,
    args: Vec<String>,
    body: Vec<u8>,
}

#[derive(Debug)]
struct Header {
    stanzas: Vec<Stanza>,
    mac: [u8; 32],
    /// The bytes the MAC covers: up to and including `---`.
    mac_input: usize,
    /// The whole header, through the newline after the MAC.
    len: usize,
}

enum Parsed {
    Done(Header),
    /// The buffer ends inside the header.
    More,
}

/// The next line of `buf` from `at`, without its `\n`, and the offset after it.
fn next_line(buf: &[u8], at: usize) -> Option<(&[u8], usize)> {
    let rest = buf.get(at..)?;
    let nl = rest.iter().position(|&b| b == b'\n')?;
    Some((&rest[..nl], at + nl + 1))
}

fn is_arg_byte(b: u8) -> bool {
    (33..=126).contains(&b)
}

/// Parse the header at the start of `buf`. `complete` is true when `buf` is
/// the whole resource, so a header that is not finished is truncated.
fn parse_header(buf: &[u8], complete: bool) -> Result<Parsed, AgeError> {
    let more = |at: usize| -> Result<Parsed, AgeError> {
        if at > MAX_HEADER || buf.len() > MAX_HEADER {
            return Err(header_err("larger than 64 KiB"));
        }
        if complete {
            return Err(header_err("ends before the MAC line (truncated file)"));
        }
        Ok(Parsed::More)
    };
    let Some((first, mut at)) = next_line(buf, 0) else {
        return more(buf.len());
    };
    if first != &MAGIC[..MAGIC.len() - 1] {
        if first.starts_with(b"age-encryption.org/") {
            return Err(header_err("unsupported age version"));
        }
        return Err(header_err("not an age file"));
    }
    let mut stanzas = Vec::new();
    loop {
        if at > MAX_HEADER {
            return Err(header_err("larger than 64 KiB"));
        }
        let line_start = at;
        let Some((line, next)) = next_line(buf, at) else {
            return more(buf.len());
        };
        if next > MAX_HEADER {
            return Err(header_err("larger than 64 KiB"));
        }
        at = next;
        if let Some(rest) = line.strip_prefix(b"-> ") {
            let mut args = Vec::new();
            for a in rest.split(|&b| b == b' ') {
                if a.is_empty() || !a.iter().copied().all(is_arg_byte) {
                    return Err(header_err("a stanza line has an empty or invalid argument"));
                }
                args.push(String::from_utf8_lossy(a).into_owned());
            }
            // The body: full 64-column lines, then one shorter (maybe empty).
            let mut b64 = Vec::new();
            loop {
                let Some((bl, nx)) = next_line(buf, at) else {
                    return more(buf.len());
                };
                if nx > MAX_HEADER {
                    return Err(header_err("larger than 64 KiB"));
                }
                at = nx;
                if bl.len() > 64 {
                    return Err(header_err("a stanza body line is longer than 64 columns"));
                }
                b64.extend_from_slice(bl);
                if bl.len() < 64 {
                    break;
                }
            }
            let body = b64_decode(&b64)
                .ok_or_else(|| header_err("a stanza body is not canonical base64"))?;
            let ty = args.remove(0);
            stanzas.push(Stanza { ty, args, body });
        } else if line.starts_with(b"---") {
            let Some(mac64) = line.strip_prefix(b"--- ") else {
                return Err(header_err("the MAC line is malformed"));
            };
            if mac64.len() != 43 {
                return Err(header_err("the MAC line is malformed"));
            }
            let mac = b64_decode(mac64)
                .and_then(|m| <[u8; 32]>::try_from(m).ok())
                .ok_or_else(|| header_err("the MAC is not canonical base64"))?;
            return Ok(Parsed::Done(Header {
                stanzas,
                mac,
                mac_input: line_start + 3,
                len: at,
            }));
        } else {
            return Err(header_err("a line is neither a stanza nor the MAC line"));
        }
    }
}

fn hkdf32(ikm: &[u8], salt: Option<&[u8]>, info: &[u8]) -> Zeroizing<[u8; 32]> {
    let mut out = Zeroizing::new([0u8; 32]);
    // 32 bytes is far below HKDF-SHA256's limit: expand cannot fail.
    let _ = Hkdf::<Sha256>::new(salt, ikm).expand(info, &mut *out);
    out
}

fn open_body(wrap_key: &[u8; 32], body: &[u8]) -> Option<Zeroizing<[u8; 16]>> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(wrap_key));
    let pt = cipher
        .decrypt(Nonce::from_slice(&[0u8; 12]), body)
        .ok()
        .map(Zeroizing::new)?;
    let fk: [u8; 16] = pt.as_slice().try_into().ok()?;
    Some(Zeroizing::new(fk))
}

fn scrypt_key(pass: &str, salt16: &[u8], log_n: u8) -> Result<Zeroizing<[u8; 32]>, AgeError> {
    let mut salt = b"age-encryption.org/v1/scrypt".to_vec();
    salt.extend_from_slice(salt16);
    let params = scrypt::Params::new(log_n, 8, 1, 32)
        .map_err(|_| header_err("the scrypt work factor is not usable"))?;
    let mut out = Zeroizing::new([0u8; 32]);
    scrypt::scrypt(pass.as_bytes(), &salt, &params, &mut *out)
        .map_err(|_| header_err("scrypt failed"))?;
    Ok(out)
}

/// Recipient types that are known and refused by name.
fn describe_unsupported(names: &BTreeSet<String>) -> String {
    names.iter().cloned().collect::<Vec<_>>().join(", ")
}

fn unwrap_file_key(h: &Header, ids: &Identities) -> Result<Zeroizing<[u8; 16]>, AgeError> {
    if h.stanzas.iter().any(|s| s.ty == "scrypt") {
        if h.stanzas.len() != 1 {
            return Err(header_err("an scrypt stanza must be the only stanza"));
        }
        let s = &h.stanzas[0];
        if s.args.len() != 2 {
            return Err(header_err("an scrypt stanza has a salt and a work factor"));
        }
        let salt = b64_decode(s.args[0].as_bytes())
            .filter(|v| v.len() == 16)
            .ok_or_else(|| header_err("the scrypt salt is not 16 bytes of canonical base64"))?;
        let wf = s.args[1].as_bytes();
        if wf.is_empty() || wf.len() > 10 || !wf.iter().all(u8::is_ascii_digit) || wf[0] == b'0' {
            return Err(header_err("the scrypt work factor is not a plain decimal"));
        }
        let log_n: u64 = s.args[1]
            .parse()
            .map_err(|_| header_err("the scrypt work factor is not a number"))?;
        if log_n > MAX_LOG_N {
            return Err(AgeError::WorkFactor(log_n));
        }
        if s.body.len() != 32 {
            return Err(header_err("an scrypt stanza body is not 32 bytes"));
        }
        if ids.passphrases.is_empty() {
            return Err(AgeError::NeedsPassphrase);
        }
        for p in &ids.passphrases {
            let wk = scrypt_key(p, &salt, log_n as u8)?;
            if let Some(fk) = open_body(&wk, &s.body) {
                return Ok(fk);
            }
        }
        return Err(AgeError::NoMatch(" (wrong passphrase)".to_string()));
    }
    if ids.is_empty() {
        return Err(AgeError::NeedsKey);
    }
    let mut other = BTreeSet::new();
    for s in &h.stanzas {
        if s.ty != "X25519" {
            other.insert(s.ty.clone());
            continue;
        }
        if s.args.len() != 1 {
            return Err(header_err("an X25519 stanza has one argument"));
        }
        let share = b64_decode(s.args[0].as_bytes())
            .and_then(|v| <[u8; 32]>::try_from(v).ok())
            .ok_or_else(|| header_err("the X25519 share is not 32 bytes of canonical base64"))?;
        if s.body.len() != 32 {
            return Err(header_err("an X25519 stanza body is not 32 bytes"));
        }
        for sk in &ids.x25519 {
            let shared = Zeroizing::new(x25519_dalek::x25519(**sk, share));
            if shared.iter().all(|&b| b == 0) {
                return Err(header_err("the X25519 shared secret is all zero"));
            }
            let pk = x25519_dalek::x25519(**sk, x25519_dalek::X25519_BASEPOINT_BYTES);
            let mut salt = share.to_vec();
            salt.extend_from_slice(&pk);
            let wk = hkdf32(&*shared, Some(&salt), b"age-encryption.org/v1/X25519");
            if let Some(fk) = open_body(&wk, &s.body) {
                return Ok(fk);
            }
        }
    }
    if !other.is_empty() && !h.stanzas.iter().any(|s| s.ty == "X25519") {
        return Err(AgeError::Unsupported(describe_unsupported(&other)));
    }
    let note = if other.is_empty() {
        String::new()
    } else {
        format!(
            " (it is also encrypted to: {})",
            describe_unsupported(&other)
        )
    };
    Err(AgeError::NoMatch(note))
}

fn check_mac(h: &Header, file_key: &[u8; 16], header_bytes: &[u8]) -> Result<(), AgeError> {
    let key = hkdf32(file_key, None, b"header");
    let mut mac =
        <Hmac<Sha256> as Mac>::new_from_slice(&*key).map_err(|_| header_err("MAC key rejected"))?;
    mac.update(&header_bytes[..h.mac_input]);
    // verify_slice compares in constant time.
    mac.verify_slice(&h.mac).map_err(|_| AgeError::Mac)
}

fn chunk_nonce(index: u64, last: bool) -> [u8; 12] {
    let mut n = [0u8; 12];
    n[3..11].copy_from_slice(&index.to_be_bytes());
    n[11] = u8::from(last);
    n
}

fn open_chunk(key: &[u8; 32], index: u64, last: bool, ct: &[u8]) -> Result<Vec<u8>, AgeError> {
    let cipher = ChaCha20Poly1305::new(Key::from_slice(key));
    cipher
        .decrypt(
            Nonce::from_slice(&chunk_nonce(index, last)),
            Payload { msg: ct, aad: &[] },
        )
        .map_err(|_| AgeError::Chunk {
            index,
            why: if last {
                "the last chunk: the file is truncated or altered"
            } else {
                "altered, or a final chunk before the end"
            },
        })
}

// ---------------------------------------------------------------------------
// The reader
// ---------------------------------------------------------------------------

struct Lru {
    map: HashMap<u64, (Arc<Vec<u8>>, u64)>,
    tick: u64,
}

impl Lru {
    fn get(&mut self, i: u64) -> Option<Arc<Vec<u8>>> {
        self.tick += 1;
        let t = self.tick;
        self.map.get_mut(&i).map(|e| {
            e.1 = t;
            e.0.clone()
        })
    }

    fn put(&mut self, i: u64, v: Arc<Vec<u8>>) {
        self.tick += 1;
        self.map.insert(i, (v, self.tick));
        while self.map.len() > LRU_CHUNKS {
            let Some((&oldest, _)) = self.map.iter().min_by_key(|(_, e)| e.1) else {
                break;
            };
            self.map.remove(&oldest);
        }
    }
}

/// The plaintext of an age file, served by range from the ciphertext below.
pub struct AgeReader<R> {
    inner: R,
    key: Zeroizing<[u8; 32]>,
    /// Ciphertext offset of chunk 0.
    payload_off: u64,
    /// Ciphertext bytes of the last chunk.
    last_ct: u64,
    plain_len: u64,
    nchunks: u64,
    /// Ciphertext from offset 0, as read at open.
    prefix: Vec<u8>,
    /// Chunks `0..k` that the first read held whole, decrypted at open and kept.
    pinned: Vec<Arc<Vec<u8>>>,
    lru: Mutex<Lru>,
}

impl<R: RangeReader> AgeReader<R> {
    /// Open the age file `inner` with `ids`. The first read covers the header
    /// and about 128 KiB of plaintext (less when the reader already holds a
    /// prefix of the file). Nothing past that is read: see [`verify_last`](Self::verify_last).
    pub fn open(inner: R, ids: &Identities) -> Result<Self, AgeError> {
        let total = inner.len();
        let want = match inner.resident_prefix() {
            0 => OPEN_READ,
            n => n,
        }
        .min(total);
        let prefix = inner.read_at(0, want)?;
        Self::open_with_prefix(inner, prefix, ids)
    }

    /// [`open`](Self::open) when the caller already has the first bytes of the
    /// ciphertext (`prefix`).
    pub fn open_with_prefix(inner: R, prefix: Vec<u8>, ids: &Identities) -> Result<Self, AgeError> {
        let total = inner.len();
        match detect(&prefix) {
            Detect::Armored => return Err(AgeError::Armored),
            Detect::Plain if prefix.len() >= MAGIC.len() => {
                return Err(header_err("not an age file"));
            }
            _ => {}
        }
        let mut prefix = prefix;
        let header = loop {
            match parse_header(&prefix, prefix.len() as u64 >= total)? {
                Parsed::Done(h) => break h,
                Parsed::More => {
                    // The header outgrew the first read: one more, to the cap.
                    let to = (MAX_HEADER as u64 + 1 + 16).min(total);
                    if to <= prefix.len() as u64 {
                        return Err(header_err("ends before the MAC line (truncated file)"));
                    }
                    prefix = inner.read_at(0, to)?;
                }
            }
        };
        let file_key = unwrap_file_key(&header, ids)?;
        check_mac(&header, &file_key, &prefix)?;
        let hdr = header.len as u64;
        if total < hdr + 16 {
            return Err(header_err(
                "the 16-byte payload nonce is missing (truncated file)",
            ));
        }
        if (prefix.len() as u64) < hdr + 16 {
            prefix = inner.read_at(0, (hdr + 16 + OPEN_READ).min(total))?;
        }
        let nonce = &prefix[hdr as usize..hdr as usize + 16];
        let key = hkdf32(&*file_key, Some(nonce), b"payload");
        let payload_off = hdr + 16;
        let cipher_len = total - payload_off;
        if cipher_len == 0 {
            return Err(AgeError::Payload("no chunks (truncated file)".into()));
        }
        let nchunks = cipher_len.div_ceil(CHUNK_CT as u64);
        let last_ct = cipher_len - (nchunks - 1) * CHUNK_CT as u64;
        if last_ct < TAG as u64 {
            return Err(AgeError::Payload(
                "the last chunk is shorter than its tag (truncated file)".into(),
            ));
        }
        if nchunks > 1 && last_ct == TAG as u64 {
            return Err(AgeError::Payload(
                "the last chunk is empty (a file cut at a chunk edge, or padded)".into(),
            ));
        }
        let plain_len = cipher_len - TAG as u64 * nchunks;
        let mut r = AgeReader {
            inner,
            key,
            payload_off,
            last_ct,
            plain_len,
            nchunks,
            prefix,
            pinned: Vec::new(),
            lru: Mutex::new(Lru {
                map: HashMap::new(),
                tick: 0,
            }),
        };
        // The chunks the first read holds whole.
        let mut pinned = Vec::new();
        for i in 0..nchunks.min(PINNED_MAX) {
            let (off, len) = r.ct_range(i);
            if off + len > r.prefix.len() as u64 {
                break;
            }
            let ct = &r.prefix[off as usize..(off + len) as usize];
            pinned.push(Arc::new(open_chunk(&r.key, i, i == nchunks - 1, ct)?));
        }
        r.pinned = pinned;
        Ok(r)
    }

    /// Authenticate the last chunk, with the final flag. Open does not: the
    /// last chunk is checked whenever it is read, and a file cut short is caught
    /// at open by the `.rete`'s own length check (the inner header names the
    /// file length). A caller that wants the check without reading (a
    /// decrypt, which reads everything anyway) calls this first.
    pub fn verify_last(&self) -> Result<(), AgeError> {
        let last = self.nchunks - 1;
        let mut want = BTreeSet::new();
        want.insert(last);
        self.chunks(&want, false).map(|_| ()).map_err(|e| {
            // A chunk failure travels as an io error; give it back as itself.
            match e.get_ref().and_then(|i| i.downcast_ref::<AgeError>()) {
                Some(AgeError::Chunk { index, why }) => AgeError::Chunk { index: *index, why },
                _ => AgeError::Io(e),
            }
        })
    }

    /// Ciphertext offset and length of chunk `i`.
    fn ct_range(&self, i: u64) -> (u64, u64) {
        let off = self.payload_off + i * CHUNK_CT as u64;
        let len = if i + 1 == self.nchunks {
            self.last_ct
        } else {
            CHUNK_CT as u64
        };
        (off, len)
    }

    fn held(&self, i: u64) -> Option<Arc<Vec<u8>>> {
        if let Some(c) = self.pinned.get(i as usize) {
            return Some(c.clone());
        }
        self.lru.lock().unwrap_or_else(|e| e.into_inner()).get(i)
    }

    /// Decrypted chunks `idx`, one ciphertext request per run of missing ones.
    fn chunks(
        &self,
        idx: &BTreeSet<u64>,
        scattered: bool,
    ) -> io::Result<HashMap<u64, Arc<Vec<u8>>>> {
        let mut out = HashMap::new();
        let mut runs: Vec<(u64, u64)> = Vec::new(); // (first chunk, count)
        for &i in idx {
            if let Some(c) = self.held(i) {
                out.insert(i, c);
                continue;
            }
            match runs.last_mut() {
                Some((f, n)) if *f + *n == i && *n < MAX_RUN => *n += 1,
                _ => runs.push((i, 1)),
            }
        }
        if runs.is_empty() {
            return Ok(out);
        }
        // Each run is a ciphertext span; what the open already holds is not asked again.
        let have = self.prefix.len() as u64;
        let mut asks: Vec<(u64, u64)> = Vec::new();
        let mut spans: Vec<(u64, u64)> = Vec::new();
        for &(first, n) in &runs {
            let (off, _) = self.ct_range(first);
            let (loff, llen) = self.ct_range(first + n - 1);
            let end = loff + llen;
            spans.push((off, end));
            let from = off.max(have.min(end));
            if from < end {
                asks.push((from, end - from));
            }
        }
        let got = if scattered {
            self.inner.read_many_scattered(&asks)?
        } else {
            self.inner.read_many(&asks)?
        };
        let mut got = got.into_iter();
        for (&(first, n), &(off, end)) in runs.iter().zip(&spans) {
            let from = off.max(have.min(end));
            let mut ct: Vec<u8> = Vec::with_capacity((end - off) as usize);
            if off < have {
                let upto = have.min(end);
                ct.extend_from_slice(&self.prefix[off as usize..upto as usize]);
            }
            if from < end {
                let more = got.next().ok_or_else(|| {
                    io::Error::new(io::ErrorKind::UnexpectedEof, "short batch from the reader")
                })?;
                if more.len() as u64 != end - from {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "the reader returned a short range",
                    ));
                }
                ct.extend_from_slice(&more);
            }
            let mut lru = self.lru.lock().unwrap_or_else(|e| e.into_inner());
            for j in 0..n {
                let i = first + j;
                let (coff, clen) = self.ct_range(i);
                let s = (coff - off) as usize;
                let piece = ct.get(s..s + clen as usize).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::UnexpectedEof, "short ciphertext")
                })?;
                let pt = Arc::new(open_chunk(&self.key, i, i + 1 == self.nchunks, piece)?);
                lru.put(i, pt.clone());
                out.insert(i, pt);
            }
        }
        Ok(out)
    }

    fn check(&self, offset: u64, len: u64) -> io::Result<u64> {
        offset
            .checked_add(len)
            .filter(|end| *end <= self.plain_len)
            .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "range out of bounds"))
    }

    fn read_ranges(&self, ranges: &[(u64, u64)], scattered: bool) -> io::Result<Vec<Vec<u8>>> {
        let mut need = BTreeSet::new();
        for &(o, l) in ranges {
            self.check(o, l)?;
            if l > 0 {
                let a = o / CHUNK as u64;
                let b = (o + l - 1) / CHUNK as u64;
                need.extend(a..=b);
            }
        }
        let chunks = self.chunks(&need, scattered)?;
        let mut outs = Vec::with_capacity(ranges.len());
        for &(o, l) in ranges {
            let mut v = Vec::with_capacity(usize::try_from(l).map_err(|_| {
                io::Error::new(io::ErrorKind::InvalidInput, "range too large for memory")
            })?);
            let mut pos = o;
            let end = o + l;
            while pos < end {
                let i = pos / CHUNK as u64;
                let c = chunks
                    .get(&i)
                    .ok_or_else(|| io::Error::new(io::ErrorKind::UnexpectedEof, "chunk missing"))?;
                let s = (pos - i * CHUNK as u64) as usize;
                let e = (end.min((i + 1) * CHUNK as u64) - i * CHUNK as u64) as usize;
                let part = c.get(s..e).ok_or_else(|| {
                    io::Error::new(io::ErrorKind::UnexpectedEof, "chunk shorter than expected")
                })?;
                v.extend_from_slice(part);
                pos += (e - s) as u64;
            }
            outs.push(v);
        }
        Ok(outs)
    }
}

impl<R: RangeReader> RangeReader for AgeReader<R> {
    fn len(&self) -> u64 {
        self.plain_len
    }

    fn read_at(&self, offset: u64, len: u64) -> io::Result<Vec<u8>> {
        let mut v = self.read_ranges(&[(offset, len)], false)?;
        Ok(v.pop().unwrap_or_default())
    }

    fn read_many(&self, ranges: &[(u64, u64)]) -> io::Result<Vec<Vec<u8>>> {
        self.read_ranges(ranges, false)
    }

    fn read_many_scattered(&self, ranges: &[(u64, u64)]) -> io::Result<Vec<Vec<u8>>> {
        self.read_ranges(ranges, true)
    }

    fn concurrency(&self) -> usize {
        self.inner.concurrency()
    }

    fn resident_prefix(&self) -> u64 {
        self.pinned.iter().map(|c| c.len() as u64).sum()
    }

    fn is_local(&self) -> bool {
        self.inner.is_local()
    }

    fn counts_fetches(&self) -> bool {
        self.inner.counts_fetches()
    }
}

/// Decrypt a whole age file held in memory.
pub fn decrypt_all(bytes: &[u8], ids: &Identities) -> Result<Vec<u8>, AgeError> {
    let r = AgeReader::open(crate::reader::SliceReader::new(bytes), ids)?;
    r.verify_last()?;
    Ok(r.read_at(0, r.len())?)
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/// Who a file is encrypted to.
pub enum Recipients {
    /// One or more X25519 public keys.
    X25519(Vec<[u8; 32]>),
    /// A passphrase (an scrypt stanza, alone).
    Passphrase(String),
}

/// Random bytes from the caller (the OS in the CLI, a fixed stream in tests).
pub type Fill<'a> = &'a mut dyn FnMut(&mut [u8]) -> io::Result<()>;

fn wrap64(s: &str, out: &mut String) {
    let b = s.as_bytes();
    let mut i = 0;
    while b.len() - i >= 64 {
        out.push_str(&s[i..i + 64]);
        out.push('\n');
        i += 64;
    }
    out.push_str(&s[i..]);
    out.push('\n');
}

/// Encrypt `input` to `output` as a binary age v1 file, in 64 KiB chunks.
/// Returns the plaintext length.
pub fn encrypt<I: Read, O: Write>(
    mut input: I,
    mut output: O,
    to: &Recipients,
    fill: Fill<'_>,
) -> io::Result<u64> {
    let mut file_key = Zeroizing::new([0u8; 16]);
    fill(&mut *file_key)?;
    let bad = |m: &str| io::Error::new(io::ErrorKind::InvalidInput, m.to_string());
    let seal_key = |wk: &[u8; 32]| -> io::Result<Vec<u8>> {
        ChaCha20Poly1305::new(Key::from_slice(wk))
            .encrypt(Nonce::from_slice(&[0u8; 12]), &file_key[..])
            .map_err(|_| bad("could not wrap the file key"))
    };
    let mut head = String::from("age-encryption.org/v1\n");
    match to {
        Recipients::X25519(list) => {
            if list.is_empty() {
                return Err(bad("no recipient"));
            }
            for rcpt in list {
                let mut eph = Zeroizing::new([0u8; 32]);
                fill(&mut *eph)?;
                let share = x25519_dalek::x25519(*eph, x25519_dalek::X25519_BASEPOINT_BYTES);
                let shared = Zeroizing::new(x25519_dalek::x25519(*eph, *rcpt));
                if shared.iter().all(|&b| b == 0) {
                    return Err(bad(
                        "a recipient public key gives an all-zero shared secret",
                    ));
                }
                let mut salt = share.to_vec();
                salt.extend_from_slice(rcpt);
                let wk = hkdf32(&*shared, Some(&salt), b"age-encryption.org/v1/X25519");
                head.push_str("-> X25519 ");
                head.push_str(&b64_encode(&share));
                head.push('\n');
                wrap64(&b64_encode(&seal_key(&wk)?), &mut head);
            }
        }
        Recipients::Passphrase(p) => {
            let mut salt = [0u8; 16];
            fill(&mut salt)?;
            let wk = scrypt_key(p, &salt, WRITE_LOG_N).map_err(|e| bad(&e.to_string()))?;
            head.push_str(&format!(
                "-> scrypt {} {}\n",
                b64_encode(&salt),
                WRITE_LOG_N
            ));
            wrap64(&b64_encode(&seal_key(&wk)?), &mut head);
        }
    }
    head.push_str("---");
    let mac_key = hkdf32(&file_key[..], None, b"header");
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(&*mac_key).map_err(|_| bad("MAC key"))?;
    mac.update(head.as_bytes());
    let tag = mac.finalize().into_bytes();
    head.push(' ');
    head.push_str(&b64_encode(&tag));
    head.push('\n');
    output.write_all(head.as_bytes())?;
    let mut nonce = [0u8; 16];
    fill(&mut nonce)?;
    output.write_all(&nonce)?;
    let key = hkdf32(&file_key[..], Some(&nonce), b"payload");
    let cipher = ChaCha20Poly1305::new(Key::from_slice(&*key));

    // Read one chunk ahead so the last one (full or short, possibly empty
    // only when the input is) is sealed with the final flag.
    let mut read_chunk = |buf: &mut Vec<u8>| -> io::Result<()> {
        buf.clear();
        let mut limit = (&mut input).take(CHUNK as u64);
        limit.read_to_end(buf)?;
        Ok(())
    };
    let mut cur = Vec::with_capacity(CHUNK);
    let mut next = Vec::with_capacity(CHUNK);
    read_chunk(&mut cur)?;
    let mut index = 0u64;
    let mut total = 0u64;
    loop {
        let last = if cur.len() == CHUNK {
            read_chunk(&mut next)?;
            next.is_empty()
        } else {
            true
        };
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&chunk_nonce(index, last)),
                Payload {
                    msg: &cur,
                    aad: &[],
                },
            )
            .map_err(|_| bad("could not seal a chunk"))?;
        output.write_all(&ct)?;
        total += cur.len() as u64;
        if last {
            break;
        }
        std::mem::swap(&mut cur, &mut next);
        index += 1;
    }
    output.flush()?;
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_is_canonical_and_unpadded() {
        for n in 0..70usize {
            let data: Vec<u8> = (0..n).map(|i| (i * 7 + 1) as u8).collect();
            let s = b64_encode(&data);
            assert_eq!(b64_decode(s.as_bytes()).as_deref(), Some(&data[..]));
        }
        assert!(b64_decode(b"AA==").is_none(), "padding");
        assert!(b64_decode(b"AB").is_none(), "stray trailing bits");
        assert!(b64_decode(b"A").is_none());
        assert!(b64_decode(b"A-A_").is_none(), "url alphabet");
    }

    #[test]
    fn detect_by_prefix() {
        assert_eq!(detect(b"age-encryption.org/v1\n-> X"), Detect::Age);
        assert_eq!(
            detect(b"-----BEGIN AGE ENCRYPTED FILE-----\n"),
            Detect::Armored
        );
        assert_eq!(detect(b"RETE\x08"), Detect::Plain);
        assert_eq!(detect(b""), Detect::Plain);
    }

    #[test]
    fn identity_round_trip() {
        let sk = [7u8; 32];
        let s = encode_secret(&sk).unwrap();
        assert!(s.starts_with("AGE-SECRET-KEY-1"));
        let mut ids = Identities::new();
        ids.add_secret_key(&s).unwrap();
        let r = recipient_of_secret(&s).unwrap();
        assert!(r.starts_with("age1"));
        assert!(parse_recipient(&r).is_ok());
        assert!(ids.add_secret_key("age1qqqq").is_err());
    }
}
