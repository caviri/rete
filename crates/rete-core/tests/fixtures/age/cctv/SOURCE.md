# C2SP CCTV age test vectors

Copied unchanged from https://github.com/C2SP/CCTV, directory `age/testdata`,
commit b88c4b206254ac543df240097e0f1fcc6a664821, minus `hybrid`, the `hybrid_*` and
`armor_hybrid` vectors (post-quantum recipients, which rete does not read).

Licence: the vectors are offered under Zero-Clause BSD, CC0 1.0 or the
Unlicense, at the user's choice (see `age/README.md` in that repository,
section License). Copyright The age Authors.

Format: `key: value` header lines (`expect`, `payload`, `identity`,
`passphrase`, `compressed`, `armored`, ...), an empty line, then the age file.
Run by `crates/rete-core/tests/age_cctv.rs`.
