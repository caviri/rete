//! The **paged CSR adjacency section** (`0x08` presence bit [`crate::v06::P_CSR`],
//! front kind [`crate::v06::kind::CSR_LEAVES`] = 12, data kind
//! [`crate::v06::kind::CSR_DATA`] = 28, unit-root tag [`crate::v06::tag::CSR`] = 12).
//!
//! Opt-in at build time (`rete build --csr`), this section stores the default
//! graph's node-to-node edges in dense vertex space `0..n_nodes` (`n_nodes <= S + Su + Oo`),
//! matching [`crate::edges::Csr`] with [`crate::edges::IdSpace::Dense`].
//!
//! # Layout
//!
//! * **Unit root (`tag::CSR = 12`)**: `version = 1`, `flags` (`FLAG_HAS_REVERSE`),
//!   `n_nodes: u64`, `n_edges: u64`, the `node_map` byte range inside `CSR_DATA`,
//!   the forward two-level leaf list, and the optional reverse two-level leaf list.
//! * **Leaf directory (`CSR_LEAVES = 12`, front)**: compressed directory leaves,
//!   each listing per-page `(first_vertex_delta, vertex_count, first_edge_offset,
//!   stored_len, is_raw)`.
//! * **Payload (`CSR_DATA = 28`, data)**:
//!   1. `node_map` blocks: framed delta-compressed blocks of `16_384` file node IDs
//!      mapping `dense_id -> file_node_id`;
//!   2. Forward (`out`) CSR vertex pages, partitioning `0..n_nodes` into ~64 KiB
//!      pages of local degree varints + little-endian `u32` neighbor indices,
//!      compressed with `block_codec` (or stored raw when `CODEC_NONE` or
//!      incompressible);
//!   3. Optional reverse (`in`) CSR vertex pages in the same layout.
//!
//! Both the in-RAM build and `--memory-budget-mb` build this section by streaming
//! sorted `SPO` (and `OSP` for reverse) index tiles with **zero `Vec<(u32, u32)>`
//! intermediate edge array**. At read time, [`crate::edges::csr`] and
//! [`crate::edges::csr_u64`] pre-allocate `(indptr, indices)` directly from the
//! root counts and stream-fill them page by page, while [`PagedCsr`] streams one
//! 64 KiB page at a time over local files or HTTP `Range` readers.

use std::cmp::Reverse;
use std::collections::BinaryHeap;
use std::ops::Range;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};

use crate::dictionary::LiteralObjects;
use crate::edges::{Direction, EdgeError, NodeSet, NodeSetBuilder};
use crate::file::{compress, decompress_bounded, ByteRange, FileError, Rete, CODEC_NONE};
use crate::guard::{self, QueryLimits};
use crate::index::IndexPermutation;
use crate::reader::RangeReader;
use crate::triples::TripleBlock;
use crate::v06::neworders::{Extras, Sink};
use crate::v06::parts::Parts;
use crate::v06::{Cur, LeafRef, TileEnt};
use crate::varint::{read_uvarint, write_uvarint};

/// Current binary version of the `tag::CSR` unit root.
pub const CSR_VERSION: u8 = 1;

/// Flag bit in `tag::CSR`: reverse (`in`) CSR pages are stored after forward (`out`) pages.
pub const FLAG_HAS_REVERSE: u8 = 1;

/// Default target uncompressed size of a CSR vertex page (64 KiB).
pub const DEFAULT_CSR_PAGE_BYTES: usize = 64 * 1024;

/// Maximum vertices grouped into a single CSR page so `page_indptr` (`u64`) stays <= 64 KiB.
pub const MAX_PAGE_VERTICES: u32 = 8 * 1024;

/// File node IDs encoded per delta-compressed block of `node_map`.
const NODE_MAP_BLOCK_NODES: usize = 16 * 1024;

/// Tiles fetched per batch while streaming `SPO` / `OSP` at build time.
const BUILD_TILE_BATCH: usize = 64;

/// Up to this many estimated `CSR_DATA` bytes stay in memory before spilling to disk.
const MEM_SINK_LIMIT: u64 = 16 << 20;

/// Coalescing byte budget when batch-reading `CSR_DATA` pages into a full in-RAM CSR.
const FILL_BATCH_BYTES: u64 = 1 << 20;

static NEXT_SINK_ID: AtomicU64 = AtomicU64::new(0);

/// Build-time configuration for the paged CSR section (`rete build --csr`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CsrBuildOpts {
    /// Also build and store the reverse (`in`) CSR from sorted `OSP` tiles.
    pub reverse: bool,
    /// Target uncompressed size in bytes of each vertex page (clamped to `>= 256`).
    pub page_bytes: usize,
}

impl Default for CsrBuildOpts {
    fn default() -> Self {
        CsrBuildOpts {
            reverse: true,
            page_bytes: DEFAULT_CSR_PAGE_BYTES,
        }
    }
}

impl CsrBuildOpts {
    /// Forward (`out`) + reverse (`in`) CSR with the default 64 KiB page budget.
    pub fn both() -> Self {
        Self::default()
    }

    /// Forward-only (`out`) CSR with the default 64 KiB page budget.
    pub fn forward() -> Self {
        Self::forward_only()
    }

    /// Forward-only (`out`) CSR with the default 64 KiB page budget.
    pub fn forward_only() -> Self {
        CsrBuildOpts {
            reverse: false,
            page_bytes: DEFAULT_CSR_PAGE_BYTES,
        }
    }

    /// Encode into the 5-byte transient `0x05` marker payload.
    pub(crate) fn to_marker_bytes(self) -> [u8; 5] {
        let mut b = [0u8; 5];
        b[0] = u8::from(self.reverse);
        let pb = (self.page_bytes.min(u32::MAX as usize) as u32).to_le_bytes();
        b[1..5].copy_from_slice(&pb);
        b
    }

    /// Decode from the 5-byte transient `0x05` marker payload.
    pub(crate) fn from_marker_bytes(b: &[u8]) -> Option<Self> {
        if b.len() != 5 {
            return None;
        }
        let page_bytes = u32::from_le_bytes([b[1], b[2], b[3], b[4]]) as usize;
        Some(CsrBuildOpts {
            reverse: b[0] != 0,
            page_bytes: page_bytes.max(256),
        })
    }
}

/// Directory entry of one CSR vertex page, as stored inside `CSR_LEAVES`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct CsrPageEnt {
    /// First dense vertex ID (`0..n_nodes`) covered by this page.
    pub first_vertex: u32,
    /// Number of consecutive dense vertices in this page (`>= 1`).
    pub vertex_count: u32,
    /// Global edge offset of `first_vertex` in this direction's `0..n_edges` array.
    pub first_edge_offset: u64,
    /// Stored byte length of this page in `CSR_DATA`.
    pub stored_len: u64,
    /// Whether the page bytes in `CSR_DATA` are stored uncompressed (`true`) or with `block_codec`.
    pub is_raw: bool,
}

/// One leaf descriptor in `CsrDirRoot`, routing vertex ranges to a leaf in `CSR_LEAVES`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CsrLeafMeta {
    /// Range of page indices and byte range in `CSR_LEAVES`.
    pub leaf: LeafRef,
    /// First dense vertex covered by this leaf.
    pub first_vertex: u32,
    /// One past the last dense vertex covered by this leaf.
    pub end_vertex: u32,
    /// Offset of this leaf's first page relative to the direction's `data_off` in `CSR_DATA`.
    pub first_data_off: u64,
}

/// Root metadata for one CSR direction (`Out` or `In`) inside `tag::CSR`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CsrDirRoot {
    /// Total vertex pages in this direction.
    pub n_pages: usize,
    /// Byte offset of this direction's first page within `CSR_DATA`.
    pub data_off: u64,
    /// Total stored byte length of this direction's pages within `CSR_DATA`.
    pub data_len: u64,
    /// Two-level directory leaves in `CSR_LEAVES`.
    pub leaves: Vec<CsrLeafMeta>,
}

/// Decoded `tag::CSR (12)` unit root from the `0x08` root block.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct CsrRoot {
    /// Format version (`CSR_VERSION = 1`).
    pub version: u8,
    /// Bitflags (`FLAG_HAS_REVERSE`).
    pub flags: u8,
    /// Dense vertex count `n_nodes` (`0..n_nodes`).
    pub n_nodes: u64,
    /// Total default-graph node-to-node edges `n_edges`.
    pub n_edges: u64,
    /// Offset of `node_map` within `CSR_DATA`.
    pub node_map_off: u64,
    /// Stored byte length of `node_map` within `CSR_DATA`.
    pub node_map_len: u64,
    /// Forward (`Out`) page directory root.
    pub forward: CsrDirRoot,
    /// Optional reverse (`In`) page directory root.
    pub reverse: Option<CsrDirRoot>,
}

/// Logical CSR section carried in [`crate::v06::parts::Parts`] during `0x08` assembly.
#[derive(Debug, Clone, Default)]
pub struct CsrPart {
    /// Dense node count.
    pub n_nodes: u64,
    /// Total edge count.
    pub n_edges: u64,
    /// Input range of the framed `node_map` blocks.
    pub node_map: ByteRange,
    /// Forward page directory entries.
    pub forward_pages: Vec<CsrPageEnt>,
    /// Input range of the concatenated forward pages.
    pub forward_data: ByteRange,
    /// Optional `(reverse page entries, input range of concatenated reverse pages)`.
    pub reverse: Option<(Vec<CsrPageEnt>, ByteRange)>,
    /// Largest uncompressed block (node-map block or vertex page) for `Sec06::max_block`.
    pub max_raw: u64,
}

/// Encode a slice of [`CsrPageEnt`] into an uncompressed `CSR_LEAVES` leaf body.
pub fn encode_csr_leaf(entries: &[CsrPageEnt]) -> Vec<u8> {
    let mut out = Vec::with_capacity(entries.len() * 12);
    let mut prev_v = 0u32;
    let mut prev_e = 0u64;
    for e in entries {
        let dv = e.first_vertex.saturating_sub(prev_v);
        let de = e.first_edge_offset.saturating_sub(prev_e);
        write_uvarint(&mut out, dv as u64);
        write_uvarint(&mut out, e.vertex_count as u64);
        write_uvarint(&mut out, de);
        write_uvarint(&mut out, (e.stored_len << 1) | u64::from(e.is_raw));
        prev_v = e.first_vertex;
        prev_e = e.first_edge_offset;
    }
    out
}

/// Decode `n` [`CsrPageEnt`] entries from a decompressed `CSR_LEAVES` leaf body.
pub fn decode_csr_leaf(bytes: &[u8], n: usize) -> Result<Vec<CsrPageEnt>, FileError> {
    let mut c = Cur::new(bytes);
    let mut out = Vec::with_capacity(n.min(bytes.len() / 4 + 1));
    let mut prev_v = 0u32;
    let mut prev_e = 0u64;
    for _ in 0..n {
        let dv = c.u32v()?;
        let vc = c.u32v()?;
        if vc == 0 {
            return Err(FileError::Container("0x08 csr leaf: zero vertex_count"));
        }
        let first_vertex = prev_v
            .checked_add(dv)
            .ok_or(FileError::Container("0x08 csr leaf: vertex overflow"))?;
        first_vertex
            .checked_add(vc)
            .ok_or(FileError::Container("0x08 csr leaf: vertex range overflow"))?;
        let de = c.uv()?;
        let first_edge_offset = prev_e
            .checked_add(de)
            .ok_or(FileError::Container("0x08 csr leaf: edge offset overflow"))?;
        let packed = c.uv()?;
        let stored_len = packed >> 1;
        let is_raw = (packed & 1) != 0;
        out.push(CsrPageEnt {
            first_vertex,
            vertex_count: vc,
            first_edge_offset,
            stored_len,
            is_raw,
        });
        prev_v = first_vertex;
        prev_e = first_edge_offset;
    }
    Ok(out)
}

fn encode_dir_root(out: &mut Vec<u8>, d: &CsrDirRoot) {
    write_uvarint(out, d.n_pages as u64);
    write_uvarint(out, d.data_off);
    write_uvarint(out, d.data_len);
    write_uvarint(out, d.leaves.len() as u64);
    for l in &d.leaves {
        write_uvarint(out, l.leaf.n as u64);
        write_uvarint(out, l.leaf.off);
        write_uvarint(out, l.leaf.len);
        write_uvarint(out, l.first_vertex as u64);
        write_uvarint(out, l.end_vertex as u64);
        write_uvarint(out, l.first_data_off);
    }
}

fn decode_dir_root(c: &mut Cur<'_>, n_nodes: u64) -> Result<CsrDirRoot, FileError> {
    let n_pages = c.count(n_nodes.max(1))?;
    let data_off = c.uv()?;
    let data_len = c.uv()?;
    let n_leaves = c.count(n_pages as u64 + 1)?;
    let mut leaves = Vec::with_capacity(n_leaves);
    let mut first = 0usize;
    for _ in 0..n_leaves {
        let n = c.count(n_pages as u64)?;
        let off = c.uv()?;
        let len = c.uv()?;
        let first_vertex = c.u32v()?;
        let end_vertex = c.u32v()?;
        let first_data_off = c.uv()?;
        if end_vertex < first_vertex || end_vertex as u64 > n_nodes || first_data_off > data_len {
            return Err(FileError::Container(
                "0x08 csr root: leaf bounds out of range",
            ));
        }
        leaves.push(CsrLeafMeta {
            leaf: LeafRef { first, n, off, len },
            first_vertex,
            end_vertex,
            first_data_off,
        });
        first = first
            .checked_add(n)
            .ok_or(FileError::Container("0x08 csr root: page count overflow"))?;
    }
    if first != n_pages {
        return Err(FileError::Container(
            "0x08 csr root: leaf page counts do not sum to n_pages",
        ));
    }
    Ok(CsrDirRoot {
        n_pages,
        data_off,
        data_len,
        leaves,
    })
}

/// Serialize a [`CsrRoot`] for `tag::CSR (12)`.
pub fn encode_csr_root(r: &CsrRoot) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(r.version);
    let flags = if r.reverse.is_some() {
        r.flags | FLAG_HAS_REVERSE
    } else {
        r.flags & !FLAG_HAS_REVERSE
    };
    out.push(flags);
    write_uvarint(&mut out, r.n_nodes);
    write_uvarint(&mut out, r.n_edges);
    write_uvarint(&mut out, r.node_map_off);
    write_uvarint(&mut out, r.node_map_len);
    encode_dir_root(&mut out, &r.forward);
    if let Some(rev) = &r.reverse {
        encode_dir_root(&mut out, rev);
    }
    out
}

/// Parse a [`CsrRoot`] from a `tag::CSR (12)` unit-root payload.
pub fn decode_csr_root(bytes: &[u8]) -> Result<CsrRoot, FileError> {
    let mut c = Cur::new(bytes);
    let version = c.u8()?;
    if version != CSR_VERSION {
        return Err(FileError::Container("0x08 csr root: unsupported version"));
    }
    let flags = c.u8()?;
    if flags & !FLAG_HAS_REVERSE != 0 {
        return Err(FileError::Container("0x08 csr root: unknown flags"));
    }
    let n_nodes = c.uv()?;
    if n_nodes > u32::MAX as u64 {
        return Err(FileError::Container("0x08 csr root: n_nodes exceeds u32"));
    }
    let n_edges = c.uv()?;
    let node_map_off = c.uv()?;
    let node_map_len = c.uv()?;
    let forward = decode_dir_root(&mut c, n_nodes)?;
    let reverse = if flags & FLAG_HAS_REVERSE != 0 {
        Some(decode_dir_root(&mut c, n_nodes)?)
    } else {
        None
    };
    Ok(CsrRoot {
        version,
        flags,
        n_nodes,
        n_edges,
        node_map_off,
        node_map_len,
        forward,
        reverse,
    })
}

// ---------------------------------------------------------------------------
// Node-map & vertex-page block codecs
// ---------------------------------------------------------------------------

fn compress_or_raw(codec: u8, raw: &[u8]) -> (Vec<u8>, bool) {
    if codec == CODEC_NONE {
        return (raw.to_vec(), true);
    }
    let comp = compress(codec, raw);
    if comp.len() >= raw.len() {
        (raw.to_vec(), true)
    } else {
        (comp, false)
    }
}

/// Write `set`'s sorted file node IDs as framed delta-compressed blocks into `sink`.
/// Returns `(bytes_written, max_raw_block)`.
fn write_node_map(set: &NodeSet, codec: u8, sink: &mut Sink) -> Result<(u64, u64), FileError> {
    // Walk `set.nodes()` in bounded chunks via an iterator over `nodes`?
    // Note: `set.nodes()` is `4 * n_nodes` bytes, or we can chunk directly;
    // `set` is `NodeSet`, whose `nodes()` we can avoid allocating whole by probing
    // or chunking if needed — wait: let's add a chunked walker or walk `0..universe`
    // in bitset order! Since `set.contains(u)` is O(1) inline bit test, walking
    // `0..set.universe()` visits all `universe` ints in a few ms with 0 allocation!
    let universe = set.universe();
    let mut block_ids = Vec::with_capacity(NODE_MAP_BLOCK_NODES);
    let mut raw = Vec::with_capacity(NODE_MAP_BLOCK_NODES * 2 + 16);
    let mut written = 0u64;
    let mut max_raw = 0u64;

    let flush_block = |ids: &[u32],
                       raw: &mut Vec<u8>,
                       sink: &mut Sink,
                       written: &mut u64,
                       max_raw: &mut u64|
     -> Result<(), FileError> {
        if ids.is_empty() {
            return Ok(());
        }
        raw.clear();
        write_uvarint(raw, ids.len() as u64);
        write_uvarint(raw, ids[0] as u64);
        let mut prev = ids[0];
        for &id in &ids[1..] {
            write_uvarint(raw, (id - prev - 1) as u64);
            prev = id;
        }
        *max_raw = (*max_raw).max(raw.len() as u64);
        let (stored, is_raw) = compress_or_raw(codec, raw);
        let len_u32 = u32::try_from(stored.len())
            .ok()
            .filter(|&l| l < (1u32 << 31))
            .ok_or(FileError::Container("csr node-map block too large"))?;
        let head = ((len_u32 << 1) | u32::from(is_raw)).to_le_bytes();
        sink.write(&head)?;
        sink.write(&stored)?;
        *written += 4 + stored.len() as u64;
        Ok(())
    };

    for u in 0..universe {
        if set.contains(u) {
            block_ids.push(u);
            if block_ids.len() >= NODE_MAP_BLOCK_NODES {
                flush_block(&block_ids, &mut raw, sink, &mut written, &mut max_raw)?;
                block_ids.clear();
            }
        }
    }
    flush_block(&block_ids, &mut raw, sink, &mut written, &mut max_raw)?;
    Ok((written, max_raw))
}

fn encode_vertex_page(degrees: &[u64], indices: &[u32], raw: &mut Vec<u8>) {
    raw.clear();
    let v_count = degrees.len();
    let e_count = indices.len();
    raw.reserve(16 + v_count * 2 + e_count * 4);
    write_uvarint(raw, v_count as u64);
    write_uvarint(raw, e_count as u64);
    for &deg in degrees {
        write_uvarint(raw, deg);
    }
    for &nbr in indices {
        raw.extend_from_slice(&nbr.to_le_bytes());
    }
}

/// Decode a decompressed vertex page into reusable `page_indptr` and `page_indices` buffers.
fn read_uv(raw: &[u8], pos: &mut usize) -> Result<u64, EdgeError> {
    let (v, n) = read_uvarint(raw.get(*pos..).unwrap_or(&[])).ok_or(EdgeError::Corrupt)?;
    *pos += n;
    Ok(v)
}

fn decode_vertex_page_into(
    raw: &[u8],
    expected_vertices: u32,
    n_nodes: u32,
    page_indptr: &mut Vec<u64>,
    page_indices: &mut Vec<u32>,
) -> Result<(), EdgeError> {
    let mut pos = 0usize;
    let v_count = read_uv(raw, &mut pos)?;
    if v_count != expected_vertices as u64 {
        return Err(EdgeError::Corrupt);
    }
    let e_count_u64 = read_uv(raw, &mut pos)?;
    let e_count = usize::try_from(e_count_u64).map_err(|_| EdgeError::Corrupt)?;
    // Each neighbor takes 4 bytes after the degree varints.
    if raw.len().saturating_sub(pos) < e_count.saturating_mul(4) {
        return Err(EdgeError::Corrupt);
    }
    page_indptr.clear();
    page_indptr.reserve(expected_vertices as usize + 1);
    page_indptr.push(0);
    let mut acc = 0u64;
    for _ in 0..expected_vertices {
        let deg = read_uv(raw, &mut pos)?;
        acc = acc.checked_add(deg).ok_or(EdgeError::Corrupt)?;
        page_indptr.push(acc);
    }
    if acc != e_count_u64 {
        return Err(EdgeError::Corrupt);
    }
    let bytes_end = pos.checked_add(e_count * 4).ok_or(EdgeError::Corrupt)?;
    if bytes_end != raw.len() {
        return Err(EdgeError::Corrupt);
    }
    page_indices.clear();
    page_indices.reserve(e_count);
    for chunk in raw[pos..bytes_end].chunks_exact(4) {
        let nbr = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if nbr >= n_nodes {
            return Err(EdgeError::Corrupt);
        }
        page_indices.push(nbr);
    }
    Ok(())
}

/// Scalar type (`u32` or `u64`) for zero-intermediate-vec direct CSR neighbor array filling.
pub(crate) trait CsrScalar: Copy + Default + Ord {
    fn from_u32(v: u32) -> Self;
    fn to_usize(self) -> usize;
}

impl CsrScalar for u32 {
    #[inline]
    fn from_u32(v: u32) -> Self {
        v
    }
    #[inline]
    fn to_usize(self) -> usize {
        self as usize
    }
}

impl CsrScalar for u64 {
    #[inline]
    fn from_u32(v: u32) -> Self {
        v as u64
    }
    #[inline]
    fn to_usize(self) -> usize {
        self as usize
    }
}

/// Decode a decompressed vertex page directly into pre-allocated dense `indptr` & `indices` slices.
fn decode_page_direct_dense<I: CsrScalar>(
    raw: &[u8],
    page: &CsrPageEnt,
    n_nodes: u32,
    indptr: &mut [u64],
    indices: &mut [I],
) -> Result<usize, EdgeError> {
    let mut pos = 0usize;
    let mut uv = || -> Result<u64, EdgeError> {
        let (v, n) = read_uvarint(raw.get(pos..).unwrap_or(&[])).ok_or(EdgeError::Corrupt)?;
        pos += n;
        Ok(v)
    };
    let v_count = uv()?;
    if v_count != page.vertex_count as u64 {
        return Err(EdgeError::Corrupt);
    }
    let e_count_u64 = uv()?;
    let e_count = usize::try_from(e_count_u64).map_err(|_| EdgeError::Corrupt)?;
    let e_start = usize::try_from(page.first_edge_offset).map_err(|_| EdgeError::Corrupt)?;
    let e_end = e_start.checked_add(e_count).ok_or(EdgeError::Corrupt)?;
    if e_end > indices.len() {
        return Err(EdgeError::Corrupt);
    }
    let v_start = page.first_vertex as usize;
    let v_end = v_start
        .checked_add(page.vertex_count as usize)
        .ok_or(EdgeError::Corrupt)?;
    if v_end >= indptr.len() {
        return Err(EdgeError::Corrupt);
    }
    let mut acc = page.first_edge_offset;
    for slot in &mut indptr[v_start..v_end] {
        *slot = acc;
        let deg = uv()?;
        acc = acc.checked_add(deg).ok_or(EdgeError::Corrupt)?;
    }
    if acc != page.first_edge_offset + e_count_u64 {
        return Err(EdgeError::Corrupt);
    }
    let bytes_end = pos.checked_add(e_count * 4).ok_or(EdgeError::Corrupt)?;
    if bytes_end != raw.len() {
        return Err(EdgeError::Corrupt);
    }
    for (dst_slot, chunk) in indices[e_start..e_end]
        .iter_mut()
        .zip(raw[pos..bytes_end].chunks_exact(4))
    {
        let nbr = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if nbr >= n_nodes {
            return Err(EdgeError::Corrupt);
        }
        *dst_slot = I::from_u32(nbr);
    }
    Ok(e_count)
}

/// Decode a decompressed vertex page directly into dictionary-space `indptr` (degrees at `fv + 1`)
/// and `indices` (mapped via `dense_to_file[dense]`).
fn decode_page_direct_dict<I: CsrScalar>(
    raw: &[u8],
    page: &CsrPageEnt,
    dense_to_file: &[u32],
    dict_nodes: u32,
    indptr: &mut [u64],
    indices: &mut [I],
) -> Result<usize, EdgeError> {
    let n_nodes = dense_to_file.len() as u32;
    let mut pos = 0usize;
    let mut uv = || -> Result<u64, EdgeError> {
        let (v, n) = read_uvarint(raw.get(pos..).unwrap_or(&[])).ok_or(EdgeError::Corrupt)?;
        pos += n;
        Ok(v)
    };
    let v_count = uv()?;
    if v_count != page.vertex_count as u64 {
        return Err(EdgeError::Corrupt);
    }
    let e_count_u64 = uv()?;
    let e_count = usize::try_from(e_count_u64).map_err(|_| EdgeError::Corrupt)?;
    let e_start = usize::try_from(page.first_edge_offset).map_err(|_| EdgeError::Corrupt)?;
    let e_end = e_start.checked_add(e_count).ok_or(EdgeError::Corrupt)?;
    if e_end > indices.len() {
        return Err(EdgeError::Corrupt);
    }
    let mut acc = 0u64;
    for i in 0..page.vertex_count {
        let dense_v = page.first_vertex.checked_add(i).ok_or(EdgeError::Corrupt)?;
        let file_v = *dense_to_file
            .get(dense_v as usize)
            .ok_or(EdgeError::Corrupt)?;
        if file_v >= dict_nodes {
            return Err(EdgeError::Corrupt);
        }
        let deg = uv()?;
        indptr[file_v as usize + 1] = deg;
        acc = acc.checked_add(deg).ok_or(EdgeError::Corrupt)?;
    }
    if acc != e_count_u64 {
        return Err(EdgeError::Corrupt);
    }
    let bytes_end = pos.checked_add(e_count * 4).ok_or(EdgeError::Corrupt)?;
    if bytes_end != raw.len() {
        return Err(EdgeError::Corrupt);
    }
    for (dst_slot, chunk) in indices[e_start..e_end]
        .iter_mut()
        .zip(raw[pos..bytes_end].chunks_exact(4))
    {
        let nbr = u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if nbr >= n_nodes {
            return Err(EdgeError::Corrupt);
        }
        let file_nbr = dense_to_file[nbr as usize];
        if file_nbr >= dict_nodes {
            return Err(EdgeError::Corrupt);
        }
        *dst_slot = I::from_u32(file_nbr);
    }
    Ok(e_count)
}

// ---------------------------------------------------------------------------
// Streaming Page Builder (build time, zero intermediate edge array)
// ---------------------------------------------------------------------------

struct StreamPageWriter<'a> {
    n_nodes: u32,
    page_bytes: usize,
    codec: u8,
    sink: &'a mut Sink,
    cur_v: u32,
    cur_row: Vec<u32>,
    page_first_v: u32,
    page_first_edge: u64,
    page_degrees: Vec<u64>,
    page_indices: Vec<u32>,
    page_est_bytes: usize,
    total_edges: u64,
    written_bytes: u64,
    max_raw: u64,
    raw_buf: Vec<u8>,
    pages: Vec<CsrPageEnt>,
}

impl<'a> StreamPageWriter<'a> {
    fn new(n_nodes: u32, page_bytes: usize, codec: u8, sink: &'a mut Sink) -> Self {
        StreamPageWriter {
            n_nodes,
            page_bytes: page_bytes.max(256),
            codec,
            sink,
            cur_v: 0,
            cur_row: Vec::new(),
            page_first_v: 0,
            page_first_edge: 0,
            page_degrees: Vec::new(),
            page_indices: Vec::new(),
            page_est_bytes: 8,
            total_edges: 0,
            written_bytes: 0,
            max_raw: 0,
            raw_buf: Vec::with_capacity(page_bytes.max(256) + 1024),
            pages: Vec::new(),
        }
    }

    /// Push one sorted `(row_dense, col_dense)` edge (`row_dense >= self.cur_v`).
    fn push_edge(&mut self, row: u32, col: u32) -> Result<(), FileError> {
        if row < self.cur_v || row >= self.n_nodes || col >= self.n_nodes {
            return Err(FileError::Container(
                "csr builder: edge stream out of vertex order",
            ));
        }
        while self.cur_v < row {
            self.finish_current_vertex()?;
        }
        self.cur_row.push(col);
        Ok(())
    }

    fn finish_current_vertex(&mut self) -> Result<(), FileError> {
        let row_bytes = 2 + self.cur_row.len() * 4;
        if !self.page_degrees.is_empty()
            && (self.page_est_bytes + row_bytes > self.page_bytes
                || self.page_degrees.len() as u32 >= MAX_PAGE_VERTICES)
        {
            self.flush_page()?;
        }
        self.page_degrees.push(self.cur_row.len() as u64);
        self.page_indices.extend_from_slice(&self.cur_row);
        self.page_est_bytes += row_bytes;
        self.total_edges += self.cur_row.len() as u64;
        self.cur_row.clear();
        self.cur_v += 1;
        if self.page_est_bytes >= self.page_bytes
            || self.page_degrees.len() as u32 >= MAX_PAGE_VERTICES
        {
            self.flush_page()?;
        }
        Ok(())
    }

    fn flush_page(&mut self) -> Result<(), FileError> {
        if self.page_degrees.is_empty() {
            return Ok(());
        }
        let vertex_count = self.page_degrees.len() as u32;
        encode_vertex_page(&self.page_degrees, &self.page_indices, &mut self.raw_buf);
        self.max_raw = self.max_raw.max(self.raw_buf.len() as u64);
        let (stored, is_raw) = compress_or_raw(self.codec, &self.raw_buf);
        let stored_len = stored.len() as u64;
        self.sink.write(&stored)?;
        self.pages.push(CsrPageEnt {
            first_vertex: self.page_first_v,
            vertex_count,
            first_edge_offset: self.page_first_edge,
            stored_len,
            is_raw,
        });
        self.written_bytes += stored_len;
        self.page_first_v += vertex_count;
        self.page_first_edge = self.total_edges;
        self.page_degrees.clear();
        self.page_indices.clear();
        self.page_est_bytes = 8;
        Ok(())
    }

    fn finish(mut self) -> Result<(Vec<CsrPageEnt>, u64, u64, u64), FileError> {
        while self.cur_v < self.n_nodes {
            self.finish_current_vertex()?;
        }
        self.flush_page()?;
        Ok((
            self.pages,
            self.written_bytes,
            self.max_raw,
            self.total_edges,
        ))
    }
}

// ---------------------------------------------------------------------------
// Streaming SPO / OSP from Parts + RangeReader (zero intermediate Vec)
// ---------------------------------------------------------------------------

#[inline]
fn subject_node(sid: u32) -> u32 {
    sid.saturating_sub(1)
}

#[inline]
fn object_node(oid: u32, shared_len: u32, su_len: u32) -> u32 {
    if oid <= shared_len {
        oid.saturating_sub(1)
    } else {
        oid.saturating_sub(1).saturating_add(su_len)
    }
}

fn literal_objects_of(parts: &Parts) -> LiteralObjects {
    LiteralObjects {
        shared: (
            parts.dict[0].groups.lit_start(),
            parts.dict[0].groups.lit_end(),
        ),
        n_shared: u32::try_from(parts.dict[0].term_count).unwrap_or(u32::MAX),
        only: (
            parts.dict[2].groups.lit_start(),
            parts.dict[2].groups.lit_end(),
        ),
    }
}

/// Stream every `(s, p, o)` of an unclustered permutation in tile order.
fn stream_unclustered_tiles(
    codec: u8,
    input: &dyn RangeReader,
    tiles: &[(TileEnt, u64)],
    skip_tile: impl Fn(&TileEnt) -> bool,
    mut visit: impl FnMut(u32, u32, u32) -> Result<(), FileError>,
) -> Result<(), FileError> {
    let mut batch: Vec<(u64, u64)> = Vec::with_capacity(BUILD_TILE_BATCH);
    for chunk in tiles.chunks(BUILD_TILE_BATCH) {
        batch.clear();
        for (t, off) in chunk {
            if !skip_tile(t) {
                batch.push((*off, t.clen));
            }
        }
        if batch.is_empty() {
            continue;
        }
        let blobs = input.read_many(&batch)?;
        for stored in &blobs {
            let body = crate::file::decompress(codec, stored)?;
            let block = TripleBlock::parse(&body)
                .map_err(|_| FileError::Container("csr build: malformed index tile"))?;
            let count = block
                .try_for_each(&mut visit)
                .map_err(|e| e.unwrap_or(FileError::Container("csr build: corrupt tile delta")))?;
            if count != block.zone().count as u64 {
                return Err(FileError::Container("csr build: truncated index tile"));
            }
        }
    }
    Ok(())
}

/// Stream `(s, p, o)` in global `(s, p, o)` order even if `SPO` is class-clustered
/// (k-way merge across the <= 33 sorted class runs, holding 1 decoded tile per run).
fn stream_spo_ordered(
    parts: &Parts,
    input: &dyn RangeReader,
    lit: &LiteralObjects,
    mut visit: impl FnMut(u32, u32, u32) -> Result<(), FileError>,
) -> Result<(), FileError> {
    let spo_si = IndexPermutation::Spo.section_index();
    let Some(perm) = parts.index.iter().find(|p| p.si == spo_si) else {
        return Ok(());
    };
    let Some(cluster) = parts.cluster.iter().find(|c| c.si == spo_si) else {
        return stream_unclustered_tiles(
            parts.block_codec,
            input,
            &perm.tiles,
            |t| {
                t.syn.2 > 0
                    && matches!(
                        (u32::try_from(t.syn.2), u32::try_from(t.syn.3)),
                        (Ok(lo), Ok(hi)) if lit.covers(lo, hi)
                    )
            },
            visit,
        );
    };

    struct RunCursor<'a> {
        tiles: &'a [(TileEnt, u64)],
        ti: usize,
        rows: Vec<(u32, u32, u32)>,
        ri: usize,
    }

    impl RunCursor<'_> {
        fn advance(
            &mut self,
            codec: u8,
            input: &dyn RangeReader,
            lit: &LiteralObjects,
        ) -> Result<Option<(u32, u32, u32)>, FileError> {
            loop {
                if let Some(&row) = self.rows.get(self.ri) {
                    self.ri += 1;
                    return Ok(Some(row));
                }
                if self.ti >= self.tiles.len() {
                    return Ok(None);
                }
                let (t, off) = &self.tiles[self.ti];
                self.ti += 1;
                if t.syn.2 > 0
                    && matches!(
                        (u32::try_from(t.syn.2), u32::try_from(t.syn.3)),
                        (Ok(lo), Ok(hi)) if lit.covers(lo, hi)
                    )
                {
                    continue;
                }
                let stored = input.read_at(*off, t.clen)?;
                let body = crate::file::decompress(codec, &stored)?;
                let block = TripleBlock::parse(&body)
                    .map_err(|_| FileError::Container("csr build: malformed clustered tile"))?;
                self.rows = block.triples();
                if self.rows.len() as u64 != block.zone().count as u64 {
                    return Err(FileError::Container("csr build: truncated clustered tile"));
                }
                self.ri = 0;
            }
        }
    }

    let mut runs = Vec::with_capacity(cluster.run_tiles.len());
    let mut at = 0usize;
    for &n in &cluster.run_tiles {
        runs.push(RunCursor {
            tiles: &perm.tiles[at..at + n],
            ti: 0,
            rows: Vec::new(),
            ri: 0,
        });
        at += n;
    }
    type SpoRunHead = ((u32, u32, u32), usize);
    let mut heap: BinaryHeap<Reverse<SpoRunHead>> = BinaryHeap::new();
    for (idx, r) in runs.iter_mut().enumerate() {
        if let Some(first) = r.advance(parts.block_codec, input, lit)? {
            heap.push(Reverse((first, idx)));
        }
    }
    while let Some(Reverse((row, idx))) = heap.pop() {
        visit(row.0, row.1, row.2)?;
        if let Some(next) = runs[idx].advance(parts.block_codec, input, lit)? {
            heap.push(Reverse((next, idx)));
        }
    }
    Ok(())
}

/// Build the paged CSR section from `parts` + `input`, placing `CSR_DATA` into [`Extras`]
/// (in memory for small graphs, spilled to `spill_dir` for large or bounded builds)
/// with **zero `Vec<(u32, u32)>` intermediate edge array**.
pub(crate) fn derive(
    parts: &Parts,
    input: &dyn RangeReader,
    opts: CsrBuildOpts,
    spill_dir: &Path,
) -> Result<(Parts, Extras), FileError> {
    let s_len = u32::try_from(parts.dict[0].term_count)
        .map_err(|_| FileError::Container("csr build: shared term count exceeds u32"))?;
    let su_len = u32::try_from(parts.dict[1].term_count)
        .map_err(|_| FileError::Container("csr build: subject-only term count exceeds u32"))?;
    let oo_len = u32::try_from(parts.dict[2].term_count)
        .map_err(|_| FileError::Container("csr build: object-only term count exceeds u32"))?;
    let universe = s_len
        .checked_add(su_len)
        .and_then(|n| n.checked_add(oo_len))
        .ok_or(FileError::Container(
            "csr build: node universe exceeds u32 (use edges::csr_u64)",
        ))?;
    let lit = literal_objects_of(parts);

    // Pass 1 over SPO: populate the dense NodeSet bitset and count node-to-node edges.
    let mut set_builder = NodeSetBuilder::new(universe);
    let mut n_edges = 0u64;
    stream_spo_ordered(parts, input, &lit, |s, _p, o| {
        if lit.contains(o) {
            return Ok(());
        }
        let sn = subject_node(s);
        let on = object_node(o, s_len, su_len);
        if !set_builder.insert(sn) || !set_builder.insert(on) {
            return Err(FileError::Container(
                "csr build: index holds a node id outside the dictionary",
            ));
        }
        n_edges += 1;
        Ok(())
    })?;
    let set = set_builder.build();
    let n_nodes = set.len();

    let osp_si = IndexPermutation::Osp.section_index();
    let osp_perm = if opts.reverse {
        parts.index.iter().find(|p| p.si == osp_si)
    } else {
        None
    };

    let est_bytes = (n_nodes as u64 * 2)
        .saturating_add(n_edges.saturating_mul(if osp_perm.is_some() { 8 } else { 4 }));
    let in_memory = est_bytes <= MEM_SINK_LIMIT;
    let sink_name = format!(
        "csr-{}-{}.data",
        std::process::id(),
        NEXT_SINK_ID.fetch_add(1, Ordering::Relaxed)
    );
    let mut sink = Sink::new(in_memory, spill_dir, &sink_name)?;

    // 1. Node-map blocks at the start of CSR_DATA.
    let (node_map_len, mut max_raw) = write_node_map(&set, parts.block_codec, &mut sink)?;

    // 2. Forward (`Out`) CSR vertex pages streamed directly from SPO.
    let mut fwd_writer =
        StreamPageWriter::new(n_nodes, opts.page_bytes, parts.block_codec, &mut sink);
    stream_spo_ordered(parts, input, &lit, |s, _p, o| {
        if lit.contains(o) {
            return Ok(());
        }
        let sn = set
            .rank(subject_node(s))
            .ok_or(FileError::Container("csr build: missing source node rank"))?;
        let on = set
            .rank(object_node(o, s_len, su_len))
            .ok_or(FileError::Container("csr build: missing target node rank"))?;
        fwd_writer.push_edge(sn, on)
    })?;
    let (forward_pages, fwd_len, fwd_max_raw, fwd_edges) = fwd_writer.finish()?;
    if fwd_edges != n_edges {
        return Err(FileError::Container(
            "csr build: forward edge count mismatch",
        ));
    }
    max_raw = max_raw.max(fwd_max_raw);

    // 3. Optional reverse (`In`) CSR vertex pages streamed directly from OSP.
    let mut rev_out = None;
    let mut rev_len_total = 0u64;
    if let Some(osp) = osp_perm {
        let mut rev_writer =
            StreamPageWriter::new(n_nodes, opts.page_bytes, parts.block_codec, &mut sink);
        stream_unclustered_tiles(
            parts.block_codec,
            input,
            &osp.tiles,
            |t| {
                matches!(
                    (u32::try_from(t.min_a), u32::try_from(t.max_a)),
                    (Ok(lo), Ok(hi)) if lit.covers(lo, hi)
                )
            },
            |o, s, _p| {
                if lit.contains(o) {
                    return Ok(());
                }
                let on = set
                    .rank(object_node(o, s_len, su_len))
                    .ok_or(FileError::Container("csr build: missing OSP target rank"))?;
                let sn = set
                    .rank(subject_node(s))
                    .ok_or(FileError::Container("csr build: missing OSP source rank"))?;
                rev_writer.push_edge(on, sn)
            },
        )?;
        let (rev_pages, rev_len, rev_max_raw, rev_edges) = rev_writer.finish()?;
        if rev_edges != n_edges {
            return Err(FileError::Container(
                "csr build: OSP and SPO edge counts diverge",
            ));
        }
        max_raw = max_raw.max(rev_max_raw);
        rev_len_total = rev_len;
        rev_out = Some(rev_pages);
    }

    sink.flush()?;
    let total_len = node_map_len + fwd_len + rev_len_total;
    let mut extras = Extras::new(input.len());
    let base = extras.push(total_len, sink);

    let mut out = parts.clone();
    out.csr_build = None;
    out.csr = Some(CsrPart {
        n_nodes: n_nodes as u64,
        n_edges,
        node_map: ByteRange {
            offset: base,
            len: node_map_len,
        },
        forward_pages,
        forward_data: ByteRange {
            offset: base + node_map_len,
            len: fwd_len,
        },
        reverse: rev_out.map(|pages| {
            (
                pages,
                ByteRange {
                    offset: base + node_map_len + fwd_len,
                    len: rev_len_total,
                },
            )
        }),
        max_raw,
    });
    Ok((out, extras))
}

// ---------------------------------------------------------------------------
// Out-of-Core PagedCsr Reader
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
struct CsrPageLoc {
    ent: CsrPageEnt,
    /// Offset of this page within `CSR_DATA`.
    data_off: u64,
}

struct LazyCsrDir {
    root: CsrDirRoot,
    leaves: Vec<OnceLock<Vec<CsrPageLoc>>>,
}

impl LazyCsrDir {
    fn new(root: CsrDirRoot) -> Self {
        let n = root.leaves.len();
        let mut leaves = Vec::with_capacity(n);
        for _ in 0..n {
            leaves.push(OnceLock::new());
        }
        LazyCsrDir { root, leaves }
    }
}

struct PagedCsrInner {
    reader: Arc<dyn RangeReader + Send + Sync>,
    leaves_range: ByteRange,
    data_range: ByteRange,
    internal_codec: u8,
    block_codec: u8,
    leaf_bound: u64,
    data_bound: u64,
    n_nodes: u32,
    n_edges: u64,
    node_map_off: u64,
    node_map_len: u64,
    forward: LazyCsrDir,
    reverse: Option<LazyCsrDir>,
}

/// Out-of-core reader for a `.rete` file's paged CSR adjacency section (`P_CSR`).
///
/// Faults `CSR_LEAVES` directory leaves lazily and streams vertex neighborhoods
/// `(v_start..v_end, &page_indptr, &page_indices)` from `CSR_DATA` using **only
/// one active ~64 KiB page buffer in RAM**, over either local files or HTTP `Range`
/// readers, with full [`QueryLimits`] (`max_fetch_bytes`, `timeout`, `max_rows_held`,
/// `max_result_rows`) enforcement.
#[derive(Clone)]
pub struct PagedCsr {
    inner: Arc<PagedCsrInner>,
}

impl std::fmt::Debug for PagedCsr {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PagedCsr")
            .field("n_nodes", &self.inner.n_nodes)
            .field("n_edges", &self.inner.n_edges)
            .field("has_reverse", &self.inner.reverse.is_some())
            .finish()
    }
}

pub(crate) type DenseCsrBuffers<I> = (Vec<u64>, Vec<I>, Vec<u32>);

impl PagedCsr {
    /// Construct a lazy [`PagedCsr`] handle from a decoded [`CsrRoot`] without
    /// fetching `CSR_LEAVES` or `CSR_DATA` up front.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn new(
        reader: Arc<dyn RangeReader + Send + Sync>,
        root: CsrRoot,
        leaves_range: ByteRange,
        data_range: ByteRange,
        internal_codec: u8,
        block_codec: u8,
        leaf_bound: u64,
        data_bound: u64,
    ) -> Result<Self, FileError> {
        let n_nodes = u32::try_from(root.n_nodes)
            .map_err(|_| FileError::Container("0x08 csr: n_nodes exceeds u32"))?;
        let check_range = |off: u64, len: u64| -> Result<(), FileError> {
            let end = off
                .checked_add(len)
                .ok_or(FileError::Container("0x08 csr: range overflow"))?;
            if end > data_range.len {
                return Err(FileError::Container(
                    "0x08 csr: data range exceeds CSR_DATA",
                ));
            }
            Ok(())
        };
        check_range(root.node_map_off, root.node_map_len)?;
        check_range(root.forward.data_off, root.forward.data_len)?;
        if let Some(rev) = &root.reverse {
            check_range(rev.data_off, rev.data_len)?;
        }
        Ok(PagedCsr {
            inner: Arc::new(PagedCsrInner {
                reader,
                leaves_range,
                data_range,
                internal_codec,
                block_codec,
                leaf_bound,
                data_bound,
                n_nodes,
                n_edges: root.n_edges,
                node_map_off: root.node_map_off,
                node_map_len: root.node_map_len,
                forward: LazyCsrDir::new(root.forward),
                reverse: root.reverse.map(LazyCsrDir::new),
            }),
        })
    }

    /// Number of dense vertices (`0..n_nodes`).
    pub fn n_nodes(&self) -> u32 {
        self.inner.n_nodes
    }

    /// Total number of node-to-node edges in the default graph.
    pub fn n_edges(&self) -> u64 {
        self.inner.n_edges
    }

    /// Whether the file also stores reverse (`Direction::In`) CSR pages.
    pub fn has_reverse(&self) -> bool {
        self.inner.reverse.is_some()
    }

    /// Total number of stored vertex pages for `direction` (`None` if reverse is absent).
    pub fn page_count(&self, direction: Direction) -> Option<usize> {
        Some(self.dir(direction)?.root.n_pages)
    }

    fn dir(&self, direction: Direction) -> Option<&LazyCsrDir> {
        match direction {
            Direction::Out => Some(&self.inner.forward),
            Direction::In => self.inner.reverse.as_ref(),
        }
    }

    fn read_checked(&self, offset: u64, len: u64) -> Result<Vec<u8>, EdgeError> {
        if guard::stopped() {
            return Err(guard::tripped()
                .map(EdgeError::Budget)
                .unwrap_or(EdgeError::Incomplete));
        }
        guard::poll_r()?;
        if len == 0 {
            return Ok(Vec::new());
        }
        let bytes = self
            .inner
            .reader
            .read_at(offset, len)
            .map_err(|_| EdgeError::Incomplete)?;
        if bytes.len() as u64 != len {
            return Err(EdgeError::Incomplete);
        }
        if !self.inner.reader.counts_fetches() {
            guard::fetched(len);
        }
        guard::poll_r()?;
        Ok(bytes)
    }

    fn ensure_leaf<'a>(
        &self,
        dir: &'a LazyCsrDir,
        li: usize,
    ) -> Result<&'a [CsrPageLoc], EdgeError> {
        if let Some(cached) = dir.leaves[li].get() {
            return Ok(cached.as_slice());
        }
        let meta = &dir.root.leaves[li];
        let end = meta
            .leaf
            .off
            .checked_add(meta.leaf.len)
            .filter(|&e| e <= self.inner.leaves_range.len)
            .ok_or(EdgeError::Corrupt)?;
        let abs = self.inner.leaves_range.offset + meta.leaf.off;
        let _ = end;
        let stored = self.read_checked(abs, meta.leaf.len)?;
        let raw = decompress_bounded(self.inner.internal_codec, &stored, self.inner.leaf_bound)
            .map_err(|_| EdgeError::Corrupt)?;
        let ents = decode_csr_leaf(&raw, meta.leaf.n).map_err(|_| EdgeError::Corrupt)?;
        let mut locs = Vec::with_capacity(ents.len());
        let mut at = dir
            .root
            .data_off
            .checked_add(meta.first_data_off)
            .ok_or(EdgeError::Corrupt)?;
        let dir_end = dir
            .root
            .data_off
            .checked_add(dir.root.data_len)
            .ok_or(EdgeError::Corrupt)?;
        for ent in ents {
            let next = at.checked_add(ent.stored_len).ok_or(EdgeError::Corrupt)?;
            if next > dir_end {
                return Err(EdgeError::Corrupt);
            }
            locs.push(CsrPageLoc { ent, data_off: at });
            at = next;
        }
        Ok(dir.leaves[li].get_or_init(|| locs).as_slice())
    }

    /// Stream the `dense_id -> file_node_id` map one block (`<= 16_384` nodes) at a time.
    /// Returning `Ok(false)` from `f` stops early.
    pub fn for_each_node_block(
        &self,
        limits: QueryLimits,
        mut f: impl FnMut(u32, &[u32]) -> Result<bool, EdgeError>,
    ) -> Result<(), EdgeError> {
        guard::supports(&limits).map_err(EdgeError::Unsupported)?;
        guard::with_limits(limits, || self.walk_node_blocks(&mut f))?
    }

    fn walk_node_blocks<F>(&self, f: &mut F) -> Result<(), EdgeError>
    where
        F: FnMut(u32, &[u32]) -> Result<bool, EdgeError>,
    {
        if self.inner.n_nodes == 0 || self.inner.node_map_len == 0 {
            if self.inner.n_nodes == 0 {
                return Ok(());
            }
            return Err(EdgeError::Corrupt);
        }
        let map_abs = self.inner.data_range.offset + self.inner.node_map_off;
        // Stream `node_map` in 256 KiB read windows so even huge maps need tiny RAM.
        const WIN: u64 = 256 * 1024;
        let mut buf: Vec<u8> = Vec::new();
        let mut buf_pos = 0usize;
        let mut file_pos = 0u64;
        let mut dense_at = 0u32;
        let mut ids_buf: Vec<u32> = Vec::with_capacity(NODE_MAP_BLOCK_NODES);

        let refill = |buf: &mut Vec<u8>,
                      buf_pos: &mut usize,
                      file_pos: &mut u64,
                      need: usize|
         -> Result<(), EdgeError> {
            if *buf_pos > 0 {
                buf.drain(..*buf_pos);
                *buf_pos = 0;
            }
            while buf.len() < need && *file_pos < self.inner.node_map_len {
                let want =
                    (self.inner.node_map_len - *file_pos).min(WIN.max((need - buf.len()) as u64));
                let chunk = self.read_checked(map_abs + *file_pos, want)?;
                *file_pos += chunk.len() as u64;
                buf.extend_from_slice(&chunk);
            }
            if buf.len() < need {
                return Err(EdgeError::Corrupt);
            }
            Ok(())
        };

        while dense_at < self.inner.n_nodes {
            refill(&mut buf, &mut buf_pos, &mut file_pos, 4)?;
            let packed = u32::from_le_bytes([
                buf[buf_pos],
                buf[buf_pos + 1],
                buf[buf_pos + 2],
                buf[buf_pos + 3],
            ]);
            buf_pos += 4;
            let stored_len = (packed >> 1) as usize;
            let is_raw = (packed & 1) != 0;
            refill(&mut buf, &mut buf_pos, &mut file_pos, stored_len)?;
            let slice = &buf[buf_pos..buf_pos + stored_len];
            let decomp;
            let raw: &[u8] = if is_raw {
                slice
            } else {
                decomp = decompress_bounded(self.inner.block_codec, slice, self.inner.data_bound)
                    .map_err(|_| EdgeError::Corrupt)?;
                &decomp
            };
            buf_pos += stored_len;

            let mut c = Cur::new(raw);
            let count = c.u32v().map_err(|_| EdgeError::Corrupt)?;
            if count == 0 || dense_at.saturating_add(count) > self.inner.n_nodes {
                return Err(EdgeError::Corrupt);
            }
            ids_buf.clear();
            ids_buf.reserve(count as usize);
            let first = c.u32v().map_err(|_| EdgeError::Corrupt)?;
            ids_buf.push(first);
            let mut prev = first;
            for _ in 1..count {
                let d = c.u32v().map_err(|_| EdgeError::Corrupt)?;
                let next = prev
                    .checked_add(d)
                    .and_then(|x| x.checked_add(1))
                    .ok_or(EdgeError::Corrupt)?;
                ids_buf.push(next);
                prev = next;
            }
            if !c.done() {
                return Err(EdgeError::Corrupt);
            }
            guard::rows_held_r(ids_buf.len())?;
            if !f(dense_at, &ids_buf)? {
                return Ok(());
            }
            dense_at += count;
        }
        Ok(())
    }

    /// Decode the full `dense_id -> file_node_id` mapping vector (`n_nodes` entries).
    pub fn decode_nodes(&self, limits: QueryLimits) -> Result<Vec<u32>, EdgeError> {
        guard::supports(&limits).map_err(EdgeError::Unsupported)?;
        guard::with_limits(limits, || self.decode_nodes_in_scope())?
    }

    pub(crate) fn decode_nodes_in_scope(&self) -> Result<Vec<u32>, EdgeError> {
        let mut out = Vec::with_capacity(self.inner.n_nodes as usize);
        self.walk_node_blocks(&mut |_start, block| {
            out.extend_from_slice(block);
            guard::rows_held_r(out.len())?;
            Ok(true)
        })?;
        if out.len() != self.inner.n_nodes as usize {
            return Err(EdgeError::Corrupt);
        }
        Ok(out)
    }

    /// Stream every CSR vertex page in `direction` (`0..n_nodes`), holding **only
    /// one active ~64 KiB page in RAM** at a time.
    ///
    /// For each page `f(v_start..v_end, page_indptr, page_indices)` receives:
    /// * `v_start..v_end`: the dense vertex range covered by this page;
    /// * `page_indptr`: local row offsets (`len == (v_end - v_start) + 1`, `page_indptr[0] == 0`);
    /// * `page_indices`: dense neighbor IDs for `v_start..v_end`.
    pub fn for_each_page(
        &self,
        direction: Direction,
        limits: QueryLimits,
        f: impl FnMut(Range<u32>, &[u64], &[u32]) -> Result<(), EdgeError>,
    ) -> Result<(), EdgeError> {
        self.for_each_page_in(direction, 0..self.inner.n_nodes, limits, f)
    }

    /// Stream only the CSR vertex pages overlapping `vertices` (`v_lo..v_hi`),
    /// faulting only the touched `CSR_LEAVES` directory leaves and fetching only
    /// the touched `CSR_DATA` pages, using **only one active ~64 KiB page in RAM**.
    ///
    /// If `vertices` starts or ends mid-page, the yielded `(v_range, page_indptr, page_indices)`
    /// is clipped to `vertices` so `v_range` never exceeds `vertices`.
    pub fn for_each_page_in(
        &self,
        direction: Direction,
        vertices: Range<u32>,
        limits: QueryLimits,
        mut f: impl FnMut(Range<u32>, &[u64], &[u32]) -> Result<(), EdgeError>,
    ) -> Result<(), EdgeError> {
        let dir = self.dir(direction).ok_or(EdgeError::Unsupported(
            "this file's CSR section stores forward (out) pages only",
        ))?;
        guard::supports(&limits).map_err(EdgeError::Unsupported)?;
        guard::with_limits(limits, || {
            guard::poll_r()?;
            let lo = vertices.start.min(self.inner.n_nodes);
            let hi = vertices.end.min(self.inner.n_nodes);
            if lo >= hi || dir.root.leaves.is_empty() {
                return Ok(());
            }
            // Binary-search the first leaf whose `end_vertex > lo`.
            let first_li = dir.root.leaves.partition_point(|l| l.end_vertex <= lo);

            // Single reusable active page buffers (1 page in RAM across the entire walk).
            let mut page_indptr: Vec<u64> = Vec::new();
            let mut page_indices: Vec<u32> = Vec::new();
            let mut sub_indptr: Vec<u64> = Vec::new();
            let mut total_emitted = 0usize;

            for li in first_li..dir.root.leaves.len() {
                if dir.root.leaves[li].first_vertex >= hi {
                    break;
                }
                let locs = self.ensure_leaf(dir, li)?;
                let first_pi =
                    locs.partition_point(|p| p.ent.first_vertex + p.ent.vertex_count <= lo);
                for loc in &locs[first_pi..] {
                    let p_start = loc.ent.first_vertex;
                    let p_end = p_start + loc.ent.vertex_count;
                    if p_start >= hi {
                        break;
                    }
                    let abs_off = self.inner.data_range.offset + loc.data_off;
                    let stored = self.read_checked(abs_off, loc.ent.stored_len)?;
                    let decomp;
                    let raw: &[u8] = if loc.ent.is_raw {
                        &stored
                    } else {
                        decomp = decompress_bounded(
                            self.inner.block_codec,
                            &stored,
                            self.inner.data_bound,
                        )
                        .map_err(|_| EdgeError::Corrupt)?;
                        &decomp
                    };
                    decode_vertex_page_into(
                        raw,
                        loc.ent.vertex_count,
                        self.inner.n_nodes,
                        &mut page_indptr,
                        &mut page_indices,
                    )?;
                    drop(stored);

                    let v0 = p_start.max(lo);
                    let v1 = p_end.min(hi);
                    if v0 == p_start && v1 == p_end {
                        total_emitted = total_emitted.saturating_add(page_indices.len());
                        guard::rows_held_r(page_indices.len())?;
                        guard::result_rows(total_emitted)?;
                        f(v0..v1, &page_indptr, &page_indices)?;
                    } else {
                        let i0 = (v0 - p_start) as usize;
                        let i1 = (v1 - p_start) as usize;
                        let base_e = page_indptr[i0];
                        let end_e = page_indptr[i1];
                        sub_indptr.clear();
                        sub_indptr.reserve(i1 - i0 + 1);
                        for &off in &page_indptr[i0..=i1] {
                            sub_indptr.push(off - base_e);
                        }
                        let slice = &page_indices[base_e as usize..end_e as usize];
                        total_emitted = total_emitted.saturating_add(slice.len());
                        guard::rows_held_r(slice.len())?;
                        guard::result_rows(total_emitted)?;
                        f(v0..v1, &sub_indptr, slice)?;
                    }
                }
            }
            Ok(())
        })?
    }

    /// Convenience lookup returning the neighbors of a single dense vertex `v` (`0..n_nodes`),
    /// fetching only the single touched leaf and single touched ~64 KiB `CSR_DATA` page.
    pub fn neighbors(
        &self,
        direction: Direction,
        v: u32,
        limits: QueryLimits,
    ) -> Result<Vec<u32>, EdgeError> {
        if v >= self.inner.n_nodes {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        self.for_each_page_in(direction, v..v + 1, limits, |_r, _ptr, idx| {
            out.extend_from_slice(idx);
            Ok(())
        })?;
        Ok(out)
    }

    /// Stream-fill pre-allocated dense `(indptr, indices)` directly from `CSR_DATA`
    /// inside an active `guard::with_limits` scope, with zero intermediate edge vectors.
    pub(crate) fn fill_dense_in_scope<I: CsrScalar>(
        &self,
        direction: Direction,
    ) -> Result<DenseCsrBuffers<I>, EdgeError> {
        let dir = self.dir(direction).ok_or(EdgeError::Unsupported(
            "this file's CSR section stores forward (out) pages only",
        ))?;
        let n = self.inner.n_nodes as usize;
        let m = usize::try_from(self.inner.n_edges).map_err(|_| EdgeError::TooLarge)?;
        guard::rows_held_r(m)?;
        guard::result_rows(m)?;

        let nodes = self.decode_nodes_in_scope()?;
        let mut indptr = vec![0u64; n + 1];
        let mut indices = vec![I::default(); m];

        for li in 0..dir.root.leaves.len() {
            let locs = self.ensure_leaf(dir, li)?;
            let mut pi = 0usize;
            while pi < locs.len() {
                let start_off = locs[pi].data_off;
                let mut end_off = start_off + locs[pi].ent.stored_len;
                let mut pj = pi + 1;
                while pj < locs.len()
                    && locs[pj].data_off == end_off
                    && (end_off - start_off) < FILL_BATCH_BYTES
                {
                    end_off += locs[pj].ent.stored_len;
                    pj += 1;
                }
                let span = self.read_checked(
                    self.inner.data_range.offset + start_off,
                    end_off - start_off,
                )?;
                for loc in &locs[pi..pj] {
                    let lo = (loc.data_off - start_off) as usize;
                    let hi = lo + loc.ent.stored_len as usize;
                    let stored = span.get(lo..hi).ok_or(EdgeError::Corrupt)?;
                    let decomp;
                    let raw: &[u8] = if loc.ent.is_raw {
                        stored
                    } else {
                        decomp = decompress_bounded(
                            self.inner.block_codec,
                            stored,
                            self.inner.data_bound,
                        )
                        .map_err(|_| EdgeError::Corrupt)?;
                        &decomp
                    };
                    decode_page_direct_dense(
                        raw,
                        &loc.ent,
                        self.inner.n_nodes,
                        &mut indptr,
                        &mut indices,
                    )?;
                }
                pi = pj;
            }
        }
        indptr[n] = self.inner.n_edges;
        Ok((indptr, indices, nodes))
    }

    /// Stream-fill pre-allocated dictionary-space `(indptr, indices)` directly from
    /// `CSR_DATA` inside an active `guard::with_limits` scope.
    pub(crate) fn fill_dictionary_in_scope<I: CsrScalar>(
        &self,
        direction: Direction,
        dict_nodes: u32,
    ) -> Result<(Vec<u64>, Vec<I>), EdgeError> {
        let dir = self.dir(direction).ok_or(EdgeError::Unsupported(
            "this file's CSR section stores forward (out) pages only",
        ))?;
        let n = dict_nodes as usize;
        let m = usize::try_from(self.inner.n_edges).map_err(|_| EdgeError::TooLarge)?;
        guard::rows_held_r(m)?;
        guard::result_rows(m)?;

        let nodes = self.decode_nodes_in_scope()?;
        let mut indptr = vec![0u64; n + 1];
        let mut indices = vec![I::default(); m];

        for li in 0..dir.root.leaves.len() {
            let locs = self.ensure_leaf(dir, li)?;
            let mut pi = 0usize;
            while pi < locs.len() {
                let start_off = locs[pi].data_off;
                let mut end_off = start_off + locs[pi].ent.stored_len;
                let mut pj = pi + 1;
                while pj < locs.len()
                    && locs[pj].data_off == end_off
                    && (end_off - start_off) < FILL_BATCH_BYTES
                {
                    end_off += locs[pj].ent.stored_len;
                    pj += 1;
                }
                let span = self.read_checked(
                    self.inner.data_range.offset + start_off,
                    end_off - start_off,
                )?;
                for loc in &locs[pi..pj] {
                    let lo = (loc.data_off - start_off) as usize;
                    let hi = lo + loc.ent.stored_len as usize;
                    let stored = span.get(lo..hi).ok_or(EdgeError::Corrupt)?;
                    let decomp;
                    let raw: &[u8] = if loc.ent.is_raw {
                        stored
                    } else {
                        decomp = decompress_bounded(
                            self.inner.block_codec,
                            stored,
                            self.inner.data_bound,
                        )
                        .map_err(|_| EdgeError::Corrupt)?;
                        &decomp
                    };
                    decode_page_direct_dict(
                        raw,
                        &loc.ent,
                        &nodes,
                        dict_nodes,
                        &mut indptr,
                        &mut indices,
                    )?;
                }
                pi = pj;
            }
        }
        for i in 0..n {
            indptr[i + 1] += indptr[i];
        }
        if indptr[n] != self.inner.n_edges {
            return Err(EdgeError::Corrupt);
        }
        // `CSR_DATA` stores rows in dense-vertex order (`0..n_nodes`), and `nodes` is
        // strictly ascending (`nodes[0] < nodes[1] < ...`), so edge chunks placed at
        // `first_edge_offset` are already in ascending dictionary row order too!
        Ok((indptr, indices))
    }
}

/// Stream every CSR vertex page `(v_start..v_end, &page_indptr, &page_indices)` of
/// `rete`'s on-disk paged CSR section (`P_CSR`) using **only one active ~64 KiB
/// page in RAM**.
///
/// Fails with [`EdgeError::Unsupported`] when `rete` was not built with `--csr`
/// (or when `Direction::In` is asked on a forward-only CSR section).
pub fn for_each_csr_page(
    rete: &Rete,
    direction: Direction,
    limits: QueryLimits,
    f: impl FnMut(Range<u32>, &[u64], &[u32]) -> Result<(), EdgeError>,
) -> Result<(), EdgeError> {
    let pcsr = rete.paged_csr().ok_or(EdgeError::Unsupported(
        "this .rete file has no paged CSR section (rebuild with `rete build --csr`)",
    ))?;
    pcsr.for_each_page(direction, limits, f)
}
