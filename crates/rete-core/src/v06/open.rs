//! Reading a `0x06` file: the header and the root come with the first read;
//! everything else is built lazily from them — the dictionary and the index as
//! two-level directories whose leaves fault on demand and stay for the session,
//! the text index likewise, the label index and the quad index through their
//! own lazy machinery.

use std::sync::Arc;

use super::*;
use crate::derived;
use crate::dict::{ChunkLeaf, ChunkedSection, LeafedChunks, SectionMeta};
use crate::dictionary::Dictionary;
use crate::file::{decompress_bounded, ByteRange, FileError};
use crate::index::{GraphIndex, LeafFetch, LeafedTiles, TileLeaf, NUM_PERMS};
use crate::reader::RangeReader;

/// Coalescing gaps for the batched faults (as for `0x05`).
const TILE_GAP: u64 = 4096;
const DICT_GAP: u64 = 64 * 1024;

/// An open `0x06` file: its header and root, and the reader.
pub struct V06File {
    /// The 128-byte header.
    pub h: Header06,
    /// The decoded root block.
    pub root: Root06,
    /// Where everything else is read from.
    pub reader: Arc<dyn RangeReader + Send + Sync>,
    /// Lazy handle to the paged CSR adjacency section (`0x08`, `P_CSR`), if present.
    paged_csr: Option<crate::csr_section::PagedCsr>,
}

/// Read `(offset, len)` ranges as one coalesced batch.
fn read_coalesced(
    r: &(dyn RangeReader + Send + Sync),
    ranges: &[(u64, u64)],
    gap: u64,
) -> Option<Vec<Vec<u8>>> {
    let rs: Vec<ByteRange> = ranges
        .iter()
        .map(|&(offset, len)| ByteRange { offset, len })
        .collect();
    crate::file::read_coalesced(r, &rs, gap)
}

/// [`read_coalesced`] for tiles far apart: the reader gets the exact ranges.
fn read_scattered(
    r: &(dyn RangeReader + Send + Sync),
    ranges: &[(u64, u64)],
) -> Option<Vec<Vec<u8>>> {
    let rs: Vec<ByteRange> = ranges
        .iter()
        .map(|&(offset, len)| ByteRange { offset, len })
        .collect();
    crate::file::read_coalesced_scattered(r, &rs, 0)
}

impl V06File {
    /// Open from `first`, the file's leading bytes (at least the header; the
    /// root is read from it when it fits, else fetched).
    pub fn open(
        reader: Arc<dyn RangeReader + Send + Sync>,
        first: &[u8],
    ) -> Result<Self, FileError> {
        let h = Header06::from_bytes(first)?;
        if h.file_len != reader.len() {
            return Err(FileError::Container(
                "0x06 file length does not match the header (truncated?)",
            ));
        }
        let rs = HEADER_LEN;
        let re = rs + h.root_len as usize;
        let root_bytes = if re <= first.len() {
            first[rs..re].to_vec()
        } else {
            reader.read_at(rs as u64, h.root_len as u64)?
        };
        if digest16(&root_bytes) != h.root_digest {
            return Err(FileError::Container("0x06 root digest mismatch"));
        }
        let root = Root06::decode(&root_bytes, h.internal_codec)?;
        root.check_features(h.flags)?;
        if (h.presence & P_SHAPES != 0) != root.unit(tag::SHAPES).is_some() {
            return Err(FileError::Container(
                "0x09 shape presence bit and shape root disagree",
            ));
        }
        for s in &root.sections {
            if h.version == VERSION_06 && kind::is_v07_only(s.kind) {
                return Err(FileError::Container(
                    "0x06 file has a section only 0x07 defines",
                ));
            }
            if h.version < VERSION_09 && kind::is_v09_only(s.kind) {
                return Err(FileError::Container(
                    "file before 0x09 has a section only 0x09 defines",
                ));
            }
            let a = s.abs(&h)?;
            let end = a.offset + a.len;
            let ok = if kind::is_front(s.kind) {
                a.offset >= h.front_base() && end <= h.data_offset
            } else {
                a.offset >= h.data_offset && end <= h.file_len - FOOTER.len() as u64
            };
            if !ok {
                return Err(FileError::Container("0x06 section out of its region"));
            }
        }
        let has_p_csr = h.has(P_CSR);
        let paged_csr = match root.unit(tag::CSR) {
            Some(unit) => {
                if !has_p_csr || h.version < VERSION {
                    return Err(FileError::Container(
                        "0x08 CSR root without the P_CSR presence bit",
                    ));
                }
                let croot = crate::csr_section::decode_csr_root(unit)?;
                let leaves_range = root
                    .section(kind::CSR_LEAVES)
                    .map(|s| s.abs(&h))
                    .transpose()?
                    .unwrap_or_default();
                let data_range = root
                    .section(kind::CSR_DATA)
                    .map(|s| s.abs(&h))
                    .transpose()?
                    .unwrap_or_default();
                Some(crate::csr_section::PagedCsr::new(
                    reader.clone(),
                    croot,
                    leaves_range,
                    data_range,
                    h.internal_codec,
                    h.block_codec,
                    section_bound(&root, kind::CSR_LEAVES),
                    section_bound(&root, kind::CSR_DATA),
                )?)
            }
            None => {
                if has_p_csr {
                    return Err(FileError::Container(
                        "0x08 P_CSR presence bit without a CSR unit root",
                    ));
                }
                None
            }
        };
        Ok(V06File {
            h,
            root,
            reader,
            paged_csr,
        })
    }

    /// The lazy paged CSR adjacency reader (`P_CSR`), if this file carries one.
    pub fn paged_csr(&self) -> Option<&crate::csr_section::PagedCsr> {
        self.paged_csr.as_ref()
    }

    /// The decompression bound of section `k`'s blocks: its recorded largest
    /// block, or [`BLOCK_CEILING`] where none is recorded.
    pub fn bound(&self, k: u8) -> u64 {
        section_bound(&self.root, k)
    }

    /// The absolute range of section `k`, if present.
    pub fn section(&self, k: u8) -> Option<ByteRange> {
        self.root.section(k).and_then(|s| s.abs(&self.h).ok())
    }

    /// A batched leaf fetcher over this file's reader (leaves are stored with
    /// the internal codec; decoding happens in the directory types).
    pub fn fetch(&self) -> LeafFetch {
        let r = self.reader.clone();
        Arc::new(move |ranges: &[(u64, u64)]| read_coalesced(&*r, ranges, 0))
    }

    /// The Dataset Card (decompressed), if the file has one.
    pub fn card(&self) -> Result<Option<Vec<u8>>, FileError> {
        let r = self.h.card_range();
        if r.len == 0 {
            return Ok(None);
        }
        let stored = self.reader.read_at(r.offset, r.len)?;
        if digest16(&stored) != self.h.card_digest {
            return Err(FileError::Container("0x06 card digest mismatch"));
        }
        Ok(Some(decompress_bounded(
            self.h.internal_codec,
            &stored,
            CARD_MAX,
        )?))
    }

    /// The build record (raw), if the file has one.
    pub fn build_record(&self) -> Result<Option<Vec<u8>>, FileError> {
        let r = self.h.build_range();
        if r.len == 0 {
            return Ok(None);
        }
        Ok(Some(self.reader.read_at(r.offset, r.len)?))
    }

    /// The label index's root node (`0x07`: its own cold section), digest
    /// checked. Fetched only when a label search runs.
    pub fn label_root_node(&self) -> Result<Vec<u8>, FileError> {
        let r = self
            .section(kind::LABEL_ROOT)
            .ok_or(FileError::Container("0x07 file has no label root section"))?;
        let b = self.reader.read_at(r.offset, r.len)?;
        check_digest(&self.root, kind::LABEL_ROOT, &b)?;
        Ok(b)
    }

    /// The card annex (raw JSON, decompressed), if the file has one.
    pub fn annex(&self) -> Result<Option<Vec<u8>>, FileError> {
        read_annex(&*self.reader, &self.h, &self.root)
    }

    /// The full card: the hot card with its annex merged back in.
    pub fn card_full(&self) -> Result<Option<Vec<u8>>, FileError> {
        let Some(hot) = self.card()? else {
            return Ok(None);
        };
        match self.annex()? {
            None => Ok(Some(hot)),
            Some(a) => annex::merge(&hot, &a)
                .map(Some)
                .map_err(|_| FileError::Container("0x07 card annex does not merge")),
        }
    }

    /// The stats + schema section, as the `0x05` SCHEMA section bytes
    /// (digest-prefixed) its decoder takes.
    pub fn schema_section_bytes(&self) -> Option<Vec<u8>> {
        let r = self.section(kind::SCHEMA)?;
        let stored = self.reader.read_at(r.offset, r.len).ok()?;
        let body =
            decompress_bounded(self.h.internal_codec, &stored, self.bound(kind::SCHEMA)).ok()?;
        let mut out = digest16(&body).to_vec();
        out.extend_from_slice(&body);
        Some(out)
    }

    /// Open the typed physical literal and value zone-map accelerator
    /// (`P_VALUES`, `tag::VALUES`), if present in this `0x08` file.
    pub fn typed_values(&self) -> Result<Option<Arc<crate::typed_values::TypedValues>>, FileError> {
        if !self.h.has(P_VALUES) {
            return Ok(None);
        }
        crate::typed_values::TypedValues::open(self)
    }

    /// The decoded stats + schema section.
    pub fn schema(&self) -> Option<crate::schema_section::SchemaMeta> {
        crate::schema_section::SchemaMeta::decode(&self.schema_section_bytes()?).ok()
    }

    /// The community pyramid's bytes.
    pub fn pyramid_bytes(&self) -> Option<Vec<u8>> {
        let r = self.section(kind::PYRAMID)?;
        self.reader.read_at(r.offset, r.len).ok()
    }

    /// The key slots of a sealed file ([`crate::seal`]), from its seal section.
    pub fn seal_slots(&self) -> Result<Vec<crate::seal::Slot>, FileError> {
        self.seal_info().map(|i| i.slots)
    }

    /// The seal section with the sealed predicates and the base64 slot.
    pub fn seal_info(&self) -> Result<crate::seal::SectionInfo, FileError> {
        let r = self
            .section(kind::SEAL)
            .ok_or(FileError::Container("0x08 file has no seal section"))?;
        let stored = self.reader.read_at(r.offset, r.len)?;
        check_digest(&self.root, kind::SEAL, &stored)?;
        let raw = decompress_bounded(self.h.internal_codec, &stored, self.bound(kind::SEAL))?;
        crate::seal::parse_section_info(&raw).map_err(FileError::Container)
    }

    /// The derived IRI families the root lists (SPEC.md section 5.3), checked
    /// against the header flag and the chunk count of the subject-only section.
    pub fn derived_families(&self, n_chunks: usize) -> Result<Vec<derived::Family>, FileError> {
        let flagged = self.h.flags & F_DERIVED != 0;
        let Some(unit) = self.root.unit(tag::DERIVED) else {
            if flagged {
                return Err(FileError::Container(
                    "0x08 derived-IRI flag without a derived-IRI root",
                ));
            }
            return Ok(Vec::new());
        };
        if !flagged || self.h.version < VERSION {
            return Err(FileError::Container(
                "derived-IRI root without the derived-IRI header flag",
            ));
        }
        derived::decode_families(unit, n_chunks)
            .map_err(|_| FileError::Container("0x08 derived-IRI root is malformed"))
    }

    /// The structured `(SubjectId, PredicateId, ObjectId)` triple-terms reader
    /// (`tag::TRIPLE_TERMS = 14`, `kind::TRIPLE_TERMS_DATA = 29`), checked
    /// against `P_TRIPLE_TERMS` (`1 << 11`) and the container format version.
    pub fn triple_terms(&self) -> Result<Option<Arc<crate::triple_terms::TripleTerms>>, FileError> {
        let flagged = self.h.has(P_TRIPLE_TERMS);
        let unit = self.root.unit(tag::TRIPLE_TERMS);
        let data = self.section(kind::TRIPLE_TERMS_DATA);
        match (flagged, unit, data) {
            (false, None, None) => Ok(None),
            (true, Some(u), Some(r)) if self.h.version >= VERSION => {
                let tt = crate::triple_terms::TripleTerms::open(
                    u,
                    r,
                    self.reader.clone(),
                    self.h.internal_codec,
                )?;
                if tt.root().has_any_elided() && self.h.version < VERSION_09 {
                    return Err(FileError::Container(
                        "elided triple-term dictionary chunks require format 0x09",
                    ));
                }
                Ok(Some(Arc::new(tt)))
            }
            _ => Err(FileError::Container(
                "inconsistent triple-terms presence, root unit, or data section",
            )),
        }
    }

    /// The four dictionary sections, two-level, chunks faulted on demand.
    /// `want[si] == false` leaves that section empty (a search-only open).
    pub fn dictionary(&self, want: [bool; 4]) -> Result<Dictionary, FileError> {
        let unit = self
            .root
            .unit(tag::DICT)
            .ok_or(FileError::Container("0x06 file has no dictionary"))?;
        let roots = decode_dict_root(unit, self.h.version)?;
        let order = term_order(self.h.version);
        let fams = self.derived_families(roots[derived::SECTION].n_chunks)?;
        let elided = derived::elided_runs(&fams);
        let tt = self.triple_terms()?;
        let leaves_base = self.section(kind::DICT_LEAVES).map_or(0, |r| r.offset);
        let data_base = self.section(kind::DICT_DATA).map_or(0, |r| r.offset);
        let cache = crate::chunk_cache::ChunkCache::unlimited_arc();
        let codec = self.h.dict_codec;
        let max = self.bound(kind::DICT_DATA);
        // Scale dictionary coalescing gap down for micro-chunked dictionaries
        // (`--dict-codec fsst` or `--dict-chunk-kib <= 16`) so cold multi-section
        // lookups do not bridge 64 KiB of skipped micro-chunks; keep `DICT_GAP`
        // (64 KiB) unchanged on standard 64 KiB zstd files.
        let dict_gap = if codec == crate::file::CODEC_FSST_ZSTD || max <= 16 * 1024 {
            let total_chunks: u64 = roots.iter().map(|s| s.n_chunks as u64).sum();
            let total_data: u64 = roots.iter().map(|s| s.data_len).sum();
            (total_data / total_chunks.max(1)).clamp(1024, DICT_GAP)
        } else {
            DICT_GAP
        };
        let mut dirs: Vec<Option<Arc<LeafedChunks>>> = Vec::with_capacity(4);
        let mut sections = Vec::with_capacity(4);
        for (si, s) in roots.iter().enumerate() {
            let count = if want[si] { s.term_count } else { 0 };
            let meta = SectionMeta {
                term_count: u32::try_from(count).unwrap_or(u32::MAX),
                restart_interval: s.restart_interval.max(1),
                restart_offsets: Vec::new(),
            };
            if !want[si] {
                sections.push(
                    ChunkedSection::from_parts(meta, Vec::new(), None, cache.clone(), si as u8)
                        .with_term_count_u64(0)
                        .with_order(order),
                );
                dirs.push(None);
                continue;
            }
            let leaves: Vec<ChunkLeaf> = s
                .leaves
                .iter()
                .map(|(l, run, coff, key)| ChunkLeaf {
                    first: l.first,
                    n: l.n,
                    first_run: *run,
                    key: key.clone(),
                    leaf: (leaves_base + l.off, l.len),
                    chunk_base: data_base + s.data_off + coff,
                })
                .collect();
            let dir = Arc::new(
                LeafedChunks::new(leaves, s.n_chunks, self.fetch(), self.h.internal_codec)
                    .with_max_block(self.bound(kind::DICT_LEAVES)),
            );
            let (r, d) = (self.reader.clone(), dir.clone());
            let loader: crate::dict::ChunkLoader = Box::new(move |ci| {
                let (off, len) = d.range(ci)?;
                let b = r.read_at(off, len).ok()?;
                decompress_bounded(codec, &b, max).ok()
            });
            let (r, d) = (self.reader.clone(), dir.clone());
            let bulk: crate::dict::ChunkBulkLoader = Box::new(move |cis| {
                d.ensure_leaves(&d.leaves_of(cis));
                let ranges: Option<Vec<(u64, u64)>> = cis.iter().map(|&ci| d.range(ci)).collect();
                let blobs = read_coalesced(&*r, &ranges?, dict_gap)?;
                blobs
                    .iter()
                    .map(|b| decompress_bounded(codec, b, max).ok())
                    .collect()
            });
            let mut section =
                ChunkedSection::leafed(meta, dir.clone(), loader, cache.clone(), si as u8)
                    .with_term_count_u64(count)
                    .with_bulk_loader(bulk)
                    .with_order(order);
            if order == crate::term_order::TermOrder::Sparql {
                section = section.with_groups(s.groups);
            }
            let mut sec_elided: Vec<(usize, usize)> = if si == derived::SECTION {
                elided.clone()
            } else {
                Vec::new()
            };
            if let Some(t) = &tt {
                let tt_runs = t.elided_runs(si);
                if !tt_runs.is_empty() {
                    sec_elided.extend_from_slice(tt_runs);
                    sec_elided.sort_unstable_by_key(|r| r.0);
                }
            }
            if !sec_elided.is_empty() {
                section = section.with_elided(sec_elided);
            }
            sections.push(section);
            dirs.push(Some(dir));
        }
        let arr: [ChunkedSection; 4] = sections
            .try_into()
            .map_err(|_| FileError::Container("expected 4 dictionary sections"))?;
        let r = self.reader.clone();
        let multi: crate::dict::MultiChunkBulkLoader = Box::new(move |pairs| {
            // Fault every section's leaves first (one batch), then the chunks.
            let mut per: [Vec<usize>; 4] = Default::default();
            for &(si, ci) in pairs {
                if let Some(v) = per.get_mut(si as usize) {
                    v.push(ci);
                }
            }
            // One read for the leaves of every section: a batch that names
            // terms in three sections used to cost three sequential reads here.
            let wanted: Vec<(usize, Vec<usize>)> = per
                .iter()
                .enumerate()
                .filter_map(|(si, cis)| Some((si, dirs.get(si)?.as_ref()?.leaves_of(cis))))
                .collect();
            let across: Vec<(&dyn crate::index::LeafDir, &[usize])> = wanted
                .iter()
                .filter_map(|(si, lis)| {
                    let d: &dyn crate::index::LeafDir = dirs.get(*si)?.as_deref()?;
                    Some((d, lis.as_slice()))
                })
                .collect();
            crate::index::ensure_leaves_across(&across);
            let ranges: Option<Vec<(u64, u64)>> = pairs
                .iter()
                .map(|&(si, ci)| dirs.get(si as usize)?.as_ref()?.range(ci))
                .collect();
            let blobs = read_coalesced(&*r, &ranges?, DICT_GAP)?;
            blobs
                .iter()
                .map(|b| decompress_bounded(codec, b, max).ok())
                .collect()
        });
        let mut dict = Dictionary::from_chunked_sections(arr).with_multi_bulk_loader(multi);
        dict.set_has_quoted_triples(self.h.flags & F_QUOTED != 0);
        if want[derived::SECTION] {
            dict = dict.with_derived(fams);
        }
        if let Some(tt) = tt {
            dict = dict.with_triple_terms(tt);
        }
        Ok(dict)
    }

    /// The class clusters the cluster root lists, checked against the index root:
    /// every run is whole leaves, and the runs cover the permutation.
    fn clusters(&self, perms: &[PermRoot]) -> Result<Vec<ClusterOrder>, FileError> {
        let Some(unit) = self.root.unit(tag::CLUSTER) else {
            if self.h.flags & F_CLUSTERED != 0 {
                return Err(FileError::Container(
                    "0x07 clustered file without a cluster root",
                ));
            }
            return Ok(Vec::new());
        };
        let orders = decode_cluster_root(unit)?;
        let quad = self.quad_root().transpose()?;
        for c in &orders {
            // The order's tile count and its leaves, `(first tile, tiles)`.
            let (n_tiles, leaves): (usize, Vec<(usize, usize)>) = if c.si == QUAD_SPOG {
                let o = quad
                    .as_ref()
                    .and_then(|q| q.orders.iter().find(|o| o.si == c.si))
                    .ok_or(FileError::Container(
                        "0x07 cluster root names an order the quad index lacks",
                    ))?;
                (
                    o.n_tiles,
                    o.leaves.iter().map(|(l, _, _, _)| (l.first, l.n)).collect(),
                )
            } else {
                let p = perms
                    .iter()
                    .find(|p| p.si == c.si)
                    .ok_or(FileError::Container(
                        "0x07 cluster root names a permutation the index lacks",
                    ))?;
                (
                    p.n_tiles,
                    p.leaves.iter().map(|(l, _, _, _)| (l.first, l.n)).collect(),
                )
            };
            if c.run_tiles.iter().sum::<usize>() != n_tiles {
                return Err(FileError::Container(
                    "0x07 cluster runs do not cover the tiles",
                ));
            }
            // A leaf holds the tiles of one run.
            let mut ends = Vec::with_capacity(c.run_tiles.len());
            let mut at = 0usize;
            for &n in &c.run_tiles {
                at += n;
                ends.push(at);
            }
            for (first, n) in leaves {
                let r = ends.partition_point(|&e| e <= first);
                if first + n > ends[r.min(ends.len() - 1)] {
                    return Err(FileError::Container(
                        "0x07 a directory leaf spans two cluster runs",
                    ));
                }
            }
        }
        Ok(orders)
    }

    /// The default graph's index, two-level, tiles faulted on demand.
    pub fn index(&self, read_concurrency: usize) -> Result<GraphIndex, FileError> {
        let unit = self
            .root
            .unit(tag::INDEX)
            .ok_or(FileError::Container("0x06 file has no index"))?;
        let perms_root = decode_index_root(unit)?;
        let leaves_base = self.section(kind::INDEX_LEAVES).map_or(0, |r| r.offset);
        let data_base = self.section(kind::INDEX_DATA).map_or(0, |r| r.offset);
        let perms = self.h.perms();
        let mut lists: [Option<Arc<LeafedTiles>>; NUM_PERMS] = Default::default();
        for p in &perms_root {
            if p.si >= NUM_PERMS {
                return Err(FileError::Container("0x06 index: bad permutation"));
            }
            let leaves: Vec<TileLeaf> = p
                .leaves
                .iter()
                .map(|(l, mn, mx, toff)| TileLeaf {
                    first: l.first,
                    n: l.n,
                    min_a: u32::try_from(*mn).unwrap_or(u32::MAX),
                    max_a: u32::try_from(*mx).unwrap_or(u32::MAX),
                    leaf: (leaves_base + l.off, l.len),
                    tile_base: data_base + p.data_off + toff,
                })
                .collect();
            lists[p.si] = Some(Arc::new(
                LeafedTiles::new(
                    leaves,
                    p.n_tiles,
                    p.data_len,
                    self.fetch(),
                    self.h.internal_codec,
                )
                .with_max_block(self.bound(kind::INDEX_LEAVES)),
            ));
        }
        for perm in perms.iter() {
            if lists[perm.section_index()].is_none() {
                return Err(FileError::Container(
                    "0x06 index lacks a stored permutation",
                ));
            }
        }
        let codec = self.h.block_codec;
        let max = self.bound(kind::INDEX_DATA);
        let (r, l) = (self.reader.clone(), lists.clone());
        let loader: crate::index::TileLoader = Box::new(move |si, ti| {
            let (off, len) = l.get(si)?.as_ref()?.range(ti)?;
            let b = r.read_at(off, len).ok()?;
            decompress_bounded(codec, &b, max).ok()
        });
        let (r, l) = (self.reader.clone(), lists.clone());
        let bulk: crate::index::TileBulkLoader = Box::new(move |si, tis| {
            let list = l.get(si)?.as_ref()?;
            if let (Some(&a), Some(&b)) = (tis.first(), tis.last()) {
                list.ensure_span(a, b + 1);
            }
            let ranges: Option<Vec<(u64, u64)>> = tis.iter().map(|&ti| list.range(ti)).collect();
            let blobs = read_coalesced(&*r, &ranges?, TILE_GAP)?;
            blobs
                .iter()
                .map(|b| decompress_bounded(codec, b, max).ok())
                .collect()
        });
        let (r, l) = (self.reader.clone(), lists.clone());
        let scattered: crate::index::TileBulkLoader = Box::new(move |si, tis| {
            let list = l.get(si)?.as_ref()?;
            let ranges: Option<Vec<(u64, u64)>> = tis.iter().map(|&ti| list.range(ti)).collect();
            let blobs = read_scattered(&*r, &ranges?)?;
            blobs
                .iter()
                .map(|b| decompress_bounded(codec, b, max).ok())
                .collect()
        });
        let mut index = GraphIndex::from_leafed(lists, perms, loader)
            .with_bulk_loader(bulk)
            .with_scattered_loader(scattered);
        for c in self
            .clusters(&perms_root)?
            .into_iter()
            .filter(|c| c.si < NUM_PERMS)
        {
            index = index.with_clusters(
                c.si,
                crate::index::ClusterRuns::new(c.classes, &c.run_tiles),
            );
        }
        if let Some(so) = super::shape::SharedShapeOrder::from_file_shared(self)? {
            index = index.with_shapes(so);
        }
        index.set_read_concurrency(read_concurrency);
        Ok(index)
    }

    /// 64-bit hybrid default-graph index reader used when `self.h.id_widths != 0`.
    pub fn index64(&self) -> Result<crate::id64::Index64, FileError> {
        crate::id64::Index64::from_v06(self)
    }

    /// The text index (leafed token table), if the file has one.
    pub fn text_index(&self) -> Option<Result<crate::text_index::TextIndex, FileError>> {
        let (utag, kleaves, kdata) = text_kinds(&self.root)?;
        let unit = self.root.unit(utag)?;
        Some((|| {
            let t = decode_text_root(unit)?;
            let leaves_base = self.section(kleaves).map_or(0, |r| r.offset);
            let data = self
                .section(kdata)
                .unwrap_or(ByteRange { offset: 0, len: 0 });
            let leaves = t
                .leaves
                .iter()
                .map(|(l, tok)| crate::text_index::TokenLeaf {
                    first: l.first,
                    n: l.n,
                    first_token: String::from_utf8_lossy(tok).into_owned(),
                    leaf: (leaves_base + l.off, l.len),
                })
                .collect();
            let tokens = Arc::new(
                crate::text_index::LeafedTokens::new(
                    leaves,
                    t.n_tokens,
                    self.fetch(),
                    self.h.internal_codec,
                )
                .with_max_block(self.bound(kleaves)),
            );
            let r = self.reader.clone();
            let loader = Box::new(move |off: u64, len: u64| {
                if off.checked_add(len)? > data.len {
                    return None;
                }
                r.read_at(data.offset + off, len).ok()
            });
            crate::text_index::TextIndex::leafed(tokens, &t.scope, loader)
        })())
    }

    /// Stored bytes of the token table (all leaves) — what a substring search
    /// would read; a word lookup reads one leaf.
    pub fn token_table_bytes(&self) -> Option<u64> {
        let (_, leaves, _) = text_kinds(&self.root)?;
        Some(self.section(leaves).map_or(0, |r| r.len))
    }

    /// The label index, if the file has one.
    pub fn label_index(&self) -> Option<Result<crate::label_index::LabelIndex, FileError>> {
        let unit = self.root.unit(tag::LABELS)?;
        Some((|| {
            let mut l = decode_label_root(unit)?;
            if self.section(kind::LABEL_ROOT).is_some() {
                l.head.extend_from_slice(&self.label_root_node()?);
            }
            let data = self
                .section(kind::LABEL_DATA)
                .unwrap_or(ByteRange { offset: 0, len: 0 });
            let nodes = self
                .section(kind::LABEL_LEAVES)
                .unwrap_or(ByteRange { offset: 0, len: 0 });
            if data.len != l.data_len {
                return Err(FileError::Container("0x06 label data length mismatch"));
            }
            let head_len = l.head.len() as u64;
            let section_len = head_len + data.len + nodes.len;
            let r = self.reader.clone();
            let head = l.head.clone();
            let loader = Box::new(move |off: u64, len: u64| -> Option<Vec<u8>> {
                let end = off.checked_add(len)?;
                if end <= head_len {
                    return head.get(off as usize..end as usize).map(<[u8]>::to_vec);
                }
                let bo = off.checked_sub(head_len)?;
                if bo + len <= data.len {
                    r.read_at(data.offset + bo, len).ok()
                } else if bo >= data.len && bo - data.len + len <= nodes.len {
                    r.read_at(nodes.offset + (bo - data.len), len).ok()
                } else {
                    None
                }
            });
            let max = self
                .bound(kind::LABEL_LEAVES)
                .max(self.bound(kind::LABEL_DATA));
            crate::label_index::LabelIndex::from_head(
                &l.head,
                section_len,
                self.h.block_codec,
                loader,
            )
            .map(|li| li.with_max_block(max))
        })())
    }

    /// The label index's entry count, from the root alone.
    pub fn label_entry_count(&self) -> Option<u64> {
        let l = decode_label_root(self.root.unit(tag::LABELS)?).ok()?;
        crate::label_index::LabelIndexPreamble::parse(&l.head)
            .ok()
            .map(|p| p.entry_count)
    }

    /// The spatial WKB + Hilbert R-tree index, lazy over this file's reader.
    pub fn spatial_index(&self) -> Option<Result<crate::spatial_index::SpatialIndex, FileError>> {
        let unit = self.root.unit(tag::SPATIAL)?;
        let leaves = self.section(kind::SPATIAL_LEAVES).unwrap_or_default();
        let data = self.section(kind::SPATIAL_DATA).unwrap_or_default();
        Some(crate::spatial_index::SpatialIndex::new(
            unit,
            self.reader.clone(),
            leaves,
            data,
            self.bound(kind::SPATIAL_LEAVES),
            self.bound(kind::SPATIAL_DATA),
            self.h.block_codec,
        ))
    }

    /// The quantized IVF vector ANN index, lazy over this file's reader.
    pub fn vector_index(&self) -> Option<Result<crate::vector_index::VectorIndex, FileError>> {
        let unit = self.root.unit(tag::VECTORS)?;
        let leaves = self.section(kind::VECTOR_LEAVES).unwrap_or_default();
        let data = self.section(kind::VECTOR_DATA).unwrap_or_default();
        Some(crate::vector_index::VectorIndex::new(
            unit,
            self.reader.clone(),
            leaves,
            data,
            self.bound(kind::VECTOR_LEAVES),
            self.bound(kind::VECTOR_DATA),
            self.h.block_codec,
        ))
    }

    /// The quad index's root, if the file has named graphs.
    pub fn quad_root(&self) -> Option<Result<QuadRoot, FileError>> {
        self.root.unit(tag::QUAD).map(decode_quad_root)
    }

    /// The named graphs (quad index), if any.
    pub(crate) fn quad(
        &self,
        read_concurrency: usize,
    ) -> Option<Result<crate::quad::QuadNamed, FileError>> {
        let root = match self.quad_root()? {
            Ok(r) => r,
            Err(e) => return Some(Err(e)),
        };
        let leaves = self.section(kind::QUAD_LEAVES).map_or(0, |r| r.offset);
        let data = self.section(kind::QUAD_DATA).map_or(0, |r| r.offset);
        // The class runs of SPOG, when the file clusters it.
        let clusters = match self.root.unit(tag::CLUSTER).map(decode_cluster_root) {
            Some(Ok(c)) => c,
            Some(Err(e)) => return Some(Err(e)),
            None => Vec::new(),
        };
        Some(
            crate::quad::V06Quad::new(
                &root,
                leaves,
                data,
                self.h.internal_codec,
                has_v07(self.h.version),
            )
            .and_then(|v| v.with_clusters(&clusters))
            .map(|mut v| {
                v.tile_max = self.bound(kind::QUAD_DATA);
                v.leaf_max = self.bound(kind::QUAD_LEAVES);
                let quad_perms = if self.h.perms() == crate::index::PermSet::POS_OSP {
                    crate::index::PermSet::CORE
                } else {
                    self.h.perms()
                };
                crate::quad::QuadNamed::new_v06(
                    self.reader.clone(),
                    v,
                    self.h.block_codec,
                    quad_perms,
                    read_concurrency,
                )
            }),
        )
    }

    /// Verify every digest: the root, the card, each section (streamed), and
    /// the content hash. `only` restricts the section checks to one kind.
    /// `Ok(false)` names nothing; [`verify_report`](Self::verify_report) does.
    pub fn verify(&self, only: Option<u8>) -> Result<bool, FileError> {
        Ok(self.verify_report(only)?.is_empty())
    }

    /// Like [`verify`](Self::verify), returning what failed (empty = all good).
    pub fn verify_report(&self, only: Option<u8>) -> Result<Vec<String>, FileError> {
        const SLICE: u64 = 8 << 20;
        let mut bad = Vec::new();
        if content_hash(&self.h) != self.h.content_hash {
            bad.push("content hash".to_string());
        }
        let card = self.h.card_range();
        if only.is_none() && card.len > 0 {
            let stored = self.reader.read_at(card.offset, card.len)?;
            if digest16(&stored) != self.h.card_digest {
                bad.push("card".to_string());
            }
        }
        for s in &self.root.sections {
            if only.is_some_and(|k| k != s.kind) {
                continue;
            }
            let a = s.abs(&self.h)?;
            let mut h = blake3::Hasher::new();
            let mut at = a.offset;
            while at < a.offset + a.len {
                let n = (a.offset + a.len - at).min(SLICE);
                h.update(&self.reader.read_at(at, n)?);
                at += n;
            }
            if h.finalize().as_bytes()[..16] != s.digest {
                bad.push(kind::name(s.kind).to_string());
            }
        }
        if only.is_none() {
            let want = footer(self.h.version);
            let foot = self
                .reader
                .read_at(self.h.file_len - want.len() as u64, want.len() as u64)?;
            if foot != want {
                bad.push("footer".to_string());
            }
        }
        Ok(bad)
    }
}

/// Is this file (by its first bytes) a `0x06` or `0x07` file?
pub fn is_v06(first: &[u8]) -> bool {
    first.len() > 4 && first[0..4] == crate::header::MAGIC && reads(first[4])
}

/// Read a `0x06` file's header and root through any reader (two reads at most;
/// over a seeded or prefix-holding reader, none).
pub fn read_front<R: RangeReader + ?Sized>(r: &R) -> Result<(Header06, Root06), FileError> {
    let head = r.read_at(0, HEADER_LEN as u64)?;
    let h = Header06::from_bytes(&head)?;
    let root_bytes = r.read_at(HEADER_LEN as u64, h.root_len as u64)?;
    if digest16(&root_bytes) != h.root_digest {
        return Err(FileError::Container("0x06 root digest mismatch"));
    }
    let root = Root06::decode(&root_bytes, h.internal_codec)?;
    root.check_features(h.flags)?;
    Ok((h, root))
}

/// The stored bytes of section `k`, if present.
pub fn read_section<R: RangeReader + ?Sized>(
    r: &R,
    h: &Header06,
    root: &Root06,
    k: u8,
) -> Result<Option<Vec<u8>>, FileError> {
    match root.section(k) {
        Some(s) => {
            let a = s.abs(h)?;
            Ok(Some(r.read_at(a.offset, a.len)?))
        }
        None => Ok(None),
    }
}

/// The card (decompressed) and the build record (raw): one read of the card
/// region, which sits right after the root.
#[allow(clippy::type_complexity)]
pub fn read_card_build<R: RangeReader + ?Sized>(
    r: &R,
    h: &Header06,
) -> Result<(Option<Vec<u8>>, Option<Vec<u8>>), FileError> {
    read_card_build_with(r, h, true)
}

/// [`read_card_build`], reading the build record only when `want_build`: a
/// caller that never prints it stops its read at the end of the card.
#[allow(clippy::type_complexity)]
pub fn read_card_build_with<R: RangeReader + ?Sized>(
    r: &R,
    h: &Header06,
    want_build: bool,
) -> Result<(Option<Vec<u8>>, Option<Vec<u8>>), FileError> {
    let c = h.card_range();
    let mut b = h.build_range();
    if !want_build {
        b.len = 0;
    }
    if c.len == 0 && b.len == 0 {
        return Ok((None, None));
    }
    let lo = if c.len == 0 {
        b.offset
    } else if b.len == 0 {
        c.offset
    } else {
        c.offset.min(b.offset)
    };
    let hi = (c.offset + c.len).max(b.offset + b.len);
    let span = r.read_at(lo, hi - lo)?;
    let card = if c.len > 0 {
        let stored = &span[(c.offset - lo) as usize..(c.offset - lo + c.len) as usize];
        if digest16(stored) != h.card_digest {
            return Err(FileError::Container("0x06 card digest mismatch"));
        }
        Some(decompress_bounded(h.internal_codec, stored, CARD_MAX)?)
    } else {
        None
    };
    let build = (b.len > 0)
        .then(|| span[(b.offset - lo) as usize..(b.offset - lo + b.len) as usize].to_vec());
    Ok((card, build))
}

/// Section `k`'s decompression bound in `root`: its recorded largest block,
/// or [`BLOCK_CEILING`].
pub fn section_bound(root: &Root06, k: u8) -> u64 {
    root.section(k)
        .map(|s| s.max_block as u64)
        .filter(|&m| m > 0)
        .unwrap_or(BLOCK_CEILING)
}

/// The stats + schema section as the digest-prefixed bytes its decoder takes.
pub fn read_schema_bytes<R: RangeReader + ?Sized>(r: &R) -> Result<Option<Vec<u8>>, FileError> {
    let (h, root) = read_front(r)?;
    let Some(stored) = read_section(r, &h, &root, kind::SCHEMA)? else {
        return Ok(None);
    };
    let body = decompress_bounded(
        h.internal_codec,
        &stored,
        section_bound(&root, kind::SCHEMA),
    )?;
    let mut out = digest16(&body).to_vec();
    out.extend_from_slice(&body);
    Ok(Some(out))
}

/// The community pyramid's bytes, if any.
pub fn read_pyramid<R: RangeReader + ?Sized>(r: &R) -> Result<Option<Vec<u8>>, FileError> {
    let (h, root) = read_front(r)?;
    read_section(r, &h, &root, kind::PYRAMID)
}

/// The root tag and the two section kinds of the text index a file carries:
/// the postings index when there is one, else the word index.
pub(crate) fn text_kinds(root: &Root06) -> Option<(u8, u8, u8)> {
    if root.unit(tag::TEXT2).is_some() {
        Some((tag::TEXT2, kind::TEXT2_LEAVES, kind::TEXT2_DATA))
    } else if root.unit(tag::TEXT).is_some() {
        Some((tag::TEXT, kind::TEXT_LEAVES, kind::TEXT_DATA))
    } else {
        None
    }
}

/// Stored bytes of the text index's token table (all leaves).
pub fn read_token_table_bytes<R: RangeReader + ?Sized>(r: &R) -> Option<u64> {
    let (_, root) = read_front(r).ok()?;
    let (_, leaves, _) = text_kinds(&root)?;
    Some(root.section(leaves).map_or(0, |s| s.len))
}

/// A reader holding only some ranges of a file in memory (the borrowed-reader
/// opens of a `0x06` file read what they need into one of these).
pub struct SparseReader {
    len: u64,
    parts: Vec<(u64, Vec<u8>)>,
}

impl SparseReader {
    /// Fetch `ranges` from `r` (plus the first bytes `first`) into memory —
    /// the ones `first` does not already hold, in one batch.
    pub fn fetch<R: RangeReader + ?Sized>(
        r: &R,
        first: Vec<u8>,
        ranges: &[ByteRange],
    ) -> Result<Self, FileError> {
        let held = first.len() as u64;
        let want: Vec<(u64, u64)> = ranges
            .iter()
            .filter(|g| g.len > 0 && g.offset.saturating_add(g.len) > held)
            .map(|g| (g.offset, g.len))
            .collect();
        let mut parts = vec![(0u64, first)];
        if !want.is_empty() {
            for ((o, _), b) in want.iter().zip(r.read_many(&want)?) {
                parts.push((*o, b));
            }
        }
        Ok(SparseReader {
            len: r.len(),
            parts,
        })
    }
}

/// A borrowed reader whose first bytes are already in memory: reads inside
/// them cost nothing, the rest go to `r`.
pub struct Prefixed<'a, R: RangeReader + ?Sized> {
    /// The file's first bytes.
    pub first: &'a [u8],
    /// The reader behind them.
    pub r: &'a R,
}

impl<R: RangeReader + ?Sized> RangeReader for Prefixed<'_, R> {
    fn is_local(&self) -> bool {
        self.r.is_local()
    }

    fn len(&self) -> u64 {
        self.r.len()
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        match offset.checked_add(len) {
            Some(end) if end <= self.first.len() as u64 => {
                Ok(self.first[offset as usize..end as usize].to_vec())
            }
            _ => self.r.read_at(offset, len),
        }
    }
}

impl RangeReader for SparseReader {
    fn len(&self) -> u64 {
        self.len
    }

    fn read_at(&self, offset: u64, len: u64) -> std::io::Result<Vec<u8>> {
        for (o, b) in &self.parts {
            if offset >= *o && offset + len <= o + b.len() as u64 {
                let s = (offset - o) as usize;
                return Ok(b[s..s + len as usize].to_vec());
            }
        }
        Err(std::io::Error::other("0x06: range not held by this reader"))
    }
}

/// What the card's measured signals need from a `0x06` file's root: the text
/// index's `(bytes, token-table bytes)` and the label index's `(bytes, entries)`.
#[allow(clippy::type_complexity)]
pub fn read_signals<R: RangeReader + ?Sized>(
    r: &R,
) -> Result<(Option<(u64, u64)>, Option<(u64, Option<u64>)>), FileError> {
    let (_, root) = read_front(r)?;
    let len = |k: u8| root.section(k).map_or(0, |s| s.len);
    let text = text_kinds(&root).map(|(_, leaves, data)| (len(leaves) + len(data), len(leaves)));
    let labels = match root.unit(tag::LABELS) {
        None => None,
        Some(u) => {
            let l = decode_label_root(u)?;
            let entries = crate::label_index::LabelIndexPreamble::parse(&l.head)
                .ok()
                .map(|p| p.entry_count);
            Some((
                l.head.len() as u64
                    + len(kind::LABEL_ROOT)
                    + len(kind::LABEL_DATA)
                    + len(kind::LABEL_LEAVES),
                entries,
            ))
        }
    };
    Ok((text, labels))
}

/// Check `bytes` against the digest the root records for section `k`.
pub fn check_digest(root: &Root06, k: u8, bytes: &[u8]) -> Result<(), FileError> {
    match root.section(k) {
        Some(s) if s.digest == digest16(bytes) => Ok(()),
        Some(_) => Err(FileError::Container("0x07 section digest mismatch")),
        None => Ok(()),
    }
}

/// The card annex of a `0x07` file (raw JSON, decompressed, digest checked).
pub fn read_annex<R: RangeReader + ?Sized>(
    r: &R,
    h: &Header06,
    root: &Root06,
) -> Result<Option<Vec<u8>>, FileError> {
    let Some(stored) = read_section(r, h, root, kind::CARD_ANNEX)? else {
        return Ok(None);
    };
    check_digest(root, kind::CARD_ANNEX, &stored)?;
    let max = root
        .section(kind::CARD_ANNEX)
        .map(|s| s.max_block as u64)
        .filter(|&m| m > 0)
        .unwrap_or(ANNEX_MAX);
    Ok(Some(decompress_bounded(h.internal_codec, &stored, max)?))
}

/// The card of the file read through `r` with its annex merged back in (what
/// `rete card --full` shows), and whether an annex was merged.
pub fn read_card_full<R: RangeReader + ?Sized>(
    r: &R,
) -> Result<(Option<Vec<u8>>, bool), FileError> {
    let (h, root) = read_front(r)?;
    let Some(hot) = read_card_build(r, &h)?.0 else {
        return Ok((None, false));
    };
    match read_annex(r, &h, &root)? {
        None => Ok((Some(hot), false)),
        Some(a) => annex::merge(&hot, &a)
            .map(|c| (Some(c), true))
            .map_err(|_| FileError::Container("0x07 card annex does not merge")),
    }
}
