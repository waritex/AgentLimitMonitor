use crate::collectors::{format_countdown, http_client, CachedEntry, ProviderCache};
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

fn claude_cache() -> &'static ProviderCache {
    static CACHE: OnceLock<ProviderCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg(target_os = "macos")]
async fn read_mac_claude_keychain() -> Option<Value> {
    static KC_CACHE: OnceLock<Mutex<(Option<Value>, Option<Instant>)>> = OnceLock::new();
    let cache = KC_CACHE.get_or_init(|| Mutex::new((None, None)));
    {
        let g = cache.lock().unwrap();
        if let (Some(creds), Some(ts)) = (&g.0, g.1) {
            if ts.elapsed() < Duration::from_secs(300) {
                return Some(creds.clone());
            }
        }
    }
    let res = crate::platform::exec_file_async(
        "security",
        &["find-generic-password", "-s", "Claude Code-credentials", "-w"],
        3000,
    )
    .await;
    if let Ok((stdout, _)) = res {
        if let Ok(parsed) = serde_json::from_str::<Value>(stdout.trim()) {
            let has_tok = parsed
                .get("claudeAiOauth")
                .and_then(|v| v.get("accessToken"))
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.is_empty())
                || parsed
                    .get("accessToken")
                    .and_then(|v| v.as_str())
                    .is_some_and(|s| !s.is_empty());
            if has_tok {
                *cache.lock().unwrap() = (Some(parsed.clone()), Some(Instant::now()));
                return Some(parsed);
            }
        }
    }
    None
}

pub async fn collect_claude_usage(options: &Value) -> Value {
    let account_id = options["id"].as_str().unwrap_or("claude-code").to_string();
    let provider_id = options["provider"].as_str().unwrap_or("claude-code").to_string();
    let display_name = options["displayName"].as_str().unwrap_or("Claude Code").to_string();
    let short_name = options["shortName"].as_str().unwrap_or("Claude").to_string();
    let default_creds = home_dir().join(".claude").join(".credentials.json");
    let creds_path = options
        .get("authPath")
        .or_else(|| options.get("credsPath"))
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or(default_creds);
    let force = options["force"].as_bool().unwrap_or(false);

    let notify_handle: Arc<Notify>;
    loop {
        let wait_notify = {
            let mut map = claude_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            let now = Instant::now();

            if let Some(cd) = entry.cooldown_until {
                if now < cd {
                    let rem_mins = ((cd - now).as_secs() + 59) / 60;
                    if let Some(mut d) = entry.data.clone() {
                        d["status"] = Value::String("warning".to_string());
                        d["error"] = Value::String(format!(
                            "Rate limited by Anthropic. Cooldown active (~{rem_mins}m remaining)"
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
        "badge": "Anthropic",
        "tier": "Pro",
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
        let mut creds: Option<Value> = None;
        if creds_path.exists() {
            if let Ok(raw) = fs::read_to_string(&creds_path) {
                creds = serde_json::from_str(&raw).ok();
            }
        } else {
            #[cfg(target_os = "macos")]
            if account_id == "claude-code" {
                creds = read_mac_claude_keychain().await;
            }
        }

        let Some(creds_val) = creds else {
            let dir_name = Path::new(&creds_path)
                .parent()
                .and_then(|p| p.file_name())
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_else(|| ".claude".to_string());
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(format!("Claude credentials not found ({dir_name})"));
            return result;
        };

        if let Some(sub) = creds_val
            .get("claudeAiOauth")
            .and_then(|v| v.get("subscriptionType"))
            .and_then(|v| v.as_str())
        {
            result["tier"] = Value::String(sub.to_uppercase());
        }

        let access_token = creds_val
            .get("claudeAiOauth")
            .and_then(|v| v.get("accessToken"))
            .and_then(|v| v.as_str())
            .or_else(|| creds_val.get("accessToken").and_then(|v| v.as_str()))
            .unwrap_or("");

        if access_token.is_empty() {
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String("No Claude OAuth access token found".to_string());
            return result;
        }

        let resp = match http_client()
            .get("https://api.anthropic.com/api/oauth/usage")
            .header("Authorization", format!("Bearer {access_token}"))
            .header("anthropic-client", "claude-code")
            .header("anthropic-version", "2023-06-01")
            .header("User-Agent", "claude-code/2.1.322")
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let mut map = claude_cache().lock().unwrap();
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
                .unwrap_or(300);
            let rem_mins = (retry_sec + 59) / 60;
            let mut map = claude_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            entry.cooldown_until = Some(Instant::now() + Duration::from_secs(retry_sec));
            if let Some(mut d) = entry.data.clone() {
                d["status"] = Value::String("warning".to_string());
                d["error"] = Value::String(format!(
                    "Rate limited by Anthropic. Cooldown active (~{rem_mins}m remaining)"
                ));
                return d;
            }
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(format!(
                "Rate limited by Anthropic. Cooldown active (~{rem_mins}m remaining)"
            ));
            entry.data = Some(result.clone());
            entry.timestamp = Some(Instant::now());
            return result;
        }

        if !status.is_success() {
            let err_text = resp.text().await.unwrap_or_default();
            let snippet: String = err_text.chars().take(100).collect();
            let msg = format!("HTTP {}: {}", status.as_u16(), snippet);
            let mut map = claude_cache().lock().unwrap();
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

        if let Some(fh) = data.get("five_hour") {
            let used = fh["utilization"].as_f64().unwrap_or(0.0).round() as i64;
            let rem = (100 - used).max(0);
            let resets_at = fh["resets_at"].as_str();
            result["primaryWindow"]["usedPercent"] = json!(used);
            result["primaryWindow"]["remainingPercent"] = json!(rem);
            result["primaryWindow"]["resetsAt"] = fh["resets_at"].clone();
            result["primaryWindow"]["countdown"] = Value::String(format_countdown(resets_at));
        }

        if let Some(sd) = data.get("seven_day") {
            let used = sd["utilization"].as_f64().unwrap_or(0.0).round() as i64;
            let rem = (100 - used).max(0);
            let resets_at = sd["resets_at"].as_str();
            result["secondaryWindow"]["usedPercent"] = json!(used);
            result["secondaryWindow"]["remainingPercent"] = json!(rem);
            result["secondaryWindow"]["resetsAt"] = sd["resets_at"].clone();
            result["secondaryWindow"]["countdown"] = Value::String(format_countdown(resets_at));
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

        if let Some(rows) = data.get("seven_day_breakdown").and_then(|v| v.get("rows")) {
            result["extraDetails"]["breakdown"] = rows.clone();
        }
        if let Some(extra) = data.get("extra_usage") {
            result["extraDetails"]["extraCredits"] = extra.clone();
        }

        let mut map = claude_cache().lock().unwrap();
        let entry: &mut CachedEntry = map.entry(account_id.clone()).or_default();
        entry.data = Some(result.clone());
        entry.timestamp = Some(Instant::now());
        entry.cooldown_until = None;
        result
    }
    .await;

    {
        let mut map = claude_cache().lock().unwrap();
        if let Some(entry) = map.get_mut(&account_id) {
            entry.in_flight = None;
        }
    }
    notify_handle.notify_waiters();
    final_res
}
