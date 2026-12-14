//! Typed physical literal storage and per-predicate value zone maps
//! (`0x08` presence bit `P_VALUES = 1 << 7`, front section `VALUES_LEAVES = 10`,
//! data section `VALUES_DATA = 25`, unit-root tag `tag::VALUES = 10`).
//!
//! Format `0x08` partitions dictionary node sections into five groups
//! (`G_BLANK`, `G_IRI`, `G_TEXT`, `G_TYPED`, `G_TRIPLE`). Groups 0, 1, 2 and 4
//! are sorted in SPARQL `ORDER BY` order, whereas Group 3 (`G_TYPED` — numbers,
//! dates, timestamps, booleans, custom datatypes) is sorted bytewise by
//! N-Triples token (`"-10"`, `"100"`, `"20"`). Without an accelerator, numeric
//! or temporal `FILTER` ranges, aggregates, `ORDER BY`, and columnar scans must
//! fetch and parse 64 KiB string dictionary chunks (`DICT_DATA`).
//!
//! When built with `--typed-values`, a `0x08` file carries an optional,
//! backward-compatible `VALUES` accelerator (older `0x08` readers safely ignore
//! kinds `9` and `25` while `rete verify` checks their BLAKE3 digests):
//!
//! 1. **Separated `u16` [`DatatypeTable`]** in `tag::VALUES` deduplicating all
//!    Group 3 datatype IRIs (`xsd:integer`, `xsd:decimal`, `xsd:double`,
//!    `xsd:float`, `xsd:boolean`, `xsd:dateTime`, `xsd:date`, custom IRIs).
//! 2. **Direct `TypedSlot -> PhysicalValue` 8 KiB Pages** (`SLOTS_PER_PAGE = 512`)
//!    in `VALUES_DATA`, indexed by `(section_role, local_id - g_typed_start)` so
//!    resolving any Group 3 `ObjectId` or `NodeId` reads compact binary values
//!    ([`TypedVal`]) without touching `DICT_DATA`.
//! 3. **Per-Predicate Value-Sorted Tiles (`~16 KiB`) & [`ValueZoneMap`]s**:
//!    default-graph triples with numeric, temporal, or boolean objects are stored
//!    in value order `(value_key, subject_id, object_id)` in `VALUES_DATA` with
//!    leaf-indexed [`ValueZoneMap`]s in `VALUES_LEAVES`, allowing selective
//!    SPARQL `FILTER(?v > C)` and columnar range scans to prune non-matching
//!    blocks in kilobytes.

use std::cmp::Ordering;
use std::collections::{HashMap, VecDeque};
use std::path::Path;
use std::sync::{Arc, Mutex};

use crate::file::{compress, decompress, decompress_bounded, ByteRange, FileError};
use crate::index::IndexPermutation;
use crate::reader::RangeReader;
use crate::sparql::num::Number;
use crate::sparql::value::{self, Class, Num, Temporal};
use crate::sparql::Op;
use crate::term_order::{GroupCounts, G_BLANK, G_IRI, G_TEXT, G_TRIPLE, G_TYPED};
use crate::triples::TripleBlock;
use crate::v06::neworders::{Extras, Sink};
use crate::v06::open::{check_digest, section_bound, V06File};
use crate::v06::parts::Parts;
use crate::v06::{kind, tag, LeafRef};
use crate::varint::{read_uvarint, write_uvarint};

const FORMAT_VERSION_BYTE: u8 = 1;
const XSD_NS: &str = "http://www.w3.org/2001/XMLSchema#";

/// Number of Group 3 slots packed into one `~8 KiB` physical value page.
pub const SLOTS_PER_PAGE: u32 = 512;

/// Target number of `(value_key, subject_id, object_id)` rows per `~16 KiB`
/// value-sorted predicate tile (`1024 * 16B = 16 KiB` uncompressed).
pub const VALUE_TILE_ROWS: usize = 1024;

/// Target uncompressed byte size of a `VALUES_LEAVES` directory leaf (`4 KiB`).
const VALUES_LEAF_TARGET_BYTES: usize = 4096;

/// Maximum cached 8 KiB value pages per open [`TypedValues`] (~4 MiB decoded cap).
const MAX_CACHED_VALUE_PAGES: usize = 512;

/// In-memory threshold (`64 MiB`) above which `VALUES_DATA` spills to scratch disk
/// during build assembly.
const SINK_MEM_LIMIT_BYTES: u64 = 64 << 20;

/// Sentinel `tz_offset_min` value on [`TypedVal::EpochNanos`] indicating an
/// unzoned XSD literal (no `Z` or `±hh:mm` suffix).
pub const TZ_UNZONED: i16 = i16::MIN;

/// Sentinel `dt_id` when a literal has no datatype IRI or exceeds `65,534` unique datatypes.
pub const DT_UNKNOWN: u16 = u16::MAX;

/// 14 hours in microseconds (`±14:00` XSD timezone indeterminacy margin).
pub const FOURTEEN_HOURS_MICROS: i64 = 14 * 3600 * 1_000_000;

/// `ValueZoneMap::flags` bit (`Numeric` family): tile contains at least one `NaN`.
pub const ZM_HAS_NAN: u8 = 1 << 0;
/// `ValueZoneMap::flags` bit (`Numeric` family): tile contains at least one `xsd:float`.
pub const ZM_HAS_FLOAT: u8 = 1 << 1;
/// `ValueZoneMap::flags` bit (`Numeric` family): tile contains `Int` fitting in `i64`.
pub const ZM_NUM_INT64: u8 = 1 << 2;
/// `ValueZoneMap::flags` bit (`Numeric` family): tile contains `Int` outside `i64` (`i128`).
pub const ZM_NUM_INT128: u8 = 1 << 3;
/// `ValueZoneMap::flags` bit (`Numeric` family): tile contains `xsd:decimal`.
pub const ZM_NUM_DEC: u8 = 1 << 4;
/// `ValueZoneMap::flags` bit (`Numeric` family): tile contains `xsd:double`.
pub const ZM_NUM_DOUBLE: u8 = 1 << 5;

/// `ValueZoneMap::flags` bit (`DateTime` family): temporal tile holds `xsd:date` values.
pub const ZM_DATE: u8 = 1 << 2;
/// `ValueZoneMap::flags` bit (`DateTime` family): temporal tile holds `xsd:dateTime` / `xsd:dateTimeStamp` values.
pub const ZM_DATETIME: u8 = 1 << 3;
/// `ValueZoneMap::flags` bit (`DateTime` family): temporal tile contains zoned values (`Z` / `±hh:mm`).
pub const ZM_ZONED: u8 = 1 << 4;
/// `ValueZoneMap::flags` bit (`DateTime` family): temporal tile contains unzoned values.
pub const ZM_UNZONED: u8 = 1 << 5;

const TAG_OPAQUE: u8 = 0;
const TAG_BOOL_FALSE: u8 = 1;
const TAG_BOOL_TRUE: u8 = 2;
const TAG_INT64: u8 = 3;
const TAG_INT128: u8 = 4;
const TAG_DEC64: u8 = 5;
const TAG_DEC128: u8 = 6;
const TAG_F32: u8 = 7;
const TAG_F64: u8 = 8;
const TAG_EPOCH: u8 = 9;

/// Pre-classified XSD datatype family for O(1) runtime dispatch from `dt_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DtKind {
    /// `xsd:integer` and its 12 XSD integer subtypes.
    XsdInteger,
    /// `xsd:decimal`.
    XsdDecimal,
    /// `xsd:float`.
    XsdFloat,
    /// `xsd:double`.
    XsdDouble,
    /// `xsd:boolean`.
    XsdBoolean,
    /// `xsd:dateTime` or `xsd:dateTimeStamp`.
    XsdDateTime,
    /// `xsd:date`.
    XsdDate,
    /// Any other XSD or custom datatype IRI.
    Other,
}

impl DtKind {
    fn of_iri(iri: &str) -> Self {
        let Some(local) = iri.strip_prefix(XSD_NS) else {
            return DtKind::Other;
        };
        match local {
            "integer" | "int" | "long" | "short" | "byte" | "nonNegativeInteger"
            | "nonPositiveInteger" | "negativeInteger" | "positiveInteger" | "unsignedInt"
            | "unsignedLong" | "unsignedShort" | "unsignedByte" => DtKind::XsdInteger,
            "decimal" => DtKind::XsdDecimal,
            "float" => DtKind::XsdFloat,
            "double" => DtKind::XsdDouble,
            "boolean" => DtKind::XsdBoolean,
            "dateTime" | "dateTimeStamp" => DtKind::XsdDateTime,
            "date" => DtKind::XsdDate,
            _ => DtKind::Other,
        }
    }
}

/// Deduplicated `u16` datatype IRI table stored in `tag::VALUES`.
#[derive(Debug, Clone, Default)]
pub struct DatatypeTable {
    iris: Vec<String>,
    kinds: Vec<DtKind>,
}

impl DatatypeTable {
    /// Build a sorted, deduplicated datatype table from observed datatype IRIs.
    pub fn from_sorted(iris: Vec<String>) -> Self {
        let kinds = iris.iter().map(|s| DtKind::of_iri(s)).collect();
        DatatypeTable { iris, kinds }
    }

    /// Number of deduplicated datatype IRIs (`<= 65,535`).
    pub fn len(&self) -> usize {
        self.iris.len()
    }

    /// Whether the datatype table is empty.
    pub fn is_empty(&self) -> bool {
        self.iris.is_empty()
    }

    /// Look up the datatype IRI string (without angle brackets) for `dt_id`.
    pub fn iri(&self, dt_id: u16) -> Option<&str> {
        self.iris.get(dt_id as usize).map(String::as_str)
    }

    /// Pre-classified [`DtKind`] of `dt_id`.
    #[inline]
    pub fn kind(&self, dt_id: u16) -> DtKind {
        self.kinds
            .get(dt_id as usize)
            .copied()
            .unwrap_or(DtKind::Other)
    }

    /// Binary-search for `iri` (without angle brackets) and return its `u16` ID.
    pub fn id_of(&self, iri: &str) -> Option<u16> {
        self.iris
            .binary_search_by(|probe| probe.as_str().cmp(iri))
            .ok()
            .and_then(|idx| u16::try_from(idx).ok())
    }
}

/// Physical binary value representation of an RDF Group 3 (`G_TYPED`) literal.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum TypedVal {
    /// Exact integer (`xsd:integer` and subtypes), stored via 8B `i64` fast
    /// sub-tag or full 16B `i128`.
    Int(i128),
    /// Exact SPARQL 38-digit decimal (`mantissa / 10^scale`, `scale <= 38`).
    Dec {
        /// Signed 128-bit scaled mantissa.
        mantissa: i128,
        /// Base-10 fractional scale (`0..=38`).
        scale: u8,
    },
    /// IEEE-754 floating-point value (`xsd:float` 4B or `xsd:double` 8B, with
    /// exact XSD type preserved via `dt_id`).
    Float64(f64),
    /// Timestamp or civil date (`xsd:dateTime`, `xsd:dateTimeStamp`, `xsd:date`)
    /// in microseconds since `1970-01-01T00:00:00` (UTC when zoned, local civil
    /// when `tz_offset_min == TZ_UNZONED`).
    EpochNanos {
        /// Microseconds since Unix epoch.
        micros: i64,
        /// Minutes east of UTC (`-840..=840`), or [`TZ_UNZONED`] (`i16::MIN`).
        tz_offset_min: i16,
    },
    /// Boolean literal (`xsd:boolean`).
    Bool(bool),
    /// Custom, ill-typed, overflowed (`> 38` digits / `> i128`), or
    /// sub-microsecond literal that falls back cleanly to the dictionary string.
    Opaque {
        /// Datatype ID in [`DatatypeTable`] (or [`DT_UNKNOWN`]).
        dt_id: u16,
    },
}

/// A decoded physical value together with its `u16` [`DatatypeTable`] ID.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TypedEntry {
    /// Physical binary value.
    pub val: TypedVal,
    /// Datatype ID in [`DatatypeTable`] (or [`DT_UNKNOWN`]).
    pub dt_id: u16,
}

impl TypedEntry {
    /// Convert to an exact arithmetic [`Number`] without string parsing:
    /// - `Some(Some(num))`: numeric literal decoded directly;
    /// - `Some(None)`: known non-numeric literal (`Bool`, `EpochNanos`);
    /// - `None`: `Opaque` literal requiring dictionary fallback.
    #[inline]
    pub(crate) fn to_number(self, dts: &DatatypeTable) -> Option<Option<Number>> {
        match self.val {
            TypedVal::Int(v) => Some(Some(Number::Int(v))),
            TypedVal::Dec { mantissa, scale } => {
                Some(Some(Number::decimal(mantissa, u32::from(scale))))
            }
            TypedVal::Float64(v) => {
                if dts.kind(self.dt_id) == DtKind::XsdFloat {
                    Some(Some(Number::Float(v as f32)))
                } else {
                    Some(Some(Number::Double(v)))
                }
            }
            TypedVal::Bool(_) | TypedVal::EpochNanos { .. } => Some(None),
            TypedVal::Opaque { .. } => None,
        }
    }

    /// Convert to SPARQL's operator [`Class`] without string parsing (`None`
    /// only for [`TypedVal::Opaque`]).
    #[inline]
    pub(crate) fn to_class(self, dts: &DatatypeTable) -> Option<Class> {
        let kind = dts.kind(self.dt_id);
        match self.val {
            TypedVal::Bool(b) => Some(Class::Bool(b)),
            TypedVal::Int(v) => Some(Class::Num(Num::from_int(v))),
            TypedVal::Dec { mantissa, scale } => {
                Some(Class::Num(Num::from_decimal(mantissa, scale)))
            }
            TypedVal::Float64(v) => {
                if kind == DtKind::XsdFloat {
                    Some(Class::Num(Num::from_float32(v as f32)))
                } else {
                    Some(Class::Num(Num::from_float64(v)))
                }
            }
            TypedVal::EpochNanos {
                micros,
                tz_offset_min,
            } => {
                let is_date = kind == DtKind::XsdDate;
                let zoned = tz_offset_min != TZ_UNZONED;
                Some(Class::Time(Temporal::from_epoch_micros(
                    is_date, micros, zoned,
                )))
            }
            TypedVal::Opaque { .. } => None,
        }
    }
}

/// Value domain of a value-sorted predicate tile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ValueFamily {
    /// Numeric literals (`xsd:integer` and subtypes, `xsd:decimal`, `xsd:float`, `xsd:double`).
    Numeric = 1,
    /// Temporal literals (`xsd:dateTime`, `xsd:dateTimeStamp`, `xsd:date`).
    DateTime = 2,
    /// Boolean literals (`xsd:boolean`).
    Bool = 3,
}

impl ValueFamily {
    fn from_u8(b: u8) -> Option<Self> {
        match b {
            1 => Some(ValueFamily::Numeric),
            2 => Some(ValueFamily::DateTime),
            3 => Some(ValueFamily::Bool),
            _ => None,
        }
    }
}

/// Per-tile zone map stored in `VALUES_LEAVES` (`kind = 10`) for a value-ordered
/// `(value_key, subject_id, object_id)` block in `VALUES_DATA` (`kind = 25`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ValueZoneMap {
    /// Predicate dictionary ID (1-based).
    pub pred_id: u32,
    /// Value domain of this tile (`Numeric`, `DateTime`, or `Bool`).
    pub family: ValueFamily,
    /// Sub-domain and NaN / float / timezone bitflags (`ZM_*`).
    pub flags: u8,
    /// Minimum order-preserving 64-bit `value_key` in this tile.
    pub min_key: i64,
    /// Maximum order-preserving 64-bit `value_key` in this tile.
    pub max_key: i64,
    /// Byte offset of the compressed tile inside `VALUES_DATA`.
    pub data_off: u64,
    /// Stored (compressed) byte length of the tile inside `VALUES_DATA`.
    pub stored_len: u32,
    /// Number of rows stored in this tile.
    pub row_count: u32,
}

/// Pre-built `VALUES` sections carried through [`Parts`] into the `0x08` writer.
#[derive(Debug, Clone)]
pub struct ValuesPart {
    /// Encoded `tag::VALUES` unit root bytes.
    pub unit_root: Vec<u8>,
    /// Encoded `VALUES_LEAVES` front section bytes.
    pub leaves_bytes: Vec<u8>,
    /// Maximum uncompressed leaf block size in `VALUES_LEAVES`.
    pub leaves_max_raw: u64,
    /// Byte range of `VALUES_DATA` in the assembler's input address space.
    pub data_range: ByteRange,
    /// Maximum uncompressed block size in `VALUES_DATA`.
    pub data_max_raw: u64,
}

// --- IEEE-754 order-preserving i64 bijection & ULP helpers -------------------

/// Map an IEEE-754 `f64` to a signed `i64` whose integer `<` order agrees with
/// IEEE-754 numeric order across `[-INF, +INF]` (`-0.0` normalized to `+0.0`;
/// quiet `NaN` maps to `i64::MAX`, strictly above `+INF`).
#[inline]
pub fn f64_to_ord_key(v: f64) -> i64 {
    if v.is_nan() {
        return i64::MAX;
    }
    let norm = if v == 0.0 { 0.0 } else { v };
    let bits = norm.to_bits();
    if (bits >> 63) == 0 {
        bits as i64
    } else {
        (bits ^ 0x7fff_ffff_ffff_ffff) as i64
    }
}

const MAX_NON_NAN_ORD_KEY: i64 = 0x7ff0_0000_0000_0000; // f64_to_ord_key(f64::INFINITY)
const MIN_FINITE_INF_ORD_KEY: i64 = (0xfff0_0000_0000_0000u64 ^ 0x7fff_ffff_ffff_ffff) as i64; // f64_to_ord_key(f64::NEG_INFINITY)

#[inline]
fn next_up_f64(v: f64) -> f64 {
    if v.is_nan() || v == f64::INFINITY {
        return v;
    }
    if v == 0.0 {
        return f64::from_bits(1);
    }
    let bits = v.to_bits();
    if v > 0.0 {
        f64::from_bits(bits + 1)
    } else {
        f64::from_bits(bits - 1)
    }
}

#[inline]
fn next_down_f64(v: f64) -> f64 {
    if v.is_nan() || v == f64::NEG_INFINITY {
        return v;
    }
    if v == 0.0 {
        return -f64::from_bits(1);
    }
    let bits = v.to_bits();
    if v > 0.0 {
        f64::from_bits(bits - 1)
    } else {
        f64::from_bits(bits + 1)
    }
}

#[inline]
fn next_up_f32(v: f32) -> f32 {
    if v.is_nan() || v == f32::INFINITY {
        return v;
    }
    if v == 0.0 {
        return f32::from_bits(1);
    }
    let bits = v.to_bits();
    if v > 0.0 {
        f32::from_bits(bits + 1)
    } else {
        f32::from_bits(bits - 1)
    }
}

#[inline]
fn next_down_f32(v: f32) -> f32 {
    if v.is_nan() || v == f32::NEG_INFINITY {
        return v;
    }
    if v == 0.0 {
        return -f32::from_bits(1);
    }
    let bits = v.to_bits();
    if v > 0.0 {
        f32::from_bits(bits - 1)
    } else {
        f32::from_bits(bits + 1)
    }
}

// --- Parsing Group 3 literals at build time ----------------------------------

struct ParsedTerm<'a> {
    dt_iri: Option<&'a str>,
    val: TypedVal,
}

fn parse_group3_term(token: &str) -> ParsedTerm<'_> {
    let Some((body, suffix)) = crate::terms::literal_parts(token) else {
        return ParsedTerm {
            dt_iri: None,
            val: TypedVal::Opaque { dt_id: DT_UNKNOWN },
        };
    };
    let dt_iri = suffix.strip_prefix("^^<").and_then(|s| s.strip_suffix('>'));
    let class = value::classify(token);
    let val = match class {
        Class::Bool(b) => TypedVal::Bool(b),
        Class::Num(n) => match n.physical_parts() {
            Some((0, m, _, _, _)) => TypedVal::Int(m),
            Some((1, m, scale, _, _)) => TypedVal::Dec { mantissa: m, scale },
            Some((2 | 3, _, _, f, _)) => TypedVal::Float64(f),
            _ => TypedVal::Opaque { dt_id: DT_UNKNOWN },
        },
        Class::Time(t) => match t.epoch_micros_parts() {
            Some((_, micros, zoned)) => {
                let tz_offset_min = if !zoned {
                    TZ_UNZONED
                } else {
                    let lex: std::borrow::Cow<'_, str> = if body.contains('\\') {
                        std::borrow::Cow::Owned(crate::terms::unescape_literal(body))
                    } else {
                        std::borrow::Cow::Borrowed(body)
                    };
                    match value::split_timezone(&lex) {
                        Some((_, Some(mins))) => i16::try_from(mins).unwrap_or(0),
                        _ => 0,
                    }
                };
                TypedVal::EpochNanos {
                    micros,
                    tz_offset_min,
                }
            }
            None => TypedVal::Opaque { dt_id: DT_UNKNOWN },
        },
        _ => TypedVal::Opaque { dt_id: DT_UNKNOWN },
    };
    ParsedTerm { dt_iri, val }
}

// --- Value Page encoding & decoding (8 KiB, 512 slots) -----------------------

fn encode_value_page(entries: &[TypedEntry], dts: &DatatypeTable) -> Vec<u8> {
    debug_assert!(entries.len() <= SLOTS_PER_PAGE as usize);
    let n = entries.len();
    let mut payload = Vec::with_capacity(n * 12);
    let mut offsets = Vec::with_capacity(n);
    for e in entries {
        offsets.push(payload.len() as u16);
        let dt_bytes = e.dt_id.to_le_bytes();
        match e.val {
            TypedVal::Opaque { .. } => {
                payload.push(TAG_OPAQUE);
                payload.extend_from_slice(&dt_bytes);
            }
            TypedVal::Bool(false) => {
                payload.push(TAG_BOOL_FALSE);
                payload.extend_from_slice(&dt_bytes);
            }
            TypedVal::Bool(true) => {
                payload.push(TAG_BOOL_TRUE);
                payload.extend_from_slice(&dt_bytes);
            }
            TypedVal::Int(v) => match i64::try_from(v) {
                Ok(v64) => {
                    payload.push(TAG_INT64);
                    payload.extend_from_slice(&dt_bytes);
                    payload.extend_from_slice(&v64.to_le_bytes());
                }
                Err(_) => {
                    payload.push(TAG_INT128);
                    payload.extend_from_slice(&dt_bytes);
                    payload.extend_from_slice(&v.to_le_bytes());
                }
            },
            TypedVal::Dec { mantissa, scale } => match i64::try_from(mantissa) {
                Ok(m64) => {
                    payload.push(TAG_DEC64);
                    payload.extend_from_slice(&dt_bytes);
                    payload.extend_from_slice(&m64.to_le_bytes());
                    payload.push(scale);
                }
                Err(_) => {
                    payload.push(TAG_DEC128);
                    payload.extend_from_slice(&dt_bytes);
                    payload.extend_from_slice(&mantissa.to_le_bytes());
                    payload.push(scale);
                }
            },
            TypedVal::Float64(v) => {
                if dts.kind(e.dt_id) == DtKind::XsdFloat {
                    payload.push(TAG_F32);
                    payload.extend_from_slice(&dt_bytes);
                    payload.extend_from_slice(&(v as f32).to_bits().to_le_bytes());
                } else {
                    payload.push(TAG_F64);
                    payload.extend_from_slice(&dt_bytes);
                    payload.extend_from_slice(&v.to_bits().to_le_bytes());
                }
            }
            TypedVal::EpochNanos {
                micros,
                tz_offset_min,
            } => {
                payload.push(TAG_EPOCH);
                payload.extend_from_slice(&dt_bytes);
                payload.extend_from_slice(&micros.to_le_bytes());
                payload.extend_from_slice(&tz_offset_min.to_le_bytes());
            }
        }
    }

    let mut out = Vec::with_capacity(2 + n * 2 + payload.len());
    out.extend_from_slice(&(n as u16).to_le_bytes());
    for off in offsets {
        out.extend_from_slice(&off.to_le_bytes());
    }
    out.extend_from_slice(&payload);
    out
}

/// A decoded 8 KiB physical value page supporting O(1) slot random access.
struct ValuePage {
    raw: Vec<u8>,
    n_slots: u16,
}

impl ValuePage {
    fn parse(raw: Vec<u8>) -> Result<Self, FileError> {
        if raw.len() < 2 {
            return Err(FileError::Container("truncated VALUES page header"));
        }
        let n_slots = u16::from_le_bytes([raw[0], raw[1]]);
        let table_end = 2 + (n_slots as usize) * 2;
        if raw.len() < table_end {
            return Err(FileError::Container("truncated VALUES page offset table"));
        }
        Ok(ValuePage { raw, n_slots })
    }

    #[inline]
    fn get(&self, slot_in_page: usize) -> Option<TypedEntry> {
        if slot_in_page >= self.n_slots as usize {
            return None;
        }
        let n = self.n_slots as usize;
        let payload_base = 2 + n * 2;
        let off_pos = 2 + slot_in_page * 2;
        let rel_off = u16::from_le_bytes([self.raw[off_pos], self.raw[off_pos + 1]]) as usize;
        let pos = payload_base + rel_off;
        let rec = self.raw.get(pos..)?;
        let &tag_byte = rec.first()?;
        let dt_id = u16::from_le_bytes([*rec.get(1)?, *rec.get(2)?]);
        let body = &rec[3..];
        let val = match tag_byte {
            TAG_OPAQUE => TypedVal::Opaque { dt_id },
            TAG_BOOL_FALSE => TypedVal::Bool(false),
            TAG_BOOL_TRUE => TypedVal::Bool(true),
            TAG_INT64 => {
                let b: [u8; 8] = body.get(..8)?.try_into().ok()?;
                TypedVal::Int(i128::from(i64::from_le_bytes(b)))
            }
            TAG_INT128 => {
                let b: [u8; 16] = body.get(..16)?.try_into().ok()?;
                TypedVal::Int(i128::from_le_bytes(b))
            }
            TAG_DEC64 => {
                let b: [u8; 8] = body.get(..8)?.try_into().ok()?;
                let scale = *body.get(8)?;
                TypedVal::Dec {
                    mantissa: i128::from(i64::from_le_bytes(b)),
                    scale,
                }
            }
            TAG_DEC128 => {
                let b: [u8; 16] = body.get(..16)?.try_into().ok()?;
                let scale = *body.get(16)?;
                TypedVal::Dec {
                    mantissa: i128::from_le_bytes(b),
                    scale,
                }
            }
            TAG_F32 => {
                let b: [u8; 4] = body.get(..4)?.try_into().ok()?;
                TypedVal::Float64(f64::from(f32::from_bits(u32::from_le_bytes(b))))
            }
            TAG_F64 => {
                let b: [u8; 8] = body.get(..8)?.try_into().ok()?;
                TypedVal::Float64(f64::from_bits(u64::from_le_bytes(b)))
            }
            TAG_EPOCH => {
                let mb: [u8; 8] = body.get(..8)?.try_into().ok()?;
                let tb: [u8; 2] = body.get(8..10)?.try_into().ok()?;
                TypedVal::EpochNanos {
                    micros: i64::from_le_bytes(mb),
                    tz_offset_min: i16::from_le_bytes(tb),
                }
            }
            _ => return None,
        };
        Some(TypedEntry { val, dt_id })
    }
}

// --- Value-Sorted Predicate Tile encoding & decoding (~16 KiB) ---------------

#[derive(Clone, Copy)]
struct PredValueRow {
    family: ValueFamily,
    sub_order: u8,
    flag_bit: u8,
    key: i64,
    subj_id: u32,
    obj_id: u32,
}

fn classify_entry_for_tile(
    entry: TypedEntry,
    dts: &DatatypeTable,
) -> Option<(ValueFamily, u8, u8, i64)> {
    let dt_kind = dts.kind(entry.dt_id);
    match entry.val {
        TypedVal::Int(v) => {
            let bit = if i64::try_from(v).is_ok() {
                ZM_NUM_INT64
            } else {
                ZM_NUM_INT128
            };
            Some((ValueFamily::Numeric, 0, bit, f64_to_ord_key(v as f64)))
        }
        TypedVal::Dec { mantissa, scale } => {
            let f = Num::from_decimal(mantissa, scale).double_val();
            Some((ValueFamily::Numeric, 0, ZM_NUM_DEC, f64_to_ord_key(f)))
        }
        TypedVal::Float64(v) => {
            let mut flag = if dt_kind == DtKind::XsdFloat {
                ZM_HAS_FLOAT
            } else {
                ZM_NUM_DOUBLE
            };
            if v.is_nan() {
                flag |= ZM_HAS_NAN;
            }
            Some((ValueFamily::Numeric, 0, flag, f64_to_ord_key(v)))
        }
        TypedVal::EpochNanos {
            micros,
            tz_offset_min,
        } => {
            let is_date = dt_kind == DtKind::XsdDate;
            let sub = if is_date { 0 } else { 1 };
            let mut flag = if is_date { ZM_DATE } else { ZM_DATETIME };
            if tz_offset_min == TZ_UNZONED {
                flag |= ZM_UNZONED;
            } else {
                flag |= ZM_ZONED;
            }
            Some((ValueFamily::DateTime, sub, flag, micros))
        }
        TypedVal::Bool(b) => Some((ValueFamily::Bool, 0, 0, i64::from(b))),
        TypedVal::Opaque { .. } => None,
    }
}

fn encode_value_tile(rows: &[PredValueRow]) -> Vec<u8> {
    let n = rows.len();
    let mut out = Vec::with_capacity(4 + n * 16);
    out.extend_from_slice(&(n as u32).to_le_bytes());
    for r in rows {
        out.extend_from_slice(&r.key.to_le_bytes());
    }
    for r in rows {
        out.extend_from_slice(&r.subj_id.to_le_bytes());
    }
    for r in rows {
        out.extend_from_slice(&r.obj_id.to_le_bytes());
    }
    out
}

struct DecodedValueTile {
    keys: Vec<i64>,
    subjs: Vec<u32>,
    objs: Vec<u32>,
}

impl DecodedValueTile {
    fn parse(raw: &[u8]) -> Result<Self, FileError> {
        if raw.len() < 4 {
            return Err(FileError::Container("truncated VALUES tile header"));
        }
        let n = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
        let expected = 4usize
            .checked_add(
                n.checked_mul(16)
                    .ok_or(FileError::Container("VALUES tile overflow"))?,
            )
            .ok_or(FileError::Container("VALUES tile overflow"))?;
        if raw.len() != expected {
            return Err(FileError::Container("VALUES tile length mismatch"));
        }
        let mut keys = Vec::with_capacity(n);
        let mut pos = 4usize;
        for _ in 0..n {
            let b: [u8; 8] = raw[pos..pos + 8].try_into().unwrap();
            keys.push(i64::from_le_bytes(b));
            pos += 8;
        }
        let mut subjs = Vec::with_capacity(n);
        for _ in 0..n {
            let b: [u8; 4] = raw[pos..pos + 4].try_into().unwrap();
            subjs.push(u32::from_le_bytes(b));
            pos += 4;
        }
        let mut objs = Vec::with_capacity(n);
        for _ in 0..n {
            let b: [u8; 4] = raw[pos..pos + 4].try_into().unwrap();
            objs.push(u32::from_le_bytes(b));
            pos += 4;
        }
        Ok(DecodedValueTile { keys, subjs, objs })
    }
}

// --- VALUES_LEAVES & tag::VALUES serialization -------------------------------

#[derive(Debug, Clone)]
struct SectionPageRoot {
    term_count: u32,
    groups: GroupCounts,
    n_pages: u32,
    /// `(LeafRef in VALUES_LEAVES, base_data_off in VALUES_DATA)`
    leaves: Vec<(LeafRef, u64)>,
}

#[derive(Debug, Clone)]
struct ZmLeafDir {
    leaf: LeafRef,
    min_pred: u32,
    max_pred: u32,
    base_data_off: u64,
}

#[derive(Debug, Clone)]
struct ValuesRoot {
    dts: DatatypeTable,
    sections: [SectionPageRoot; 3],
    opaque_preds: Vec<u32>,
    zm_leaves: Vec<ZmLeafDir>,
}

fn encode_page_clen_leaf(clens: &[u32]) -> Vec<u8> {
    let mut out = Vec::with_capacity(clens.len() * 3);
    for &c in clens {
        write_uvarint(&mut out, u64::from(c));
    }
    out
}

fn decode_page_clen_leaf(bytes: &[u8], n: usize) -> Result<Vec<u32>, FileError> {
    let mut out = Vec::with_capacity(n);
    let mut pos = 0usize;
    for _ in 0..n {
        let (v, used) = read_uvarint(
            bytes
                .get(pos..)
                .ok_or(FileError::Container("truncated VALUES page-length leaf"))?,
        )
        .ok_or(FileError::Container("malformed VALUES page-length varint"))?;
        let c = u32::try_from(v).map_err(|_| FileError::Container("VALUES page clen overflow"))?;
        out.push(c);
        pos += used;
    }
    Ok(out)
}

fn encode_zm_leaf(zms: &[ValueZoneMap]) -> Vec<u8> {
    let mut out = Vec::with_capacity(zms.len() * 26);
    let mut prev_pred = 0u32;
    for z in zms {
        write_uvarint(&mut out, u64::from(z.pred_id - prev_pred));
        prev_pred = z.pred_id;
        out.push(z.family as u8);
        out.push(z.flags);
        out.extend_from_slice(&z.min_key.to_le_bytes());
        out.extend_from_slice(&z.max_key.to_le_bytes());
        write_uvarint(&mut out, u64::from(z.stored_len));
        write_uvarint(&mut out, u64::from(z.row_count));
    }
    out
}

fn decode_zm_leaf(
    bytes: &[u8],
    n: usize,
    base_data_off: u64,
) -> Result<Vec<ValueZoneMap>, FileError> {
    let mut out = Vec::with_capacity(n);
    let mut pos = 0usize;
    let mut pred_id = 0u32;
    let mut data_off = base_data_off;
    for _ in 0..n {
        let (dp, u1) = read_uvarint(
            bytes
                .get(pos..)
                .ok_or(FileError::Container("truncated VALUES zone-map leaf"))?,
        )
        .ok_or(FileError::Container("malformed VALUES zone-map pred delta"))?;
        pos += u1;
        pred_id = pred_id
            .checked_add(u32::try_from(dp).map_err(|_| FileError::Container("pred_id overflow"))?)
            .ok_or(FileError::Container("pred_id overflow"))?;
        let header = bytes
            .get(pos..pos + 18)
            .ok_or(FileError::Container("truncated VALUES zone-map entry"))?;
        let family = ValueFamily::from_u8(header[0])
            .ok_or(FileError::Container("unknown ValueFamily in VALUES_LEAVES"))?;
        let flags = header[1];
        let min_key = i64::from_le_bytes(header[2..10].try_into().unwrap());
        let max_key = i64::from_le_bytes(header[10..18].try_into().unwrap());
        pos += 18;
        let (slen, u2) = read_uvarint(
            bytes
                .get(pos..)
                .ok_or(FileError::Container("truncated VALUES zone-map stored_len"))?,
        )
        .ok_or(FileError::Container("malformed VALUES zone-map stored_len"))?;
        pos += u2;
        let (rcnt, u3) = read_uvarint(
            bytes
                .get(pos..)
                .ok_or(FileError::Container("truncated VALUES zone-map row_count"))?,
        )
        .ok_or(FileError::Container("malformed VALUES zone-map row_count"))?;
        pos += u3;
        let stored_len =
            u32::try_from(slen).map_err(|_| FileError::Container("VALUES stored_len overflow"))?;
        let row_count =
            u32::try_from(rcnt).map_err(|_| FileError::Container("VALUES row_count overflow"))?;
        out.push(ValueZoneMap {
            pred_id,
            family,
            flags,
            min_key,
            max_key,
            data_off,
            stored_len,
            row_count,
        });
        data_off += u64::from(stored_len);
    }
    Ok(out)
}

fn encode_values_root(root: &ValuesRoot) -> Vec<u8> {
    let mut out = Vec::new();
    out.push(FORMAT_VERSION_BYTE);
    // 1. DatatypeTable
    write_uvarint(&mut out, root.dts.iris.len() as u64);
    for iri in &root.dts.iris {
        write_uvarint(&mut out, iri.len() as u64);
        out.extend_from_slice(iri.as_bytes());
    }
    // 2. Three node sections [0, 1, 2]
    for sec in &root.sections {
        write_uvarint(&mut out, u64::from(sec.term_count));
        for &g in &sec.groups.0 {
            write_uvarint(&mut out, g);
        }
        write_uvarint(&mut out, u64::from(sec.n_pages));
        write_uvarint(&mut out, sec.leaves.len() as u64);
        for (l, base_off) in &sec.leaves {
            write_uvarint(&mut out, l.first as u64);
            write_uvarint(&mut out, l.n as u64);
            write_uvarint(&mut out, l.off);
            write_uvarint(&mut out, l.len);
            write_uvarint(&mut out, *base_off);
        }
    }
    // 3. Predicates carrying any Opaque Group 3 literal
    write_uvarint(&mut out, root.opaque_preds.len() as u64);
    let mut prev_p = 0u32;
    for &p in &root.opaque_preds {
        write_uvarint(&mut out, u64::from(p - prev_p));
        prev_p = p;
    }
    // 4. Zone-map leaf directory
    write_uvarint(&mut out, root.zm_leaves.len() as u64);
    for zl in &root.zm_leaves {
        write_uvarint(&mut out, zl.leaf.first as u64);
        write_uvarint(&mut out, zl.leaf.n as u64);
        write_uvarint(&mut out, zl.leaf.off);
        write_uvarint(&mut out, zl.leaf.len);
        write_uvarint(&mut out, u64::from(zl.min_pred));
        write_uvarint(&mut out, u64::from(zl.max_pred));
        write_uvarint(&mut out, zl.base_data_off);
    }
    out
}

fn decode_values_root(bytes: &[u8]) -> Result<ValuesRoot, FileError> {
    let mut pos = 0usize;
    let next_uv = |pos: &mut usize| -> Result<u64, FileError> {
        let (v, u) = read_uvarint(
            bytes
                .get(*pos..)
                .ok_or(FileError::Container("truncated tag::VALUES root"))?,
        )
        .ok_or(FileError::Container("malformed varint in tag::VALUES"))?;
        *pos += u;
        Ok(v)
    };
    let next_u32 = |pos: &mut usize| -> Result<u32, FileError> {
        u32::try_from(next_uv(pos)?).map_err(|_| FileError::Container("tag::VALUES u32 overflow"))
    };

    let &ver = bytes
        .first()
        .ok_or(FileError::Container("empty tag::VALUES root"))?;
    if ver != FORMAT_VERSION_BYTE {
        return Err(FileError::Container("unsupported tag::VALUES version"));
    }
    pos += 1;

    let dt_count = usize::try_from(next_uv(&mut pos)?)
        .map_err(|_| FileError::Container("tag::VALUES dt_count overflow"))?;
    if dt_count > u16::MAX as usize {
        return Err(FileError::Container("tag::VALUES dt_count exceeds u16"));
    }
    let mut iris = Vec::with_capacity(dt_count);
    for _ in 0..dt_count {
        let len = usize::try_from(next_uv(&mut pos)?)
            .map_err(|_| FileError::Container("tag::VALUES IRI len overflow"))?;
        let end =
            pos.checked_add(len)
                .filter(|&e| e <= bytes.len())
                .ok_or(FileError::Container(
                    "truncated datatype IRI in tag::VALUES",
                ))?;
        let s = std::str::from_utf8(&bytes[pos..end])
            .map_err(|_| FileError::Container("invalid UTF-8 datatype IRI in tag::VALUES"))?;
        iris.push(s.to_string());
        pos = end;
    }
    let dts = DatatypeTable::from_sorted(iris);

    let mut sections: [SectionPageRoot; 3] = std::array::from_fn(|_| SectionPageRoot {
        term_count: 0,
        groups: GroupCounts::default(),
        n_pages: 0,
        leaves: Vec::new(),
    });
    for sec in &mut sections {
        sec.term_count = next_u32(&mut pos)?;
        for g in &mut sec.groups.0 {
            *g = next_uv(&mut pos)?;
        }
        sec.n_pages = next_u32(&mut pos)?;
        let n_leaves = usize::try_from(next_uv(&mut pos)?)
            .map_err(|_| FileError::Container("tag::VALUES page leaf count overflow"))?;
        sec.leaves.reserve(n_leaves);
        for _ in 0..n_leaves {
            let first = usize::try_from(next_uv(&mut pos)?)
                .map_err(|_| FileError::Container("tag::VALUES leaf.first overflow"))?;
            let n = usize::try_from(next_uv(&mut pos)?)
                .map_err(|_| FileError::Container("tag::VALUES leaf.n overflow"))?;
            let off = next_uv(&mut pos)?;
            let len = next_uv(&mut pos)?;
            let base_off = next_uv(&mut pos)?;
            sec.leaves.push((LeafRef { first, n, off, len }, base_off));
        }
    }

    let n_opaque = usize::try_from(next_uv(&mut pos)?)
        .map_err(|_| FileError::Container("tag::VALUES opaque count overflow"))?;
    let mut opaque_preds = Vec::with_capacity(n_opaque);
    let mut prev_p = 0u32;
    for _ in 0..n_opaque {
        let dp = next_u32(&mut pos)?;
        prev_p = prev_p
            .checked_add(dp)
            .ok_or(FileError::Container("tag::VALUES opaque pred overflow"))?;
        opaque_preds.push(prev_p);
    }

    let n_zml = usize::try_from(next_uv(&mut pos)?)
        .map_err(|_| FileError::Container("tag::VALUES zm leaf count overflow"))?;
    let mut zm_leaves = Vec::with_capacity(n_zml);
    for _ in 0..n_zml {
        let first = usize::try_from(next_uv(&mut pos)?)
            .map_err(|_| FileError::Container("tag::VALUES zm first overflow"))?;
        let n = usize::try_from(next_uv(&mut pos)?)
            .map_err(|_| FileError::Container("tag::VALUES zm n overflow"))?;
        let off = next_uv(&mut pos)?;
        let len = next_uv(&mut pos)?;
        let min_pred = next_u32(&mut pos)?;
        let max_pred = next_u32(&mut pos)?;
        let base_data_off = next_uv(&mut pos)?;
        zm_leaves.push(ZmLeafDir {
            leaf: LeafRef { first, n, off, len },
            min_pred,
            max_pred,
            base_data_off,
        });
    }

    Ok(ValuesRoot {
        dts,
        sections,
        opaque_preds,
        zm_leaves,
    })
}

// --- Build-time derivation from v06::Parts -----------------------------------

#[cfg(feature = "parallel")]
fn par_map<T: Sync, R: Send>(v: &[T], f: impl Fn(&T) -> R + Sync + Send) -> Vec<R> {
    use rayon::prelude::*;
    v.par_iter().map(f).collect()
}
#[cfg(not(feature = "parallel"))]
fn par_map<T: Sync, R: Send>(v: &[T], f: impl Fn(&T) -> R + Sync + Send) -> Vec<R> {
    v.iter().map(f).collect()
}

/// Decode all Group 3 (`G_TYPED`) term strings of dictionary section `si` in
/// exact section-local ID order (`text_end() + 1 ..= lit_end()`), reading ONLY
/// the dictionary chunks that overlap Group 3.
fn read_section_typed_terms(
    parts: &Parts,
    input: &dyn RangeReader,
    si: usize,
) -> Result<Vec<String>, FileError> {
    let sec = &parts.dict[si];
    let g_start = sec.groups.text_end() + 1;
    let g_end = sec.groups.lit_end();
    if g_start > g_end || sec.chunks.is_empty() {
        return Ok(Vec::new());
    }
    let n_typed = (g_end - g_start + 1) as usize;
    let ri = u64::from(sec.restart_interval).max(1);
    let chunk_of = |local_1based: u32| -> usize {
        let idx0 = u64::from(local_1based - 1);
        sec.chunks
            .partition_point(|(c, _)| c.first_run * ri <= idx0)
            .saturating_sub(1)
    };
    let c0 = chunk_of(g_start);
    let c1 = chunk_of(g_end);

    let ranges: Vec<(u64, u64)> = sec.chunks[c0..=c1]
        .iter()
        .map(|(c, off)| (*off, c.clen))
        .collect();
    let blobs = input.read_many(&ranges)?;
    let bodies: Vec<Result<Vec<u8>, FileError>> =
        par_map(&blobs, |b| decompress(parts.dict_codec, b));

    let mut out = Vec::with_capacity(n_typed);
    for (rel_ci, body_res) in bodies.into_iter().enumerate() {
        let body = body_res?;
        let ci = c0 + rel_ci;
        let mut cur_id = (sec.chunks[ci].0.first_run * ri) as u32 + 1;
        let mut pos = 0usize;
        let mut buf: Vec<u8> = Vec::new();
        while pos < body.len() {
            let (shared, n1) = read_uvarint(&body[pos..])
                .ok_or(FileError::Container("malformed Group 3 dict chunk"))?;
            let (suf, n2) = read_uvarint(
                body.get(pos + n1..)
                    .ok_or(FileError::Container("malformed Group 3 dict chunk"))?,
            )
            .ok_or(FileError::Container("malformed Group 3 dict chunk"))?;
            let start = pos + n1 + n2;
            let end = start
                .checked_add(suf as usize)
                .filter(|&e| e <= body.len())
                .ok_or(FileError::Container("malformed Group 3 dict chunk"))?;
            if shared as usize > buf.len() {
                return Err(FileError::Container("malformed Group 3 front-coding"));
            }
            buf.truncate(shared as usize);
            buf.extend_from_slice(&body[start..end]);
            if cur_id >= g_start && cur_id <= g_end {
                let s = std::str::from_utf8(&buf)
                    .map_err(|_| FileError::Container("non-UTF-8 literal in dictionary"))?;
                out.push(s.to_string());
            }
            cur_id += 1;
            pos = end;
        }
    }
    if out.len() != n_typed {
        return Err(FileError::Container(
            "decoded Group 3 term count does not match GroupCounts",
        ));
    }
    Ok(out)
}

fn decode_index_tile(codec: u8, stored: &[u8]) -> Result<Vec<(u32, u32, u32)>, FileError> {
    let body = decompress(codec, stored)?;
    let block = TripleBlock::parse(&body)
        .map_err(|_| FileError::Container("permutation tile does not decode"))?;
    let rows = block.triples();
    if rows.len() as u64 != block.zone().count as u64 {
        return Err(FileError::Container("permutation tile count mismatch"));
    }
    Ok(rows)
}

fn flush_predicate_tiles(
    pred_id: u32,
    mut rows: Vec<PredValueRow>,
    block_codec: u8,
    sink: &mut Sink,
    data_len: &mut u64,
    data_max_raw: &mut u64,
    zone_maps: &mut Vec<ValueZoneMap>,
) -> Result<(), FileError> {
    if rows.is_empty() {
        return Ok(());
    }
    rows.sort_unstable_by(|a, b| {
        (a.family, a.sub_order, a.key, a.subj_id, a.obj_id).cmp(&(
            b.family,
            b.sub_order,
            b.key,
            b.subj_id,
            b.obj_id,
        ))
    });

    // Cut into contiguous runs sharing `(family, sub_order)` so `xsd:date` and
    // `xsd:dateTime` never mix in one tile, then slice into VALUE_TILE_ROWS blocks.
    let mut slices: Vec<&[PredValueRow]> = Vec::new();
    let mut i = 0usize;
    while i < rows.len() {
        let fam = rows[i].family;
        let sub = rows[i].sub_order;
        let mut j = i + 1;
        while j < rows.len() && rows[j].family == fam && rows[j].sub_order == sub {
            j += 1;
        }
        for chunk in rows[i..j].chunks(VALUE_TILE_ROWS) {
            slices.push(chunk);
        }
        i = j;
    }

    let encoded: Vec<(Vec<u8>, u64)> = par_map(&slices, |chunk| {
        let raw = encode_value_tile(chunk);
        let raw_len = raw.len() as u64;
        (compress(block_codec, &raw), raw_len)
    });

    for (chunk, (comp, raw_len)) in slices.into_iter().zip(encoded) {
        *data_max_raw = (*data_max_raw).max(raw_len);
        let flags = chunk.iter().fold(0u8, |acc, r| acc | r.flag_bit);
        let min_key = chunk.first().unwrap().key;
        let max_key = chunk.last().unwrap().key;
        let stored_len = u32::try_from(comp.len())
            .map_err(|_| FileError::Container("VALUES tile compressed size overflows u32"))?;
        zone_maps.push(ValueZoneMap {
            pred_id,
            family: chunk[0].family,
            flags,
            min_key,
            max_key,
            data_off: *data_len,
            stored_len,
            row_count: chunk.len() as u32,
        });
        sink.write(&comp)?;
        *data_len += u64::from(stored_len);
    }
    Ok(())
}

/// Derive `VALUES` (`tag::VALUES`, `VALUES_LEAVES`, `VALUES_DATA`) from `parts`
/// and append `VALUES_DATA` onto `Extras` so both in-memory and external builds
/// stream identical bytes into the `0x08` file.
pub(crate) fn derive_for_v06(
    parts: &Parts,
    input: &dyn RangeReader,
    spill_dir: &Path,
    internal_codec: u8,
) -> Result<(Parts, Extras), FileError> {
    let raw_terms: [Vec<String>; 3] = [
        read_section_typed_terms(parts, input, 0)?,
        read_section_typed_terms(parts, input, 1)?,
        read_section_typed_terms(parts, input, 2)?,
    ];

    // 1. Parse all Group 3 literals and build sorted u16 DatatypeTable.
    let mut unique_dts: Vec<String> = Vec::new();
    let mut parsed_secs: [Vec<(Option<String>, TypedVal)>; 3] =
        [Vec::new(), Vec::new(), Vec::new()];
    for si in 0..3 {
        let mut vec = Vec::with_capacity(raw_terms[si].len());
        for tok in &raw_terms[si] {
            let p = parse_group3_term(tok);
            let dt_owned = p.dt_iri.map(str::to_string);
            if let Some(ref d) = dt_owned {
                unique_dts.push(d.clone());
            }
            vec.push((dt_owned, p.val));
        }
        parsed_secs[si] = vec;
    }
    drop(raw_terms);
    unique_dts.sort();
    unique_dts.dedup();
    // Cap at 65,534 so DT_UNKNOWN (65,535) stays reserved; any excess datatypes
    // degrade gracefully to Opaque(DT_UNKNOWN) dictionary fallback.
    if unique_dts.len() >= u16::MAX as usize {
        unique_dts.truncate(u16::MAX as usize - 1);
    }
    let dts = DatatypeTable::from_sorted(unique_dts);

    let entries_secs: [Vec<TypedEntry>; 3] = std::array::from_fn(|si| {
        parsed_secs[si]
            .iter()
            .map(|(dt_opt, val)| {
                let dt_id = dt_opt
                    .as_deref()
                    .and_then(|iri| dts.id_of(iri))
                    .unwrap_or(DT_UNKNOWN);
                let final_val = match *val {
                    TypedVal::Opaque { .. } => TypedVal::Opaque { dt_id },
                    _ if dt_id == DT_UNKNOWN && dt_opt.is_some() => {
                        TypedVal::Opaque { dt_id: DT_UNKNOWN }
                    }
                    other => other,
                };
                TypedEntry {
                    val: final_val,
                    dt_id,
                }
            })
            .collect()
    });
    drop(parsed_secs);

    // Size estimate for choosing RAM vs scratch-file Sink.
    let total_typed: u64 = entries_secs.iter().map(|v| v.len() as u64).sum();
    let est_bytes = total_typed * 16 + parts.quad_count * 12;
    let in_memory = est_bytes <= SINK_MEM_LIMIT_BYTES;
    let nonce = std::process::id();
    let mut sink = Sink::new(
        in_memory,
        spill_dir,
        &format!("rete-v06-values-{nonce}.bin"),
    )?;
    let mut data_len = 0u64;
    let mut data_max_raw = 0u64;

    // 2. Encode 8 KiB Value Pages (512 slots/page) for sections [0, 1, 2].
    let mut sec_page_clens: [Vec<u32>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    let mut sec_page_base_off = [0u64; 3];
    for si in 0..3 {
        sec_page_base_off[si] = data_len;
        let entries = &entries_secs[si];
        if entries.is_empty() {
            continue;
        }
        let page_slices: Vec<&[TypedEntry]> = entries.chunks(SLOTS_PER_PAGE as usize).collect();
        let encoded_pages: Vec<(Vec<u8>, u64)> = par_map(&page_slices, |slice| {
            let raw = encode_value_page(slice, &dts);
            let raw_len = raw.len() as u64;
            (compress(parts.block_codec, &raw), raw_len)
        });
        sec_page_clens[si].reserve(encoded_pages.len());
        for (comp, raw_len) in encoded_pages {
            data_max_raw = data_max_raw.max(raw_len);
            let clen = u32::try_from(comp.len())
                .map_err(|_| FileError::Container("VALUES page clen overflows u32"))?;
            sink.write(&comp)?;
            data_len += u64::from(clen);
            sec_page_clens[si].push(clen);
        }
    }

    // 3. Build Per-Predicate Value-Sorted Tiles & ValueZoneMaps from default graph.
    let n_shared = u32::try_from(parts.dict[0].term_count)
        .map_err(|_| FileError::Container("typed values require u32 shared term count"))?;
    let g_shared_start = parts.dict[0].groups.text_end() + 1;
    let g_shared_end = parts.dict[0].groups.lit_end();
    let g_obj_start = parts.dict[2].groups.text_end() + 1;
    let g_obj_end = parts.dict[2].groups.lit_end();

    let lookup_obj = |obj_id: u32| -> Option<TypedEntry> {
        if obj_id == 0 {
            return None;
        }
        if obj_id <= n_shared {
            if obj_id >= g_shared_start && obj_id <= g_shared_end {
                return entries_secs[0]
                    .get((obj_id - g_shared_start) as usize)
                    .copied();
            }
            None
        } else {
            let local = obj_id - n_shared;
            if local >= g_obj_start && local <= g_obj_end {
                return entries_secs[2].get((local - g_obj_start) as usize).copied();
            }
            None
        }
    };

    let mut zone_maps: Vec<ValueZoneMap> = Vec::new();
    let mut opaque_preds: Vec<u32> = Vec::new();

    if let Some(pos_perm) = parts
        .index
        .iter()
        .find(|p| p.si == IndexPermutation::Pos.section_index())
    {
        // Streaming single-predicate-at-a-time scan over POS!
        let mut cur_pred = 0u32;
        let mut cur_rows: Vec<PredValueRow> = Vec::new();
        let mut cur_has_opaque = false;

        for tile_batch in pos_perm.tiles.chunks(128) {
            let ranges: Vec<(u64, u64)> =
                tile_batch.iter().map(|(t, off)| (*off, t.clen)).collect();
            let blobs = input.read_many(&ranges)?;
            let decoded = par_map(&blobs, |b| decode_index_tile(parts.block_codec, b));
            for rows_res in decoded {
                for (p, o, s) in rows_res? {
                    if p != cur_pred {
                        if cur_pred != 0 {
                            if cur_has_opaque {
                                opaque_preds.push(cur_pred);
                            }
                            flush_predicate_tiles(
                                cur_pred,
                                std::mem::take(&mut cur_rows),
                                parts.block_codec,
                                &mut sink,
                                &mut data_len,
                                &mut data_max_raw,
                                &mut zone_maps,
                            )?;
                        }
                        cur_pred = p;
                        cur_has_opaque = false;
                    }
                    if let Some(entry) = lookup_obj(o) {
                        match classify_entry_for_tile(entry, &dts) {
                            Some((family, sub_order, flag_bit, key)) => {
                                cur_rows.push(PredValueRow {
                                    family,
                                    sub_order,
                                    flag_bit,
                                    key,
                                    subj_id: s,
                                    obj_id: o,
                                });
                            }
                            None => {
                                cur_has_opaque = true;
                            }
                        }
                    }
                }
            }
        }
        if cur_pred != 0 {
            if cur_has_opaque {
                opaque_preds.push(cur_pred);
            }
            flush_predicate_tiles(
                cur_pred,
                cur_rows,
                parts.block_codec,
                &mut sink,
                &mut data_len,
                &mut data_max_raw,
                &mut zone_maps,
            )?;
        }
    } else if let Some(any_perm) = parts.index.first() {
        // Fallback when built without POS (e.g. `--permutations spo`): group by p.
        let perm = crate::index::ALL_PERMS[any_perm.si];
        let mut by_pred: std::collections::BTreeMap<u32, (bool, Vec<PredValueRow>)> =
            std::collections::BTreeMap::new();
        for tile_batch in any_perm.tiles.chunks(128) {
            let ranges: Vec<(u64, u64)> =
                tile_batch.iter().map(|(t, off)| (*off, t.clen)).collect();
            let blobs = input.read_many(&ranges)?;
            let decoded = par_map(&blobs, |b| decode_index_tile(parts.block_codec, b));
            for rows_res in decoded {
                for (a, b, c) in rows_res? {
                    let (s, p, o) = perm.back((a, b, c));
                    if let Some(entry) = lookup_obj(o) {
                        let slot = by_pred.entry(p).or_insert_with(|| (false, Vec::new()));
                        match classify_entry_for_tile(entry, &dts) {
                            Some((family, sub_order, flag_bit, key)) => {
                                slot.1.push(PredValueRow {
                                    family,
                                    sub_order,
                                    flag_bit,
                                    key,
                                    subj_id: s,
                                    obj_id: o,
                                });
                            }
                            None => slot.0 = true,
                        }
                    }
                }
            }
        }
        for (p, (has_op, rows)) in by_pred {
            if has_op {
                opaque_preds.push(p);
            }
            flush_predicate_tiles(
                p,
                rows,
                parts.block_codec,
                &mut sink,
                &mut data_len,
                &mut data_max_raw,
                &mut zone_maps,
            )?;
        }
    }

    sink.flush()?;

    // 4. Cut VALUES_LEAVES leaves and encode tag::VALUES unit root.
    let mut leaves_bytes = Vec::new();
    let mut leaves_max_raw = 0u64;

    let mut sec_roots: [SectionPageRoot; 3] = [
        SectionPageRoot {
            term_count: u32::try_from(parts.dict[0].term_count)
                .map_err(|_| FileError::Container("typed values require u32 section term count"))?,
            groups: parts.dict[0].groups,
            n_pages: sec_page_clens[0].len() as u32,
            leaves: Vec::new(),
        },
        SectionPageRoot {
            term_count: u32::try_from(parts.dict[1].term_count)
                .map_err(|_| FileError::Container("typed values require u32 section term count"))?,
            groups: parts.dict[1].groups,
            n_pages: sec_page_clens[1].len() as u32,
            leaves: Vec::new(),
        },
        SectionPageRoot {
            term_count: u32::try_from(parts.dict[2].term_count)
                .map_err(|_| FileError::Container("typed values require u32 section term count"))?,
            groups: parts.dict[2].groups,
            n_pages: sec_page_clens[2].len() as u32,
            leaves: Vec::new(),
        },
    ];

    // ~1024 page clens per leaf (~2–3 KiB raw).
    const CLENS_PER_LEAF: usize = 1024;
    for si in 0..3 {
        let clens = &sec_page_clens[si];
        let mut cur_data_off = sec_page_base_off[si];
        let mut first = 0usize;
        for chunk in clens.chunks(CLENS_PER_LEAF) {
            let raw = encode_page_clen_leaf(chunk);
            leaves_max_raw = leaves_max_raw.max(raw.len() as u64);
            let stored = compress(internal_codec, &raw);
            let lref = LeafRef {
                first,
                n: chunk.len(),
                off: leaves_bytes.len() as u64,
                len: stored.len() as u64,
            };
            leaves_bytes.extend_from_slice(&stored);
            sec_roots[si].leaves.push((lref, cur_data_off));
            cur_data_off += chunk.iter().map(|&c| u64::from(c)).sum::<u64>();
            first += chunk.len();
        }
    }

    // ~160 ValueZoneMaps per leaf (~4 KiB raw).
    let zms_per_leaf = (VALUES_LEAF_TARGET_BYTES / 24).max(1);
    let mut zm_leaves = Vec::new();
    let mut first_zm = 0usize;
    for chunk in zone_maps.chunks(zms_per_leaf) {
        let raw = encode_zm_leaf(chunk);
        leaves_max_raw = leaves_max_raw.max(raw.len() as u64);
        let stored = compress(internal_codec, &raw);
        let lref = LeafRef {
            first: first_zm,
            n: chunk.len(),
            off: leaves_bytes.len() as u64,
            len: stored.len() as u64,
        };
        leaves_bytes.extend_from_slice(&stored);
        zm_leaves.push(ZmLeafDir {
            leaf: lref,
            min_pred: chunk.first().unwrap().pred_id,
            max_pred: chunk.last().unwrap().pred_id,
            base_data_off: chunk.first().unwrap().data_off,
        });
        first_zm += chunk.len();
    }

    let unit_root = encode_values_root(&ValuesRoot {
        dts,
        sections: sec_roots,
        opaque_preds,
        zm_leaves,
    });

    let mut extras = Extras::new(input.len());
    let data_offset = if data_len > 0 {
        extras.push(data_len, sink)
    } else {
        0
    };

    let mut derived = parts.clone();
    derived.values = Some(ValuesPart {
        unit_root,
        leaves_bytes,
        leaves_max_raw,
        data_range: ByteRange {
            offset: data_offset,
            len: data_len,
        },
        data_max_raw,
    });
    Ok((derived, extras))
}

// --- Query-Time Reader & Range Pushdown --------------------------------------

/// Constant value bound in a range predicate (`?v op C`).
#[derive(Debug, Clone)]
pub(crate) enum BoundConst {
    Num(Num),
    Time {
        is_date: bool,
        micros: i64,
        zoned: bool,
        temporal: Temporal,
    },
    Bool(bool),
}

/// One pushed-down comparison `?v op rhs` (`op` in `{Eq, Lt, Le, Gt, Ge}`).
#[derive(Debug, Clone)]
pub(crate) struct ValueBound {
    pub(crate) op: Op,
    pub(crate) rhs: BoundConst,
}

type KeyWindow = ((i64, i64), Option<(i64, i64)>);

impl ValueBound {
    /// Construct a pushable [`ValueBound`] from a SPARQL operator and classified constant.
    /// `Op::Ne` is intentionally declined because `"abc" != 100` is `true` on non-typed terms.
    pub(crate) fn from_class(op: Op, class: &Class) -> Option<Self> {
        if matches!(op, Op::Ne) {
            return None;
        }
        let rhs = match class {
            Class::Num(n) => BoundConst::Num(*n),
            Class::Time(t) => {
                let (is_date, micros, zoned) = t.epoch_micros_parts()?;
                BoundConst::Time {
                    is_date,
                    micros,
                    zoned,
                    temporal: *t,
                }
            }
            Class::Bool(b) => BoundConst::Bool(*b),
            _ => return None,
        };
        Some(ValueBound { op, rhs })
    }

    pub(crate) fn family(&self) -> ValueFamily {
        match self.rhs {
            BoundConst::Num(_) => ValueFamily::Numeric,
            BoundConst::Time { .. } => ValueFamily::DateTime,
            BoundConst::Bool(_) => ValueFamily::Bool,
        }
    }

    /// Sound `[lo_key, hi_key]` enclosure on `zm`'s `value_key` axis, plus
    /// `(strict_lo, strict_hi)` interior bounds inside which every row in `zm`
    /// is guaranteed to satisfy `self` without faulting its Value Page!
    fn key_window(&self, zm: &ValueZoneMap) -> Option<KeyWindow> {
        if zm.family != self.family() {
            return None;
        }
        match &self.rhs {
            BoundConst::Num(n) => {
                let d = n.double_val();
                if d.is_nan() {
                    // In SPARQL / XPath, NaN returns false for all of =, <, <=, >, >=.
                    return None;
                }
                let involves_f32 = n.is_float32() || (zm.flags & ZM_HAS_FLOAT != 0);
                let (lo_f, hi_f) = if involves_f32 {
                    let f32v = n.float_val();
                    let lo32 = f64::from(next_down_f32(f32v));
                    let hi32 = f64::from(next_up_f32(f32v));
                    (lo32.min(next_down_f64(d)), hi32.max(next_up_f64(d)))
                } else {
                    (next_down_f64(d), next_up_f64(d))
                };
                let k_lo = f64_to_ord_key(lo_f);
                let k_hi = f64_to_ord_key(hi_f);
                match self.op {
                    Op::Eq => Some(((k_lo, k_hi), None)),
                    Op::Gt | Op::Ge => {
                        let strict = k_hi
                            .checked_add(1)
                            .filter(|&s| s <= MAX_NON_NAN_ORD_KEY)
                            .map(|s| (s, MAX_NON_NAN_ORD_KEY));
                        Some(((k_lo, MAX_NON_NAN_ORD_KEY), strict))
                    }
                    Op::Lt | Op::Le => {
                        let strict = k_lo
                            .checked_sub(1)
                            .filter(|&s| s >= MIN_FINITE_INF_ORD_KEY)
                            .map(|s| (MIN_FINITE_INF_ORD_KEY, s));
                        Some(((MIN_FINITE_INF_ORD_KEY, k_hi), strict))
                    }
                    Op::Ne => None,
                }
            }
            BoundConst::Time {
                is_date,
                micros,
                zoned,
                ..
            } => {
                let req_flag = if *is_date { ZM_DATE } else { ZM_DATETIME };
                if zm.flags & req_flag == 0 {
                    return None;
                }
                let c = *micros;
                let has_same = if *zoned {
                    zm.flags & ZM_ZONED != 0
                } else {
                    zm.flags & ZM_UNZONED != 0
                };
                let has_opp = if *zoned {
                    zm.flags & ZM_UNZONED != 0
                } else {
                    zm.flags & ZM_ZONED != 0
                };
                let same_iv: Option<(i64, i64)> = has_same.then(|| match self.op {
                    Op::Eq => (c, c),
                    Op::Gt => (c.saturating_add(1), i64::MAX),
                    Op::Ge => (c, i64::MAX),
                    Op::Lt => (i64::MIN, c.saturating_sub(1)),
                    Op::Le => (i64::MIN, c),
                    Op::Ne => (1, 0),
                });
                let opp_iv: Option<(i64, i64)> = if !has_opp {
                    None
                } else {
                    match self.op {
                        Op::Eq | Op::Ne => None,
                        Op::Gt | Op::Ge => c
                            .checked_add(FOURTEEN_HOURS_MICROS)
                            .and_then(|x| x.checked_add(1))
                            .map(|lo| (lo, i64::MAX)),
                        Op::Lt | Op::Le => c
                            .checked_sub(FOURTEEN_HOURS_MICROS)
                            .and_then(|x| x.checked_sub(1))
                            .map(|hi| (i64::MIN, hi)),
                    }
                };
                let union = match (same_iv, opp_iv) {
                    (Some((a0, a1)), Some((b0, b1))) if a0 <= a1 && b0 <= b1 => {
                        (a0.min(b0), a1.max(b1))
                    }
                    (Some((a0, a1)), _) if a0 <= a1 => (a0, a1),
                    (_, Some((b0, b1))) if b0 <= b1 => (b0, b1),
                    _ => return None,
                };
                // Interior fast path: when !has_opp, `same_iv` is 100% exact on `micros`!
                // When both zoned & unzoned exist in the tile, `opp_iv` is a strict subset
                // of `same_iv`, so any key inside `opp_iv` satisfies BOTH zoned and unzoned!
                let strict = if !has_opp { same_iv } else { opp_iv };
                Some((union, strict))
            }
            BoundConst::Bool(b) => {
                let k = i64::from(*b);
                let iv = match self.op {
                    Op::Eq => (k, k),
                    Op::Gt => {
                        if *b {
                            return None;
                        }
                        (1, 1)
                    }
                    Op::Ge => (k, 1),
                    Op::Lt => {
                        if !*b {
                            return None;
                        }
                        (0, 0)
                    }
                    Op::Le => (0, k),
                    Op::Ne => return None,
                };
                Some((iv, Some(iv)))
            }
        }
    }

    /// Exact SPARQL §17.3 evaluation against a decoded [`TypedEntry`].
    #[inline]
    pub(crate) fn matches_entry(&self, entry: TypedEntry, dts: &DatatypeTable) -> bool {
        let Some(lhs) = entry.to_class(dts) else {
            return false;
        };
        match (&lhs, &self.rhs) {
            (Class::Num(a), BoundConst::Num(b)) => match a.cmp(b) {
                None => false,
                Some(ord) => cmp_matches(self.op, ord),
            },
            (Class::Time(a), BoundConst::Time { temporal: b, .. }) => match self.op {
                Op::Eq => a.equals(b) == Some(true),
                Op::Lt | Op::Le | Op::Gt | Op::Ge => match a.partial_cmp(b) {
                    None => false,
                    Some(ord) => cmp_matches(self.op, ord),
                },
                Op::Ne => false,
            },
            (Class::Bool(a), BoundConst::Bool(b)) => cmp_matches(self.op, a.cmp(b)),
            _ => false,
        }
    }
}

#[inline]
fn cmp_matches(op: Op, ord: Ordering) -> bool {
    match op {
        Op::Eq => ord == Ordering::Equal,
        Op::Ne => ord != Ordering::Equal,
        Op::Lt => ord == Ordering::Less,
        Op::Le => ord != Ordering::Greater,
        Op::Gt => ord == Ordering::Greater,
        Op::Ge => ord != Ordering::Less,
    }
}

struct PageCacheState {
    /// Decoded `(offset_in_values_data, compressed_len)` for each section's pages,
    /// populated lazily per leaf from `VALUES_LEAVES`.
    page_coords: [HashMap<usize, Vec<(u64, u32)>>; 3],
    pages: HashMap<(u8, u32), Arc<ValuePage>>,
    lru: VecDeque<(u8, u32)>,
    /// Cached decoded `ValueZoneMap` leaves from `VALUES_LEAVES`.
    zm_leaves: HashMap<usize, Arc<Vec<ValueZoneMap>>>,
}

/// Runtime reader for `0x08` `P_VALUES` sections (`tag::VALUES`,
/// `VALUES_LEAVES`, `VALUES_DATA`).
///
/// Opening a [`TypedValues`] parses only the in-memory `tag::VALUES` unit root
/// (zero extra `RangeReader` I/O at open time). Both `VALUES_LEAVES` directory
/// leaves and `VALUES_DATA` 8 KiB physical value pages fault on demand and stay
/// cached.
pub struct TypedValues {
    root: ValuesRoot,
    reader: Arc<dyn RangeReader + Send + Sync>,
    internal_codec: u8,
    block_codec: u8,
    leaves_range: Option<ByteRange>,
    leaves_bound: u64,
    data_range: Option<ByteRange>,
    data_bound: u64,
    cache: Mutex<PageCacheState>,
    /// Pre-verified flag that `VALUES_LEAVES` whole-section digest was checked if small.
    leaves_checked: std::sync::OnceLock<Result<(), &'static str>>,
}

impl std::fmt::Debug for TypedValues {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TypedValues")
            .field("datatypes", &self.root.dts.len())
            .field("zm_leaves", &self.root.zm_leaves.len())
            .finish()
    }
}

impl TypedValues {
    /// Open `TypedValues` from an open `0x08` [`V06File`] when `tag::VALUES` is present.
    pub fn open(v06: &V06File) -> Result<Option<Arc<Self>>, FileError> {
        let Some(unit) = v06.root.unit(tag::VALUES) else {
            return Ok(None);
        };
        let root = decode_values_root(unit)?;
        Ok(Some(Arc::new(TypedValues {
            root,
            reader: v06.reader.clone(),
            internal_codec: v06.h.internal_codec,
            block_codec: v06.h.block_codec,
            leaves_range: v06.section(kind::VALUES_LEAVES),
            leaves_bound: section_bound(&v06.root, kind::VALUES_LEAVES),
            data_range: v06.section(kind::VALUES_DATA),
            data_bound: section_bound(&v06.root, kind::VALUES_DATA),
            cache: Mutex::new(PageCacheState {
                page_coords: [HashMap::new(), HashMap::new(), HashMap::new()],
                pages: HashMap::new(),
                lru: VecDeque::new(),
                zm_leaves: HashMap::new(),
            }),
            leaves_checked: std::sync::OnceLock::new(),
        })))
    }

    /// Verify `VALUES_LEAVES` digest when present (used by full section checks).
    pub fn check_leaves_digest(&self, v06: &V06File) -> Result<(), FileError> {
        let res = self.leaves_checked.get_or_init(|| {
            if let Some(r) = self.leaves_range {
                if r.len > 0 {
                    let bytes = self
                        .reader
                        .read_at(r.offset, r.len)
                        .map_err(|_| "VALUES_LEAVES read failed")?;
                    check_digest(&v06.root, kind::VALUES_LEAVES, &bytes)
                        .map_err(|_| "0x08 VALUES_LEAVES digest mismatch")?;
                }
            }
            Ok(())
        });
        match res {
            Ok(()) => Ok(()),
            Err(msg) => Err(FileError::Container(msg)),
        }
    }

    /// The file's deduplicated `u16` [`DatatypeTable`].
    pub fn datatypes(&self) -> &DatatypeTable {
        &self.root.dts
    }

    /// Whether default-graph predicate `pred_id` carries any [`TypedVal::Opaque`]
    /// Group 3 object (such as an `> i128` integer, `> 38`-digit decimal, or
    /// custom datatype).
    pub fn predicate_has_opaque(&self, pred_id: u32) -> bool {
        self.root.opaque_preds.binary_search(&pred_id).is_ok()
    }

    /// Classify unified 0-based `node_id` into `(group, section, local_1based_id)`
    /// in O(1) from resident header counts without any disk reads.
    #[inline]
    pub fn node_group(&self, node_id: u32) -> Option<(u8, u8, u32)> {
        let s0 = self.root.sections[0].term_count;
        let s1 = self.root.sections[1].term_count;
        let s2 = self.root.sections[2].term_count;
        let id1 = node_id.checked_add(1)?;
        let (si, local) = if node_id < s0.saturating_add(s1) {
            if id1 <= s0 {
                (0usize, id1)
            } else {
                (1usize, id1 - s0)
            }
        } else {
            let obj1 = id1 - s1;
            if obj1 <= s0 {
                (0usize, obj1)
            } else {
                let loc = obj1 - s0;
                if loc > s2 {
                    return None;
                }
                (2usize, loc)
            }
        };
        Some((
            group_of_local(&self.root.sections[si].groups, local),
            si as u8,
            local,
        ))
    }

    /// Classify 1-based `obj_id` into `(group, section, local_1based_id)` in O(1)
    /// without any disk reads.
    #[inline]
    pub fn object_group(&self, obj_id: u32) -> Option<(u8, u8, u32)> {
        if obj_id == 0 {
            return None;
        }
        let s0 = self.root.sections[0].term_count;
        let s2 = self.root.sections[2].term_count;
        let (si, local) = if obj_id <= s0 {
            (0usize, obj_id)
        } else {
            let loc = obj_id - s0;
            if loc > s2 {
                return None;
            }
            (2usize, loc)
        };
        Some((
            group_of_local(&self.root.sections[si].groups, local),
            si as u8,
            local,
        ))
    }

    /// Classify 1-based `local_id` in dictionary section `si` (`0..3`) into its
    /// `0x08` term group (`G_BLANK`, `G_IRI`, `G_TEXT`, `G_TYPED`, `G_TRIPLE`)
    /// without any disk reads.
    #[inline]
    pub fn section_local_group(&self, si: usize, local_1based: u32) -> Option<u8> {
        let sec = self.root.sections.get(si)?;
        if local_1based == 0 || local_1based > sec.term_count {
            return None;
        }
        Some(group_of_local(&sec.groups, local_1based))
    }

    /// Convert a 1-based `SubjectId` to its unified 0-based `NodeId`.
    #[inline]
    pub fn subject_to_node(&self, subj_id: u32) -> u32 {
        subj_id - 1
    }

    /// Convert a 1-based `ObjectId` to its unified 0-based `NodeId`.
    #[inline]
    pub fn object_to_node(&self, obj_id: u32) -> u32 {
        let s0 = self.root.sections[0].term_count;
        let s1 = self.root.sections[1].term_count;
        if obj_id <= s0 {
            obj_id - 1
        } else {
            obj_id - 1 + s1
        }
    }

    /// Look up the physical [`TypedEntry`] of unified 0-based `node_id`,
    /// returning `None` if `node_id` is not in Group 3 (`G_TYPED`).
    pub fn lookup_node(&self, node_id: u32) -> Result<Option<TypedEntry>, FileError> {
        let Some((grp, si, local)) = self.node_group(node_id) else {
            return Ok(None);
        };
        if grp != G_TYPED {
            return Ok(None);
        }
        self.lookup_section_local(si as usize, local)
    }

    /// Look up the physical [`TypedEntry`] of 1-based `obj_id`, returning `None`
    /// if `obj_id` is not in Group 3 (`G_TYPED`).
    pub fn lookup_object(&self, obj_id: u32) -> Result<Option<TypedEntry>, FileError> {
        let Some((grp, si, local)) = self.object_group(obj_id) else {
            return Ok(None);
        };
        if grp != G_TYPED {
            return Ok(None);
        }
        self.lookup_section_local(si as usize, local)
    }

    /// Look up a 1-based `local_id` inside dictionary section `si` (`0..3`).
    pub fn lookup_section_local(
        &self,
        si: usize,
        local_id: u32,
    ) -> Result<Option<TypedEntry>, FileError> {
        if si >= 3 {
            return Ok(None);
        }
        let sec = &self.root.sections[si];
        let g_start = sec.groups.text_end() + 1;
        let g_end = sec.groups.lit_end();
        if local_id < g_start || local_id > g_end {
            return Ok(None);
        }
        let slot = local_id - g_start;
        let page_idx = slot / SLOTS_PER_PAGE;
        let in_page = (slot % SLOTS_PER_PAGE) as usize;
        let page = self.get_or_load_page(si, page_idx)?;
        Ok(page.get(in_page))
    }

    fn get_or_load_page(&self, si: usize, page_idx: u32) -> Result<Arc<ValuePage>, FileError> {
        let key = (si as u8, page_idx);
        {
            let guard = self.cache.lock().unwrap();
            if let Some(p) = guard.pages.get(&key) {
                return Ok(p.clone());
            }
        }

        // Locate which page-clen leaf in VALUES_LEAVES holds `page_idx`.
        let sec = &self.root.sections[si];
        let p_usize = page_idx as usize;
        if page_idx >= sec.n_pages {
            return Err(FileError::Container("VALUES page index out of bounds"));
        }
        let leaf_idx = sec
            .leaves
            .partition_point(|(l, _)| l.first <= p_usize)
            .saturating_sub(1);
        let (lref, base_off) = &sec.leaves[leaf_idx];
        let base_off = *base_off;

        let (page_rel_off, page_clen) = {
            let guard = self.cache.lock().unwrap();
            if let Some(coords) = guard.page_coords[si].get(&leaf_idx) {
                coords[p_usize - lref.first]
            } else {
                drop(guard);
                let lr = self
                    .leaves_range
                    .ok_or(FileError::Container("missing VALUES_LEAVES section"))?;
                let stored = self.reader.read_at(lr.offset + lref.off, lref.len)?;
                let raw = decompress_bounded(self.internal_codec, &stored, self.leaves_bound)?;
                let clens = decode_page_clen_leaf(&raw, lref.n)?;
                let mut coords = Vec::with_capacity(clens.len());
                let mut at = base_off;
                for c in clens {
                    coords.push((at, c));
                    at += u64::from(c);
                }
                let target = coords[p_usize - lref.first];
                let mut guard = self.cache.lock().unwrap();
                guard.page_coords[si].insert(leaf_idx, coords);
                target
            }
        };

        let dr = self
            .data_range
            .ok_or(FileError::Container("missing VALUES_DATA section"))?;
        let stored_page = self
            .reader
            .read_at(dr.offset + page_rel_off, u64::from(page_clen))?;
        let raw_page = decompress_bounded(self.block_codec, &stored_page, self.data_bound)?;
        let page = Arc::new(ValuePage::parse(raw_page)?);

        let mut guard = self.cache.lock().unwrap();
        if let Some(existing) = guard.pages.get(&key) {
            return Ok(existing.clone());
        }
        if guard.pages.len() >= MAX_CACHED_VALUE_PAGES {
            if let Some(evict) = guard.lru.pop_front() {
                guard.pages.remove(&evict);
            }
        }
        guard.lru.push_back(key);
        guard.pages.insert(key, page.clone());
        Ok(page)
    }

    /// Fault and return all [`ValueZoneMap`] entries for default-graph predicate
    /// `pred_id` (reading only the `VALUES_LEAVES` directory leaves covering `pred_id`).
    pub fn predicate_zone_maps(&self, pred_id: u32) -> Result<Vec<ValueZoneMap>, FileError> {
        let mut out = Vec::new();
        // `zm_leaves` are ordered by `pred_id`: skip leaves with `max_pred < pred_id`
        // and stop once `min_pred > pred_id`.
        let start = self
            .root
            .zm_leaves
            .partition_point(|zl| zl.max_pred < pred_id);
        for leaf_idx in start..self.root.zm_leaves.len() {
            let zl = &self.root.zm_leaves[leaf_idx];
            if zl.min_pred > pred_id {
                break;
            }
            let zms = self.get_or_load_zm_leaf(leaf_idx)?;
            let i0 = zms.partition_point(|z| z.pred_id < pred_id);
            let i1 = zms.partition_point(|z| z.pred_id <= pred_id);
            out.extend_from_slice(&zms[i0..i1]);
        }
        Ok(out)
    }

    fn get_or_load_zm_leaf(&self, leaf_idx: usize) -> Result<Arc<Vec<ValueZoneMap>>, FileError> {
        {
            let guard = self.cache.lock().unwrap();
            if let Some(v) = guard.zm_leaves.get(&leaf_idx) {
                return Ok(v.clone());
            }
        }
        let zl = &self.root.zm_leaves[leaf_idx];
        let lr = self
            .leaves_range
            .ok_or(FileError::Container("missing VALUES_LEAVES section"))?;
        let stored = self.reader.read_at(lr.offset + zl.leaf.off, zl.leaf.len)?;
        let raw = decompress_bounded(self.internal_codec, &stored, self.leaves_bound)?;
        let decoded = Arc::new(decode_zm_leaf(&raw, zl.leaf.n, zl.base_data_off)?);
        let mut guard = self.cache.lock().unwrap();
        guard.zm_leaves.insert(leaf_idx, decoded.clone());
        Ok(decoded)
    }

    /// Execute a zone-map-pruned range scan on default-graph `pred_id` for a
    /// conjunction of [`ValueBound`]s, returning matching `(subject_id, object_id)`
    /// 1-based ID pairs while reading ONLY overlapping `VALUES_DATA` blocks.
    pub(crate) fn scan_predicate_bounds(
        &self,
        pred_id: u32,
        bounds: &[ValueBound],
    ) -> Result<Vec<(u32, u32)>, FileError> {
        if bounds.is_empty() {
            return Ok(Vec::new());
        }
        let fam = bounds[0].family();
        if bounds.iter().any(|b| b.family() != fam) {
            // Incompatible value families in conjunction (e.g. `?v > 10 && ?v = true`).
            return Ok(Vec::new());
        }

        let zms = self.predicate_zone_maps(pred_id)?;
        if zms.is_empty() {
            return Ok(Vec::new());
        }

        // Prune tiles using ValueZoneMap [min_key, max_key].
        struct HitTile {
            zm: ValueZoneMap,
            lo: i64,
            hi: i64,
            strict: Option<(i64, i64)>,
        }
        let mut hits: Vec<HitTile> = Vec::new();
        'tile: for zm in zms {
            let mut lo = i64::MIN;
            let mut hi = i64::MAX;
            let mut strict_lo = i64::MIN;
            let mut strict_hi = i64::MAX;
            let mut all_have_strict = true;
            for b in bounds {
                let Some(((blo, bhi), bstrict)) = b.key_window(&zm) else {
                    continue 'tile;
                };
                lo = lo.max(blo);
                hi = hi.min(bhi);
                if lo > hi {
                    continue 'tile;
                }
                match bstrict {
                    Some((slo, shi)) => {
                        strict_lo = strict_lo.max(slo);
                        strict_hi = strict_hi.min(shi);
                    }
                    None => all_have_strict = false,
                }
            }
            if zm.max_key < lo || zm.min_key > hi {
                continue;
            }
            let strict =
                (all_have_strict && strict_lo <= strict_hi).then_some((strict_lo, strict_hi));
            hits.push(HitTile { zm, lo, hi, strict });
        }

        if hits.is_empty() {
            return Ok(Vec::new());
        }

        let dr = self
            .data_range
            .ok_or(FileError::Container("missing VALUES_DATA section"))?;
        let ranges: Vec<(u64, u64)> = hits
            .iter()
            .map(|h| (dr.offset + h.zm.data_off, u64::from(h.zm.stored_len)))
            .collect();
        let blobs = self.reader.read_many(&ranges)?;

        let mut matches = Vec::new();
        for (hit, blob) in hits.iter().zip(&blobs) {
            let raw = decompress_bounded(self.block_codec, blob, self.data_bound)?;
            let tile = DecodedValueTile::parse(&raw)?;
            let i0 = tile.keys.partition_point(|&k| k < hit.lo);
            let i1 = tile.keys.partition_point(|&k| k <= hit.hi);
            for i in i0..i1 {
                let k = tile.keys[i];
                let s = tile.subjs[i];
                let o = tile.objs[i];
                if let Some((slo, shi)) = hit.strict {
                    if k >= slo && k <= shi {
                        matches.push((s, o));
                        continue;
                    }
                }
                // Boundary / exact-value verification via cached 8 KiB Value Page
                // (zero DICT_DATA string reads!).
                if let Some(entry) = self.lookup_object(o)? {
                    if bounds
                        .iter()
                        .all(|b| b.matches_entry(entry, &self.root.dts))
                    {
                        matches.push((s, o));
                    }
                }
            }
        }
        Ok(matches)
    }
}

#[inline]
fn group_of_local(g: &GroupCounts, local_1based: u32) -> u8 {
    let loc64 = u64::from(local_1based);
    if loc64 <= g.0[G_BLANK as usize] {
        G_BLANK
    } else if loc64 <= g.lit_start_u64() {
        G_IRI
    } else if loc64 <= g.text_end_u64() {
        G_TEXT
    } else if loc64 <= g.lit_end_u64() {
        G_TYPED
    } else {
        G_TRIPLE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn f64_ord_key_is_strictly_order_preserving() {
        let samples = [
            f64::NEG_INFINITY,
            -1e100,
            -9007199254740992.0,
            -100.5,
            -1.0,
            -f64::MIN_POSITIVE,
            -0.0,
            0.0,
            f64::MIN_POSITIVE,
            0.1,
            1.0,
            42.0,
            9950.0,
            9007199254740992.0,
            1e100,
            f64::INFINITY,
            f64::NAN,
        ];
        assert_eq!(f64_to_ord_key(-0.0), f64_to_ord_key(0.0));
        for w in samples.windows(2) {
            let (a, b) = (w[0], w[1]);
            if a == 0.0 && b == 0.0 {
                continue;
            }
            assert!(
                f64_to_ord_key(a) < f64_to_ord_key(b),
                "expected ord({a}) < ord({b}), got {} >= {}",
                f64_to_ord_key(a),
                f64_to_ord_key(b)
            );
        }
    }

    #[test]
    fn value_page_roundtrips_all_variants() {
        let dts = DatatypeTable::from_sorted(vec![
            "http://example.org/custom".to_string(),
            "http://www.w3.org/2001/XMLSchema#boolean".to_string(),
            "http://www.w3.org/2001/XMLSchema#date".to_string(),
            "http://www.w3.org/2001/XMLSchema#dateTime".to_string(),
            "http://www.w3.org/2001/XMLSchema#decimal".to_string(),
            "http://www.w3.org/2001/XMLSchema#double".to_string(),
            "http://www.w3.org/2001/XMLSchema#float".to_string(),
            "http://www.w3.org/2001/XMLSchema#integer".to_string(),
        ]);
        let entries = vec![
            TypedEntry {
                val: TypedVal::Int(-42),
                dt_id: dts
                    .id_of("http://www.w3.org/2001/XMLSchema#integer")
                    .unwrap(),
            },
            TypedEntry {
                val: TypedVal::Int(1i128 << 100),
                dt_id: dts
                    .id_of("http://www.w3.org/2001/XMLSchema#integer")
                    .unwrap(),
            },
            TypedEntry {
                val: TypedVal::Dec {
                    mantissa: -123_456_789_012_345_678_901_234,
                    scale: 12,
                },
                dt_id: dts
                    .id_of("http://www.w3.org/2001/XMLSchema#decimal")
                    .unwrap(),
            },
            TypedEntry {
                val: TypedVal::Float64(-0.0),
                dt_id: dts
                    .id_of("http://www.w3.org/2001/XMLSchema#double")
                    .unwrap(),
            },
            TypedEntry {
                val: TypedVal::Float64(1.5),
                dt_id: dts.id_of("http://www.w3.org/2001/XMLSchema#float").unwrap(),
            },
            TypedEntry {
                val: TypedVal::EpochNanos {
                    micros: 1_735_689_600_000_000,
                    tz_offset_min: 120,
                },
                dt_id: dts
                    .id_of("http://www.w3.org/2001/XMLSchema#dateTime")
                    .unwrap(),
            },
            TypedEntry {
                val: TypedVal::EpochNanos {
                    micros: 1_735_689_600_000_000,
                    tz_offset_min: TZ_UNZONED,
                },
                dt_id: dts.id_of("http://www.w3.org/2001/XMLSchema#date").unwrap(),
            },
            TypedEntry {
                val: TypedVal::Bool(true),
                dt_id: dts
                    .id_of("http://www.w3.org/2001/XMLSchema#boolean")
                    .unwrap(),
            },
            TypedEntry {
                val: TypedVal::Opaque { dt_id: 0 },
                dt_id: 0,
            },
        ];
        let raw = encode_value_page(&entries, &dts);
        let page = ValuePage::parse(raw).unwrap();
        for (i, expected) in entries.iter().enumerate() {
            let got = page.get(i).unwrap();
            assert_eq!(got.dt_id, expected.dt_id);
            if let (TypedVal::Float64(a), TypedVal::Float64(b)) = (got.val, expected.val) {
                assert_eq!(a.to_bits(), b.to_bits(), "preserves -0.0 sign bit");
            } else {
                assert_eq!(got, *expected);
            }
        }
    }
}
