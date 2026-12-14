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

/// Split `SLOT=FILE` into its parts; `None` when the text is a bare file path
/// (a path with an `=` in it still works: the part before the first `=` must be
/// a slot number to count).
fn slot_and_file(spec: &str) -> Option<(u8, &str)> {
    let (slot, file) = spec.split_once('=')?;
    let slot: u8 = slot.parse().ok()?;
    (!file.is_empty()).then_some((slot, file))
}

/// The seal plan of `rete build`'s `--seal-key` (repeatable: `FILE` is slot 0,
/// `SLOT=FILE` any slot), `--seal-predicate IRI=SLOT` (repeatable) and
/// `--seal-base64 SLOT|none`. `None` when none of the three is given.
///
/// A bare `--seal-key FILE` is step 1's: it seals every canonical base64Binary
/// literal under slot 0, unless `--seal-base64` says otherwise. With only
/// `SLOT=FILE` keys, base64 values stay in clear unless `--seal-base64` names a slot.
pub(crate) fn plan_from_args(
    keys: &[String],
    predicates: &[String],
    base64: Option<&str>,
) -> anyhow::Result<Option<seal::SealPlan>> {
    if keys.is_empty() {
        if !predicates.is_empty() || base64.is_some() {
            anyhow::bail!(
                "--seal-predicate and --seal-base64 need a key: give --seal-key [SLOT=]FILE"
            );
        }
        return Ok(None);
    }
    let mut plan = seal::SealPlan::new();
    let mut bare = false;
    for spec in keys {
        let (slot, file) = match slot_and_file(spec) {
            Some(x) => x,
            None => {
                bare = true;
                (0, spec.as_str())
            }
        };
        plan = plan
            .with_key(slot, read_key_file(file)?)
            .map_err(|e| anyhow::anyhow!("--seal-key: {e}"))?;
    }
    for spec in predicates {
        let (iri, slot) = spec.rsplit_once('=').ok_or_else(|| {
            anyhow::anyhow!("--seal-predicate {spec}: expected IRI=SLOT (for example http://schema.org/email=1)")
        })?;
        let slot: u8 = slot.parse().map_err(|_| {
            anyhow::anyhow!(
                "--seal-predicate {spec}: the slot after the last = must be a number from 0 to 255"
            )
        })?;
        plan = plan
            .seal_predicate(iri, slot)
            .map_err(|e| anyhow::anyhow!(e))?;
    }
    let base64_slot = match base64 {
        Some("none") => None,
        Some(s) => Some(s.parse::<u8>().map_err(|_| {
            anyhow::anyhow!("--seal-base64 {s}: expected a slot number from 0 to 255, or none")
        })?),
        None => bare.then_some(0),
    };
    plan = plan.base64_slot(base64_slot);
    plan.validate().map_err(|e| anyhow::anyhow!(e))?;
    Ok(Some(plan))
}

/// The plan a sealed `input` is sealed again under when a command rebuilds it
/// from its values (`repyramid`, `merge`): its seal section, with the keys
/// given with `--key`. `None` for a file that is not sealed. Every slot of the
/// file needs a key: without one the rebuilt file would hold the sealed terms
/// as ordinary literals and lose the values.
pub(crate) fn plan_of_file(
    rete: &rete_core::Rete,
    input: &str,
    what: &str,
) -> anyhow::Result<Option<seal::SealPlan>> {
    let Some(store) = rete.dictionary().blobs() else {
        return Ok(None);
    };
    if store.slots().is_empty() {
        return Ok(None);
    }
    let info = rete
        .seal_info()
        .ok_or_else(|| anyhow::anyhow!("{what}: the seal section of {input} cannot be read"))?;
    let keys: Vec<SealKey> = store.keys().into_iter().map(|(_, k)| k).collect();
    seal::SealPlan::from_section(&info, &keys).map(Some).map_err(|e| {
        anyhow::anyhow!(
            "{what}: {input} is sealed; {what} rebuilds it from its values, so give every slot's key with --key FILE ({e})"
        )
    })
}
