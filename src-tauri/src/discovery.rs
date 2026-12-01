use crate::paths::{get_agy_docker_shim_path, get_config_path, home_dir, read_config, write_config};
use crate::platform::find_binary;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

fn test_claude_auth(creds_path: &Path) -> bool {
    if !creds_path.exists() {
        return false;
    }
    let Ok(raw) = fs::read_to_string(creds_path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    parsed
        .get("claudeAiOauth")
        .and_then(|v| v.get("accessToken"))
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
        || parsed
            .get("accessToken")
            .and_then(|v| v.as_str())
            .map(|s| !s.is_empty())
            .unwrap_or(false)
}

fn has_mac_claude_keychain() -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        let Ok(out) = Command::new("security")
            .args(["find-generic-password", "-s", "Claude Code-credentials", "-w"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
        else {
            return false;
        };
        if !out.status.success() {
            return false;
        }
        let s = String::from_utf8_lossy(&out.stdout);
        let Ok(parsed) = serde_json::from_str::<Value>(s.trim()) else {
            return false;
        };
        return parsed
            .get("claudeAiOauth")
            .and_then(|v| v.get("accessToken"))
            .and_then(|v| v.as_str())
            .map(|x| !x.is_empty())
            .unwrap_or(false)
            || parsed
                .get("accessToken")
                .and_then(|v| v.as_str())
                .map(|x| !x.is_empty())
                .unwrap_or(false);
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

fn test_codex_auth(auth_path: &Path) -> bool {
    if !auth_path.exists() {
        return false;
    }
    let Ok(raw) = fs::read_to_string(auth_path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    parsed
        .get("tokens")
        .and_then(|v| v.get("access_token"))
        .and_then(|v| v.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
        || parsed.get("session").is_some_and(|v| !v.is_null())
}

fn test_grok_auth(auth_path: &Path) -> bool {
    if !auth_path.exists() {
        return false;
    }
    let Ok(raw) = fs::read_to_string(auth_path) else {
        return false;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    for v in map.values() {
        if let Some(obj) = v.as_object() {
            let has_key = obj.get("key").and_then(|x| x.as_str()).is_some_and(|s| !s.is_empty());
            let has_ref = obj
                .get("refresh_token")
                .and_then(|x| x.as_str())
                .is_some_and(|s| !s.is_empty());
            if has_key || has_ref {
                return true;
            }
        }
    }
    false
}

pub fn discover_agents() -> Map<String, Value> {
    let home = home_dir();
    let is_win = cfg!(target_os = "windows");
    let local_app_data = if is_win {
        env::var("LOCALAPPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"))
    } else {
        PathBuf::new()
    };

    let mut results = Map::new();

    // 1. Claude Code
    let claude_extra = if is_win {
        vec![local_app_data.join("Programs").join("claude").join("claude.exe")]
    } else {
        vec![
            PathBuf::from("/opt/homebrew/bin/claude"),
            PathBuf::from("/usr/local/bin/claude"),
            home.join(".local").join("bin").join("claude"),
        ]
    };
    let claude_bin = find_binary("claude", &claude_extra);
    let primary_claude_creds = home.join(".claude").join(".credentials.json");
    let primary_claude_auth = test_claude_auth(&primary_claude_creds) || has_mac_claude_keychain();
    let claude_installed =
        claude_bin.is_some() || primary_claude_auth || home.join(".claude").exists();

    results.insert(
        "claude-code".to_string(),
        json!({
            "id": "claude-code",
            "provider": "claude-code",
            "displayName": "Claude Code",
            "shortName": "Claude",
            "installed": claude_installed,
            "authenticated": primary_claude_auth,
            "path": primary_claude_creds.to_string_lossy(),
            "details": if primary_claude_auth {
                "Detected & Authenticated"
            } else if claude_bin.is_some() {
                "CLI installed (Needs login)"
            } else {
                "Not found"
            }
        }),
    );

    if let Ok(entries) = fs::read_dir(&home) {
        let mut dirs: Vec<String> = entries
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".claude") && n != ".claude")
            .collect();
        dirs.sort();
        for (idx, name) in dirs.into_iter().enumerate() {
            let creds_path = home.join(&name).join(".credentials.json");
            if creds_path.exists() {
                let is_authed = test_claude_auth(&creds_path);
                let suffix = name.trim_start_matches(".claude-").trim_start_matches(".claude");
                let suffix_or_num = if suffix.is_empty() {
                    format!("{}", idx + 2)
                } else {
                    suffix.to_string()
                };
                let (label, short, account_id) = if name == ".claude-second" {
                    (
                        "Claude Code (2)".to_string(),
                        "Claude 2".to_string(),
                        "claude-code-2".to_string(),
                    )
                } else {
                    (
                        format!("Claude ({suffix_or_num})"),
                        format!("Cla {suffix_or_num}"),
                        format!("claude-{suffix_or_num}"),
                    )
                };
                results.insert(
                    account_id.clone(),
                    json!({
                        "id": account_id,
                        "provider": "claude-code",
                        "displayName": label,
                        "shortName": short,
                        "installed": true,
                        "authenticated": is_authed,
                        "path": creds_path.to_string_lossy(),
                        "details": if is_authed {
                            format!("Profile {name} Authenticated")
                        } else {
                            format!("Found {name} (Needs auth)")
                        }
                    }),
                );
            }
        }
    }

    // 2. Codex CLI
    let codex_extra = if is_win {
        vec![local_app_data
            .join("Programs")
            .join("OpenAI")
            .join("Codex")
            .join("bin")
            .join("codex.exe")]
    } else {
        vec![
            PathBuf::from("/opt/homebrew/bin/codex"),
            PathBuf::from("/usr/local/bin/codex"),
            home.join(".local").join("bin").join("codex"),
        ]
    };
    let codex_bin = find_binary("codex", &codex_extra);
    let primary_codex_auth_path = home.join(".codex").join("auth.json");
    let primary_codex_auth = test_codex_auth(&primary_codex_auth_path);
    let codex_installed = codex_bin.is_some() || home.join(".codex").exists();

    results.insert(
        "codex".to_string(),
        json!({
            "id": "codex",
            "provider": "codex",
            "displayName": "Codex CLI",
            "shortName": "Codex",
            "installed": codex_installed,
            "authenticated": primary_codex_auth,
            "path": primary_codex_auth_path.to_string_lossy(),
            "details": if primary_codex_auth {
                "Detected & Authenticated"
            } else if codex_bin.is_some() {
                "CLI installed (Needs auth)"
            } else {
                "Not found"
            }
        }),
    );

    if let Ok(entries) = fs::read_dir(&home) {
        let mut dirs: Vec<String> = entries
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".codex") && n != ".codex")
            .collect();
        dirs.sort();
        for (idx, name) in dirs.into_iter().enumerate() {
            let auth_path = home.join(&name).join("auth.json");
            if auth_path.exists() {
                let is_authed = test_codex_auth(&auth_path);
                let suffix = name.trim_start_matches(".codex-").trim_start_matches(".codex");
                let suffix_or_num = if suffix.is_empty() {
                    format!("{}", idx + 2)
                } else {
                    suffix.to_string()
                };
                let (label, short, account_id) = if name == ".codex-second" {
                    (
                        "Codex CLI (2)".to_string(),
                        "Codex 2".to_string(),
                        "codex-2".to_string(),
                    )
                } else {
                    (
                        format!("Codex ({suffix_or_num})"),
                        format!("Cod {suffix_or_num}"),
                        format!("codex-{suffix_or_num}"),
                    )
                };
                results.insert(
                    account_id.clone(),
                    json!({
                        "id": account_id,
                        "provider": "codex",
                        "displayName": label,
                        "shortName": short,
                        "installed": true,
                        "authenticated": is_authed,
                        "path": auth_path.to_string_lossy(),
                        "details": if is_authed {
                            format!("Profile {name} Authenticated")
                        } else {
                            format!("Found {name} (Needs auth)")
                        }
                    }),
                );
            }
        }
    }

    // 3. Grok (xAI)
    let grok_extra = if is_win {
        vec![home.join(".grok").join("bin").join("grok.exe")]
    } else {
        vec![
            home.join(".grok").join("bin").join("grok"),
            PathBuf::from("/opt/homebrew/bin/grok"),
            PathBuf::from("/usr/local/bin/grok"),
        ]
    };
    let grok_bin = find_binary("grok", &grok_extra);
    let grok_auth_path = home.join(".grok").join("auth.json");
    let grok_has_auth = test_grok_auth(&grok_auth_path);
    let grok_installed = grok_bin.is_some() || home.join(".grok").exists();

    results.insert(
        "grok".to_string(),
        json!({
            "id": "grok",
            "provider": "grok",
            "displayName": "Grok (xAI)",
            "shortName": "Grok",
            "installed": grok_installed,
            "authenticated": grok_has_auth,
            "path": grok_auth_path.to_string_lossy(),
            "details": if grok_has_auth {
                "Detected & Authenticated"
            } else if grok_bin.is_some() {
                "CLI installed (Needs login)"
            } else {
                "Not found"
            }
        }),
    );

    if let Ok(entries) = fs::read_dir(&home) {
        let mut dirs: Vec<String> = entries
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with(".grok") && n != ".grok")
            .collect();
        dirs.sort();
        for (idx, name) in dirs.into_iter().enumerate() {
            let auth_path = home.join(&name).join("auth.json");
            if auth_path.exists() {
                let is_authed = test_grok_auth(&auth_path);
                let suffix = name.trim_start_matches(".grok-").trim_start_matches(".grok");
                let suffix_or_num = if suffix.is_empty() {
                    format!("{}", idx + 2)
                } else {
                    suffix.to_string()
                };
                let account_id = format!("grok-{suffix_or_num}");
                results.insert(
                    account_id.clone(),
                    json!({
                        "id": account_id,
                        "provider": "grok",
                        "displayName": format!("Grok ({suffix_or_num})"),
                        "shortName": format!("Grok {suffix_or_num}"),
                        "installed": true,
                        "authenticated": is_authed,
                        "path": auth_path.to_string_lossy(),
                        "details": if is_authed {
                            format!("Profile {name} Authenticated")
                        } else {
                            format!("Found {name} (Needs auth)")
                        }
                    }),
                );
            }
        }
    }

    // 4. Muse Code CLI
    let muse_extra = if is_win {
        vec![local_app_data.join("Programs").join("muse").join("muse.cmd")]
    } else {
        vec![
            PathBuf::from("/opt/homebrew/bin/muse"),
            PathBuf::from("/usr/local/bin/muse"),
            home.join(".local").join("bin").join("muse"),
        ]
    };
    let muse_bin = find_binary("muse", &muse_extra);
    let muse_installed = muse_bin.is_some();
    results.insert(
        "muse".to_string(),
        json!({
            "id": "muse",
            "provider": "muse",
            "displayName": "Muse Code CLI",
            "shortName": "Muse",
            "installed": muse_installed,
            "authenticated": muse_installed,
            "path": muse_bin.as_ref().map(|p| Value::String(p.to_string_lossy().to_string())).unwrap_or(Value::Null),
            "details": if muse_installed { "Detected & Ready" } else { "Not found" }
        }),
    );

    // 5. OpenCode-Go
    let opencode_extra = if is_win {
        vec![]
    } else {
        vec![
            PathBuf::from("/opt/homebrew/bin/opencode"),
            PathBuf::from("/usr/local/bin/opencode"),
            home.join(".local").join("bin").join("opencode"),
        ]
    };
    let opencode_bin = find_binary("opencode", &opencode_extra);
    let opencode_installed = opencode_bin.is_some();
    results.insert(
        "opencode-go".to_string(),
        json!({
            "id": "opencode-go",
            "provider": "opencode-go",
            "displayName": "OpenCode-Go",
            "shortName": "OpenCode",
            "installed": opencode_installed,
            "authenticated": opencode_installed,
            "path": opencode_bin.as_ref().map(|p| Value::String(p.to_string_lossy().to_string())).unwrap_or(Value::Null),
            "details": if opencode_installed { "Detected & Ready" } else { "Not found" }
        }),
    );

    // 6. AGY (Google Antigravity)
    let agy_extra = if is_win {
        vec![local_app_data.join("agy").join("bin").join("agy.exe")]
    } else {
        vec![
            PathBuf::from("/opt/homebrew/bin/agy"),
            PathBuf::from("/usr/local/bin/agy"),
            home.join(".local").join("bin").join("agy"),
        ]
    };
    let agy_bin = find_binary("agy", &agy_extra);
    let gemini_dir = home.join(".gemini");
    let agy_installed = agy_bin.is_some() || gemini_dir.exists();
    let agy_path = agy_bin
        .map(|p| Value::String(p.to_string_lossy().to_string()))
        .or_else(|| {
            if gemini_dir.exists() {
                Some(Value::String(gemini_dir.to_string_lossy().to_string()))
            } else {
                None
            }
        })
        .unwrap_or(Value::Null);

    results.insert(
        "agy".to_string(),
        json!({
            "id": "agy",
            "provider": "agy",
            "displayName": "AGY (Google Antigravity)",
            "shortName": "AGY",
            "installed": agy_installed,
            "authenticated": agy_installed,
            "path": agy_path,
            "details": if agy_installed { "Detected & Active" } else { "Not found" }
        }),
    );

    // 6b. AGY Docker Profiles
    let agy_profiles_dir = home.join(".agy-docker").join("profiles");
    if agy_profiles_dir.exists() {
        if let Ok(entries) = fs::read_dir(&agy_profiles_dir) {
            let mut files: Vec<String> = entries
                .flatten()
                .map(|e| e.file_name().to_string_lossy().to_string())
                .filter(|n| n.ends_with(".json"))
                .collect();
            files.sort();
            for p_file in files {
                let profile_name = p_file.trim_end_matches(".json");
                let shim_path = get_agy_docker_shim_path(profile_name);
                let has_shim = shim_path.exists();
                let account_id = if profile_name == "agy2" {
                    "agy-2".to_string()
                } else {
                    profile_name.to_string()
                };
                let digits: String = profile_name
                    .chars()
                    .rev()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                let num = if digits.is_empty() { "2" } else { &digits };

                results.insert(
                    account_id.clone(),
                    json!({
                        "id": account_id,
                        "provider": "agy",
                        "displayName": format!("AGY ({num} - Docker)"),
                        "shortName": format!("AGY {num}"),
                        "installed": true,
                        "authenticated": true,
                        "dockerProfile": profile_name,
                        "path": if has_shim { Value::String(shim_path.to_string_lossy().to_string()) } else { Value::Null },
                        "details": format!("Docker Profile ({profile_name})")
                    }),
                );
            }
        }
    }

    results
}

pub fn sync_discovered_config(custom_path: Option<&Path>) -> (Map<String, Value>, Value) {
    let target_path = custom_path
        .map(PathBuf::from)
        .unwrap_or_else(get_config_path);

    let mut config = json!({
        "displayMode": "remaining",
        "pinMode": "normal",
        "refreshInterval": 3,
        "accounts": [],
        "order": [],
        "visibility": {},
        "onlyGeminiForAgy": true
    });

    let loaded = read_config(json!({}), Some(&target_path));
    if let (Some(cfg_map), Some(loaded_map)) = (config.as_object_mut(), loaded.as_object()) {
        for (k, v) in loaded_map {
            cfg_map.insert(k.clone(), v.clone());
        }
    }

    let discovered = discover_agents();

    if !config.get("accounts").is_some_and(|v| v.is_array()) {
        config["accounts"] = json!([]);
    }
    if !config.get("visibility").is_some_and(|v| v.is_object()) {
        config["visibility"] = json!({});
    }
    if !config.get("order").is_some_and(|v| v.is_array()) {
        config["order"] = json!([]);
    }

    let mut existing_ids: HashSet<String> = config["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();

    for (account_id, disc) in &discovered {
        let provider = disc.get("provider").and_then(|v| v.as_str()).unwrap_or("");
        let display_name = disc.get("displayName").and_then(|v| v.as_str()).unwrap_or(account_id);
        let short_name = disc.get("shortName").and_then(|v| v.as_str()).unwrap_or(account_id);
        let disc_path = disc.get("path").cloned().unwrap_or(Value::Null);
        let docker_profile = disc.get("dockerProfile").and_then(|v| v.as_str());

        if !existing_ids.contains(account_id) {
            let mut acc = json!({
                "id": account_id,
                "provider": provider,
                "displayName": display_name,
                "shortName": short_name,
                "authPath": disc_path
            });
            if let Some(dp) = docker_profile {
                acc["dockerProfile"] = Value::String(dp.to_string());
            }
            config["accounts"].as_array_mut().unwrap().push(acc);
            existing_ids.insert(account_id.clone());
        } else if let Some(arr) = config["accounts"].as_array_mut() {
            if let Some(existing) = arr
                .iter_mut()
                .find(|a| a.get("id").and_then(|v| v.as_str()) == Some(account_id))
            {
                if let Some(dp) = docker_profile {
                    if existing.get("dockerProfile").is_none_or(|v| v.is_null()) {
                        existing["dockerProfile"] = Value::String(dp.to_string());
                    }
                }
                if cfg!(target_os = "windows")
                    && matches!(provider, "muse" | "opencode-go" | "agy")
                    && docker_profile.is_none()
                {
                    if let Some(dp_str) = disc_path.as_str() {
                        let low = dp_str.to_lowercase();
                        let disc_is_win_exe =
                            low.ends_with(".exe") || low.ends_with(".cmd") || low.ends_with(".bat");
                        let existing_auth = existing.get("authPath").and_then(|v| v.as_str());
                        let existing_is_win_exe = existing_auth.is_some_and(|s| {
                            let l = s.to_lowercase();
                            l.ends_with(".exe") || l.ends_with(".cmd") || l.ends_with(".bat")
                        });
                        if disc_is_win_exe && !existing_is_win_exe {
                            existing["authPath"] = Value::String(dp_str.to_string());
                        }
                    }
                }
            }
        }

        if config["visibility"].get(account_id).is_none() {
            let installed = disc.get("installed").and_then(|v| v.as_bool()).unwrap_or(false);
            let authenticated = disc
                .get("authenticated")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            let visible = installed
                && (authenticated || matches!(provider, "muse" | "opencode-go" | "agy"));
            config["visibility"][account_id] = Value::Bool(visible);
        }
    }

    let account_ids: Vec<String> = config["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|a| a.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()))
        .collect();

    if let Some(order_arr) = config["order"].as_array_mut() {
        for acc_id in account_ids {
            let already = order_arr.iter().any(|v| v.as_str() == Some(&acc_id));
            if !already {
                if acc_id.contains("-2") || acc_id.contains("-second") {
                    let primary = acc_id.replace("-2", "").replace("-second", "");
                    if let Some(idx) = order_arr.iter().position(|v| v.as_str() == Some(&primary)) {
                        order_arr.insert(idx + 1, Value::String(acc_id));
                        continue;
                    }
                }
                order_arr.push(Value::String(acc_id));
            }
        }
    }

    if let Err(e) = write_config(&config, Some(&target_path)) {
        eprintln!("[Discovery] Failed to write config: {e}");
    }

    (discovered, config)
}
