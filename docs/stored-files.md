# Files in a .rete

A graph can carry files: photos, audio, video, 3D models, PDFs. In RDF they are
`xsd:base64Binary` literals. By default those literals sit in the dictionary
like any other string. That works, but a reader has to fetch and decompress the
dictionary chunk around a file to get it, and over HTTP that costs several
times the file's size.

`rete build --blobs` (0.8.1) keeps them apart: every base64 literal of at least
16 KiB, decoded, goes into the file's **blob section**, raw and once per content.
A page can then read one file with one HTTP range request, without the query
engine.

## Build

```sh
rete build media.nt -o media.rete --blobs          # files of 16 KiB and up
rete build clips.nt -o clips.rete --blobs=1024     # or set the threshold in bytes
```

It is off by default. A file under the threshold stays an inline literal.
Identical files are stored once. Both builds write the section, including
`--memory-budget-mb`, which is the one to use when the files add up to more
than a few hundred MB. The build record keeps the threshold.

The libraries take the same option as `blobs`: `true` for 16 KiB, or a number
(Java takes the number of bytes, `0` for none).

| Where | How |
| --- | --- |
| Python | `rete.build(text, blobs=True)`, `Builder().blobs(1024)` ([Python](python.md#stored-files)) |
| JavaScript | `build(text, "nt", { blobs: true })` ([JavaScript](javascript.md)) |
| Browser engine | fifth argument of `build_with_card_syntax` / `build_bytes` ([WASM bindings](browser.md)) |
| R | `rete_build(nt, blobs = TRUE)` ([R](r.md#stored-files)) |
| Java | `rete.build(nt, "nt", "", Rete.DEFAULT_BLOBS_MIN)` ([Java client](https://github.com/caviri/rete/tree/main/clients/java)) |
| Claude Desktop (MCPB) | `blobs` on `build_rete` and `load_rdf` |

## Query

Queries return the same literal whether a file is stored or inline, so existing
queries keep working. Three functions in `https://w3id.org/rete/fn#` tell you
about the file:

| Function | Returns |
| --- | --- |
| `fn:blobSize(?d)` | its size in bytes (inline base64 too) |
| `fn:blobType(?d)` | its type, sniffed from the first bytes: `image/jpeg`, `audio/ogg`, `video/webm`, `model/gltf-binary`, … (inline base64 too). An MP3 needs an ID3 tag or two frames in a row: one frame header turns up in about one random buffer in 5,500 |
| `fn:blobRef(?d)` | `off=…&len=…&type=…`: where the file sits in the `.rete`. Unbound for an inline literal |

```sparql
PREFIX fn: <https://w3id.org/rete/fn#>
SELECT ?photo (fn:blobRef(?img) AS ?ref) WHERE {
  ?photo <http://schema.org/image> ?img
}
```

Ask for `blobRef` rather than the literal itself when a page only needs to show
the file: the answer is a few bytes, not the file as base64.

## Read a file from a page

`off` is an absolute offset in the `.rete`, so the file is one range request to
the same URL the graph is served from:

```js
const [, off, len, type] = ref.match(/off=(\d+)&len=(\d+)&type=(.*)/);
const res = await fetch(url, {
  headers: { Range: `bytes=${off}-${Number(off) + Number(len) - 1}` },
});
const blob = new Blob([await res.arrayBuffer()], { type });
img.src = URL.createObjectURL(blob);            // or decodeAudioData, a 3D loader…
```

The [playground](playground-guide.md) does this for a `blobRef` in a result: the cell reads
its file from the graph the query ran on when it comes into view.

The host must answer range requests, as it already does for remote queries
([Hosting](hosting.md)). To let `<video>` or `<audio>` stream and seek a stored
file, give each range its own URL with a service worker that forwards the
player's own `Range` header, shifted by `off`.

## Compatibility

The section is format `0x08` data kind 24 with header flag bit 6
([SPEC §5.4](SPEC.md#54-stored-files-0x08-optional)). Readers before 0.8.1 (the
CLI, the libraries, the playground) refuse a file that has it, by name, rather
than return wrong answers. Build without `--blobs` for a file 0.8.0 must read.

`rete merge` writes stored files back inline and says so; `rete repyramid`
keeps the section.

To keep the files from anyone without a key, [seal them](sealed.md): the same
section, encrypted.
