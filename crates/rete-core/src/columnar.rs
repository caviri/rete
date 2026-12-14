//! Batched columnar table scanner (`CHUNK = 2048` rows) with deterministic
//! whole-predicate type derivation, projection pushdown, `limit` early stop,
//! and `P_VALUES` zone-map filter pushdown.
//!
//! Designed for analytical table engines (DuckDB `rete_table`, Arrow/Polars
//! bridges, and Rust batch consumers) that view an RDF class (or predicate
//! star) as a typed relational table without paying per-cell
//! `ObjectId -> N-Triples string -> ASCII parse` round-trips:
//!
//! 1. **Deterministic Column Typing ([`infer_predicate_type`])**: inspects
//!    `P_VALUES` zone maps + `SCHEMA` counts (or the predicate's full `POS`
//!    object domain when `P_VALUES` is absent) instead of a 64-row prefix
//!    sample. Any mixed incompatible datatypes (for example, row 65 holding
//!    `"1950"^^xsd:gYear` or `"unknown"` after 64 `xsd:date` rows) promote
//!    deterministically and losslessly to [`ColType::Utf8`] before scanning
//!    starts — eliminating mid-query type aborts.
//! 2. **Projection Pushdown**: unprojected predicates are never touched in
//!    `PSO`/`POS`, `VALUES_DATA`, or `DICT_DATA`.
//! 3. **Native Binary Decoding**: numeric, decimal, boolean, date, and
//!    timestamp columns read straight from cached 8 KiB `VALUES_DATA` pages
//!    into contiguous `Vec<i64>` / `Vec<f64>` / `Vec<i32>` / `Vec<i128>` /
//!    `Vec<bool>` buffers (and CSR [`ColData::List`] offsets for multi-valued
//!    predicates).

use crate::file::{Rete, RDF_TYPE};
use crate::index::IndexPermutation;
use crate::sparql::num::P10;
use crate::sparql::value::{self, Class, Num, Temporal};
use crate::sparql::Op;
use crate::term_order::{G_TEXT, G_TYPED};
use crate::terms;
use crate::typed_values::{
    DtKind, TypedEntry, TypedVal, TypedValues, ValueBound, ValueFamily, TZ_UNZONED, ZM_DATE,
    ZM_DATETIME, ZM_HAS_FLOAT, ZM_HAS_NAN, ZM_NUM_DEC, ZM_NUM_DOUBLE, ZM_NUM_INT128, ZM_NUM_INT64,
};

/// Standard batch size yielded by [`ColumnScanner`] (`2048` rows, matching
/// DuckDB's `STANDARD_VECTOR_SIZE`).
pub const CHUNK: usize = 2048;

const MICROS_PER_DAY: i64 = 86_400 * 1_000_000;
const MICROS_PER_MIN: i64 = 60 * 1_000_000;

/// Logical column type of a [`ColVec`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ColType {
    /// 64-bit signed integer (`xsd:integer` and subtypes within `i64`).
    Int64,
    /// 128-bit signed integer (`xsd:integer` exceeding `i64`, within `i128`).
    Int128,
    /// Fixed-scale 128-bit decimal (`mantissa / 10^scale`, `scale <= 38`).
    Decimal {
        /// Base-10 fractional scale (`0..=38`).
        scale: u8,
    },
    /// IEEE-754 64-bit floating-point (`xsd:double`, `xsd:float`, or widened mixed numerics).
    Float64,
    /// Civil days since `1970-01-01` (`xsd:date`).
    DateDays,
    /// Microseconds since `1970-01-01T00:00:00` (`xsd:dateTime`, `xsd:dateTimeStamp`).
    TimestampMicros,
    /// Boolean (`xsd:boolean`).
    Bool,
    /// UTF-8 string (IRIs, blank nodes, strings, custom datatypes, or losslessly
    /// promoted mixed-datatype predicates).
    Utf8,
    /// Variable-length list column for multi-valued predicates.
    List(Box<ColType>),
}

/// How [`ColType::Utf8`] values format RDF terms.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum TextMode {
    /// Unwrapped lexical text (IRI without `<...>`, literal lexical form, `_:b` blank node).
    #[default]
    Lexical,
    /// Full canonical N-Triples term token (`<...>`, `"..."^^<...>`).
    Token,
}

/// Physical column buffer inside a [`ColVec`].
#[derive(Debug, Clone, PartialEq)]
pub enum ColData {
    /// Contiguous `i64` values (`len == num_rows`).
    Int64(Vec<i64>),
    /// Contiguous `i128` values (`len == num_rows`).
    Int128(Vec<i128>),
    /// Contiguous fixed-scale `i128` decimal mantissas (`mantissa / 10^scale`).
    Decimal {
        /// Scaled mantissas (`len == num_rows`).
        values: Vec<i128>,
        /// Base-10 fractional scale (`0..=38`).
        scale: u8,
    },
    /// Contiguous `f64` values (`len == num_rows`).
    Float64(Vec<f64>),
    /// Contiguous civil days since `1970-01-01` (`len == num_rows`).
    DateDays(Vec<i32>),
    /// Contiguous microseconds since Unix epoch (`len == num_rows`).
    TimestampMicros(Vec<i64>),
    /// Contiguous `bool` values (`len == num_rows`).
    Bool(Vec<bool>),
    /// Contiguous UTF-8 strings (`len == num_rows`).
    Utf8(Vec<String>),
    /// CSR-encoded list values: row `r` owns `child[offsets[r]..offsets[r + 1]]`.
    List {
        /// Slice boundaries into `child` (`len == num_rows + 1`, `offsets[0] == 0`).
        offsets: Vec<usize>,
        /// Flattened list elements.
        child: Box<ColVec>,
    },
}

/// One typed column vector in a [`ColumnBatch`]: physical buffer + validity bitmap.
#[derive(Debug, Clone, PartialEq)]
pub struct ColVec {
    /// Typed physical values.
    pub data: ColData,
    /// Per-row validity (`true` = non-null value, `false` = `NULL`).
    pub valid: Vec<bool>,
}

impl ColVec {
    /// Number of logical rows in this column vector.
    pub fn len(&self) -> usize {
        self.valid.len()
    }

    /// Whether this column vector holds zero rows.
    pub fn is_empty(&self) -> bool {
        self.valid.is_empty()
    }
}

/// A batch of up to [`CHUNK`] (`2048`) rows yielded by [`ColumnScanner`].
#[derive(Debug, Clone, PartialEq)]
pub struct ColumnBatch {
    /// Number of rows in this batch (`1..=CHUNK`).
    pub num_rows: usize,
    /// Column vectors aligned 1:1 with the caller's `projected` slice.
    pub columns: Vec<ColVec>,
}

/// One projected column requested from [`scan_class_columns`].
#[derive(Debug, Clone)]
pub enum ProjectedCol {
    /// The subject identifier column (`_id`), emitted as [`ColType::Utf8`].
    Subject,
    /// Predicate `pred_id` (1-based `PredicateId` in the default graph).
    Predicate {
        /// 1-based predicate dictionary ID.
        pred_id: u32,
        /// Desired column type (use [`infer_predicate_type`] or `ColType::List(...)`).
        col_type: ColType,
        /// `true` = inner-join semantics (drop subjects missing `pred_id`);
        /// `false` = `OPTIONAL` semantics (`valid[row] = false` when absent).
        required: bool,
    },
}

/// Comparison operator for [`ColFilter`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ColFilterOp {
    /// `=`
    Eq,
    /// `<`
    Lt,
    /// `<=`
    Le,
    /// `>`
    Gt,
    /// `>=`
    Ge,
}

impl ColFilterOp {
    fn to_sparql_op(self) -> Op {
        match self {
            ColFilterOp::Eq => Op::Eq,
            ColFilterOp::Lt => Op::Lt,
            ColFilterOp::Le => Op::Le,
            ColFilterOp::Gt => Op::Gt,
            ColFilterOp::Ge => Op::Ge,
        }
    }
}

/// Pushed-down predicate range filter (`(?s, pred_id, ?v)` with `?v op value`).
#[derive(Debug, Clone, PartialEq)]
pub struct ColFilter {
    /// 1-based predicate dictionary ID.
    pub pred_id: u32,
    /// Range / equality comparison operator.
    pub op: ColFilterOp,
    /// Threshold value.
    pub value: TypedVal,
    /// When `value` is [`TypedVal::EpochNanos`], `true` for `xsd:date` and
    /// `false` for `xsd:dateTime` / `xsd:dateTimeStamp`.
    pub is_date: bool,
}

impl ColFilter {
    /// Construct an integer filter (`?v op rhs`).
    pub fn int(pred_id: u32, op: ColFilterOp, rhs: i64) -> Self {
        ColFilter {
            pred_id,
            op,
            value: TypedVal::Int(i128::from(rhs)),
            is_date: false,
        }
    }

    /// Construct a 64-bit float filter (`?v op rhs`).
    pub fn float(pred_id: u32, op: ColFilterOp, rhs: f64) -> Self {
        ColFilter {
            pred_id,
            op,
            value: TypedVal::Float64(rhs),
            is_date: false,
        }
    }

    /// Construct a civil `xsd:date` filter (`days` since `1970-01-01`, unzoned).
    pub fn date_days(pred_id: u32, op: ColFilterOp, days: i32) -> Self {
        ColFilter {
            pred_id,
            op,
            value: TypedVal::EpochNanos {
                micros: i64::from(days) * MICROS_PER_DAY,
                tz_offset_min: TZ_UNZONED,
            },
            is_date: true,
        }
    }

    /// Construct a timestamp filter (`micros` since `1970-01-01T00:00:00Z` when
    /// `zoned = true`, or local microseconds when `zoned = false`).
    pub fn timestamp_micros(pred_id: u32, op: ColFilterOp, micros: i64, zoned: bool) -> Self {
        ColFilter {
            pred_id,
            op,
            value: TypedVal::EpochNanos {
                micros,
                tz_offset_min: if zoned { 0 } else { TZ_UNZONED },
            },
            is_date: false,
        }
    }

    /// Construct a boolean filter (`?v op rhs`).
    pub fn boolean(pred_id: u32, op: ColFilterOp, rhs: bool) -> Self {
        ColFilter {
            pred_id,
            op,
            value: TypedVal::Bool(rhs),
            is_date: false,
        }
    }

    fn to_value_bound(&self) -> Option<ValueBound> {
        let class = match self.value {
            TypedVal::Int(m) => Class::Num(Num::from_int(m)),
            TypedVal::Dec { mantissa, scale } => Class::Num(Num::from_decimal(mantissa, scale)),
            TypedVal::Float64(v) => Class::Num(Num::from_float64(v)),
            TypedVal::EpochNanos {
                micros,
                tz_offset_min,
            } => Class::Time(Temporal::from_epoch_micros(
                self.is_date,
                micros,
                tz_offset_min != TZ_UNZONED,
            )),
            TypedVal::Bool(b) => Class::Bool(b),
            TypedVal::Opaque { .. } => return None,
        };
        ValueBound::from_class(self.op.to_sparql_op(), &class)
    }
}

// --- Deterministic Whole-Predicate Column Type Inference ---------------------

#[inline]
fn epoch_to_date_days(micros: i64, tz_offset_min: i16) -> Option<i32> {
    let local_micros = if tz_offset_min == TZ_UNZONED {
        micros
    } else {
        micros.checked_add(i64::from(tz_offset_min) * MICROS_PER_MIN)?
    };
    i32::try_from(local_micros.div_euclid(MICROS_PER_DAY)).ok()
}

/// Merge two scalar [`ColType`] observations across a predicate's rows:
/// compatible numeric types widen (`Int64 -> Int128`, `Int + Decimal -> Decimal`
/// or `Float64`, `Int/Dec + Float64 -> Float64`); any incompatible mix (such as
/// `DateDays` + `Utf8` / `xsd:gYear`) promotes losslessly to [`ColType::Utf8`].
pub fn widen_col_type(acc: Option<ColType>, next: ColType) -> ColType {
    let Some(cur) = acc else {
        return next;
    };
    if cur == next {
        return cur;
    }
    match (cur, next) {
        (ColType::Utf8, _) | (_, ColType::Utf8) => ColType::Utf8,
        (ColType::Int64, ColType::Int128) | (ColType::Int128, ColType::Int64) => ColType::Int128,
        (ColType::Float64, ColType::Int64 | ColType::Int128 | ColType::Decimal { .. })
        | (ColType::Int64 | ColType::Int128 | ColType::Decimal { .. }, ColType::Float64) => {
            ColType::Float64
        }
        (ColType::Decimal { scale: s1 }, ColType::Decimal { scale: s2 }) => {
            ColType::Decimal { scale: s1.max(s2) }
        }
        (ColType::Decimal { .. }, ColType::Int64 | ColType::Int128)
        | (ColType::Int64 | ColType::Int128, ColType::Decimal { .. }) => ColType::Float64,
        _ => ColType::Utf8,
    }
}

/// Derive the deterministic scalar [`ColType`] of default-graph predicate
/// `pred_id` across **all** its triples (never a small prefix sample).
///
/// - When `P_VALUES` is present, resolves in O(zone_maps) from `VALUES_LEAVES`
///   and `SCHEMA` without reading `DICT_DATA` or `POS` data tiles.
/// - When `P_VALUES` is absent, inspects all distinct object IDs of `pred_id`
///   in `POS`, short-circuiting to [`ColType::Utf8`] as soon as any non-Group-3
///   object or mixed datatype is encountered.
pub fn infer_predicate_type(rete: &Rete, pred_id: u32) -> ColType {
    if pred_id == 0 {
        return ColType::Utf8;
    }

    if let Some(tv) = rete.typed_values() {
        if tv.predicate_has_opaque(pred_id) {
            return ColType::Utf8;
        }
        let Ok(zms) = tv.predicate_zone_maps(pred_id) else {
            return ColType::Utf8;
        };
        if zms.is_empty() {
            return ColType::Utf8;
        }
        let zm_rows: u64 = zms.iter().map(|z| u64::from(z.row_count)).sum();
        let total_rows = rete
            .predicate_stats()
            .iter()
            .find(|ps| ps.predicate == pred_id)
            .map(|ps| ps.count)
            .unwrap_or_else(|| {
                rete.default_index()
                    .scan_iter((None, Some(pred_id), None))
                    .count() as u64
            });
        if zm_rows < total_rows {
            // Predicate also carries non-Group-3 objects (IRIs, blank nodes, or plain strings).
            return ColType::Utf8;
        }
        let fam = zms[0].family;
        if zms.iter().any(|z| z.family != fam) {
            return ColType::Utf8;
        }
        let flags = zms.iter().fold(0u8, |a, z| a | z.flags);
        return match fam {
            ValueFamily::Bool => ColType::Bool,
            ValueFamily::DateTime => {
                let has_d = flags & ZM_DATE != 0;
                let has_dt = flags & ZM_DATETIME != 0;
                if has_d && has_dt {
                    ColType::Utf8
                } else if has_d {
                    ColType::DateDays
                } else {
                    ColType::TimestampMicros
                }
            }
            ValueFamily::Numeric => {
                let has_f = flags & (ZM_HAS_FLOAT | ZM_NUM_DOUBLE | ZM_HAS_NAN) != 0;
                let has_dec = flags & ZM_NUM_DEC != 0;
                let has_i128 = flags & ZM_NUM_INT128 != 0;
                let has_i64 = flags & ZM_NUM_INT64 != 0;
                if has_f {
                    ColType::Float64
                } else if has_dec {
                    if has_i64 || has_i128 {
                        ColType::Float64
                    } else {
                        infer_decimal_or_float_from_objects(rete, tv, pred_id)
                    }
                } else if has_i128 {
                    ColType::Int128
                } else {
                    ColType::Int64
                }
            }
        };
    }

    // Fallback when `P_VALUES` is absent: scan distinct object IDs of `pred_id` in POS.
    let dict = rete.dictionary();
    let lit_objs = dict.literal_objects();
    let mut acc: Option<ColType> = None;
    let mut last_obj = 0u32;
    for (_, _, obj_id) in rete.default_index().scan_iter((None, Some(pred_id), None)) {
        if obj_id == last_obj {
            continue;
        }
        last_obj = obj_id;
        if let Some(lo) = &lit_objs {
            if !lo.contains(obj_id) {
                return ColType::Utf8;
            }
        }
        let Some(tok) = dict.object_term(obj_id) else {
            return ColType::Utf8;
        };
        let ty = classify_token_col_type(&tok);
        let widened = widen_col_type(acc, ty);
        if widened == ColType::Utf8 {
            return ColType::Utf8;
        }
        acc = Some(widened);
    }
    // Verify decimal scale never overflows i128 when rescaled across variable scales.
    if let Some(ColType::Decimal { scale }) = acc {
        if !verify_decimal_fit_unindexed(rete, pred_id, scale) {
            return ColType::Float64;
        }
    }
    acc.unwrap_or(ColType::Utf8)
}

fn infer_decimal_or_float_from_objects(rete: &Rete, tv: &TypedValues, pred_id: u32) -> ColType {
    let mut max_scale = 0u8;
    let mut entries = Vec::new();
    let mut last_obj = 0u32;
    for (_, _, obj_id) in rete.default_index().scan_iter((None, Some(pred_id), None)) {
        if obj_id == last_obj {
            continue;
        }
        last_obj = obj_id;
        match tv.lookup_object(obj_id) {
            Ok(Some(TypedEntry {
                val: TypedVal::Dec { mantissa, scale },
                ..
            })) => {
                max_scale = max_scale.max(scale);
                entries.push((mantissa, scale));
            }
            _ => return ColType::Float64,
        }
    }
    if max_scale > 38 {
        return ColType::Float64;
    }
    for (m, s) in entries {
        let diff = (max_scale - s) as usize;
        if diff > 0 && rescale_decimal(m, diff).is_none() {
            return ColType::Float64;
        }
    }
    ColType::Decimal { scale: max_scale }
}

fn verify_decimal_fit_unindexed(rete: &Rete, pred_id: u32, target_scale: u8) -> bool {
    let dict = rete.dictionary();
    let mut last_obj = 0u32;
    for (_, _, obj_id) in rete.default_index().scan_iter((None, Some(pred_id), None)) {
        if obj_id == last_obj {
            continue;
        }
        last_obj = obj_id;
        let Some(tok) = dict.object_term(obj_id) else {
            return false;
        };
        let Class::Num(n) = value::classify(&tok) else {
            return false;
        };
        let Some((1, m, s, _, _)) = n.physical_parts() else {
            return false;
        };
        if s > target_scale || rescale_decimal(m, (target_scale - s) as usize).is_none() {
            return false;
        }
    }
    true
}

#[inline]
fn rescale_decimal(mantissa: i128, scale_up: usize) -> Option<i128> {
    if scale_up == 0 {
        return Some(mantissa);
    }
    let factor = i128::try_from(*P10.get(scale_up)?).ok()?;
    mantissa.checked_mul(factor)
}

fn classify_token_col_type(tok: &str) -> ColType {
    if crate::term_order::group(tok.as_bytes()) != G_TYPED {
        return ColType::Utf8;
    }
    match value::classify(tok) {
        Class::Bool(_) => ColType::Bool,
        Class::Num(n) => match n.physical_parts() {
            Some((0, m, _, _, _)) => {
                if i64::try_from(m).is_ok() {
                    ColType::Int64
                } else {
                    ColType::Int128
                }
            }
            Some((1, _, scale, _, _)) => ColType::Decimal { scale },
            Some((2 | 3, _, _, _, _)) => ColType::Float64,
            _ => ColType::Utf8,
        },
        Class::Time(t) => match t.epoch_micros_parts() {
            Some((true, micros, _)) => {
                if i32::try_from(micros.div_euclid(MICROS_PER_DAY)).is_ok() {
                    ColType::DateDays
                } else {
                    ColType::Utf8
                }
            }
            Some((false, _, _)) => ColType::TimestampMicros,
            None => ColType::Utf8,
        },
        _ => ColType::Utf8,
    }
}

// --- Batched Columnar Table Scanner ------------------------------------------

enum SubjectCursor {
    Scan {
        pattern: crate::index::Pattern,
        dedup_prev: Option<u32>,
        cursor: u64,
        buf: Vec<u32>,
        pos: usize,
        done: bool,
    },
    Vec {
        ids: Vec<u32>,
        pos: usize,
    },
}

impl SubjectCursor {
    fn next_subject(&mut self, rete: &Rete) -> Option<u32> {
        match self {
            SubjectCursor::Vec { ids, pos } => {
                let s = ids.get(*pos).copied()?;
                *pos += 1;
                Some(s)
            }
            SubjectCursor::Scan {
                pattern,
                dedup_prev,
                cursor,
                buf,
                pos,
                done,
            } => loop {
                if *pos < buf.len() {
                    let s = buf[*pos];
                    *pos += 1;
                    return Some(s);
                }
                if *done {
                    return None;
                }
                let (triples, next_cur, finished) =
                    rete.default_index().scan_batch(*pattern, *cursor, CHUNK);
                *cursor = next_cur;
                *done = finished;
                buf.clear();
                *pos = 0;
                for (s, _, _) in triples {
                    if let Some(prev) = dedup_prev {
                        if *prev == s {
                            continue;
                        }
                        *prev = s;
                    }
                    buf.push(s);
                }
            },
        }
    }
}

/// Owned, `'static + Send` cursor state for batched columnar scanning across
/// FFI / DuckDB VTab boundaries where borrowing `&Rete` across calls is
/// impossible. Wrapped ergonomically as an `Iterator` by [`ColumnScanner`].
pub struct ColumnCursor {
    projected: Vec<ProjectedCol>,
    limit: Option<usize>,
    emitted: usize,
    text_mode: TextMode,
    subjects: SubjectCursor,
    done: bool,
}

impl ColumnCursor {
    /// Initialize an owned [`ColumnCursor`] for `rete`.
    pub fn new(
        rete: &Rete,
        class_id: Option<u32>,
        projected: &[ProjectedCol],
        filters: &[ColFilter],
        limit: Option<usize>,
        text_mode: TextMode,
    ) -> Self {
        if limit == Some(0) {
            return ColumnCursor {
                projected: projected.to_vec(),
                limit,
                emitted: 0,
                text_mode,
                subjects: SubjectCursor::Vec {
                    ids: Vec::new(),
                    pos: 0,
                },
                done: true,
            };
        }
        let subjects = build_subject_cursor(rete, class_id, projected, filters);
        ColumnCursor {
            projected: projected.to_vec(),
            limit,
            emitted: 0,
            text_mode,
            subjects,
            done: false,
        }
    }

    /// Pull the next [`CHUNK`] (`2048`)-row [`ColumnBatch`], or `None` when
    /// exhausted or `limit` is reached.
    pub fn next_batch(&mut self, rete: &Rete) -> Option<ColumnBatch> {
        if self.done {
            return None;
        }
        let max_want = match self.limit {
            Some(lim) => {
                if self.emitted >= lim {
                    self.done = true;
                    return None;
                }
                (lim - self.emitted).min(CHUNK)
            }
            None => CHUNK,
        };

        let mut surviving_subjs: Vec<u32> = Vec::with_capacity(max_want);
        let mut col_obj_lists: Vec<Vec<Vec<u32>>> = self
            .projected
            .iter()
            .map(|_| Vec::with_capacity(max_want))
            .collect();

        while surviving_subjs.len() < max_want {
            let pull = (max_want - surviving_subjs.len()).clamp(64, CHUNK);
            let mut cand_subjs = Vec::with_capacity(pull);
            for _ in 0..pull {
                let Some(s) = self.subjects.next_subject(rete) else {
                    break;
                };
                cand_subjs.push(s);
            }
            if cand_subjs.is_empty() {
                break;
            }

            let mut fetched: Vec<Option<Vec<Vec<u32>>>> = Vec::with_capacity(self.projected.len());
            let mut keep = vec![true; cand_subjs.len()];

            for col in &self.projected {
                match col {
                    ProjectedCol::Subject => fetched.push(None),
                    ProjectedCol::Predicate {
                        pred_id,
                        col_type,
                        required,
                    } => {
                        let multi = matches!(col_type, ColType::List(_));
                        let objs = fetch_predicate_objects_for_subjects(
                            rete,
                            *pred_id,
                            &cand_subjs,
                            multi,
                        );
                        if *required {
                            for (r, list) in objs.iter().enumerate() {
                                if list.is_empty() {
                                    keep[r] = false;
                                }
                            }
                        }
                        fetched.push(Some(objs));
                    }
                }
            }

            for (r, &s) in cand_subjs.iter().enumerate() {
                if !keep[r] {
                    continue;
                }
                surviving_subjs.push(s);
                for (ci, f_opt) in fetched.iter_mut().enumerate() {
                    if let Some(lists) = f_opt {
                        col_obj_lists[ci].push(std::mem::take(&mut lists[r]));
                    }
                }
                if surviving_subjs.len() == max_want {
                    break;
                }
            }
        }

        let num_rows = surviving_subjs.len();
        if num_rows == 0 {
            self.done = true;
            return None;
        }
        self.emitted += num_rows;
        if self.limit.is_some_and(|lim| self.emitted >= lim) {
            self.done = true;
        }

        let mut columns = Vec::with_capacity(self.projected.len());
        for (ci, col) in self.projected.iter().enumerate() {
            match col {
                ProjectedCol::Subject => {
                    columns.push(materialize_subjects(rete, &surviving_subjs, self.text_mode));
                }
                ProjectedCol::Predicate { col_type, .. } => {
                    columns.push(materialize_objects(
                        rete,
                        col_type,
                        &col_obj_lists[ci],
                        self.text_mode,
                    ));
                }
            }
        }

        Some(ColumnBatch { num_rows, columns })
    }
}

/// Lazy iterator yielding [`CHUNK`] (`2048`)-row [`ColumnBatch`]es.
pub struct ColumnScanner<'a> {
    rete: &'a Rete,
    cursor: ColumnCursor,
}

/// Create a batched [`ColumnScanner`] over instances of `class_id` (`Some(cid)`
/// for `?_id rdf:type <Class>`, or `None` to drive from the first required
/// predicate / all subjects), projecting ONLY `projected` columns, pushing down
/// `filters` (`P_VALUES` zone maps / `POS`), and stopping at `limit` rows.
pub fn scan_class_columns<'a>(
    rete: &'a Rete,
    class_id: Option<u32>,
    projected: &[ProjectedCol],
    filters: &[ColFilter],
    limit: Option<usize>,
    text_mode: TextMode,
) -> ColumnScanner<'a> {
    ColumnScanner {
        rete,
        cursor: ColumnCursor::new(rete, class_id, projected, filters, limit, text_mode),
    }
}

fn build_subject_cursor(
    rete: &Rete,
    class_id: Option<u32>,
    projected: &[ProjectedCol],
    filters: &[ColFilter],
) -> SubjectCursor {
    let index = rete.default_index();
    let rdf_type_pid = rete.dictionary().predicate_id(RDF_TYPE);

    if !filters.is_empty() {
        let mut current: Option<Vec<u32>> = None;
        for f in filters {
            let mut subjs = eval_col_filter_subjects(rete, f);
            subjs.sort_unstable();
            subjs.dedup();
            current = Some(match current {
                None => subjs,
                Some(prev) => intersect_sorted_u32(&prev, &subjs),
            });
            if current.as_ref().is_some_and(Vec::is_empty) {
                return SubjectCursor::Vec {
                    ids: Vec::new(),
                    pos: 0,
                };
            }
        }
        let mut cands = current.unwrap_or_default();
        if let Some(cid) = class_id {
            let Some(t_pid) = rdf_type_pid else {
                return SubjectCursor::Vec {
                    ids: Vec::new(),
                    pos: 0,
                };
            };
            if cands.len() <= 4096 {
                cands.retain(|&s| {
                    index
                        .scan_iter((Some(s), Some(t_pid), Some(cid)))
                        .next()
                        .is_some()
                });
            } else {
                let class_subjs: Vec<u32> = index
                    .scan_iter((None, Some(t_pid), Some(cid)))
                    .map(|(s, _, _)| s)
                    .collect();
                cands = intersect_sorted_u32(&cands, &class_subjs);
            }
        }
        return SubjectCursor::Vec { ids: cands, pos: 0 };
    }

    if let Some(cid) = class_id {
        let Some(t_pid) = rdf_type_pid else {
            return SubjectCursor::Vec {
                ids: Vec::new(),
                pos: 0,
            };
        };
        // In POS, `(rdf:type, cid, s)` is strictly sorted & unique on `s`.
        return SubjectCursor::Scan {
            pattern: (None, Some(t_pid), Some(cid)),
            dedup_prev: None,
            cursor: 0,
            buf: Vec::new(),
            pos: 0,
            done: false,
        };
    }

    if let Some(first_pred) = projected.iter().find_map(|c| match c {
        ProjectedCol::Predicate {
            pred_id,
            required: true,
            ..
        } => Some(*pred_id),
        _ => None,
    }) {
        let mut subjs: Vec<u32> = if index.perms().contains(IndexPermutation::Pso) {
            let mut prev = 0u32;
            index
                .scan_iter_in((None, Some(first_pred), None), IndexPermutation::Pso, None)
                .filter_map(|(s, _, _)| {
                    if s == prev {
                        None
                    } else {
                        prev = s;
                        Some(s)
                    }
                })
                .collect()
        } else {
            let mut v: Vec<u32> = index
                .scan_iter((None, Some(first_pred), None))
                .map(|(s, _, _)| s)
                .collect();
            v.sort_unstable();
            v.dedup();
            v
        };
        let _ = &mut subjs;
        return SubjectCursor::Vec { ids: subjs, pos: 0 };
    }

    // All subjects from SPO `(s, p, o)` (sorted by `s`, deduplicated via `dedup_prev`).
    SubjectCursor::Scan {
        pattern: (None, None, None),
        dedup_prev: Some(0),
        cursor: 0,
        buf: Vec::new(),
        pos: 0,
        done: false,
    }
}

fn eval_col_filter_subjects(rete: &Rete, f: &ColFilter) -> Vec<u32> {
    let Some(bound) = f.to_value_bound() else {
        return Vec::new();
    };
    if let Some(tv) = rete.typed_values() {
        if !tv.predicate_has_opaque(f.pred_id) {
            if let Ok(pairs) = tv.scan_predicate_bounds(f.pred_id, &[bound]) {
                return pairs.into_iter().map(|(s, _)| s).collect();
            }
        }
    }
    // Unindexed POS fallback: evaluate filter against dictionary terms.
    let dict = rete.dictionary();
    let op = f.op.to_sparql_op();
    let rhs_class = match f.value {
        TypedVal::Int(m) => Class::Num(Num::from_int(m)),
        TypedVal::Dec { mantissa, scale } => Class::Num(Num::from_decimal(mantissa, scale)),
        TypedVal::Float64(v) => Class::Num(Num::from_float64(v)),
        TypedVal::EpochNanos {
            micros,
            tz_offset_min,
        } => Class::Time(Temporal::from_epoch_micros(
            f.is_date,
            micros,
            tz_offset_min != TZ_UNZONED,
        )),
        TypedVal::Bool(b) => Class::Bool(b),
        TypedVal::Opaque { .. } => return Vec::new(),
    };
    let mut matching_objs = std::collections::HashSet::new();
    let mut checked_objs = std::collections::HashMap::new();
    let mut out = Vec::new();
    for (s, _, o) in rete
        .default_index()
        .scan_iter((None, Some(f.pred_id), None))
    {
        let ok = if let Some(&cached) = checked_objs.get(&o) {
            cached
        } else {
            let hit = dict
                .object_term(o)
                .map(|tok| {
                    let lc = value::classify(&tok);
                    value::compare_classified(op, &tok, &lc, "", &rhs_class) == Some(true)
                })
                .unwrap_or(false);
            checked_objs.insert(o, hit);
            if hit {
                matching_objs.insert(o);
            }
            hit
        };
        if ok {
            out.push(s);
        }
    }
    out
}

fn intersect_sorted_u32(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
        }
    }
    out
}

/// Fetch `ObjectId`s per subject in `subjs` (strictly ascending) for `pred_id`
/// using ONLY `pred_id`'s `PSO` tiles (when `PSO` is present and `subjs.len() > 32`)
/// or direct `(Some(s), Some(pred_id), None)` probes — never touching tiles of
/// unprojected predicates when `PSO` is available!
fn fetch_predicate_objects_for_subjects(
    rete: &Rete,
    pred_id: u32,
    subjs: &[u32],
    multi: bool,
) -> Vec<Vec<u32>> {
    let mut out = vec![Vec::new(); subjs.len()];
    if subjs.is_empty() || pred_id == 0 {
        return out;
    }
    let index = rete.default_index();
    let s_min = subjs[0];
    let s_max = *subjs.last().unwrap();

    if subjs.len() > 32 {
        if let Some(stream) = index.scan_iter_sorted_between(
            (None, Some(pred_id), None),
            0,
            s_min,
            u64::from(s_max) + 1,
        ) {
            let mut cursor = 0usize;
            for (s, _, o) in stream {
                while cursor < subjs.len() && subjs[cursor] < s {
                    cursor += 1;
                }
                if cursor >= subjs.len() {
                    break;
                }
                if subjs[cursor] == s && (multi || out[cursor].is_empty()) {
                    out[cursor].push(o);
                }
            }
            return out;
        }
    }

    // Small subject batch or 3-permutation file without PSO: batch-prefetch & probe.
    let pats: Vec<crate::index::Pattern> = subjs
        .iter()
        .map(|&s| (Some(s), Some(pred_id), None))
        .collect();
    index.prefetch_probe_tiles(&pats);
    for (idx, &s) in subjs.iter().enumerate() {
        for (_, _, o) in index.scan_iter((Some(s), Some(pred_id), None)) {
            out[idx].push(o);
            if !multi {
                break;
            }
        }
    }
    out
}

impl Iterator for ColumnScanner<'_> {
    type Item = ColumnBatch;

    fn next(&mut self) -> Option<ColumnBatch> {
        self.cursor.next_batch(self.rete)
    }
}

fn format_term(tok: String, mode: TextMode) -> String {
    match mode {
        TextMode::Token => tok,
        TextMode::Lexical => terms::lexical(&tok).into_owned(),
    }
}

fn materialize_subjects(rete: &Rete, subjs: &[u32], mode: TextMode) -> ColVec {
    let dict = rete.dictionary();
    dict.prefetch_subject_terms(subjs);
    let mut vals = Vec::with_capacity(subjs.len());
    let mut valid = Vec::with_capacity(subjs.len());
    for &s in subjs {
        match dict.subject_term(s) {
            Some(t) => {
                vals.push(format_term(t, mode));
                valid.push(true);
            }
            None => {
                vals.push(String::new());
                valid.push(false);
            }
        }
    }
    ColVec {
        data: ColData::Utf8(vals),
        valid,
    }
}

fn materialize_objects(
    rete: &Rete,
    col_type: &ColType,
    per_row_objs: &[Vec<u32>],
    mode: TextMode,
) -> ColVec {
    if let ColType::List(inner_ty) = col_type {
        let total_elems: usize = per_row_objs.iter().map(Vec::len).sum();
        let mut offsets = Vec::with_capacity(per_row_objs.len() + 1);
        let mut valid = Vec::with_capacity(per_row_objs.len());
        let mut flat_objs: Vec<Vec<u32>> = Vec::with_capacity(total_elems);
        offsets.push(0);
        for list in per_row_objs {
            valid.push(!list.is_empty());
            for &o in list {
                flat_objs.push(vec![o]);
            }
            offsets.push(flat_objs.len());
        }
        let child = materialize_scalar_objects(rete, inner_ty, &flat_objs, mode);
        return ColVec {
            data: ColData::List {
                offsets,
                child: Box::new(child),
            },
            valid,
        };
    }
    materialize_scalar_objects(rete, col_type, per_row_objs, mode)
}

fn materialize_scalar_objects(
    rete: &Rete,
    col_type: &ColType,
    per_row_objs: &[Vec<u32>],
    mode: TextMode,
) -> ColVec {
    let n = per_row_objs.len();
    let tv = rete.typed_values();
    let dict = rete.dictionary();
    let mut valid = vec![false; n];

    match col_type {
        ColType::Int64 => {
            let mut buf = vec![0i64; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_i64(tv, dict, oid) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::Int64(buf),
                valid,
            }
        }
        ColType::Int128 => {
            let mut buf = vec![0i128; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_i128(tv, dict, oid) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::Int128(buf),
                valid,
            }
        }
        ColType::Decimal { scale } => {
            let target_scale = *scale;
            let mut buf = vec![0i128; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_decimal(tv, dict, oid, target_scale) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::Decimal {
                    values: buf,
                    scale: target_scale,
                },
                valid,
            }
        }
        ColType::Float64 => {
            let mut buf = vec![0.0f64; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_f64(tv, dict, oid) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::Float64(buf),
                valid,
            }
        }
        ColType::DateDays => {
            let mut buf = vec![0i32; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_date_days(tv, dict, oid) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::DateDays(buf),
                valid,
            }
        }
        ColType::TimestampMicros => {
            let mut buf = vec![0i64; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_timestamp_micros(tv, dict, oid) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::TimestampMicros(buf),
                valid,
            }
        }
        ColType::Bool => {
            let mut buf = vec![false; n];
            for (r, list) in per_row_objs.iter().enumerate() {
                let Some(&oid) = list.first() else { continue };
                if let Some(v) = decode_bool(tv, dict, oid) {
                    buf[r] = v;
                    valid[r] = true;
                }
            }
            ColVec {
                data: ColData::Bool(buf),
                valid,
            }
        }
        ColType::Utf8 | ColType::List(_) => {
            let nodes: Vec<u32> = per_row_objs
                .iter()
                .filter_map(|l| l.first().map(|&o| dict.object_node(o)))
                .collect();
            dict.prefetch_terms(&nodes, &[]);
            let mut buf = Vec::with_capacity(n);
            for (r, list) in per_row_objs.iter().enumerate() {
                match list.first().and_then(|&oid| dict.object_term(oid)) {
                    Some(tok) => {
                        let expanded = dict.expand_blob(terms::into_canonical_literal(tok));
                        buf.push(format_term(expanded, mode));
                        valid[r] = true;
                    }
                    None => buf.push(String::new()),
                }
            }
            ColVec {
                data: ColData::Utf8(buf),
                valid,
            }
        }
    }
}

#[inline]
fn decode_i64(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
) -> Option<i64> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::Int(m) => return i64::try_from(m).ok(),
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Num(n) => match n.physical_parts() {
            Some((0, m, _, _, _)) => i64::try_from(m).ok(),
            _ => None,
        },
        _ => None,
    }
}

#[inline]
fn decode_i128(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
) -> Option<i128> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::Int(m) => return Some(m),
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Num(n) => match n.physical_parts() {
            Some((0, m, _, _, _)) => Some(m),
            _ => None,
        },
        _ => None,
    }
}

#[inline]
fn decode_decimal(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
    target_scale: u8,
) -> Option<i128> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::Dec { mantissa, scale } if scale <= target_scale => {
                    return rescale_decimal(mantissa, (target_scale - scale) as usize);
                }
                TypedVal::Int(m) => return rescale_decimal(m, target_scale as usize),
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Num(n) => match n.physical_parts() {
            Some((0, m, _, _, _)) => rescale_decimal(m, target_scale as usize),
            Some((1, m, s, _, _)) if s <= target_scale => {
                rescale_decimal(m, (target_scale - s) as usize)
            }
            _ => None,
        },
        _ => None,
    }
}

#[inline]
fn decode_f64(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
) -> Option<f64> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::Float64(v) => return Some(v),
                TypedVal::Int(m) => return Some(m as f64),
                TypedVal::Dec { mantissa, scale } => {
                    return Some(Num::from_decimal(mantissa, scale).double_val());
                }
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Num(n) => Some(n.double_val()),
        _ => None,
    }
}

#[inline]
fn decode_date_days(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
) -> Option<i32> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::EpochNanos {
                    micros,
                    tz_offset_min,
                } if tv.datatypes().kind(entry.dt_id) == DtKind::XsdDate => {
                    return epoch_to_date_days(micros, tz_offset_min);
                }
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Time(t) => match t.epoch_micros_parts() {
            Some((true, micros, zoned)) => {
                let tz_min = if !zoned {
                    TZ_UNZONED
                } else {
                    terms::literal_lexical(&tok)
                        .and_then(|lex| value::split_timezone(&lex).and_then(|(_, m)| m))
                        .and_then(|m| i16::try_from(m).ok())
                        .unwrap_or(0)
                };
                epoch_to_date_days(micros, tz_min)
            }
            _ => None,
        },
        _ => None,
    }
}

#[inline]
fn decode_timestamp_micros(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
) -> Option<i64> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::EpochNanos { micros, .. }
                    if tv.datatypes().kind(entry.dt_id) == DtKind::XsdDateTime =>
                {
                    return Some(micros);
                }
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Time(t) => match t.epoch_micros_parts() {
            Some((false, micros, _)) => Some(micros),
            _ => None,
        },
        _ => None,
    }
}

#[inline]
fn decode_bool(
    tv: Option<&TypedValues>,
    dict: &crate::dictionary::Dictionary,
    oid: u32,
) -> Option<bool> {
    if let Some(tv) = tv {
        if let Ok(Some(entry)) = tv.lookup_object(oid) {
            match entry.val {
                TypedVal::Bool(b) => return Some(b),
                TypedVal::Opaque { .. } => {}
                _ => return None,
            }
        } else {
            return None;
        }
    }
    let tok = dict.object_term(oid)?;
    match value::classify(&tok) {
        Class::Bool(b) => Some(b),
        _ => None,
    }
}

// --- Projected Triple Scanner (for DuckDB `rete_triples`) --------------------

/// Decoded batch for [`query_triples_projected`], materializing ONLY requested
/// triple columns (`0 = s`, `1 = p`, `2 = o`, `3 = o_datatype`, `4 = o_lang`).
#[derive(Debug, Default)]
pub struct ProjectedTripleBatch {
    /// Number of triples in this batch.
    pub num_rows: usize,
    /// Lexical subjects (populated only when column `0` is projected).
    pub s: Vec<String>,
    /// Lexical predicates (populated only when column `1` is projected).
    pub p: Vec<String>,
    /// Lexical objects (populated only when column `2` is projected).
    pub o: Vec<String>,
    /// Object datatype IRIs (populated only when column `3` is projected).
    pub o_datatype: Vec<Option<String>>,
    /// Object language tags (populated only when column `4` is projected).
    pub o_lang: Vec<Option<String>>,
}

/// Resumable projected triple batch scan (`rete_triples`), skipping dictionary
/// chunk faults for unprojected roles (`SELECT count(*)` or `SELECT s`) and
/// reading Group 3 `o_datatype` directly from `P_VALUES`
/// [`crate::typed_values::DatatypeTable`]
/// without touching `DICT_DATA` when `o` is unprojected.
#[allow(clippy::too_many_arguments)]
pub fn query_triples_projected(
    rete: &Rete,
    graph: Option<&str>,
    s: Option<&str>,
    p: Option<&str>,
    o: Option<&str>,
    projected_cols: &[usize],
    cursor: u64,
    max_quads: usize,
) -> (ProjectedTripleBatch, u64, bool) {
    let index = match graph {
        None => rete.default_index(),
        Some(g) => match rete.graph_index(g) {
            Some(i) => i,
            None => return (ProjectedTripleBatch::default(), cursor, true),
        },
    };
    let Some(pattern) = rete.resolve_query_pattern(s, p, o) else {
        return (ProjectedTripleBatch::default(), cursor, true);
    };
    let (ids, next, done) = index.scan_batch(pattern, cursor, max_quads);
    let n = ids.len();
    if n == 0 {
        return (ProjectedTripleBatch::default(), next, done);
    }

    let want_s = projected_cols.contains(&0);
    let want_p = projected_cols.contains(&1);
    let want_o = projected_cols.contains(&2);
    let want_dt = projected_cols.contains(&3);
    let want_lang = projected_cols.contains(&4);

    let dict = rete.dictionary();
    let tv = rete.typed_values();

    // Prefetch ONLY the dictionary chunks required by the projected columns!
    if want_s || want_p || want_o || want_dt || want_lang {
        let mut nodes = Vec::new();
        let mut preds = Vec::new();
        for &(sid, pid, oid) in &ids {
            if want_s {
                nodes.push(dict.subject_node(sid));
            }
            if want_p {
                preds.push(pid);
            }
            if want_o {
                nodes.push(dict.object_node(oid));
            } else if want_dt || want_lang {
                // With `P_VALUES`, only `G_TEXT` objects need `DICT_DATA` for `o_datatype`/`o_lang`!
                let needs_dict = match tv.and_then(|t| t.object_group(oid)) {
                    Some((G_TEXT, _, _)) => true,
                    Some((G_TYPED, _, _)) => !want_dt, // Group 3 has no lang; dt comes from DatatypeTable
                    Some(_) => false, // Blank, IRI, QuotedTriple have neither dt nor lang
                    None => true,
                };
                if needs_dict {
                    nodes.push(dict.object_node(oid));
                }
            }
        }
        if !nodes.is_empty() || !preds.is_empty() {
            dict.prefetch_terms(&nodes, &preds);
        }
    }

    let mut batch = ProjectedTripleBatch {
        num_rows: n,
        s: if want_s {
            Vec::with_capacity(n)
        } else {
            Vec::new()
        },
        p: if want_p {
            Vec::with_capacity(n)
        } else {
            Vec::new()
        },
        o: if want_o {
            Vec::with_capacity(n)
        } else {
            Vec::new()
        },
        o_datatype: if want_dt {
            Vec::with_capacity(n)
        } else {
            Vec::new()
        },
        o_lang: if want_lang {
            Vec::with_capacity(n)
        } else {
            Vec::new()
        },
    };

    for &(sid, pid, oid) in &ids {
        if want_s {
            let tok = dict.subject_term(sid).unwrap_or_default();
            batch.s.push(terms::lexical(&tok).into_owned());
        }
        if want_p {
            let tok = dict.predicate_term(pid).unwrap_or_default();
            batch.p.push(terms::lexical(&tok).into_owned());
        }
        if want_o {
            let raw = dict.object_term(oid).unwrap_or_default();
            let tok = dict.expand_blob(terms::into_canonical_literal(raw));
            if want_dt {
                batch.o_datatype.push(terms::literal_datatype(&tok));
            }
            if want_lang {
                batch
                    .o_lang
                    .push(terms::lang_tag(&tok).filter(|l| !l.is_empty()));
            }
            batch.o.push(terms::lexical(&tok).into_owned());
        } else if want_dt || want_lang {
            if let Some(tv) = tv {
                if let Some((grp, si, local)) = tv.object_group(oid) {
                    match grp {
                        G_TYPED => {
                            if want_lang {
                                batch.o_lang.push(None);
                            }
                            if want_dt {
                                let dt = tv
                                    .lookup_section_local(si as usize, local)
                                    .ok()
                                    .flatten()
                                    .and_then(|e| tv.datatypes().iri(e.dt_id).map(str::to_string))
                                    .or_else(|| {
                                        dict.object_term(oid)
                                            .and_then(|t| terms::literal_datatype(&t))
                                    });
                                batch.o_datatype.push(dt);
                            }
                            continue;
                        }
                        G_TEXT => {}
                        _ => {
                            if want_dt {
                                batch.o_datatype.push(None);
                            }
                            if want_lang {
                                batch.o_lang.push(None);
                            }
                            continue;
                        }
                    }
                }
            }
            let raw = dict.object_term(oid).unwrap_or_default();
            let tok = terms::into_canonical_literal(raw);
            if want_dt {
                batch.o_datatype.push(terms::literal_datatype(&tok));
            }
            if want_lang {
                batch
                    .o_lang
                    .push(terms::lang_tag(&tok).filter(|l| !l.is_empty()));
            }
        }
    }

    (batch, next, done)
}
