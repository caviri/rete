//! The logical parts of a file, independent of its generation: what the `0x06`
//! assembler ([`super::write`]) lays out. [`from_v05`] lifts them from a `0x05`
//! file by reading its framing and directories; payload blocks are referenced
//! by their byte range in the input and copied verbatim.

use super::{ChunkEnt, QTileEnt, TileEnt, TokenEnt};
use crate::file::{ByteRange, FileError};
use crate::header::Header;
use crate::reader::RangeReader;
use crate::term_order::{GroupCounts, TermOrder};

/// A dictionary section: its metadata and chunks (with their input offsets).
#[derive(Debug, Clone, Default)]
pub struct DictPart {
    /// Terms in the section.
    pub term_count: u64,
    /// Restart interval.
    pub restart_interval: u32,
    /// Chunks, each with the absolute input offset of its stored bytes.
    pub chunks: Vec<(ChunkEnt, u64)>,
    /// The largest chunk, decompressed.
    pub max_raw: u64,
    /// Terms per group ([`TermOrder::Sparql`] sections; all zero otherwise).
    pub groups: GroupCounts,
}

/// One permutation's tiles (with their input offsets).
#[derive(Debug, Clone, Default)]
pub struct PermPart {
    /// Section index of the permutation.
    pub si: usize,
    /// Tiles, each with the absolute input offset of its stored bytes.
    pub tiles: Vec<(TileEnt, u64)>,
}

/// The quad index.
#[derive(Debug, Clone, Default)]
pub struct QuadPart {
    /// Named graphs.
    pub graph_count: u64,
    /// Named-graph quads.
    pub quad_count: u64,
    /// Graphs per directory block.
    pub block_graphs: u64,
    /// The 0x05 `P0` block index (offsets relative to the blocks' start).
    pub p0: Vec<u8>,
    /// Input range of the graph-directory blocks.
    pub gdir: ByteRange,
    /// Per order: `(section index, tiles)`, `QTileEnt::off` = absolute input offset.
    pub orders: Vec<(usize, Vec<QTileEnt>)>,
}

/// The label index.
#[derive(Debug, Clone, Default)]
pub struct LabelPart {
    /// The 32-byte preamble (digest zeroed) and the root node.
    pub head: Vec<u8>,
    /// Bytes of data blocks at the start of the body.
    pub data_len: u64,
    /// Input range of the body (data blocks, then directory nodes).
    pub body: ByteRange,
    /// Where the directory nodes are when they are not right after the data
    /// blocks (a `0x06` source keeps them in the front): `None` = contiguous.
    pub nodes: Option<ByteRange>,
}

/// An unmaterialized `0x05` compressed token table, streamed straight into
/// `0x06` directory leaves by [`super::write`] without holding every token in RAM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawTokenTable {
    /// Byte range of the compressed token-table frame in the input reader.
    pub range: ByteRange,
    /// Block codec of the frame (`CODEC_NONE` or `CODEC_ZSTD`).
    pub codec: u8,
}

/// The text index.
#[derive(Debug, Clone, Default)]
pub struct TextPart {
    /// The scope block (empty: default scope). Empty while `raw_table` is
    /// `Some` (the tail of the compressed table carries it).
    pub scope: Vec<u8>,
    /// Tokens, posting offsets relative to the postings blob (`empty` while
    /// `raw_table` is `Some`).
    pub tokens: Vec<TokenEnt>,
    /// Input range of the postings blob.
    pub postings: ByteRange,
    /// The index leaves some predicates out.
    pub partial: bool,
    /// The index covers the named graphs.
    pub named: bool,
    /// Unmaterialized `0x05` token table to stream into leaf blocks during
    /// assembly.
    pub raw_table: Option<RawTokenTable>,
}

impl TextPart {
    /// Materialize `tokens` and `scope` in memory if this part still points at
    /// an unmaterialized `0x05` [`RawTokenTable`]. Assembly streams `raw_table`
    /// directly and does not call this.
    pub fn materialize_tokens(&mut self, r: &dyn RangeReader) -> Result<(), FileError> {
        let Some(raw) = self.raw_table.take() else {
            return Ok(());
        };
        let mut prefix = Vec::with_capacity(10 + raw.range.len as usize);
        crate::varint::write_uvarint(&mut prefix, raw.range.len);
        prefix.extend_from_slice(&read(r, raw.range)?);
        let (tokens, scope, scope_raw, _) =
            crate::text_index::parse_token_table_raw(&prefix, raw.codec)?;
        self.scope = scope_raw;
        self.tokens = tokens
            .into_iter()
            .map(|(t, off, len)| TokenEnt {
                token: t.into_bytes(),
                off,
                len,
            })
            .collect();
        self.partial = scope.restricts_predicates();
        self.named = scope.covers_named_graphs();
        Ok(())
    }
}

/// The `0x09` shape-columnar subject order.
#[derive(Debug, Clone, Default)]
pub struct ShapePart {
    /// Encoded `ShapeRoot` unit (`tag::SHAPES`).
    pub unit: Vec<u8>,
    /// Compressed `SHAPE_LEAVES` section bytes.
    pub leaves: Vec<u8>,
    /// Largest uncompressed block in `leaves`.
    pub leaves_max: u64,
    /// Input range of `SHAPE_DATA`.
    pub data: ByteRange,
    /// Largest uncompressed block in `data`.
    pub data_max: u64,
}

/// The spatial WKB + Hilbert R-tree index (`0x08`).
#[derive(Debug, Clone, Default)]
pub struct SpatialPart {
    /// Uncompressed `tag::SPATIAL` unit-root payload.
    pub root: Vec<u8>,
    /// Stored bytes of `kind::SPATIAL_LEAVES` (compressed leaf blocks).
    pub leaves: Vec<u8>,
    /// Largest uncompressed leaf block in `leaves`.
    pub leaf_max_raw: u64,
    /// Input range of `kind::SPATIAL_DATA` (compressed WKB tile blocks).
    pub data: ByteRange,
    /// Largest uncompressed tile block in `data`.
    pub data_max_raw: u64,
}

/// The quantized IVF vector ANN index (`0x08`).
#[derive(Debug, Clone, Default)]
pub struct VectorPart {
    /// Uncompressed `tag::VECTORS` unit-root payload.
    pub root: Vec<u8>,
    /// Stored bytes of `kind::VECTOR_LEAVES` (compressed centroid/partition directory).
    pub leaves: Vec<u8>,
    /// Largest uncompressed block in `leaves`.
    pub leaf_max_raw: u64,
    /// Input range of `kind::VECTOR_DATA` (partition blobs).
    pub data: ByteRange,
    /// Largest uncompressed partition block in `data`.
    pub data_max_raw: u64,
}

/// Everything a `0x06` file is assembled from.
#[derive(Debug, Clone, Default)]
pub struct Parts {
    /// Statements.
    pub quad_count: u64,
    /// Terms.
    pub term_count: u64,
    /// Permutation mask (explicit bits).
    pub perm_mask: u8,
    /// Dictionary chunk codec.
    pub dict_codec: u8,
    /// Tile codec.
    pub block_codec: u8,
    /// Community-pyramid rounds.
    pub pyramid_levels: u16,
    /// The file holds named graphs.
    pub named: bool,
    /// Some terms are quoted triples.
    pub quoted: bool,
    /// The Dataset Card (raw JSON).
    pub card: Option<Vec<u8>>,
    /// The build record (raw JSON, possibly space-padded).
    pub build: Option<Vec<u8>>,
    /// Stats + schema: the 0x05 SCHEMA payload after its digest.
    pub schema: Option<Vec<u8>>,
    /// The four dictionary sections (shared, subject-only, object-only, predicates).
    pub dict: [DictPart; 4],
    /// How the terms of those sections are ordered. A `0x08` file needs
    /// [`TermOrder::Sparql`], an older one [`TermOrder::Bytewise`]; the
    /// assembler refuses any other pairing.
    pub order: TermOrder,
    /// The stored permutations, in section-index order.
    pub index: Vec<PermPart>,
    /// The quad index.
    pub quad: Option<QuadPart>,
    /// The label index.
    pub labels: Option<LabelPart>,
    /// The text index.
    pub text: Option<TextPart>,
    /// The postings text index (`0x08`); a file has this or `text`, not both.
    pub text2: Option<TextPart>,
    /// Input range of the community pyramid.
    pub pyramid: Option<ByteRange>,
    /// Input range of the blob section ([`crate::blob`]): stored files, raw.
    pub blob: Option<ByteRange>,
    /// Input range of the blind index of sealed literals ([`crate::seal::SealIndex`]).
    /// Its presence writes the `seal-literals-v1` feature.
    pub seal_index: Option<ByteRange>,
    /// The seal section (raw JSON, [`crate::seal`]): the key slots. Its
    /// presence writes the `seal-v1` feature.
    pub seal: Option<Vec<u8>>,
    /// Class clusters of the subject-leading permutations (`0x07`); empty when
    /// none is clustered. Each order's tiles are in run order.
    pub cluster: Vec<super::ClusterOrder>,
    /// The card annex (raw JSON, `0x07`), when the card has one. The assembler
    /// writes it as the last data section; a card handed over without it is
    /// split by [`super::annex::split`].
    pub annex: Option<Vec<u8>>,
    /// Derived IRI families of the subject-only dictionary section (`0x08`):
    /// their chunks have no stored body (`clen` 0 in `dict[1]`).
    pub derived: Vec<crate::derived::Family>,
    /// Typed physical literal pages and value zone maps (`0x08`, `P_VALUES`).
    pub values: Option<crate::typed_values::ValuesPart>,
    /// The spatial WKB + Hilbert R-tree index (`0x08`).
    pub spatial: Option<SpatialPart>,
    /// The quantized IVF vector ANN index (`0x08`).
    pub vectors: Option<VectorPart>,
    /// The paged CSR adjacency section ([`crate::csr_section`], `0x08`), when present.
    pub csr: Option<crate::csr_section::CsrPart>,
    /// Transient `--csr` build request carried from an in-RAM `0x05` assembly image.
    pub csr_build: Option<crate::csr_section::CsrBuildOpts>,
    /// Structured `(SubjectId, PredicateId, ObjectId)` triple-terms unit root
    /// (`tag::TRIPLE_TERMS = 14`), when present.
    pub triple_terms_root: Option<Vec<u8>>,
    /// Input range of `kind::TRIPLE_TERMS_DATA` (`29`), when present.
    pub triple_terms_data: Option<ByteRange>,
    /// Largest uncompressed block of `TRIPLE_TERMS_DATA`.
    pub triple_terms_max_block: u64,
    /// The `0x09` shape-columnar subject order, when present.
    pub shape: Option<ShapePart>,
    /// Transient `0x05` staging flag: derive `ShapeOrder` from `SPO`, then
    /// omit `SPO` from the stored `0x09` index (`perm_mask = POS + OSP`).
    pub omit_spo: bool,
}

fn read(r: &dyn RangeReader, range: ByteRange) -> Result<Vec<u8>, FileError> {
    if range.len == 0 {
        return Ok(Vec::new());
    }
    Ok(r.read_at(range.offset, range.len)?)
}

/// Decode a front-coded chunk body to its first and last terms, counting the
/// terms of each group on the way.
fn first_last(body: &[u8], counts: &mut GroupCounts) -> Option<(Vec<u8>, Vec<u8>)> {
    let mut pos = 0usize;
    let mut buf: Vec<u8> = Vec::new();
    let mut first = None;
    while pos < body.len() {
        let (shared, n1) = crate::varint::read_uvarint(body.get(pos..)?)?;
        let p = pos + n1;
        let (suf, n2) = crate::varint::read_uvarint(body.get(p..)?)?;
        let start = p + n2;
        let end = start.checked_add(suf as usize)?;
        let s = body.get(start..end)?;
        if shared as usize > buf.len() {
            return None;
        }
        buf.truncate(shared as usize);
        buf.extend_from_slice(s);
        if first.is_none() {
            first = Some(buf.clone());
        }
        counts.add(&buf);
        pos = end;
    }
    Some((first?, buf))
}

/// Read and decompress the chunks of a dictionary section in batches, and
/// re-derive every routing key as the shortest separator (SPEC.md §6.2).
fn rekey(
    r: &dyn RangeReader,
    codec: u8,
    chunks: &mut [(ChunkEnt, u64)],
    order: TermOrder,
) -> Result<(u64, GroupCounts), FileError> {
    const BATCH: u64 = 8 << 20;
    let mut max_raw = 0u64;
    let mut counts = GroupCounts::default();
    let mut prev_last: Option<Vec<u8>> = None;
    let mut i = 0usize;
    while i < chunks.len() {
        // A run of byte-adjacent chunks up to BATCH bytes, read at once.
        let start = chunks[i].1;
        let mut j = i;
        let mut end = start;
        while j < chunks.len() && chunks[j].1 == end && (end - start < BATCH || j == i) {
            end += chunks[j].0.clen;
            j += 1;
        }
        let span = r.read_at(start, end - start)?;
        for c in chunks.iter_mut().take(j).skip(i) {
            let lo = (c.1 - start) as usize;
            let stored = span
                .get(lo..lo + c.0.clen as usize)
                .ok_or(FileError::Container("dictionary chunk overruns"))?;
            let body = crate::file::decompress(codec, stored)?;
            max_raw = max_raw.max(body.len() as u64);
            let (first, last) = first_last(&body, &mut counts)
                .ok_or(FileError::Container("malformed dictionary chunk"))?;
            c.0.key = match &prev_last {
                None => Vec::new(),
                Some(pl) => order.separator(pl, &first),
            };
            prev_last = Some(last);
        }
        i = j;
    }
    Ok((max_raw, counts))
}

/// The [`LabelPart`] of a `0x05` LABEL_INDEX section at `offset..+length`
/// of `r`: its preamble and root kept, its body split into data blocks and
/// directory nodes.
pub(crate) fn label_part<R: RangeReader + ?Sized>(
    r: &R,
    offset: u64,
    length: u64,
    codec: u8,
) -> Result<LabelPart, FileError> {
    let head_len = crate::label_index::HEAD_READ.min(length);
    let head = r.read_at(offset, head_len)?;
    let pre = crate::label_index::LabelIndexPreamble::parse(&head)?;
    let root_end = 32u64 + pre.root_len as u64;
    let mut lhead = if root_end as usize <= head.len() {
        head[..root_end as usize].to_vec()
    } else {
        r.read_at(offset, root_end)?
    };
    lhead[..16].fill(0);
    let rr = |o: u64, l: u64| r.read_at(offset + o, l).ok();
    let li = crate::label_index::LabelIndex::from_head(
        &lhead,
        length,
        codec,
        Box::new(move |_o: u64, _l: u64| None),
    )?;
    let data_len = li
        .v05_data_len(&rr)
        .ok_or(FileError::Container("label index: unreadable directory"))?;
    Ok(LabelPart {
        head: lhead,
        data_len,
        body: ByteRange {
            offset: offset + root_end,
            len: length - root_end,
        },
        nodes: None,
    })
}

/// Lift a `0x05` file into [`Parts`]: header, framing and directories are
/// read; payload is referenced by range. Dictionary chunk keys are re-derived
/// (so a file written before separator keys gets them). A file with
/// per-graph named graphs (kind 5) is refused: the quad index is the only
/// named-graph layout of `0x06`, and getting there re-encodes the graphs.
pub fn from_v05(r: &dyn RangeReader) -> Result<Parts, FileError> {
    let head = r.read_at(0, crate::header::HEADER_LEN as u64)?;
    let h = Header::from_bytes(&head)?;
    if h.version != 0x05 {
        return Err(FileError::Container("not a 0x05 file"));
    }
    if h.named_graphs_len > 0 {
        return Err(FileError::Container(
            "per-graph named graphs (kind 5): convert re-encodes them as a quad index",
        ));
    }
    let mut p = Parts {
        quad_count: h.quad_count,
        term_count: h.term_count,
        perm_mask: h.perms.bits(),
        dict_codec: h.dict_codec,
        block_codec: h.block_codec,
        pyramid_levels: h.pyramid_levels,
        named: h.has_quads(),
        quoted: h.flags & crate::header::FLAG_HAS_QUOTED_TRIPLES != 0,
        order: h.term_order(),
        omit_spo: (h.flags & crate::header::FLAG_SPARQL_TERM_ORDER != 0)
            && (h.flags & crate::header::FLAG_OMIT_SPO_09 != 0),
        ..Default::default()
    };
    if h.metadata_len > 0 {
        p.card = Some(read(
            r,
            ByteRange {
                offset: h.metadata_offset,
                len: h.metadata_len,
            },
        )?);
    }
    // The in-RAM build's blob section, carried in its transient 0x05 image.
    if let Some(s) = h.section(crate::header::BLOB_DATA_05) {
        p.blob = Some(ByteRange {
            offset: s.offset,
            len: s.length,
        });
    }
    if let Some(s) = h.section(crate::header::SEAL_INDEX_05) {
        p.seal_index = Some(ByteRange {
            offset: s.offset,
            len: s.length,
        });
    }
    if let Some(s) = h.section(crate::header::SEAL_05) {
        p.seal = Some(read(
            r,
            ByteRange {
                offset: s.offset,
                len: s.length,
            },
        )?);
    }
    if let Some(s) = h.spatial_index_section() {
        p.spatial = Some(decode_v05_spatial_carrier(r, s.offset, s.length)?);
    }
    if let Some(s) = h.vector_index_section() {
        p.vectors = Some(decode_v05_vector_carrier(r, s.offset, s.length)?);
    }
    if let Some(s) = h.section(crate::header::CSR_OPT_05) {
        let marker = read(
            r,
            ByteRange {
                offset: s.offset,
                len: s.length,
            },
        )?;
        p.csr_build = crate::csr_section::CsrBuildOpts::from_marker_bytes(&marker);
    }
    if h.build_info_len > 0 {
        p.build = Some(read(
            r,
            ByteRange {
                offset: h.build_info_offset,
                len: h.build_info_len,
            },
        )?);
    }
    if let Some(s) = h.schema_section() {
        let b = read(
            r,
            ByteRange {
                offset: s.offset,
                len: s.length,
            },
        )?;
        if b.len() > 16 {
            p.schema = Some(b[16..].to_vec());
        }
    }
    // Dictionary: four chunked sections in a container.
    for si in 0..4 {
        let sec = crate::file::locate_container_section_ranged(
            r,
            h.dictionary_offset,
            h.dictionary_len,
            si,
            4,
        )?;
        let (meta, entries) = crate::file::read_dict_dir_ranged(r, sec)?;
        let mut chunks: Vec<(ChunkEnt, u64)> = entries
            .into_iter()
            .map(|e| {
                (
                    ChunkEnt {
                        first_run: e.first_run as u64,
                        key: e.key,
                        clen: e.end - e.start,
                    },
                    sec.offset + e.start,
                )
            })
            .collect();
        let (max_raw, groups) = rekey(r, h.dict_codec, &mut chunks, p.order)?;
        p.dict[si] = DictPart {
            term_count: meta.term_count as u64,
            restart_interval: meta.restart_interval,
            chunks,
            max_raw,
            groups: if p.order == TermOrder::Sparql {
                groups
            } else {
                GroupCounts::default()
            },
        };
    }
    // Index: one tiled section per stored permutation (plus a quad seal).
    let sections = h.index_container_sections();
    for perm in h.perms.iter() {
        let pos = h.perms.position(perm).unwrap_or(0);
        let sec = crate::file::locate_container_section_ranged(
            r,
            h.root_dir_offset,
            h.root_dir_len,
            pos,
            sections as u64,
        )?;
        let dir = crate::file::read_tile_directory_ranged(r, sec)?;
        let syn = if h.has_tile_synopsis() {
            crate::file::read_tile_synopsis_ranged(r, sec, &dir)
        } else {
            vec![None; dir.len()]
        };
        let mut tiles = Vec::with_capacity(dir.len());
        for (e, s) in dir.iter().zip(syn) {
            let range = ByteRange {
                offset: sec.offset + e.start,
                len: e.end - e.start,
            };
            let syn = match s {
                Some(s) => s,
                None => {
                    // Files without a synopsis trailer: take it from the tile's
                    // own zone map.
                    let stored = r.read_at(range.offset, range.len)?;
                    let body = crate::file::decompress(h.block_codec, &stored)?;
                    let blk = crate::triples::TripleBlock::parse(&body)
                        .map_err(|_| FileError::Container("malformed tile"))?;
                    let z = blk.zone();
                    (z.min_b, z.max_b, z.min_c, z.max_c)
                }
            };
            tiles.push((
                TileEnt {
                    min_a: e.min_a as u64,
                    max_a: e.max_a as u64,
                    clen: range.len,
                    syn: (syn.0 as u64, syn.1 as u64, syn.2 as u64, syn.3 as u64),
                },
                range.offset,
            ));
        }
        p.index.push(PermPart {
            si: perm.section_index(),
            tiles,
        });
    }
    // Quad index.
    if let Some(q) = h.quad_index_section() {
        p.quad = Some(crate::quad::v05_parts(
            r,
            ByteRange {
                offset: q.offset,
                len: q.length,
            },
            h.perms,
        )?);
    }
    // Label index.
    if let Some(s) = h.label_index_section() {
        p.labels = Some(label_part(r, s.offset, s.length, h.block_codec)?);
    }
    // Text index: locate the compressed token-table frame and postings blob
    // from the leading varint without reading or decompressing the token table.
    let (toff, tlen) = h.text_index_payload();
    if tlen > 0 {
        let probe = r.read_at(toff, 10.min(tlen))?;
        let (ttl, n) = crate::varint::read_uvarint(&probe)
            .ok_or(FileError::Container("truncated text-index len"))?;
        let pstart = (n as u64)
            .checked_add(ttl)
            .filter(|&end| end <= tlen)
            .ok_or(FileError::Container("text-index token table overruns"))?;
        let part = TextPart {
            scope: Vec::new(),
            tokens: Vec::new(),
            postings: ByteRange {
                offset: toff + pstart,
                len: tlen - pstart,
            },
            partial: h.text_index_partial,
            named: h.text_index_covers_named_graphs(),
            raw_table: Some(RawTokenTable {
                range: ByteRange {
                    offset: toff + n as u64,
                    len: ttl,
                },
                codec: h.block_codec,
            }),
        };
        if h.text_index_v2 {
            p.text2 = Some(part);
        } else {
            p.text = Some(part);
        }
    }
    if h.pyramid_meta_len > 0 {
        p.pyramid = Some(ByteRange {
            offset: h.pyramid_meta_offset,
            len: h.pyramid_meta_len,
        });
    }
    Ok(p)
}

/// Lift a `0x06` file into [`Parts`]: header, root and leaf directories are
/// read; payload is referenced by range, so [`super::write::assemble`] can
/// write the same file again with different directory leaves (the writer's
/// leaf policy) without touching the payload.
pub fn from_v06(r: &dyn RangeReader) -> Result<Parts, FileError> {
    use super::open::{check_digest, read_card_build, read_front, read_section, section_bound};
    use super::*;
    use crate::file::decompress_bounded;
    let (h, root) = read_front(r)?;
    let codec = h.internal_codec;
    let range = |k: u8| -> Result<Option<ByteRange>, FileError> {
        root.section(k).map(|s| s.abs(&h)).transpose()
    };
    let max_block = |k: u8| root.section(k).map_or(0, |s| s.max_block as u64);
    let whole = |k: u8| -> Result<Vec<u8>, FileError> {
        match range(k)? {
            Some(a) if a.len > 0 => Ok(r.read_at(a.offset, a.len)?),
            _ => Ok(Vec::new()),
        }
    };
    let leaf = |bytes: &[u8], k: u8, l: &LeafRef| -> Result<Vec<u8>, FileError> {
        let end = l
            .off
            .checked_add(l.len)
            .filter(|&e| e <= bytes.len() as u64)
            .ok_or(FileError::Container("0x06 leaf outside its section"))?;
        decompress_bounded(
            codec,
            &bytes[l.off as usize..end as usize],
            section_bound(&root, k),
        )
    };
    let mut p = Parts {
        quad_count: h.quad_count,
        term_count: h.term_count,
        perm_mask: h.perm_mask,
        dict_codec: h.dict_codec,
        block_codec: h.block_codec,
        pyramid_levels: h.pyramid_levels,
        named: h.flags & F_NAMED != 0,
        quoted: h.flags & F_QUOTED != 0,
        order: super::term_order(h.version),
        ..Default::default()
    };
    let (card, build) = read_card_build(r, &h)?;
    p.card = card;
    p.build = build;
    if root.section(kind::CARD_ANNEX).is_some() {
        p.annex = super::open::read_annex(r, &h, &root)?;
    }
    if range(kind::SCHEMA)?.is_some() {
        let stored = whole(kind::SCHEMA)?;
        p.schema = Some(decompress_bounded(
            codec,
            &stored,
            section_bound(&root, kind::SCHEMA),
        )?);
    }
    // Dictionary.
    let roots = decode_dict_root(
        root.unit(tag::DICT)
            .ok_or(FileError::Container("0x06 file has no dictionary"))?,
        h.version,
    )?;
    let dleaves = whole(kind::DICT_LEAVES)?;
    let dbase = range(kind::DICT_DATA)?.map_or(0, |a| a.offset);
    for (si, s) in roots.iter().enumerate() {
        let mut chunks = Vec::with_capacity(s.n_chunks);
        let mut at = dbase + s.data_off;
        for (l, _, _, _) in &s.leaves {
            for e in decode_chunk_leaf(&leaf(&dleaves, kind::DICT_LEAVES, l)?, l.n)? {
                let clen = e.clen;
                chunks.push((e, at));
                at += clen;
            }
        }
        p.dict[si] = DictPart {
            term_count: s.term_count,
            restart_interval: s.restart_interval,
            chunks,
            max_raw: max_block(kind::DICT_DATA),
            groups: s.groups,
        };
    }
    if let Some(unit) = root.unit(tag::DERIVED) {
        p.derived = crate::derived::decode_families(unit, roots[crate::derived::SECTION].n_chunks)
            .map_err(|_| FileError::Container("0x08 derived-IRI root is malformed"))?;
    }
    // Index.
    let ileaves = whole(kind::INDEX_LEAVES)?;
    let ibase = range(kind::INDEX_DATA)?.map_or(0, |a| a.offset);
    if let Some(unit) = root.unit(tag::INDEX) {
        for pr in decode_index_root(unit)? {
            let mut tiles = Vec::with_capacity(pr.n_tiles);
            let mut at = ibase + pr.data_off;
            for (l, _, _, _) in &pr.leaves {
                for e in decode_tile_leaf(&leaf(&ileaves, kind::INDEX_LEAVES, l)?, l.n)? {
                    let clen = e.clen;
                    tiles.push((e, at));
                    at += clen;
                }
            }
            p.index.push(PermPart { si: pr.si, tiles });
        }
    }
    if let Some(unit) = root.unit(tag::CLUSTER) {
        p.cluster = super::decode_cluster_root(unit)?;
    }
    // Quad index: the graph directory blocks come first in QUAD_LEAVES.
    if let Some(unit) = root.unit(tag::QUAD) {
        let q = decode_quad_root(unit)?;
        let lsec = range(kind::QUAD_LEAVES)?.unwrap_or(ByteRange { offset: 0, len: 0 });
        let qleaves = whole(kind::QUAD_LEAVES)?;
        let qbase = range(kind::QUAD_DATA)?.map_or(0, |a| a.offset);
        let mut orders = Vec::with_capacity(q.orders.len());
        for ord in &q.orders {
            let mut tiles = Vec::with_capacity(ord.n_tiles);
            for (l, _, _, toff) in &ord.leaves {
                for mut e in decode_qtile_leaf(
                    &leaf(&qleaves, kind::QUAD_LEAVES, l)?,
                    l.n,
                    *toff,
                    super::has_v07(h.version),
                )? {
                    e.off += qbase;
                    tiles.push(e);
                }
            }
            orders.push((ord.si, tiles));
        }
        p.quad = Some(QuadPart {
            graph_count: q.graph_count,
            quad_count: q.quad_count,
            block_graphs: q.block_graphs,
            p0: q.p0,
            gdir: ByteRange {
                offset: lsec.offset,
                len: q.gdir_len,
            },
            orders,
        });
    }
    // The cluster runs cover the tiles of the order they name.
    for c in &p.cluster {
        let n = if c.si == super::QUAD_SPOG {
            p.quad
                .as_ref()
                .and_then(|q| q.orders.iter().find(|(si, _)| *si == c.si))
                .map(|(_, t)| t.len())
        } else {
            p.index.iter().find(|x| x.si == c.si).map(|x| x.tiles.len())
        };
        if n != Some(c.run_tiles.iter().sum::<usize>()) {
            return Err(FileError::Container(
                "0x07 cluster root does not cover the tiles",
            ));
        }
    }
    // Labels.
    if let Some(unit) = root.unit(tag::LABELS) {
        let l = decode_label_root(unit)?;
        let mut head = l.head;
        if let Some(rn) = read_section(r, &h, &root, kind::LABEL_ROOT)? {
            check_digest(&root, kind::LABEL_ROOT, &rn)?;
            head.extend_from_slice(&rn);
        }
        p.labels = Some(LabelPart {
            head,
            data_len: l.data_len,
            body: range(kind::LABEL_DATA)?.unwrap_or(ByteRange { offset: 0, len: 0 }),
            nodes: Some(range(kind::LABEL_LEAVES)?.unwrap_or(ByteRange { offset: 0, len: 0 })),
        });
    }
    // Text.
    if let Some(unit) = root.unit(tag::TEXT) {
        let t = decode_text_root(unit)?;
        let tleaves = whole(kind::TEXT_LEAVES)?;
        let mut tokens = Vec::with_capacity(t.n_tokens);
        for (l, _) in &t.leaves {
            tokens.extend(decode_token_leaf(
                &leaf(&tleaves, kind::TEXT_LEAVES, l)?,
                l.n,
            )?);
        }
        p.text = Some(TextPart {
            scope: t.scope,
            tokens,
            postings: range(kind::TEXT_DATA)?.unwrap_or(ByteRange { offset: 0, len: 0 }),
            partial: h.has(P_TEXT_PARTIAL),
            named: h.flags & F_TEXT_NAMED != 0,
            raw_table: None,
        });
    }
    // Postings text index.
    if let Some(unit) = root.unit(tag::TEXT2) {
        let t = decode_text_root(unit)?;
        let tleaves = whole(kind::TEXT2_LEAVES)?;
        let mut tokens = Vec::with_capacity(t.n_tokens);
        for (l, _) in &t.leaves {
            tokens.extend(decode_token_leaf(
                &leaf(&tleaves, kind::TEXT2_LEAVES, l)?,
                l.n,
            )?);
        }
        let (scope, _) = crate::text_index::decode_scope_and_stats(&t.scope)?;
        p.text2 = Some(TextPart {
            partial: scope.restricts_predicates(),
            named: scope.covers_named_graphs(),
            scope: t.scope,
            tokens,
            postings: range(kind::TEXT2_DATA)?.unwrap_or(ByteRange { offset: 0, len: 0 }),
            raw_table: None,
        });
    }
    p.pyramid = range(kind::PYRAMID)?;
    p.blob = range(kind::BLOB_DATA)?;
    p.seal_index = range(kind::SEAL_INDEX)?;
    if range(kind::SEAL)?.is_some() {
        let stored = whole(kind::SEAL)?;
        p.seal = Some(decompress_bounded(
            codec,
            &stored,
            section_bound(&root, kind::SEAL),
        )?);
    }
    if let Some(unit) = root.unit(tag::VALUES) {
        p.values = Some(crate::typed_values::ValuesPart {
            unit_root: unit.to_vec(),
            leaves_bytes: whole(kind::VALUES_LEAVES)?,
            leaves_max_raw: max_block(kind::VALUES_LEAVES),
            data_range: range(kind::VALUES_DATA)?.unwrap_or_default(),
            data_max_raw: max_block(kind::VALUES_DATA),
        });
    }
    if let Some(unit) = root.unit(tag::SPATIAL) {
        p.spatial = Some(SpatialPart {
            root: unit.to_vec(),
            leaves: whole(kind::SPATIAL_LEAVES)?,
            leaf_max_raw: max_block(kind::SPATIAL_LEAVES),
            data: range(kind::SPATIAL_DATA)?.unwrap_or_default(),
            data_max_raw: max_block(kind::SPATIAL_DATA),
        });
    }
    if let Some(unit) = root.unit(tag::VECTORS) {
        p.vectors = Some(VectorPart {
            root: unit.to_vec(),
            leaves: whole(kind::VECTOR_LEAVES)?,
            leaf_max_raw: max_block(kind::VECTOR_LEAVES),
            data: range(kind::VECTOR_DATA)?.unwrap_or_default(),
            data_max_raw: max_block(kind::VECTOR_DATA),
        });
    }
    if let Some(unit) = root.unit(tag::CSR) {
        let c = crate::csr_section::decode_csr_root(unit)?;
        let cleaves = whole(kind::CSR_LEAVES)?;
        let cbase = range(kind::CSR_DATA)?.map_or(0, |a| a.offset);
        let decode_pages =
            |d: &crate::csr_section::CsrDirRoot| -> Result<Vec<crate::csr_section::CsrPageEnt>, FileError> {
                let mut pages = Vec::with_capacity(d.n_pages);
                for lm in &d.leaves {
                    pages.extend(crate::csr_section::decode_csr_leaf(
                        &leaf(&cleaves, kind::CSR_LEAVES, &lm.leaf)?,
                        lm.leaf.n,
                    )?);
                }
                Ok(pages)
            };
        let forward_pages = decode_pages(&c.forward)?;
        let reverse = match &c.reverse {
            Some(rev) => Some((
                decode_pages(rev)?,
                ByteRange {
                    offset: cbase + rev.data_off,
                    len: rev.data_len,
                },
            )),
            None => None,
        };
        p.csr = Some(crate::csr_section::CsrPart {
            n_nodes: c.n_nodes,
            n_edges: c.n_edges,
            node_map: ByteRange {
                offset: cbase + c.node_map_off,
                len: c.node_map_len,
            },
            forward_pages,
            forward_data: ByteRange {
                offset: cbase + c.forward.data_off,
                len: c.forward.data_len,
            },
            reverse,
            max_raw: max_block(kind::CSR_DATA),
        });
    }
    p.triple_terms_root = root.unit(tag::TRIPLE_TERMS).map(<[u8]>::to_vec);
    p.triple_terms_data = range(kind::TRIPLE_TERMS_DATA)?;
    p.triple_terms_max_block = max_block(kind::TRIPLE_TERMS_DATA);
    if let Some(unit) = root.unit(tag::SHAPES) {
        p.shape = Some(ShapePart {
            unit: unit.to_vec(),
            leaves: whole(kind::SHAPE_LEAVES)?,
            leaves_max: max_block(kind::SHAPE_LEAVES),
            data: range(kind::SHAPE_DATA)?.unwrap_or(ByteRange { offset: 0, len: 0 }),
            data_max: max_block(kind::SHAPE_DATA),
        });
    }
    Ok(p)
}

/// Encode `[u32 root_len][root][u32 leaves_len][leaves][u64 leaf_max_raw][u64 data_max_raw][data]`
/// for carrying a `0x08` multimodal section across a transient `0x05` image.
pub(crate) fn encode_v05_carrier(
    root: &[u8],
    leaves: &[u8],
    leaf_max_raw: u64,
    data_max_raw: u64,
    data: &[u8],
) -> Vec<u8> {
    let mut out = Vec::with_capacity(24 + root.len() + leaves.len() + data.len());
    out.extend_from_slice(&(root.len() as u32).to_le_bytes());
    out.extend_from_slice(root);
    out.extend_from_slice(&(leaves.len() as u32).to_le_bytes());
    out.extend_from_slice(leaves);
    out.extend_from_slice(&leaf_max_raw.to_le_bytes());
    out.extend_from_slice(&data_max_raw.to_le_bytes());
    out.extend_from_slice(data);
    out
}

type DecodedCarrier = (Vec<u8>, Vec<u8>, u64, ByteRange, u64);

fn decode_v05_carrier(
    r: &dyn RangeReader,
    offset: u64,
    length: u64,
) -> Result<DecodedCarrier, FileError> {
    if length < 24 {
        return Err(FileError::Container("truncated multimodal 0x05 carrier"));
    }
    let rl_bytes = r.read_at(offset, 4)?;
    let root_len = u32::from_le_bytes(rl_bytes.try_into().unwrap()) as u64;
    let after_root = 4u64
        .checked_add(root_len)
        .filter(|&x| x + 20 <= length)
        .ok_or(FileError::Container("multimodal carrier root overruns"))?;
    let root = read(
        r,
        ByteRange {
            offset: offset + 4,
            len: root_len,
        },
    )?;
    let ll_bytes = r.read_at(offset + after_root, 4)?;
    let leaves_len = u32::from_le_bytes(ll_bytes.try_into().unwrap()) as u64;
    let after_leaves = (after_root + 4)
        .checked_add(leaves_len)
        .filter(|&x| x + 16 <= length)
        .ok_or(FileError::Container("multimodal carrier leaves overrun"))?;
    let leaves = read(
        r,
        ByteRange {
            offset: offset + after_root + 4,
            len: leaves_len,
        },
    )?;
    let max_bytes = r.read_at(offset + after_leaves, 16)?;
    let leaf_max_raw = u64::from_le_bytes(max_bytes[0..8].try_into().unwrap());
    let data_max_raw = u64::from_le_bytes(max_bytes[8..16].try_into().unwrap());
    let data_off = after_leaves + 16;
    let data = ByteRange {
        offset: offset + data_off,
        len: length - data_off,
    };
    Ok((root, leaves, leaf_max_raw, data, data_max_raw))
}

fn decode_v05_spatial_carrier(
    r: &dyn RangeReader,
    offset: u64,
    length: u64,
) -> Result<SpatialPart, FileError> {
    let (root, leaves, leaf_max_raw, data, data_max_raw) = decode_v05_carrier(r, offset, length)?;
    Ok(SpatialPart {
        root,
        leaves,
        leaf_max_raw,
        data,
        data_max_raw,
    })
}

fn decode_v05_vector_carrier(
    r: &dyn RangeReader,
    offset: u64,
    length: u64,
) -> Result<VectorPart, FileError> {
    let (root, leaves, leaf_max_raw, data, data_max_raw) = decode_v05_carrier(r, offset, length)?;
    Ok(VectorPart {
        root,
        leaves,
        leaf_max_raw,
        data,
        data_max_raw,
    })
}
