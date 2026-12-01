use crate::collectors::{format_countdown_epoch, ProviderCache};
use crate::platform::{exec_file_async, is_file_safe};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const CACHE_TTL: Duration = Duration::from_secs(60);

fn muse_cache() -> &'static ProviderCache {
    static CACHE: OnceLock<ProviderCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub async fn collect_muse_usage(options: &Value) -> Value {
    let account_id = options["id"].as_str().unwrap_or("muse").to_string();
    let provider_id = options["provider"].as_str().unwrap_or("muse").to_string();
    let display_name = options["displayName"]
        .as_str()
        .unwrap_or("Muse Code CLI")
        .to_string();
    let short_name = options["shortName"].as_str().unwrap_or("Muse").to_string();
    let bin_path = options
        .get("authPath")
        .and_then(|v| v.as_str())
        .filter(|p| is_file_safe(Path::new(p)))
        .unwrap_or("muse")
        .to_string();
    let force = options["force"].as_bool().unwrap_or(false);

    let notify_handle: Arc<Notify>;
    loop {
        let wait_notify = {
            let mut map = muse_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            let now = Instant::now();

            if !force {
                if let (Some(d), Some(ts)) = (&entry.data, entry.timestamp) {
                    if now.duration_since(ts) < CACHE_TTL {
                        return d.clone();
                    }
                }
            }

            if let Some(n) = &entry.in_flight {
                Some(n.clone())
            } else {
                let n = Arc::new(Notify::new());
                entry.in_flight = Some(n.clone());
                notify_handle = n;
                break;
            }
        };
        if let Some(n) = wait_notify {
            n.notified().await;
        }
    }

    let mut result = json!({
        "id": account_id,
        "providerId": provider_id,
        "displayName": display_name,
        "shortName": short_name,
        "badge": "Meta",
        "tier": "Everyday",
        "status": "healthy",
        "primaryWindow": {
            "label": "Rolling Limit",
            "usedPercent": 0,
            "remainingPercent": 100,
            "resetsAt": null,
            "countdown": "N/A"
        },
        "secondaryWindow": {
            "label": "Weekly Limit",
            "usedPercent": 0,
            "remainingPercent": 100,
            "resetsAt": null,
            "countdown": "N/A"
        },
        "extraDetails": {},
        "lastUpdated": Utc::now().to_rfc3339(),
        "error": null
    });

    let final_res = async {
        match exec_file_async(&bin_path, &["usage", "--json"], 8000).await {
            Ok((stdout, _)) => match serde_json::from_str::<Value>(stdout.trim()) {
                Ok(data) => {
                    if let Some(allowance) = data.get("allowance") {
                        if let Some(tier) = allowance.get("tier").and_then(|v| v.as_str()) {
                            result["tier"] = Value::String(tier.to_string());
                        }
                        if let Some(win) = allowance.get("window") {
                            let used = win["usedPercent"].as_f64().unwrap_or(0.0).round() as i64;
                            let rem = (100 - used).max(0);
                            result["primaryWindow"]["usedPercent"] = json!(used);
                            result["primaryWindow"]["remainingPercent"] = json!(rem);
                            if let Some(ms) = win["resetsAtMs"].as_i64() {
                                let (iso, cd) = format_countdown_epoch(ms / 1000);
                                result["primaryWindow"]["resetsAt"] =
                                    iso.map(Value::String).unwrap_or(Value::Null);
                                result["primaryWindow"]["countdown"] = Value::String(cd);
                            }
                        }
                        if let Some(wk) = allowance.get("weekly") {
                            let used = wk["usedPercent"].as_f64().unwrap_or(0.0).round() as i64;
                            let rem = (100 - used).max(0);
                            result["secondaryWindow"]["usedPercent"] = json!(used);
                            result["secondaryWindow"]["remainingPercent"] = json!(rem);
                            if let Some(ms) = wk["resetsAtMs"].as_i64() {
                                let (iso, cd) = format_countdown_epoch(ms / 1000);
                                result["secondaryWindow"]["resetsAt"] =
                                    iso.map(Value::String).unwrap_or(Value::Null);
                                result["secondaryWindow"]["countdown"] = Value::String(cd);
                            }
                        }
                    }

                    let p_rem = result["primaryWindow"]["remainingPercent"]
                        .as_i64()
                        .unwrap_or(100);
                    let s_rem = result["secondaryWindow"]["remainingPercent"]
                        .as_i64()
                        .unwrap_or(100);
                    result["status"] = Value::String(
                        if p_rem <= 10 || s_rem <= 10 {
                            "exceeded"
                        } else if p_rem <= 30 || s_rem <= 30 {
                            "warning"
                        } else {
                            "healthy"
                        }
                        .to_string(),
                    );

                    let mut map = muse_cache().lock().unwrap();
                    let entry = map.entry(account_id.clone()).or_default();
                    entry.data = Some(result.clone());
                    entry.timestamp = Some(Instant::now());
                    result
                }
                Err(e) => {
                    let mut map = muse_cache().lock().unwrap();
                    let entry = map.entry(account_id.clone()).or_default();
                    if let Some(mut d) = entry.data.clone() {
                        d["status"] = Value::String("warning".to_string());
                        d["error"] = Value::String(e.to_string());
                        return d;
                    }
                    result["status"] = Value::String("error".to_string());
                    result["error"] = Value::String(format!("Failed to parse muse output: {e}"));
                    result
                }
            },
            Err(msg) => {
                let mut map = muse_cache().lock().unwrap();
                let entry = map.entry(account_id.clone()).or_default();
                if let Some(mut d) = entry.data.clone() {
                    d["status"] = Value::String("warning".to_string());
                    d["error"] = Value::String(msg);
                    return d;
                }
                result["status"] = Value::String("warning".to_string());
                result["error"] = Value::String(msg);
                result
            }
        }
    }
    .await;

    {
        let mut map = muse_cache().lock().unwrap();
        if let Some(entry) = map.get_mut(&account_id) {
            entry.in_flight = None;
        }
    }
    notify_handle.notify_waiters();
    final_res
}
