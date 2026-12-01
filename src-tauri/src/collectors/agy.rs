use crate::agy_sqlite::read_agy_state_quota;
use crate::collectors::{format_countdown, format_countdown_epoch, ProviderCache};
use crate::paths::get_agy_docker_shim_path;
use crate::platform::{exec_file_async, is_file_safe, is_valid_profile_name};
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const CACHE_TTL: Duration = Duration::from_secs(60);

fn agy_cache() -> &'static ProviderCache {
    static CACHE: OnceLock<ProviderCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn parse_agy_quota_json(stdout: &str, result: &mut Value) -> bool {
    let Ok(data) = serde_json::from_str::<Value>(stdout.trim()) else {
        return false;
    };
    let Some(groups) = data
        .get("command")
        .and_then(|c| c.get("data"))
        .and_then(|d| d.get("groups"))
        .and_then(|g| g.as_array())
    else {
        return false;
    };

    let Some(gemini_group) = groups.iter().find(|g| {
        g.get("name")
            .and_then(|n| n.as_str())
            .is_some_and(|s| s.to_lowercase().contains("gemini"))
    }) else {
        return false;
    };

    let Some(buckets) = gemini_group.get("buckets").and_then(|b| b.as_array()) else {
        return false;
    };
    if buckets.is_empty() {
        return false;
    }

    if let Some(desc) = gemini_group.get("description").and_then(|d| d.as_str()) {
        result["extraDetails"]["modelsDescription"] =
            Value::String(desc.replace("Models within this group: ", ""));
    }

    if let Some(b5h) = buckets.iter().find(|b| {
        b.get("window").and_then(|w| w.as_str()) == Some("5h")
            || b.get("id")
                .and_then(|i| i.as_str())
                .is_some_and(|s| s.contains("5h"))
            || b.get("name")
                .and_then(|n| n.as_str())
                .is_some_and(|s| s.to_lowercase().contains("five hour"))
    }) {
        let frac = b5h["remaining_fraction"].as_f64().unwrap_or(1.0);
        let rem = (frac * 100.0).round().clamp(0.0, 100.0) as i64;
        result["primaryWindow"]["label"] = Value::String("Five Hour Limit".to_string());
        result["primaryWindow"]["remainingPercent"] = json!(rem);
        result["primaryWindow"]["usedPercent"] = json!((100 - rem).max(0));
        if let Some(rt) = b5h.get("reset_time").and_then(|v| v.as_str()) {
            result["primaryWindow"]["resetsAt"] = Value::String(rt.to_string());
            result["primaryWindow"]["countdown"] = Value::String(format_countdown(Some(rt)));
        }
    }

    if let Some(bw) = buckets.iter().find(|b| {
        b.get("window").and_then(|w| w.as_str()) == Some("weekly")
            || b.get("id")
                .and_then(|i| i.as_str())
                .is_some_and(|s| s.contains("weekly"))
            || b.get("name")
                .and_then(|n| n.as_str())
                .is_some_and(|s| s.to_lowercase().contains("weekly"))
    }) {
        let frac = bw["remaining_fraction"].as_f64().unwrap_or(1.0);
        let rem = (frac * 100.0).round().clamp(0.0, 100.0) as i64;
        result["secondaryWindow"]["label"] = Value::String("Weekly Limit".to_string());
        result["secondaryWindow"]["remainingPercent"] = json!(rem);
        result["secondaryWindow"]["usedPercent"] = json!((100 - rem).max(0));
        if let Some(rt) = bw.get("reset_time").and_then(|v| v.as_str()) {
            result["secondaryWindow"]["resetsAt"] = Value::String(rt.to_string());
            result["secondaryWindow"]["countdown"] = Value::String(format_countdown(Some(rt)));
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

    true
}

pub async fn collect_agy_usage(options: &Value) -> Value {
    let account_id = options["id"].as_str().unwrap_or("agy").to_string();
    let provider_id = options["provider"].as_str().unwrap_or("agy").to_string();
    let display_name = options
        .get("displayName")
        .and_then(|v| v.as_str())
        .unwrap_or(if account_id == "agy-2" {
            "AGY (2 - Docker)"
        } else {
            "AGY (Google Antigravity)"
        })
        .to_string();
    let short_name = options
        .get("shortName")
        .and_then(|v| v.as_str())
        .unwrap_or(if account_id == "agy-2" { "AGY 2" } else { "AGY" })
        .to_string();
    let docker_profile = options
        .get("dockerProfile")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .or_else(|| {
            if account_id == "agy-2" || account_id.contains("docker") {
                Some("agy2".to_string())
            } else {
                None
            }
        });
    let auth_path = options
        .get("authPath")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let force = options["force"].as_bool().unwrap_or(false);

    let notify_handle: Arc<Notify>;
    loop {
        let wait_notify = {
            let mut map = agy_cache().lock().unwrap();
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
        "badge": "Google",
        "tier": if docker_profile.is_some() { "Google AI (Docker)" } else { "Google AI Pro" },
        "status": "healthy",
        "primaryWindow": {
            "label": "Gemini 5h Limit",
            "usedPercent": 0,
            "remainingPercent": 100,
            "resetsAt": null,
            "countdown": "N/A"
        },
        "secondaryWindow": {
            "label": "Gemini Weekly Limit",
            "usedPercent": 0,
            "remainingPercent": 100,
            "resetsAt": null,
            "countdown": "N/A"
        },
        "extraDetails": {
            "group": "Gemini Models",
            "modelsDescription": "Gemini Flash, Gemini Pro"
        },
        "lastUpdated": Utc::now().to_rfc3339(),
        "error": null
    });

    let final_res = async {
        // Branch A: Docker-based AGY profile
        if let Some(dp) = docker_profile {
            if !is_valid_profile_name(&dp) {
                result["status"] = Value::String("warning".to_string());
                result["error"] = Value::String("Invalid Docker profile name".to_string());
                result["primaryWindow"]["countdown"] = Value::String("Invalid".to_string());
                result["secondaryWindow"]["countdown"] = Value::String("Invalid".to_string());
                return result;
            }

            let filter = format!("label=agy.profile={dp}");
            let mut container_id: Option<String> = None;
            if let Ok((stdout, _)) =
                exec_file_async("docker", &["ps", "-q", "--filter", &filter], 4000).await
            {
                let trimmed = stdout.trim();
                if !trimmed.is_empty() {
                    container_id = trimmed.lines().next().map(|s| s.to_string());
                }
            }

            if let Some(cid) = container_id {
                if let Ok((stdout, _)) = exec_file_async(
                    "docker",
                    &["exec", &cid, "agy", "--output-format", "json", "-p", "/quota"],
                    12000,
                )
                .await
                {
                    if !stdout.trim().is_empty() && parse_agy_quota_json(&stdout, &mut result) {
                        let mut map = agy_cache().lock().unwrap();
                        let entry = map.entry(account_id.clone()).or_default();
                        entry.data = Some(result.clone());
                        entry.timestamp = Some(Instant::now());
                        return result;
                    }
                }
            }

            let default_shim = get_agy_docker_shim_path(&dp);
            let shim_to_use = auth_path
                .as_deref()
                .filter(|p| !p.to_lowercase().ends_with(".json") && is_file_safe(Path::new(p)))
                .map(|s| s.to_string())
                .or_else(|| {
                    if default_shim.exists() {
                        Some(default_shim.to_string_lossy().to_string())
                    } else {
                        None
                    }
                });

            if let Some(shim) = shim_to_use {
                match exec_file_async(&shim, &["--output-format", "json", "-p", "/quota"], 12000)
                    .await
                {
                    Ok((stdout, _)) => {
                        if !stdout.trim().is_empty() && parse_agy_quota_json(&stdout, &mut result) {
                            let mut map = agy_cache().lock().unwrap();
                            let entry = map.entry(account_id.clone()).or_default();
                            entry.data = Some(result.clone());
                            entry.timestamp = Some(Instant::now());
                            return result;
                        }
                        result["status"] = Value::String("warning".to_string());
                        result["error"] =
                            Value::String(format!("Docker profile '{dp}' returned no data"));
                    }
                    Err(e) => {
                        result["status"] = Value::String("warning".to_string());
                        result["error"] = Value::String(e);
                    }
                }
            } else {
                result["status"] = Value::String("warning".to_string());
                result["error"] = Value::String(format!(
                    "Docker profile '{dp}' container not running and wrapper not found"
                ));
            }

            let mut map = agy_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            if let Some(mut d) = entry.data.clone() {
                d["status"] = Value::String("warning".to_string());
                d["error"] = result["error"].clone();
                return d;
            }
            result["primaryWindow"]["countdown"] = Value::String("Unavailable".to_string());
            result["secondaryWindow"]["countdown"] = Value::String("Unavailable".to_string());
            return result;
        }

        // Branch B: Host AGY CLI
        let agy_bin = auth_path
            .as_deref()
            .filter(|p| !p.to_lowercase().ends_with(".json") && is_file_safe(Path::new(p)))
            .unwrap_or("agy");

        if let Ok((stdout, _)) =
            exec_file_async(agy_bin, &["--output-format", "json", "-p", "/quota"], 8000).await
        {
            if !stdout.trim().is_empty() && parse_agy_quota_json(&stdout, &mut result) {
                let mut map = agy_cache().lock().unwrap();
                let entry = map.entry(account_id.clone()).or_default();
                entry.data = Some(result.clone());
                entry.timestamp = Some(Instant::now());
                return result;
            }
        }

        // Secondary fallback: SQLite + protobuf reader
        if let Ok(Some(data)) = read_agy_state_quota(None) {
            if !data.tier.is_empty() {
                result["tier"] = Value::String(data.tier);
            }
            if !data.models.is_empty() {
                let gemini_models: Vec<_> = data
                    .models
                    .iter()
                    .filter(|m| m.name.to_lowercase().contains("gemini"))
                    .collect();
                let p = gemini_models.first().copied().unwrap_or(&data.models[0]);
                let s = gemini_models.get(1).copied().unwrap_or(p);

                result["primaryWindow"]["remainingPercent"] = json!(p.remaining_percent);
                result["primaryWindow"]["usedPercent"] = json!(p.used_percent);
                if let Some(ts) = p.reset_timestamp {
                    let (iso, cd) = format_countdown_epoch(ts);
                    result["primaryWindow"]["resetsAt"] =
                        iso.map(Value::String).unwrap_or(Value::Null);
                    result["primaryWindow"]["countdown"] = Value::String(cd);
                }

                result["secondaryWindow"]["remainingPercent"] = json!(s.remaining_percent);
                result["secondaryWindow"]["usedPercent"] = json!(s.used_percent);
                if let Some(ts) = s.reset_timestamp {
                    let (iso, cd) = format_countdown_epoch(ts);
                    result["secondaryWindow"]["resetsAt"] =
                        iso.map(Value::String).unwrap_or(Value::Null);
                    result["secondaryWindow"]["countdown"] = Value::String(cd);
                }

                let p_rem = p.remaining_percent;
                let s_rem = s.remaining_percent;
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

                let mut map = agy_cache().lock().unwrap();
                let entry = map.entry(account_id.clone()).or_default();
                entry.data = Some(result.clone());
                entry.timestamp = Some(Instant::now());
                return result;
            }
        }

        let mut map = agy_cache().lock().unwrap();
        let entry = map.entry(account_id.clone()).or_default();
        if let Some(mut d) = entry.data.clone() {
            d["status"] = Value::String("warning".to_string());
            d["error"] = Value::String("AGY CLI and Antigravity IDE state unavailable".to_string());
            return d;
        }
        result["status"] = Value::String("warning".to_string());
        result["error"] = Value::String("AGY CLI and Antigravity IDE state unavailable".to_string());
        result["primaryWindow"]["countdown"] = Value::String("Unavailable".to_string());
        result["secondaryWindow"]["countdown"] = Value::String("Unavailable".to_string());
        result
    }
    .await;

    {
        let mut map = agy_cache().lock().unwrap();
        if let Some(entry) = map.get_mut(&account_id) {
            entry.in_flight = None;
        }
    }
    notify_handle.notify_waiters();
    final_res
}
