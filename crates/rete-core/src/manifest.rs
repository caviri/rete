//! **Manifest** — a writable *logical graph* as an ordered log of immutable
//! `.rete` segments.
//!
//! A `.rete` file is deliberately immutable: sorted delta-encoded tiles,
//! offset-chained sections, a content hash over the whole payload — that is
//! what makes it range-cacheable forever. Mutation therefore lives *outside*
//! the file, LSM-style: a small JSON **manifest** lists an ordered log of
//! entries, each contributing an optional **adds** segment and an optional
//! **dels** segment (a *tombstone* file — a plain `.rete` whose quads are the
//! deleted quads). The visible graph is the ordered fold
//!
//! ```text
//! visible = ∅
//! for entry in log:  visible = (visible ∖ entry.dels) ∪ entry.adds
//! ```
//!
//! so deletion, update (delete + insert — RDF has no in-place update), and
//! re-add-after-delete all follow from entry order. Compaction folds the log
//! into one fresh `.rete` and resets it to a single entry. The manifest is the
//! only mutable object; segments are content-addressed by the 16-byte blake3
//! content hash every `.rete` already carries in its header.
//!
//! **Version 2** (opt-in) splits the one mutable object in two: the manifest
//! file becomes a **head** that names an immutable **revision** document
//! (parent, generation, request id and fingerprint, and the whole pinned
//! log). Writers publish by moving the head from one revision to the next with
//! a compare-and-swap; readers read the head once and use immutable
//! references from then on. See [`Head`], [`Revision`] and [`WriteOutcome`].
//!
//! This module is the pure data model: parse/serialize (`serde_json`, matching
//! the Dataset Card convention) and the fold. All I/O — resolving segment
//! URLs, verifying descriptors, journals — lives in the CLI layer.

use std::collections::BTreeSet;

use serde_json::{json, Value};

use crate::ingest::RawQuad;

/// The manifest format version this build reads and writes.
pub const MANIFEST_VERSION: u64 = 1;

/// Conventional manifest file suffix (a plain `.json` also parses).
pub const MANIFEST_SUFFIX: &str = ".rete-manifest.json";

/// One immutable segment: where it is and what it must be. `url` is either
/// absolute `http(s)://` or relative to the manifest's own location. `size`
/// and `blake3_16` (hex of header bytes 8..24, the content hash) pin the exact
/// artifact — the same release contract `datasets.lock.json` uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SegmentRef {
    /// Where the segment lives: absolute `http(s)://`, or relative to the manifest.
    pub url: String,
    /// The exact file size in bytes.
    pub size: u64,
    /// Hex of the 16-byte blake3 content hash (header bytes 8..24).
    pub blake3_16: String,
}

/// One log entry: net additions and/or net deletions (tombstones). Within an
/// entry `adds ∩ dels = ∅` by construction (a seal nets the journal per quad),
/// so their relative order does not matter; *entries* are strictly ordered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogEntry {
    /// Quads this entry adds to the visible graph.
    pub adds: Option<SegmentRef>,
    /// Quads this entry deletes (a tombstone segment).
    pub dels: Option<SegmentRef>,
}

/// A parsed manifest: the ordered segment log plus the generation counter
/// readers use to detect staleness (one ETag-sized poll, never the data).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    /// The logical graph's name (segment files are conventionally named from it).
    pub name: String,
    /// Monotonic change counter: bumped by every append/seal/compact.
    pub generation: u64,
    /// The ordered segment log; the visible graph is its fold.
    pub log: Vec<LogEntry>,
}

/// Manifest parse/validation failure — the message says what and where.
#[derive(Debug)]
pub struct ManifestError(/** what failed, and where in the document */ pub String);

impl std::fmt::Display for ManifestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "manifest: {}", self.0)
    }
}

impl std::error::Error for ManifestError {}

fn err(msg: impl Into<String>) -> ManifestError {
    ManifestError(msg.into())
}

fn segment_from_json(v: &Value, at: &str) -> Result<SegmentRef, ManifestError> {
    let url = v["url"]
        .as_str()
        .ok_or_else(|| err(format!("{at}: missing string `url`")))?;
    let size = v["size"]
        .as_u64()
        .ok_or_else(|| err(format!("{at}: missing integer `size`")))?;
    let blake3_16 = v["blake3_16"]
        .as_str()
        .ok_or_else(|| err(format!("{at}: missing string `blake3_16`")))?;
    if blake3_16.len() != 32 || !blake3_16.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(err(format!(
            "{at}: `blake3_16` must be 32 hex chars, got {blake3_16:?}"
        )));
    }
    Ok(SegmentRef {
        url: url.to_string(),
        size,
        blake3_16: blake3_16.to_ascii_lowercase(),
    })
}

fn segment_to_json(s: &SegmentRef) -> Value {
    json!({ "url": s.url, "size": s.size, "blake3_16": s.blake3_16 })
}

impl Manifest {
    /// Parse and validate a manifest JSON document.
    pub fn parse(text: &str) -> Result<Manifest, ManifestError> {
        let v: Value = serde_json::from_str(text).map_err(|e| err(format!("invalid JSON: {e}")))?;
        let version = v["rete_manifest"]
            .as_u64()
            .ok_or_else(|| err("missing integer `rete_manifest` version field"))?;
        if version != MANIFEST_VERSION {
            return Err(err(format!(
                "version {version} not supported (this build reads {MANIFEST_VERSION})"
            )));
        }
        let name = v["name"]
            .as_str()
            .ok_or_else(|| err("missing string `name`"))?
            .to_string();
        let generation = v["generation"]
            .as_u64()
            .ok_or_else(|| err("missing integer `generation`"))?;
        let log_json = v["log"]
            .as_array()
            .ok_or_else(|| err("missing array `log`"))?;
        let mut log = Vec::with_capacity(log_json.len());
        for (i, entry) in log_json.iter().enumerate() {
            let adds = match &entry["adds"] {
                Value::Null => None,
                other => Some(segment_from_json(other, &format!("log[{i}].adds"))?),
            };
            let dels = match &entry["dels"] {
                Value::Null => None,
                other => Some(segment_from_json(other, &format!("log[{i}].dels"))?),
            };
            if adds.is_none() && dels.is_none() {
                return Err(err(format!("log[{i}]: needs `adds` and/or `dels`")));
            }
            log.push(LogEntry { adds, dels });
        }
        Ok(Manifest {
            name,
            generation,
            log,
        })
    }

    /// Serialize back to the canonical pretty JSON document.
    pub fn to_json_pretty(&self) -> String {
        let log: Vec<Value> = self
            .log
            .iter()
            .map(|e| {
                let mut entry = serde_json::Map::new();
                if let Some(a) = &e.adds {
                    entry.insert("adds".into(), segment_to_json(a));
                }
                if let Some(d) = &e.dels {
                    entry.insert("dels".into(), segment_to_json(d));
                }
                Value::Object(entry)
            })
            .collect();
        let doc = json!({
            "rete_manifest": MANIFEST_VERSION,
            "name": self.name,
            "generation": self.generation,
            "log": log,
        });
        serde_json::to_string_pretty(&doc).expect("static shape") + "\n"
    }

    /// Every segment reference in log order (adds before dels within an entry),
    /// for verification/listing.
    pub fn segments(&self) -> impl Iterator<Item = (&SegmentRef, /* is_dels: */ bool)> {
        self.log.iter().flat_map(|e| {
            e.adds
                .iter()
                .map(|s| (s, false))
                .chain(e.dels.iter().map(|s| (s, true)))
        })
    }
}

/// Apply one log entry to the visible set: `(visible ∖ dels) ∪ adds`. Entries
/// must be applied in log order — that order is what makes delete-then-re-add
/// (and the reverse) mean what the writer meant.
pub fn fold_entry(
    visible: &mut BTreeSet<RawQuad>,
    dels: impl IntoIterator<Item = RawQuad>,
    adds: impl IntoIterator<Item = RawQuad>,
) {
    for q in dels {
        visible.remove(&q);
    }
    for q in adds {
        visible.insert(q);
    }
}

// ---------------------------------------------------------------------------
// Version 2: a mutable head over immutable revisions
// ---------------------------------------------------------------------------

/// The opt-in version-2 manifest. The file a user names is only a **head**: a
/// few lines that point at one immutable *revision* document. Version 1
/// stays readable and writable by this build; a build that knows only
/// version 1 refuses a version-2 head (its `rete_manifest` field is 2), so it
/// can neither read nor modify it.
pub const MANIFEST_VERSION_2: u64 = 2;

/// The mutable pointer of a version-2 manifest: the one object that is ever
/// replaced. Everything it names is immutable and content-addressed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Head {
    /// The logical graph's name.
    pub name: String,
    /// Content id of the current revision: the blake3 hash (64 hex chars) of
    /// the revision document's exact bytes.
    pub revision: String,
    /// The revision's generation, repeated here so a poll needs only the head.
    pub generation: u64,
    /// Where the revision document lives, relative to the head.
    pub url: String,
}

/// What a revision did to the visible graph. It decides whether a writer
/// whose base is older may be rebased over it (see [`RevisionKind::rebase_safe`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevisionKind {
    /// The first revision of a graph created as version 2.
    Init,
    /// A version-1 manifest carried over unchanged.
    Migrate,
    /// Only insertions: an entry without a tombstone segment.
    Append,
    /// At least one deletion (a replacement, a clear, a sealed journal that
    /// deleted): the visible graph changed in a way that depends on what was
    /// there.
    Update,
    /// The log folded into one segment; the visible graph is unchanged.
    Compact,
    /// A kind this build does not know. Never safe to rebase over.
    Unknown(String),
}

impl RevisionKind {
    fn as_str(&self) -> &str {
        match self {
            RevisionKind::Init => "init",
            RevisionKind::Migrate => "migrate",
            RevisionKind::Append => "append",
            RevisionKind::Update => "update",
            RevisionKind::Compact => "compact",
            RevisionKind::Unknown(s) => s,
        }
    }

    fn from_str(s: &str) -> RevisionKind {
        match s {
            "init" => RevisionKind::Init,
            "migrate" => RevisionKind::Migrate,
            "append" => RevisionKind::Append,
            "update" => RevisionKind::Update,
            "compact" => RevisionKind::Compact,
            other => RevisionKind::Unknown(other.to_string()),
        }
    }

    /// May an insert-only batch based on an older revision be replayed on top
    /// of a revision of this kind? Yes when it only added quads or did not
    /// change the visible graph at all.
    pub fn rebase_safe(&self) -> bool {
        matches!(
            self,
            RevisionKind::Append | RevisionKind::Compact | RevisionKind::Migrate
        )
    }
}

/// Who asked for a revision, and for what: the identity a retry is matched by.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    /// Chosen by the writer before it sends anything.
    pub id: String,
    /// Hex blake3 of the operation and the contents of its segments
    /// ([`fingerprint`]). The same id with another fingerprint is an error.
    pub fingerprint: String,
}

/// One immutable revision: the whole resolved log plus its place in history.
/// A compaction revision keeps its `parent`, so history stays walkable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Revision {
    /// The logical graph's name.
    pub name: String,
    /// The revision this one was built on; `None` for the first.
    pub parent: Option<String>,
    /// Monotonic: the parent's generation plus one.
    pub generation: u64,
    /// What the revision did.
    pub kind: RevisionKind,
    /// The request that produced it.
    pub request: Request,
    /// The segment pins that resolve the graph, in fold order.
    pub log: Vec<LogEntry>,
}

/// What a writer is told. Receipts are derived from the stored revision, so a
/// retry is answered with the original one even after the head has moved on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    /// Content id of the revision that holds the request.
    pub revision: String,
    /// Its generation.
    pub generation: u64,
    /// The request id it answered.
    pub request_id: String,
}

/// The three results of a write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WriteOutcome {
    /// This call advanced the head.
    Committed(Receipt),
    /// An earlier call with the same request id already did; this is its receipt.
    AlreadyCommitted(Receipt),
    /// The head is not where the writer's change can be applied.
    Conflict {
        /// The revision the writer based its change on (`None`: the graph did not exist yet).
        expected: Option<String>,
        /// The revision the head names now (`None`: no head).
        current: Option<String>,
    },
}

/// Is `id` usable as a request id: 1 to 128 characters of `[A-Za-z0-9._:-]`.
pub fn valid_request_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Content id of a revision document: blake3 of its bytes, lowercase hex.
pub fn revision_id(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// The fingerprint a request id is bound to: the operation (`kind`) and the
/// pins of the segments it carries, never their paths. The pins are bound in
/// a fixed order: adds, then dels.
pub fn fingerprint(kind: &str, adds: Option<&SegmentRef>, dels: Option<&SegmentRef>) -> String {
    let mut h = blake3::Hasher::new();
    h.update(kind.as_bytes());
    for seg in [adds, dels] {
        h.update(&[0]);
        if let Some(s) = seg {
            h.update(s.blake3_16.as_bytes());
            h.update(&s.size.to_le_bytes());
        }
    }
    h.finalize().to_hex().to_string()
}

fn log_to_json(log: &[LogEntry]) -> Vec<Value> {
    log.iter()
        .map(|e| {
            let mut entry = serde_json::Map::new();
            if let Some(a) = &e.adds {
                entry.insert("adds".into(), segment_to_json(a));
            }
            if let Some(d) = &e.dels {
                entry.insert("dels".into(), segment_to_json(d));
            }
            Value::Object(entry)
        })
        .collect()
}

fn log_from_json(v: &Value) -> Result<Vec<LogEntry>, ManifestError> {
    let log_json = v["log"]
        .as_array()
        .ok_or_else(|| err("missing array `log`"))?;
    let mut log = Vec::with_capacity(log_json.len());
    for (i, entry) in log_json.iter().enumerate() {
        let adds = match &entry["adds"] {
            Value::Null => None,
            other => Some(segment_from_json(other, &format!("log[{i}].adds"))?),
        };
        let dels = match &entry["dels"] {
            Value::Null => None,
            other => Some(segment_from_json(other, &format!("log[{i}].dels"))?),
        };
        if adds.is_none() && dels.is_none() {
            return Err(err(format!("log[{i}]: needs `adds` and/or `dels`")));
        }
        log.push(LogEntry { adds, dels });
    }
    Ok(log)
}

fn check_version(v: &Value, want: u64, field: &str) -> Result<(), ManifestError> {
    let version = v[field]
        .as_u64()
        .ok_or_else(|| err(format!("missing integer `{field}` version field")))?;
    if version != want {
        return Err(err(format!(
            "version {version} not supported here (expected {want})"
        )));
    }
    Ok(())
}

impl Head {
    /// Parse a version-2 head document.
    pub fn parse(text: &str) -> Result<Head, ManifestError> {
        let v: Value = serde_json::from_str(text).map_err(|e| err(format!("invalid JSON: {e}")))?;
        check_version(&v, MANIFEST_VERSION_2, "rete_manifest")?;
        let revision = v["revision"]
            .as_str()
            .ok_or_else(|| err("missing string `revision`"))?;
        if !is_hex(revision, 64) {
            return Err(err(format!(
                "`revision` must be 64 hex chars, got {revision:?}"
            )));
        }
        Ok(Head {
            name: v["name"]
                .as_str()
                .ok_or_else(|| err("missing string `name`"))?
                .to_string(),
            revision: revision.to_ascii_lowercase(),
            generation: v["generation"]
                .as_u64()
                .ok_or_else(|| err("missing integer `generation`"))?,
            url: v["url"]
                .as_str()
                .ok_or_else(|| err("missing string `url`"))?
                .to_string(),
        })
    }

    /// Serialize the head (a few lines of JSON).
    pub fn to_json_pretty(&self) -> String {
        let doc = json!({
            "rete_manifest": MANIFEST_VERSION_2,
            "name": self.name,
            "revision": self.revision,
            "generation": self.generation,
            "url": self.url,
        });
        serde_json::to_string_pretty(&doc).expect("static shape") + "\n"
    }
}

impl Revision {
    /// Parse a revision document.
    pub fn parse(text: &str) -> Result<Revision, ManifestError> {
        let v: Value = serde_json::from_str(text).map_err(|e| err(format!("invalid JSON: {e}")))?;
        check_version(&v, MANIFEST_VERSION_2, "rete_revision")?;
        let parent = match &v["parent"] {
            Value::Null => None,
            Value::String(p) if is_hex(p, 64) => Some(p.to_ascii_lowercase()),
            other => {
                return Err(err(format!(
                    "`parent` must be null or 64 hex chars: {other}"
                )))
            }
        };
        let id = v["request"]["id"]
            .as_str()
            .ok_or_else(|| err("missing string `request.id`"))?;
        if !valid_request_id(id) {
            return Err(err(format!("invalid request id {id:?}")));
        }
        let fp = v["request"]["fingerprint"]
            .as_str()
            .ok_or_else(|| err("missing string `request.fingerprint`"))?;
        if !is_hex(fp, 64) {
            return Err(err("`request.fingerprint` must be 64 hex chars"));
        }
        Ok(Revision {
            name: v["name"]
                .as_str()
                .ok_or_else(|| err("missing string `name`"))?
                .to_string(),
            parent,
            generation: v["generation"]
                .as_u64()
                .ok_or_else(|| err("missing integer `generation`"))?,
            kind: RevisionKind::from_str(
                v["kind"]
                    .as_str()
                    .ok_or_else(|| err("missing string `kind`"))?,
            ),
            request: Request {
                id: id.to_string(),
                fingerprint: fp.to_ascii_lowercase(),
            },
            log: log_from_json(&v)?,
        })
    }

    /// The exact bytes that are stored; [`revision_id`] of them is the id.
    pub fn to_json_pretty(&self) -> String {
        let doc = json!({
            "rete_revision": MANIFEST_VERSION_2,
            "name": self.name,
            "parent": self.parent,
            "generation": self.generation,
            "kind": self.kind.as_str(),
            "request": { "id": self.request.id, "fingerprint": self.request.fingerprint },
            "log": log_to_json(&self.log),
        });
        serde_json::to_string_pretty(&doc).expect("static shape") + "\n"
    }

    /// The resolved view readers fold: name, generation and the pinned log.
    pub fn manifest(&self) -> Manifest {
        Manifest {
            name: self.name.clone(),
            generation: self.generation,
            log: self.log.clone(),
        }
    }
}

/// A manifest document of either version, told apart by its version field.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Document {
    /// A self-contained version-1 manifest.
    V1(Manifest),
    /// A version-2 head.
    V2(Head),
}

impl Document {
    /// Parse a manifest file of version 1 or 2; any other version is refused.
    pub fn parse(text: &str) -> Result<Document, ManifestError> {
        let v: Value = serde_json::from_str(text).map_err(|e| err(format!("invalid JSON: {e}")))?;
        match v["rete_manifest"].as_u64() {
            Some(MANIFEST_VERSION) => Manifest::parse(text).map(Document::V1),
            Some(MANIFEST_VERSION_2) => Head::parse(text).map(Document::V2),
            Some(other) => Err(err(format!(
                "version {other} not supported (this build reads {MANIFEST_VERSION} and {MANIFEST_VERSION_2})"
            ))),
            None => Err(err("missing integer `rete_manifest` version field")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn q(s: &str) -> RawQuad {
        (
            format!("<http://ex/{s}>"),
            "<http://ex/p>".into(),
            "<http://ex/o>".into(),
            None,
        )
    }

    fn seg(url: &str) -> SegmentRef {
        SegmentRef {
            url: url.into(),
            size: 123,
            blake3_16: "00112233445566778899aabbccddeeff".into(),
        }
    }

    #[test]
    fn roundtrip() {
        let m = Manifest {
            name: "demo".into(),
            generation: 7,
            log: vec![
                LogEntry {
                    adds: Some(seg("base.rete")),
                    dels: None,
                },
                LogEntry {
                    adds: Some(seg("delta-g2.rete")),
                    dels: Some(seg("delta-g2.tomb.rete")),
                },
            ],
        };
        let parsed = Manifest::parse(&m.to_json_pretty()).unwrap();
        assert_eq!(parsed, m);
    }

    #[test]
    fn rejects_bad_documents() {
        assert!(Manifest::parse("{}").is_err());
        assert!(Manifest::parse(
            r#"{"rete_manifest": 99, "name": "x", "generation": 0, "log": []}"#
        )
        .is_err());
        // An entry with neither adds nor dels is meaningless.
        let empty_entry = r#"{"rete_manifest": 1, "name": "x", "generation": 0, "log": [{}]}"#;
        assert!(Manifest::parse(empty_entry).is_err());
        // Hash must be 32 hex chars.
        let bad_hash = r#"{"rete_manifest": 1, "name": "x", "generation": 0,
            "log": [{"adds": {"url": "a.rete", "size": 1, "blake3_16": "zz"}}]}"#;
        assert!(Manifest::parse(bad_hash).is_err());
    }

    #[test]
    fn fold_is_ordered_last_writer_wins() {
        let mut visible = BTreeSet::new();
        // gen 1: add a, b
        fold_entry(&mut visible, [], [q("a"), q("b")]);
        // gen 2: delete a
        fold_entry(&mut visible, [q("a")], []);
        assert!(!visible.contains(&q("a")) && visible.contains(&q("b")));
        // gen 3: re-add a — later entry wins over the older tombstone
        fold_entry(&mut visible, [], [q("a")]);
        assert!(visible.contains(&q("a")));
        // deleting a quad that was never present is a no-op
        fold_entry(&mut visible, [q("ghost")], []);
        assert_eq!(visible.len(), 2);
    }

    #[test]
    fn update_is_delete_plus_insert() {
        let old = (
            "<http://ex/a>".to_string(),
            "<http://ex/name>".to_string(),
            "\"Old\"".to_string(),
            None,
        );
        let new = (
            "<http://ex/a>".to_string(),
            "<http://ex/name>".to_string(),
            "\"New\"".to_string(),
            None,
        );
        let mut visible = BTreeSet::from([old.clone()]);
        fold_entry(&mut visible, [old], [new.clone()]);
        assert_eq!(visible, BTreeSet::from([new]));
    }

    fn rev(parent: Option<&str>, generation: u64, kind: RevisionKind, id: &str) -> Revision {
        Revision {
            name: "demo".into(),
            parent: parent.map(str::to_string),
            generation,
            kind,
            request: Request {
                id: id.into(),
                fingerprint: fingerprint("append", Some(&seg("a.rete")), None),
            },
            log: vec![LogEntry {
                adds: Some(seg("a.rete")),
                dels: None,
            }],
        }
    }

    #[test]
    fn v2_head_and_revision_roundtrip() {
        let r = rev(None, 1, RevisionKind::Init, "req-1");
        let text = r.to_json_pretty();
        assert_eq!(Revision::parse(&text).unwrap(), r);
        let id = revision_id(text.as_bytes());
        assert_eq!(id.len(), 64);
        // The id follows the bytes: any change is a different revision.
        assert_ne!(id, revision_id(text.replace("req-1", "req-2").as_bytes()));

        let head = Head {
            name: "demo".into(),
            revision: id,
            generation: 1,
            url: "demo.d/rev/x.json".into(),
        };
        assert_eq!(Head::parse(&head.to_json_pretty()).unwrap(), head);
        match Document::parse(&head.to_json_pretty()).unwrap() {
            Document::V2(h) => assert_eq!(h, head),
            Document::V1(_) => panic!("a version-2 head parsed as version 1"),
        }
    }

    #[test]
    fn a_compaction_revision_keeps_its_parent() {
        let parent = "ab".repeat(32);
        let c = rev(Some(&parent), 5, RevisionKind::Compact, "req-c");
        let back = Revision::parse(&c.to_json_pretty()).unwrap();
        assert_eq!(back.parent.as_deref(), Some(parent.as_str()));
        assert_eq!(back.generation, 5);
        assert!(back.kind.rebase_safe());
    }

    /// The legacy parser is what an older build runs: it must refuse a head
    /// instead of reading it as an empty or partial manifest.
    #[test]
    fn a_version_1_reader_refuses_a_version_2_head() {
        let head = Head {
            name: "demo".into(),
            revision: "00".repeat(32),
            generation: 9,
            url: "demo.d/rev/x.json".into(),
        };
        let text = head.to_json_pretty();
        let e = Manifest::parse(&text).unwrap_err().to_string();
        assert!(e.contains("version 2 not supported"), "{e}");
        // A build that knows both versions reads each by its own parser.
        assert!(matches!(Document::parse(&text), Ok(Document::V2(_))));
        let v1 = Manifest {
            name: "x".into(),
            generation: 1,
            log: vec![],
        };
        assert!(matches!(
            Document::parse(&v1.to_json_pretty()),
            Ok(Document::V1(_))
        ));
        // A version nobody knows is refused by both.
        let v9 = r#"{"rete_manifest": 9, "name": "x"}"#;
        assert!(Document::parse(v9).is_err());
    }

    #[test]
    fn only_inserts_and_neutral_revisions_are_safe_to_rebase_over() {
        assert!(RevisionKind::Append.rebase_safe());
        assert!(RevisionKind::Compact.rebase_safe());
        assert!(RevisionKind::Migrate.rebase_safe());
        assert!(!RevisionKind::Update.rebase_safe());
        assert!(!RevisionKind::Init.rebase_safe());
        let unknown = RevisionKind::from_str("clear-graph");
        assert_eq!(unknown, RevisionKind::Unknown("clear-graph".into()));
        assert!(!unknown.rebase_safe());
        // An unknown kind survives a round trip, so history is not rewritten.
        let mut r = rev(None, 1, RevisionKind::Init, "r");
        r.kind = unknown.clone();
        assert_eq!(Revision::parse(&r.to_json_pretty()).unwrap().kind, unknown);
    }

    #[test]
    fn request_ids_and_fingerprints() {
        assert!(valid_request_id("req-1.a:b_c"));
        assert!(!valid_request_id(""));
        assert!(!valid_request_id("has space"));
        assert!(!valid_request_id(&"x".repeat(129)));
        let a = seg("a.rete");
        let mut b = seg("a.rete");
        b.blake3_16 = "ffeeddccbbaa99887766554433221100".into();
        // Bound to the contents and the operation, not to the path.
        assert_eq!(
            fingerprint("append", Some(&a), None),
            fingerprint("append", Some(&seg("elsewhere.rete")), None)
        );
        assert_ne!(
            fingerprint("append", Some(&a), None),
            fingerprint("append", Some(&b), None)
        );
        assert_ne!(
            fingerprint("append", Some(&a), None),
            fingerprint("update", Some(&a), None)
        );
        // The same segment as adds or as dels is not the same operation.
        assert_ne!(
            fingerprint("update", Some(&a), None),
            fingerprint("update", None, Some(&a))
        );
    }
}
