//! Sealed values on the command line (`rete build --seal-key`, `--key`,
//! `rete keygen --seal`; see `rete_core::seal`).

use anyhow::Context;
use rete_core::seal::{self, SealKey};

/// `--key FILE`, repeatable: the keys sealed values are opened with.
#[derive(clap::Args, Debug, Clone, Default)]
pub(crate) struct KeyArgs {
    /// Key file for sealed values: 32 raw bytes, or 64 hex characters with an
    /// optional trailing newline (what `rete keygen --seal` prints). Repeat for
    /// several keys. With a key, a sealed value reads back as the original
    /// `xsd:base64Binary` literal; without one it stays a `rete:sealed` term. A
    /// key that matches no key slot of the file is an error naming its id.
    #[arg(long = "key", value_name = "FILE")]
    pub keys: Vec<String>,
}

impl KeyArgs {
    /// Hand the keys to every file this process opens from now on. `strict`:
    /// a key that matches no slot of a file is an error (one file per command);
    /// otherwise it is simply not used by that file (`merge`, many files).
    pub(crate) fn install(&self, strict: bool) -> anyhow::Result<()> {
        if self.keys.is_empty() {
            return Ok(());
        }
        let keys = self
            .keys
            .iter()
            .map(|p| read_key_file(p))
            .collect::<anyhow::Result<Vec<_>>>()?;
        seal::install_keys(Some(seal::Installed { keys, strict }));
        Ok(())
    }
}

/// Read a key file: 32 raw bytes or 64 hex characters.
pub(crate) fn read_key_file(path: &str) -> anyhow::Result<SealKey> {
    let bytes = std::fs::read(path).with_context(|| format!("reading the key file {path}"))?;
    SealKey::from_file_bytes(&bytes).map_err(|e| anyhow::anyhow!("{path}: {e}"))
}

/// `rete keygen --seal`: 32 random bytes from the OS, as 64 hex characters.
pub(crate) fn keygen(seal: bool) -> anyhow::Result<()> {
    if !seal {
        anyhow::bail!("keygen: say what the key is for: --seal");
    }
    let mut k = [0u8; 32];
    getrandom::getrandom(&mut k).map_err(|e| anyhow::anyhow!("no randomness from the OS: {e}"))?;
    println!("{}", SealKey::from_bytes(k).to_hex());
    Ok(())
}
