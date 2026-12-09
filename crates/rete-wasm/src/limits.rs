//! Query limits for the browser and Node: the options, the clock and the error.
//!
//! A limit is an options object (JSON text across the boundary, like every other
//! option of this crate):
//!
//! ```json
//! { "maxRowsHeld": 5000000, "maxFetchBytes": 268435456, "timeoutMs": 60000,
//!   "maxResultRows": 1000000 }
//! ```
//!
//! Every key is optional and `null` means no limit; a negative or non-numeric
//! value is refused. They are the four budgets of `rete_core::QueryLimits`, and a
//! query that passes one stops with an error named for the option to raise
//! ([`budget_error`]). `wasm32` cannot unwind, so the engine stops a limited query
//! by marking it (`rete_core::guard`, "Two ways to stop"); the reader refuses
//! its next request once a query is marked (`XhrRangeReader`), so a stopped
//! query fetches no more.

use rete_core::guard::{Budget, BudgetExceeded};
use rete_core::{QueryLimits, SparqlError};
use wasm_bindgen::prelude::*;

/// The wall clock a time limit reads, in milliseconds. `performance.now()` would
/// be monotonic but is a property lookup on the global per call; the limit is
/// polled every few thousand rows, where `Date.now()` is exact enough.
fn clock() -> f64 {
    js_sys::Date::now()
}

/// Give `rete_core::guard` the browser's clock (idempotent), so a `timeoutMs` can
/// be kept: `wasm32-unknown-unknown` has no `std::time::Instant`.
pub(crate) fn install_clock() {
    rete_core::guard::set_clock(Some(clock));
}

/// The names of the four options, which are also the `budget` of an error.
const KEYS: [&str; 4] = ["maxRowsHeld", "maxFetchBytes", "timeoutMs", "maxResultRows"];

/// The limits an options object names; `None` and `{}` are no limit.
pub(crate) fn from_value(v: &serde_json::Value) -> Result<QueryLimits, String> {
    let serde_json::Value::Object(map) = v else {
        return Err("limits must be an object".into());
    };
    if let Some(k) = map.keys().find(|k| !KEYS.contains(&k.as_str())) {
        return Err(format!(
            "unknown limit `{k}`; the limits are {}",
            KEYS.join(", ")
        ));
    }
    let number = |key: &str| -> Result<Option<f64>, String> {
        match map.get(key) {
            None | Some(serde_json::Value::Null) => Ok(None),
            Some(n) => match n.as_f64() {
                Some(x) if x.is_finite() && x >= 0.0 => Ok(Some(x)),
                _ => Err(format!("limit `{key}` must be a non-negative number")),
            },
        }
    };
    let whole = |x: f64| x.floor() as u64;
    let limits = QueryLimits {
        max_rows_held: number("maxRowsHeld")?.map(whole),
        max_fetch_bytes: number("maxFetchBytes")?.map(whole),
        timeout: number("timeoutMs")?.map(|ms| std::time::Duration::from_secs_f64(ms / 1000.0)),
        max_result_rows: number("maxResultRows")?.map(whole),
    };
    if !limits.is_unlimited() {
        install_clock();
    }
    Ok(limits)
}

/// The limits a call took as its optional JSON argument.
pub(crate) fn parse(json: Option<&str>) -> Result<QueryLimits, JsValue> {
    let Some(text) = json
        .map(str::trim)
        .filter(|t| !t.is_empty() && *t != "null")
    else {
        return Ok(QueryLimits::NONE);
    };
    let v: serde_json::Value = serde_json::from_str(text)
        .map_err(|e| js_sys::Error::new(&format!("limits are not JSON: {e}")))?;
    from_value(&v).map_err(|m| js_sys::Error::new(&m).into())
}

/// The option a budget is raised through.
fn option_of(b: Budget) -> &'static str {
    match b {
        Budget::IntermediateRows => "maxRowsHeld",
        Budget::FetchedBytes => "maxFetchBytes",
        Budget::ElapsedMs => "timeoutMs",
        Budget::ResultRows => "maxResultRows",
    }
}

/// A `BudgetExceededError`: an `Error` carrying the engine's own message (the
/// same text the CLI prints), `budget` (the option to raise), `limit` and
/// `reached` (milliseconds for `timeoutMs`). The JS client turns it into a class
/// of that name.
pub(crate) fn budget_error(b: &BudgetExceeded) -> JsValue {
    let e = js_sys::Error::new(&b.to_string());
    e.set_name("BudgetExceededError");
    let set = |k: &str, v: JsValue| {
        let _ = js_sys::Reflect::set(&e, &JsValue::from_str(k), &v);
    };
    set("budget", JsValue::from_str(option_of(b.budget)));
    set("limit", JsValue::from_f64(b.limit as f64));
    set("reached", JsValue::from_f64(b.reached as f64));
    e.into()
}

/// An engine error as the exception a call throws: a spent budget is a
/// [`budget_error`], anything else an `Error` with its message.
pub(crate) fn sparql_error(e: SparqlError) -> JsValue {
    match e {
        SparqlError::Budget(b) => budget_error(&b),
        e => js_sys::Error::new(&e.to_string()).into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn the_four_options_are_the_four_budgets() {
        let l = from_value(&json!({
            "maxRowsHeld": 10, "maxFetchBytes": 20, "timeoutMs": 1500, "maxResultRows": 40
        }))
        .unwrap();
        assert_eq!(l.max_rows_held, Some(10));
        assert_eq!(l.max_fetch_bytes, Some(20));
        assert_eq!(l.timeout, Some(std::time::Duration::from_millis(1500)));
        assert_eq!(l.max_result_rows, Some(40));
    }

    #[test]
    fn null_and_missing_are_no_limit_and_zero_is_a_limit() {
        let l = from_value(&json!({"maxRowsHeld": null, "maxFetchBytes": 0})).unwrap();
        assert_eq!((l.max_rows_held, l.max_fetch_bytes), (None, Some(0)));
        assert!(from_value(&json!({})).unwrap().is_unlimited());
    }

    #[test]
    fn a_bad_option_is_refused_by_name() {
        for bad in [
            json!({"maxRows": 1}),
            json!({"timeoutMs": -1}),
            json!({"maxFetchBytes": "big"}),
            json!([1]),
        ] {
            assert!(from_value(&bad).is_err(), "{bad}");
        }
        let e = from_value(&json!({"maxRows": 1})).unwrap_err();
        assert!(e.contains("maxRows") && e.contains("maxRowsHeld"), "{e}");
    }

    #[test]
    fn every_budget_names_the_option_that_raises_it() {
        let names: Vec<_> = [
            Budget::IntermediateRows,
            Budget::FetchedBytes,
            Budget::ElapsedMs,
            Budget::ResultRows,
        ]
        .into_iter()
        .map(option_of)
        .collect();
        assert_eq!(names, KEYS);
    }
}
