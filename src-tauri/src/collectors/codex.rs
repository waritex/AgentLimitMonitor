use crate::collectors::{format_countdown_epoch, http_client, ProviderCache};
use crate::paths::home_dir;
use chrono::Utc;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const CACHE_TTL: Duration = Duration::from_secs(60);

fn codex_cache() -> &'static ProviderCache {
    static CACHE: OnceLock<ProviderCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

pub async fn collect_codex_usage(options: &Value) -> Value {
    let account_id = options["id"].as_str().unwrap_or("codex").to_string();
    let provider_id = options["provider"].as_str().unwrap_or("codex").to_string();
    let display_name = options["displayName"].as_str().unwrap_or("Codex CLI").to_string();
    let short_name = options["shortName"].as_str().unwrap_or("Codex").to_string();
    let default_auth = home_dir().join(".codex").join("auth.json");
    let auth_path = options
        .get("authPath")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or(default_auth);
    let custom_chatgpt_account_id = options.get("accountId").and_then(|v| v.as_str()).map(|s| s.to_string());
    let force = options["force"].as_bool().unwrap_or(false);

    let notify_handle: Arc<Notify>;
    loop {
        let wait_notify = {
            let mut map = codex_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            let now = Instant::now();

            if let Some(cd) = entry.cooldown_until {
                if now < cd {
                    let rem_mins = ((cd - now).as_secs() + 59) / 60;
                    if let Some(mut d) = entry.data.clone() {
                        d["status"] = Value::String("warning".to_string());
                        d["error"] = Value::String(format!(
                            "Rate limited by OpenAI. Cooldown active (~{rem_mins}m remaining)"
                        ));
                        return d;
                    }
                }
            }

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
        "badge": "OpenAI",
        "tier": "Team",
        "status": "healthy",
        "primaryWindow": {
            "label": "5-Hour Limit",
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
        if !auth_path.exists() {
            let dir_name = Path::new(&auth_path)
                .parent()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| ".codex".to_string());
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(format!("Codex auth file not found ({dir_name})"));
            return result;
        }

        let auth: Value = match fs::read_to_string(&auth_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
        {
            Some(v) => v,
            None => {
                result["status"] = Value::String("error".to_string());
                result["error"] = Value::String("Failed to parse Codex auth.json".to_string());
                return result;
            }
        };

        let token = auth
            .get("tokens")
            .and_then(|v| v.get("access_token"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if token.is_empty() {
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String("No Codex access token found in auth.json".to_string());
            return result;
        }

        let account_id_val = custom_chatgpt_account_id.or_else(|| {
            auth.get("tokens")
                .and_then(|v| v.get("account_id"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
        });

        let mut req = http_client()
            .get("https://chatgpt.com/backend-api/codex/usage")
            .header("Authorization", format!("Bearer {token}"))
            .header("User-Agent", "codex-cli/0.167.0");
        if let Some(acc_id) = account_id_val {
            req = req.header("chatgpt-account-id", acc_id);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                let mut map = codex_cache().lock().unwrap();
                let entry = map.entry(account_id.clone()).or_default();
                if let Some(mut d) = entry.data.clone() {
                    d["status"] = Value::String("warning".to_string());
                    d["error"] = Value::String(e.to_string());
                    return d;
                }
                result["status"] = Value::String("error".to_string());
                result["error"] = Value::String(e.to_string());
                return result;
            }
        };

        let status = resp.status();
        if status.as_u16() == 429 {
            let retry_sec: u64 = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse().ok())
                .unwrap_or(120);
            let rem_mins = (retry_sec + 59) / 60;
            let mut map = codex_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            entry.cooldown_until = Some(Instant::now() + Duration::from_secs(retry_sec));
            if let Some(mut d) = entry.data.clone() {
                d["status"] = Value::String("warning".to_string());
                d["error"] = Value::String(format!(
                    "Rate limited by OpenAI. Cooldown active (~{rem_mins}m remaining)"
                ));
                return d;
            }
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(format!(
                "Rate limited by OpenAI. Cooldown active (~{rem_mins}m remaining)"
            ));
            entry.data = Some(result.clone());
            entry.timestamp = Some(Instant::now());
            return result;
        }

        if !status.is_success() {
            let err_text = resp.text().await.unwrap_or_default();
            let snippet: String = err_text.chars().take(100).collect();
            let msg = format!("HTTP {}: {}", status.as_u16(), snippet);
            let mut map = codex_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            if let Some(mut d) = entry.data.clone() {
                d["status"] = Value::String("warning".to_string());
                d["error"] = Value::String(msg);
                return d;
            }
            result["status"] = Value::String("error".to_string());
            result["error"] = Value::String(msg);
            return result;
        }

        let data: Value = match resp.json().await {
            Ok(v) => v,
            Err(e) => {
                result["status"] = Value::String("error".to_string());
                result["error"] = Value::String(e.to_string());
                return result;
            }
        };

        if let Some(plan) = data.get("plan_type").and_then(|v| v.as_str()) {
            result["tier"] = Value::String(plan.to_uppercase());
        }

        if let Some(rl) = data.get("rate_limit") {
            if let Some(pw) = rl.get("primary_window") {
                let used = pw["used_percent"].as_f64().unwrap_or(0.0).round() as i64;
                let rem = (100 - used).max(0);
                result["primaryWindow"]["usedPercent"] = json!(used);
                result["primaryWindow"]["remainingPercent"] = json!(rem);
                if let Some(epoch) = pw["reset_at"].as_i64() {
                    let (iso, cd) = format_countdown_epoch(epoch);
                    result["primaryWindow"]["resetsAt"] = iso.map(Value::String).unwrap_or(Value::Null);
                    result["primaryWindow"]["countdown"] = Value::String(cd);
                }
            }
            if let Some(sw) = rl.get("secondary_window") {
                let used = sw["used_percent"].as_f64().unwrap_or(0.0).round() as i64;
                let rem = (100 - used).max(0);
                result["secondaryWindow"]["usedPercent"] = json!(used);
                result["secondaryWindow"]["remainingPercent"] = json!(rem);
                if let Some(epoch) = sw["reset_at"].as_i64() {
                    let (iso, cd) = format_countdown_epoch(epoch);
                    result["secondaryWindow"]["resetsAt"] = iso.map(Value::String).unwrap_or(Value::Null);
                    result["secondaryWindow"]["countdown"] = Value::String(cd);
                }
            }
        }

        let p_rem = result["primaryWindow"]["remainingPercent"].as_i64().unwrap_or(100);
        let s_rem = result["secondaryWindow"]["remainingPercent"].as_i64().unwrap_or(100);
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

        if let Some(rc) = data.get("rate_limit_reset_credits") {
            let count = rc["available_count"].as_i64().unwrap_or(0);
            result["extraDetails"]["resetCredits"] = json!(count);
        }

        let mut map = codex_cache().lock().unwrap();
        let entry = map.entry(account_id.clone()).or_default();
        entry.data = Some(result.clone());
        entry.timestamp = Some(Instant::now());
        entry.cooldown_until = None;
        result
    }
    .await;

    {
        let mut map = codex_cache().lock().unwrap();
        if let Some(entry) = map.get_mut(&account_id) {
            entry.in_flight = None;
        }
    }
    notify_handle.notify_waiters();
    final_res
}
