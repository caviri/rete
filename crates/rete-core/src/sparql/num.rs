//! Exact numeric arithmetic for SPARQL's `+ - * /`, `SUM`, `AVG` and the
//! numeric built-ins (SPARQL 1.1 §17.3, XPath F&O 3.1 §4.2 type promotion).
//!
//! A [`Number`] keeps its XSD type:
//!
//! - [`Number::Int`] — `xsd:integer` and every type derived from it, an `i128`;
//! - [`Number::Dec`] — `xsd:decimal`, a scaled integer `m / 10^s` with
//!   `s <= 38`;
//! - [`Number::Float`] / [`Number::Double`] — IEEE `xsd:float` / `xsd:double`.
//!
//! Promotion is integer < decimal < float < double: the result has the type of
//! the wider operand, except `integer / integer`, which is a decimal.
//!
//! **Limits, never a wrong value.** An integer result that does not fit an
//! `i128` (about ±1.7e38) is an error ([`NumErr::Overflow`]), not a wrapped or
//! rounded number. A decimal is exact for `+ - *` while its digits fit an
//! `i128` (38 digits); a result that needs more is rounded half to even to the
//! most digits that fit. `/` on integers and decimals gives 34 significant
//! digits, rounded half to even, or fewer when the quotient is exact. The
//! slow paths (a result that does not fit 128 bits) run in a 256-bit
//! intermediate, so they are exact before they round once.

pub(crate) const XSD: &str = "http://www.w3.org/2001/XMLSchema#";

/// The most fractional digits a [`Number::Dec`] keeps (`10^38` fits an `i128`).
const MAX_SCALE: u32 = 38;
/// Significant digits of an inexact quotient.
const DIV_DIGITS: u32 = 34;

pub(crate) const P10: [u128; 39] = {
    let mut t = [1u128; 39];
    let mut i = 1;
    while i < 39 {
        t[i] = t[i - 1] * 10;
        i += 1;
    }
    t
};

/// A numeric value with its XSD type.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Number {
    Int(i128),
    /// `mantissa / 10^scale`.
    Dec(i128, u32),
    Float(f32),
    Double(f64),
}

/// Why an arithmetic operation has no value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NumErr {
    /// `x / 0` on integers or decimals (IEEE types give INF or NaN instead).
    DivZero,
    /// The result does not fit (see the module docs).
    Overflow,
}

type Res = Result<Number, NumErr>;

// --- 256-bit intermediates -----------------------------------------------------

/// Unsigned 256-bit, little-endian limbs. Only what the slow paths need.
#[derive(Clone, Copy, PartialEq, Eq)]
struct U256([u64; 4]);

#[allow(clippy::needless_range_loop)]
impl U256 {
    fn from_u128(x: u128) -> U256 {
        U256([x as u64, (x >> 64) as u64, 0, 0])
    }

    fn mul_u128(a: u128, b: u128) -> U256 {
        let (a0, a1) = (a as u64 as u128, a >> 64);
        let (b0, b1) = (b as u64 as u128, b >> 64);
        let (p00, p01, p10, p11) = (a0 * b0, a0 * b1, a1 * b0, a1 * b1);
        let mut r = [0u64; 4];
        r[0] = p00 as u64;
        let t = (p00 >> 64) + (p01 as u64 as u128) + (p10 as u64 as u128);
        r[1] = t as u64;
        let t = (t >> 64) + (p01 >> 64) + (p10 >> 64) + (p11 as u64 as u128);
        r[2] = t as u64;
        r[3] = ((t >> 64) + (p11 >> 64)) as u64;
        U256(r)
    }

    fn mul_small(self, m: u64) -> Option<U256> {
        let mut r = [0u64; 4];
        let mut carry = 0u128;
        for (i, limb) in self.0.iter().enumerate() {
            let t = u128::from(*limb) * u128::from(m) + carry;
            r[i] = t as u64;
            carry = t >> 64;
        }
        (carry == 0).then_some(U256(r))
    }

    fn mul_pow10(mut self, mut k: u32) -> Option<U256> {
        while k > 0 {
            let step = k.min(19);
            self = self.mul_small(10u64.pow(step))?;
            k -= step;
        }
        Some(self)
    }

    fn div_small(self, d: u64) -> (U256, u64) {
        let mut q = [0u64; 4];
        let mut rem = 0u128;
        for i in (0..4).rev() {
            let cur = (rem << 64) | u128::from(self.0[i]);
            q[i] = (cur / u128::from(d)) as u64;
            rem = cur % u128::from(d);
        }
        (U256(q), rem as u64)
    }

    fn add(self, o: U256) -> Option<U256> {
        let mut r = [0u64; 4];
        let mut carry = false;
        for i in 0..4 {
            let (s, c1) = self.0[i].overflowing_add(o.0[i]);
            let (s, c2) = s.overflowing_add(u64::from(carry));
            r[i] = s;
            carry = c1 || c2;
        }
        (!carry).then_some(U256(r))
    }

    /// `self - o`, `self >= o`.
    fn sub(self, o: U256) -> U256 {
        let mut r = [0u64; 4];
        let mut borrow = false;
        for i in 0..4 {
            let (s, b1) = self.0[i].overflowing_sub(o.0[i]);
            let (s, b2) = s.overflowing_sub(u64::from(borrow));
            r[i] = s;
            borrow = b1 || b2;
        }
        U256(r)
    }

    fn cmp(&self, o: &U256) -> std::cmp::Ordering {
        for i in (0..4).rev() {
            match self.0[i].cmp(&o.0[i]) {
                std::cmp::Ordering::Equal => {}
                x => return x,
            }
        }
        std::cmp::Ordering::Equal
    }

    fn to_u128(self) -> Option<u128> {
        (self.0[2] == 0 && self.0[3] == 0)
            .then(|| u128::from(self.0[0]) | (u128::from(self.0[1]) << 64))
    }
}

/// A signed 256-bit magnitude.
#[derive(Clone, Copy)]
struct Wide {
    neg: bool,
    mag: U256,
}

impl Wide {
    fn from_i128(m: i128, scale_up: u32) -> Option<Wide> {
        Some(Wide {
            neg: m < 0,
            mag: U256::from_u128(m.unsigned_abs()).mul_pow10(scale_up)?,
        })
    }

    fn add(self, o: Wide) -> Option<Wide> {
        if self.neg == o.neg {
            return Some(Wide {
                neg: self.neg,
                mag: self.mag.add(o.mag)?,
            });
        }
        Some(match self.mag.cmp(&o.mag) {
            std::cmp::Ordering::Less => Wide {
                neg: o.neg,
                mag: o.mag.sub(self.mag),
            },
            _ => Wide {
                neg: self.neg,
                mag: self.mag.sub(o.mag),
            },
        })
    }
}

/// `±mag / 10^scale` as a decimal: exact when it fits, else rounded half to
/// even to the most digits that fit (scale at most 38, mantissa an `i128`).
/// An integer part too large for an `i128` is an overflow.
fn fit(neg: bool, mut mag: U256, scale: i64) -> Res {
    let mut scale = if scale < 0 {
        mag = mag.mul_pow10((-scale) as u32).ok_or(NumErr::Overflow)?;
        0
    } else {
        scale as u32
    };
    let limit = U256::from_u128(i128::MAX as u128);
    let mut last = 0u64;
    let mut sticky = false;
    let mut dropped = false;
    while scale > MAX_SCALE || mag.cmp(&limit) == std::cmp::Ordering::Greater {
        if scale == 0 {
            return Err(NumErr::Overflow);
        }
        let (q, r) = mag.div_small(10);
        sticky |= dropped && last != 0;
        last = r;
        dropped = true;
        mag = q;
        scale -= 1;
    }
    let mut m = mag.to_u128().ok_or(NumErr::Overflow)?;
    if dropped && (last > 5 || (last == 5 && (sticky || m & 1 == 1))) {
        m += 1;
        if m > i128::MAX as u128 {
            return Err(NumErr::Overflow);
        }
    }
    let m = m as i128;
    Ok(Number::Dec(if neg { -m } else { m }, scale))
}

// --- constructing numbers --------------------------------------------------------

impl Number {
    /// A decimal `m / 10^s` with any scale: past 38 digits it rounds (half to
    /// even) to scale 38.
    pub(crate) fn decimal(m: i128, s: u32) -> Number {
        if s <= MAX_SCALE {
            return Number::Dec(m, s);
        }
        fit(m < 0, U256::from_u128(m.unsigned_abs()), i64::from(s)).unwrap_or(Number::Dec(0, 0))
    }

    /// A decimal from a double's shortest round-trip digits (`0.1e0` is
    /// `0.1`); `None` for NaN, an infinity, or a value past the decimal range.
    pub(crate) fn decimal_from_f64(v: f64) -> Option<Number> {
        if !v.is_finite() {
            return None;
        }
        let text = format!("{v}");
        parse_decimal(&text)
    }

    fn rank(self) -> u8 {
        match self {
            Number::Int(_) => 0,
            Number::Dec(..) => 1,
            Number::Float(_) => 2,
            Number::Double(_) => 3,
        }
    }

    /// The value as an `f64` (an integer or decimal correctly rounded).
    pub(crate) fn to_f64(self) -> f64 {
        match self {
            Number::Int(i) => i as f64,
            Number::Dec(m, s) => dec_to_f64(m, s),
            Number::Float(f) => f64::from(f),
            Number::Double(d) => d,
        }
    }

    pub(crate) fn to_f32(self) -> f32 {
        match self {
            Number::Float(f) => f,
            Number::Double(d) => d as f32,
            Number::Int(i) => i as f32,
            Number::Dec(m, s) => dec_to_f64(m, s) as f32,
        }
    }

    /// `(mantissa, scale)` of an integer or a decimal.
    pub(crate) fn exact(self) -> Option<(i128, u32)> {
        match self {
            Number::Int(i) => Some((i, 0)),
            Number::Dec(m, s) => Some((m, s)),
            _ => None,
        }
    }

    /// The datatype's local name.
    #[cfg(test)]
    pub(crate) fn type_name(self) -> &'static str {
        match self {
            Number::Int(_) => "integer",
            Number::Dec(..) => "decimal",
            Number::Float(_) => "float",
            Number::Double(_) => "double",
        }
    }
}

fn dec_to_f64(m: i128, s: u32) -> f64 {
    const EXACT: [f64; 23] = [
        1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16,
        1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
    ];
    if m.unsigned_abs() < (1 << 53) && s <= 22 {
        // Both exact, so one correctly rounded division.
        return m as f64 / EXACT[s as usize];
    }
    dec_lex(m, s).parse().unwrap_or(f64::NAN)
}

/// An `xsd:decimal` lexical form (`[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)`) as a
/// decimal; digits past 38 fractional places round, an integer part past 38
/// digits is `None`.
pub(crate) fn parse_decimal(lex: &str) -> Option<Number> {
    let (neg, body) = match lex.as_bytes().first()? {
        b'-' => (true, &lex[1..]),
        b'+' => (false, &lex[1..]),
        _ => (false, lex),
    };
    let (int, frac) = body.split_once('.').unwrap_or((body, ""));
    let digits = |s: &str| s.bytes().all(|c| c.is_ascii_digit());
    if (int.is_empty() && frac.is_empty()) || !digits(int) || !digits(frac) {
        return None;
    }
    let frac = frac.trim_end_matches('0');
    let int = int.trim_start_matches('0');
    // Accumulate in 256 bits so that long forms round once, correctly.
    let mut mag = U256::from_u128(0);
    for c in int.bytes().chain(frac.bytes()) {
        mag = mag
            .mul_small(10)?
            .add(U256::from_u128(u128::from(c - b'0')))?;
    }
    fit(neg, mag, frac.len() as i64).ok()
}

/// An `xsd:integer` lexical form as an `i128`.
pub(crate) fn parse_integer(lex: &str) -> Option<i128> {
    let body = lex.strip_prefix('+').unwrap_or(lex);
    let digits = body.strip_prefix('-').unwrap_or(body);
    if digits.is_empty() || !digits.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    body.parse().ok()
}

// --- the operators -----------------------------------------------------------------

enum Pair {
    Int(i128, i128),
    Dec((i128, u32), (i128, u32)),
    Float(f32, f32),
    Double(f64, f64),
}

#[inline]
fn promote(a: Number, b: Number) -> Pair {
    match (a, b) {
        (Number::Int(x), Number::Int(y)) => Pair::Int(x, y),
        (Number::Double(x), Number::Double(y)) => Pair::Double(x, y),
        _ => match a.rank().max(b.rank()) {
            1 => Pair::Dec(a.exact().unwrap_or((0, 0)), b.exact().unwrap_or((0, 0))),
            2 => Pair::Float(a.to_f32(), b.to_f32()),
            _ => Pair::Double(a.to_f64(), b.to_f64()),
        },
    }
}

#[inline]
pub(crate) fn add(a: Number, b: Number) -> Res {
    match promote(a, b) {
        Pair::Int(x, y) => x.checked_add(y).map(Number::Int).ok_or(NumErr::Overflow),
        Pair::Dec(x, y) => dec_add(x, y, false),
        Pair::Float(x, y) => Ok(Number::Float(x + y)),
        Pair::Double(x, y) => Ok(Number::Double(x + y)),
    }
}

#[inline]
pub(crate) fn sub(a: Number, b: Number) -> Res {
    match promote(a, b) {
        Pair::Int(x, y) => x.checked_sub(y).map(Number::Int).ok_or(NumErr::Overflow),
        Pair::Dec(x, y) => dec_add(x, y, true),
        Pair::Float(x, y) => Ok(Number::Float(x - y)),
        Pair::Double(x, y) => Ok(Number::Double(x - y)),
    }
}

#[inline]
pub(crate) fn mul(a: Number, b: Number) -> Res {
    match promote(a, b) {
        Pair::Int(x, y) => x.checked_mul(y).map(Number::Int).ok_or(NumErr::Overflow),
        Pair::Dec(x, y) => dec_mul(x, y),
        Pair::Float(x, y) => Ok(Number::Float(x * y)),
        Pair::Double(x, y) => Ok(Number::Double(x * y)),
    }
}

#[inline]
pub(crate) fn div(a: Number, b: Number) -> Res {
    match promote(a, b) {
        Pair::Int(x, y) => {
            if y == 0 {
                return Err(NumErr::DivZero);
            }
            // Exact quotients are the common case (a count over a count).
            if x.checked_rem(y) == Some(0) {
                if let Some(q) = x.checked_div(y) {
                    return Ok(Number::Dec(q, 0));
                }
            }
            dec_div((x, 0), (y, 0))
        }
        Pair::Dec(x, y) => {
            if y.0 == 0 {
                return Err(NumErr::DivZero);
            }
            dec_div(x, y)
        }
        Pair::Float(x, y) => Ok(Number::Float(x / y)),
        Pair::Double(x, y) => Ok(Number::Double(x / y)),
    }
}

pub(crate) fn neg(a: Number) -> Res {
    match a {
        Number::Int(x) => x.checked_neg().map(Number::Int).ok_or(NumErr::Overflow),
        Number::Dec(m, s) => m
            .checked_neg()
            .map(|m| Number::Dec(m, s))
            .ok_or(NumErr::Overflow),
        Number::Float(x) => Ok(Number::Float(-x)),
        Number::Double(x) => Ok(Number::Double(-x)),
    }
}

fn dec_add(x: (i128, u32), y: (i128, u32), sub: bool) -> Res {
    let s = x.1.max(y.1);
    let up = |m: i128, by: u32| m.checked_mul(P10[by as usize] as i128);
    if let (Some(a), Some(b)) = (up(x.0, s - x.1), up(y.0, s - y.1)) {
        let r = if sub {
            a.checked_sub(b)
        } else {
            a.checked_add(b)
        };
        if let Some(r) = r {
            return Ok(Number::Dec(r, s));
        }
    }
    let a = Wide::from_i128(x.0, s - x.1).ok_or(NumErr::Overflow)?;
    let mut b = Wide::from_i128(y.0, s - y.1).ok_or(NumErr::Overflow)?;
    if sub {
        b.neg = !b.neg;
    }
    let r = a.add(b).ok_or(NumErr::Overflow)?;
    fit(r.neg && r.mag != U256::from_u128(0), r.mag, i64::from(s))
}

fn dec_mul(x: (i128, u32), y: (i128, u32)) -> Res {
    let s = x.1 + y.1;
    if s <= MAX_SCALE {
        if let Some(m) = x.0.checked_mul(y.0) {
            return Ok(Number::Dec(m, s));
        }
    }
    let mag = U256::mul_u128(x.0.unsigned_abs(), y.0.unsigned_abs());
    fit((x.0 < 0) != (y.0 < 0), mag, i64::from(s))
}

fn digits(x: u128) -> u32 {
    if x == 0 {
        0
    } else {
        x.ilog10() + 1
    }
}

/// `floor(r * 10^k / b)` and the remainder, `r < b`, without overflowing.
fn div_chunk(r: u128, b: u128, k: u32) -> (u128, u128) {
    if let Some(x) = r.checked_mul(P10[k as usize]) {
        return (x / b, x % b);
    }
    let (mut q, mut r) = (0u128, r);
    for _ in 0..k {
        let (d, nr) = match r.checked_mul(10) {
            Some(x) => (x / b, x % b),
            None => {
                // `r + r + …` ten times, with `b` taken off when it is passed:
                // neither the sum nor `10 r` overflows 128 bits that way.
                let (mut acc, mut d) = (0u128, 0u128);
                for _ in 0..10 {
                    acc += r;
                    if acc >= b {
                        acc -= b;
                        d += 1;
                    }
                }
                (d, acc)
            }
        };
        q = q * 10 + d;
        r = nr;
    }
    (q, r)
}

/// `x / y` on exact values, `y != 0`: 34 significant digits, half to even,
/// unless the quotient is exact.
fn dec_div(x: (i128, u32), y: (i128, u32)) -> Res {
    let neg = (x.0 < 0) != (y.0 < 0);
    let (a, b) = (x.0.unsigned_abs(), y.0.unsigned_abs());
    let mut mant = a / b;
    let mut r = a % b;
    let mut f = 0i64;
    while r != 0 && digits(mant) <= DIV_DIGITS {
        let have = digits(mant);
        let chunk = if mant == 0 {
            18
        } else {
            (DIV_DIGITS + 1 - have).min(18)
        };
        let (c, nr) = div_chunk(r, b, chunk);
        mant = mant * P10[chunk as usize] + c;
        r = nr;
        f += i64::from(chunk);
    }
    let mut scale = f + i64::from(x.1) - i64::from(y.1);
    if r != 0 {
        // Inexact: round to 34 digits (the loop left at least 35).
        let d = digits(mant);
        if d > DIV_DIGITS {
            let drop = d - DIV_DIGITS;
            let p = P10[drop as usize];
            let rem = mant % p;
            mant /= p;
            scale -= i64::from(drop);
            // Something is left of the divisor (`r != 0`): a tie is above half.
            if rem * 2 >= p {
                mant += 1;
            }
        }
    }
    fit(neg && mant != 0, U256::from_u128(mant), scale)
}

// --- the numeric built-ins -------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Rounding {
    Ceil,
    Floor,
    Round,
    Trunc,
}

pub(crate) fn abs(a: Number) -> Res {
    match a {
        Number::Int(x) => x.checked_abs().map(Number::Int).ok_or(NumErr::Overflow),
        Number::Dec(m, s) => m
            .checked_abs()
            .map(|m| Number::Dec(m, s))
            .ok_or(NumErr::Overflow),
        Number::Float(x) => Ok(Number::Float(x.abs())),
        Number::Double(x) => Ok(Number::Double(x.abs())),
    }
}

/// CEIL / FLOOR / ROUND / trunc, keeping the type. ROUND takes a tie toward
/// +INF (`ROUND(-2.5)` is `-2`), as XPath's `fn:round` does.
pub(crate) fn round(a: Number, how: Rounding) -> Res {
    match a {
        Number::Int(_) => Ok(a),
        Number::Dec(m, s) => {
            if s == 0 {
                return Ok(a);
            }
            let p = P10[s as usize] as i128;
            let q = m.div_euclid(p);
            let r = m.rem_euclid(p);
            let q = match how {
                Rounding::Floor => q,
                Rounding::Ceil => q + i128::from(r != 0),
                Rounding::Trunc => q + i128::from(m < 0 && r != 0),
                Rounding::Round => q + i128::from(r >= p - r),
            };
            Ok(Number::Dec(q, 0))
        }
        Number::Float(x) => Ok(Number::Float(round_f64(f64::from(x), how) as f32)),
        Number::Double(x) => Ok(Number::Double(round_f64(x, how))),
    }
}

fn round_f64(x: f64, how: Rounding) -> f64 {
    match how {
        Rounding::Ceil => x.ceil(),
        Rounding::Floor => x.floor(),
        Rounding::Trunc => x.trunc(),
        Rounding::Round => {
            if !x.is_finite() {
                return x;
            }
            let f = x.floor();
            let r = if x - f >= 0.5 { f + 1.0 } else { f };
            // A negative value that rounds to zero is `-0`.
            if r == 0.0 && x.is_sign_negative() {
                -0.0
            } else {
                r
            }
        }
    }
}

// --- lexical forms ---------------------------------------------------------------------

pub(crate) fn dec_lex(m: i128, s: u32) -> String {
    let mut mag = m.unsigned_abs();
    let mut s = s as usize;
    while s > 0 && mag.is_multiple_of(10) {
        mag /= 10;
        s -= 1;
    }
    let digits = mag.to_string();
    let sign = if m < 0 { "-" } else { "" };
    if digits.len() > s {
        let (int, frac) = digits.split_at(digits.len() - s);
        if frac.is_empty() {
            format!("{sign}{int}.0")
        } else {
            format!("{sign}{int}.{frac}")
        }
    } else {
        format!("{sign}0.{}{digits}", "0".repeat(s - digits.len()))
    }
}

/// `xsd:double` canonical form: `3.0E0`, `1.5E-5`, `INF`, `-INF`, `NaN`.
pub(crate) fn double_lex(v: f64) -> String {
    float_lex(v.is_nan(), v.is_infinite(), v < 0.0, || format!("{v:E}"))
}

/// `xsd:float` canonical form.
pub(crate) fn float_lex(
    nan: bool,
    inf: bool,
    negative: bool,
    sci: impl FnOnce() -> String,
) -> String {
    if nan {
        return "NaN".into();
    }
    if inf {
        return if negative { "-INF" } else { "INF" }.into();
    }
    let s = sci();
    match s.split_once('E') {
        Some((m, e)) if !m.contains('.') => format!("{m}.0E{e}"),
        _ => s,
    }
}

fn single_lex(v: f32) -> String {
    float_lex(v.is_nan(), v.is_infinite(), v < 0.0, || format!("{v:E}"))
}

impl Number {
    /// The canonical lexical form.
    pub(crate) fn lexical(self) -> String {
        match self {
            Number::Int(i) => i.to_string(),
            Number::Dec(m, s) => dec_lex(m, s),
            Number::Float(f) => single_lex(f),
            Number::Double(d) => double_lex(d),
        }
    }

    /// The N-Triples term: `"3"^^<…#integer>`.
    pub(crate) fn term(self) -> String {
        let ty = match self {
            Number::Int(_) => "integer",
            Number::Dec(..) => "decimal",
            Number::Float(_) => "float",
            Number::Double(_) => "double",
        };
        format!("\"{}\"^^<{XSD}{ty}>", self.lexical())
    }

    /// The XPath `fn:string` form: a double or float whose magnitude is in
    /// `[1e-6, 1e6)` is written without an exponent (`1000`, not `1.0E3`).
    pub(crate) fn string_form(self) -> String {
        let plain = |v: f64| v == 0.0 || (1e-6..1e6).contains(&v.abs());
        match self {
            Number::Double(d) if plain(d) => format!("{d}"),
            Number::Float(f) if plain(f64::from(f)) => format!("{f}"),
            Number::Double(_) | Number::Float(_) => self.lexical(),
            n => n.lexical().trim_end_matches(".0").to_string(),
        }
    }
}

/// `n` counted, as an `xsd:integer` term.
pub(crate) fn int_term(n: i128) -> String {
    format!("\"{n}\"^^<{XSD}integer>")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn d(s: &str) -> Number {
        parse_decimal(s).unwrap()
    }

    fn lex(r: Res) -> String {
        r.map(Number::term).unwrap_or_else(|e| format!("{e:?}"))
    }

    #[test]
    fn promotion() {
        let int = Number::Int(2);
        assert_eq!(
            lex(mul(d("0.25"), Number::Int(4))),
            "\"1.0\"^^<http://www.w3.org/2001/XMLSchema#decimal>"
        );
        assert_eq!(add(int, Number::Int(3)), Ok(Number::Int(5)));
        assert_eq!(
            div(Number::Int(1), Number::Int(2)).unwrap().lexical(),
            "0.5"
        );
        assert_eq!(add(int, Number::Float(1.5)).unwrap().type_name(), "float");
        assert_eq!(
            add(Number::Float(1.5), Number::Double(1.0))
                .unwrap()
                .type_name(),
            "double"
        );
        assert_eq!(
            add(d("1.5"), Number::Double(1.0)).unwrap().type_name(),
            "double"
        );
    }

    #[test]
    fn decimals_are_exact() {
        assert_eq!(add(d("0.1"), d("0.2")).unwrap().lexical(), "0.3");
        assert_eq!(sub(d("0.3"), d("0.1")).unwrap().lexical(), "0.2");
        assert_eq!(mul(d("1.1"), d("1.1")).unwrap().lexical(), "1.21");
    }

    #[test]
    fn division_digits() {
        assert_eq!(
            div(d("1.0"), Number::Int(3)).unwrap().lexical(),
            "0.3333333333333333333333333333333333"
        );
        assert_eq!(
            div(Number::Int(2), Number::Int(3)).unwrap().lexical(),
            "0.6666666666666666666666666666666667"
        );
        assert_eq!(
            div(Number::Int(10), Number::Int(4)).unwrap().lexical(),
            "2.5"
        );
        assert_eq!(div(Number::Int(1), Number::Int(0)), Err(NumErr::DivZero));
        // Past 38 decimal places the quotient rounds to scale 38.
        assert_eq!(
            div(Number::Int(1), Number::Int(3000000)).unwrap().lexical(),
            "0.00000033333333333333333333333333333333"
        );
        // Ties round to even.
        assert_eq!(div(Number::Int(1), d("8")).unwrap().lexical(), "0.125");
        assert_eq!(
            div(Number::Int(-7), Number::Int(2)).unwrap().lexical(),
            "-3.5"
        );
    }

    #[test]
    fn integers_do_not_wrap() {
        let big = Number::Int(i128::MAX);
        assert_eq!(add(big, Number::Int(1)), Err(NumErr::Overflow));
        assert_eq!(mul(big, Number::Int(2)), Err(NumErr::Overflow));
        assert_eq!(
            add(Number::Int(9007199254740993), Number::Int(0)),
            Ok(Number::Int(9007199254740993))
        );
        assert_eq!(
            mul(
                Number::Int(123456789012345678),
                Number::Int(987654321098765432)
            )
            .unwrap()
            .lexical(),
            "121932631137021794322511812221002896"
        );
    }

    #[test]
    fn wide_paths_round_once() {
        // 34 digits times 34 digits: 68 digits, rounded to fit 38.
        let third = div(Number::Int(1), Number::Int(3)).unwrap();
        let sq = mul(third, third).unwrap();
        assert_eq!(sq.lexical(), "0.11111111111111111111111111111111108889");
        // A 34-digit fraction plus a 9-digit integer: needs 43 digits.
        let r = add(third, Number::Int(100_000_000)).unwrap();
        assert_eq!(r.lexical(), "100000000.333333333333333333333333333333");
    }

    #[test]
    fn rounding_builtins() {
        assert_eq!(round(d("2.5"), Rounding::Round).unwrap().lexical(), "3.0");
        assert_eq!(round(d("-2.5"), Rounding::Round).unwrap().lexical(), "-2.0");
        assert_eq!(round(d("-2.5"), Rounding::Trunc).unwrap().lexical(), "-2.0");
        assert_eq!(round(d("-2.5"), Rounding::Floor).unwrap().lexical(), "-3.0");
        assert_eq!(round(d("-2.5"), Rounding::Ceil).unwrap().lexical(), "-2.0");
        assert_eq!(
            round(Number::Double(-2.5), Rounding::Round).unwrap(),
            Number::Double(-2.0)
        );
    }

    #[test]
    fn lexical_forms() {
        assert_eq!(Number::Double(3.0).lexical(), "3.0E0");
        assert_eq!(Number::Double(0.00015).lexical(), "1.5E-4");
        assert_eq!(Number::Double(f64::NAN).lexical(), "NaN");
        assert_eq!(Number::Double(f64::NEG_INFINITY).lexical(), "-INF");
        assert_eq!(Number::Dec(-5, 1).lexical(), "-0.5");
        assert_eq!(Number::Dec(1200, 2).lexical(), "12.0");
        assert_eq!(Number::Double(1000.0).string_form(), "1000");
        assert_eq!(Number::Double(1e7).string_form(), "1.0E7");
        assert_eq!(Number::Dec(25, 1).string_form(), "2.5");
        assert_eq!(Number::Dec(30, 1).string_form(), "3");
    }
}
