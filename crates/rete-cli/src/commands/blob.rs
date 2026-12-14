//! The `blob` command: list stored blobs or stream raw binary slices out of a
//! local or remote `http(s)://` `.rete` file via range reads (`BLOB_DATA`,
//! format `0x08` data kind 24), with zero base64 expansion.

use std::io::Write;

use rete_core::blob::{stored_blobs, BlobRef, BlobStore};
use rete_core::{RangeReader, Rete};

use crate::commands::inspect::json_str;

#[derive(clap::Args, Debug)]
pub(crate) struct BlobArgs {
    /// A `.rete` file, or an `http(s)://` URL read with range requests.
    pub(crate) file: String,
    /// Which stored blob to stream: a `fn:blobRef` string
    /// (`off=<abs>&len=<n>[&type=<mime>]`), a reference lexical form
    /// (`<rel>:<len>:<hash>:<mime>`), or a BLAKE3-128 hex hash / prefix.
    #[arg(value_name = "REF_OR_HASH", conflicts_with = "list")]
    pub(crate) target: Option<String>,
    /// List every stored blob in the file (`hash`, `length`, `mime`, `blobRef`).
    #[arg(long)]
    pub(crate) list: bool,
    /// With `--list`: emit machine-readable JSON.
    #[arg(long, requires = "list")]
    pub(crate) json: bool,
    /// Start byte offset inside the selected blob (0-based).
    #[arg(long, default_value_t = 0, value_name = "N")]
    pub(crate) offset: u64,
    /// Number of bytes to stream starting at `--offset` (default: to end of blob).
    #[arg(long, value_name = "M")]
    pub(crate) length: Option<u64>,
    /// Write output to this file instead of standard output.
    #[arg(short, long, value_name = "PATH")]
    pub(crate) output: Option<String>,
    /// Memory budget in MiB for reading the file (0 = unlimited).
    #[arg(long = "memory-budget-mb")]
    pub(crate) memory_budget_mb: Option<u64>,
    #[command(flatten)]
    pub(crate) keys: crate::commands::seal::KeyArgs,
}

fn open_writer(path: Option<&str>) -> std::io::Result<Box<dyn Write>> {
    match path {
        Some(p) => Ok(Box::new(std::io::BufWriter::with_capacity(
            256 * 1024,
            std::fs::File::create(p)?,
        ))),
        None => Ok(Box::new(std::io::BufWriter::with_capacity(
            256 * 1024,
            std::io::stdout(),
        ))),
    }
}

enum ResolvedBlob {
    Open { rel: u64, len: u64 },
    SealedToken(rete_core::seal::SealedRef),
    SealedRange { slot: u8, rel: u64, stored_len: u64 },
}

/// Resolve `target` inside `store`.
fn resolve_target(rete: &Rete, store: &BlobStore, target: &str) -> anyhow::Result<ResolvedBlob> {
    let trimmed = target.trim();
    if trimmed.is_empty() {
        anyhow::bail!("blob selector must not be empty");
    }

    // 0. Full `rete:sealed` literal token `"<slot>:<rel>:<len>:<mime>"^^<...>`.
    if let Some(sr) = rete_core::seal::SealedRef::parse_token(trimmed) {
        if store.sealed_range(&sr).is_none() {
            anyhow::bail!("sealed reference {trimmed:?} lies outside the file's blob section");
        }
        return Ok(ResolvedBlob::SealedToken(sr));
    }

    // 1. `fn:blobRef` query string: `off=<abs>&len=<n>[&type=<mime>]` (O(1), no dict scan).
    if trimmed.starts_with("off=") || trimmed.contains("&len=") {
        let mut abs_off: Option<u64> = None;
        let mut blob_len: Option<u64> = None;
        let mut seal_ver: Option<&str> = None;
        let mut slot: Option<u8> = None;
        let mut seal_rel: Option<u64> = None;
        for part in trimmed.split('&') {
            if let Some((k, v)) = part.split_once('=') {
                match k {
                    "off" => {
                        abs_off =
                            Some(v.parse::<u64>().map_err(|_| {
                                anyhow::anyhow!("invalid off= in blobRef {trimmed:?}")
                            })?)
                    }
                    "len" => {
                        blob_len =
                            Some(v.parse::<u64>().map_err(|_| {
                                anyhow::anyhow!("invalid len= in blobRef {trimmed:?}")
                            })?)
                    }
                    "seal" => seal_ver = Some(v),
                    "slot" => {
                        slot =
                            Some(v.parse::<u8>().map_err(|_| {
                                anyhow::anyhow!("invalid slot= in blobRef {trimmed:?}")
                            })?)
                    }
                    "rel" => {
                        seal_rel =
                            Some(v.parse::<u64>().map_err(|_| {
                                anyhow::anyhow!("invalid rel= in blobRef {trimmed:?}")
                            })?)
                    }
                    _ => {}
                }
            }
        }
        let abs = abs_off.ok_or_else(|| anyhow::anyhow!("missing off= in blobRef {trimmed:?}"))?;
        let len = blob_len.ok_or_else(|| anyhow::anyhow!("missing len= in blobRef {trimmed:?}"))?;
        let rel = abs.checked_sub(store.offset()).ok_or_else(|| {
            anyhow::anyhow!(
                "blobRef offset {abs} precedes the file's blob section at {}",
                store.offset()
            )
        })?;
        let end = rel
            .checked_add(len)
            .ok_or_else(|| anyhow::anyhow!("blobRef offset + length overflow"))?;
        if end > store.len() {
            anyhow::bail!(
                "blobRef range {}..{} exceeds blob section length {}",
                rel,
                end,
                store.len()
            );
        }
        if let Some(ver) = seal_ver {
            if ver != "rsl1" {
                anyhow::bail!("unsupported seal scheme {ver:?} in blobRef");
            }
            let slot =
                slot.ok_or_else(|| anyhow::anyhow!("missing slot= in sealed blobRef {trimmed:?}"))?;
            let sr_rel = seal_rel.unwrap_or(rel);
            if sr_rel != rel {
                anyhow::bail!("sealed blobRef rel={sr_rel} disagrees with off={abs}");
            }
            return Ok(ResolvedBlob::SealedRange {
                slot,
                rel,
                stored_len: len,
            });
        }
        return Ok(ResolvedBlob::Open { rel, len });
    }

    // 2. Full `ns#blob` literal token `"<rel>:<len>:<hash>:<mime>"^^<...>`.
    if let Some(r) = BlobRef::parse_token(trimmed) {
        if store.range(&r).is_none() {
            anyhow::bail!("blob reference {trimmed:?} lies outside the file's blob section");
        }
        return Ok(ResolvedBlob::Open {
            rel: r.rel,
            len: r.len,
        });
    }

    // 3. Lexical form `<rel>:<len>:<hash>:<mime>` (or `<rel>:<len>`).
    if trimmed.contains(':') {
        let parts: Vec<&str> = trimmed.splitn(4, ':').collect();
        if parts.len() >= 2 {
            if let (Ok(rel), Ok(len)) = (parts[0].parse::<u64>(), parts[1].parse::<u64>()) {
                let end = rel
                    .checked_add(len)
                    .ok_or_else(|| anyhow::anyhow!("blob range overflow"))?;
                if end > store.len() {
                    anyhow::bail!(
                        "blob range {rel}..{end} exceeds blob section length {}",
                        store.len()
                    );
                }
                return Ok(ResolvedBlob::Open { rel, len });
            }
        }
    }

    // 4. BLAKE3-128 hex hash or unambiguous hex prefix.
    let needle = trimmed.to_ascii_lowercase();
    let blobs = stored_blobs(rete);
    let matches: Vec<&BlobRef> = blobs
        .iter()
        .filter(|b| b.hash.starts_with(&needle))
        .collect();
    match matches.as_slice() {
        [] => anyhow::bail!("no stored blob matches {trimmed:?}"),
        [one] => Ok(ResolvedBlob::Open {
            rel: one.rel,
            len: one.len,
        }),
        many => {
            let sample: Vec<&str> = many.iter().take(5).map(|b| b.hash.as_str()).collect();
            anyhow::bail!(
                "ambiguous blob hash prefix {trimmed:?} matches {} blobs ({})",
                many.len(),
                sample.join(", ")
            )
        }
    }
}

pub(crate) fn blob(args: BlobArgs) -> anyhow::Result<()> {
    if !args.list && args.target.is_none() {
        anyhow::bail!(
            "`rete blob` needs a blob reference / hash prefix, or `--list` to list stored blobs"
        );
    }
    if args.list && (args.offset != 0 || args.length.is_some()) {
        anyhow::bail!("--offset and --length apply when streaming a blob, not with --list");
    }
    args.keys.install(true)?;

    let budget = crate::commands::range_source::query_budget(args.memory_budget_mb);
    let (rete, remote) = if crate::commands::range_source::is_url(&args.file) {
        let (rete, reader) = crate::commands::url::open_url_lazy(&args.file, budget)?;
        (rete, Some(reader))
    } else {
        (
            crate::commands::range_source::open_local_ranged(&args.file, budget)?,
            None,
        )
    };

    if args.list {
        let mut out = open_writer(args.output.as_deref())?;
        let Some(store) = rete.dictionary().blobs() else {
            if args.json {
                writeln!(
                    out,
                    "{{\"schemaVersion\":{},\"blobSectionOffset\":0,\"blobSectionLength\":0,\"blobs\":[]}}",
                    crate::JSON_SCHEMA_VERSION
                )?;
            }
            out.flush()?;
            eprintln!("0 stored blob(s) (file has no blob section)");
            return Ok(());
        };
        let blobs = stored_blobs(&rete);
        if args.json {
            let items: Vec<String> = blobs
                .iter()
                .map(|b| {
                    let abs = store.offset() + b.rel;
                    let bref = format!("off={abs}&len={}&type={}", b.len, b.mime);
                    format!(
                        "{{\"rel\":{},\"offset\":{abs},\"len\":{},\"hash\":{},\"mime\":{},\"ref\":{}}}",
                        b.rel,
                        b.len,
                        json_str(&b.hash),
                        json_str(&b.mime),
                        json_str(&bref),
                    )
                })
                .collect();
            writeln!(
                out,
                "{{\"schemaVersion\":{},\"blobSectionOffset\":{},\"blobSectionLength\":{},\"blobs\":[{}]}}",
                crate::JSON_SCHEMA_VERSION,
                store.offset(),
                store.len(),
                items.join(","),
            )?;
        } else {
            for b in &blobs {
                let abs = store.offset() + b.rel;
                writeln!(
                    out,
                    "{}\t{}\t{}\toff={abs}&len={}&type={}",
                    b.hash, b.len, b.mime, b.len, b.mime
                )?;
            }
        }
        out.flush()?;
        eprintln!(
            "{} stored blob(s), {} byte(s) in blob section",
            blobs.len(),
            store.len()
        );
        if let Some(r) = remote {
            eprintln!(
                "(fetched {} bytes in {} range request(s); file is {} bytes)",
                r.bytes_read(),
                r.requests(),
                r.len()
            );
        }
        return Ok(());
    }

    let store = rete
        .dictionary()
        .blobs()
        .ok_or_else(|| anyhow::anyhow!("{} has no blob section", args.file))?;
    let target = args.target.as_deref().expect("checked target");
    let resolved = resolve_target(&rete, store, target)?;
    let mut out = open_writer(args.output.as_deref())?;
    let (written, blob_len) = match resolved {
        ResolvedBlob::Open { rel, len: blob_len } => {
            if args.offset > blob_len {
                anyhow::bail!("--offset {} exceeds blob length {}", args.offset, blob_len);
            }
            let sub_len = match args.length {
                Some(m) => m,
                None => blob_len - args.offset,
            };
            let written = if args.offset == 0 && sub_len == blob_len {
                store.copy_to(rel, blob_len, &mut out)?
            } else {
                store.copy_slice_to(rel, blob_len, args.offset, sub_len, &mut out)?
            };
            (written, blob_len)
        }
        ResolvedBlob::SealedToken(sr) => {
            let plain = match store.open_sealed(&sr) {
                Some(Ok(p)) => p,
                Some(Err(e)) => anyhow::bail!("{e}"),
                None => anyhow::bail!(
                    "sealed item at slot {} requires `--key FILE` to decrypt",
                    sr.slot
                ),
            };
            let blob_len = plain.len() as u64;
            if args.offset > blob_len {
                anyhow::bail!("--offset {} exceeds blob length {}", args.offset, blob_len);
            }
            let sub_len = match args.length {
                Some(m) => m,
                None => blob_len - args.offset,
            };
            let sub_end = args
                .offset
                .checked_add(sub_len)
                .ok_or_else(|| anyhow::anyhow!("slice offset + length overflow"))?;
            if sub_end > blob_len {
                anyhow::bail!(
                    "slice {}..{sub_end} exceeds blob length {blob_len}",
                    args.offset
                );
            }
            out.write_all(&plain[args.offset as usize..sub_end as usize])?;
            (sub_len, blob_len)
        }
        ResolvedBlob::SealedRange {
            slot,
            rel,
            stored_len,
        } => {
            let Some(key) = store.key_for_slot(slot) else {
                anyhow::bail!("sealed item at slot {slot} requires `--key FILE` to decrypt");
            };
            let stored = store.read_slice(rel, stored_len, 0, stored_len)?;
            let plain = rete_core::seal::open_item(&key, slot, rel, &stored)
                .map_err(|e| anyhow::anyhow!("sealed item at slot {slot} offset {rel}: {e}"))?;
            let blob_len = plain.len() as u64;
            if args.offset > blob_len {
                anyhow::bail!("--offset {} exceeds blob length {}", args.offset, blob_len);
            }
            let sub_len = match args.length {
                Some(m) => m,
                None => blob_len - args.offset,
            };
            let sub_end = args
                .offset
                .checked_add(sub_len)
                .ok_or_else(|| anyhow::anyhow!("slice offset + length overflow"))?;
            if sub_end > blob_len {
                anyhow::bail!(
                    "slice {}..{sub_end} exceeds blob length {blob_len}",
                    args.offset
                );
            }
            out.write_all(&plain[args.offset as usize..sub_end as usize])?;
            (sub_len, blob_len)
        }
    };
    out.flush()?;
    eprintln!("streamed {written} byte(s) (blob length {blob_len})");
    if let Some(r) = remote {
        eprintln!(
            "(fetched {} bytes in {} range request(s); file is {} bytes)",
            r.bytes_read(),
            r.requests(),
            r.len()
        );
    }
    Ok(())
}
