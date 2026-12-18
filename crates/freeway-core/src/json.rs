//! Small helpers for reading JSON the way JavaScript would: missing keys are
//! null, and "truthy" means what it means in JS.

use serde_json::{Map, Value};

/// JavaScript truthiness.
pub fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `a ?? b`: the first value that is not null.
pub fn or<'a>(a: &'a Value, b: &'a Value) -> &'a Value {
    if a.is_null() { b } else { a }
}

/// A number, or 0 when it is missing or not a number.
pub fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

/// A string, or "" when it is missing or not a string.
pub fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}

/// An array's items, or none when it is not an array.
pub fn items(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

/// An object's entries, or an empty object.
pub fn entries(v: &Value) -> Map<String, Value> {
    v.as_object().cloned().unwrap_or_default()
}

/// A number as JavaScript would print it: whole numbers without a decimal point.
pub fn number(f: f64) -> Value {
    if f.fract() == 0.0 && f.abs() < 9_007_199_254_740_992.0 { Value::from(f as i64) } else { Value::from(f) }
}

/// An id as it appears in a URL path (`${id}` in JavaScript).
pub fn id_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// `{ ...base, ...patch }` for two objects.
pub fn merge(base: &Value, patch: &Value) -> Value {
    let mut out = entries(base);
    for (k, v) in entries(patch) {
        out.insert(k, v);
    }
    Value::Object(out)
}
