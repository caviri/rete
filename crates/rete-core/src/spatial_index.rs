//! Native spatial index (`0x08`, presence bit [`crate::v06::P_SPATIAL`]):
//! compact little-endian ISO WKB geometries clustered along a 64-bit Hilbert
//! curve and indexed by a 2-level packed static R-tree (`tag::SPATIAL`,
//! `kind::SPATIAL_LEAVES`, `kind::SPATIAL_DATA`).
//!
//! Designed for zero-`unsafe`, zero-dependency execution across both native and
//! `wasm32-unknown-unknown` lazy [`RangeReader`] opens.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::dictionary::Dictionary;
use crate::file::{compress, decompress_bounded, ByteRange, FileError};
use crate::geo::{self, Coord, Geometry, Rel, Unit};
#[cfg(not(target_arch = "wasm32"))]
use crate::index::{GraphIndex, IndexPermutation};
use crate::reader::RangeReader;
use crate::terms;
use crate::v06::parts::encode_v05_carrier;
#[cfg(not(target_arch = "wasm32"))]
use crate::v06::parts::SpatialPart;
use crate::v06::{put_lp, Cur};
use crate::varint::{read_uvarint, write_uvarint};

/// Format version of `tag::SPATIAL` and `SPATIAL_DATA` tiles.
const FORMAT_VERSION: u8 = 1;
/// Target entries per spatial data tile (FlatGeobuf-style node branching).
const TILE_MAX_ENTRIES: usize = 64;
/// Target uncompressed bytes per spatial data tile (~32–64 KiB).
const TILE_TARGET_BYTES: usize = 32 * 1024;
/// Boundary / floating-point envelope tolerance (matches `geo.rs`).
const EPS: f64 = 1e-9;
/// Mean Earth radius in metres (matches `geo.rs`).
const EARTH_R_M: f64 = 6_371_008.8;
/// Maximum WKB nesting depth for collections.
const MAX_WKB_DEPTH: usize = 32;
/// Coalescing gap when fetching adjacent R-tree leaves or spatial data tiles
/// (`0` merges contiguous tiles while never pulling in skipped intervening tiles).
const READ_GAP: u64 = 0;

const XSD_STRING: &str = "http://www.w3.org/2001/XMLSchema#string";

/// Exact 2D axis-aligned bounding box in CRS84 `(x = lon, y = lat)`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BBox {
    /// Minimum X (longitude).
    pub min_x: f64,
    /// Minimum Y (latitude).
    pub min_y: f64,
    /// Maximum X (longitude).
    pub max_x: f64,
    /// Maximum Y (latitude).
    pub max_y: f64,
}

impl Default for BBox {
    fn default() -> Self {
        Self::empty()
    }
}

impl BBox {
    /// An empty identity bounding box for unions.
    pub fn empty() -> Self {
        BBox {
            min_x: f64::INFINITY,
            min_y: f64::INFINITY,
            max_x: f64::NEG_INFINITY,
            max_y: f64::NEG_INFINITY,
        }
    }

    /// Compute the exact 2D bounding box of a parsed [`Geometry`], or `None` if empty.
    pub(crate) fn from_geometry(g: &Geometry) -> Option<Self> {
        let (min_x, min_y, max_x, max_y) = geo::bbox(g)?;
        Some(BBox {
            min_x,
            min_y,
            max_x,
            max_y,
        })
    }

    /// Is this bounding box valid (non-empty and finite)?
    pub fn is_valid(&self) -> bool {
        self.min_x <= self.max_x && self.min_y <= self.max_y
    }

    /// Smallest box containing both `self` and `other`.
    pub fn union(self, other: Self) -> Self {
        if !self.is_valid() {
            return other;
        }
        if !other.is_valid() {
            return self;
        }
        BBox {
            min_x: self.min_x.min(other.min_x),
            min_y: self.min_y.min(other.min_y),
            max_x: self.max_x.max(other.max_x),
            max_y: self.max_y.max(other.max_y),
        }
    }

    /// Does `self` intersect `other` (with `1e-9` boundary tolerance)?
    #[inline]
    pub fn intersects_eps(&self, other: &Self) -> bool {
        self.min_x <= other.max_x + EPS
            && other.min_x <= self.max_x + EPS
            && self.min_y <= other.max_y + EPS
            && other.min_y <= self.max_y + EPS
    }

    /// Does `self` contain `inner` (with `1e-9` boundary tolerance)?
    #[inline]
    pub fn contains_eps(&self, inner: &Self) -> bool {
        inner.min_x >= self.min_x - EPS
            && inner.max_x <= self.max_x + EPS
            && inner.min_y >= self.min_y - EPS
            && inner.max_y <= self.max_y + EPS
    }

    fn write_le(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.min_x.to_le_bytes());
        out.extend_from_slice(&self.min_y.to_le_bytes());
        out.extend_from_slice(&self.max_x.to_le_bytes());
        out.extend_from_slice(&self.max_y.to_le_bytes());
    }

    fn read_le(c: &mut Cur<'_>) -> Result<Self, FileError> {
        let b = c.bytes(32)?;
        Ok(BBox {
            min_x: f64::from_le_bytes(b[0..8].try_into().unwrap()),
            min_y: f64::from_le_bytes(b[8..16].try_into().unwrap()),
            max_x: f64::from_le_bytes(b[16..24].try_into().unwrap()),
            max_y: f64::from_le_bytes(b[24..32].try_into().unwrap()),
        })
    }
}

// ---------------------------------------------------------------------------
// 64-bit Hilbert curve clustering
// ---------------------------------------------------------------------------

/// Map 32-bit unsigned grid coordinates `(x, y)` to a 64-bit Hilbert curve index.
pub fn hilbert_xy_to_index(mut x: u32, mut y: u32) -> u64 {
    let mut d = 0u64;
    let mut i = 31i32;
    while i >= 0 {
        let s = 1u32 << (i as u32);
        let rx = u32::from((x & s) != 0);
        let ry = u32::from((y & s) != 0);
        d |= u64::from((3 * rx) ^ ry) << (2 * i as u32);
        if ry == 0 {
            if rx == 1 {
                x = !x;
                y = !y;
            }
            std::mem::swap(&mut x, &mut y);
        }
        i -= 1;
    }
    d
}

/// Compute the 64-bit Hilbert curve index of `bbox`'s center inside `global`.
pub fn hilbert_index(bbox: &BBox, global: &BBox) -> u64 {
    let cx = 0.5 * (bbox.min_x + bbox.max_x);
    let cy = 0.5 * (bbox.min_y + bbox.max_y);
    let dx = global.max_x - global.min_x;
    let dy = global.max_y - global.min_y;
    let nx = if dx > 0.0 && dx.is_finite() {
        ((cx - global.min_x) / dx).clamp(0.0, 1.0)
    } else {
        0.5
    };
    let ny = if dy > 0.0 && dy.is_finite() {
        ((cy - global.min_y) / dy).clamp(0.0, 1.0)
    } else {
        0.5
    };
    let scale = u32::MAX as f64;
    let hx = (nx * scale).round().clamp(0.0, scale) as u32;
    let hy = (ny * scale).round().clamp(0.0, scale) as u32;
    hilbert_xy_to_index(hx, hy)
}

// ---------------------------------------------------------------------------
// Compact Little-Endian ISO WKB codec
// ---------------------------------------------------------------------------

/// Serialize a 2D [`Geometry`] into compact little-endian ISO WKB bytes.
pub(crate) fn encode_wkb(g: &Geometry) -> Vec<u8> {
    let mut out = Vec::new();
    write_wkb(g, &mut out);
    out
}

fn write_coord(c: Coord, out: &mut Vec<u8>) {
    out.extend_from_slice(&c.x.to_le_bytes());
    out.extend_from_slice(&c.y.to_le_bytes());
}

fn write_wkb(g: &Geometry, out: &mut Vec<u8>) {
    out.push(1u8); // little-endian
    match g {
        Geometry::Point(Some(c)) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            write_coord(*c, out);
        }
        Geometry::Point(None) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            out.extend_from_slice(&f64::NAN.to_le_bytes());
            out.extend_from_slice(&f64::NAN.to_le_bytes());
        }
        Geometry::LineString(pts) => {
            out.extend_from_slice(&2u32.to_le_bytes());
            out.extend_from_slice(&(pts.len() as u32).to_le_bytes());
            for &c in pts {
                write_coord(c, out);
            }
        }
        Geometry::Polygon(rings) => {
            out.extend_from_slice(&3u32.to_le_bytes());
            out.extend_from_slice(&(rings.len() as u32).to_le_bytes());
            for r in rings {
                out.extend_from_slice(&(r.len() as u32).to_le_bytes());
                for &c in r {
                    write_coord(c, out);
                }
            }
        }
        Geometry::MultiPoint(pts) => {
            out.extend_from_slice(&4u32.to_le_bytes());
            out.extend_from_slice(&(pts.len() as u32).to_le_bytes());
            for &c in pts {
                out.push(1u8);
                out.extend_from_slice(&1u32.to_le_bytes());
                write_coord(c, out);
            }
        }
        Geometry::MultiLineString(lines) => {
            out.extend_from_slice(&5u32.to_le_bytes());
            out.extend_from_slice(&(lines.len() as u32).to_le_bytes());
            for l in lines {
                out.push(1u8);
                out.extend_from_slice(&2u32.to_le_bytes());
                out.extend_from_slice(&(l.len() as u32).to_le_bytes());
                for &c in l {
                    write_coord(c, out);
                }
            }
        }
        Geometry::MultiPolygon(polys) => {
            out.extend_from_slice(&6u32.to_le_bytes());
            out.extend_from_slice(&(polys.len() as u32).to_le_bytes());
            for rings in polys {
                out.push(1u8);
                out.extend_from_slice(&3u32.to_le_bytes());
                out.extend_from_slice(&(rings.len() as u32).to_le_bytes());
                for r in rings {
                    out.extend_from_slice(&(r.len() as u32).to_le_bytes());
                    for &c in r {
                        write_coord(c, out);
                    }
                }
            }
        }
        Geometry::GeometryCollection(gs) => {
            out.extend_from_slice(&7u32.to_le_bytes());
            out.extend_from_slice(&(gs.len() as u32).to_le_bytes());
            for sub in gs {
                write_wkb(sub, out);
            }
        }
    }
}

/// Decode little-endian (or big-endian) 2D ISO WKB bytes into [`Geometry`].
pub(crate) fn decode_wkb(bytes: &[u8]) -> Result<Geometry, FileError> {
    let mut c = Cur::new(bytes);
    let g = read_wkb(&mut c, 0)?;
    if !c.done() {
        return Err(FileError::Container("spatial WKB has trailing bytes"));
    }
    Ok(g)
}

fn read_u32_ord(c: &mut Cur<'_>, le: bool) -> Result<u32, FileError> {
    let b = c.bytes(4)?;
    let arr: [u8; 4] = b.try_into().unwrap();
    Ok(if le {
        u32::from_le_bytes(arr)
    } else {
        u32::from_be_bytes(arr)
    })
}

fn read_f64_ord(c: &mut Cur<'_>, le: bool) -> Result<f64, FileError> {
    let b = c.bytes(8)?;
    let arr: [u8; 8] = b.try_into().unwrap();
    Ok(if le {
        f64::from_le_bytes(arr)
    } else {
        f64::from_be_bytes(arr)
    })
}

fn read_coord_ord(c: &mut Cur<'_>, le: bool) -> Result<Coord, FileError> {
    let x = read_f64_ord(c, le)?;
    let y = read_f64_ord(c, le)?;
    if !x.is_finite() || !y.is_finite() {
        return Err(FileError::Container("non-finite coordinate in spatial WKB"));
    }
    Ok(Coord { x, y })
}

fn read_coords_ord(c: &mut Cur<'_>, le: bool) -> Result<Vec<Coord>, FileError> {
    let n = read_u32_ord(c, le)? as usize;
    if n > c.remaining() / 16 {
        return Err(FileError::Container("spatial WKB coord count overruns"));
    }
    let mut v = Vec::with_capacity(n);
    for _ in 0..n {
        v.push(read_coord_ord(c, le)?);
    }
    Ok(v)
}

fn read_wkb(c: &mut Cur<'_>, depth: usize) -> Result<Geometry, FileError> {
    if depth > MAX_WKB_DEPTH {
        return Err(FileError::Container("spatial WKB nesting too deep"));
    }
    let le = match c.u8()? {
        1 => true,
        0 => false,
        _ => return Err(FileError::Container("spatial WKB invalid byte-order tag")),
    };
    let ty = read_u32_ord(c, le)?;
    match ty {
        1 => {
            let x = read_f64_ord(c, le)?;
            let y = read_f64_ord(c, le)?;
            if x.is_nan() && y.is_nan() {
                Ok(Geometry::Point(None))
            } else if x.is_finite() && y.is_finite() {
                Ok(Geometry::Point(Some(Coord { x, y })))
            } else {
                Err(FileError::Container("spatial WKB invalid point coord"))
            }
        }
        2 => Ok(Geometry::LineString(read_coords_ord(c, le)?)),
        3 => {
            let nr = read_u32_ord(c, le)? as usize;
            if nr > c.remaining() / 4 {
                return Err(FileError::Container("spatial WKB ring count overruns"));
            }
            let mut rings = Vec::with_capacity(nr);
            for _ in 0..nr {
                rings.push(read_coords_ord(c, le)?);
            }
            Ok(Geometry::Polygon(rings))
        }
        4 => {
            let np = read_u32_ord(c, le)? as usize;
            if np > c.remaining() / 21 {
                return Err(FileError::Container(
                    "spatial WKB multipoint count overruns",
                ));
            }
            let mut pts = Vec::with_capacity(np);
            for _ in 0..np {
                match read_wkb(c, depth + 1)? {
                    Geometry::Point(Some(pt)) => pts.push(pt),
                    Geometry::Point(None) => {}
                    _ => {
                        return Err(FileError::Container(
                            "spatial WKB MultiPoint child mismatch",
                        ))
                    }
                }
            }
            Ok(Geometry::MultiPoint(pts))
        }
        5 => {
            let nl = read_u32_ord(c, le)? as usize;
            if nl > c.remaining() / 9 {
                return Err(FileError::Container(
                    "spatial WKB multilinestring count overruns",
                ));
            }
            let mut lines = Vec::with_capacity(nl);
            for _ in 0..nl {
                match read_wkb(c, depth + 1)? {
                    Geometry::LineString(l) => lines.push(l),
                    _ => {
                        return Err(FileError::Container(
                            "spatial WKB MultiLineString child mismatch",
                        ))
                    }
                }
            }
            Ok(Geometry::MultiLineString(lines))
        }
        6 => {
            let np = read_u32_ord(c, le)? as usize;
            if np > c.remaining() / 9 {
                return Err(FileError::Container(
                    "spatial WKB multipolygon count overruns",
                ));
            }
            let mut polys = Vec::with_capacity(np);
            for _ in 0..np {
                match read_wkb(c, depth + 1)? {
                    Geometry::Polygon(r) => polys.push(r),
                    _ => {
                        return Err(FileError::Container(
                            "spatial WKB MultiPolygon child mismatch",
                        ))
                    }
                }
            }
            Ok(Geometry::MultiPolygon(polys))
        }
        7 => {
            let ng = read_u32_ord(c, le)? as usize;
            if ng > c.remaining() / 9 {
                return Err(FileError::Container(
                    "spatial WKB collection count overruns",
                ));
            }
            let mut gs = Vec::with_capacity(ng);
            for _ in 0..ng {
                gs.push(read_wkb(c, depth + 1)?);
            }
            Ok(Geometry::GeometryCollection(gs))
        }
        _ => Err(FileError::Container(
            "spatial WKB unsupported geometry type",
        )),
    }
}

// ---------------------------------------------------------------------------
// Conservative distance -> lon/lat BBox envelope (pole & antimeridian safe)
// ---------------------------------------------------------------------------

/// Compute conservative 2D search envelope(s) guaranteed to intersect every
/// geometry `g` with `geo::distance(g, query_geom, unit) <= radius`.
///
/// Handles both planar degree distances and great-circle haversine distances in
/// metres, splitting across the `±180°` antimeridian and widening longitudes
/// near the `±90°` poles so zero matching geometries are ever missed.
pub(crate) fn distance_envelopes(query_geom: &Geometry, radius: f64, unit: Unit) -> Vec<BBox> {
    if !radius.is_finite() || radius < 0.0 {
        return Vec::new();
    }
    let Some(qb) = BBox::from_geometry(query_geom) else {
        return Vec::new();
    };
    let full = || {
        vec![BBox {
            min_x: f64::NEG_INFINITY,
            min_y: f64::NEG_INFINITY,
            max_x: f64::INFINITY,
            max_y: f64::INFINITY,
        }]
    };
    match unit {
        Unit::Degree => {
            let r = radius * 1.000_001 + 1e-7;
            vec![BBox {
                min_x: qb.min_x - r,
                min_y: qb.min_y - r,
                max_x: qb.max_x + r,
                max_y: qb.max_y + r,
            }]
        }
        Unit::Metre => {
            let r_rad = (radius / EARTH_R_M) * 1.001 + 1e-7;
            if r_rad >= std::f64::consts::PI * 0.49 || qb.min_y < -90.001 || qb.max_y > 90.001 {
                return full();
            }
            let dlat_deg = r_rad.to_degrees();
            let min_lat = (qb.min_y - dlat_deg).max(-90.0);
            let max_lat = (qb.max_y + dlat_deg).min(90.0);
            if min_lat <= -89.9 || max_lat >= 89.9 {
                return vec![BBox {
                    min_x: -360.0,
                    min_y: min_lat,
                    max_x: 360.0,
                    max_y: max_lat,
                }];
            }
            let max_abs_lat = qb
                .min_y
                .abs()
                .max(qb.max_y.abs())
                .max(min_lat.abs())
                .max(max_lat.abs());
            let cos_lat = max_abs_lat.to_radians().cos();
            if cos_lat <= 1e-6 || r_rad.sin() >= cos_lat * 0.999 {
                return vec![BBox {
                    min_x: -360.0,
                    min_y: min_lat,
                    max_x: 360.0,
                    max_y: max_lat,
                }];
            }
            let dlon_deg =
                ((r_rad.sin() / cos_lat).clamp(0.0, 1.0).asin() * 1.001 + 1e-6).to_degrees();
            if dlon_deg >= 180.0 || (qb.max_x - qb.min_x) + 2.0 * dlon_deg >= 360.0 {
                return vec![BBox {
                    min_x: -360.0,
                    min_y: min_lat,
                    max_x: 360.0,
                    max_y: max_lat,
                }];
            }
            let lo_x = qb.min_x - dlon_deg;
            let hi_x = qb.max_x + dlon_deg;
            let mut boxes = vec![BBox {
                min_x: lo_x,
                min_y: min_lat,
                max_x: hi_x,
                max_y: max_lat,
            }];
            if lo_x < -180.0 {
                boxes.push(BBox {
                    min_x: lo_x + 360.0,
                    min_y: min_lat,
                    max_x: 180.0,
                    max_y: max_lat,
                });
            }
            if hi_x > 180.0 {
                boxes.push(BBox {
                    min_x: -180.0,
                    min_y: min_lat,
                    max_x: hi_x - 360.0,
                    max_y: max_lat,
                });
            }
            boxes
        }
    }
}

// ---------------------------------------------------------------------------
// R-tree metadata & on-disk wire format
// ---------------------------------------------------------------------------

/// Top-level R-tree branch stored inside `tag::SPATIAL`.
#[derive(Debug, Clone)]
pub struct SpatialBranch {
    /// Bounding box enclosing every tile in this leaf.
    pub bbox: BBox,
    /// Bitmask over [`SpatialRoot::indexed_preds`] present in this branch.
    pub pred_mask: u64,
    /// Number of tiles in this leaf.
    pub tile_count: u32,
    /// Byte offset of the compressed leaf block inside `SPATIAL_LEAVES`.
    pub leaf_off: u64,
    /// Compressed byte length of the leaf block inside `SPATIAL_LEAVES`.
    pub leaf_len: u64,
}

/// Decoded `tag::SPATIAL` unit root.
#[derive(Debug, Clone, Default)]
pub struct SpatialRoot {
    /// Total indexed `(s, p, o)` geometry statements.
    pub entry_count: u64,
    /// Dataset-wide 2D bounding box.
    pub global_bbox: BBox,
    /// Deduplicated CRS IRI table (`crs_id == 0` means no explicit CRS prefix;
    /// `crs_id >= 1` indexes `crs_table[crs_id - 1]`).
    pub crs_table: Vec<String>,
    /// Sorted predicate IDs that carry at least one spatial geometry.
    pub indexed_preds: Vec<u32>,
    /// Top-level R-tree branches pointing into `SPATIAL_LEAVES`.
    pub branches: Vec<SpatialBranch>,
}

/// Per-tile descriptor stored inside a `SPATIAL_LEAVES` leaf block.
#[derive(Debug, Clone, Copy)]
pub struct SpatialTileMeta {
    /// Exact bounding box enclosing every geometry in this tile.
    pub bbox: BBox,
    /// Offset of the compressed tile inside `SPATIAL_DATA`.
    pub data_off: u64,
    /// Stored (compressed) byte length of the tile inside `SPATIAL_DATA`.
    pub stored_len: u64,
    /// Bitmask over [`SpatialRoot::indexed_preds`] present in this tile.
    pub pred_mask: u64,
}

impl SpatialRoot {
    /// Serialize into `tag::SPATIAL` unit-root bytes.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(FORMAT_VERSION);
        write_uvarint(&mut out, self.entry_count);
        if self.entry_count > 0 {
            self.global_bbox.write_le(&mut out);
        } else {
            BBox {
                min_x: 0.0,
                min_y: 0.0,
                max_x: 0.0,
                max_y: 0.0,
            }
            .write_le(&mut out);
        }
        write_uvarint(&mut out, self.crs_table.len() as u64);
        for crs in &self.crs_table {
            put_lp(&mut out, crs.as_bytes());
        }
        write_uvarint(&mut out, self.indexed_preds.len() as u64);
        for &p in &self.indexed_preds {
            out.extend_from_slice(&p.to_le_bytes());
        }
        write_uvarint(&mut out, self.branches.len() as u64);
        for b in &self.branches {
            b.bbox.write_le(&mut out);
            out.extend_from_slice(&b.pred_mask.to_le_bytes());
            write_uvarint(&mut out, b.tile_count as u64);
            write_uvarint(&mut out, b.leaf_off);
            write_uvarint(&mut out, b.leaf_len);
        }
        out
    }

    /// Parse `tag::SPATIAL` unit-root bytes.
    pub fn decode(bytes: &[u8]) -> Result<Self, FileError> {
        let mut c = Cur::new(bytes);
        let ver = c.u8()?;
        if ver != FORMAT_VERSION {
            return Err(FileError::Container("unsupported spatial root version"));
        }
        let entry_count = c.uv()?;
        let global_bbox = BBox::read_le(&mut c)?;
        let n_crs = c.count(65_535)?;
        let mut crs_table = Vec::with_capacity(n_crs);
        for _ in 0..n_crs {
            let s = std::str::from_utf8(c.lp()?)
                .map_err(|_| FileError::Container("invalid UTF-8 in spatial CRS table"))?;
            crs_table.push(s.to_string());
        }
        let n_preds = c.count(1 << 20)?;
        let mut indexed_preds = Vec::with_capacity(n_preds);
        for _ in 0..n_preds {
            let pb = c.bytes(4)?;
            indexed_preds.push(u32::from_le_bytes(pb.try_into().unwrap()));
        }
        let n_branches = c.count(1 << 20)?;
        let mut branches = Vec::with_capacity(n_branches);
        for _ in 0..n_branches {
            let bbox = BBox::read_le(&mut c)?;
            let pmb = c.bytes(8)?;
            let pred_mask = u64::from_le_bytes(pmb.try_into().unwrap());
            let tile_count = c.u32v()?;
            let leaf_off = c.uv()?;
            let leaf_len = c.uv()?;
            branches.push(SpatialBranch {
                bbox,
                pred_mask,
                tile_count,
                leaf_off,
                leaf_len,
            });
        }
        Ok(SpatialRoot {
            entry_count,
            global_bbox,
            crs_table,
            indexed_preds,
            branches,
        })
    }

    /// Bitmask bit for `pred_id`, or `None` if `pred_id` has zero spatial triples.
    pub fn pred_bit(&self, pred_id: u32) -> Option<u64> {
        self.indexed_preds
            .binary_search(&pred_id)
            .ok()
            .map(|idx| 1u64 << idx.min(63))
    }
}

fn encode_leaf(tiles: &[SpatialTileMeta]) -> Vec<u8> {
    let mut out = Vec::with_capacity(tiles.len() * 56);
    for t in tiles {
        t.bbox.write_le(&mut out);
        out.extend_from_slice(&t.data_off.to_le_bytes());
        out.extend_from_slice(&t.stored_len.to_le_bytes());
        out.extend_from_slice(&t.pred_mask.to_le_bytes());
    }
    out
}

fn decode_leaf(bytes: &[u8], expected: usize) -> Result<Vec<SpatialTileMeta>, FileError> {
    if bytes.len() != expected.saturating_mul(56) {
        return Err(FileError::Container("spatial leaf block size mismatch"));
    }
    let mut c = Cur::new(bytes);
    let mut out = Vec::with_capacity(expected);
    for _ in 0..expected {
        let bbox = BBox::read_le(&mut c)?;
        let b = c.bytes(24)?;
        out.push(SpatialTileMeta {
            bbox,
            data_off: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            stored_len: u64::from_le_bytes(b[8..16].try_into().unwrap()),
            pred_mask: u64::from_le_bytes(b[16..24].try_into().unwrap()),
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Ingestion & Tile Packing (shared by in-RAM and external builds)
// ---------------------------------------------------------------------------

/// Check if an N-Triples object term token is a valid non-empty WKT geometry
/// literal (matching GeoSPARQL `wkt_arg` rules: `geo:wktLiteral`, `xsd:string`,
/// or untyped literal; never `@lang` or another datatype).
pub(crate) fn extract_wkt_term(token: &str) -> Option<(Option<String>, BBox, Vec<u8>)> {
    if !token.starts_with('"') {
        return None;
    }
    // Fast 1st-character check before unescaping or datatype parsing:
    // valid WKT (after optional ASCII whitespace) begins with `<`, `P`, `L`, `M`, or `G`
    // (or `\` if escaped).
    let inner = &token.as_bytes()[1..];
    let first = inner.iter().copied().find(|b| !b.is_ascii_whitespace())?;
    if !matches!(
        first,
        b'<' | b'P' | b'p' | b'L' | b'l' | b'M' | b'm' | b'G' | b'g' | b'\\'
    ) {
        return None;
    }
    match terms::literal_datatype(token).as_deref() {
        Some(geo::GEO_WKT) | Some(XSD_STRING) | None => {}
        Some(_) => return None,
    }
    let lex = terms::lexical(token);
    let (crs, geom) = geo::parse_wkt_with_crs(&lex)?;
    let bbox = BBox::from_geometry(&geom)?;
    let wkb = encode_wkb(&geom);
    Some((crs.map(str::to_string), bbox, wkb))
}

#[derive(Clone, PartialEq, Eq)]
struct SortedSpatialEntry {
    hilbert: u64,
    subj_id: u32,
    pred_id: u32,
    obj_id: u32,
    crs_id: u16,
    bbox_bits: [u64; 4],
    wkb: Vec<u8>,
}

impl SortedSpatialEntry {
    fn bbox(&self) -> BBox {
        BBox {
            min_x: f64::from_bits(self.bbox_bits[0]),
            min_y: f64::from_bits(self.bbox_bits[1]),
            max_x: f64::from_bits(self.bbox_bits[2]),
            max_y: f64::from_bits(self.bbox_bits[3]),
        }
    }
}

impl Ord for SortedSpatialEntry {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.hilbert, self.subj_id, self.pred_id, self.obj_id).cmp(&(
            other.hilbert,
            other.subj_id,
            other.pred_id,
            other.obj_id,
        ))
    }
}

impl PartialOrd for SortedSpatialEntry {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Streams Hilbert-sorted entries into compressed `SPATIAL_DATA` tiles and
/// builds `SPATIAL_LEAVES` + `SpatialRoot`.
struct SpatialTilePacker<W: std::io::Write> {
    out: W,
    data_len: u64,
    data_max_raw: u64,
    codec: u8,
    indexed_preds: Vec<u32>,
    tiles: Vec<SpatialTileMeta>,
    cur_buf: Vec<u8>,
    cur_count: usize,
    cur_bbox: BBox,
    cur_pred_mask: u64,
}

impl<W: std::io::Write> SpatialTilePacker<W> {
    fn new(out: W, codec: u8, indexed_preds: Vec<u32>) -> Self {
        SpatialTilePacker {
            out,
            data_len: 0,
            data_max_raw: 0,
            codec,
            indexed_preds,
            tiles: Vec::new(),
            cur_buf: Vec::new(),
            cur_count: 0,
            cur_bbox: BBox::empty(),
            cur_pred_mask: 0,
        }
    }

    fn push(&mut self, e: &SortedSpatialEntry) -> std::io::Result<()> {
        let entry_len = 46 + 5 + e.wkb.len();
        if self.cur_count > 0
            && (self.cur_count >= TILE_MAX_ENTRIES
                || self.cur_buf.len() + entry_len > TILE_TARGET_BYTES * 2)
        {
            self.flush_tile()?;
        }
        let bb = e.bbox();
        self.cur_bbox = self.cur_bbox.union(bb);
        if let Ok(idx) = self.indexed_preds.binary_search(&e.pred_id) {
            self.cur_pred_mask |= 1u64 << idx.min(63);
        }
        self.cur_buf.extend_from_slice(&e.subj_id.to_le_bytes());
        self.cur_buf.extend_from_slice(&e.pred_id.to_le_bytes());
        self.cur_buf.extend_from_slice(&e.obj_id.to_le_bytes());
        self.cur_buf.extend_from_slice(&e.crs_id.to_le_bytes());
        bb.write_le(&mut self.cur_buf);
        write_uvarint(&mut self.cur_buf, e.wkb.len() as u64);
        self.cur_buf.extend_from_slice(&e.wkb);
        self.cur_count += 1;
        if self.cur_count >= TILE_MAX_ENTRIES || self.cur_buf.len() >= TILE_TARGET_BYTES {
            self.flush_tile()?;
        }
        Ok(())
    }

    fn flush_tile(&mut self) -> std::io::Result<()> {
        if self.cur_count == 0 {
            return Ok(());
        }
        let mut raw = Vec::with_capacity(1 + 5 + self.cur_buf.len());
        raw.push(FORMAT_VERSION);
        write_uvarint(&mut raw, self.cur_count as u64);
        raw.extend_from_slice(&self.cur_buf);
        self.data_max_raw = self.data_max_raw.max(raw.len() as u64);
        let stored = compress(self.codec, &raw);
        let data_off = self.data_len;
        let stored_len = stored.len() as u64;
        self.out.write_all(&stored)?;
        self.data_len += stored_len;
        self.tiles.push(SpatialTileMeta {
            bbox: self.cur_bbox,
            data_off,
            stored_len,
            pred_mask: self.cur_pred_mask,
        });
        self.cur_buf.clear();
        self.cur_count = 0;
        self.cur_bbox = BBox::empty();
        self.cur_pred_mask = 0;
        Ok(())
    }

    fn finish(
        mut self,
        entry_count: u64,
        global_bbox: BBox,
        crs_table: Vec<String>,
    ) -> std::io::Result<(W, u64, u64, SpatialRoot, Vec<u8>, u64)> {
        self.flush_tile()?;
        let n_tiles = self.tiles.len();
        let tiles_per_leaf = if n_tiles <= 16 {
            16
        } else {
            (n_tiles / 128).clamp(16, 128)
        };
        let mut leaves_bytes = Vec::new();
        let mut leaf_max_raw = 0u64;
        let mut branches = Vec::new();
        for chunk in self.tiles.chunks(tiles_per_leaf) {
            let mut bbox = BBox::empty();
            let mut pred_mask = 0u64;
            for t in chunk {
                bbox = bbox.union(t.bbox);
                pred_mask |= t.pred_mask;
            }
            let raw_leaf = encode_leaf(chunk);
            leaf_max_raw = leaf_max_raw.max(raw_leaf.len() as u64);
            let stored_leaf = compress(self.codec, &raw_leaf);
            let leaf_off = leaves_bytes.len() as u64;
            let leaf_len = stored_leaf.len() as u64;
            leaves_bytes.extend_from_slice(&stored_leaf);
            branches.push(SpatialBranch {
                bbox,
                pred_mask,
                tile_count: chunk.len() as u32,
                leaf_off,
                leaf_len,
            });
        }
        let root = SpatialRoot {
            entry_count,
            global_bbox: if entry_count > 0 {
                global_bbox
            } else {
                BBox {
                    min_x: 0.0,
                    min_y: 0.0,
                    max_x: 0.0,
                    max_y: 0.0,
                }
            },
            crs_table,
            indexed_preds: self.indexed_preds,
            branches,
        };
        Ok((
            self.out,
            self.data_len,
            self.data_max_raw,
            root,
            leaves_bytes,
            leaf_max_raw,
        ))
    }
}

/// Build the spatial index in memory from `dict` and default-graph `triples`
/// `(s, p, o)`, returning a transient `0x05` carrier blob for `SPATIAL_INDEX_05`.
pub fn build_in_ram_carrier(dict: &Dictionary, triples: &[(u32, u32, u32)], codec: u8) -> Vec<u8> {
    type ParsedWkt = (Option<String>, BBox, Vec<u8>);
    type RawSpatialEntry = (u32, u32, u32, Option<String>, BBox, Vec<u8>);

    // Group/cache parsed WKT by object id so repeated geometries parse once.
    let mut obj_cache: HashMap<u32, Option<ParsedWkt>> = HashMap::new();
    let mut raw_entries: Vec<RawSpatialEntry> = Vec::new();
    let mut global_bbox = BBox::empty();
    let mut crs_set: Vec<String> = Vec::new();
    let mut pred_set: Vec<u32> = Vec::new();

    for &(s, p, o) in triples {
        let parsed = obj_cache
            .entry(o)
            .or_insert_with(|| dict.object_term(o).and_then(|tok| extract_wkt_term(&tok)));
        if let Some((crs, bbox, wkb)) = parsed {
            global_bbox = global_bbox.union(*bbox);
            if let Some(c) = crs {
                crs_set.push(c.clone());
            }
            pred_set.push(p);
            raw_entries.push((s, p, o, crs.clone(), *bbox, wkb.clone()));
        }
    }

    crs_set.sort_unstable();
    crs_set.dedup();
    if crs_set.len() > 65_534 {
        crs_set.truncate(65_534);
    }
    pred_set.sort_unstable();
    pred_set.dedup();

    let crs_id_of = |crs: &Option<String>| -> u16 {
        match crs {
            None => 0,
            Some(s) => crs_set
                .binary_search(s)
                .ok()
                .map_or(0, |idx| (idx + 1) as u16),
        }
    };

    let mut sorted: Vec<SortedSpatialEntry> = raw_entries
        .into_iter()
        .map(|(s, p, o, crs, bbox, wkb)| SortedSpatialEntry {
            hilbert: hilbert_index(&bbox, &global_bbox),
            subj_id: s,
            pred_id: p,
            obj_id: o,
            crs_id: crs_id_of(&crs),
            bbox_bits: [
                bbox.min_x.to_bits(),
                bbox.min_y.to_bits(),
                bbox.max_x.to_bits(),
                bbox.max_y.to_bits(),
            ],
            wkb,
        })
        .collect();
    sorted.sort_unstable();

    let entry_count = sorted.len() as u64;
    let mut packer = SpatialTilePacker::new(Vec::new(), codec, pred_set);
    for e in &sorted {
        packer.push(e).expect("Vec write infallible");
    }
    let (data_bytes, _data_len, data_max_raw, root, leaves_bytes, leaf_max_raw) = packer
        .finish(entry_count, global_bbox, crs_set)
        .expect("Vec write infallible");
    let root_bytes = root.encode();
    encode_v05_carrier(
        &root_bytes,
        &leaves_bytes,
        leaf_max_raw,
        data_max_raw,
        &data_bytes,
    )
}

#[cfg(not(target_arch = "wasm32"))]
impl crate::extsort::SortRecord for SortedSpatialEntry {
    fn write_to(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.hilbert.to_le_bytes());
        out.extend_from_slice(&self.subj_id.to_le_bytes());
        out.extend_from_slice(&self.pred_id.to_le_bytes());
        out.extend_from_slice(&self.obj_id.to_le_bytes());
        out.extend_from_slice(&self.crs_id.to_le_bytes());
        for &bits in &self.bbox_bits {
            out.extend_from_slice(&bits.to_le_bytes());
        }
        write_uvarint(out, self.wkb.len() as u64);
        out.extend_from_slice(&self.wkb);
    }

    fn read_from<R: std::io::Read>(r: &mut R) -> std::io::Result<Option<Self>> {
        let mut head = [0u8; 54];
        let mut got = 0usize;
        while got < head.len() {
            match r.read(&mut head[got..])? {
                0 if got == 0 => return Ok(None),
                0 => return Err(std::io::ErrorKind::UnexpectedEof.into()),
                n => got += n,
            }
        }
        let mut len = 0u64;
        let mut shift = 0u32;
        loop {
            let mut b = [0u8; 1];
            r.read_exact(&mut b)?;
            if shift > 63 {
                return Err(std::io::Error::other("spatial sort varint overflow"));
            }
            len |= u64::from(b[0] & 0x7f) << shift;
            if b[0] & 0x80 == 0 {
                break;
            }
            shift += 7;
        }
        let mut wkb = vec![0u8; len as usize];
        r.read_exact(&mut wkb)?;
        Ok(Some(SortedSpatialEntry {
            hilbert: u64::from_le_bytes(head[0..8].try_into().unwrap()),
            subj_id: u32::from_le_bytes(head[8..12].try_into().unwrap()),
            pred_id: u32::from_le_bytes(head[12..16].try_into().unwrap()),
            obj_id: u32::from_le_bytes(head[16..20].try_into().unwrap()),
            crs_id: u16::from_le_bytes(head[20..22].try_into().unwrap()),
            bbox_bits: [
                u64::from_le_bytes(head[22..30].try_into().unwrap()),
                u64::from_le_bytes(head[30..38].try_into().unwrap()),
                u64::from_le_bytes(head[38..46].try_into().unwrap()),
                u64::from_le_bytes(head[46..54].try_into().unwrap()),
            ],
            wkb,
        }))
    }

    fn mem_size(&self) -> usize {
        64 + self.wkb.len()
    }
}

/// External memory-bounded spatial index build output: `SpatialPart` metadata
/// plus the path of the spilled `SPATIAL_DATA` payload file (`data.offset = 0`).
#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct ExtSpatialSection {
    pub part: SpatialPart,
    pub data_path: std::path::PathBuf,
}

/// Build the spatial index under bounded memory using compressed spill files and
/// [`crate::extsort::ExtSorter`] in `spill_dir`, producing output byte-identical
/// to [`build_in_ram_carrier`].
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn build_external(
    dict: &Dictionary,
    index: &GraphIndex,
    spill_dir: &std::path::Path,
    run_bytes: usize,
    codec: u8,
) -> Result<ExtSpatialSection, FileError> {
    use std::io::{Read, Write};

    use crate::extbuild_spill::{ZReader, ZWriter};
    use crate::extsort::ExtSorter;

    let raw_path = spill_dir.join("spatial-raw.zst");
    let mut raw_writer = ZWriter::create(&raw_path)?;
    let mut global_bbox = BBox::empty();
    let mut crs_raw: Vec<String> = Vec::new();
    let mut crs_map: HashMap<String, u32> = HashMap::new();
    let mut pred_set: Vec<u32> = Vec::new();
    let mut raw_count = 0u64;

    // Stream OSP if present (ascending object_id -> each dictionary chunk decoded once!).
    let perm = if index.perms().contains(IndexPermutation::Osp) {
        IndexPermutation::Osp
    } else {
        IndexPermutation::Spo
    };
    type CurSpatialObj = (u32, Option<(u32, BBox, Vec<u8>)>);
    let mut cur_obj: Option<CurSpatialObj> = None;
    let mut write_err: Option<std::io::Error> = None;
    let mut tmp = Vec::new();

    index.for_each_in_order(perm, &mut |a, b, c| {
        if write_err.is_some() {
            return;
        }
        let (s, p, o) = match perm {
            IndexPermutation::Osp => (b, c, a),
            _ => (a, b, c),
        };
        if cur_obj.as_ref().map(|x| x.0) != Some(o) {
            let parsed = dict.object_term(o).and_then(|tok| extract_wkt_term(&tok));
            let mapped = parsed.map(|(crs, bbox, wkb)| {
                let raw_crs_idx = match crs {
                    None => 0u32,
                    Some(cs) => {
                        if let Some(&id) = crs_map.get(&cs) {
                            id
                        } else {
                            crs_raw.push(cs.clone());
                            let id = crs_raw.len() as u32;
                            crs_map.insert(cs, id);
                            id
                        }
                    }
                };
                (raw_crs_idx, bbox, wkb)
            });
            cur_obj = Some((o, mapped));
        }
        if let Some((_, Some((raw_crs_idx, bbox, wkb)))) = &cur_obj {
            global_bbox = global_bbox.union(*bbox);
            pred_set.push(p);
            raw_count += 1;
            tmp.clear();
            tmp.extend_from_slice(&s.to_le_bytes());
            tmp.extend_from_slice(&p.to_le_bytes());
            tmp.extend_from_slice(&o.to_le_bytes());
            tmp.extend_from_slice(&raw_crs_idx.to_le_bytes());
            bbox.write_le(&mut tmp);
            write_uvarint(&mut tmp, wkb.len() as u64);
            tmp.extend_from_slice(wkb);
            if let Err(e) = raw_writer.write_all(&tmp) {
                write_err = Some(e);
            }
        }
    });
    if let Some(e) = write_err {
        return Err(e.into());
    }
    raw_writer.finish()?;

    let mut crs_sorted = crs_raw.clone();
    crs_sorted.sort_unstable();
    crs_sorted.dedup();
    if crs_sorted.len() > 65_534 {
        crs_sorted.truncate(65_534);
    }
    let crs_remap: Vec<u16> = crs_raw
        .iter()
        .map(|s| {
            crs_sorted
                .binary_search(s)
                .ok()
                .map_or(0, |idx| (idx + 1) as u16)
        })
        .collect();
    pred_set.sort_unstable();
    pred_set.dedup();

    // Pass 2: compute 64-bit Hilbert index over global_bbox and external-sort.
    let mut sorter: ExtSorter<SortedSpatialEntry> =
        ExtSorter::new_keep_duplicates(spill_dir, "spatial-hilbert", run_bytes);
    if raw_count > 0 {
        let mut rd = ZReader::open(&raw_path)?;
        let mut head = [0u8; 48];
        for _ in 0..raw_count {
            rd.read_exact(&mut head)?;
            let s = u32::from_le_bytes(head[0..4].try_into().unwrap());
            let p = u32::from_le_bytes(head[4..8].try_into().unwrap());
            let o = u32::from_le_bytes(head[8..12].try_into().unwrap());
            let raw_crs_idx = u32::from_le_bytes(head[12..16].try_into().unwrap());
            let min_x = f64::from_le_bytes(head[16..24].try_into().unwrap());
            let min_y = f64::from_le_bytes(head[24..32].try_into().unwrap());
            let max_x = f64::from_le_bytes(head[32..40].try_into().unwrap());
            let max_y = f64::from_le_bytes(head[40..48].try_into().unwrap());
            let mut wkb_len = 0u64;
            let mut shift = 0u32;
            loop {
                let mut b = [0u8; 1];
                rd.read_exact(&mut b)?;
                wkb_len |= u64::from(b[0] & 0x7f) << shift;
                if b[0] & 0x80 == 0 {
                    break;
                }
                shift += 7;
            }
            let mut wkb = vec![0u8; wkb_len as usize];
            rd.read_exact(&mut wkb)?;
            let bbox = BBox {
                min_x,
                min_y,
                max_x,
                max_y,
            };
            let crs_id = if raw_crs_idx == 0 {
                0
            } else {
                crs_remap
                    .get((raw_crs_idx - 1) as usize)
                    .copied()
                    .unwrap_or(0)
            };
            sorter.push(SortedSpatialEntry {
                hilbert: hilbert_index(&bbox, &global_bbox),
                subj_id: s,
                pred_id: p,
                obj_id: o,
                crs_id,
                bbox_bits: [
                    min_x.to_bits(),
                    min_y.to_bits(),
                    max_x.to_bits(),
                    max_y.to_bits(),
                ],
                wkb,
            })?;
        }
    }
    let _ = std::fs::remove_file(&raw_path);

    let data_path = spill_dir.join("spatial.data");
    let out_file = std::io::BufWriter::new(std::fs::File::create(&data_path)?);
    let mut packer = SpatialTilePacker::new(out_file, codec, pred_set);
    let mut sorted = sorter.finish()?;
    while let Some(rec) = sorted.next_record()? {
        packer.push(&rec)?;
    }
    let (mut writer, data_len, data_max_raw, root, leaves, leaf_max_raw) =
        packer.finish(raw_count, global_bbox, crs_sorted)?;
    writer.flush()?;

    Ok(ExtSpatialSection {
        part: SpatialPart {
            root: root.encode(),
            leaves,
            leaf_max_raw,
            data: ByteRange {
                offset: 0,
                len: data_len,
            },
            data_max_raw,
        },
        data_path,
    })
}

// ---------------------------------------------------------------------------
// Lazy Range-Readable SpatialIndex Reader & Query Evaluators
// ---------------------------------------------------------------------------

/// Decoded spatial triple hit from a spatial R-tree query.
#[derive(Debug, Clone)]
pub struct SpatialHit {
    /// Dictionary subject ID (`SubjectId`).
    pub subj_id: u32,
    /// Dictionary predicate ID (`PredicateId`).
    pub pred_id: u32,
    /// Dictionary object ID (`ObjectId`).
    pub obj_id: u32,
    /// CRS table ID (`0` = none, `1..=N` = `root.crs_table[crs_id - 1]`).
    pub crs_id: u16,
    /// Exact 2D bounding box.
    pub bbox: BBox,
    /// Optional distance (populated for `query_distance` / `spatialNear`).
    pub distance: Option<f64>,
}

/// Lazy range-readable spatial R-tree reader over `SPATIAL_LEAVES` and `SPATIAL_DATA`.
pub struct SpatialIndex {
    root: SpatialRoot,
    reader: Arc<dyn RangeReader + Send + Sync>,
    leaves_range: ByteRange,
    data_range: ByteRange,
    leaf_bound: u64,
    data_bound: u64,
    codec: u8,
    leaf_cache: Mutex<Vec<Option<Arc<Vec<SpatialTileMeta>>>>>,
}

impl SpatialIndex {
    /// Construct a lazy spatial index reader from the decoded `tag::SPATIAL` unit root
    /// and section ranges. Zero range reads are performed at construction time.
    pub fn new(
        root_bytes: &[u8],
        reader: Arc<dyn RangeReader + Send + Sync>,
        leaves_range: ByteRange,
        data_range: ByteRange,
        leaf_bound: u64,
        data_bound: u64,
        codec: u8,
    ) -> Result<Self, FileError> {
        let root = SpatialRoot::decode(root_bytes)?;
        let n_branches = root.branches.len();
        Ok(SpatialIndex {
            root,
            reader,
            leaves_range,
            data_range,
            leaf_bound,
            data_bound,
            codec,
            leaf_cache: Mutex::new(vec![None; n_branches]),
        })
    }

    /// Parsed `tag::SPATIAL` unit-root metadata.
    pub fn root(&self) -> &SpatialRoot {
        &self.root
    }

    /// Number of indexed geometry statements.
    pub fn entry_count(&self) -> u64 {
        self.root.entry_count
    }

    /// Fault and return the tile descriptors of every branch whose bbox
    /// intersects any box in `envelopes` (and matches `pred_filter` if set).
    fn matching_tiles(
        &self,
        envelopes: &[BBox],
        pred_filter: Option<u32>,
    ) -> Option<Vec<SpatialTileMeta>> {
        if self.root.entry_count == 0 || envelopes.is_empty() {
            return Some(Vec::new());
        }
        let want_bit = match pred_filter {
            Some(pid) => Some(self.root.pred_bit(pid)?),
            None => None,
        };
        let box_hit = |b: &BBox| envelopes.iter().any(|env| env.intersects_eps(b));

        let matching_branches: Vec<usize> = self
            .root
            .branches
            .iter()
            .enumerate()
            .filter(|(_, br)| {
                want_bit.is_none_or(|bit| br.pred_mask & bit != 0) && box_hit(&br.bbox)
            })
            .map(|(i, _)| i)
            .collect();
        if matching_branches.is_empty() {
            return Some(Vec::new());
        }

        // Fault any uncached leaves in a single coalesced range batch.
        let mut missing: Vec<(usize, ByteRange)> = Vec::new();
        {
            let guard = self.leaf_cache.lock().ok()?;
            for &bi in &matching_branches {
                if guard.get(bi).and_then(|x| x.as_ref()).is_none() {
                    let br = &self.root.branches[bi];
                    let off = self.leaves_range.offset.checked_add(br.leaf_off)?;
                    if br.leaf_off.checked_add(br.leaf_len)? > self.leaves_range.len {
                        return None;
                    }
                    missing.push((
                        bi,
                        ByteRange {
                            offset: off,
                            len: br.leaf_len,
                        },
                    ));
                }
            }
        }
        if !missing.is_empty() {
            let ranges: Vec<ByteRange> = missing.iter().map(|(_, r)| *r).collect();
            let blobs = crate::file::read_coalesced(&*self.reader, &ranges, READ_GAP)?;
            let mut decoded_batch = Vec::with_capacity(missing.len());
            for ((bi, _), blob) in missing.iter().zip(blobs) {
                let raw = decompress_bounded(self.codec, &blob, self.leaf_bound).ok()?;
                let metas = decode_leaf(&raw, self.root.branches[*bi].tile_count as usize).ok()?;
                decoded_batch.push((*bi, Arc::new(metas)));
            }
            if let Ok(mut guard) = self.leaf_cache.lock() {
                for (bi, metas) in decoded_batch {
                    if let Some(slot) = guard.get_mut(bi) {
                        *slot = Some(metas);
                    }
                }
            }
        }

        let guard = self.leaf_cache.lock().ok()?;
        let mut out = Vec::new();
        for &bi in &matching_branches {
            if let Some(Some(leaf_tiles)) = guard.get(bi) {
                for t in leaf_tiles.iter() {
                    if want_bit.is_none_or(|bit| t.pred_mask & bit != 0) && box_hit(&t.bbox) {
                        out.push(*t);
                    }
                }
            }
        }
        Some(out)
    }

    /// Fetch matching `SPATIAL_DATA` tiles in one coalesced batch and invoke `visit`
    /// on every entry whose 2D bbox intersects `envelopes` (and satisfies optional
    /// subject / predicate filters). WKB is decoded ONLY for entries that pass the
    /// exact per-entry 2D bbox check!
    #[allow(clippy::too_many_arguments)]
    fn scan_candidates(
        &self,
        envelopes: &[BBox],
        subj_filter: Option<u32>,
        pred_filter: Option<u32>,
        obj_filter: Option<u32>,
        mut entry_bbox_ok: impl FnMut(&BBox) -> bool,
        mut visit: impl FnMut(u32, u32, u32, u16, BBox, Geometry),
    ) {
        let Some(tiles) = self.matching_tiles(envelopes, pred_filter) else {
            return;
        };
        if tiles.is_empty() {
            return;
        }
        let mut ranges = Vec::with_capacity(tiles.len());
        for t in &tiles {
            let Some(end) = t.data_off.checked_add(t.stored_len) else {
                return;
            };
            if end > self.data_range.len {
                return;
            }
            ranges.push(ByteRange {
                offset: self.data_range.offset + t.data_off,
                len: t.stored_len,
            });
        }
        let Some(blobs) = crate::file::read_coalesced(&*self.reader, &ranges, READ_GAP) else {
            return;
        };
        for blob in blobs {
            let Ok(raw) = decompress_bounded(self.codec, &blob, self.data_bound) else {
                continue;
            };
            if raw.first() != Some(&FORMAT_VERSION) {
                continue;
            }
            let Some((count, used)) = read_uvarint(&raw[1..]) else {
                continue;
            };
            let mut c = Cur::new(&raw[1 + used..]);
            for _ in 0..count {
                let Ok(ids) = c.bytes(14) else {
                    break;
                };
                let subj_id = u32::from_le_bytes(ids[0..4].try_into().unwrap());
                let pred_id = u32::from_le_bytes(ids[4..8].try_into().unwrap());
                let obj_id = u32::from_le_bytes(ids[8..12].try_into().unwrap());
                let crs_id = u16::from_le_bytes(ids[12..14].try_into().unwrap());
                let Ok(bbox) = BBox::read_le(&mut c) else {
                    break;
                };
                let Ok(wkb_bytes) = c.lp() else {
                    break;
                };
                if subj_filter.is_some_and(|want| want != subj_id) {
                    continue;
                }
                if pred_filter.is_some_and(|want| want != pred_id) {
                    continue;
                }
                if obj_filter.is_some_and(|want| want != obj_id) {
                    continue;
                }
                if !entry_bbox_ok(&bbox) {
                    continue;
                }
                if let Ok(geom) = decode_wkb(wkb_bytes) {
                    visit(subj_id, pred_id, obj_id, crs_id, bbox, geom);
                }
            }
        }
    }

    /// Evaluate a topological relation against a constant query geometry:
    /// - `var_on_left == true`: `relate(rel, candidate_geom, query_geom)`
    ///   (e.g. `geof:sfIntersects(?g, CONST)`, `geof:sfWithin(?g, CONST)`)
    /// - `var_on_left == false`: `relate(rel, query_geom, candidate_geom)`
    ///   (e.g. `geof:sfContains(CONST, ?g)`).
    pub(crate) fn query_relation(
        &self,
        rel: Rel,
        var_on_left: bool,
        query_geom: &Geometry,
        subj_filter: Option<u32>,
        pred_filter: Option<u32>,
        obj_filter: Option<u32>,
    ) -> Vec<SpatialHit> {
        let Some(qb) = BBox::from_geometry(query_geom) else {
            return Vec::new();
        };
        let envelopes = [qb];
        // Tighter per-entry bbox filter when candidate must lie inside query_geom!
        let must_be_contained = matches!(
            (rel, var_on_left),
            (Rel::Within, true) | (Rel::Contains, false) | (Rel::Equals, _)
        );
        let mut hits = Vec::new();
        self.scan_candidates(
            &envelopes,
            subj_filter,
            pred_filter,
            obj_filter,
            |eb| {
                if must_be_contained {
                    qb.contains_eps(eb)
                } else {
                    qb.intersects_eps(eb)
                }
            },
            |subj_id, pred_id, obj_id, crs_id, bbox, geom| {
                let matched = if var_on_left {
                    geo::relate(rel, &geom, query_geom)
                } else {
                    geo::relate(rel, query_geom, &geom)
                };
                if matched == Some(true) {
                    hits.push(SpatialHit {
                        subj_id,
                        pred_id,
                        obj_id,
                        crs_id,
                        bbox,
                        distance: None,
                    });
                }
            },
        );
        hits
    }

    /// Evaluate an axis-aligned bounding-box query (`intersects` or `within`),
    /// used when a spatial magic property is handed a 2D bbox envelope directly.
    pub fn query_bbox(
        &self,
        query_bbox: BBox,
        within_only: bool,
        subj_filter: Option<u32>,
        pred_filter: Option<u32>,
        limit: Option<usize>,
    ) -> Vec<SpatialHit> {
        if !query_bbox.is_valid() || limit == Some(0) {
            return Vec::new();
        }
        // Build the closed rectangle polygon so `within_only == false` checks
        // true geometric intersection (not merely bbox overlap of diagonal lines).
        let rect = Geometry::Polygon(vec![vec![
            Coord {
                x: query_bbox.min_x,
                y: query_bbox.min_y,
            },
            Coord {
                x: query_bbox.max_x,
                y: query_bbox.min_y,
            },
            Coord {
                x: query_bbox.max_x,
                y: query_bbox.max_y,
            },
            Coord {
                x: query_bbox.min_x,
                y: query_bbox.max_y,
            },
            Coord {
                x: query_bbox.min_x,
                y: query_bbox.min_y,
            },
        ]]);
        let rel = if within_only {
            Rel::Within
        } else {
            Rel::Intersects
        };
        let mut hits = self.query_relation(rel, true, &rect, subj_filter, pred_filter, None);
        hits.sort_unstable_by_key(|h| (h.subj_id, h.pred_id, h.obj_id));
        if let Some(lim) = limit {
            hits.truncate(lim);
        }
        hits
    }

    /// Evaluate `geo::distance(candidate_geom, query_geom, unit) < max_dist`
    /// (or `<= max_dist` when `inclusive == true`), using conservative pole- and
    /// antimeridian-safe lon/lat R-tree pruning followed by exact distance filtering.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn query_distance(
        &self,
        query_geom: &Geometry,
        unit: Unit,
        max_dist: f64,
        inclusive: bool,
        subj_filter: Option<u32>,
        pred_filter: Option<u32>,
        obj_filter: Option<u32>,
    ) -> Vec<SpatialHit> {
        if !max_dist.is_finite() || max_dist < 0.0 || (!inclusive && max_dist == 0.0) {
            return Vec::new();
        }
        let envelopes = distance_envelopes(query_geom, max_dist, unit);
        if envelopes.is_empty() {
            return Vec::new();
        }
        let mut hits = Vec::new();
        self.scan_candidates(
            &envelopes,
            subj_filter,
            pred_filter,
            obj_filter,
            |eb| envelopes.iter().any(|env| env.intersects_eps(eb)),
            |subj_id, pred_id, obj_id, crs_id, bbox, geom| {
                if let Some(d) = geo::distance(&geom, query_geom, unit) {
                    let ok = if inclusive {
                        d <= max_dist
                    } else {
                        d < max_dist
                    };
                    if ok {
                        hits.push(SpatialHit {
                            subj_id,
                            pred_id,
                            obj_id,
                            crs_id,
                            bbox,
                            distance: Some(d),
                        });
                    }
                }
            },
        );
        hits
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wkb_round_trips_all_seven_geometry_types() {
        let samples = [
            "POINT(12.34 -56.78)",
            "POINT EMPTY",
            "LINESTRING(0 0, 1 2, 3 4)",
            "MULTILINESTRING((0 0, 1 1), (2 2, 3 3, 4 4))",
            "POLYGON((0 0, 10 0, 10 10, 0 10, 0 0), (2 2, 2 4, 4 4, 4 2, 2 2))",
            "MULTIPOINT((1 2), (3 4), (-5 6))",
            "MULTIPOLYGON(((0 0, 1 0, 1 1, 0 1, 0 0)), ((5 5, 6 5, 6 6, 5 6, 5 5)))",
            "GEOMETRYCOLLECTION(POINT(1 2), LINESTRING(0 0, 3 3))",
        ];
        for wkt in samples {
            let g = geo::parse_wkt(wkt).unwrap();
            let wkb = encode_wkb(&g);
            let back = decode_wkb(&wkb).unwrap();
            assert_eq!(geo::bbox(&g), geo::bbox(&back), "bbox mismatch on {wkt}");
            if !matches!(g, Geometry::GeometryCollection(_)) && wkt != "POINT EMPTY" {
                assert_eq!(geo::relate(Rel::Equals, &g, &back), Some(true), "{wkt}");
            }
        }
    }

    #[test]
    fn hilbert_preserves_locality() {
        let global = BBox {
            min_x: -180.0,
            min_y: -90.0,
            max_x: 180.0,
            max_y: 90.0,
        };
        let paris1 = BBox {
            min_x: 2.35,
            min_y: 48.85,
            max_x: 2.36,
            max_y: 48.86,
        };
        let paris2 = BBox {
            min_x: 2.36,
            min_y: 48.85,
            max_x: 2.37,
            max_y: 48.86,
        };
        let sydney = BBox {
            min_x: 151.20,
            min_y: -33.87,
            max_x: 151.21,
            max_y: -33.86,
        };
        let h_p1 = hilbert_index(&paris1, &global);
        let h_p2 = hilbert_index(&paris2, &global);
        let h_syd = hilbert_index(&sydney, &global);
        assert!(h_p1.abs_diff(h_p2) < h_p1.abs_diff(h_syd) / 1000);
    }

    #[test]
    fn antimeridian_and_pole_envelopes_are_safe() {
        let fiji = geo::parse_wkt("POINT(179.99 -17.8)").unwrap();
        let envs = distance_envelopes(&fiji, 5000.0, Unit::Metre);
        assert_eq!(envs.len(), 2, "must split across +180/-180");
        let west_side = BBox {
            min_x: -179.99,
            min_y: -17.8,
            max_x: -179.99,
            max_y: -17.8,
        };
        assert!(envs.iter().any(|e| e.intersects_eps(&west_side)));

        let pole = geo::parse_wkt("POINT(10.0 89.98)").unwrap();
        let p_envs = distance_envelopes(&pole, 10_000.0, Unit::Metre);
        let opp = BBox {
            min_x: -170.0,
            min_y: 89.97,
            max_x: -170.0,
            max_y: 89.97,
        };
        assert!(p_envs.iter().any(|e| e.intersects_eps(&opp)));
    }
}
