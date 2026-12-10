//! The XPath F&O 3.1 math functions (`math:pi`, `math:sqrt`, …) and the
//! OpenMath symbols that have no SPARQL operator of their own (`root`,
//! `transc1#log`, `minmax1#min` / `max`). Pure functions over [`Number`]s; the
//! evaluator in `expr` reads the arguments and writes the result.
//!
//! F&O semantics: the arguments are numerics read as `xsd:double`, the result
//! an `xsd:double`, and the IEEE special cases are the ones the C99 functions
//! give (`log(0)` is `-INF`, `log(-1)` is `NaN`, `pow(x, 0)` is `1` even for a
//! `NaN` `x`, `atan2` follows the signs of both zeros). An argument that is
//! not a number is a type error and an unbound one is unbound; both are the
//! evaluator's concern.
//!
//! `root(a, n)` is the real n-th root: a negative `a` with an odd integer `n`
//! gives the real (negative) root, a negative `a` otherwise gives `NaN`, and
//! `n = 0` gives `NaN`.

use std::cmp::Ordering;

use super::num::{self, Number};
use super::Builtin;

/// The function URIs, without the namespace.
pub(crate) const MATH_NS: &str = "http://www.w3.org/2005/xpath-functions/math#";
pub(crate) const OPENMATH_NS: &str = "http://www.openmath.org/cd/";

/// `(builtin, minimum arguments, maximum arguments)` of an `fn:math` function.
pub(crate) fn math_function(local: &str) -> Option<(Builtin, usize, usize)> {
    Some(match local {
        "pi" => (Builtin::MathPi, 0, 0),
        "exp" => (Builtin::MathExp, 1, 1),
        "exp10" => (Builtin::MathExp10, 1, 1),
        "log" => (Builtin::MathLog, 1, 1),
        "log10" => (Builtin::MathLog10, 1, 1),
        "pow" => (Builtin::MathPow, 2, 2),
        "sqrt" => (Builtin::MathSqrt, 1, 1),
        "sin" => (Builtin::MathSin, 1, 1),
        "cos" => (Builtin::MathCos, 1, 1),
        "tan" => (Builtin::MathTan, 1, 1),
        "asin" => (Builtin::MathAsin, 1, 1),
        "acos" => (Builtin::MathAcos, 1, 1),
        "atan" => (Builtin::MathAtan, 1, 1),
        "atan2" => (Builtin::MathAtan2, 2, 2),
        _ => return None,
    })
}

/// Apply `f` to its evaluated arguments. `None` is not an error: the
/// functions here always have a value; the numeric overflow of `min` / `max`
/// does not arise (they only compare).
pub(crate) fn apply(f: Builtin, args: &[Number]) -> Option<Number> {
    let d = |i: usize| args.get(i).map(|n| n.to_f64());
    let r = match f {
        Builtin::MathPi => std::f64::consts::PI,
        Builtin::MathExp => d(0)?.exp(),
        Builtin::MathExp10 => 10f64.powf(d(0)?),
        Builtin::MathLog => d(0)?.ln(),
        Builtin::MathLog10 => d(0)?.log10(),
        Builtin::MathPow => d(0)?.powf(d(1)?),
        Builtin::MathSqrt => d(0)?.sqrt(),
        Builtin::MathSin => d(0)?.sin(),
        Builtin::MathCos => d(0)?.cos(),
        Builtin::MathTan => d(0)?.tan(),
        Builtin::MathAsin => d(0)?.asin(),
        Builtin::MathAcos => d(0)?.acos(),
        Builtin::MathAtan => d(0)?.atan(),
        Builtin::MathAtan2 => d(0)?.atan2(d(1)?),
        Builtin::OmE => std::f64::consts::E,
        Builtin::OmRoot => root(d(0)?, d(1)?),
        // transc1#log(base, x): the base comes first.
        Builtin::OmLog => log_base(d(0)?, d(1)?),
        Builtin::OmMin => return extreme(args, Ordering::Less),
        Builtin::OmMax => return extreme(args, Ordering::Greater),
        _ => return None,
    };
    Some(Number::Double(r))
}

/// `log_base(x)`; base 10 and 2 go through the exact library functions.
fn log_base(base: f64, x: f64) -> f64 {
    if base == 10.0 {
        x.log10()
    } else if base == 2.0 {
        x.log2()
    } else {
        x.ln() / base.ln()
    }
}

/// The real n-th root of `a`.
fn root(a: f64, n: f64) -> f64 {
    if n.is_nan() || a.is_nan() || n == 0.0 {
        return f64::NAN;
    }
    let integral = n.fract() == 0.0 && n.is_finite();
    let odd = integral && n.abs() < 9.0e15 && (n as i64) % 2 != 0;
    if a < 0.0 {
        return if odd { -root(-a, n) } else { f64::NAN };
    }
    if n == 2.0 {
        return a.sqrt();
    }
    if n == 3.0 {
        return a.cbrt();
    }
    let r = a.powf(1.0 / n);
    // `8^(1/3)` is 1.9999999999999998; an exact integer root should be exact.
    if integral && r.is_finite() && n.abs() <= 64.0 {
        let ri = r.round();
        if ri.powf(n) == a {
            return ri;
        }
    }
    r
}

/// The smallest (`want` is `Less`) or largest of the arguments, in the widest
/// type among them; a `NaN` makes the result `NaN`.
fn extreme(args: &[Number], want: Ordering) -> Option<Number> {
    let mut it = args.iter().copied();
    let first = it.next()?;
    // Promote everything to the widest type first (adding zero of that type
    // does it, and keeps the values).
    let widest = args.iter().copied().fold(first, wider);
    let promote = |n: Number| num::add(n, zero_of(widest)).unwrap_or(n);
    let mut best = promote(first);
    for n in it {
        let n = promote(n);
        match cmp(n, best) {
            None => return Some(nan_of(widest)),
            Some(o) if o == want => best = n,
            Some(_) => {}
        }
    }
    Some(best)
}

fn rank(n: Number) -> u8 {
    match n {
        Number::Int(_) => 0,
        Number::Dec(..) => 1,
        Number::Float(_) => 2,
        Number::Double(_) => 3,
    }
}

fn wider(a: Number, b: Number) -> Number {
    if rank(b) > rank(a) {
        b
    } else {
        a
    }
}

fn zero_of(n: Number) -> Number {
    match n {
        Number::Int(_) => Number::Int(0),
        Number::Dec(..) => Number::Dec(0, 0),
        Number::Float(_) => Number::Float(0.0),
        Number::Double(_) => Number::Double(0.0),
    }
}

fn nan_of(n: Number) -> Number {
    match n {
        Number::Float(_) => Number::Float(f32::NAN),
        _ => Number::Double(f64::NAN),
    }
}

/// Numeric order of two numbers of the same type; `None` for a `NaN`.
fn cmp(a: Number, b: Number) -> Option<Ordering> {
    match (a, b) {
        (Number::Int(x), Number::Int(y)) => Some(x.cmp(&y)),
        (Number::Float(x), Number::Float(y)) => x.partial_cmp(&y),
        (Number::Double(x), Number::Double(y)) => x.partial_cmp(&y),
        // Integers and decimals: exactly.
        (x, y) => super::value::exact_cmp(x.exact()?, y.exact()?),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dbl(f: Builtin, args: &[f64]) -> f64 {
        let a: Vec<Number> = args.iter().map(|x| Number::Double(*x)).collect();
        match apply(f, &a) {
            Some(Number::Double(d)) => d,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn special_cases() {
        assert_eq!(dbl(Builtin::MathLog, &[0.0]), f64::NEG_INFINITY);
        assert!(dbl(Builtin::MathLog, &[-1.0]).is_nan());
        assert_eq!(dbl(Builtin::MathPow, &[f64::NAN, 0.0]), 1.0);
        assert_eq!(dbl(Builtin::MathPow, &[1.0, f64::NAN]), 1.0);
        assert!(dbl(Builtin::MathPow, &[-8.0, 0.5]).is_nan());
        assert_eq!(dbl(Builtin::MathPow, &[0.0, -1.0]), f64::INFINITY);
        assert_eq!(dbl(Builtin::MathPow, &[-0.0, -1.0]), f64::NEG_INFINITY);
        assert_eq!(dbl(Builtin::MathExp, &[f64::NEG_INFINITY]), 0.0);
        assert_eq!(dbl(Builtin::MathExp10, &[3.0]), 1000.0);
        assert!(dbl(Builtin::MathSqrt, &[-1.0]).is_nan());
        assert!(dbl(Builtin::MathSin, &[f64::INFINITY]).is_nan());
        assert_eq!(dbl(Builtin::MathAtan2, &[0.0, -1.0]), std::f64::consts::PI);
        assert_eq!(
            dbl(Builtin::MathAtan2, &[-0.0, -1.0]),
            -std::f64::consts::PI
        );
        assert!(dbl(Builtin::MathAsin, &[2.0]).is_nan());
    }

    #[test]
    fn roots() {
        assert_eq!(root(8.0, 3.0), 2.0);
        assert_eq!(root(-8.0, 3.0), -2.0);
        assert!(root(-4.0, 2.0).is_nan());
        assert_eq!(root(16.0, 4.0), 2.0);
        assert_eq!(root(1024.0, 10.0), 2.0);
        assert!(root(4.0, 0.0).is_nan());
        assert_eq!(root(-32.0, 5.0), -2.0);
    }

    #[test]
    fn min_max_promote() {
        let a = [Number::Int(1), Number::Dec(25, 1), Number::Int(2)];
        assert_eq!(extreme(&a, Ordering::Less).unwrap().lexical(), "1.0");
        assert_eq!(extreme(&a, Ordering::Greater).unwrap().lexical(), "2.5");
        let b = [Number::Int(1), Number::Double(f64::NAN)];
        assert!(matches!(extreme(&b, Ordering::Less), Some(Number::Double(d)) if d.is_nan()));
    }
}
