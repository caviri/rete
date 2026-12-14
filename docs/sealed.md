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

## Seal chosen predicates, under several keys

`--seal-key FILE` seals every base64 value under one key. To seal the **values of
chosen predicates**, each group under its own key, so that one file can serve
several readers, give a key per slot and say which predicate goes where:

```sh
rete build people.ttl -o people.rete \
  --seal-key 0=media.key   --seal-base64 0 \
  --seal-key 1=staff.key   --seal-predicate http://schema.org/email=1 \
                           --seal-predicate http://schema.org/telephone=1 \
  --seal-key 2=health.key  --seal-predicate http://example.org/diagnosis=2
rete sparql people.rete --key staff.key \
  "SELECT ?p ?e WHERE { ?p <http://schema.org/email> ?e }"
```

- A slot is a number from 0 to 255 with its own key file. `--seal-key FILE` alone
  is slot 0, as before.
- `--seal-predicate IRI=SLOT` seals every literal object of that predicate under
  the slot's key, whatever its datatype or language. A base64 value stays a sealed
  file; any other literal becomes a sealed literal.
- `--seal-base64 SLOT` says where the base64 values no predicate covers go;
  `none` leaves them in clear. A bare `--seal-key FILE` seals them in slot 0.
- A predicate with an IRI or a blank node as an object is refused, by name: only
  literals can be sealed. So is a quoted triple that names a sealed predicate.
- Both builds write the same bytes. Files with sealed literals need a reader that
  knows `seal-literals-v1`; older ones refuse them by name.

What each reader sees:

| Reader | A sealed literal |
| --- | --- |
| no key | a `rete:sealed` term. Counts, subject joins, `OPTIONAL`, `EXISTS`, `GROUP BY` and `DISTINCT` work on terms; a function or comparison on it is a type error |
| the slot's key | the original literal, in the answer and in `FILTER`, `ORDER BY`, `GROUP BY`, aggregates and `BIND` |
| another slot's key | a `rete:sealed` term: each key opens its own slot only |

With the key, a constant in a pattern (`?p schema:email "a.org"`) is found
without decrypting the column. A `FILTER` over a sealed column (`CONTAINS`, a
range) opens every candidate, so it is a scan. The text index, the label index and
the card never see sealed values.

### What leaks

Say it plainly:

1. **Equality and frequency.** Equal values are one term, so the number of
   distinct values and how many subjects share each one are visible. A field with
   few values (a country, a yes or no) can be guessed from the counts.
2. **Length**, in steps of 32 bytes.
3. **Which subjects have the property**, and how many values each has. The
   structure is not hidden.
4. **The access pattern** over HTTP: which items a reader fetches.

Two limits to know:

- A sealed value does not join an equal value in clear, or in another slot: they
  are different terms.
- A constant with a variable predicate (`?s ?p "yes"`) matches the term in clear
  when the file holds the same text both in clear and sealed. With the predicate
  given, the sealed value is looked up first.

When that is too much, do not look for more cryptography here: put those triples
in a separate file, [encrypted whole](encrypted-files.md), and query it with the
public file through `federate()` or `SERVICE`.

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

A filter function other than `STR` and `DATATYPE` sees a sealed *file's* term, not
the plaintext, as it sees a stored file's reference term. A sealed *literal* is
read by the evaluator itself (above).

A key that fits no slot of the file is refused, by its id. A sealed item that
does not open (a changed byte, the wrong key) is an error that names the item,
never garbage: the CLI exits non-zero after printing the answer, and a library
call throws or raises.

| Command | With a sealed file |
| --- | --- |
| `export` | fails unless a key opens it; `--allow-sealed` writes the sealed literals |
| `verify` | checks the digests (they cover the ciphertext); with `--key` it also opens every item |
| `merge`, `repyramid` | need every slot's key, and seal the result the same way (same slots, same predicates) |
| `info` | lists the slots (key ids), the predicates each seals and the base64 slot; `--json` too |
| `recard`, `convert` | copy the sections, the seal with them |

## Libraries

Keys belong to the graph you open, so two graphs with different keys work in one
process.

| Where | Build | Open |
| --- | --- | --- |
| JavaScript | `build(text, "nt", { sealKey })`, or `{ sealKeys: {0: k0, 1: k1}, sealPredicates: {iri: slot}, sealBase64: 0 }` | `open(bytes, { keys: [k0, k1] })`, also for `http(s)://` URLs |
| Browser engine | sixth argument of `build_with_card_syntax` / `build_bytes`: a key, or the JSON of a plan `{keys, predicates, base64}` | second argument of `Graph` and `RemoteGraph` |
| Python | `rete.build(text, seal_key=hex)`, or `seal_keys={0: k0, 1: k1}, seal_predicates={iri: slot}, seal_base64=0`; `Builder().seal_key(hex)`, `Builder().seal_plan(keys, predicates, base64)` | `rete.open(src, keys=[k0, k1])` |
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

Sealing IRIs (they are the structure, and every index is built on their order),
several complete graphs under several keys in one file, and searchable encryption
for substrings and ranges are not part of this.

Hiding the whole file, not only its values, is [Encrypted files](encrypted-files.md):
a `.rete` in an age file, read by range. It composes with sealing: a sealed file
inside an age file needs an identity and a key.
