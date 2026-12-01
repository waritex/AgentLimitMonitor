pub mod agy;
pub mod claude;
pub mod codex;
pub mod grok;
pub mod muse;
pub mod opencode;

use crate::paths::{get_agy_docker_shim_path, home_dir, read_config};
use chrono::{DateTime, Local, Utc};
use futures_util::future::join_all;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

#[derive(Clone)]
pub struct CachedEntry {
    pub data: Option<Value>,
    pub timestamp: Option<Instant>,
    pub cooldown_until: Option<Instant>,
    pub in_flight: Option<Arc<Notify>>,
}

impl Default for CachedEntry {
    fn default() -> Self {
        Self {
            data: None,
            timestamp: None,
            cooldown_until: None,
            in_flight: None,
        }
    }
}

pub type ProviderCache = Mutex<HashMap<String, CachedEntry>>;

pub fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .expect("reqwest client")
    })
}

pub fn cached_report_store() -> &'static Mutex<Option<Value>> {
    static STORE: OnceLock<Mutex<Option<Value>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(None))
}

fn is_collecting_flag() -> &'static std::sync::atomic::AtomicBool {
    static FLAG: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    &FLAG
}

pub fn get_cached_report() -> Option<Value> {
    cached_report_store().lock().unwrap().clone()
}

pub fn format_countdown(target_rfc3339: Option<&str>) -> String {
    let Some(raw) = target_rfc3339 else {
        return "N/A".to_string();
    };
    let Ok(parsed_utc) = DateTime::parse_from_rfc3339(raw) else {
        return "N/A".to_string();
    };
    let target_local: DateTime<Local> = parsed_utc.with_timezone(&Local);
    let now = Local::now();
    let diff = target_local.signed_duration_since(now);
    if diff.num_milliseconds() <= 0 {
        return "Ready / Full Quota".to_string();
    }

    let total_mins = diff.num_minutes();
    let hours = total_mins / 60;
    let mins = total_mins % 60;
    let time_str = target_local.format("%I:%M %p").to_string();

    if hours > 24 {
        let days = hours / 24;
        let rem_hours = hours % 24;
        let day_str = target_local.format("%a").to_string();
        return format!("{day_str} {time_str} ({days}d {rem_hours}h)");
    }
    if hours > 0 {
        return format!("{time_str} (in {hours}h {mins}m)");
    }
    format!("{time_str} (in {mins}m)")
}

pub fn format_countdown_epoch(epoch_secs: i64) -> (Option<String>, String) {
    let Some(dt) = DateTime::<Utc>::from_timestamp(epoch_secs, 0) else {
        return (None, "N/A".to_string());
    };
    let iso = dt.to_rfc3339();
    let cd = format_countdown(Some(&iso));
    (Some(iso), cd)
}

pub fn get_config() -> Value {
    read_config(json!({}), None)
}

pub fn get_default_accounts() -> Vec<Value> {
    let home = home_dir();
    let mut accounts = vec![
        json!({
            "id": "claude-code",
            "provider": "claude-code",
            "displayName": "Claude Code",
            "shortName": "Claude",
            "authPath": home.join(".claude").join(".credentials.json").to_string_lossy()
        }),
        json!({
            "id": "codex",
            "provider": "codex",
            "displayName": "Codex CLI",
            "shortName": "Codex",
            "authPath": home.join(".codex").join("auth.json").to_string_lossy()
        }),
        json!({
            "id": "grok",
            "provider": "grok",
            "displayName": "Grok (xAI)",
            "shortName": "Grok",
            "authPath": home.join(".grok").join("auth.json").to_string_lossy()
        }),
        json!({
            "id": "muse",
            "provider": "muse",
            "displayName": "Muse Code CLI",
            "shortName": "Muse"
        }),
        json!({
            "id": "opencode-go",
            "provider": "opencode-go",
            "displayName": "OpenCode-Go",
            "shortName": "OpenCode"
        }),
        json!({
            "id": "agy",
            "provider": "agy",
            "displayName": "AGY (Google Antigravity)",
            "shortName": "AGY"
        }),
    ];

    let claude_second = home.join(".claude-second").join(".credentials.json");
    if claude_second.exists() {
        accounts.insert(
            1,
            json!({
                "id": "claude-code-2",
                "provider": "claude-code",
                "displayName": "Claude Code (2)",
                "shortName": "Claude 2",
                "authPath": claude_second.to_string_lossy()
            }),
        );
    }

    let codex_second = home.join(".codex-second").join("auth.json");
    if codex_second.exists() {
        if let Some(idx) = accounts.iter().position(|a| a["id"] == "codex") {
            accounts.insert(
                idx + 1,
                json!({
                    "id": "codex-2",
                    "provider": "codex",
                    "displayName": "Codex CLI (2)",
                    "shortName": "Codex 2",
                    "authPath": codex_second.to_string_lossy()
                }),
            );
        }
    }

    let agy_docker_bin = get_agy_docker_shim_path("agy2");
    let agy_docker_profile = home.join(".agy-docker").join("profiles").join("agy2.json");
    if agy_docker_bin.exists() || agy_docker_profile.exists() {
        if let Some(idx) = accounts.iter().position(|a| a["id"] == "agy") {
            accounts.insert(
                idx + 1,
                json!({
                    "id": "agy-2",
                    "provider": "agy",
                    "displayName": "AGY (2 - Docker)",
                    "shortName": "AGY 2",
                    "authPath": agy_docker_bin.to_string_lossy(),
                    "dockerProfile": "agy2"
                }),
            );
        }
    }

    accounts
}

pub fn get_configured_accounts() -> Vec<Value> {
    let cfg = get_config();
    if let Some(arr) = cfg.get("accounts").and_then(|v| v.as_array()) {
        if !arr.is_empty() {
            return arr.clone();
        }
    }
    get_default_accounts()
}

pub fn get_active_accounts(custom_config: Option<&Value>) -> Vec<Value> {
    let cfg_owned;
    let cfg = match custom_config {
        Some(c) => c,
        None => {
            cfg_owned = get_config();
            &cfg_owned
        }
    };

    let all_accounts = cfg
        .get("accounts")
        .and_then(|v| v.as_array())
        .filter(|arr| !arr.is_empty())
        .cloned()
        .unwrap_or_else(get_default_accounts);

    let visibility = cfg.get("visibility").and_then(|v| v.as_object());
    all_accounts
        .into_iter()
        .filter(|acc| {
            let id = acc.get("id").and_then(|v| v.as_str()).unwrap_or("");
            visibility
                .and_then(|vis| vis.get(id))
                .and_then(|v| v.as_bool())
                != Some(false)
        })
        .collect()
}

pub async fn run_collector_for_account(acc: Value, force: bool) -> Value {
    let mut opts = acc.clone();
    if let Some(obj) = opts.as_object_mut() {
        obj.insert("force".to_string(), Value::Bool(force));
    }
    let provider = acc
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");

    match provider {
        "claude-code" => claude::collect_claude_usage(&opts).await,
        "codex" => codex::collect_codex_usage(&opts).await,
        "grok" => grok::collect_grok_usage(&opts).await,
        "muse" => muse::collect_muse_usage(&opts).await,
        "opencode-go" => opencode::collect_opencode_usage(&opts).await,
        "agy" => agy::collect_agy_usage(&opts).await,
        _ => {
            let id = acc.get("id").and_then(|v| v.as_str()).unwrap_or("unknown");
            let disp = acc
                .get("displayName")
                .and_then(|v| v.as_str())
                .unwrap_or(id);
            let short = acc
                .get("shortName")
                .and_then(|v| v.as_str())
                .unwrap_or(disp);
            json!({
                "id": id,
                "providerId": provider,
                "displayName": disp,
                "shortName": short,
                "status": "error",
                "error": format!("Unknown provider: {provider}"),
                "primaryWindow": { "label": "Limit", "usedPercent": 0, "remainingPercent": 100, "countdown": "Error" },
                "secondaryWindow": { "label": "Weekly", "usedPercent": 0, "remainingPercent": 100, "countdown": "Error" },
                "lastUpdated": Utc::now().to_rfc3339()
            })
        }
    }
}

pub fn compute_overall_status(agents: &[Value]) -> (&'static str, i64) {
    let mut overall_status = "healthy";
    let mut max_used: i64 = 0;

    for a in agents {
        let p = a["primaryWindow"]["usedPercent"].as_i64().unwrap_or(0);
        let s = a["secondaryWindow"]["usedPercent"].as_i64().unwrap_or(0);
        max_used = max_used.max(p).max(s);
        let st = a["status"].as_str().unwrap_or("healthy");

        if st == "exceeded" || p >= 90 || s >= 90 {
            overall_status = "exceeded";
        } else if overall_status != "exceeded" && (st == "warning" || p >= 70 || s >= 70) {
            overall_status = "warning";
        }
    }

    (overall_status, max_used)
}

pub async fn collect_all_usage(force: bool) -> Value {
    if is_collecting_flag().load(std::sync::atomic::Ordering::SeqCst) && !force {
        if let Some(cached) = get_cached_report() {
            return cached;
        }
    }
    is_collecting_flag().store(true, std::sync::atomic::Ordering::SeqCst);

    let cfg = get_config();
    let accounts = get_active_accounts(Some(&cfg));
    let tasks = accounts
        .into_iter()
        .map(|acc| run_collector_for_account(acc, force));
    let agents: Vec<Value> = join_all(tasks).await;

    let (overall_status, max_used) = compute_overall_status(&agents);
    let report = json!({
        "overallStatus": overall_status,
        "maxUsed": max_used,
        "lastUpdated": Utc::now().to_rfc3339(),
        "agents": agents
    });

    *cached_report_store().lock().unwrap() = Some(report.clone());
    is_collecting_flag().store(false, std::sync::atomic::Ordering::SeqCst);
    report
}

pub async fn collect_single_usage(account_id: &str, force: bool) -> Option<Value> {
    let cfg = get_config();
    let visibility = cfg.get("visibility").and_then(|v| v.as_object());
    if visibility
        .and_then(|v| v.get(account_id))
        .and_then(|v| v.as_bool())
        == Some(false)
    {
        return get_cached_report();
    }

    let all_accounts = get_configured_accounts();
    let target = all_accounts
        .into_iter()
        .find(|a| a.get("id").and_then(|v| v.as_str()) == Some(account_id))?;

    let single = run_collector_for_account(target, force).await;
    let mut guard = cached_report_store().lock().unwrap();
    match guard.as_mut() {
        None => {
            let report = json!({
                "overallStatus": single["status"].as_str().unwrap_or("healthy"),
                "maxUsed": single["primaryWindow"]["usedPercent"].as_i64().unwrap_or(0),
                "lastUpdated": Utc::now().to_rfc3339(),
                "agents": [single]
            });
            *guard = Some(report.clone());
            Some(report)
        }
        Some(existing) => {
            if let Some(agents) = existing.get_mut("agents").and_then(|v| v.as_array_mut()) {
                if let Some(idx) = agents.iter().position(|a| {
                    a.get("id")
                        .or_else(|| a.get("providerId"))
                        .and_then(|v| v.as_str())
                        == Some(account_id)
                }) {
                    agents[idx] = single;
                } else {
                    agents.push(single);
                }

                agents.retain(|a| {
                    let aid = a
                        .get("id")
                        .or_else(|| a.get("providerId"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("");
                    visibility
                        .and_then(|vis| vis.get(aid))
                        .and_then(|v| v.as_bool())
                        != Some(false)
                });

                let (overall, max_used) = compute_overall_status(agents);
                existing["overallStatus"] = Value::String(overall.to_string());
                existing["maxUsed"] = json!(max_used);
                existing["lastUpdated"] = Value::String(Utc::now().to_rfc3339());
            }
            Some(existing.clone())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_collector_error_recovery_and_validation() {
        let tmp = std::env::temp_dir().join(format!("alm-col-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(&tmp).unwrap();

        #[cfg(target_os = "windows")]
        let fail_bin = {
            let p = tmp.join("fail.cmd");
            std::fs::write(&p, "@echo off\r\nexit /b 1\r\n").unwrap();
            p
        };
        #[cfg(not(target_os = "windows"))]
        let fail_bin = {
            use std::os::unix::fs::PermissionsExt;
            let p = tmp.join("fail.sh");
            std::fs::write(&p, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
            p
        };

        let m1 = muse::collect_muse_usage(&json!({
            "id": "muse-test",
            "authPath": fail_bin.to_string_lossy(),
            "force": true
        }))
        .await;
        let m2 = muse::collect_muse_usage(&json!({
            "id": "muse-test",
            "authPath": fail_bin.to_string_lossy(),
            "force": true
        }))
        .await;
        assert_eq!(m1["status"], "warning");
        assert_eq!(m2["status"], "warning");

        let o1 = opencode::collect_opencode_usage(&json!({
            "id": "opencode-test",
            "authPath": fail_bin.to_string_lossy(),
            "force": true
        }))
        .await;
        assert_eq!(o1["status"], "warning");

        let bad_docker = agy::collect_agy_usage(&json!({
            "id": "agy-bad",
            "dockerProfile": "bad; calc",
            "force": true
        }))
        .await;
        assert_eq!(bad_docker["status"], "warning");
        assert!(bad_docker["error"]
            .as_str()
            .unwrap()
            .contains("Invalid Docker profile"));

        let missing_docker = agy::collect_agy_usage(&json!({
            "id": "agy-missing-docker",
            "dockerProfile": "nonexistent-prof-xyz",
            "force": true
        }))
        .await;
        assert_eq!(missing_docker["status"], "warning");

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
