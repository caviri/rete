//! Where a manifest lives, and the one operation that moves its head.
//!
//! A [`Store`] holds a version-2 manifest as a **head** (the only object that
//! is ever replaced) and immutable, content-addressed objects next to it:
//! segments and revision documents. Two stores implement it: a directory on
//! local disk ([`LocalStore`]) and an S3-compatible bucket
//! ([`super::s3::S3Store`]). Both offer the same compare-and-swap on the head,
//! so the publication rule in [`super::publish`] is written once.
//!
//! Local rule: take an exclusive lock on a stable sibling file
//! (`<manifest>.lock`), re-read the head under it, compare it with what the
//! writer based its change on, and only then replace it atomically (a unique
//! temporary file, flushed to disk, renamed over the head, the directory
//! flushed on Unix). A reader never takes the lock: it sees the old head or
//! the new one, never a half-written one.

use std::fs::{self, File, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use anyhow::Context as _;
use rete_core::RangeReader;

use crate::commands::range_source::{is_url, RangedSourceReader};

/// An opaque version of the head object: the hash of its bytes locally, the
/// `ETag` on S3. It is only ever compared for equality or sent back as
/// `If-Match`.
pub(crate) type Tag = String;

/// How a conditional replacement of the head ended.
#[derive(Debug)]
pub(crate) enum HeadPut {
    /// The head now holds the new bytes.
    Done,
    /// Someone else moved the head first (or created it). Nothing was written.
    PreconditionFailed,
    /// The request may or may not have been applied (timeout, connection
    /// reset, 5xx). The caller must look the request up in committed history.
    Ambiguous(String),
}

/// Counters a store keeps so a run can say what it cost.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct StoreStats {
    pub requests: u64,
    pub bytes_fetched: u64,
    pub bytes_sent: u64,
}

pub(crate) trait Store: Sync {
    /// A human name for messages (a path or an `s3://` URL), never a secret.
    fn describe(&self) -> String;
    /// The head's bytes and tag, or `None` when no head exists yet.
    fn read_head(&self) -> anyhow::Result<Option<(Vec<u8>, Tag)>>;
    /// Replace the head with `new` iff its tag is `expected` (`None`: iff it
    /// does not exist). The one place concurrency is decided.
    fn cas_head(&self, new: &[u8], expected: Option<&Tag>) -> anyhow::Result<HeadPut>;
    /// Size of an object (a key relative to the head, or an absolute http(s) URL).
    fn len(&self, rel: &str) -> anyhow::Result<u64>;
    /// A byte range of an object.
    fn read_range(&self, rel: &str, offset: u64, len: u64) -> anyhow::Result<Vec<u8>>;
    /// The size of an existing object, or `None`.
    fn exists(&self, rel: &str) -> anyhow::Result<Option<u64>>;
    /// Store an immutable object durably. Idempotent: the key names its content.
    fn put_immutable(&self, rel: &str, data: &[u8]) -> anyhow::Result<()>;
    /// Requests and bytes so far, for stores that count them.
    fn stats(&self) -> Option<StoreStats> {
        None
    }

    /// The whole object.
    fn read_all(&self, rel: &str) -> anyhow::Result<Vec<u8>> {
        let len = self.len(rel)?;
        let bytes = self.read_range(rel, 0, len)?;
        anyhow::ensure!(
            bytes.len() as u64 == len,
            "{rel}: short read ({} of {len} bytes)",
            bytes.len()
        );
        Ok(bytes)
    }
}

/// Hex blake3 of some bytes: the local head tag, and a cheap content check.
pub(crate) fn tag_of(bytes: &[u8]) -> Tag {
    blake3::hash(bytes).to_hex().to_string()
}

/// Objects at absolute http(s) URLs are read through the shared range reader.
pub(crate) fn url_len(url: &str) -> anyhow::Result<u64> {
    Ok(RangedSourceReader::open(url)?.len())
}

pub(crate) fn url_range(url: &str, offset: u64, len: u64) -> anyhow::Result<Vec<u8>> {
    let reader = RangedSourceReader::open(url)?;
    Ok(reader.read_at(offset, len)?.to_vec())
}

// ---------------------------------------------------------------------------
// Local disk
// ---------------------------------------------------------------------------

static NONCE: AtomicU64 = AtomicU64::new(0);

/// A unique suffix for temporary files: process id plus a counter, so two
/// writers (or two threads) never share one.
pub(crate) fn unique_suffix() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        NONCE.fetch_add(1, Ordering::Relaxed)
    )
}

pub(crate) struct LocalStore {
    head: PathBuf,
    dir: PathBuf,
}

impl LocalStore {
    pub(crate) fn new(head_path: &str) -> LocalStore {
        let head = PathBuf::from(head_path);
        let dir = head
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));
        LocalStore { head, dir }
    }

    fn lock_path(&self) -> PathBuf {
        let mut name = self.head.file_name().unwrap_or_default().to_os_string();
        name.push(".lock");
        self.dir.join(name)
    }

    fn resolve(&self, rel: &str) -> PathBuf {
        self.dir.join(rel)
    }

    /// Read the head file. A replace in flight on Windows can make a reader
    /// see a short-lived sharing or permission error; those are retried
    /// briefly, never reported as a missing head.
    fn read_head_raw(&self) -> anyhow::Result<Option<Vec<u8>>> {
        let mut last = None;
        for attempt in 0..40 {
            match fs::read(&self.head) {
                Ok(b) => return Ok(Some(b)),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => {
                    last = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(2 + attempt));
                }
            }
        }
        Err(anyhow::anyhow!(
            "cannot read manifest {}: {}",
            self.head.display(),
            last.expect("loop ran")
        ))
    }
}

/// Flush a directory's entries (a rename or a new file) to disk. Unix only:
/// Windows cannot open a directory as a file, and its rename is journaled by
/// NTFS.
fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(d) = File::open(dir) {
        let _ = d.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

impl Store for LocalStore {
    fn describe(&self) -> String {
        self.head.display().to_string()
    }

    fn read_head(&self) -> anyhow::Result<Option<(Vec<u8>, Tag)>> {
        Ok(self.read_head_raw()?.map(|b| {
            let t = tag_of(&b);
            (b, t)
        }))
    }

    fn cas_head(&self, new: &[u8], expected: Option<&Tag>) -> anyhow::Result<HeadPut> {
        fs::create_dir_all(&self.dir)?;
        let lock = OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(self.lock_path())
            .with_context(|| format!("cannot open lock {}", self.lock_path().display()))?;
        lock.lock()
            .with_context(|| format!("cannot lock {}", self.lock_path().display()))?;
        let outcome = (|| {
            let current = self.read_head_raw()?.map(|b| tag_of(&b));
            if current.as_ref() != expected {
                return Ok(HeadPut::PreconditionFailed);
            }
            let mut tmp_name = self.head.file_name().unwrap_or_default().to_os_string();
            tmp_name.push(format!(".{}.tmp", unique_suffix()));
            let tmp = self.dir.join(tmp_name);
            let write = (|| -> std::io::Result<()> {
                let mut f = File::create(&tmp)?;
                f.write_all(new)?;
                f.sync_all()?;
                drop(f);
                // `rename` replaces an existing file on every platform (on
                // Windows through MoveFileExW with MOVEFILE_REPLACE_EXISTING),
                // and std opens files with FILE_SHARE_DELETE, so a process
                // that has the old head open does not block it.
                fs::rename(&tmp, &self.head)
            })();
            if let Err(e) = write {
                let _ = fs::remove_file(&tmp);
                return Err(anyhow::anyhow!(
                    "cannot replace manifest {}: {e}",
                    self.head.display()
                ));
            }
            sync_dir(&self.dir);
            Ok(HeadPut::Done)
        })();
        let _ = lock.unlock();
        outcome
    }

    fn len(&self, rel: &str) -> anyhow::Result<u64> {
        if is_url(rel) {
            return url_len(rel);
        }
        let p = self.resolve(rel);
        Ok(fs::metadata(&p)
            .with_context(|| format!("cannot read segment {}", p.display()))?
            .len())
    }

    fn read_range(&self, rel: &str, offset: u64, len: u64) -> anyhow::Result<Vec<u8>> {
        if is_url(rel) {
            return url_range(rel, offset, len);
        }
        use std::io::{Read as _, Seek as _, SeekFrom};
        let p = self.resolve(rel);
        let mut f =
            File::open(&p).with_context(|| format!("cannot read segment {}", p.display()))?;
        f.seek(SeekFrom::Start(offset))?;
        let mut buf = Vec::new();
        f.take(len).read_to_end(&mut buf)?;
        Ok(buf)
    }

    fn exists(&self, rel: &str) -> anyhow::Result<Option<u64>> {
        Ok(fs::metadata(self.resolve(rel)).ok().map(|m| m.len()))
    }

    fn put_immutable(&self, rel: &str, data: &[u8]) -> anyhow::Result<()> {
        let path = self.resolve(rel);
        let want = data.len() as u64;
        if fs::metadata(&path)
            .map(|m| m.len() == want)
            .unwrap_or(false)
        {
            return Ok(());
        }
        let parent = path.parent().unwrap_or(&self.dir).to_path_buf();
        fs::create_dir_all(&parent)?;
        let mut tmp_name = path.file_name().unwrap_or_default().to_os_string();
        tmp_name.push(format!(".{}.tmp", unique_suffix()));
        let tmp = parent.join(tmp_name);
        let written = (|| -> std::io::Result<()> {
            let mut f = File::create(&tmp)?;
            f.write_all(data)?;
            f.sync_all()
        })();
        if let Err(e) = written {
            let _ = fs::remove_file(&tmp);
            return Err(anyhow::anyhow!("cannot stage {}: {e}", path.display()));
        }
        if let Err(e) = fs::rename(&tmp, &path) {
            let _ = fs::remove_file(&tmp);
            // Another writer staged the same content-addressed object first.
            if fs::metadata(&path)
                .map(|m| m.len() == want)
                .unwrap_or(false)
            {
                return Ok(());
            }
            return Err(anyhow::anyhow!("cannot stage {}: {e}", path.display()));
        }
        sync_dir(&parent);
        Ok(())
    }
}
