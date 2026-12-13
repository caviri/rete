//! Whole-file encryption on the command line: `--identity` and
//! `--passphrase-env` to read an age file, `rete encrypt`, `rete decrypt`,
//! `rete keygen --age`, and `rete build --encrypt-to` (see `rete_core::age`).

use std::fs::File;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context};
use rete_core::age::{self, Identities, Recipients};
use rete_core::RangeReader;

/// What opens an age file. Global, so it sits on every command that reads one.
#[derive(clap::Args, Debug, Clone, Default)]
pub(crate) struct AgeArgs {
    /// Identity file for an age-encrypted `.rete.age` (what `rete keygen --age`
    /// or `age-keygen` writes: a line `AGE-SECRET-KEY-1...`). Repeat for
    /// several; `-` reads one from stdin. Needed by any command that opens an
    /// age file or URL; a plain file ignores it.
    #[arg(long = "identity", value_name = "FILE", global = true)]
    pub identity: Vec<String>,
    /// Name of an environment variable that holds the passphrase of an
    /// age file encrypted to a passphrase. The passphrase is never a flag. On
    /// `rete encrypt` it is the passphrase to encrypt with.
    #[arg(long = "passphrase-env", value_name = "VAR", global = true)]
    pub passphrase_env: Vec<String>,
}

fn read_env_passphrase(var: &str) -> anyhow::Result<String> {
    match std::env::var(var) {
        Ok(v) if !v.is_empty() => Ok(v),
        Ok(_) => bail!("--passphrase-env {var}: the variable is empty"),
        Err(_) => bail!("--passphrase-env {var}: the variable is not set"),
    }
}

impl AgeArgs {
    /// Hand the identities and passphrases to every age file this process opens.
    pub(crate) fn install(&self) -> anyhow::Result<()> {
        if self.identity.is_empty() && self.passphrase_env.is_empty() {
            return Ok(());
        }
        let mut ids = Identities::new();
        for path in &self.identity {
            let text = if path == "-" {
                let mut s = String::new();
                io::stdin().read_to_string(&mut s)?;
                s
            } else {
                std::fs::read_to_string(path)
                    .with_context(|| format!("reading the identity file {path}"))?
            };
            ids.add_identity_file(&text)
                .map_err(|e| anyhow::anyhow!("{path}: {e}"))?;
        }
        for var in &self.passphrase_env {
            ids.add_passphrase(read_env_passphrase(var)?);
        }
        age::install_identities(Some(ids));
        Ok(())
    }

    /// The passphrase `rete encrypt` encrypts with, if one was named.
    fn encrypt_passphrase(&self) -> anyhow::Result<Option<String>> {
        match self.passphrase_env.as_slice() {
            [] => Ok(None),
            [one] => read_env_passphrase(one).map(Some),
            _ => bail!("encrypting takes one --passphrase-env"),
        }
    }
}

/// `rete build --encrypt-to` and `--encrypt-passphrase-env`.
#[derive(clap::Args, Debug, Clone, Default)]
pub(crate) struct EncryptArgs {
    /// Encrypt the finished file to this age recipient (`age1...`; repeat for
    /// several). The build runs as usual, then `-o` is written as a
    /// `.rete.age` and the plain file (`<out>.plain.rete`, beside it) is
    /// removed; a build that is killed can leave that file behind: delete it.
    /// Read the result with `--identity`.
    #[arg(long = "encrypt-to", value_name = "RECIPIENT")]
    pub to: Vec<String>,
    /// Encrypt the finished file to the passphrase in this environment variable.
    #[arg(
        long = "encrypt-passphrase-env",
        value_name = "VAR",
        conflicts_with = "to"
    )]
    pub passphrase_env: Option<String>,
}

impl EncryptArgs {
    pub(crate) fn recipients(&self) -> anyhow::Result<Option<Recipients>> {
        recipients(
            &self.to,
            self.passphrase_env.as_deref().map(read_env_passphrase),
        )
    }
}

fn recipients(
    to: &[String],
    pass: Option<anyhow::Result<String>>,
) -> anyhow::Result<Option<Recipients>> {
    match (to.is_empty(), pass) {
        (true, None) => Ok(None),
        (false, Some(_)) => bail!("encrypt to recipients or to a passphrase, not both"),
        (false, None) => {
            let keys = to
                .iter()
                .map(|r| age::parse_recipient(r).map_err(|e| anyhow::anyhow!("{r}: {e}")))
                .collect::<anyhow::Result<Vec<_>>>()?;
            Ok(Some(Recipients::X25519(keys)))
        }
        (true, Some(p)) => Ok(Some(Recipients::Passphrase(p?))),
    }
}

fn os_fill(buf: &mut [u8]) -> io::Result<()> {
    getrandom::getrandom(buf)
        .map_err(|e| io::Error::other(format!("no randomness from the OS: {e}")))
}

fn is_age_file(path: &Path) -> io::Result<bool> {
    let mut head = [0u8; 40];
    let mut f = File::open(path)?;
    let n = f.read(&mut head)?;
    Ok(age::detect(&head[..n]) != age::Detect::Plain)
}

/// Encrypt `input` into `output` (written beside it first, then renamed).
/// Returns the plaintext length.
pub(crate) fn encrypt_file(input: &Path, output: &Path, to: &Recipients) -> anyhow::Result<u64> {
    if is_age_file(input).with_context(|| format!("reading {}", input.display()))? {
        bail!("{} is already age-encrypted", input.display());
    }
    let mut part = output.as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    let run = || -> anyhow::Result<u64> {
        let src = BufReader::with_capacity(1 << 20, File::open(input)?);
        let mut out = BufWriter::with_capacity(1 << 20, File::create(&part)?);
        let n = age::encrypt(src, &mut out, to, &mut os_fill)?;
        out.flush()?;
        out.into_inner()?.sync_all()?;
        std::fs::rename(&part, output)?;
        Ok(n)
    };
    run().inspect_err(|_| {
        let _ = std::fs::remove_file(&part);
    })
}

/// `rete encrypt IN -r RECIPIENT -o OUT`.
pub(crate) fn encrypt_cmd(
    input: &str,
    output: &str,
    to: &[String],
    args: &AgeArgs,
) -> anyhow::Result<()> {
    let Some(rcpt) = recipients(to, args.encrypt_passphrase()?.map(Ok))? else {
        bail!("encrypt: say who can read it: -r RECIPIENT (age1...) or --passphrase-env VAR");
    };
    if Path::new(input) == Path::new(output) {
        bail!("encrypt: the output is the input");
    }
    let n = encrypt_file(Path::new(input), Path::new(output), &rcpt)?;
    eprintln!("encrypted {n} bytes to {output}");
    Ok(())
}

/// `rete decrypt IN -o OUT`: a local path or a URL, with the identities given.
pub(crate) fn decrypt_cmd(input: &str, output: &str) -> anyhow::Result<()> {
    use crate::commands::range_source::RangedSourceReader;
    if !super::range_source::is_url(input) && Path::new(input) == Path::new(output) {
        bail!("decrypt: the output is the input");
    }
    let reader = RangedSourceReader::open(input)?;
    if !reader.encrypted() {
        bail!("{input} is not age-encrypted");
    }
    let mut part = Path::new(output).as_os_str().to_owned();
    part.push(".part");
    let part = PathBuf::from(part);
    let run = || -> anyhow::Result<u64> {
        let mut out = BufWriter::with_capacity(1 << 20, File::create(&part)?);
        let len = reader.len();
        let step = 8 << 20;
        let mut at = 0;
        while at < len {
            let n = step.min(len - at);
            out.write_all(&reader.read_at(at, n)?)?;
            at += n;
        }
        out.flush()?;
        out.into_inner()?.sync_all()?;
        std::fs::rename(&part, output)?;
        Ok(len)
    };
    let n = run().inspect_err(|_| {
        let _ = std::fs::remove_file(&part);
    })?;
    eprintln!("decrypted {n} bytes to {output}");
    Ok(())
}

/// `rete build ... --encrypt-to`: run `build` into a plain file beside
/// `output`, then write `output` as an age file and remove the plain one.
pub(crate) fn build_encrypted(
    output: &str,
    to: &Recipients,
    build: impl FnOnce(&str) -> anyhow::Result<()>,
) -> anyhow::Result<()> {
    let plain = format!("{output}.plain.rete");
    match build(&plain) {
        Ok(()) => {
            let done = encrypt_file(Path::new(&plain), Path::new(output), to);
            // The plain file goes either way: it is what encryption exists to avoid.
            let removed = std::fs::remove_file(&plain);
            done?;
            removed.with_context(|| format!("removing the plain file {plain}"))?;
            Ok(())
        }
        Err(e) => {
            // A resumable build keeps its own state; its plain output is the
            // one thing that must not outlive the run.
            let _ = std::fs::remove_file(&plain);
            Err(e)
        }
    }
}

/// `rete keygen --age`, in `age-keygen`'s format.
pub(crate) fn keygen() -> anyhow::Result<()> {
    let mut sk = [0u8; 32];
    os_fill(&mut sk)?;
    let secret = age::encode_secret(&sk).map_err(anyhow::Error::msg)?;
    let public = age::recipient_of_secret(&secret).map_err(anyhow::Error::msg)?;
    println!("# created: {}", utc_now());
    println!("# public key: {public}");
    println!("{secret}");
    Ok(())
}

/// The current UTC time as `2026-12-13T17:05:53Z`.
fn utc_now() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utc_format_is_iso() {
        let s = utc_now();
        assert_eq!(s.len(), 20, "{s}");
        assert!(s.starts_with("20") && s.ends_with('Z'), "{s}");
    }

    #[test]
    fn recipients_need_a_valid_key() {
        assert!(recipients(&[], None).unwrap().is_none());
        assert!(recipients(&["nope".into()], None).is_err());
        assert!(recipients(&["age1abc".into()], Some(Ok("p".into()))).is_err());
        assert!(matches!(
            recipients(&[], Some(Ok("p".into()))).unwrap(),
            Some(Recipients::Passphrase(_))
        ));
    }
}
