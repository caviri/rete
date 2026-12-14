# Encrypted files

A `.rete.age` is a normal `.rete` inside a standard [age](https://age-encryption.org)
v1 file. The whole file is hidden, the card and the structure included, and
rete still reads it by range: a query on a remote `.rete.age` fetches only the
64 KiB chunks it needs and decrypts them in your process. The query engine does
not change, and neither does the `.rete` format.

[Sealed values](sealed.md) hide the values inside an open graph. This page hides
the whole file. The two compose: a sealed file can be wrapped, and then opening
it takes both an identity and a seal key.

## Make one

```sh
rete keygen --age > key.txt                          # an identity, and its recipient in a comment
grep 'public key' key.txt                            # age1...

rete build data.ttl -o data.rete.age --encrypt-to age1...
rete encrypt data.rete -r age1... -o data.rete.age   # a file you already have
age -r age1... -o data.rete.age data.rete            # or the age tool itself
```

`rete keygen --age` prints what `age-keygen` prints. Keep the identity file: a
lost identity cannot be recovered, and the file does not hold it. `--encrypt-to`
repeats for several recipients.

`rete build ... --encrypt-to` builds as usual, then streams the result into the
age file and removes the plain one. The plain file (`<out>.plain.rete`, next to
`-o`) exists while the build runs, so a build that is killed can leave it behind:
delete it.

A passphrase works too. Name an environment variable, never the passphrase:

```sh
RETE_PASS=... rete encrypt data.rete --passphrase-env RETE_PASS -o data.rete.age
RETE_PASS=... rete build data.ttl -o data.rete.age --encrypt-passphrase-env RETE_PASS
```

The work factor written is age's default, 2^18 (256 MiB of memory to derive the
key).

## Read

```sh
rete sparql data.rete.age --identity key.txt "SELECT ..."
rete sparql-url https://host/data.rete.age --identity key.txt "SELECT ..."
RETE_PASS=... rete sparql data.rete.age --passphrase-env RETE_PASS "SELECT ..."
```

`--identity FILE` (repeatable) and `--passphrase-env VAR` work on every command
that opens a file or a URL. An age file is found by its first bytes, not its
name. A plain file ignores both flags. Without a key the error says the file is
age-encrypted and what to pass.

```sh
rete decrypt data.rete.age --identity key.txt -o data.rete    # byte for byte what age -d gives
```

A command that edits a file in place (`recard`, for one) refuses an age file:
decrypt it, edit, and encrypt again.

## From a library

```js
import { open } from "rete-graph";
const g = await open("https://host/data.rete.age", { identity: "AGE-SECRET-KEY-1..." });
// or { passphrase }, and { keys } too for a sealed file inside
```

```python
g = rete.open("https://host/data.rete.age", identity="AGE-SECRET-KEY-1...")
# or passphrase=..., keys=[...]
```

```r
g <- rete_open("https://host/data.rete.age", identity = "AGE-SECRET-KEY-1...")
# or passphrase = ..., keys = ...
```

```java
try (Rete rete = Rete.openRemote(URI.create("https://host/data.rete.age"),
        OpenOptions.none().identity("AGE-SECRET-KEY-1..."))) { ... }
// or .passphrase(...), .sealKey(...)
```

`identity` is an `AGE-SECRET-KEY-1...` string (the text of an identity file
works), or a list of them. The identities belong to the graph the call returns;
no process-wide state keeps them, and the reader holds only the payload key once
the file is open. In the browser engine they are the third and fourth arguments
of `Graph` and `RemoteGraph`. The Claude Desktop extension takes an identity
file or a passphrase in its settings and opens every `.rete.age` in the
folders it was given.

## How a range is read

The payload is cut into 64 KiB chunks, each its own authenticated message, so any
byte range of the `.rete` is a span of chunks: chunk *i* of the plaintext is the
ciphertext at `header + 16 + i × 65,552`. The reader:

- reads the header and the first 128 KiB of plaintext in one request (a `.age`
  name in the URL sizes that first read; a longer header costs one more);
- asks for the missing chunks of a read as one request per run, and keeps 64
  decrypted chunks (4 MiB) for the small reads that follow;
- sits under the block cache, so a block is one chunk span and the cache holds
  plaintext in memory only.

On a 348 KB file over HTTP, the five test queries took the same number of
requests as on the plain file (1, and 2 for the one that reads more). The open
read 135,200 bytes against 131,072, and the larger query 196,840 against 262,144,
because a chunk is smaller than the 1 MiB-aligned block the plain reader rounds
to.

A file cut short fails at open, by name: the plaintext length comes from the
ciphertext length, and the `.rete` inside names its own length, which no longer
matches. The last chunk is authenticated with a flag that marks it last, so
dropping chunks at the end never goes unseen.

## What stays visible

- The file size, to the chunk.
- The number of recipients and their types, not who they are: X25519 stanzas are
  unlinkable.
- Which 64 KiB chunks a reader fetches. A host sees the access pattern, which
  tells it something about the query.

A host or a CDN cache stores only ciphertext. Adding a recipient rewrites only
the header, and needs the file key; removing one means a new file. Writing is not
reproducible, because the file key is random. The `.rete` inside is, and
`rete decrypt` shows it.

## What it reads

X25519 recipients and scrypt (a passphrase, as the only recipient). SSH and
plugin recipients are refused by name. The ASCII-armored form cannot be read by
range, so it is refused with that reason; decode it with `age -d` first.

scrypt work factors above 2^22 are refused (above 2^20 in the browser engine,
because 2^22 needs 4 GiB, which a 32-bit wasm engine cannot allocate; the error
says so, and the CLI opens up to 2^22). Everything in a file is untrusted: the
header is at most 64 KiB, the header MAC is checked before anything else is
used, and every failure is an error that names its reason (no identity, a wrong
one, a failed MAC, the number of a damaged chunk, a truncation, an armored file,
a work factor). None of them is a panic.

It is checked against the real `age` both ways (`tests/interop/age.sh`), against
the 128 vectors of the C2SP age test suite that cover X25519, scrypt, the header
and the stream, and with 1,000 random ranges against the decrypted file.

## Compatibility

Not a format change. The `.rete` inside is the one `rete build` writes, with its
own content hash, and any reader of it still reads it once decrypted. A
`.rete.age` is an age v1 file: `age -d` reads it, and `age -r` makes one that
rete reads. See [Compatibility](compatibility.md) and
[SPEC §4.12](SPEC.md#412-whole-file-encryption-age).
