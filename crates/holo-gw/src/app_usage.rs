//! What our own apps use, per app. They are not charged. `credits` is what a customer would have paid.

use axum::http::HeaderMap;
use dashmap::DashMap;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// Names kept apart. Later ones are counted together.
const MAX_APPS: usize = 200;
const OTHER: &str = "other";

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    calls: u64,
    bytes_in: u64,
    bytes_out: u64,
    credits: u64,
}

#[derive(Default)]
pub struct AppUsage(DashMap<String, Usage>);

impl AppUsage {
    pub fn add(&self, headers: &HeaderMap, app: Option<&str>, bytes_in: usize, bytes_out: usize, credits: u64) {
        let name = headers.get("x-holosol-app").and_then(|v| v.to_str().ok()).or(app).unwrap_or("").trim();
        let plain = name.len() <= 40 && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
        let name = match name {
            "" => "unnamed",
            n if plain && (self.0.contains_key(n) || self.0.len() < MAX_APPS) => n,
            _ => OTHER,
        };
        let mut u = self.0.entry(name.to_string()).or_default();
        u.calls += 1;
        u.bytes_in += bytes_in as u64;
        u.bytes_out += bytes_out as u64;
        u.credits += credits;
    }

    /// Totals since this process started.
    pub fn report(&self) -> Value {
        json!(self.0.iter().map(|e| (e.key().clone(), *e.value())).collect::<BTreeMap<_, _>>())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counts_each_app_and_caps_the_names() {
        let usage = AppUsage::default();
        let mut h = HeaderMap::new();
        usage.add(&h, Some("query-app"), 10, 100, 1);
        usage.add(&h, None, 1, 2, 3);
        h.insert("x-holosol-app", "ftl".parse().unwrap());
        usage.add(&h, Some("ignored"), 10, 100, 1);
        usage.add(&h, None, 5, 300_000, 4);
        let r = usage.report();
        assert_eq!(r["ftl"], json!({ "calls": 2, "bytesIn": 15, "bytesOut": 300_100, "credits": 5 }));
        assert_eq!((&r["query-app"]["calls"], &r["unnamed"]["credits"]), (&json!(1), &json!(3)));
        h.insert("x-holosol-app", "https://x.test/?key=1".parse().unwrap());
        usage.add(&h, None, 1, 1, 1);
        for i in 0..500 {
            usage.add(&HeaderMap::new(), Some(&format!("app{i}")), 1, 1, 1);
        }
        let r = usage.report();
        assert!(r.as_object().unwrap().len() <= MAX_APPS + 1);
        assert_eq!(r.as_object().unwrap().values().map(|u| u["calls"].as_u64().unwrap()).sum::<u64>(), 505);
        assert!(!r.to_string().contains("x.test"));
    }
}
