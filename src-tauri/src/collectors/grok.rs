use crate::collectors::{format_countdown, http_client, ProviderCache};
use crate::paths::home_dir;
use chrono::{DateTime, Utc};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

const CACHE_TTL: Duration = Duration::from_secs(60);

static IS_INTERNAL_GROK_WRITE: AtomicBool = AtomicBool::new(false);

pub fn is_internal_grok_write() -> bool {
    IS_INTERNAL_GROK_WRITE.load(Ordering::SeqCst)
}

fn grok_cache() -> &'static ProviderCache {
    static CACHE: OnceLock<ProviderCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

async fn refresh_grok_token(
    entry: &mut Value,
    auth_path: &Path,
    full_auth_data: &mut Value,
    profile_key: &str,
) -> bool {
    let Some(refresh_token) = entry
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
    else {
        return false;
    };

    let issuer = entry
        .get("oidc_issuer")
        .and_then(|v| v.as_str())
        .unwrap_or("https://auth.x.ai");
    let client_id = entry
        .get("oidc_client_id")
        .and_then(|v| v.as_str())
        .unwrap_or("b1a00492-073a-47ea-816f-4c329264a828");
    let token_endpoint = format!("{}/oauth2/token", issuer.trim_end_matches('/'));

    let resp = match http_client()
        .post(&token_endpoint)
        .form(&[
            ("grant_type", "refresh_token"),
            ("client_id", client_id),
            ("refresh_token", &refresh_token),
        ])
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[Grok Collector] Exception during Grok token refresh: {e}");
            return false;
        }
    };

    if !resp.status().is_success() {
        return false;
    }

    let Ok(data) = resp.json::<Value>().await else {
        return false;
    };
    let Some(new_access) = data.get("access_token").and_then(|v| v.as_str()) else {
        return false;
    };

    entry["key"] = Value::String(new_access.to_string());
    if let Some(new_ref) = data.get("refresh_token").and_then(|v| v.as_str()) {
        entry["refresh_token"] = Value::String(new_ref.to_string());
    }
    let expires_in = data.get("expires_in").and_then(|v| v.as_i64()).unwrap_or(3600);
    let expires_at = Utc::now() + chrono::Duration::seconds(expires_in);
    entry["expires_at"] = Value::String(expires_at.to_rfc3339());

    if let Some(obj) = full_auth_data.as_object_mut() {
        obj.insert(profile_key.to_string(), entry.clone());
        if let Ok(serialized) = serde_json::to_string_pretty(full_auth_data) {
            IS_INTERNAL_GROK_WRITE.store(true, Ordering::SeqCst);
            let res = fs::write(auth_path, serialized);
            if res.is_ok() {
                tokio::spawn(async {
                    tokio::time::sleep(Duration::from_secs(3)).await;
                    IS_INTERNAL_GROK_WRITE.store(false, Ordering::SeqCst);
                });
            } else {
                IS_INTERNAL_GROK_WRITE.store(false, Ordering::SeqCst);
            }
        }
    }

    true
}

pub async fn collect_grok_usage(options: &Value) -> Value {
    let account_id = options["id"].as_str().unwrap_or("grok").to_string();
    let provider_id = options["provider"].as_str().unwrap_or("grok").to_string();
    let display_name = options["displayName"].as_str().unwrap_or("Grok (xAI)").to_string();
    let short_name = options["shortName"].as_str().unwrap_or("Grok").to_string();
    let default_auth = home_dir().join(".grok").join("auth.json");
    let auth_path = options
        .get("authPath")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or(default_auth);
    let settings_path = options
        .get("settingsPath")
        .and_then(|v| v.as_str())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            auth_path
                .parent()
                .unwrap_or_else(|| Path::new("."))
                .join("settings_cache.json")
        });
    let force = options["force"].as_bool().unwrap_or(false);

    let notify_handle: Arc<Notify>;
    loop {
        let wait_notify = {
            let mut map = grok_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            let now = Instant::now();

            if let Some(cd) = entry.cooldown_until {
                if now < cd {
                    let rem_mins = ((cd - now).as_secs() + 59) / 60;
                    if let Some(mut d) = entry.data.clone() {
                        d["status"] = Value::String("warning".to_string());
                        d["error"] = Value::String(format!(
                            "Rate limited by xAI. Cooldown active (~{rem_mins}m remaining)"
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
        "badge": "xAI",
        "tier": "SuperGrok",
        "status": "healthy",
        "primaryWindow": {
            "label": "Monthly Credits Limit",
            "usedPercent": 0,
            "remainingPercent": 100,
            "resetsAt": null,
            "countdown": "N/A"
        },
        "secondaryWindow": {
            "label": "Billing Cycle",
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
                .unwrap_or_else(|| ".grok".to_string());
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(format!("Grok auth file not found ({dir_name})"));
            return result;
        }

        let mut auth_data: Value = match fs::read_to_string(&auth_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
        {
            Some(v) => v,
            None => {
                result["status"] = Value::String("warning".to_string());
                result["error"] = Value::String("Failed to parse auth.json".to_string());
                return result;
            }
        };

        let mut profile_key: Option<String> = None;
        let mut profile_entry: Option<Value> = None;
        if let Some(obj) = auth_data.as_object() {
            for (k, v) in obj {
                if let Some(vo) = v.as_object() {
                    if vo.get("key").and_then(|x| x.as_str()).is_some_and(|s| !s.is_empty())
                        || vo
                            .get("refresh_token")
                            .and_then(|x| x.as_str())
                            .is_some_and(|s| !s.is_empty())
                    {
                        profile_key = Some(k.clone());
                        profile_entry = Some(v.clone());
                        break;
                    }
                }
            }
        }

        let (Some(pkey), Some(mut pentry)) = (profile_key, profile_entry) else {
            result["status"] = Value::String("warning".to_string());
            result["error"] =
                Value::String("No Grok credentials found in auth.json (Run grok login)".to_string());
            return result;
        };

        if let Some(email) = pentry.get("email").and_then(|v| v.as_str()) {
            result["extraDetails"]["account"] = Value::String(email.to_string());
        }

        if settings_path.exists() {
            if let Ok(raw_s) = fs::read_to_string(&settings_path) {
                if let Ok(settings_json) = serde_json::from_str::<Value>(&raw_s) {
                    if let Some(payload_str) = settings_json.get("payload").and_then(|v| v.as_str())
                    {
                        if let Ok(payload) = serde_json::from_str::<Value>(payload_str) {
                            if let Some(s) = payload.get("settings") {
                                if let Some(tier) =
                                    s.get("subscription_tier_display").and_then(|v| v.as_str())
                                {
                                    result["tier"] = Value::String(tier.to_string());
                                }
                                if let Some(dm) = s.get("default_model").and_then(|v| v.as_str()) {
                                    result["extraDetails"]["defaultModel"] =
                                        Value::String(dm.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }

        let is_expired = pentry
            .get("key")
            .and_then(|v| v.as_str())
            .is_none_or(|s| s.is_empty())
            || pentry
                .get("expires_at")
                .and_then(|v| v.as_str())
                .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                .is_some_and(|dt| Utc::now() >= dt.with_timezone(&Utc) - chrono::Duration::seconds(60));

        let mut token = pentry
            .get("key")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let mut refreshed = false;

        if is_expired && pentry.get("refresh_token").and_then(|v| v.as_str()).is_some() {
            refreshed = refresh_grok_token(&mut pentry, &auth_path, &mut auth_data, &pkey).await;
            if refreshed {
                token = pentry
                    .get("key")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
            }
        }

        if token.is_empty() {
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(
                "No valid Grok access token (Refresh failed, run grok login)".to_string(),
            );
            return result;
        }

        let url = "https://cli-chat-proxy.grok.com/v1/billing?format=credits";
        let mut resp = match http_client()
            .get(url)
            .header("Authorization", format!("Bearer {token}"))
            .header("User-Agent", "grok-cli/1.0.88")
            .timeout(Duration::from_secs(8))
            .send()
            .await
        {
            Ok(r) => r,
            Err(e) => {
                let mut map = grok_cache().lock().unwrap();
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

        if resp.status().as_u16() == 401
            && !refreshed
            && pentry.get("refresh_token").and_then(|v| v.as_str()).is_some()
        {
            if refresh_grok_token(&mut pentry, &auth_path, &mut auth_data, &pkey).await {
                token = pentry
                    .get("key")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if let Ok(r2) = http_client()
                    .get(url)
                    .header("Authorization", format!("Bearer {token}"))
                    .header("User-Agent", "grok-cli/1.0.88")
                    .timeout(Duration::from_secs(8))
                    .send()
                    .await
                {
                    resp = r2;
                }
            }
        }

        let status = resp.status();
        if status.as_u16() == 429 {
            let retry_sec: u64 = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse().ok())
                .unwrap_or(120);
            let rem_mins = (retry_sec + 59) / 60;
            let mut map = grok_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            entry.cooldown_until = Some(Instant::now() + Duration::from_secs(retry_sec));
            if let Some(mut d) = entry.data.clone() {
                d["status"] = Value::String("warning".to_string());
                d["error"] = Value::String(format!(
                    "Rate limited by xAI. Cooldown active (~{rem_mins}m remaining)"
                ));
                return d;
            }
            result["status"] = Value::String("warning".to_string());
            result["error"] = Value::String(format!(
                "Rate limited by xAI. Cooldown active (~{rem_mins}m remaining)"
            ));
            entry.data = Some(result.clone());
            entry.timestamp = Some(Instant::now());
            return result;
        }

        if !status.is_success() {
            let err_text = resp.text().await.unwrap_or_default();
            let snippet: String = err_text.chars().take(100).collect();
            let msg = format!("HTTP {}: {}", status.as_u16(), snippet);
            let mut map = grok_cache().lock().unwrap();
            let entry = map.entry(account_id.clone()).or_default();
            if let Some(mut d) = entry.data.clone() {
                d["status"] = Value::String("warning".to_string());
                d["error"] = Value::String(msg);
                return d;
            }
            result["status"] = Value::String("warning".to_string());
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

        let cfg = &data["config"];
        let used_percent = cfg["creditUsagePercent"].as_f64().unwrap_or(0.0).round() as i64;
        let remaining_percent = (100 - used_percent).max(0);
        result["primaryWindow"]["usedPercent"] = json!(used_percent);
        result["primaryWindow"]["remainingPercent"] = json!(remaining_percent);

        if let Some(cp) = cfg.get("currentPeriod") {
            if cp.get("type").and_then(|v| v.as_str()) == Some("USAGE_PERIOD_TYPE_WEEKLY") {
                result["primaryWindow"]["label"] = Value::String("Weekly Credits Limit".to_string());
            }
            if let Some(end_str) = cp.get("end").and_then(|v| v.as_str()) {
                result["primaryWindow"]["resetsAt"] = Value::String(end_str.to_string());
                result["primaryWindow"]["countdown"] =
                    Value::String(format_countdown(Some(end_str)));
            }
        }

        if let Some(bpe) = cfg.get("billingPeriodEnd").and_then(|v| v.as_str()) {
            result["secondaryWindow"]["resetsAt"] = Value::String(bpe.to_string());
            result["secondaryWindow"]["countdown"] = Value::String(format_countdown(Some(bpe)));
            result["secondaryWindow"]["usedPercent"] = json!(used_percent);
            result["secondaryWindow"]["remainingPercent"] = json!(remaining_percent);

            if let Ok(end_dt) = DateTime::parse_from_rfc3339(bpe) {
                let start_str = cfg
                    .get("billingPeriodStart")
                    .and_then(|v| v.as_str())
                    .or_else(|| {
                        cfg.get("currentPeriod")
                            .and_then(|c| c.get("start"))
                            .and_then(|v| v.as_str())
                    });
                let days = start_str
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|sdt| (end_dt.signed_duration_since(sdt)).num_days())
                    .unwrap_or(30);
                result["secondaryWindow"]["label"] = Value::String(
                    if days <= 8 {
                        "Weekly Cycle"
                    } else {
                        "Monthly Cycle"
                    }
                    .to_string(),
                );
            }
        }

        if let Some(arr) = cfg.get("productUsage").and_then(|v| v.as_array()) {
            if let Some(p) = arr.first() {
                if let Some(prod) = p.get("product").and_then(|v| v.as_str()) {
                    result["extraDetails"]["product"] = Value::String(prod.to_string());
                }
            }
        }

        if let Some(val) = cfg
            .get("prepaidBalance")
            .and_then(|v| v.get("val"))
            .and_then(|v| v.as_f64())
        {
            if val > 0.0 {
                result["extraDetails"]["prepaidBalance"] = Value::String(format!("${val}"));
            }
        }

        result["status"] = Value::String(
            if remaining_percent <= 10 {
                "exceeded"
            } else if remaining_percent <= 30 {
                "warning"
            } else {
                "healthy"
            }
            .to_string(),
        );

        let mut map = grok_cache().lock().unwrap();
        let entry = map.entry(account_id.clone()).or_default();
        entry.data = Some(result.clone());
        entry.timestamp = Some(Instant::now());
        entry.cooldown_until = None;
        result
    }
    .await;

    {
        let mut map = grok_cache().lock().unwrap();
        if let Some(entry) = map.get_mut(&account_id) {
            entry.in_flight = None;
        }
    }
    notify_handle.notify_waiters();
    final_res
}
