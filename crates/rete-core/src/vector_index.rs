//! Native quantized IVF vector ANN section (`0x08`, presence bit
//! [`crate::v06::P_VECTORS`]): coarse `f32` IVF centroids in
//! `kind::VECTOR_LEAVES` + scalar-quantized (`SQ8`) or raw (`F32`) partition
//! blobs in `kind::VECTOR_DATA`, coordinated by `tag::VECTORS`.
//!
//! Designed for zero-`unsafe`, zero-dependency execution across both native and
//! `wasm32-unknown-unknown` lazy [`RangeReader`] opens.

use std::collections::{BinaryHeap, HashMap, HashSet};
use std::sync::{Arc, OnceLock};

use crate::dictionary::Dictionary;
use crate::file::{compress, decompress_bounded, ByteRange, FileError};
#[cfg(not(target_arch = "wasm32"))]
use crate::index::{GraphIndex, IndexPermutation};
use crate::reader::RangeReader;
use crate::terms;
use crate::v06::parts::encode_v05_carrier;
#[cfg(not(target_arch = "wasm32"))]
use crate::v06::parts::VectorPart;
use crate::v06::Cur;
use crate::varint::write_uvarint;

/// Datatype IRI for RDF embedding vector literals.
pub const RETE_VECTOR_DT: &str = "https://w3id.org/rete/ns#vector";

const XSD_STRING: &str = "http://www.w3.org/2001/XMLSchema#string";

/// Format version of `tag::VECTORS`.
const FORMAT_VERSION: u8 = 1;
/// Minimum supported vector dimension.
pub const MIN_VECTOR_DIM: usize = 1;
/// Maximum supported vector dimension.
pub const MAX_VECTOR_DIM: usize = 4096;
/// Maximum k-means training sample size (deterministic hash-reservoir).
const MAX_KMEANS_SAMPLE: usize = 32_768;
/// Maximum coarse IVF partitions `K`.
const MAX_PARTITIONS: usize = 1024;
/// Deterministic k-means Lloyd iterations.
const KMEANS_ITERS: usize = 15;
/// Target uncompressed bytes per `VECTOR_LEAVES` block.
const LEAF_TARGET_BYTES: usize = 32 * 1024;
/// Partition flag: payload in `VECTOR_DATA` is stored uncompressed.
const PART_FLAG_RAW: u8 = 1;

/// Similarity / distance metric of a vector ANN index.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VectorMetric {
    /// Cosine similarity over L2-normalized vectors (`[-1, 1]`, higher is nearer).
    #[default]
    Cosine = 0,
    /// Squared Euclidean (`L2^2`) distance (`[0, +inf)`, lower is nearer).
    L2 = 1,
    /// Raw inner (dot) product (`(-inf, +inf)`, higher is nearer).
    Dot = 2,
}

impl VectorMetric {
    /// Parse `"cosine"`, `"l2"`, or `"dot"` (case-insensitive).
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "cosine" | "cos" => Some(VectorMetric::Cosine),
            "l2" | "euclidean" => Some(VectorMetric::L2),
            "dot" | "ip" | "inner_product" => Some(VectorMetric::Dot),
            _ => None,
        }
    }

    /// Canonical lowercase name for CLI / build records.
    pub fn as_str(self) -> &'static str {
        match self {
            VectorMetric::Cosine => "cosine",
            VectorMetric::L2 => "l2",
            VectorMetric::Dot => "dot",
        }
    }

    fn from_u8(b: u8) -> Result<Self, FileError> {
        match b {
            0 => Ok(VectorMetric::Cosine),
            1 => Ok(VectorMetric::L2),
            2 => Ok(VectorMetric::Dot),
            _ => Err(FileError::Container("unsupported vector metric code")),
        }
    }

    /// Does a larger numeric score mean a closer neighbor?
    #[inline]
    pub fn higher_is_better(self) -> bool {
        matches!(self, VectorMetric::Cosine | VectorMetric::Dot)
    }
}

/// Vector storage quantization scheme inside `VECTOR_DATA`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum VectorQuant {
    /// 8-bit uniform scalar quantization per vector (`(min: f32, scale: f32, [u8; D])`).
    #[default]
    Sq8 = 0,
    /// Full-precision 32-bit IEEE floats (`[f32; D]`, little-endian).
    F32 = 1,
}

impl VectorQuant {
    /// Parse `"sq8"` or `"f32"` (case-insensitive).
    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "sq8" | "int8" | "u8" => Some(VectorQuant::Sq8),
            "f32" | "float32" | "raw" => Some(VectorQuant::F32),
            _ => None,
        }
    }

    /// Canonical lowercase name for CLI / build records.
    pub fn as_str(self) -> &'static str {
        match self {
            VectorQuant::Sq8 => "sq8",
            VectorQuant::F32 => "f32",
        }
    }

    fn from_u8(b: u8) -> Result<Self, FileError> {
        match b {
            0 => Ok(VectorQuant::Sq8),
            1 => Ok(VectorQuant::F32),
            _ => Err(FileError::Container("unsupported vector quantization code")),
        }
    }

    fn record_stride(self, dim: usize) -> usize {
        match self {
            VectorQuant::Sq8 => 12 + 8 + dim,
            VectorQuant::F32 => 12 + 4 * dim,
        }
    }
}

/// Build-time configuration for the vector ANN section (`--vector-index`).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct VectorIndexOptions {
    /// Similarity / distance metric.
    pub metric: VectorMetric,
    /// Storage quantization mode.
    pub quant: VectorQuant,
    /// Optional predicate IRIs (`<http://...>` or `http://...`) whose JSON
    /// float-array literals should be indexed in addition to `rete:vector` literals.
    pub predicates: Vec<String>,
}

impl VectorIndexOptions {
    /// Normalized `<iri>` predicate tokens.
    pub fn normalized_predicate_tokens(&self) -> Vec<String> {
        let mut out: Vec<String> = self
            .predicates
            .iter()
            .map(|p| {
                let t = p.trim();
                if t.starts_with('<') && t.ends_with('>') {
                    t.to_string()
                } else {
                    format!("<{t}>")
                }
            })
            .collect();
        out.sort_unstable();
        out.dedup();
        out
    }
}

// ---------------------------------------------------------------------------
// Fast JSON float-array parser & math utilities
// ---------------------------------------------------------------------------

const fn isqrt_u64(n: u64) -> u64 {
    if n < 2 {
        return n;
    }
    let mut x = 1u64 << ((64 - n.leading_zeros()).div_ceil(2));
    loop {
        let y = (x + n / x) / 2;
        if y >= x {
            return x;
        }
        x = y;
    }
}

/// Parse a JSON float-array lexical string `"[0.12, -0.34, 0.56]"` into `Vec<f32>`.
/// Returns `None` if the syntax is not a JSON array of finite numbers.
pub fn parse_json_vector(input: &str) -> Option<Vec<f32>> {
    let s = input.trim();
    let inner = s.strip_prefix('[')?.strip_suffix(']')?.trim();
    if inner.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::new();
    for part in inner.split(',') {
        let tok = part.trim();
        if tok.is_empty() {
            return None;
        }
        let v: f32 = tok.parse().ok()?;
        if !v.is_finite() {
            return None;
        }
        out.push(v);
    }
    Some(out)
}

/// Parse a query vector from either a raw JSON array `"[...]"` or an N-Triples
/// literal token `"\"[...]\"^^<...>"`.
pub fn parse_query_vector(term_or_json: &str) -> Option<Vec<f32>> {
    let trimmed = term_or_json.trim();
    if trimmed.starts_with('"') {
        let lex = terms::lexical(trimmed);
        parse_json_vector(&lex)
    } else {
        parse_json_vector(trimmed)
    }
}

/// L2-normalize `v` in place (leaving an all-zero vector unchanged).
#[inline]
pub fn l2_normalize(v: &mut [f32]) {
    let mut sum = 0.0f64;
    for &x in v.iter() {
        sum += (x as f64) * (x as f64);
    }
    if sum > 0.0 {
        let inv = (1.0 / sum.sqrt()) as f32;
        for x in v.iter_mut() {
            *x *= inv;
        }
    }
}

#[inline]
fn dot_f32(a: &[f32], b: &[f32]) -> f32 {
    let mut sum = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        sum += x * y;
    }
    sum
}

#[inline]
fn l2_sq_f32(a: &[f32], b: &[f32]) -> f32 {
    let mut sum = 0.0f32;
    for (&x, &y) in a.iter().zip(b.iter()) {
        let d = x - y;
        sum += d * d;
    }
    sum
}

/// Deterministic `SplitMix64` mixer for order-independent reservoir sampling
/// and seeded k-means initialization.
struct SplitMix64(u64);

impl SplitMix64 {
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn next_f64(&mut self) -> f64 {
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }
}

fn hash_triple(s: u32, p: u32, o: u32) -> u64 {
    let mut sm = SplitMix64(
        (u64::from(s) << 32) ^ (u64::from(p) << 16) ^ u64::from(o) ^ 0xD1B5_4A32_D192_ED03,
    );
    sm.next_u64()
}

// ---------------------------------------------------------------------------
// Quantization & K-means training
// ---------------------------------------------------------------------------

fn quantize_sq8(v: &[f32], out: &mut Vec<u8>) {
    let mut min_v = f32::INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for &x in v {
        if x < min_v {
            min_v = x;
        }
        if x > max_v {
            max_v = x;
        }
    }
    let range = max_v - min_v;
    let scale = if range > 1e-12 && range.is_finite() {
        range / 255.0
    } else {
        0.0
    };
    out.extend_from_slice(&min_v.to_le_bytes());
    out.extend_from_slice(&scale.to_le_bytes());
    if scale > 0.0 {
        let inv = 1.0 / scale;
        for &x in v {
            let code = ((x - min_v) * inv).round().clamp(0.0, 255.0) as u8;
            out.push(code);
        }
    } else {
        out.resize(out.len() + v.len(), 0u8);
    }
}

fn encode_quantized_vec(v: &[f32], quant: VectorQuant, out: &mut Vec<u8>) {
    match quant {
        VectorQuant::Sq8 => quantize_sq8(v, out),
        VectorQuant::F32 => {
            for &x in v {
                out.extend_from_slice(&x.to_le_bytes());
            }
        }
    }
}

/// Score one encoded vector slice against `query` under `metric` and `quant`.
#[inline]
fn score_encoded(
    query: &[f32],
    enc: &[u8],
    dim: usize,
    metric: VectorMetric,
    quant: VectorQuant,
) -> f64 {
    match quant {
        VectorQuant::Sq8 => {
            let min_v = f32::from_le_bytes(enc[0..4].try_into().unwrap());
            let scale = f32::from_le_bytes(enc[4..8].try_into().unwrap());
            let codes = &enc[8..8 + dim];
            match metric {
                VectorMetric::Cosine => {
                    let mut dot = 0.0f32;
                    let mut norm2 = 0.0f32;
                    for (&q, &c) in query.iter().zip(codes.iter()) {
                        let x = min_v + scale * (c as f32);
                        dot += q * x;
                        norm2 += x * x;
                    }
                    if norm2 > 0.0 {
                        (dot as f64) / (norm2 as f64).sqrt()
                    } else {
                        0.0
                    }
                }
                VectorMetric::Dot => {
                    let mut dot = 0.0f32;
                    for (&q, &c) in query.iter().zip(codes.iter()) {
                        let x = min_v + scale * (c as f32);
                        dot += q * x;
                    }
                    dot as f64
                }
                VectorMetric::L2 => {
                    let mut sum = 0.0f32;
                    for (&q, &c) in query.iter().zip(codes.iter()) {
                        let x = min_v + scale * (c as f32);
                        let d = q - x;
                        sum += d * d;
                    }
                    sum as f64
                }
            }
        }
        VectorQuant::F32 => match metric {
            VectorMetric::Cosine | VectorMetric::Dot => {
                let mut dot = 0.0f32;
                for (i, &q) in query.iter().enumerate() {
                    let o = i * 4;
                    let x = f32::from_le_bytes(enc[o..o + 4].try_into().unwrap());
                    dot += q * x;
                }
                dot as f64
            }
            VectorMetric::L2 => {
                let mut sum = 0.0f32;
                for (i, &q) in query.iter().enumerate() {
                    let o = i * 4;
                    let x = f32::from_le_bytes(enc[o..o + 4].try_into().unwrap());
                    let d = q - x;
                    sum += d * d;
                }
                sum as f64
            }
        },
    }
}

/// Assign a vector `v` to its best coarse centroid index `0..k`.
fn nearest_centroid(v: &[f32], centroids: &[f32], dim: usize, metric: VectorMetric) -> usize {
    let k = centroids.len() / dim;
    let mut best_i = 0usize;
    match metric {
        VectorMetric::Cosine => {
            let mut best_sim = f32::NEG_INFINITY;
            for ci in 0..k {
                let c = &centroids[ci * dim..(ci + 1) * dim];
                let sim = dot_f32(v, c);
                if sim > best_sim {
                    best_sim = sim;
                    best_i = ci;
                }
            }
        }
        VectorMetric::L2 | VectorMetric::Dot => {
            // Standard IVF k-means clusters points by Euclidean Voronoi cells
            // (and query probing ranks centroids by L2 or Dot respectively).
            let mut best_d2 = f32::INFINITY;
            for ci in 0..k {
                let c = &centroids[ci * dim..(ci + 1) * dim];
                let d2 = l2_sq_f32(v, c);
                if d2 < best_d2 {
                    best_d2 = d2;
                    best_i = ci;
                }
            }
        }
    }
    best_i
}

/// Train `k` coarse centroids (`k * dim` contiguous `f32`s) via deterministic
/// seeded k-means++ initialization followed by [`KMEANS_ITERS`] Lloyd iterations.
fn train_kmeans(sample: &[Vec<f32>], dim: usize, k: usize, metric: VectorMetric) -> Vec<f32> {
    assert!(!sample.is_empty() && k >= 1 && dim >= 1);
    let n = sample.len();
    if k == 1 {
        let mut c = vec![0.0f32; dim];
        for v in sample {
            for (d, &x) in v.iter().enumerate() {
                c[d] += x;
            }
        }
        let inv = 1.0 / (n as f32);
        for x in &mut c {
            *x *= inv;
        }
        if metric == VectorMetric::Cosine {
            l2_normalize(&mut c);
        }
        return c;
    }

    let mut rng = SplitMix64(0x5245_5445_5645_4338 ^ (n as u64) ^ ((dim as u64) << 32));
    let mut centroids = Vec::with_capacity(k * dim);
    let first = (rng.next_u64() as usize) % n;
    centroids.extend_from_slice(&sample[first]);

    // K-means++ D^2 seeding
    let mut min_d2 = vec![f32::INFINITY; n];
    for ci in 1..k {
        let last_c = &centroids[(ci - 1) * dim..ci * dim];
        let mut total_w = 0.0f64;
        for (si, v) in sample.iter().enumerate() {
            let d2 = l2_sq_f32(v, last_c);
            if d2 < min_d2[si] {
                min_d2[si] = d2;
            }
            total_w += min_d2[si] as f64;
        }
        let pick = if total_w > 0.0 {
            let target = rng.next_f64() * total_w;
            let mut acc = 0.0f64;
            let mut chosen = n - 1;
            for (si, &w) in min_d2.iter().enumerate() {
                acc += w as f64;
                if acc >= target {
                    chosen = si;
                    break;
                }
            }
            chosen
        } else {
            (rng.next_u64() as usize) % n
        };
        centroids.extend_from_slice(&sample[pick]);
    }

    let mut sums = vec![0.0f64; k * dim];
    let mut counts = vec![0u32; k];
    for _ in 0..KMEANS_ITERS {
        sums.fill(0.0);
        counts.fill(0);
        let mut worst_idx = 0usize;
        let mut worst_err = -1.0f32;
        for (si, v) in sample.iter().enumerate() {
            let ci = nearest_centroid(v, &centroids, dim, metric);
            let c = &centroids[ci * dim..(ci + 1) * dim];
            let err = l2_sq_f32(v, c);
            if err > worst_err {
                worst_err = err;
                worst_idx = si;
            }
            counts[ci] += 1;
            let dst = &mut sums[ci * dim..(ci + 1) * dim];
            for (d, &x) in v.iter().enumerate() {
                dst[d] += x as f64;
            }
        }
        for ci in 0..k {
            let dst = &mut centroids[ci * dim..(ci + 1) * dim];
            if counts[ci] > 0 {
                let inv = 1.0 / (counts[ci] as f64);
                let src = &sums[ci * dim..(ci + 1) * dim];
                for d in 0..dim {
                    dst[d] = (src[d] * inv) as f32;
                }
                if metric == VectorMetric::Cosine {
                    l2_normalize(dst);
                }
            } else {
                // Re-seed dead cluster deterministically with worst-covered sample
                let pick = (worst_idx + ci) % n;
                dst.copy_from_slice(&sample[pick]);
            }
        }
    }
    centroids
}

// ---------------------------------------------------------------------------
// Wire format: VectorRoot (tag::VECTORS) & VECTOR_LEAVES
// ---------------------------------------------------------------------------

/// Leaf block reference inside `tag::VECTORS` pointing into `VECTOR_LEAVES`.
#[derive(Debug, Clone, Copy)]
pub struct VectorLeafRef {
    /// Number of IVF partitions stored in this leaf block.
    pub part_count: u32,
    /// Offset of the compressed leaf block inside `VECTOR_LEAVES`.
    pub leaf_off: u64,
    /// Compressed byte length inside `VECTOR_LEAVES`.
    pub leaf_len: u64,
}

/// Decoded `tag::VECTORS` unit root.
#[derive(Debug, Clone, Default)]
pub struct VectorRoot {
    /// Metric used to train centroids and score queries.
    pub metric: VectorMetric,
    /// Scalar quantization / storage format of vectors.
    pub quant: VectorQuant,
    /// Embedding dimension `D` (`0` when `total_vectors == 0`).
    pub dim: u32,
    /// Total indexed vector triples.
    pub total_vectors: u64,
    /// Number of IVF partitions `K`.
    pub n_partitions: u32,
    /// Sorted dictionary predicate IDs that carry indexed vectors.
    pub indexed_preds: Vec<u32>,
    /// Leaf blocks in `VECTOR_LEAVES`.
    pub leaves: Vec<VectorLeafRef>,
}

/// Per-partition metadata stored inside `VECTOR_LEAVES`.
#[derive(Debug, Clone)]
pub struct VectorPartitionMeta {
    /// Coarse centroid (`dim` `f32` values).
    pub centroid: Vec<f32>,
    /// Number of vectors in this partition.
    pub vector_count: u32,
    /// Offset inside `VECTOR_DATA`.
    pub data_off: u64,
    /// Stored byte length inside `VECTOR_DATA`.
    pub stored_len: u64,
    /// True if stored uncompressed in `VECTOR_DATA`.
    pub raw: bool,
}

impl VectorRoot {
    /// Serialize into `tag::VECTORS` unit-root bytes.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(FORMAT_VERSION);
        out.push(self.metric as u8);
        out.push(self.quant as u8);
        write_uvarint(&mut out, self.dim as u64);
        write_uvarint(&mut out, self.total_vectors);
        write_uvarint(&mut out, self.n_partitions as u64);
        write_uvarint(&mut out, self.indexed_preds.len() as u64);
        for &p in &self.indexed_preds {
            out.extend_from_slice(&p.to_le_bytes());
        }
        write_uvarint(&mut out, self.leaves.len() as u64);
        for l in &self.leaves {
            write_uvarint(&mut out, l.part_count as u64);
            write_uvarint(&mut out, l.leaf_off);
            write_uvarint(&mut out, l.leaf_len);
        }
        out
    }

    /// Parse `tag::VECTORS` unit-root bytes.
    pub fn decode(bytes: &[u8]) -> Result<Self, FileError> {
        let mut c = Cur::new(bytes);
        if c.u8()? != FORMAT_VERSION {
            return Err(FileError::Container("unsupported vector root version"));
        }
        let metric = VectorMetric::from_u8(c.u8()?)?;
        let quant = VectorQuant::from_u8(c.u8()?)?;
        let dim = c.u32v()?;
        let total_vectors = c.uv()?;
        if total_vectors > 0 && !(MIN_VECTOR_DIM..=MAX_VECTOR_DIM).contains(&(dim as usize)) {
            return Err(FileError::Container("vector root dimension out of bounds"));
        }
        let n_partitions = c.u32v()?;
        let n_preds = c.count(1 << 20)?;
        let mut indexed_preds = Vec::with_capacity(n_preds);
        for _ in 0..n_preds {
            let b = c.bytes(4)?;
            indexed_preds.push(u32::from_le_bytes(b.try_into().unwrap()));
        }
        let n_leaves = c.count(1 << 16)?;
        let mut leaves = Vec::with_capacity(n_leaves);
        for _ in 0..n_leaves {
            let part_count = c.u32v()?;
            let leaf_off = c.uv()?;
            let leaf_len = c.uv()?;
            leaves.push(VectorLeafRef {
                part_count,
                leaf_off,
                leaf_len,
            });
        }
        Ok(VectorRoot {
            metric,
            quant,
            dim,
            total_vectors,
            n_partitions,
            indexed_preds,
            leaves,
        })
    }
}

fn encode_vector_leaf(parts: &[VectorPartitionMeta], dim: usize) -> Vec<u8> {
    let entry_len = dim * 4 + 21;
    let mut out = Vec::with_capacity(parts.len() * entry_len);
    for p in parts {
        debug_assert_eq!(p.centroid.len(), dim);
        for &x in &p.centroid {
            out.extend_from_slice(&x.to_le_bytes());
        }
        out.extend_from_slice(&p.vector_count.to_le_bytes());
        out.extend_from_slice(&p.data_off.to_le_bytes());
        out.extend_from_slice(&p.stored_len.to_le_bytes());
        out.push(if p.raw { PART_FLAG_RAW } else { 0 });
    }
    out
}

fn decode_vector_leaf(
    bytes: &[u8],
    part_count: usize,
    dim: usize,
) -> Result<Vec<VectorPartitionMeta>, FileError> {
    let entry_len = dim
        .checked_mul(4)
        .and_then(|n| n.checked_add(21))
        .ok_or(FileError::Container("vector leaf entry overflow"))?;
    if bytes.len() != part_count.saturating_mul(entry_len) {
        return Err(FileError::Container("vector leaf size mismatch"));
    }
    let mut c = Cur::new(bytes);
    let mut out = Vec::with_capacity(part_count);
    for _ in 0..part_count {
        let cb = c.bytes(dim * 4)?;
        let mut centroid = Vec::with_capacity(dim);
        for chunk in cb.chunks_exact(4) {
            centroid.push(f32::from_le_bytes(chunk.try_into().unwrap()));
        }
        let meta = c.bytes(21)?;
        let vector_count = u32::from_le_bytes(meta[0..4].try_into().unwrap());
        let data_off = u64::from_le_bytes(meta[4..12].try_into().unwrap());
        let stored_len = u64::from_le_bytes(meta[12..20].try_into().unwrap());
        let raw = (meta[20] & PART_FLAG_RAW) != 0;
        out.push(VectorPartitionMeta {
            centroid,
            vector_count,
            data_off,
            stored_len,
            raw,
        });
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Ingestion & Partition Packing (shared by in-RAM and external builds)
// ---------------------------------------------------------------------------

enum CandidateParse {
    NotVector,
    Valid(Vec<f32>),
    Invalid(&'static str),
}

/// Inspect an object literal token for vector ingestion.
/// - Any literal with datatype `<https://w3id.org/rete/ns#vector>` is always parsed
///   (and malformed/empty dimensions return `Invalid`).
/// - When `selected_pred` is `true` (`--vector-predicate <IRI>`), plain/`xsd:string`
///   JSON float-array literals `"[...]"` are also parsed.
fn inspect_vector_literal(token: &str, selected_pred: bool) -> CandidateParse {
    if !token.starts_with('"') {
        return CandidateParse::NotVector;
    }
    let dt = terms::literal_datatype(token);
    let is_rete_vec = dt.as_deref() == Some(RETE_VECTOR_DT);
    if !is_rete_vec {
        if !selected_pred {
            return CandidateParse::NotVector;
        }
        match dt.as_deref() {
            Some(XSD_STRING) | None => {}
            Some(_) => return CandidateParse::NotVector,
        }
    }
    let lex = terms::lexical(token);
    if !is_rete_vec && !lex.trim_start().starts_with('[') {
        return CandidateParse::NotVector;
    }
    let Some(vec) = parse_json_vector(&lex) else {
        return if is_rete_vec {
            CandidateParse::Invalid("malformed rete:vector JSON float array literal")
        } else {
            CandidateParse::NotVector
        };
    };
    if !(MIN_VECTOR_DIM..=MAX_VECTOR_DIM).contains(&vec.len()) {
        return CandidateParse::Invalid("vector dimension must be between 1 and 4096");
    }
    CandidateParse::Valid(vec)
}

#[derive(Clone)]
struct SampleItem {
    key: (u64, u32, u32, u32),
    vec: Vec<f32>,
}

impl PartialEq for SampleItem {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
    }
}
impl Eq for SampleItem {}
impl Ord for SampleItem {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.key.cmp(&other.key)
    }
}
impl PartialOrd for SampleItem {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Deterministic order-independent bottom-`MAX_KMEANS_SAMPLE` reservoir.
struct Reservoir {
    heap: BinaryHeap<SampleItem>,
}

impl Reservoir {
    fn new() -> Self {
        Reservoir {
            heap: BinaryHeap::new(),
        }
    }

    fn offer(&mut self, s: u32, p: u32, o: u32, vec: &[f32]) {
        let key = (hash_triple(s, p, o), s, p, o);
        if self.heap.len() < MAX_KMEANS_SAMPLE {
            self.heap.push(SampleItem {
                key,
                vec: vec.to_vec(),
            });
        } else if self.heap.peek().is_some_and(|top| key < top.key) {
            self.heap.pop();
            self.heap.push(SampleItem {
                key,
                vec: vec.to_vec(),
            });
        }
    }

    fn finish_sorted(self) -> Vec<Vec<f32>> {
        let mut items: Vec<SampleItem> = self.heap.into_vec();
        items.sort_unstable();
        items.into_iter().map(|it| it.vec).collect()
    }
}

#[derive(Clone, PartialEq, Eq)]
struct SortedPartitionRec {
    part_id: u32,
    subj_id: u32,
    pred_id: u32,
    obj_id: u32,
    quant_bytes: Vec<u8>,
}

impl Ord for SortedPartitionRec {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        (self.part_id, self.subj_id, self.pred_id, self.obj_id).cmp(&(
            other.part_id,
            other.subj_id,
            other.pred_id,
            other.obj_id,
        ))
    }
}

impl PartialOrd for SortedPartitionRec {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// Streams `(part_id, subj_id, pred_id, obj_id, quant_bytes)` records into `K`
/// contiguous `VECTOR_DATA` partition blobs and builds `VECTOR_LEAVES` + `VectorRoot`.
struct PartitionPacker<W: std::io::Write> {
    out: W,
    data_len: u64,
    data_max_raw: u64,
    codec: u8,
    dim: usize,
    k: usize,
    centroids: Vec<f32>,
    metas: Vec<VectorPartitionMeta>,
    cur_part: usize,
    cur_count: u32,
    cur_buf: Vec<u8>,
}

impl<W: std::io::Write> PartitionPacker<W> {
    fn new(out: W, codec: u8, dim: usize, k: usize, centroids: Vec<f32>) -> Self {
        let mut cur_buf = Vec::new();
        if k > 0 {
            cur_buf.extend_from_slice(&0u32.to_le_bytes());
        }
        PartitionPacker {
            out,
            data_len: 0,
            data_max_raw: 0,
            codec,
            dim,
            k,
            centroids,
            metas: Vec::with_capacity(k),
            cur_part: 0,
            cur_count: 0,
            cur_buf,
        }
    }

    fn push(&mut self, rec: &SortedPartitionRec) -> std::io::Result<()> {
        let pid = rec.part_id as usize;
        while self.cur_part < pid {
            self.flush_current()?;
            self.cur_part += 1;
            self.cur_buf.clear();
            self.cur_buf.extend_from_slice(&0u32.to_le_bytes());
            self.cur_count = 0;
        }
        self.cur_buf.extend_from_slice(&rec.subj_id.to_le_bytes());
        self.cur_buf.extend_from_slice(&rec.pred_id.to_le_bytes());
        self.cur_buf.extend_from_slice(&rec.obj_id.to_le_bytes());
        self.cur_buf.extend_from_slice(&rec.quant_bytes);
        self.cur_count += 1;
        Ok(())
    }

    fn flush_current(&mut self) -> std::io::Result<()> {
        let centroid =
            self.centroids[self.cur_part * self.dim..(self.cur_part + 1) * self.dim].to_vec();
        if self.cur_count == 0 {
            self.metas.push(VectorPartitionMeta {
                centroid,
                vector_count: 0,
                data_off: self.data_len,
                stored_len: 0,
                raw: true,
            });
            return Ok(());
        }
        self.cur_buf[0..4].copy_from_slice(&self.cur_count.to_le_bytes());
        let raw_len = self.cur_buf.len() as u64;
        self.data_max_raw = self.data_max_raw.max(raw_len);
        let compressed = compress(self.codec, &self.cur_buf);
        let (to_write, is_raw) = if compressed.len() < self.cur_buf.len() {
            (compressed.as_slice(), false)
        } else {
            (self.cur_buf.as_slice(), true)
        };
        let data_off = self.data_len;
        let stored_len = to_write.len() as u64;
        self.out.write_all(to_write)?;
        self.data_len += stored_len;
        self.metas.push(VectorPartitionMeta {
            centroid,
            vector_count: self.cur_count,
            data_off,
            stored_len,
            raw: is_raw,
        });
        Ok(())
    }

    fn finish(
        mut self,
        metric: VectorMetric,
        quant: VectorQuant,
        total_vectors: u64,
        indexed_preds: Vec<u32>,
    ) -> std::io::Result<(W, u64, u64, VectorRoot, Vec<u8>, u64)> {
        if self.k > 0 {
            while self.cur_part < self.k {
                self.flush_current()?;
                self.cur_part += 1;
                if self.cur_part < self.k {
                    self.cur_buf.clear();
                    self.cur_buf.extend_from_slice(&0u32.to_le_bytes());
                    self.cur_count = 0;
                }
            }
        }
        let mut leaves_bytes = Vec::new();
        let mut leaf_max_raw = 0u64;
        let mut leaf_refs = Vec::new();
        if self.k > 0 && self.dim > 0 {
            let entry_bytes = self.dim * 4 + 21;
            let parts_per_leaf = (LEAF_TARGET_BYTES / entry_bytes.max(1)).max(1);
            for chunk in self.metas.chunks(parts_per_leaf) {
                let raw_leaf = encode_vector_leaf(chunk, self.dim);
                leaf_max_raw = leaf_max_raw.max(raw_leaf.len() as u64);
                let stored = compress(self.codec, &raw_leaf);
                let leaf_off = leaves_bytes.len() as u64;
                let leaf_len = stored.len() as u64;
                leaves_bytes.extend_from_slice(&stored);
                leaf_refs.push(VectorLeafRef {
                    part_count: chunk.len() as u32,
                    leaf_off,
                    leaf_len,
                });
            }
        }
        let root = VectorRoot {
            metric,
            quant,
            dim: self.dim as u32,
            total_vectors,
            n_partitions: self.k as u32,
            indexed_preds,
            leaves: leaf_refs,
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

fn partition_count_for(n_vecs: u64) -> usize {
    if n_vecs == 0 {
        0
    } else {
        (isqrt_u64(n_vecs) as usize)
            .clamp(1, MAX_PARTITIONS)
            .min(n_vecs as usize)
    }
}

/// Default `nprobe` at query time: `min(K, max(4, isqrt(K)))`.
pub fn default_nprobe(k: usize) -> usize {
    if k == 0 {
        0
    } else {
        k.min((isqrt_u64(k as u64) as usize).max(4))
    }
}

/// Build the quantized IVF vector index in memory from `dict` and default-graph
/// `triples`, returning a transient `0x05` carrier blob for `VECTOR_INDEX_05`.
pub fn build_in_ram_carrier(
    dict: &Dictionary,
    triples: &[(u32, u32, u32)],
    opts: &VectorIndexOptions,
    codec: u8,
) -> Result<Vec<u8>, FileError> {
    let selected_pred_ids: HashSet<u32> = opts
        .normalized_predicate_tokens()
        .iter()
        .filter_map(|tok| dict.predicate_id(tok))
        .collect();

    let mut obj_cache: HashMap<(u32, bool), Option<Vec<f32>>> = HashMap::new();
    let mut raw_vecs: Vec<(u32, u32, u32, Vec<f32>)> = Vec::new();
    let mut reservoir = Reservoir::new();
    let mut dim_opt: Option<usize> = None;
    let mut pred_set: Vec<u32> = Vec::new();

    for &(s, p, o) in triples {
        let sel = selected_pred_ids.contains(&p);
        let parsed = if let Some(cached) = obj_cache.get(&(o, sel)) {
            cached.clone()
        } else {
            let Some(tok) = dict.object_term(o) else {
                obj_cache.insert((o, sel), None);
                continue;
            };
            match inspect_vector_literal(&tok, sel) {
                CandidateParse::NotVector => {
                    obj_cache.insert((o, sel), None);
                    None
                }
                CandidateParse::Invalid(msg) => return Err(FileError::Container(msg)),
                CandidateParse::Valid(mut v) => {
                    if let Some(d) = dim_opt {
                        if v.len() != d {
                            return Err(FileError::Container(
                                "inconsistent vector dimensions across indexed literals",
                            ));
                        }
                    } else {
                        dim_opt = Some(v.len());
                    }
                    if opts.metric == VectorMetric::Cosine {
                        l2_normalize(&mut v);
                    }
                    obj_cache.insert((o, sel), Some(v.clone()));
                    Some(v)
                }
            }
        };
        if let Some(v) = parsed {
            reservoir.offer(s, p, o, &v);
            pred_set.push(p);
            raw_vecs.push((s, p, o, v));
        }
    }

    pred_set.sort_unstable();
    pred_set.dedup();
    let total_vectors = raw_vecs.len() as u64;
    let dim = dim_opt.unwrap_or(0);
    let k = partition_count_for(total_vectors);
    let centroids = if k > 0 {
        let sample = reservoir.finish_sorted();
        train_kmeans(&sample, dim, k, opts.metric)
    } else {
        Vec::new()
    };

    let mut recs: Vec<SortedPartitionRec> = raw_vecs
        .into_iter()
        .map(|(s, p, o, v)| {
            let part_id = nearest_centroid(&v, &centroids, dim, opts.metric) as u32;
            let mut quant_bytes = Vec::with_capacity(opts.quant.record_stride(dim) - 12);
            encode_quantized_vec(&v, opts.quant, &mut quant_bytes);
            SortedPartitionRec {
                part_id,
                subj_id: s,
                pred_id: p,
                obj_id: o,
                quant_bytes,
            }
        })
        .collect();
    recs.sort_unstable();

    let mut packer = PartitionPacker::new(Vec::new(), codec, dim, k, centroids);
    for r in &recs {
        packer.push(r).expect("Vec write infallible");
    }
    let (data_bytes, _data_len, data_max_raw, root, leaves_bytes, leaf_max_raw) = packer
        .finish(opts.metric, opts.quant, total_vectors, pred_set)
        .expect("Vec write infallible");
    let root_bytes = root.encode();
    Ok(encode_v05_carrier(
        &root_bytes,
        &leaves_bytes,
        leaf_max_raw,
        data_max_raw,
        &data_bytes,
    ))
}

#[cfg(not(target_arch = "wasm32"))]
impl crate::extsort::SortRecord for SortedPartitionRec {
    fn write_to(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(&self.part_id.to_le_bytes());
        out.extend_from_slice(&self.subj_id.to_le_bytes());
        out.extend_from_slice(&self.pred_id.to_le_bytes());
        out.extend_from_slice(&self.obj_id.to_le_bytes());
        write_uvarint(out, self.quant_bytes.len() as u64);
        out.extend_from_slice(&self.quant_bytes);
    }

    fn read_from<R: std::io::Read>(r: &mut R) -> std::io::Result<Option<Self>> {
        let mut head = [0u8; 16];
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
                return Err(std::io::Error::other("vector sort varint overflow"));
            }
            len |= u64::from(b[0] & 0x7f) << shift;
            if b[0] & 0x80 == 0 {
                break;
            }
            shift += 7;
        }
        let mut quant_bytes = vec![0u8; len as usize];
        r.read_exact(&mut quant_bytes)?;
        Ok(Some(SortedPartitionRec {
            part_id: u32::from_le_bytes(head[0..4].try_into().unwrap()),
            subj_id: u32::from_le_bytes(head[4..8].try_into().unwrap()),
            pred_id: u32::from_le_bytes(head[8..12].try_into().unwrap()),
            obj_id: u32::from_le_bytes(head[12..16].try_into().unwrap()),
            quant_bytes,
        }))
    }

    fn mem_size(&self) -> usize {
        24 + self.quant_bytes.len()
    }
}

/// External memory-bounded vector index build output: `VectorPart` metadata
/// plus the path of the spilled `VECTOR_DATA` payload file (`data.offset = 0`).
#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct ExtVectorSection {
    pub part: VectorPart,
    pub data_path: std::path::PathBuf,
}

/// Build the quantized IVF vector index under bounded memory in `spill_dir`,
/// producing output byte-identical to [`build_in_ram_carrier`].
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn build_external(
    dict: &Dictionary,
    index: &GraphIndex,
    opts: &VectorIndexOptions,
    spill_dir: &std::path::Path,
    run_bytes: usize,
    codec: u8,
) -> Result<ExtVectorSection, FileError> {
    use std::io::{Read, Write};

    use crate::extbuild_spill::{ZReader, ZWriter};
    use crate::extsort::ExtSorter;

    let selected_pred_ids: HashSet<u32> = opts
        .normalized_predicate_tokens()
        .iter()
        .filter_map(|tok| dict.predicate_id(tok))
        .collect();

    let raw_path = spill_dir.join("vectors-raw.zst");
    let mut raw_writer = ZWriter::create(&raw_path)?;
    let mut reservoir = Reservoir::new();
    let mut dim_opt: Option<usize> = None;
    let mut pred_set: Vec<u32> = Vec::new();
    let mut total_vectors = 0u64;

    let perm = if index.perms().contains(IndexPermutation::Osp) {
        IndexPermutation::Osp
    } else {
        IndexPermutation::Spo
    };
    type CurVecObj = (u32, bool, Result<Option<Vec<f32>>, &'static str>);
    let mut cur_obj: Option<CurVecObj> = None;
    let mut fatal_err: Option<FileError> = None;
    let mut tmp = Vec::new();

    index.for_each_in_order(perm, &mut |a, b, c| {
        if fatal_err.is_some() {
            return;
        }
        let (s, p, o) = match perm {
            IndexPermutation::Osp => (b, c, a),
            _ => (a, b, c),
        };
        let sel = selected_pred_ids.contains(&p);
        if cur_obj.as_ref().map(|x| (x.0, x.1)) != Some((o, sel)) {
            let res = match dict.object_term(o) {
                None => Ok(None),
                Some(tok) => match inspect_vector_literal(&tok, sel) {
                    CandidateParse::NotVector => Ok(None),
                    CandidateParse::Invalid(msg) => Err(msg),
                    CandidateParse::Valid(mut v) => {
                        if opts.metric == VectorMetric::Cosine {
                            l2_normalize(&mut v);
                        }
                        Ok(Some(v))
                    }
                },
            };
            cur_obj = Some((o, sel, res));
        }
        match &cur_obj {
            Some((_, _, Err(msg))) => {
                fatal_err = Some(FileError::Container(msg));
            }
            Some((_, _, Ok(Some(v)))) => {
                if let Some(d) = dim_opt {
                    if v.len() != d {
                        fatal_err = Some(FileError::Container(
                            "inconsistent vector dimensions across indexed literals",
                        ));
                        return;
                    }
                } else {
                    dim_opt = Some(v.len());
                }
                reservoir.offer(s, p, o, v);
                pred_set.push(p);
                total_vectors += 1;
                tmp.clear();
                tmp.extend_from_slice(&s.to_le_bytes());
                tmp.extend_from_slice(&p.to_le_bytes());
                tmp.extend_from_slice(&o.to_le_bytes());
                for &x in v {
                    tmp.extend_from_slice(&x.to_le_bytes());
                }
                if let Err(e) = raw_writer.write_all(&tmp) {
                    fatal_err = Some(e.into());
                }
            }
            _ => {}
        }
    });
    if let Some(e) = fatal_err {
        let _ = std::fs::remove_file(&raw_path);
        return Err(e);
    }
    raw_writer.finish()?;

    pred_set.sort_unstable();
    pred_set.dedup();
    let dim = dim_opt.unwrap_or(0);
    let k = partition_count_for(total_vectors);
    let centroids = if k > 0 {
        let sample = reservoir.finish_sorted();
        train_kmeans(&sample, dim, k, opts.metric)
    } else {
        Vec::new()
    };

    let mut sorter: ExtSorter<SortedPartitionRec> =
        ExtSorter::new_keep_duplicates(spill_dir, "vector-parts", run_bytes);
    if total_vectors > 0 {
        let mut rd = ZReader::open(&raw_path)?;
        let mut head = [0u8; 12];
        let mut v_bytes = vec![0u8; dim * 4];
        let mut v = vec![0.0f32; dim];
        for _ in 0..total_vectors {
            rd.read_exact(&mut head)?;
            rd.read_exact(&mut v_bytes)?;
            let s = u32::from_le_bytes(head[0..4].try_into().unwrap());
            let p = u32::from_le_bytes(head[4..8].try_into().unwrap());
            let o = u32::from_le_bytes(head[8..12].try_into().unwrap());
            for (i, chunk) in v_bytes.chunks_exact(4).enumerate() {
                v[i] = f32::from_le_bytes(chunk.try_into().unwrap());
            }
            let part_id = nearest_centroid(&v, &centroids, dim, opts.metric) as u32;
            let mut quant_bytes = Vec::with_capacity(opts.quant.record_stride(dim) - 12);
            encode_quantized_vec(&v, opts.quant, &mut quant_bytes);
            sorter.push(SortedPartitionRec {
                part_id,
                subj_id: s,
                pred_id: p,
                obj_id: o,
                quant_bytes,
            })?;
        }
    }
    let _ = std::fs::remove_file(&raw_path);

    let data_path = spill_dir.join("vector.data");
    let out_file = std::io::BufWriter::new(std::fs::File::create(&data_path)?);
    let mut packer = PartitionPacker::new(out_file, codec, dim, k, centroids);
    let mut sorted = sorter.finish()?;
    while let Some(rec) = sorted.next_record()? {
        packer.push(&rec)?;
    }
    let (mut writer, data_len, data_max_raw, root, leaves, leaf_max_raw) =
        packer.finish(opts.metric, opts.quant, total_vectors, pred_set)?;
    writer.flush()?;

    Ok(ExtVectorSection {
        part: VectorPart {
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
// Lazy Range-Readable VectorIndex Reader & ANN Probing
// ---------------------------------------------------------------------------

/// One nearest-neighbor hit returned by [`VectorIndex::search`].
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct VectorHit {
    /// Dictionary subject ID (`SubjectId`).
    pub subj_id: u32,
    /// Dictionary predicate ID (`PredicateId`).
    pub pred_id: u32,
    /// Dictionary object ID (`ObjectId`).
    pub obj_id: u32,
    /// Similarity (`Cosine` / `Dot`) or squared distance (`L2`) score.
    pub score: f64,
}

/// Lazy range-readable IVF vector ANN index over `VECTOR_LEAVES` and `VECTOR_DATA`.
pub struct VectorIndex {
    root: VectorRoot,
    reader: Arc<dyn RangeReader + Send + Sync>,
    leaves_range: ByteRange,
    data_range: ByteRange,
    leaf_bound: u64,
    data_bound: u64,
    codec: u8,
    partitions: OnceLock<Option<Vec<VectorPartitionMeta>>>,
}

impl VectorIndex {
    /// Construct a lazy vector index reader from the decoded `tag::VECTORS` unit root.
    /// Zero range reads are performed until the first vector query executes.
    pub fn new(
        root_bytes: &[u8],
        reader: Arc<dyn RangeReader + Send + Sync>,
        leaves_range: ByteRange,
        data_range: ByteRange,
        leaf_bound: u64,
        data_bound: u64,
        codec: u8,
    ) -> Result<Self, FileError> {
        let root = VectorRoot::decode(root_bytes)?;
        Ok(VectorIndex {
            root,
            reader,
            leaves_range,
            data_range,
            leaf_bound,
            data_bound,
            codec,
            partitions: OnceLock::new(),
        })
    }

    /// Parsed `tag::VECTORS` unit-root metadata.
    pub fn root(&self) -> &VectorRoot {
        &self.root
    }

    fn load_partitions(&self) -> Option<&[VectorPartitionMeta]> {
        self.partitions
            .get_or_init(|| {
                if self.root.n_partitions == 0 || self.root.leaves.is_empty() {
                    return Some(Vec::new());
                }
                let stored = self
                    .reader
                    .read_at(self.leaves_range.offset, self.leaves_range.len)
                    .ok()?;
                let dim = self.root.dim as usize;
                let mut metas = Vec::with_capacity(self.root.n_partitions as usize);
                for l in &self.root.leaves {
                    let end = l.leaf_off.checked_add(l.leaf_len)?;
                    if end > stored.len() as u64 {
                        return None;
                    }
                    let slice = &stored[l.leaf_off as usize..end as usize];
                    let raw = decompress_bounded(self.codec, slice, self.leaf_bound).ok()?;
                    let chunk = decode_vector_leaf(&raw, l.part_count as usize, dim).ok()?;
                    metas.extend(chunk);
                }
                if metas.len() != self.root.n_partitions as usize {
                    return None;
                }
                Some(metas)
            })
            .as_deref()
    }

    /// Rank the `K` coarse centroids, fetch ONLY the top `nprobe` partition byte
    /// ranges from `VECTOR_DATA` via one `RangeReader::read_many` phase, score
    /// candidates (optionally filtered by `pred_filter` and sorted `subj_restrict`),
    /// and return the top `k` hits!
    pub fn search(
        &self,
        query: &[f32],
        k: usize,
        nprobe_override: Option<usize>,
        pred_filter: Option<u32>,
        subj_restrict: Option<&[u32]>,
        dedup_subjects: bool,
    ) -> Result<Vec<VectorHit>, &'static str> {
        if self.root.total_vectors == 0 || k == 0 {
            return Ok(Vec::new());
        }
        let dim = self.root.dim as usize;
        if query.len() != dim {
            return Err("query vector dimension does not match vector index dimension");
        }
        if let Some(pid) = pred_filter {
            if self.root.indexed_preds.binary_search(&pid).is_err() {
                return Ok(Vec::new());
            }
        }
        if subj_restrict.is_some_and(<[u32]>::is_empty) {
            return Ok(Vec::new());
        }

        let mut q = query.to_vec();
        if self.root.metric == VectorMetric::Cosine {
            l2_normalize(&mut q);
        }

        let Some(parts) = self.load_partitions() else {
            return Err("vector index leaves could not be decoded");
        };
        if parts.is_empty() {
            return Ok(Vec::new());
        }

        let metric = self.root.metric;
        let higher = metric.higher_is_better();

        // Rank non-empty coarse centroids against `q`.
        let mut ranked: Vec<(usize, f32)> = parts
            .iter()
            .enumerate()
            .filter(|(_, p)| p.vector_count > 0 && p.stored_len > 0)
            .map(|(i, p)| {
                let s = match metric {
                    VectorMetric::Cosine | VectorMetric::Dot => dot_f32(&q, &p.centroid),
                    VectorMetric::L2 => l2_sq_f32(&q, &p.centroid),
                };
                (i, s)
            })
            .collect();
        if ranked.is_empty() {
            return Ok(Vec::new());
        }
        ranked.sort_by(|a, b| {
            let ord = if higher {
                b.1.total_cmp(&a.1)
            } else {
                a.1.total_cmp(&b.1)
            };
            ord.then_with(|| a.0.cmp(&b.0))
        });

        let n_parts = parts.len();
        let nprobe = nprobe_override
            .unwrap_or_else(|| default_nprobe(n_parts))
            .max(1)
            .min(ranked.len());
        let mut selected: Vec<usize> = ranked[..nprobe].iter().map(|&(i, _)| i).collect();
        // Sort selected partitions in ascending file offset order for a clean batched read_many.
        selected.sort_unstable_by_key(|&i| parts[i].data_off);

        let mut ranges: Vec<(u64, u64)> = Vec::with_capacity(selected.len());
        for &pi in &selected {
            let pm = &parts[pi];
            let end = pm
                .data_off
                .checked_add(pm.stored_len)
                .ok_or("vector partition range overflow")?;
            if end > self.data_range.len {
                return Err("vector partition overruns VECTOR_DATA");
            }
            ranges.push((self.data_range.offset + pm.data_off, pm.stored_len));
        }

        let blobs = self
            .reader
            .read_many(&ranges)
            .map_err(|_| "failed to range-read vector partitions")?;
        if blobs.len() != selected.len() {
            return Err("incomplete batched range-read on vector partitions");
        }

        let quant = self.root.quant;
        let stride = quant.record_stride(dim);
        let enc_len = stride - 12;
        let mut hits: Vec<VectorHit> = Vec::new();

        for (&pi, blob) in selected.iter().zip(blobs.iter()) {
            let pm = &parts[pi];
            let raw_cow: std::borrow::Cow<'_, [u8]> = if pm.raw {
                std::borrow::Cow::Borrowed(blob.as_slice())
            } else {
                let dec = decompress_bounded(self.codec, blob, self.data_bound)
                    .map_err(|_| "failed to decompress vector partition")?;
                std::borrow::Cow::Owned(dec)
            };
            let raw = raw_cow.as_ref();
            if raw.len() < 4 {
                continue;
            }
            let count = u32::from_le_bytes(raw[0..4].try_into().unwrap()) as usize;
            let body = &raw[4..];
            if body.len() < count.saturating_mul(stride) {
                return Err("truncated vector partition body");
            }
            for idx in 0..count {
                let rec = &body[idx * stride..(idx + 1) * stride];
                let subj_id = u32::from_le_bytes(rec[0..4].try_into().unwrap());
                if let Some(allowed) = subj_restrict {
                    if allowed.binary_search(&subj_id).is_err() {
                        continue;
                    }
                }
                let pred_id = u32::from_le_bytes(rec[4..8].try_into().unwrap());
                if pred_filter.is_some_and(|want| want != pred_id) {
                    continue;
                }
                let obj_id = u32::from_le_bytes(rec[8..12].try_into().unwrap());
                let enc = &rec[12..12 + enc_len];
                let score = score_encoded(&q, enc, dim, metric, quant);
                hits.push(VectorHit {
                    subj_id,
                    pred_id,
                    obj_id,
                    score,
                });
            }
        }

        hits.sort_by(|a, b| {
            let ord = if higher {
                b.score.total_cmp(&a.score)
            } else {
                a.score.total_cmp(&b.score)
            };
            ord.then_with(|| {
                (a.subj_id, a.pred_id, a.obj_id).cmp(&(b.subj_id, b.pred_id, b.obj_id))
            })
        });
        if dedup_subjects {
            let mut seen = HashSet::with_capacity(hits.len().min(k * 2));
            hits.retain(|h| seen.insert(h.subj_id));
        }
        hits.truncate(k);
        Ok(hits)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_vector_parser_handles_whitespace_and_rejects_bad() {
        assert_eq!(
            parse_json_vector(" [ 0.25 , -1.5 , 3e-2 ] "),
            Some(vec![0.25, -1.5, 0.03])
        );
        assert_eq!(parse_json_vector("[]"), Some(vec![]));
        assert!(parse_json_vector("[1, 2, ]").is_none());
        assert!(parse_json_vector("[1, NaN]").is_none());
        assert!(parse_json_vector("not json").is_none());
    }

    #[test]
    fn sq8_quantization_preserves_cosine_fidelity() {
        let mut a = vec![0.1, -0.4, 0.7, -0.2, 0.5, 0.3, -0.8, 0.9];
        let mut b = vec![0.12, -0.38, 0.68, -0.18, 0.52, 0.28, -0.79, 0.88];
        l2_normalize(&mut a);
        l2_normalize(&mut b);
        let exact = dot_f32(&a, &b) as f64;
        let mut enc = Vec::new();
        quantize_sq8(&b, &mut enc);
        let approx = score_encoded(&a, &enc, a.len(), VectorMetric::Cosine, VectorQuant::Sq8);
        assert!(
            (exact - approx).abs() < 0.005,
            "exact={exact}, approx={approx}"
        );
    }
}
