//! Format generations `0x06` and `0x07` (SPEC.md §4): everything a reader needs to plan a
//! query sits at the **front** of the file — a 128-byte header, the root block,
//! the Dataset Card, the planner statistics and every leaf directory — and the
//! payload follows, clustered by section.
//!
//! ```text
//! 0          header (128 B)
//! 128        root block: section table + directory roots
//!            card region: card | build record | slack
//!            front sections: stats+schema, then the leaf directories
//! data_off   data sections: dictionary chunks, index tiles, quad tiles,
//!            label blocks, text postings, pyramid
//! file_len-8 footer "RETE" 06 00 00 00
//! ```
//!
//! `0x07` is `0x06` plus two things: the label index's root node lives in a
//! cold section of its own ([`kind::LABEL_ROOT`]) instead of in the root, and an
//! optional card annex ([`kind::CARD_ANNEX`]) holds card fields too big for the
//! hot card. The two generations share this module: [`Header06::version`] says
//! which one a file is, readers read both, writers write [`VERSION`].
//!
//! Payload blocks (dictionary chunks, index tiles, quad tiles, label blocks,
//! postings) are byte-identical to `0x05`; only their framing and their
//! directories move. [`parts`] lifts a `0x05` file into [`parts::Parts`],
//! [`write`](mod@write) assembles a `0x06` file from them, [`open`] reads one.

pub mod annex;
pub mod cluster;
pub mod derived;
pub mod dictcheck;
pub(crate) mod neworders;
pub mod open;
pub mod parts;
pub mod shape;
pub use cluster::check_clusters;
pub use dictcheck::check_dictionary;
pub use neworders::check_orders;
pub use shape::check_shapes;
pub mod write;

#[cfg(test)]
mod cluster_tests;
#[cfg(test)]
mod roundtrip;
#[cfg(test)]
mod shape_tests;

use crate::file::FileError;
use crate::varint::{read_uvarint, write_uvarint};

/// Format `0x09`: `0x08` plus the columnar shape-order subject section
/// ([`kind::SHAPE_LEAVES`], [`kind::SHAPE_DATA`], [`tag::SHAPES`],
/// [`P_SHAPES`]) and optional Group 4 triple-term dictionary
/// chunk elision (`clen = 0` reconstructed from [`kind::TRIPLE_TERMS_DATA`]).
/// Written only when `--subject-layout shape` or `--elide-triple-term-strings`
/// is requested.
pub const VERSION_09: u8 = 0x09;
/// The format byte writers stamp by default (the current generation).
pub const VERSION: u8 = 0x08;
/// The generation with the card annex, the label root section, the four quad
/// orders and class clustering: dictionary terms in byte order.
pub const VERSION_07: u8 = 0x07;
/// The first generation of this layout (no annex, label root in the root
/// block).
pub const VERSION_06: u8 = 0x06;

/// Does this module read format byte `v`?
pub fn reads(v: u8) -> bool {
    (VERSION_06..=VERSION_09).contains(&v)
}

/// Does generation `v` have what `0x07` added (label root, card annex, the
/// graph-last quad orders, clustering)? `0x08` keeps all of it.
pub fn has_v07(v: u8) -> bool {
    v >= VERSION_07
}

/// The term order of dictionary sections in generation `v` (SPEC.md §5):
/// byte order up to `0x07`, the SPARQL order from `0x08`.
pub fn term_order(v: u8) -> crate::term_order::TermOrder {
    if v >= VERSION {
        crate::term_order::TermOrder::Sparql
    } else {
        crate::term_order::TermOrder::Bytewise
    }
}
/// Fixed header length.
pub const HEADER_LEN: usize = 128;
/// What a reader fetches first: header, root, card, statistics and, on a small
/// file, every leaf directory (SPEC.md §9).
pub const FIRST_READ: u64 = 128 * 1024;
/// The 8-byte footer of the current generation: the generation, then `RETE`
/// — so every reader that confirms a length by the file's last four bytes
/// finds the magic there.
pub const FOOTER: [u8; 8] = *b"\x08\x00\x00\x00RETE";

/// The footer of generation `version`.
pub fn footer(version: u8) -> [u8; 8] {
    let mut f = FOOTER;
    f[0] = version;
    f
}

/// Largest card annex a reader decompresses.
pub const ANNEX_MAX: u64 = 64 << 20;
/// The writer's root budget: leaves may grow (to [`LEAF_MAX`]) to bring the
/// stored root under it, when growing them can.
pub const ROOT_BUDGET: usize = 40 * 1024;
/// Starting (uncompressed) size of a leaf block.
pub const LEAF_START: usize = 16 * 1024;
/// Largest leaf the writer grows to for the root budget (uncompressed).
pub const LEAF_MAX: usize = 64 * 1024;
/// The most the leaf lists may add to a root; past it leaves grow beyond
/// [`LEAF_MAX`].
pub const LIST_CAP: usize = 256 * 1024;
/// Slack added to the card region beyond twice the card + record.
pub const CARD_SLACK_MIN: u32 = 8 * 1024;

/// Header flag: the file has named graphs (in the quad index).
pub const F_NAMED: u8 = 0b0001;
/// Header flag: some terms are RDF-star quoted triples.
pub const F_QUOTED: u8 = 0b0010;
/// Header flag: the text index also covers the named graphs' literals.
pub const F_TEXT_NAMED: u8 = 0b0100;
/// Header flag: quad tiles are clustered graph-major (all orders of a block of
/// graphs adjacent) rather than order-major.
pub const F_QUAD_GRAPH_MAJOR: u8 = 0b1000;
/// Header flag (`0x07`): the subject-leading permutations (SPO, SOP) are
/// clustered by class: their tiles are in `(cluster, s, p, o)` order, listed
/// by the cluster root ([`tag::CLUSTER`]).
pub const F_CLUSTERED: u8 = 0b1_0000;
/// Header flag (`0x08`): the subject-only dictionary section has chunks with no
/// stored body, derived from the index ([`crate::derived`], [`tag::DERIVED`]).
/// A reader that does not know the flag refuses the file by name.
pub const F_DERIVED: u8 = 0b10_0000;
/// Header flag (`0x08`): the file has a blob section
/// ([`kind::BLOB_DATA`]) and reference terms point into it ([`crate::blob`]).
/// A reader that does not know the flag refuses the file by name, rather than
/// answer with the reference terms.
pub const F_BLOBS: u8 = 0b100_0000;
/// Header flag (`0x08`): the root has a features unit ([`tag::FEATURES`]) naming
/// what a reader must know to read the file ([`KNOWN_FEATURES`]). A reader
/// refuses a file that lists a name it does not know, and says which. A reader
/// that does not know the flag refuses the file by name too.
pub const F_FEATURES: u8 = 0b1000_0000;
/// Every header flag this build knows.
pub const F_KNOWN: u8 = F_NAMED
    | F_QUOTED
    | F_TEXT_NAMED
    | F_QUAD_GRAPH_MAJOR
    | F_CLUSTERED
    | F_DERIVED
    | F_BLOBS
    | F_FEATURES;
/// The feature names this build can read ([`F_FEATURES`]).
pub const KNOWN_FEATURES: [&str; 2] = [crate::seal::FEATURE, crate::seal::FEATURE_LITERALS];
/// The most names a features root may list.
pub const MAX_FEATURES: usize = 64;

/// The features root payload: each name length-prefixed.
pub fn encode_features(names: &[&str]) -> Vec<u8> {
    let mut o = Vec::new();
    for n in names {
        put_lp(&mut o, n.as_bytes());
    }
    o
}
/// `ClusterOrder::si` of the quad index's SPOG (its quad slot).
pub const QUAD_SPOG: usize = crate::quad7::FIRST_LAST_SLOT;
/// The most classes a clustered permutation has a run for (the rest are run 0).
pub const MAX_CLUSTERS: usize = 32;

/// Presence bit: a text index.
pub const P_TEXT: u16 = 1;
/// Presence bit: the text index leaves some predicates out (kind 11 in 0x05).
pub const P_TEXT_PARTIAL: u16 = 2;
/// Presence bit: a label index.
pub const P_LABELS: u16 = 4;
/// Presence bit: a stats + schema section.
pub const P_SCHEMA: u16 = 8;
/// Presence bit: the community pyramid.
pub const P_PYRAMID: u16 = 16;
/// Presence bit: the quad index.
pub const P_QUAD: u16 = 32;
/// Presence bit: a postings text index ([`crate::text_index2`], kind 12 in `0x05`).
/// An older reader does not look at it and sees no text index.
pub const P_TEXT2: u16 = 64;
/// Presence bit (`0x08`, `--typed-values`): typed physical literal pages and
/// per-predicate value zone maps ([`crate::typed_values`]). An older `0x08`
/// reader safely ignores `VALUES_LEAVES` and `VALUES_DATA` while `rete verify`
/// checks their BLAKE3 digests.
pub const P_VALUES: u16 = 1 << 7;
/// Presence bit: a spatial WKB + Hilbert R-tree index (`0x08`).
pub const P_SPATIAL: u16 = 1 << 8;
/// Presence bit: a quantized IVF vector ANN index (`0x08`).
pub const P_VECTORS: u16 = 1 << 9;
/// Presence bit: the paged CSR adjacency section ([`crate::csr_section`], `0x08`).
pub const P_CSR: u16 = 1 << 10;
/// Presence bit: structured `(s_node, p_id, o_node)` triple-terms section
/// ([`kind::TRIPLE_TERMS_DATA`], [`tag::TRIPLE_TERMS`]).
pub const P_TRIPLE_TERMS: u16 = 1 << 11;
/// Presence bit (`0x09`): the shape-order subject section ([`tag::SHAPES`]).
pub const P_SHAPES: u16 = 1 << 12;

/// Section kinds of the root's section table.
#[allow(missing_docs)]
pub mod kind {
    pub const SCHEMA: u8 = 1;
    pub const DICT_LEAVES: u8 = 2;
    pub const INDEX_LEAVES: u8 = 3;
    pub const QUAD_LEAVES: u8 = 4;
    pub const LABEL_LEAVES: u8 = 5;
    pub const TEXT_LEAVES: u8 = 6;
    pub const DICT_DATA: u8 = 16;
    pub const INDEX_DATA: u8 = 17;
    pub const QUAD_DATA: u8 = 18;
    pub const LABEL_DATA: u8 = 19;
    pub const TEXT_DATA: u8 = 20;
    pub const PYRAMID: u8 = 21;
    /// `0x07`: the label index's root node (front, after the other leaves).
    pub const LABEL_ROOT: u8 = 7;
    /// `0x08`: the token-table leaves of the postings text index (front).
    pub const TEXT2_LEAVES: u8 = 8;
    /// `0x08` (`P_VALUES`): value-page and value-zone-map leaves (front).
    pub const VALUES_LEAVES: u8 = 10;
    /// `0x08`: the tile-envelope leaves of the spatial R-tree index (front).
    pub const SPATIAL_LEAVES: u8 = 11;
    /// `0x08`: the coarse-centroid + partition directory of the vector ANN index (front).
    pub const VECTOR_LEAVES: u8 = 12;
    /// `0x08`: the postings blob of the postings text index.
    pub const TEXT2_DATA: u8 = 23;
    /// `0x07`: card fields too big for the hot card (the last data section).
    pub const CARD_ANNEX: u8 = 22;
    /// `0x08` (feature `seal-v1`): the seal section, one JSON object listing
    /// the key slots ([`crate::seal`]).
    pub const SEAL: u8 = 9;
    /// `0x08` (header flag `F_BLOBS`): the bytes of stored files
    /// ([`crate::blob`]), raw.
    pub const BLOB_DATA: u8 = 24;
    /// `0x08` (`P_VALUES`): typed physical literal pages and value-sorted tiles.
    pub const VALUES_DATA: u8 = 25;
    /// `0x08`: the Hilbert-clustered WKB geometry tiles of the spatial index.
    pub const SPATIAL_DATA: u8 = 26;
    /// `0x08`: the quantized IVF partition blobs of the vector ANN index.
    pub const VECTOR_DATA: u8 = 27;
    /// `0x08` (presence `P_CSR`): leaf directory of the paged CSR adjacency section (front).
    pub const CSR_LEAVES: u8 = 13;
    /// `0x08` (presence `P_CSR`): node-map blocks and compressed vertex pages of the paged CSR section.
    pub const CSR_DATA: u8 = 28;
    /// Structured `(SubjectId, PredicateId, ObjectId)` triple-term section.
    pub const TRIPLE_TERMS_DATA: u8 = 29;
    /// `0x09`: the shape order's table and directories (front).
    pub const SHAPE_LEAVES: u8 = 14;
    /// `0x09`: the shape order's map blocks, column frames and escape tiles
    /// (before the card annex).
    pub const SHAPE_DATA: u8 = 30;
    /// `0x08` (feature `seal-literals-v1`): the blind index of sealed literals,
    /// raw ([`crate::seal::SealIndex`]), right after the files it points at.
    pub const SEAL_INDEX: u8 = 31;

    /// Every kind, in file order (front kinds, then data kinds).
    pub const ORDER: [u8; 30] = [
        SCHEMA,
        DICT_LEAVES,
        INDEX_LEAVES,
        QUAD_LEAVES,
        LABEL_LEAVES,
        TEXT_LEAVES,
        TEXT2_LEAVES,
        VALUES_LEAVES,
        SPATIAL_LEAVES,
        VECTOR_LEAVES,
        CSR_LEAVES,
        SHAPE_LEAVES,
        LABEL_ROOT,
        SEAL,
        DICT_DATA,
        INDEX_DATA,
        QUAD_DATA,
        LABEL_DATA,
        TEXT_DATA,
        TEXT2_DATA,
        PYRAMID,
        BLOB_DATA,
        SEAL_INDEX,
        VALUES_DATA,
        SPATIAL_DATA,
        VECTOR_DATA,
        CSR_DATA,
        TRIPLE_TERMS_DATA,
        SHAPE_DATA,
        CARD_ANNEX,
    ];

    /// Kinds only a `0x07` file has.
    pub fn is_v07_only(k: u8) -> bool {
        k == LABEL_ROOT || k == CARD_ANNEX
    }

    /// Kinds only a `0x09` file has.
    pub fn is_v09_only(k: u8) -> bool {
        k == SHAPE_LEAVES || k == SHAPE_DATA
    }

    /// A short name, for `verify --section` and `info`.
    pub fn name(k: u8) -> &'static str {
        match k {
            SCHEMA => "schema",
            DICT_LEAVES => "dict-leaves",
            INDEX_LEAVES => "index-leaves",
            QUAD_LEAVES => "quad-leaves",
            LABEL_LEAVES => "label-leaves",
            TEXT_LEAVES => "text-leaves",
            DICT_DATA => "dict",
            INDEX_DATA => "index",
            QUAD_DATA => "quad",
            LABEL_DATA => "labels",
            TEXT_DATA => "text",
            TEXT2_LEAVES => "text2-leaves",
            TEXT2_DATA => "text2",
            PYRAMID => "pyramid",
            LABEL_ROOT => "label-root",
            CARD_ANNEX => "card-annex",
            BLOB_DATA => "blob",
            SEAL_INDEX => "seal-index",
            SEAL => "seal",
            VALUES_LEAVES => "values-leaves",
            VALUES_DATA => "values",
            SPATIAL_LEAVES => "spatial-leaves",
            SPATIAL_DATA => "spatial",
            VECTOR_LEAVES => "vector-leaves",
            VECTOR_DATA => "vector",
            CSR_LEAVES => "csr-leaves",
            CSR_DATA => "csr",
            TRIPLE_TERMS_DATA => "triple-terms",
            SHAPE_LEAVES => "shape-leaves",
            SHAPE_DATA => "shape",
            _ => "unknown",
        }
    }

    /// Front sections live before the data region.
    pub fn is_front(k: u8) -> bool {
        k < DICT_DATA
    }
}

/// Unit-root tags inside the root block.
#[allow(missing_docs)]
pub mod tag {
    pub const DICT: u8 = 1;
    pub const INDEX: u8 = 2;
    pub const QUAD: u8 = 3;
    pub const LABELS: u8 = 4;
    pub const TEXT: u8 = 5;
    /// The postings text index (`0x08`).
    pub const TEXT2: u8 = 8;
    /// `0x07`: the class clusters of the subject-leading permutations.
    pub const CLUSTER: u8 = 6;
    /// `0x08`: the derived IRI families of the subject-only dictionary section.
    pub const DERIVED: u8 = 7;
    /// `0x08` ([`super::F_FEATURES`]): the features a reader must know.
    pub const FEATURES: u8 = 9;
    /// `0x08` (`P_VALUES`): datatype table and typed literal / value zone-map root.
    pub const VALUES: u8 = 10;
    /// `0x08`: the spatial WKB + Hilbert R-tree unit root.
    pub const SPATIAL: u8 = 11;
    /// `0x08`: the quantized IVF vector ANN unit root.
    pub const VECTORS: u8 = 12;
    /// `0x08`: the paged CSR adjacency section ([`crate::csr_section`]).
    pub const CSR: u8 = 13;
    /// Structured `(SubjectId, PredicateId, ObjectId)` triple-terms directory root.
    pub const TRIPLE_TERMS: u8 = 14;
    /// `0x09`: the shape-order subject section (`super::shape`).
    pub const SHAPES: u8 = 15;
}

/// The parsed 128-byte header.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
#[allow(missing_docs)]
pub struct Header06 {
    /// The format byte: [`VERSION_06`] or [`VERSION`].
    pub version: u8,
    pub flags: u8,
    pub content_hash: [u8; 16],
    pub file_len: u64,
    pub root_len: u32,
    pub card_region_len: u32,
    pub data_offset: u64,
    pub quad_count: u64,
    pub term_count: u64,
    pub graph_count: u64,
    pub perm_mask: u8,
    pub dict_codec: u8,
    pub block_codec: u8,
    pub internal_codec: u8,
    pub pyramid_levels: u16,
    /// Per-position term-id widths, 2 bits each (subjects, objects, predicates,
    /// graphs from the low bits): 0 = u32, 1 = u64 (refused by this reader).
    pub id_widths: u8,
    pub presence: u16,
    pub card_off: u32,
    pub card_len: u32,
    pub card_digest: [u8; 16],
    pub build_off: u32,
    pub build_len: u32,
    pub root_digest: [u8; 16],
}

impl Header06 {
    /// Serialize the fixed 128 bytes.
    pub fn to_bytes(&self) -> [u8; HEADER_LEN] {
        let mut b = [0u8; HEADER_LEN];
        b[0..4].copy_from_slice(&crate::header::MAGIC);
        b[4] = self.version;
        b[5] = self.flags;
        b[6..8].copy_from_slice(&(HEADER_LEN as u16).to_le_bytes());
        b[8..24].copy_from_slice(&self.content_hash);
        b[24..32].copy_from_slice(&self.file_len.to_le_bytes());
        b[32..36].copy_from_slice(&self.root_len.to_le_bytes());
        b[36..40].copy_from_slice(&self.card_region_len.to_le_bytes());
        b[40..48].copy_from_slice(&self.data_offset.to_le_bytes());
        b[48..56].copy_from_slice(&self.quad_count.to_le_bytes());
        b[56..64].copy_from_slice(&self.term_count.to_le_bytes());
        b[64..72].copy_from_slice(&self.graph_count.to_le_bytes());
        b[72] = self.perm_mask;
        b[73] = self.dict_codec;
        b[74] = self.block_codec;
        b[75] = self.internal_codec;
        b[76] = self.pyramid_levels as u8;
        b[77] = self.id_widths;
        b[78..80].copy_from_slice(&self.presence.to_le_bytes());
        b[80..84].copy_from_slice(&self.card_off.to_le_bytes());
        b[84..88].copy_from_slice(&self.card_len.to_le_bytes());
        b[88..104].copy_from_slice(&self.card_digest);
        b[104..108].copy_from_slice(&self.build_off.to_le_bytes());
        b[108..112].copy_from_slice(&self.build_len.to_le_bytes());
        b[112..128].copy_from_slice(&self.root_digest);
        b
    }

    /// Parse and bounds-check the fixed 128 bytes. Every field is untrusted.
    pub fn from_bytes(b: &[u8]) -> Result<Self, FileError> {
        if b.len() < HEADER_LEN {
            return Err(FileError::Container("0x06 header truncated"));
        }
        if b[0..4] != crate::header::MAGIC || !reads(b[4]) {
            return Err(FileError::Container("not a 0x06 or 0x07 file"));
        }
        if u16::from_le_bytes([b[6], b[7]]) as usize != HEADER_LEN {
            return Err(FileError::Container("0x06 header length is not 128"));
        }
        // Every bit of the flags byte is known now, so no flag can be unknown here.
        // What a later writer needs that no bit names goes in the features root
        // ([`F_FEATURES`]), which a reader checks name by name
        // ([`Root06::check_features`]). A reader before bit 7 existed (0.8.1) refused
        // this byte by the check that stood here.
        const _: () = assert!(F_KNOWN == 0xFF);
        if b[5] & F_DERIVED != 0 && b[4] < VERSION {
            return Err(FileError::Container(
                "derived IRIs are a format 0x08 feature, this header says an older format",
            ));
        }
        if b[5] & F_FEATURES != 0 && b[4] < VERSION {
            return Err(FileError::Container(
                "the features flag is a format 0x08 feature, this header says an older format",
            ));
        }
        let u32_at = |o: usize| u32::from_le_bytes(b[o..o + 4].try_into().unwrap());
        let u64_at = |o: usize| u64::from_le_bytes(b[o..o + 8].try_into().unwrap());
        let h16 = |o: usize| {
            let mut x = [0u8; 16];
            x.copy_from_slice(&b[o..o + 16]);
            x
        };
        let h = Header06 {
            version: b[4],
            flags: b[5],
            content_hash: h16(8),
            file_len: u64_at(24),
            root_len: u32_at(32),
            card_region_len: u32_at(36),
            data_offset: u64_at(40),
            quad_count: u64_at(48),
            term_count: u64_at(56),
            graph_count: u64_at(64),
            perm_mask: b[72],
            dict_codec: b[73],
            block_codec: b[74],
            internal_codec: b[75],
            pyramid_levels: b[76] as u16,
            id_widths: b[77],
            presence: u16::from_le_bytes([b[78], b[79]]),
            card_off: u32_at(80),
            card_len: u32_at(84),
            card_digest: h16(88),
            build_off: u32_at(104),
            build_len: u32_at(108),
            root_digest: h16(112),
        };
        // Structural bounds: the front must fit in the file, the card and the
        // record in their region.
        let front_min = (HEADER_LEN as u64)
            .checked_add(h.root_len as u64)
            .and_then(|x| x.checked_add(h.card_region_len as u64))
            .ok_or(FileError::Container("0x06 front overflows"))?;
        if front_min > h.data_offset || h.data_offset > h.file_len {
            return Err(FileError::Container("0x06 front overruns the data region"));
        }
        let card_end = h.card_off as u64 + h.card_len as u64;
        let build_end = h.build_off as u64 + h.build_len as u64;
        if card_end > h.card_region_len as u64 || build_end > h.card_region_len as u64 {
            return Err(FileError::Container("0x06 card region overrun"));
        }
        if h.presence & P_SHAPES != 0 && h.version < VERSION_09 {
            return Err(FileError::Container(
                "the shape order is a format 0x09 feature, this header says an older format",
            ));
        }
        let shapes_09 = h.version >= VERSION_09 && (h.presence & P_SHAPES) != 0;
        crate::index::PermSet::from_bits_with_shapes(h.perm_mask, shapes_09)
            .map_err(|_| FileError::Container("0x06 permutation mask invalid"))?;
        check_id_widths_byte(h.id_widths)?;
        Ok(h)
    }

    /// Absolute offset of the root block.
    pub fn root_offset(&self) -> u64 {
        HEADER_LEN as u64
    }
    /// Absolute offset of the card region.
    pub fn card_region_offset(&self) -> u64 {
        HEADER_LEN as u64 + self.root_len as u64
    }
    /// Absolute offset where the front sections start (after the card region).
    pub fn front_base(&self) -> u64 {
        self.card_region_offset() + self.card_region_len as u64
    }
    /// The stored card's absolute range (`len == 0`: no card).
    pub fn card_range(&self) -> crate::file::ByteRange {
        crate::file::ByteRange {
            offset: self.card_region_offset() + self.card_off as u64,
            len: self.card_len as u64,
        }
    }
    /// The build record's absolute range (`len == 0`: none).
    pub fn build_range(&self) -> crate::file::ByteRange {
        crate::file::ByteRange {
            offset: self.card_region_offset() + self.build_off as u64,
            len: self.build_len as u64,
        }
    }
    /// The permutations the file carries.
    pub fn perms(&self) -> crate::index::PermSet {
        let shapes_09 = self.version >= VERSION_09 && (self.presence & P_SHAPES) != 0;
        crate::index::PermSet::from_bits_with_shapes(self.perm_mask, shapes_09)
            .unwrap_or(crate::index::PermSet::ALL)
    }
    /// Does the file carry this presence bit?
    pub fn has(&self, bit: u16) -> bool {
        self.presence & bit != 0
    }
}

/// The first 16 bytes of a BLAKE3 digest.
pub fn digest16(bytes: &[u8]) -> [u8; 16] {
    let mut out = [0u8; 16];
    out.copy_from_slice(&blake3::hash(bytes).as_bytes()[..16]);
    out
}

/// Term-id position names, in the order of the 2-bit fields of header byte 77.
const ID_POSITIONS: [&str; 4] = ["subjects", "objects", "predicates", "graphs"];

/// Are all four 2-bit slots in header byte `77` (`id_widths`) valid (`0` = `u32`, `1` = `u64`)?
/// Values `2` and `3` in any slot have the high bit of that 2-bit pair set and are corrupt.
pub const fn id_widths_valid(w: u8) -> bool {
    (w & 0b1010_1010) == 0
}

/// Does role `role` (`0 = subjects, 1 = objects, 2 = predicates, 3 = graphs`) use `u64` IDs?
pub const fn role_is_u64(w: u8, role: usize) -> bool {
    ((w >> (2 * role)) & 3) == 1
}

/// Validate header byte 77 (`id_widths`): slots `0` (`u32`) and `1` (`u64`) are
/// valid; reserved values `2` and `3` in any slot are rejected as corrupt.
fn check_id_widths_byte(w: u8) -> Result<(), FileError> {
    if !id_widths_valid(w) {
        return Err(FileError::Container("corrupt term-id widths"));
    }
    Ok(())
}

/// Compute header byte 77 (`id_widths`) from the maximum 1-based ID of each role
/// (`[subjects, objects, predicates, graphs]`, SPEC §4.1): `0` (`u32`) when
/// `max_id <= u32::MAX`, `1` (`u64`) when `max_id > u32::MAX`.
pub fn id_widths_for(max_ids: [u64; 4]) -> Result<u8, FileError> {
    let mut w = 0u8;
    for (i, &m) in max_ids.iter().enumerate() {
        if m > u32::MAX as u64 {
            w |= 1u8 << (2 * i);
        }
    }
    Ok(w)
}

/// Names of the four id positions, in field order, for display.
pub fn id_position_names() -> [&'static str; 4] {
    ID_POSITIONS
}

/// The content hash of a header whose card and root digests are set (SPEC.md
/// §5): the logical header fields, the card and the root, never an offset and
/// never the build record.
pub fn content_hash(h: &Header06) -> [u8; 16] {
    let b = h.to_bytes();
    let mut x = blake3::Hasher::new();
    x.update(match h.version {
        VERSION_06 => b"rete/0x06",
        VERSION_07 => b"rete/0x07",
        VERSION_09 => b"rete/0x09",
        _ => b"rete/0x08",
    });
    x.update(&b[4..8]);
    x.update(&b[48..80]);
    x.update(&h.card_len.to_le_bytes());
    x.update(&h.card_digest);
    x.update(&h.root_len.to_le_bytes());
    x.update(&h.root_digest);
    let mut out = [0u8; 16];
    out.copy_from_slice(&x.finalize().as_bytes()[..16]);
    out
}

/// One entry of the root's section table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Sec06 {
    /// [`kind`].
    pub kind: u8,
    /// The largest decompressed block of the section (a dictionary chunk, a
    /// tile, a leaf, …), as the writer measured it; `0` = not recorded, read
    /// under [`BLOCK_CEILING`]. Readers refuse to decode past it.
    pub max_block: u32,
    /// Offset relative to its region base (the front base, or `data_offset`).
    pub offset: u64,
    /// Stored length.
    pub len: u64,
    /// `BLAKE3(stored bytes)[..16]`.
    pub digest: [u8; 16],
}

/// Size of one section-table entry.
pub const SEC_ENTRY_LEN: usize = 38;

/// The decompression bound of a section whose largest block is not recorded
/// (label blocks and nodes; the writer cuts them at 16 KiB).
pub const BLOCK_CEILING: u64 = 4 << 20;
/// The bound on the root's unit roots, decompressed (Meta's are ~100 KiB).
pub const UNIT_MAX: u64 = 16 << 20;
/// The bound on the Dataset Card, decompressed.
pub const CARD_MAX: u64 = 64 << 20;

impl Sec06 {
    /// The absolute byte range of this section in a file with header `h`;
    /// an error when its offset or end overflows (a hostile root).
    pub fn abs(&self, h: &Header06) -> Result<crate::file::ByteRange, crate::file::FileError> {
        let base = if kind::is_front(self.kind) {
            h.front_base()
        } else {
            h.data_offset
        };
        let overflow = || crate::file::FileError::Container("0x06 section overflows");
        let offset = base.checked_add(self.offset).ok_or_else(overflow)?;
        offset.checked_add(self.len).ok_or_else(overflow)?;
        Ok(crate::file::ByteRange {
            offset,
            len: self.len,
        })
    }
}

/// The decoded root block.
#[derive(Debug, Clone, Default)]
pub struct Root06 {
    /// The section table, in file order.
    pub sections: Vec<Sec06>,
    /// The unit roots, decompressed: `(tag, payload)`.
    pub units: Vec<(u8, Vec<u8>)>,
}

impl Root06 {
    /// The feature names the root lists, in file order (empty without the unit).
    pub fn features(&self) -> Result<Vec<String>, FileError> {
        let Some(unit) = self.unit(tag::FEATURES) else {
            return Ok(Vec::new());
        };
        let mut c = Cur::new(unit);
        let mut out = Vec::new();
        while !c.done() {
            if out.len() >= MAX_FEATURES {
                return Err(FileError::Container(
                    "0x08 features root lists too many names",
                ));
            }
            let name = std::str::from_utf8(c.lp()?)
                .map_err(|_| FileError::Container("0x08 features root: a name is not UTF-8"))?;
            out.push(name.to_string());
        }
        Ok(out)
    }

    /// Check the root against the header flag ([`F_FEATURES`]): the unit is
    /// there when the flag is, and every name in it is one this build knows.
    /// An unknown name is refused by name.
    pub fn check_features(&self, flags: u8) -> Result<(), FileError> {
        let names = self.features()?;
        if flags & F_FEATURES == 0 {
            if self.unit(tag::FEATURES).is_some()
                || self.section(kind::SEAL).is_some()
                || self.section(kind::SEAL_INDEX).is_some()
            {
                return Err(FileError::Container(
                    "0x08 features root without the features header flag",
                ));
            }
            return Ok(());
        }
        if self.unit(tag::FEATURES).is_none() {
            return Err(FileError::Container(
                "0x08 features flag without a features root",
            ));
        }
        if let Some(n) = names.iter().find(|n| !KNOWN_FEATURES.contains(&n.as_str())) {
            return Err(FileError::Feature(n.clone()));
        }
        if names.iter().any(|n| n == crate::seal::FEATURE) != self.section(kind::SEAL).is_some() {
            return Err(FileError::Container(
                "0x08 seal-v1 feature and seal section disagree",
            ));
        }
        if names.iter().any(|n| n == crate::seal::FEATURE_LITERALS)
            != self.section(kind::SEAL_INDEX).is_some()
        {
            return Err(FileError::Container(
                "0x08 seal-literals-v1 feature and seal index disagree",
            ));
        }
        Ok(())
    }

    /// The section of `kind`, if present.
    pub fn section(&self, k: u8) -> Option<&Sec06> {
        self.sections.iter().find(|s| s.kind == k)
    }

    /// The unit root payload with `tag`, if present.
    pub fn unit(&self, t: u8) -> Option<&[u8]> {
        self.units
            .iter()
            .find(|(x, _)| *x == t)
            .map(|(_, p)| p.as_slice())
    }

    /// Serialize: the fixed section table, then the compressed unit roots.
    pub fn encode(&self, codec: u8) -> Vec<u8> {
        let mut units = Vec::new();
        for (t, p) in &self.units {
            units.push(*t);
            write_uvarint(&mut units, p.len() as u64);
            units.extend_from_slice(p);
        }
        let stored = crate::file::compress(codec, &units);
        let mut out =
            Vec::with_capacity(2 + SEC_ENTRY_LEN * self.sections.len() + 4 + stored.len());
        out.push(1u8);
        out.push(self.sections.len() as u8);
        for s in &self.sections {
            out.push(s.kind);
            out.push(0);
            out.extend_from_slice(&s.max_block.to_le_bytes());
            out.extend_from_slice(&s.offset.to_le_bytes());
            out.extend_from_slice(&s.len.to_le_bytes());
            out.extend_from_slice(&s.digest);
        }
        out.extend_from_slice(&(stored.len() as u32).to_le_bytes());
        out.extend_from_slice(&stored);
        out
    }

    /// Parse a stored root block. Every count and length is untrusted.
    pub fn decode(bytes: &[u8], codec: u8) -> Result<Self, FileError> {
        let bad = |w| FileError::Container(w);
        if bytes.len() < 2 || bytes[0] != 1 {
            return Err(bad("0x06 root block: unknown version"));
        }
        let n = bytes[1] as usize;
        let table_end = 2 + n * SEC_ENTRY_LEN;
        if bytes.len() < table_end + 4 {
            return Err(bad("0x06 root block truncated"));
        }
        let mut sections = Vec::with_capacity(n);
        for i in 0..n {
            let e = &bytes[2 + i * SEC_ENTRY_LEN..2 + (i + 1) * SEC_ENTRY_LEN];
            let mut digest = [0u8; 16];
            digest.copy_from_slice(&e[22..38]);
            sections.push(Sec06 {
                kind: e[0],
                max_block: u32::from_le_bytes(e[2..6].try_into().unwrap()),
                offset: u64::from_le_bytes(e[6..14].try_into().unwrap()),
                len: u64::from_le_bytes(e[14..22].try_into().unwrap()),
                digest,
            });
        }
        let ulen = u32::from_le_bytes(bytes[table_end..table_end + 4].try_into().unwrap()) as usize;
        let stored = bytes
            .get(table_end + 4..table_end + 4 + ulen)
            .ok_or(bad("0x06 root units overrun"))?;
        let units_raw = crate::file::decompress_bounded(codec, stored, UNIT_MAX)?;
        let mut units = Vec::new();
        let mut c = Cur::new(&units_raw);
        while !c.done() {
            let t = c.u8()?;
            let l = c.len()?;
            units.push((t, c.bytes(l)?.to_vec()));
        }
        Ok(Root06 { sections, units })
    }
}

/// A bounds-checked cursor over untrusted bytes.
pub struct Cur<'a> {
    b: &'a [u8],
    /// Current position.
    pub pos: usize,
}

// `len` reads a length varint; it is not the cursor's own length.
#[allow(clippy::len_without_is_empty)]
impl<'a> Cur<'a> {
    /// A cursor at the start of `b`.
    pub fn new(b: &'a [u8]) -> Self {
        Cur { b, pos: 0 }
    }
    /// At the end?
    pub fn done(&self) -> bool {
        self.pos >= self.b.len()
    }
    /// Unread bytes left in the cursor.
    pub fn remaining(&self) -> usize {
        self.b.len().saturating_sub(self.pos)
    }
    /// One varint.
    pub fn uv(&mut self) -> Result<u64, FileError> {
        let (v, n) = read_uvarint(self.b.get(self.pos..).unwrap_or(&[]))
            .ok_or(FileError::Container("0x06: truncated varint"))?;
        self.pos += n;
        Ok(v)
    }
    /// One varint as a `u32`.
    pub fn u32v(&mut self) -> Result<u32, FileError> {
        u32::try_from(self.uv()?).map_err(|_| FileError::Container("0x06: value exceeds u32"))
    }
    /// One varint as a length bounded by the remaining bytes.
    pub fn len(&mut self) -> Result<usize, FileError> {
        let v = self.uv()?;
        let rest = self.b.len().saturating_sub(self.pos) as u64;
        if v > rest {
            return Err(FileError::Container("0x06: length overruns"));
        }
        Ok(v as usize)
    }
    /// One varint as a count, sanity-bounded by `max`.
    pub fn count(&mut self, max: u64) -> Result<usize, FileError> {
        let v = self.uv()?;
        if v > max {
            return Err(FileError::Container("0x06: count out of range"));
        }
        Ok(v as usize)
    }
    /// One byte.
    pub fn u8(&mut self) -> Result<u8, FileError> {
        let v = *self
            .b
            .get(self.pos)
            .ok_or(FileError::Container("0x06: truncated"))?;
        self.pos += 1;
        Ok(v)
    }
    /// `n` raw bytes.
    pub fn bytes(&mut self, n: usize) -> Result<&'a [u8], FileError> {
        let s = self
            .b
            .get(
                self.pos
                    ..self
                        .pos
                        .checked_add(n)
                        .ok_or(FileError::Container("0x06: overflow"))?,
            )
            .ok_or(FileError::Container("0x06: truncated bytes"))?;
        self.pos += n;
        Ok(s)
    }
    /// A length-prefixed byte string.
    pub fn lp(&mut self) -> Result<&'a [u8], FileError> {
        let n = self.len()?;
        self.bytes(n)
    }
}

/// Append a length-prefixed byte string.
pub fn put_lp(out: &mut Vec<u8>, b: &[u8]) {
    write_uvarint(out, b.len() as u64);
    out.extend_from_slice(b);
}

// ---------------------------------------------------------------------------
// Unit roots
// ---------------------------------------------------------------------------

/// One leaf of a two-level directory, as the root describes it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct LeafRef {
    /// Index of the leaf's first entry in the whole unit.
    pub first: usize,
    /// Entries in the leaf.
    pub n: usize,
    /// Leaf offset within its leaves section.
    pub off: u64,
    /// Stored (compressed) leaf length.
    pub len: u64,
}

/// The root of one dictionary section.
#[derive(Debug, Clone, Default)]
pub struct DictSecRoot {
    /// Terms in the section (`u64` LEB128 varint on disk).
    pub term_count: u64,
    /// Restart interval of its front-coded runs.
    pub restart_interval: u32,
    /// Chunks in the section.
    pub n_chunks: usize,
    /// Offset of the section's first chunk within DICT_DATA.
    pub data_off: u64,
    /// Bytes of chunk data.
    pub data_len: u64,
    /// Leaves: `(leaf, first run, chunk offset within the section's data, first key)`.
    pub leaves: Vec<(LeafRef, u64, u64, Vec<u8>)>,
    /// `0x08`: terms per group (blank, IRI, text, typed, triple), which say
    /// where the order-exact id ranges are. All zero before `0x08`.
    pub groups: crate::term_order::GroupCounts,
}

impl DictSecRoot {
    /// Convenience `u32` accessor when `id_widths == 0`.
    pub fn term_count_u32(&self) -> Option<u32> {
        u32::try_from(self.term_count).ok()
    }
}

/// Encode the dictionary unit root of generation `version`.
pub fn encode_dict_root(secs: &[DictSecRoot; 4], version: u8) -> Vec<u8> {
    let mut o = Vec::new();
    for s in secs {
        write_uvarint(&mut o, s.term_count);
        if version >= VERSION {
            for n in s.groups.0 {
                write_uvarint(&mut o, n);
            }
        }
        write_uvarint(&mut o, s.restart_interval as u64);
        write_uvarint(&mut o, s.n_chunks as u64);
        write_uvarint(&mut o, s.data_off);
        write_uvarint(&mut o, s.data_len);
        write_uvarint(&mut o, s.leaves.len() as u64);
        for (l, run, coff, key) in &s.leaves {
            write_uvarint(&mut o, l.n as u64);
            write_uvarint(&mut o, l.off);
            write_uvarint(&mut o, l.len);
            write_uvarint(&mut o, *run);
            write_uvarint(&mut o, *coff);
            put_lp(&mut o, key);
        }
    }
    o
}

/// Decode the dictionary unit root of generation `version`.
pub fn decode_dict_root(p: &[u8], version: u8) -> Result<[DictSecRoot; 4], FileError> {
    let mut c = Cur::new(p);
    let mut out: [DictSecRoot; 4] = Default::default();
    for s in out.iter_mut() {
        s.term_count = c.uv()?;
        if version >= VERSION {
            for n in s.groups.0.iter_mut() {
                *n = c.uv()?;
            }
            if s.groups.total() != s.term_count {
                return Err(FileError::Container(
                    "0x08 dict term groups do not add up to the term count",
                ));
            }
        }
        s.restart_interval = c.u32v()?;
        s.n_chunks = c.count(u32::MAX as u64)?;
        s.data_off = c.uv()?;
        s.data_len = c.uv()?;
        let nl = c.count(p.len() as u64)?;
        let mut first = 0usize;
        for _ in 0..nl {
            let n = c.count(u32::MAX as u64)?;
            let off = c.uv()?;
            let len = c.uv()?;
            let run = c.uv()?;
            let coff = c.uv()?;
            let key = c.lp()?.to_vec();
            s.leaves
                .push((LeafRef { first, n, off, len }, run, coff, key));
            first = first
                .checked_add(n)
                .ok_or(FileError::Container("0x06 dict leaves overflow"))?;
        }
        if first != s.n_chunks {
            return Err(FileError::Container(
                "0x06 dict leaves do not cover the chunks",
            ));
        }
        if s.restart_interval == 0 && s.term_count > 0 {
            return Err(FileError::Container("0x06 dict zero restart interval"));
        }
    }
    Ok(out)
}

/// The root of one permutation's tile directory.
#[derive(Debug, Clone, Default)]
pub struct PermRoot {
    /// Section index (`IndexPermutation::section_index`).
    pub si: usize,
    /// Tiles.
    pub n_tiles: usize,
    /// Offset of the permutation's first tile within INDEX_DATA.
    pub data_off: u64,
    /// Bytes of tiles.
    pub data_len: u64,
    /// Leaves: `(leaf, first min_a, last max_a, tile offset within the permutation's data)`.
    pub leaves: Vec<(LeafRef, u64, u64, u64)>,
}

/// Encode the index unit root (permutations in section-index order).
pub fn encode_index_root(perms: &[PermRoot]) -> Vec<u8> {
    let mut o = Vec::new();
    write_uvarint(&mut o, perms.len() as u64);
    for p in perms {
        write_uvarint(&mut o, p.si as u64);
        write_uvarint(&mut o, p.n_tiles as u64);
        write_uvarint(&mut o, p.data_off);
        write_uvarint(&mut o, p.data_len);
        write_uvarint(&mut o, p.leaves.len() as u64);
        for (l, mn, mx, toff) in &p.leaves {
            write_uvarint(&mut o, l.n as u64);
            write_uvarint(&mut o, l.off);
            write_uvarint(&mut o, l.len);
            write_uvarint(&mut o, *mn);
            write_uvarint(&mut o, *mx);
            write_uvarint(&mut o, *toff);
        }
    }
    o
}

/// Decode the index unit root.
pub fn decode_index_root(p: &[u8]) -> Result<Vec<PermRoot>, FileError> {
    let mut c = Cur::new(p);
    let n = c.count(6)?;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        let si = c.count(5)?;
        let n_tiles = c.count(u32::MAX as u64)?;
        let data_off = c.uv()?;
        let data_len = c.uv()?;
        let nl = c.count(p.len() as u64)?;
        let mut leaves = Vec::with_capacity(nl.min(p.len() / 5));
        let mut first = 0usize;
        for _ in 0..nl {
            let ln = c.count(u32::MAX as u64)?;
            let off = c.uv()?;
            let len = c.uv()?;
            let mn = c.uv()?;
            let mx = c.uv()?;
            let toff = c.uv()?;
            leaves.push((
                LeafRef {
                    first,
                    n: ln,
                    off,
                    len,
                },
                mn,
                mx,
                toff,
            ));
            first = first
                .checked_add(ln)
                .ok_or(FileError::Container("0x06 index leaves overflow"))?;
        }
        if first != n_tiles {
            return Err(FileError::Container(
                "0x06 index leaves do not cover the tiles",
            ));
        }
        out.push(PermRoot {
            si,
            n_tiles,
            data_off,
            data_len,
            leaves,
        });
    }
    Ok(out)
}

/// The class clusters of one subject-leading order (`0x07`, flag
/// [`F_CLUSTERED`]): a permutation of the default graph (`si` 0 to 5, SPO or
/// SOP) or the quad index's SPOG (`si` [`QUAD_SPOG`]). Its tiles are `k + 1` consecutive runs: run 0 holds the
/// subjects of no listed class, run `i` (1-based) those whose primary class is
/// `classes[i - 1]`. Within a run the tiles are in `(s, p, o)` order like an
/// unclustered permutation; no tile and no directory leaf spans two runs.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ClusterOrder {
    /// Section index of the permutation (`IndexPermutation::section_index`), or
    /// [`QUAD_SPOG`] for the quad index's SPOG (its quad slot).
    pub si: usize,
    /// The class of runs `1..=k`, as object ids, rarest last.
    pub classes: Vec<u32>,
    /// Tiles of each run, run 0 first (`classes.len() + 1` entries).
    pub run_tiles: Vec<usize>,
}

/// Encode the cluster unit root.
pub fn encode_cluster_root(orders: &[ClusterOrder]) -> Vec<u8> {
    let mut o = Vec::new();
    write_uvarint(&mut o, orders.len() as u64);
    for c in orders {
        write_uvarint(&mut o, c.si as u64);
        write_uvarint(&mut o, c.classes.len() as u64);
        for &k in &c.classes {
            write_uvarint(&mut o, k as u64);
        }
        for &t in &c.run_tiles {
            write_uvarint(&mut o, t as u64);
        }
    }
    o
}

/// Decode the cluster unit root. Every count is untrusted.
pub fn decode_cluster_root(p: &[u8]) -> Result<Vec<ClusterOrder>, FileError> {
    let bad = FileError::Container;
    let mut c = Cur::new(p);
    let n = c.count(7)?;
    let mut out: Vec<ClusterOrder> = Vec::with_capacity(n);
    for _ in 0..n {
        let si = c.count(QUAD_SPOG as u64)?;
        let k = c.count(MAX_CLUSTERS as u64)?;
        let mut classes = Vec::with_capacity(k);
        for _ in 0..k {
            let id = c.u32v()?;
            if id == 0 || classes.contains(&id) {
                return Err(bad("0x07 cluster root: bad class"));
            }
            classes.push(id);
        }
        let mut run_tiles = Vec::with_capacity(k + 1);
        for _ in 0..=k {
            run_tiles.push(c.count(u32::MAX as u64)?);
        }
        if out.iter().any(|o| o.si == si) {
            return Err(bad("0x07 cluster root: a permutation twice"));
        }
        out.push(ClusterOrder {
            si,
            classes,
            run_tiles,
        });
    }
    Ok(out)
}

/// The root of the text index.
#[derive(Debug, Clone, Default)]
pub struct TextRoot {
    /// The scope block (empty for the default scope).
    pub scope: Vec<u8>,
    /// Distinct tokens.
    pub n_tokens: usize,
    /// Leaves: `(leaf, first token)`.
    pub leaves: Vec<(LeafRef, Vec<u8>)>,
}

/// Encode the text unit root.
pub fn encode_text_root(t: &TextRoot) -> Vec<u8> {
    let mut o = Vec::new();
    put_lp(&mut o, &t.scope);
    write_uvarint(&mut o, t.n_tokens as u64);
    write_uvarint(&mut o, t.leaves.len() as u64);
    for (l, first) in &t.leaves {
        write_uvarint(&mut o, l.n as u64);
        write_uvarint(&mut o, l.off);
        write_uvarint(&mut o, l.len);
        put_lp(&mut o, first);
    }
    o
}

/// Decode the text unit root.
pub fn decode_text_root(p: &[u8]) -> Result<TextRoot, FileError> {
    let mut c = Cur::new(p);
    let scope = c.lp()?.to_vec();
    let n_tokens = c.count(u32::MAX as u64)?;
    let nl = c.count(p.len() as u64)?;
    let mut leaves = Vec::with_capacity(nl.min(p.len() / 5));
    let mut first = 0usize;
    for _ in 0..nl {
        let n = c.count(u32::MAX as u64)?;
        let off = c.uv()?;
        let len = c.uv()?;
        let tok = c.lp()?.to_vec();
        leaves.push((LeafRef { first, n, off, len }, tok));
        first = first
            .checked_add(n)
            .ok_or(FileError::Container("0x06 text leaves overflow"))?;
    }
    if first != n_tokens {
        return Err(FileError::Container(
            "0x06 text leaves do not cover the tokens",
        ));
    }
    Ok(TextRoot {
        scope,
        n_tokens,
        leaves,
    })
}

/// The root of the label index: the 0x05 preamble and root node, and where the
/// data blocks end in the 0x05 body coordinates (SPEC.md §6.4).
#[derive(Debug, Clone, Default)]
pub struct LabelRoot {
    /// Bytes of data blocks (the 0x05 body offsets below this are blocks, the
    /// rest are directory nodes).
    pub data_len: u64,
    /// The 32-byte 0x05 preamble (digest zeroed) followed by the root node.
    pub head: Vec<u8>,
}

/// Encode the label unit root.
pub fn encode_label_root(l: &LabelRoot) -> Vec<u8> {
    let mut o = Vec::new();
    write_uvarint(&mut o, l.data_len);
    put_lp(&mut o, &l.head);
    o
}

/// Decode the label unit root.
pub fn decode_label_root(p: &[u8]) -> Result<LabelRoot, FileError> {
    let mut c = Cur::new(p);
    let data_len = c.uv()?;
    let head = c.lp()?.to_vec();
    if head.len() < 32 {
        return Err(FileError::Container("0x06 label root truncated"));
    }
    Ok(LabelRoot { data_len, head })
}

/// `G+SPO`, `SPO+G`, ...: the name of a quad order by its slot (SPEC.md §6.5).
pub fn quad_order_name(si: usize) -> String {
    crate::quad7::slot_name(si)
}

/// The root of the quad index.
#[derive(Debug, Clone, Default)]
pub struct QuadRoot {
    /// Named graphs.
    pub graph_count: u64,
    /// Named-graph quads.
    pub quad_count: u64,
    /// Graphs per graph-directory block.
    pub block_graphs: u64,
    /// The 0x05 `P0`: the graph-directory block index (offsets from the start of
    /// QUAD_LEAVES, where the blocks are).
    pub p0: Vec<u8>,
    /// Bytes of graph-directory blocks at the start of QUAD_LEAVES.
    pub gdir_len: u64,
    /// Per order present (mask order): `(section index, tiles, leaves)`; a leaf
    /// is `(leaf, first (g, a), last (g, a), offset of its first tile in QUAD_DATA)`.
    pub orders: Vec<QuadOrderRoot>,
}

/// One order of the quad index.
#[derive(Debug, Clone, Default)]
pub struct QuadOrderRoot {
    /// Section index of the order (`G+X` uses `X`'s index).
    pub si: usize,
    /// Tiles.
    pub n_tiles: usize,
    /// Leaves.
    pub leaves: Vec<QuadLeafRoot>,
}

/// A quad order's leaf in the root: the leaf, the first tile's first `(g, a)`,
/// the last tile's last `(g, a)`, and the first tile's offset in `quad`.
pub type QuadLeafRoot = (LeafRef, (u32, u32), (u32, u32), u64);

/// Encode the quad unit root.
pub fn encode_quad_root(q: &QuadRoot) -> Vec<u8> {
    let mut o = Vec::new();
    write_uvarint(&mut o, q.graph_count);
    write_uvarint(&mut o, q.quad_count);
    write_uvarint(&mut o, q.block_graphs);
    put_lp(&mut o, &q.p0);
    write_uvarint(&mut o, q.gdir_len);
    write_uvarint(&mut o, q.orders.len() as u64);
    for ord in &q.orders {
        write_uvarint(&mut o, ord.si as u64);
        write_uvarint(&mut o, ord.n_tiles as u64);
        write_uvarint(&mut o, ord.leaves.len() as u64);
        for (l, f, la, toff) in &ord.leaves {
            write_uvarint(&mut o, l.n as u64);
            write_uvarint(&mut o, l.off);
            write_uvarint(&mut o, l.len);
            write_uvarint(&mut o, f.0 as u64);
            write_uvarint(&mut o, f.1 as u64);
            write_uvarint(&mut o, la.0 as u64);
            write_uvarint(&mut o, la.1 as u64);
            write_uvarint(&mut o, *toff);
        }
    }
    o
}

/// Decode the quad unit root.
pub fn decode_quad_root(p: &[u8]) -> Result<QuadRoot, FileError> {
    let mut c = Cur::new(p);
    let graph_count = c.uv()?;
    let quad_count = c.uv()?;
    let block_graphs = c.uv()?;
    let p0 = c.lp()?.to_vec();
    let gdir_len = c.uv()?;
    let no = c.count(crate::quad7::NUM_SLOTS as u64)?;
    let mut orders = Vec::with_capacity(no);
    for _ in 0..no {
        let si = c.count(crate::quad7::NUM_SLOTS as u64 - 1)?;
        let n_tiles = c.count(u32::MAX as u64)?;
        let nl = c.count(p.len() as u64)?;
        let mut leaves = Vec::with_capacity(nl.min(p.len() / 5));
        let mut first = 0usize;
        for _ in 0..nl {
            let n = c.count(u32::MAX as u64)?;
            let off = c.uv()?;
            let len = c.uv()?;
            let f = (c.u32v()?, c.u32v()?);
            let la = (c.u32v()?, c.u32v()?);
            let toff = c.uv()?;
            leaves.push((LeafRef { first, n, off, len }, f, la, toff));
            first = first
                .checked_add(n)
                .ok_or(FileError::Container("0x06 quad leaves overflow"))?;
        }
        if first != n_tiles {
            return Err(FileError::Container(
                "0x06 quad leaves do not cover the tiles",
            ));
        }
        orders.push(QuadOrderRoot {
            si,
            n_tiles,
            leaves,
        });
    }
    if block_graphs == 0 && graph_count > 0 {
        return Err(FileError::Container("0x06 quad block size is zero"));
    }
    Ok(QuadRoot {
        graph_count,
        quad_count,
        block_graphs,
        p0,
        gdir_len,
        orders,
    })
}

// ---------------------------------------------------------------------------
// Leaf entries
// ---------------------------------------------------------------------------

/// One dictionary chunk as a leaf lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChunkEnt {
    /// Index of the chunk's first front-coded run.
    pub first_run: u64,
    /// Routing separator (SPEC.md §6.2).
    pub key: Vec<u8>,
    /// Compressed chunk length.
    pub clen: u64,
}

/// Encode chunk entries (the first `first_run` absolute, then deltas).
pub fn encode_chunk_leaf(ents: &[ChunkEnt]) -> Vec<u8> {
    let mut o = Vec::new();
    let mut prev = 0u64;
    for (i, e) in ents.iter().enumerate() {
        write_uvarint(
            &mut o,
            if i == 0 {
                e.first_run
            } else {
                e.first_run - prev
            },
        );
        put_lp(&mut o, &e.key);
        write_uvarint(&mut o, e.clen);
        prev = e.first_run;
    }
    o
}

/// Decode `n` chunk entries.
pub fn decode_chunk_leaf(b: &[u8], n: usize) -> Result<Vec<ChunkEnt>, FileError> {
    let mut c = Cur::new(b);
    let mut out = Vec::with_capacity(n.min(b.len()));
    let mut prev = 0u64;
    for i in 0..n {
        let d = c.uv()?;
        let first_run = if i == 0 {
            d
        } else {
            prev.checked_add(d)
                .ok_or(FileError::Container("0x06 chunk run overflow"))?
        };
        let key = c.lp()?.to_vec();
        let clen = c.uv()?;
        out.push(ChunkEnt {
            first_run,
            key,
            clen,
        });
        prev = first_run;
    }
    Ok(out)
}

/// One index tile as a leaf lists it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileEnt {
    /// Leading-id range.
    pub min_a: u64,
    /// Leading-id range, inclusive.
    pub max_a: u64,
    /// Compressed length.
    pub clen: u64,
    /// `(min_b, max_b, min_c, max_c)`.
    pub syn: (u64, u64, u64, u64),
}

/// Encode tile entries: the 0x05 directory rows, then the synopsis rows.
pub fn encode_tile_leaf(ents: &[TileEnt]) -> Vec<u8> {
    let mut o = Vec::new();
    let mut prev = 0u64;
    for (i, e) in ents.iter().enumerate() {
        write_uvarint(
            &mut o,
            if i == 0 {
                e.min_a
            } else {
                e.min_a.wrapping_sub(prev)
            },
        );
        write_uvarint(&mut o, e.max_a.wrapping_sub(e.min_a));
        write_uvarint(&mut o, e.clen);
        prev = e.min_a;
    }
    for e in ents {
        write_uvarint(&mut o, e.syn.0);
        write_uvarint(&mut o, e.syn.1.wrapping_sub(e.syn.0));
        write_uvarint(&mut o, e.syn.2);
        write_uvarint(&mut o, e.syn.3.wrapping_sub(e.syn.2));
    }
    o
}

/// Decode `n` tile entries.
pub fn decode_tile_leaf(b: &[u8], n: usize) -> Result<Vec<TileEnt>, FileError> {
    let mut c = Cur::new(b);
    let mut out = Vec::with_capacity(n.min(b.len()));
    let mut prev = 0u64;
    for i in 0..n {
        let d = c.uv()?;
        let min_a = if i == 0 { d } else { prev.wrapping_add(d) };
        let span = c.uv()?;
        let clen = c.uv()?;
        out.push(TileEnt {
            min_a,
            max_a: min_a.wrapping_add(span),
            clen,
            syn: (0, 0, 0, 0),
        });
        prev = min_a;
    }
    for e in out.iter_mut() {
        let mb = c.uv()?;
        let db = c.uv()?;
        let mc = c.uv()?;
        let dc = c.uv()?;
        e.syn = (mb, mb.wrapping_add(db), mc, mc.wrapping_add(dc));
    }
    Ok(out)
}

/// One text token as a leaf lists it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenEnt {
    /// The token.
    pub token: Vec<u8>,
    /// Posting offset within TEXT_DATA.
    pub off: u64,
    /// Posting length.
    pub len: u64,
}

/// Encode token entries, front-coded within the leaf.
pub fn encode_token_leaf(ents: &[TokenEnt]) -> Vec<u8> {
    let mut o = Vec::new();
    let mut prev: &[u8] = &[];
    for e in ents {
        let shared = prev
            .iter()
            .zip(&e.token)
            .take_while(|(a, b)| a == b)
            .count();
        write_uvarint(&mut o, shared as u64);
        put_lp(&mut o, &e.token[shared..]);
        write_uvarint(&mut o, e.off);
        write_uvarint(&mut o, e.len);
        prev = &e.token;
    }
    o
}

/// Decode `n` token entries.
pub fn decode_token_leaf(b: &[u8], n: usize) -> Result<Vec<TokenEnt>, FileError> {
    let mut c = Cur::new(b);
    let mut out: Vec<TokenEnt> = Vec::with_capacity(n.min(b.len()));
    for _ in 0..n {
        let shared = c.count(u32::MAX as u64)?;
        let suffix = c.lp()?;
        let mut token = match out.last() {
            Some(p) if shared <= p.token.len() => p.token[..shared].to_vec(),
            None if shared == 0 => Vec::new(),
            _ => return Err(FileError::Container("0x06 token front-coding out of range")),
        };
        token.extend_from_slice(suffix);
        let off = c.uv()?;
        let len = c.uv()?;
        out.push(TokenEnt { token, off, len });
    }
    Ok(out)
}

/// One quad tile as a leaf lists it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QTileEnt {
    /// Leading key of the first row: `(g, a)` of a graph-leading order, `(a, b)`
    /// of a graph-last one.
    pub first: (u32, u32),
    /// Leading key of the last row.
    pub last: (u32, u32),
    /// Stored length.
    pub clen: u64,
    /// Stored raw (not compressed).
    pub raw: bool,
    /// `(min_b, max_b, min_c, max_c)` of a graph-leading order; `(min_c, max_c,
    /// min_g, max_g)` of a graph-last one.
    pub syn: (u32, u32, u32, u32),
    /// Absolute offset of the tile within QUAD_DATA.
    pub off: u64,
}

/// Encode quad tile entries. A tile's offset is written as `0` when it follows
/// the previous tile of the leaf (or, for the first, sits at the leaf's root
/// offset), else as `offset + 1` (PMTiles' clustered encoding). A `0x07` file
/// is order-major, so its tiles always follow each other and the field is
/// not written (`contiguous`).
pub fn encode_qtile_leaf(ents: &[QTileEnt], leaf_off: u64, contiguous: bool) -> Vec<u8> {
    let mut o = Vec::new();
    let mut prev_g = 0u32;
    let mut next = leaf_off;
    for (i, e) in ents.iter().enumerate() {
        write_uvarint(
            &mut o,
            (if i == 0 {
                e.first.0
            } else {
                e.first.0 - prev_g
            }) as u64,
        );
        write_uvarint(&mut o, e.first.1 as u64);
        write_uvarint(&mut o, (e.last.0 - e.first.0) as u64);
        write_uvarint(&mut o, e.last.1 as u64);
        write_uvarint(&mut o, (e.clen << 1) | e.raw as u64);
        write_uvarint(&mut o, e.syn.0 as u64);
        write_uvarint(&mut o, e.syn.1.wrapping_sub(e.syn.0) as u64);
        write_uvarint(&mut o, e.syn.2 as u64);
        write_uvarint(&mut o, e.syn.3.wrapping_sub(e.syn.2) as u64);
        if !contiguous {
            write_uvarint(&mut o, if e.off == next { 0 } else { e.off + 1 });
        }
        next = e.off + e.clen;
        prev_g = e.first.0;
    }
    o
}

/// Decode `n` quad tile entries of a leaf whose first tile sits at `leaf_off`.
pub fn decode_qtile_leaf(
    b: &[u8],
    n: usize,
    leaf_off: u64,
    contiguous: bool,
) -> Result<Vec<QTileEnt>, FileError> {
    let mut c = Cur::new(b);
    let mut out = Vec::with_capacity(n.min(b.len()));
    let mut prev_g = 0u32;
    let mut next = leaf_off;
    for i in 0..n {
        let d = c.u32v()?;
        let g = if i == 0 {
            d
        } else {
            prev_g
                .checked_add(d)
                .ok_or(FileError::Container("0x06 quad graph overflow"))?
        };
        let fa = c.u32v()?;
        let dg = c.u32v()?;
        let la = c.u32v()?;
        let packed = c.uv()?;
        let mb = c.u32v()?;
        let db = c.u32v()?;
        let mc = c.u32v()?;
        let dc = c.u32v()?;
        let off = if contiguous {
            next
        } else {
            match c.uv()? {
                0 => next,
                oc => oc - 1,
            }
        };
        let clen = packed >> 1;
        out.push(QTileEnt {
            first: (g, fa),
            last: (
                g.checked_add(dg)
                    .ok_or(FileError::Container("0x06 quad graph overflow"))?,
                la,
            ),
            clen,
            raw: packed & 1 == 1,
            syn: (mb, mb.wrapping_add(db), mc, mc.wrapping_add(dc)),
            off,
        });
        next = off
            .checked_add(clen)
            .ok_or(FileError::Container("0x06 quad offset overflow"))?;
        prev_g = g;
    }
    Ok(out)
}

/// Cut `sizes` (each entry's encoded size) into leaves of about `target`
/// bytes: `(start, end)` index ranges, never empty, covering everything.
pub fn cut(sizes: &[usize], target: usize) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    let mut start = 0usize;
    let mut acc = 0usize;
    for (i, &s) in sizes.iter().enumerate() {
        acc += s;
        if acc >= target {
            out.push((start, i + 1));
            start = i + 1;
            acc = 0;
        }
    }
    if start < sizes.len() {
        out.push((start, sizes.len()));
    }
    out
}

/// A logical, 0x05-shaped [`crate::header::Header`] for a 0x06 file, so code
/// that asks presence questions (`text_index_len > 0`, `label_index_section()`)
/// answers them the same for both formats. Its offsets all point at the end of
/// the file, so a physical read that was not ported to 0x06 fails loudly instead
/// of reading the wrong bytes.
pub fn logical_header(h: &Header06) -> crate::header::Header {
    use crate::header::{Section, SectionKind};
    let end = h.file_len;
    let mut flags = crate::header::FLAG_TILE_SYNOPSIS;
    if h.flags & F_NAMED != 0 {
        flags |= crate::header::FLAG_HAS_QUADS;
    }
    if h.flags & F_QUOTED != 0 {
        flags |= crate::header::FLAG_HAS_QUOTED_TRIPLES;
    }
    if h.has(P_QUAD) {
        flags |= crate::header::FLAG_QUAD_INDEX;
    }
    if h.flags & F_TEXT_NAMED != 0 && (h.has(P_TEXT) || h.has(P_TEXT2)) {
        flags |= crate::header::FLAG_TEXT_INDEX_NAMED_GRAPHS;
    }
    let present = |bit: u16| if h.has(bit) { 1u64 } else { 0 };
    let mut extra = Vec::new();
    if h.has(P_LABELS) {
        extra.push(Section {
            kind: SectionKind::LabelIndex,
            flags: 0,
            offset: end,
            length: 1,
        });
    }
    if h.has(P_SCHEMA) {
        extra.push(Section {
            kind: SectionKind::Schema,
            flags: 0,
            offset: end,
            length: 1,
        });
    }
    if h.has(P_QUAD) {
        extra.push(Section {
            kind: SectionKind::QuadIndex,
            flags: 0,
            offset: end,
            length: 1,
        });
    }
    if h.has(P_SPATIAL) {
        extra.push(Section {
            kind: crate::header::SPATIAL_INDEX_05,
            flags: 0,
            offset: end,
            length: 1,
        });
    }
    if h.has(P_VECTORS) {
        extra.push(Section {
            kind: crate::header::VECTOR_INDEX_05,
            flags: 0,
            offset: end,
            length: 1,
        });
    }
    crate::header::Header {
        version: h.version,
        flags,
        metadata_offset: end,
        metadata_len: h.card_len as u64,
        dictionary_offset: end,
        dictionary_len: 0,
        root_dir_offset: end,
        root_dir_len: 0,
        pyramid_meta_offset: end,
        pyramid_meta_len: present(P_PYRAMID),
        dict_codec: h.dict_codec,
        block_codec: h.block_codec,
        pyramid_levels: h.pyramid_levels,
        id_widths: h.id_widths,
        quad_count: h.quad_count,
        term_count: h.term_count,
        content_hash: h.content_hash,
        named_graphs_offset: 0,
        named_graphs_len: 0,
        schema_meta_len: 0,
        text_index_offset: end,
        text_index_len: present(P_TEXT) | present(P_TEXT2),
        text_index_partial: h.has(P_TEXT_PARTIAL),
        text_index_v2: h.has(P_TEXT2),
        build_info_offset: end,
        build_info_len: h.build_len as u64,
        perms: h.perms(),
        extra_sections: extra,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_round_trips() {
        let h = Header06 {
            version: VERSION,
            flags: F_NAMED | F_QUAD_GRAPH_MAJOR,
            content_hash: [7; 16],
            file_len: 10_000,
            root_len: 300,
            card_region_len: 100,
            data_offset: 2_000,
            quad_count: 5,
            term_count: 9,
            graph_count: 2,
            perm_mask: 0b11_1111,
            dict_codec: 1,
            block_codec: 1,
            internal_codec: 1,
            pyramid_levels: 0,
            id_widths: 0,
            presence: P_TEXT | P_QUAD,
            card_off: 0,
            card_len: 40,
            card_digest: [3; 16],
            build_off: 40,
            build_len: 20,
            root_digest: [4; 16],
        };
        let b = h.to_bytes();
        assert_eq!(Header06::from_bytes(&b).unwrap(), h);
        // The hash ignores offsets and the build record.
        let mut h2 = h.clone();
        h2.data_offset = 3_000;
        h2.build_len = 0;
        h2.file_len = 11_000;
        assert_eq!(content_hash(&h), content_hash(&h2));
        h2.card_digest = [9; 16];
        assert_ne!(content_hash(&h), content_hash(&h2));
    }

    #[test]
    fn leaves_round_trip() {
        let c = vec![
            ChunkEnt {
                first_run: 0,
                key: vec![],
                clen: 10,
            },
            ChunkEnt {
                first_run: 5,
                key: b"ab".to_vec(),
                clen: 20,
            },
        ];
        assert_eq!(decode_chunk_leaf(&encode_chunk_leaf(&c), 2).unwrap(), c);
        let t = vec![
            TileEnt {
                min_a: 3,
                max_a: 9,
                clen: 100,
                syn: (1, 4, 2, 8),
            },
            TileEnt {
                min_a: 9,
                max_a: 20,
                clen: 7,
                syn: (0, 0, 5, 5),
            },
        ];
        assert_eq!(decode_tile_leaf(&encode_tile_leaf(&t), 2).unwrap(), t);
        let k = vec![
            TokenEnt {
                token: b"apple".to_vec(),
                off: 0,
                len: 3,
            },
            TokenEnt {
                token: b"apply".to_vec(),
                off: 3,
                len: 4,
            },
        ];
        assert_eq!(decode_token_leaf(&encode_token_leaf(&k), 2).unwrap(), k);
        let q = vec![
            QTileEnt {
                first: (5, 1),
                last: (6, 2),
                clen: 30,
                raw: true,
                syn: (0, 1, 2, 3),
                off: 100,
            },
            QTileEnt {
                first: (6, 3),
                last: (9, 0),
                clen: 10,
                raw: false,
                syn: (4, 4, 4, 4),
                off: 500,
            },
        ];
        assert_eq!(
            decode_qtile_leaf(&encode_qtile_leaf(&q, 100, false), 2, 100, false).unwrap(),
            q
        );
    }

    #[test]
    fn cut_covers_everything() {
        assert_eq!(cut(&[5, 5, 5, 5, 5], 10), vec![(0, 2), (2, 4), (4, 5)]);
        assert_eq!(cut(&[], 10), Vec::<(usize, usize)>::new());
        assert_eq!(cut(&[50], 10), vec![(0, 1)]);
    }
}

#[cfg(test)]
mod id_width_tests {
    use super::*;

    fn sample() -> Header06 {
        Header06 {
            version: VERSION,
            file_len: 10_000,
            root_len: 300,
            card_region_len: 100,
            data_offset: 2_000,
            perm_mask: 0b11_1111,
            pyramid_levels: 7,
            ..Default::default()
        }
    }

    #[test]
    fn width_byte_round_trips_and_is_hashed() {
        let h = sample();
        assert_eq!(Header06::from_bytes(&h.to_bytes()).unwrap(), h);
        assert_eq!(h.to_bytes()[76], 7);
        assert_eq!(h.to_bytes()[77], 0);
        // Hashing sees the byte: it is logical content.
        let mut other = h.clone();
        other.id_widths = 1;
        assert_ne!(content_hash(&h), content_hash(&other));
    }

    #[test]
    fn reader_accepts_valid_u64_widths_and_refuses_corrupt_bits() {
        for i in 0..4 {
            let mut b = sample().to_bytes();
            b[77] = 1 << (2 * i);
            assert!(id_widths_valid(b[77]));
            let parsed = Header06::from_bytes(&b).unwrap();
            assert_eq!(parsed.id_widths, 1 << (2 * i));
            for reserved in [2u8, 3] {
                let mut b = sample().to_bytes();
                b[77] = reserved << (2 * i);
                assert!(!id_widths_valid(b[77]));
                let e = Header06::from_bytes(&b).unwrap_err().to_string();
                assert!(e.contains("corrupt term-id widths"), "{e}");
            }
        }
    }

    #[test]
    fn writer_computes_hybrid_u64_width_bits_per_role() {
        assert_eq!(id_widths_for([u32::MAX as u64; 4]).unwrap(), 0);
        assert_eq!(
            id_widths_for([3_000_000_000, 3_000_000_000, 500, 0]).unwrap(),
            0
        );
        assert_eq!(
            id_widths_for([3_000_000_000, 5_000_000_000, 500, 0]).unwrap(),
            0b0000_0100
        );
        for i in 0..4 {
            let mut m = [1u64; 4];
            m[i] = u32::MAX as u64 + 1;
            assert_eq!(id_widths_for(m).unwrap(), 1u8 << (2 * i));
        }
    }
}

#[cfg(test)]
mod hostile_root_tests {
    use super::*;

    fn sec(kind: u8, offset: u64, len: u64) -> Sec06 {
        Sec06 {
            kind,
            max_block: 0,
            offset,
            len,
            digest: [0; 16],
        }
    }

    #[test]
    fn section_range_overflow_is_an_error() {
        let h = Header06 {
            version: VERSION,
            data_offset: 100,
            ..Header06::default()
        };
        // A data section, a front section, an offset that overflows the base,
        // and one whose end overflows.
        for (k, o, l) in [
            (kind::DICT_DATA, u64::MAX, 0),
            (kind::DICT_DATA, u64::MAX - 50, 10),
            (kind::DICT_DATA, 10, u64::MAX),
            (kind::DICT_LEAVES, u64::MAX, 1),
        ] {
            assert!(sec(k, o, l).abs(&h).is_err(), "kind {k} offset {o} len {l}");
        }
        let ok = sec(kind::DICT_DATA, 5, 7).abs(&h).unwrap();
        assert_eq!((ok.offset, ok.len), (105, 7));
    }

    /// A root whose leaf count is as large as the payload allows but whose
    /// leaf entries are missing: refused, not reserved for.
    fn varints(vals: &[u64]) -> Vec<u8> {
        let mut v = Vec::new();
        for &x in vals {
            write_uvarint(&mut v, x);
        }
        v
    }

    #[test]
    fn index_root_with_a_huge_leaf_count_is_refused() {
        // 1 permutation: si 0, n_tiles 1, data_off 0, data_len 0, nl = 60 ...
        let mut p = varints(&[1, 0, 1, 0, 0, 60]);
        p.resize(p.len() + 54, 0);
        assert!(decode_index_root(&p).is_err());
    }

    #[test]
    fn text_root_with_a_huge_leaf_count_is_refused() {
        // empty scope, 1 token, nl = 60, then too few entries.
        let mut p = varints(&[0, 1, 60]);
        p.resize(p.len() + 50, 0);
        assert!(decode_text_root(&p).is_err());
    }

    #[test]
    fn quad_root_with_a_huge_leaf_count_is_refused() {
        // graph_count, quad_count, block_graphs, empty p0, gdir_len, 1 order:
        // si 0, n_tiles 1, nl = 60, then too few entries.
        let mut p = varints(&[1, 1, 1, 0, 0, 1, 0, 1, 60]);
        p.resize(p.len() + 50, 0);
        assert!(decode_quad_root(&p).is_err());
    }
}
