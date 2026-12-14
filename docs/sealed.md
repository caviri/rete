# Sealed values

A `.rete` can hold values that only a key opens. `rete build --seal-key`
encrypts every `xsd:base64Binary` literal (photos, audio, scans, anything you
stored as base64) and leaves the rest of the graph as it is. Anyone can open the
file and query the structure; the values come back as sealed terms until you give
the key.

It is built on [stored files](stored-files.md): a sealed value is a file in the
blob section, encrypted. The construction is in
[SPEC §5.5](SPEC.md#55-sealed-values-0x08-optional).

## Build

```sh
rete keygen --seal > photos.key                      # 32 random bytes, as hex
rete build photos.nt -o photos.rete --seal-key photos.key
```

The key file holds 64 hex characters (a trailing newline is fine) or 32 raw
bytes. Keep it: a lost key cannot be recovered, and the file does not hold it.

Every canonical `xsd:base64Binary` literal is sealed, whatever its size, in both
builds (`--memory-budget-mb` too). A base64 value that is not canonical (line
breaks, missing padding) or that sits inside a quoted triple cannot be sealed, so
the build stops with the count and the first subject instead of leaving it in
clear.

## Read

```sh
rete sparql photos.rete "SELECT ?s ?d WHERE { ?s <http://schema.org/image> ?d }"
rete sparql photos.rete --key photos.key "SELECT ?s ?d WHERE { ?s <http://schema.org/image> ?d }"
```

Without the key a sealed value is a literal of datatype
`https://w3id.org/rete/ns#sealed` whose text is `slot:offset:length:type`. With
it, the answer is the original `xsd:base64Binary` literal. The functions of
[stored files](stored-files.md#query) work either way:

| Function | Returns |
| --- | --- |
| `fn:isSealed(?d)` | `true` for a sealed value, with or without the key |
| `fn:blobSize(?d)` | the plaintext size in bytes |
| `fn:blobType(?d)` | the type sniffed from the plaintext |
| `fn:blobRef(?d)` | `off=…&len=…&type=…&seal=rsl1&slot=…&rel=…`: where the encrypted item sits in the file |

A filter function other than `STR` and `DATATYPE` sees the sealed term, not the
plaintext, as it sees a stored file's reference term. Filtering on what is inside
a sealed value is not supported yet.

A key that fits no slot of the file is refused, by its id. A sealed item that
does not open (a changed byte, the wrong key) is an error that names the item,
never garbage: the CLI exits non-zero after printing the answer, and a library
call throws or raises.

| Command | With a sealed file |
| --- | --- |
| `export` | fails unless a key opens it; `--allow-sealed` writes the sealed literals |
| `verify` | checks the digests (they cover the ciphertext); with `--key` it also opens every item |
| `merge`, `repyramid` | need the key, and seal the result under it |
| `recard`, `convert` | copy the sections, the seal with them |

## Libraries

Keys belong to the graph you open, so two graphs with different keys work in one
process.

| Where | Build | Open |
| --- | --- | --- |
| JavaScript | `build(text, "nt", { sealKey })` | `open(bytes, { keys: [hex] })`, also for `http(s)://` URLs |
| Browser engine | sixth argument of `build_with_card_syntax` / `build_bytes` | second argument of `Graph` and `RemoteGraph` |
| Python | `rete.build(text, seal_key=hex)`, `Builder().seal_key(hex)` | `rete.open(src, keys=[hex])` |
| R | `rete_build(text, seal_key = hex)` | `rete_open(src, keys = hex)` |
| Java | `rete.build(rdf, "nt", "", 0L, hex)` | `Rete.openFile(path, OpenOptions.none().sealKey(hex))`, also `load` and `openRemote` |
| Claude Desktop extension | | a seal key file in the extension's settings |

The Claude Desktop extension reads keys from a file, one per line, and uses them for every graph it opens. Its tools do not print them.

## Open an item from a page

A page can decrypt a value without the engine. Ask for `fn:blobRef`, fetch the
range, and open it with WebCrypto. The npm package has the helper:

```js
import { open, openSealed, parseSealedRef } from "rete-graph";

const g = await open(url);                            // no key: the graph answers, values stay sealed
const [row] = await g.query(`SELECT (<https://w3id.org/rete/fn#blobRef>(?d) AS ?r)
  WHERE { <http://ex/photo1> <http://schema.org/image> ?d }`);
const ref = parseSealedRef(row.r.value);
const res = await fetch(url, { headers: { Range: `bytes=${ref.off}-${ref.off + ref.len - 1}` } });
const bytes = await openSealed(new Uint8Array(await res.arrayBuffer()), { key }, ref.rel);
```

`{ key }` is the seal key. `{ itemKey }` opens that one item and nothing else: a
key server can derive it with `sealedItemKey` and hand it out. A wrong key, an
item moved to another offset or a changed byte throws an error naming the segment.

To stream a sealed video, `sealedSegmentRange(ref, p0, p1)` says which bytes hold
the plaintext range `[p0, p1)`, and `openSealedSegments` decrypts those whole
64 KiB segments. A service worker can fetch only those bytes.

## What stays visible

Sealing hides the bytes of the values. It does not hide the graph: IRIs, other
literals, which subjects have sealed values, how many, how big (the ciphertext
length shows it), what type they are (sniffed before encrypting, and written in
the term so a page can pick a decoder), and whether two values are equal (they are
one item). The card, the indexes and the build record see only the sealed terms.
The build record keeps the key's id, never the key, and hashes each input with a
key-derived BLAKE3 (`blake3_keyed`) so nobody holding a guessed input can confirm
it against the record.

## Compatibility

A sealed file is format `0x08` with header flag bit 7 and a feature list, plus
section kind 9. Every reader before this one (0.8.1 and earlier) refuses it by
name rather than answer with sealed terms. A reader that knows the flag and not
the feature name refuses the file and names the feature. See
[Compatibility](compatibility.md).

## Not yet

Sealing chosen predicates with several keys, and filters that decrypt as they go,
come later; the format already has room for them.

Hiding the whole file, not only its values, is [Encrypted files](encrypted-files.md):
a `.rete` in an age file, read by range. It composes with sealing: a sealed file
inside an age file needs an identity and a key.
