//! The one publication rule for a version-2 manifest, on any [`Store`].
//!
//! Every write (init, append, seal, compaction) goes through [`commit`]:
//!
//! 1. Segments are staged at content-addressed keys
//!    (`<manifest>.d/seg/<whole content hash>.rete`) and the candidate
//!    revision at `<manifest>.d/rev/<whole revision id>.json`. Both are
//!    durable before the head points at them, and neither is ever rewritten.
//! 2. The head is replaced with a compare-and-swap against the exact version
//!    that was read ([`Store::cas_head`]). If somebody else moved it, the
//!    writer reads again and decides ([`commit`] documents the table).
//! 3. A request id, chosen before anything is sent and bound to the operation
//!    and the contents of its segments, makes a retry safe: the id is looked up
//!    in committed history first, so a write whose answer was lost is
//!    reported as *already committed* with its original receipt, however
//!    many revisions (or compactions) came after it.
//!
//! Anything left behind by a lost race (staged segments, a candidate revision
//! the head never pointed at) stays where it is: nothing here deletes.

use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

use anyhow::Context as _;
use rete_core::manifest::{
    fingerprint, revision_id, valid_request_id, Document, Head, LogEntry, Manifest, Receipt,
    Request, Revision, RevisionKind, SegmentRef, WriteOutcome,
};

use super::store::{HeadPut, Store, Tag};

/// Where a manifest's immutable objects live, relative to its head.
#[derive(Debug, Clone)]
pub(crate) struct Layout {
    /// `<head file name minus .json>.d`
    pub dir: String,
}

impl Layout {
    /// From the manifest path or `s3://` URL.
    pub(crate) fn of(manifest: &str) -> Layout {
        let file = manifest.rsplit(['/', '\\']).next().unwrap_or(manifest);
        let stem = file.strip_suffix(".json").unwrap_or(file);
        Layout {
            dir: format!("{stem}.d"),
        }
    }

    pub(crate) fn segment_key(&self, blake3_16: &str, is_dels: bool) -> String {
        let suffix = if is_dels { ".tomb.rete" } else { ".rete" };
        format!("{}/seg/{blake3_16}{suffix}", self.dir)
    }

    pub(crate) fn revision_key(&self, id: &str) -> String {
        format!("{}/rev/{id}.json", self.dir)
    }
}

/// A resolved manifest: what a reader pins for one query.
pub(crate) struct Snapshot {
    pub manifest: Manifest,
    /// `Some` for a version-2 manifest.
    pub revision: Option<String>,
    pub parent: Option<String>,
    pub request_id: Option<String>,
    pub version: u64,
}

/// Read the head once and resolve it. `None`: there is no manifest yet. With
/// `at`, resolve that immutable revision instead of the head: a reader pinned
/// to a revision keeps seeing exactly it, whatever is committed later.
pub(crate) fn resolve(
    store: &dyn Store,
    layout: &Layout,
    at: Option<&str>,
) -> anyhow::Result<Option<Snapshot>> {
    if let Some(id) = at {
        let rev = History::new(store, layout).get(id)?;
        return Ok(Some(Snapshot {
            manifest: rev.manifest(),
            revision: Some(id.to_string()),
            parent: rev.parent,
            request_id: Some(rev.request.id),
            version: 2,
        }));
    }
    let Some((bytes, _tag)) = store.read_head()? else {
        return Ok(None);
    };
    let text =
        String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("{}: not UTF-8", store.describe()))?;
    let doc = Document::parse(&text).map_err(|e| anyhow::anyhow!("{}: {e}", store.describe()))?;
    Ok(Some(match doc {
        Document::V1(m) => Snapshot {
            manifest: m,
            revision: None,
            parent: None,
            request_id: None,
            version: 1,
        },
        Document::V2(head) => {
            let rev = History::new(store, layout).get_at(&head.revision, &head.url)?;
            Snapshot {
                manifest: rev.manifest(),
                revision: Some(head.revision),
                parent: rev.parent,
                request_id: Some(rev.request.id),
                version: 2,
            }
        }
    }))
}

/// Revisions read so far, by id. Revisions are immutable, so a cache is exact.
pub(crate) struct History<'a> {
    store: &'a dyn Store,
    layout: &'a Layout,
    cache: HashMap<String, Revision>,
}

impl<'a> History<'a> {
    pub(crate) fn new(store: &'a dyn Store, layout: &'a Layout) -> Self {
        History {
            store,
            layout,
            cache: HashMap::new(),
        }
    }

    fn get_at(&mut self, id: &str, key: &str) -> anyhow::Result<Revision> {
        if let Some(r) = self.cache.get(id) {
            return Ok(r.clone());
        }
        let bytes = self
            .store
            .read_all(key)
            .with_context(|| format!("revision {id} is named but cannot be read"))?;
        anyhow::ensure!(
            revision_id(&bytes) == id,
            "revision {id}: the stored document does not hash to its id (corrupt or replaced)"
        );
        let text =
            String::from_utf8(bytes).map_err(|_| anyhow::anyhow!("revision {id}: not UTF-8"))?;
        let rev = Revision::parse(&text).map_err(|e| anyhow::anyhow!("revision {id}: {e}"))?;
        self.cache.insert(id.to_string(), rev.clone());
        Ok(rev)
    }

    pub(crate) fn get(&mut self, id: &str) -> anyhow::Result<Revision> {
        let key = self.layout.revision_key(id);
        self.get_at(id, &key)
    }

    /// Walk from `head` towards the root and find the revision written for
    /// request `id`. Stops before `stop` (exclusive) when given.
    pub(crate) fn find_request(
        &mut self,
        head: &str,
        id: &str,
        stop: Option<&str>,
    ) -> anyhow::Result<Option<(String, Revision)>> {
        let mut at = Some(head.to_string());
        while let Some(cur) = at {
            if Some(cur.as_str()) == stop {
                return Ok(None);
            }
            let rev = self.get(&cur)?;
            if rev.request.id == id {
                return Ok(Some((cur, rev)));
            }
            at = rev.parent.clone();
        }
        Ok(None)
    }

    /// The revisions strictly after `base` up to and including `head`, newest
    /// first; `None` when `base` is not an ancestor of `head`.
    pub(crate) fn between(
        &mut self,
        head: &str,
        base: &str,
    ) -> anyhow::Result<Option<Vec<Revision>>> {
        let mut out = Vec::new();
        let mut at = Some(head.to_string());
        while let Some(cur) = at {
            if cur == base {
                return Ok(Some(out));
            }
            let rev = self.get(&cur)?;
            at = rev.parent.clone();
            out.push(rev);
        }
        Ok(None)
    }
}

/// One segment a writer brings: its pin as staged, the pin of what the caller
/// handed in (the fingerprint binds to that, so a retry that rescopes blank
/// nodes identically still matches), and where its bytes come from.
pub(crate) struct Staged {
    pub seg: SegmentRef,
    pub original: SegmentRef,
    pub source: StagedSource,
}

pub(crate) enum StagedSource {
    /// An absolute http(s) URL: pinned, not copied.
    Remote,
    Bytes(Vec<u8>),
}

/// What to publish.
pub(crate) enum Op {
    /// The first revision, holding one base segment.
    Init { base: Staged },
    /// One new log entry. Insert-only when `dels` is `None`.
    Batch {
        adds: Option<Staged>,
        dels: Option<Staged>,
    },
    /// Fold the log of the head into one segment.
    Compact { no_pyramid: bool },
}

/// How the caller wants the write to behave.
#[derive(Debug, Clone)]
pub(crate) struct Intent {
    /// Chosen before anything is sent (and before segments are staged: the
    /// blank-node scope derives from it).
    pub request_id: String,
    /// Did the caller name it? Then a prior commit may be anywhere in
    /// history, so the whole chain is searched; a generated id can only
    /// have landed after this call started.
    pub explicit_id: bool,
    /// The revision the change was computed against; the head read first
    /// when `None`.
    pub expected: Option<String>,
    /// How many times a lost race may be retried.
    pub retries: u32,
}

/// The outcome and what it cost.
#[derive(Debug)]
pub(crate) struct Report {
    pub outcome: WriteOutcome,
    pub request_id: String,
    pub attempts: u32,
    pub rebased_over: usize,
    pub kind: RevisionKind,
}

/// A fresh request id: `req-` and 24 hex characters from the process's random
/// hasher keys, the clock and the process id.
pub(crate) fn new_request_id() -> String {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0),
    );
    h.write_u32(std::process::id());
    let mut b = blake3::Hasher::new();
    b.update(&h.finish().to_le_bytes());
    b.update(&super::store::unique_suffix().into_bytes());
    format!("req-{}", &b.finalize().to_hex()[..24])
}

/// Test hooks, read from the environment. They exist so the concurrency and
/// lost-response tests can freeze a writer exactly before it publishes, or
/// make it vanish exactly after; neither is set in normal use.
mod hooks {
    use super::*;

    /// `RETE_MANIFEST_BARRIER=<dir>`: announce readiness by creating
    /// `<dir>/ready-<pid>`, then wait for `<dir>/go`.
    pub(super) fn barrier() {
        let Some(dir) = std::env::var_os("RETE_MANIFEST_BARRIER") else {
            return;
        };
        let dir = std::path::PathBuf::from(dir);
        let _ = std::fs::write(dir.join(format!("ready-{}", std::process::id())), b"");
        for _ in 0..24_000 {
            if dir.join("go").exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// `RETE_MANIFEST_EXIT_AFTER_PUBLISH=1`: the head moved, the answer is lost.
    pub(super) fn after_publish() {
        if std::env::var_os("RETE_MANIFEST_EXIT_AFTER_PUBLISH").is_some() {
            std::process::exit(70);
        }
    }
}

fn backoff(attempt: u32) {
    // A little jitter so writers that collided do not collide again in step.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let cap = 4u64 << attempt.min(6);
    std::thread::sleep(Duration::from_millis(
        1 + (nanos as u64 ^ std::process::id() as u64) % cap,
    ));
}

fn stage_segment(
    store: &dyn Store,
    layout: &Layout,
    s: &Staged,
    is_dels: bool,
) -> anyhow::Result<()> {
    let StagedSource::Bytes(data) = &s.source else {
        return Ok(());
    };
    store.put_immutable(&layout.segment_key(&s.seg.blake3_16, is_dels), data)
}

/// Publish `op`. The result is one of:
///
/// * **committed** — this call moved the head.
/// * **already committed** — the request id is in committed history; the
///   receipt is the original one, wherever the head is now.
/// * **conflict** — the head is not where the change can be applied: it moved
///   and the change is not an insert-only batch over insert-only (or
///   content-neutral) revisions, or the graph exists when `Init` expected none.
///
/// An insert-only batch whose base is behind the head is rebased on the
/// current head when everything in between only added quads or compacted; a
/// lost compare-and-swap is retried up to `intent.retries` times. A
/// compaction always works on the head it finds and starts over on a lost
/// race. Replacements, deletions and anything of an unknown kind get a
/// conflict, never a silent merge.
pub(crate) fn commit(
    store: &dyn Store,
    layout: &Layout,
    name: &str,
    op: Op,
    intent: &Intent,
) -> anyhow::Result<Report> {
    let explicit_id = intent.explicit_id;
    let id = intent.request_id.clone();
    anyhow::ensure!(
        valid_request_id(&id),
        "invalid request id {id:?}: use 1-128 characters of A-Z a-z 0-9 . _ : -"
    );
    if let Some(e) = &intent.expected {
        anyhow::ensure!(
            e.len() == 64 && e.bytes().all(|b| b.is_ascii_hexdigit()),
            "--expected-revision must be a 64-character revision id"
        );
    }
    let (kind, fp) = match &op {
        Op::Init { base } => (
            RevisionKind::Init,
            fingerprint("init", Some(&base.original), None),
        ),
        Op::Batch { adds, dels } => {
            let kind = if dels.is_some() {
                RevisionKind::Update
            } else {
                RevisionKind::Append
            };
            let label = if dels.is_some() { "update" } else { "append" };
            (
                kind,
                fingerprint(
                    label,
                    adds.as_ref().map(|s| &s.original),
                    dels.as_ref().map(|s| &s.original),
                ),
            )
        }
        Op::Compact { .. } => (RevisionKind::Compact, fingerprint("compact", None, None)),
    };
    let insert_only = matches!(&op, Op::Batch { dels: None, .. });

    // Segments first: durable before any revision or head can name them.
    match &op {
        Op::Init { base } => stage_segment(store, layout, base, false)?,
        Op::Batch { adds, dels } => {
            if let Some(a) = adds {
                stage_segment(store, layout, a, false)?;
            }
            if let Some(d) = dels {
                stage_segment(store, layout, d, true)?;
            }
        }
        Op::Compact { .. } => {}
    }

    let mut history = History::new(store, layout);
    let mut first_head: Option<Option<String>> = None;
    let mut attempts = 0u32;
    loop {
        attempts += 1;
        anyhow::ensure!(
            attempts <= intent.retries.saturating_add(1),
            "gave up after {} attempts: the head of {} kept moving (request {id}); \
             run the same command again with --request-id {id} to be sure it is not applied twice",
            attempts - 1,
            store.describe()
        );
        let head_read = store.read_head()?;
        let (head, tag): (Option<Head>, Option<Tag>) = match head_read {
            None => (None, None),
            Some((bytes, tag)) => {
                let text = String::from_utf8(bytes)
                    .map_err(|_| anyhow::anyhow!("{}: not UTF-8", store.describe()))?;
                match Document::parse(&text)
                    .map_err(|e| anyhow::anyhow!("{}: {e}", store.describe()))?
                {
                    Document::V2(h) => (Some(h), Some(tag)),
                    Document::V1(_) => anyhow::bail!(
                        "{} is a version-1 manifest; run `rete manifest migrate` first",
                        store.describe()
                    ),
                }
            }
        };
        let head_rev = head.as_ref().map(|h| h.revision.clone());
        let first = first_head.get_or_insert_with(|| head_rev.clone()).clone();

        // Is this request already in committed history?
        if let Some(h) = &head {
            let stop = if explicit_id { None } else { first.as_deref() };
            if let Some((rid, rev)) = history.find_request(&h.revision, &id, stop)? {
                anyhow::ensure!(
                    rev.request.fingerprint == fp,
                    "request id {id} was already used for a different operation \
                     (revision {rid}); pick a new id"
                );
                return Ok(Report {
                    outcome: WriteOutcome::AlreadyCommitted(Receipt {
                        revision: rid,
                        generation: rev.generation,
                        request_id: id.clone(),
                    }),
                    request_id: id,
                    attempts,
                    rebased_over: 0,
                    kind,
                });
            }
        }

        // Can the change be applied on this head?
        let mut rebased_over = 0;
        let parent: Option<Revision> = match (&op, &head) {
            (Op::Init { .. }, Some(h)) => {
                return Ok(conflict(
                    &id,
                    attempts,
                    kind,
                    None,
                    Some(h.revision.clone()),
                ));
            }
            (Op::Init { .. }, None) => None,
            (_, None) => anyhow::bail!(
                "no manifest at {}; run `rete manifest init` first",
                store.describe()
            ),
            (Op::Compact { .. }, Some(h)) => Some(history.get(&h.revision)?),
            (Op::Batch { .. }, Some(h)) => {
                let expected = intent.expected.clone().or_else(|| first.clone());
                if Some(&h.revision) != expected.as_ref() {
                    let exp = expected.clone().expect("a head was read, so a base exists");
                    let between = history.between(&h.revision, &exp)?;
                    match between {
                        Some(revs) if insert_only && revs.iter().all(|r| r.kind.rebase_safe()) => {
                            rebased_over = revs.len();
                        }
                        _ => {
                            return Ok(conflict(
                                &id,
                                attempts,
                                kind,
                                Some(exp),
                                Some(h.revision.clone()),
                            ));
                        }
                    }
                }
                Some(history.get(&h.revision)?)
            }
        };

        // The candidate log.
        let (log, compacted): (Vec<LogEntry>, Option<(Vec<u8>, SegmentRef)>) = match &op {
            Op::Init { base } => (
                vec![LogEntry {
                    adds: Some(base.seg.clone()),
                    dels: None,
                }],
                None,
            ),
            Op::Batch { adds, dels } => {
                let mut log = parent.as_ref().expect("parent").log.clone();
                log.push(LogEntry {
                    adds: adds.as_ref().map(|s| s.seg.clone()),
                    dels: dels.as_ref().map(|s| s.seg.clone()),
                });
                (log, None)
            }
            Op::Compact { no_pyramid } => {
                let m = parent.as_ref().expect("parent").manifest();
                let (image, seg) = super::build_compacted(store, layout, &m, *no_pyramid)?;
                (
                    vec![LogEntry {
                        adds: Some(seg.clone()),
                        dels: None,
                    }],
                    Some((image, seg)),
                )
            }
        };
        if let Some((image, seg)) = &compacted {
            store.put_immutable(&layout.segment_key(&seg.blake3_16, false), image)?;
        }
        let name = parent.as_ref().map(|p| p.name.as_str()).unwrap_or(name);
        let revision = Revision {
            name: name.to_string(),
            parent: head_rev.clone(),
            generation: parent.as_ref().map(|p| p.generation + 1).unwrap_or(1),
            kind: kind.clone(),
            request: Request {
                id: id.clone(),
                fingerprint: fp.clone(),
            },
            log,
        };
        let rev_text = revision.to_json_pretty();
        let rid = revision_id(rev_text.as_bytes());
        let rev_key = layout.revision_key(&rid);
        store.put_immutable(&rev_key, rev_text.as_bytes())?;
        let new_head = Head {
            name: name.to_string(),
            revision: rid.clone(),
            generation: revision.generation,
            url: rev_key,
        };

        hooks::barrier();
        let receipt = Receipt {
            revision: rid,
            generation: revision.generation,
            request_id: id.clone(),
        };
        match store.cas_head(new_head.to_json_pretty().as_bytes(), tag.as_ref())? {
            HeadPut::Done => {
                hooks::after_publish();
                return Ok(Report {
                    outcome: WriteOutcome::Committed(receipt),
                    request_id: id,
                    attempts,
                    rebased_over,
                    kind,
                });
            }
            HeadPut::PreconditionFailed => backoff(attempts),
            HeadPut::Ambiguous(why) => {
                // The write may have landed. Committed history is the truth.
                if let Some((bytes, _)) = store.read_head()? {
                    if let Ok(Document::V2(h)) = Document::parse(&String::from_utf8_lossy(&bytes)) {
                        if let Some((rid, rev)) =
                            history.find_request(&h.revision, &id, first.as_deref())?
                        {
                            if rev.request.fingerprint == fp {
                                return Ok(Report {
                                    outcome: WriteOutcome::Committed(Receipt {
                                        revision: rid,
                                        generation: rev.generation,
                                        request_id: id.clone(),
                                    }),
                                    request_id: id,
                                    attempts,
                                    rebased_over,
                                    kind,
                                });
                            }
                        }
                    }
                }
                eprintln!("note: the head write was not confirmed ({why}); it was not applied, trying again");
                backoff(attempts);
            }
        }
    }
}

fn conflict(
    id: &str,
    attempts: u32,
    kind: RevisionKind,
    expected: Option<String>,
    current: Option<String>,
) -> Report {
    Report {
        outcome: WriteOutcome::Conflict { expected, current },
        request_id: id.to_string(),
        attempts,
        rebased_over: 0,
        kind,
    }
}

/// Turn a version-1 manifest on local disk into a version-2 head, in place.
/// The segments stay where they are; the log becomes the first revision.
/// Run it with every version-1 writer stopped: they would not notice.
pub(crate) fn migrate(
    store: &dyn Store,
    layout: &Layout,
    request_id: Option<String>,
) -> anyhow::Result<Report> {
    let id = request_id.unwrap_or_else(new_request_id);
    anyhow::ensure!(valid_request_id(&id), "invalid request id {id:?}");
    let Some((bytes, tag)) = store.read_head()? else {
        anyhow::bail!("no manifest at {}", store.describe());
    };
    let text = String::from_utf8(bytes.clone())
        .map_err(|_| anyhow::anyhow!("{}: not UTF-8", store.describe()))?;
    let m = match Document::parse(&text)
        .map_err(|e| anyhow::anyhow!("{}: {e}", store.describe()))?
    {
        Document::V1(m) => m,
        Document::V2(_) => anyhow::bail!("{} is already a version-2 manifest", store.describe()),
    };
    let revision = Revision {
        name: m.name.clone(),
        parent: None,
        generation: m.generation,
        kind: RevisionKind::Migrate,
        request: Request {
            id: id.clone(),
            fingerprint: blake3::hash(&bytes).to_hex().to_string(),
        },
        log: m.log.clone(),
    };
    let rev_text = revision.to_json_pretty();
    let rid = revision_id(rev_text.as_bytes());
    let rev_key = layout.revision_key(&rid);
    store.put_immutable(&rev_key, rev_text.as_bytes())?;
    let head = Head {
        name: m.name,
        revision: rid.clone(),
        generation: revision.generation,
        url: rev_key,
    };
    let outcome = match store.cas_head(head.to_json_pretty().as_bytes(), Some(&tag))? {
        HeadPut::Done => WriteOutcome::Committed(Receipt {
            revision: rid,
            generation: revision.generation,
            request_id: id.clone(),
        }),
        HeadPut::PreconditionFailed | HeadPut::Ambiguous(_) => WriteOutcome::Conflict {
            expected: None,
            current: None,
        },
    };
    Ok(Report {
        outcome,
        request_id: id,
        attempts: 1,
        rebased_over: 0,
        kind: RevisionKind::Migrate,
    })
}

/// Rename every blank node of `quads` so that it belongs to one batch:
/// `_:b0` becomes `_:b0-<scope>`. Identity inside the batch is kept (equal
/// labels map to equal labels) and the scope comes from the request id, so a
/// retry produces the very same quads and therefore the very same segment.
/// Blank nodes inside quoted triples are left as they are.
pub(crate) fn scope_blank_nodes(
    quads: Vec<rete_core::ingest::RawQuad>,
    request_id: &str,
) -> (Vec<rete_core::ingest::RawQuad>, bool) {
    let scope = &blake3::hash(request_id.as_bytes()).to_hex()[..12];
    let mut changed = false;
    let mut fix = |t: String| -> String {
        if t.starts_with("_:") {
            changed = true;
            format!("{t}-{scope}")
        } else {
            t
        }
    };
    let out: Vec<_> = quads
        .into_iter()
        .map(|(s, p, o, g)| (fix(s), p, fix(o), g.map(&mut fix)))
        .collect();
    (out, changed)
}

/// Quads of a batch, as a sorted set (the order a rebuild is deterministic in).
pub(crate) fn sorted(quads: Vec<rete_core::ingest::RawQuad>) -> Vec<rete_core::ingest::RawQuad> {
    quads
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::super::store::{HeadPut, LocalStore, Store, StoreStats, Tag};
    use super::super::{build_segment_image, stage_bytes};
    use super::*;

    /// A store whose head writes misbehave on cue, the way a flaky network
    /// does: the answer is lost, either after the write landed or before.
    struct Flaky {
        inner: LocalStore,
        script: Mutex<Vec<Cue>>,
    }

    #[derive(Clone, Copy)]
    enum Cue {
        LandThenLoseTheAnswer,
        LoseTheRequest,
    }

    impl Store for Flaky {
        fn describe(&self) -> String {
            self.inner.describe()
        }
        fn read_head(&self) -> anyhow::Result<Option<(Vec<u8>, Tag)>> {
            self.inner.read_head()
        }
        fn cas_head(&self, new: &[u8], expected: Option<&Tag>) -> anyhow::Result<HeadPut> {
            let cue = {
                let mut s = self.script.lock().unwrap();
                if s.is_empty() {
                    None
                } else {
                    Some(s.remove(0))
                }
            };
            match cue {
                None => self.inner.cas_head(new, expected),
                Some(Cue::LandThenLoseTheAnswer) => {
                    self.inner.cas_head(new, expected)?;
                    Ok(HeadPut::Ambiguous("connection reset".into()))
                }
                Some(Cue::LoseTheRequest) => Ok(HeadPut::Ambiguous("timeout".into())),
            }
        }
        fn len(&self, rel: &str) -> anyhow::Result<u64> {
            self.inner.len(rel)
        }
        fn read_range(&self, rel: &str, o: u64, l: u64) -> anyhow::Result<Vec<u8>> {
            self.inner.read_range(rel, o, l)
        }
        fn exists(&self, rel: &str) -> anyhow::Result<Option<u64>> {
            self.inner.exists(rel)
        }
        fn put_immutable(&self, rel: &str, data: &[u8]) -> anyhow::Result<()> {
            self.inner.put_immutable(rel, data)
        }
        fn stats(&self) -> Option<StoreStats> {
            None
        }
    }

    fn staged(layout: &Layout, nq: &str, id: &str) -> Staged {
        let quads = rete_core::ingest::parse_quads(nq).unwrap();
        let image = build_segment_image(quads, "test").unwrap();
        stage_bytes(layout, image, "test", false, Some(id)).unwrap()
    }

    fn intent(id: &str, explicit: bool, expected: Option<String>) -> Intent {
        Intent {
            request_id: id.into(),
            explicit_id: explicit,
            expected,
            retries: 4,
        }
    }

    /// An S3 PUT that times out may or may not have been applied. Looking the
    /// request up in committed history settles it, either way, without a
    /// second commit.
    #[test]
    fn an_ambiguous_head_write_is_settled_from_committed_history() {
        for (cue, attempts) in [(Cue::LandThenLoseTheAnswer, 1), (Cue::LoseTheRequest, 2)] {
            let dir = tempfile::tempdir().unwrap();
            let manifest = dir.path().join("g.rete-manifest.json");
            let path = manifest.to_str().unwrap();
            let layout = Layout::of(path);
            let store = Flaky {
                inner: LocalStore::new(path),
                script: Mutex::new(vec![]),
            };
            let init = commit(
                &store,
                &layout,
                "g",
                Op::Init {
                    base: staged(&layout, "<http://ex/a> <http://ex/p> \"1\" .\n", "i"),
                },
                &intent("i", true, None),
            )
            .unwrap();
            let WriteOutcome::Committed(r0) = init.outcome else {
                panic!("init")
            };

            *store.script.lock().unwrap() = vec![cue];
            let rep = commit(
                &store,
                &layout,
                "",
                Op::Batch {
                    adds: Some(staged(
                        &layout,
                        "<http://ex/b> <http://ex/p> \"2\" .\n",
                        "w",
                    )),
                    dels: None,
                },
                &intent("w", false, Some(r0.revision.clone())),
            )
            .unwrap();
            let WriteOutcome::Committed(r1) = rep.outcome else {
                panic!("expected committed, got {:?}", rep.outcome)
            };
            assert_eq!(r1.generation, 2, "one commit, not two");
            assert_eq!(rep.attempts, attempts);
            let snap = resolve(&store, &layout, None).unwrap().unwrap();
            assert_eq!(snap.manifest.generation, 2);
            assert_eq!(snap.manifest.log.len(), 2);
            assert_eq!(snap.revision.as_deref(), Some(r1.revision.as_str()));
        }
    }

    #[test]
    fn a_version_1_head_is_not_written_by_the_v2_path() {
        let dir = tempfile::tempdir().unwrap();
        let manifest = dir.path().join("g.rete-manifest.json");
        let v1 = Manifest {
            name: "g".into(),
            generation: 1,
            log: vec![],
        };
        std::fs::write(&manifest, v1.to_json_pretty()).unwrap();
        let path = manifest.to_str().unwrap();
        let layout = Layout::of(path);
        let store = LocalStore::new(path);
        let e = commit(
            &store,
            &layout,
            "",
            Op::Batch {
                adds: Some(staged(
                    &layout,
                    "<http://ex/b> <http://ex/p> \"2\" .\n",
                    "w",
                )),
                dels: None,
            },
            &intent("w", false, None),
        )
        .unwrap_err();
        assert!(e.to_string().contains("migrate"), "{e}");
    }

    #[test]
    fn blank_nodes_scope_by_request_and_keep_identity() {
        let q = |s: &str, o: &str| (s.to_string(), "<p>".to_string(), o.to_string(), None);
        let batch = vec![q("_:b0", "_:b1"), q("_:b0", "\"lit\""), q("<s>", "_:b1")];
        let (a, changed) = scope_blank_nodes(batch.clone(), "req-1");
        let (a2, _) = scope_blank_nodes(batch.clone(), "req-1");
        let (b, _) = scope_blank_nodes(batch, "req-2");
        assert!(changed);
        assert_eq!(a, a2, "a retry produces the very same quads");
        assert_ne!(a, b, "another request is another scope");
        assert_eq!(a[0].0, a[1].0, "one label stays one node inside a batch");
        assert_eq!(a[0].2, a[2].2);
        assert_eq!(a[1].2, "\"lit\"");
        assert_eq!(a[2].0, "<s>");
    }
}
