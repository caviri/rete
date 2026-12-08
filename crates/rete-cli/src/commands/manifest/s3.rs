//! A manifest in an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO,
//! RustFS, ...), addressed as `s3://<bucket>/<key>.json`.
//!
//! Configuration comes from the environment, never from the command line:
//! `RETE_S3_ENDPOINT` (or `AWS_ENDPOINT_URL_S3` / `AWS_ENDPOINT_URL`; default
//! `https://s3.<region>.amazonaws.com`), `AWS_ACCESS_KEY_ID`,
//! `AWS_SECRET_ACCESS_KEY`, optionally `AWS_SESSION_TOKEN`, and `AWS_REGION`
//! (default `us-east-1`; R2 accepts that spelling of `auto`). Requests use
//! path-style addressing and Signature Version 4, written here on top of
//! `sha2` so no SDK is needed.
//!
//! The head is advanced with the conditional writes S3 and R2 document: the
//! first head with `If-None-Match: *`, every later one with `If-Match: <ETag
//! read with the head>`. `412` (and R2's `409` for a concurrent conditional
//! write) means somebody else got there first. A timeout, a reset connection
//! or a `5xx` on that request is *ambiguous*: the write may have landed, and
//! the caller finds out by looking up its request id in committed history.

use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use sha2::{Digest, Sha256};

use super::store::{url_len, url_range, HeadPut, Store, StoreStats, Tag};
use crate::commands::range_source::is_url;

/// `s3://bucket/some/key.json` -> `("bucket", "some/key.json")`.
pub(crate) fn parse_s3_url(url: &str) -> anyhow::Result<(String, String)> {
    let rest = url
        .strip_prefix("s3://")
        .ok_or_else(|| anyhow::anyhow!("not an s3:// URL: {url}"))?;
    let (bucket, key) = rest
        .split_once('/')
        .ok_or_else(|| anyhow::anyhow!("{url}: expected s3://<bucket>/<key>.json"))?;
    anyhow::ensure!(
        !bucket.is_empty() && !key.is_empty() && !key.ends_with('/'),
        "{url}: expected s3://<bucket>/<key>.json"
    );
    Ok((bucket.to_string(), key.to_string()))
}

pub(crate) struct S3Config {
    pub endpoint: String,
    pub region: String,
    pub access_key: String,
    pub secret_key: String,
    pub session_token: Option<String>,
}

impl S3Config {
    pub(crate) fn from_env() -> anyhow::Result<S3Config> {
        let get = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty());
        let region = get("AWS_REGION")
            .or_else(|| get("AWS_DEFAULT_REGION"))
            .unwrap_or_else(|| "us-east-1".to_string());
        let endpoint = get("RETE_S3_ENDPOINT")
            .or_else(|| get("AWS_ENDPOINT_URL_S3"))
            .or_else(|| get("AWS_ENDPOINT_URL"))
            .unwrap_or_else(|| format!("https://s3.{region}.amazonaws.com"));
        Ok(S3Config {
            endpoint: endpoint.trim_end_matches('/').to_string(),
            region,
            access_key: get("AWS_ACCESS_KEY_ID")
                .ok_or_else(|| anyhow::anyhow!("AWS_ACCESS_KEY_ID is not set"))?,
            secret_key: get("AWS_SECRET_ACCESS_KEY")
                .ok_or_else(|| anyhow::anyhow!("AWS_SECRET_ACCESS_KEY is not set"))?,
            session_token: get("AWS_SESSION_TOKEN"),
        })
    }
}

pub(crate) struct S3Store {
    cfg: S3Config,
    bucket: String,
    head_key: String,
    /// The head's directory inside the bucket ("" or "a/b"), no trailing slash.
    dir_key: String,
    agent: ureq::Agent,
    stats: Mutex<StoreStats>,
}

/// One answered request (any status).
struct Reply {
    status: u16,
    etag: Option<String>,
    body: Vec<u8>,
}

/// A request that got no answer.
struct NoReply(String);

impl S3Store {
    pub(crate) fn open(url: &str) -> anyhow::Result<S3Store> {
        let (bucket, head_key) = parse_s3_url(url)?;
        let dir_key = head_key
            .rsplit_once('/')
            .map(|(d, _)| d.to_string())
            .unwrap_or_default();
        Ok(S3Store {
            cfg: S3Config::from_env()?,
            bucket,
            head_key,
            dir_key,
            agent: ureq::AgentBuilder::new()
                .timeout_connect(Duration::from_secs(10))
                .timeout(Duration::from_secs(120))
                .build(),
            stats: Mutex::new(StoreStats::default()),
        })
    }

    /// The bucket key of a path relative to the head.
    fn key_of(&self, rel: &str) -> String {
        let mut parts: Vec<&str> = if self.dir_key.is_empty() {
            Vec::new()
        } else {
            self.dir_key.split('/').collect()
        };
        for seg in rel.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    parts.pop();
                }
                s => parts.push(s),
            }
        }
        parts.join("/")
    }

    fn send(
        &self,
        method: &str,
        key: &str,
        extra: &[(&str, String)],
        body: Option<&[u8]>,
    ) -> Result<Reply, NoReply> {
        let path = format!("/{}/{}", self.bucket, uri_encode(key));
        let url = format!("{}{}", self.cfg.endpoint, path);
        let host = self
            .cfg
            .endpoint
            .split_once("://")
            .map(|(_, h)| h)
            .unwrap_or(&self.cfg.endpoint)
            .to_string();
        let payload = body.unwrap_or(&[]);
        let signed = sign(
            &self.cfg,
            method,
            &path,
            &host,
            now_secs(),
            &hex(&Sha256::digest(payload)),
            extra,
        );
        let mut req = self.agent.request(method, &url);
        for (k, v) in &signed {
            req = req.set(k, v);
        }
        let result = match body {
            Some(b) => req.send_bytes(b),
            None => req.call(),
        };
        let resp = match result {
            Ok(r) => r,
            Err(ureq::Error::Status(_, r)) => r,
            Err(ureq::Error::Transport(t)) => return Err(NoReply(t.to_string())),
        };
        let status = resp.status();
        let etag = resp.header("etag").map(str::to_string);
        let mut buf = Vec::new();
        use std::io::Read as _;
        resp.into_reader()
            .take(1 << 34)
            .read_to_end(&mut buf)
            .map_err(|e| NoReply(format!("reading the response: {e}")))?;
        let mut st = self.stats.lock().expect("stats lock");
        st.requests += 1;
        st.bytes_fetched += buf.len() as u64;
        st.bytes_sent += payload.len() as u64;
        Ok(Reply {
            status,
            etag,
            body: buf,
        })
    }

    /// A request that is safe to repeat: retried on transport errors and 5xx.
    fn send_idempotent(
        &self,
        method: &str,
        key: &str,
        extra: &[(&str, String)],
        body: Option<&[u8]>,
    ) -> anyhow::Result<Reply> {
        let mut last = String::new();
        for attempt in 0..4u64 {
            if attempt > 0 {
                std::thread::sleep(Duration::from_millis(100 << attempt));
            }
            match self.send(method, key, extra, body) {
                Ok(r) if r.status >= 500 => last = format!("HTTP {}", r.status),
                Ok(r) => return Ok(r),
                Err(NoReply(e)) => last = e,
            }
        }
        anyhow::bail!("s3 {method} {key}: {last}")
    }

    fn fail(&self, what: &str, key: &str, r: &Reply) -> anyhow::Error {
        let msg = String::from_utf8_lossy(&r.body);
        let code = msg
            .split("<Code>")
            .nth(1)
            .and_then(|s| s.split("</Code>").next())
            .unwrap_or("");
        anyhow::anyhow!("s3 {what} {key}: HTTP {} {code}", r.status)
    }
}

impl Store for S3Store {
    fn describe(&self) -> String {
        format!("s3://{}/{}", self.bucket, self.head_key)
    }

    fn read_head(&self) -> anyhow::Result<Option<(Vec<u8>, Tag)>> {
        let r = self.send_idempotent("GET", &self.head_key, &[], None)?;
        match r.status {
            200 => {
                let tag = r.etag.clone().ok_or_else(|| {
                    anyhow::anyhow!("s3 GET {}: no ETag in the answer", self.head_key)
                })?;
                Ok(Some((r.body, tag)))
            }
            404 => Ok(None),
            _ => Err(self.fail("GET", &self.head_key, &r)),
        }
    }

    fn cas_head(&self, new: &[u8], expected: Option<&Tag>) -> anyhow::Result<HeadPut> {
        let cond = match expected {
            Some(tag) => ("If-Match", tag.clone()),
            None => ("If-None-Match", "*".to_string()),
        };
        match self.send("PUT", &self.head_key, &[cond], Some(new)) {
            Ok(r) if (200..300).contains(&r.status) => Ok(HeadPut::Done),
            Ok(r) if r.status == 412 || r.status == 409 => Ok(HeadPut::PreconditionFailed),
            Ok(r) if r.status >= 500 => Ok(HeadPut::Ambiguous(format!("HTTP {}", r.status))),
            Ok(r) => Err(self.fail("PUT", &self.head_key, &r)),
            Err(NoReply(e)) => Ok(HeadPut::Ambiguous(e)),
        }
    }

    fn len(&self, rel: &str) -> anyhow::Result<u64> {
        if is_url(rel) {
            return url_len(rel);
        }
        let key = self.key_of(rel);
        self.total_len(&key)
    }

    fn read_range(&self, rel: &str, offset: u64, len: u64) -> anyhow::Result<Vec<u8>> {
        if is_url(rel) {
            return url_range(rel, offset, len);
        }
        if len == 0 {
            return Ok(Vec::new());
        }
        let key = self.key_of(rel);
        let range = format!("bytes={}-{}", offset, offset + len - 1);
        let r = self.send_idempotent("GET", &key, &[("Range", range)], None)?;
        match r.status {
            200 | 206 => Ok(r.body),
            404 => anyhow::bail!("s3 object not found: s3://{}/{key}", self.bucket),
            _ => Err(self.fail("GET", &key, &r)),
        }
    }

    fn exists(&self, rel: &str) -> anyhow::Result<Option<u64>> {
        let key = self.key_of(rel);
        match self.total_len(&key) {
            Ok(n) => Ok(Some(n)),
            Err(e) if e.to_string().contains("HTTP 404") => Ok(None),
            Err(e) => Err(e),
        }
    }

    fn put_immutable(&self, rel: &str, data: &[u8]) -> anyhow::Result<()> {
        let key = self.key_of(rel);
        if self.exists(rel)? == Some(data.len() as u64) {
            return Ok(());
        }
        let r = self.send_idempotent("PUT", &key, &[], Some(data))?;
        anyhow::ensure!(
            (200..300).contains(&r.status),
            "{}",
            self.fail("PUT", &key, &r)
        );
        Ok(())
    }

    fn stats(&self) -> Option<StoreStats> {
        Some(*self.stats.lock().expect("stats lock"))
    }
}

impl S3Store {
    /// The object's size, from `Content-Range` of a one-byte ranged GET.
    fn total_len(&self, key: &str) -> anyhow::Result<u64> {
        let path = format!("/{}/{}", self.bucket, uri_encode(key));
        let url = format!("{}{}", self.cfg.endpoint, path);
        let host = self
            .cfg
            .endpoint
            .split_once("://")
            .map(|(_, h)| h)
            .unwrap_or(&self.cfg.endpoint)
            .to_string();
        let extra = [("Range", "bytes=0-0".to_string())];
        let signed = sign(
            &self.cfg,
            "GET",
            &path,
            &host,
            now_secs(),
            &hex(&Sha256::digest(b"")),
            &extra,
        );
        let mut req = self.agent.get(&url);
        for (k, v) in &signed {
            req = req.set(k, v);
        }
        let resp = match req.call() {
            Ok(r) => r,
            Err(ureq::Error::Status(c, _)) => anyhow::bail!("s3 GET {key}: HTTP {c}"),
            Err(ureq::Error::Transport(t)) => anyhow::bail!("s3 GET {key}: {t}"),
        };
        let total = resp
            .header("content-range")
            .and_then(|v| v.rsplit('/').next())
            .and_then(|n| n.parse::<u64>().ok())
            .or_else(|| {
                // A server that ignored the range sends the whole object.
                resp.header("content-length").and_then(|n| n.parse().ok())
            });
        let mut st = self.stats.lock().expect("stats lock");
        st.requests += 1;
        st.bytes_fetched += 1;
        total.ok_or_else(|| anyhow::anyhow!("s3 GET {key}: no object size in the answer"))
    }
}

// ---------------------------------------------------------------------------
// Signature Version 4
// ---------------------------------------------------------------------------

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        s.push_str(&format!("{b:02x}"));
    }
    s
}

/// Percent-encode an object key for the path: everything but the unreserved
/// characters and `/`.
fn uri_encode(key: &str) -> String {
    let mut out = String::with_capacity(key.len());
    for b in key.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub(crate) fn hmac_sha256(key: &[u8], data: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut k = [0u8; BLOCK];
    if key.len() > BLOCK {
        k[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(k.map(|b| b ^ 0x36));
    inner.update(data);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(k.map(|b| b ^ 0x5c));
    outer.update(inner);
    outer.finalize().into()
}

/// `20150830T123600Z` and `20150830` for a Unix time.
pub(crate) fn amz_dates(secs: u64) -> (String, String) {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    let date = format!("{y:04}{m:02}{d:02}");
    let stamp = format!(
        "{date}T{:02}{:02}{:02}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    );
    (stamp, date)
}

/// The headers to send for one request, signed: `extra` as given, plus
/// `host`, `x-amz-date`, `x-amz-content-sha256`, the session token if any,
/// and `Authorization`.
pub(crate) fn sign(
    cfg: &S3Config,
    method: &str,
    path: &str,
    host: &str,
    now: u64,
    payload_hash: &str,
    extra: &[(&str, String)],
) -> Vec<(String, String)> {
    let (stamp, date) = amz_dates(now);
    let mut headers: Vec<(String, String)> = vec![
        ("host".into(), host.to_string()),
        ("x-amz-content-sha256".into(), payload_hash.to_string()),
        ("x-amz-date".into(), stamp.clone()),
    ];
    if let Some(t) = &cfg.session_token {
        headers.push(("x-amz-security-token".into(), t.clone()));
    }
    for (k, v) in extra {
        headers.push((k.to_ascii_lowercase(), v.trim().to_string()));
    }
    headers.sort();
    let canonical_headers: String = headers.iter().map(|(k, v)| format!("{k}:{v}\n")).collect();
    let signed_headers = headers
        .iter()
        .map(|(k, _)| k.as_str())
        .collect::<Vec<_>>()
        .join(";");
    let canonical =
        format!("{method}\n{path}\n\n{canonical_headers}\n{signed_headers}\n{payload_hash}");
    let scope = format!("{date}/{}/s3/aws4_request", cfg.region);
    let to_sign = format!(
        "AWS4-HMAC-SHA256\n{stamp}\n{scope}\n{}",
        hex(&Sha256::digest(canonical.as_bytes()))
    );
    let k = hmac_sha256(
        format!("AWS4{}", cfg.secret_key).as_bytes(),
        date.as_bytes(),
    );
    let k = hmac_sha256(&k, cfg.region.as_bytes());
    let k = hmac_sha256(&k, b"s3");
    let k = hmac_sha256(&k, b"aws4_request");
    let signature = hex(&hmac_sha256(&k, to_sign.as_bytes()));
    headers.retain(|(k, _)| k != "host");
    headers.push((
        "Authorization".into(),
        format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
            cfg.access_key
        ),
    ));
    headers
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn urls() {
        assert_eq!(
            parse_s3_url("s3://b/a/b/g.rete-manifest.json").unwrap(),
            ("b".into(), "a/b/g.rete-manifest.json".into())
        );
        assert!(parse_s3_url("s3://b").is_err());
        assert!(parse_s3_url("s3://b/").is_err());
        assert!(parse_s3_url("http://b/x.json").is_err());
    }

    #[test]
    fn encodes_keys() {
        assert_eq!(uri_encode("a/b c+d.json"), "a/b%20c%2Bd.json");
    }

    #[test]
    fn dates() {
        assert_eq!(
            amz_dates(1_440_938_160),
            ("20150830T123600Z".into(), "20150830".into())
        );
        assert_eq!(amz_dates(0).1, "19700101");
        // 2024-02-29, a leap day.
        assert_eq!(amz_dates(1_709_164_800).1, "20240229");
    }

    /// RFC 4231 test case 2.
    #[test]
    fn hmac_matches_the_rfc() {
        let mac = hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            hex(&mac),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    /// The AWS documentation's key-derivation example (IAM, 20120215).
    #[test]
    fn signing_key_matches_the_aws_example() {
        let k = hmac_sha256(b"AWS4wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", b"20120215");
        let k = hmac_sha256(&k, b"us-east-1");
        let k = hmac_sha256(&k, b"iam");
        let k = hmac_sha256(&k, b"aws4_request");
        assert_eq!(
            hex(&k),
            "f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d"
        );
    }

    #[test]
    fn keys_are_joined_under_the_head_directory() {
        let store = S3Store {
            cfg: S3Config {
                endpoint: "http://x".into(),
                region: "us-east-1".into(),
                access_key: "a".into(),
                secret_key: "b".into(),
                session_token: None,
            },
            bucket: "b".into(),
            head_key: "p/q/g.json".into(),
            dir_key: "p/q".into(),
            agent: ureq::agent(),
            stats: Mutex::new(StoreStats::default()),
        };
        assert_eq!(store.key_of("g.d/seg/x.rete"), "p/q/g.d/seg/x.rete");
        assert_eq!(store.key_of("./g.d/x"), "p/q/g.d/x");
        assert_eq!(store.key_of("../other/x"), "p/other/x");
    }
}
