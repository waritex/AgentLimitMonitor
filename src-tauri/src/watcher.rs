use crate::collectors::grok::is_internal_grok_write;
use crate::collectors::{get_active_accounts, get_config};
use crate::paths::{get_antigravity_vscdb_path, get_opencode_db_path, home_dir};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub struct AgentFileWatcher {
    watchers: Vec<RecommendedWatcher>,
    dispatch_handle: Option<tauri::async_runtime::JoinHandle<()>>,
    debounce_handles: Arc<Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>>,
    last_triggers: Arc<Mutex<HashMap<String, Instant>>>,
}

impl AgentFileWatcher {
    pub fn new() -> Self {
        Self {
            watchers: Vec::new(),
            dispatch_handle: None,
            debounce_handles: Arc::new(Mutex::new(HashMap::new())),
            last_triggers: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn stop(&mut self) {
        self.watchers.clear();
        if let Some(h) = self.dispatch_handle.take() {
            h.abort();
        }
        if let Ok(mut map) = self.debounce_handles.lock() {
            for (_, handle) in map.drain() {
                handle.abort();
            }
        }
    }

    pub fn start<F>(&mut self, accounts: Option<Vec<Value>>, on_agent_active: F)
    where
        F: Fn(String) + Send + Sync + 'static,
    {
        self.stop();

        let list = accounts.unwrap_or_else(|| get_active_accounts(None));
        let mut dir_targets: HashMap<PathBuf, HashMap<String, HashSet<String>>> = HashMap::new();

        let mut add_target = |file_path: PathBuf, account_id: &str| {
            let Some(dir) = file_path.parent().map(|p| p.to_path_buf()) else {
                return;
            };
            let Some(name) = file_path.file_name().map(|n| n.to_string_lossy().to_string()) else {
                return;
            };
            if !dir.exists() {
                return;
            }
            dir_targets
                .entry(dir)
                .or_default()
                .entry(name)
                .or_default()
                .insert(account_id.to_string());
        };

        for acc in &list {
            let Some(id) = acc.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            let provider = acc.get("provider").and_then(|v| v.as_str()).unwrap_or("");
            let auth_dir = acc
                .get("authPath")
                .and_then(|v| v.as_str())
                .and_then(|p| Path::new(p).parent())
                .map(|p| p.to_path_buf());

            match provider {
                "claude-code" => {
                    if let Some(dir) = auth_dir {
                        add_target(dir.join("stats-cache.json"), id);
                        add_target(dir.join(".credentials.json"), id);
                    }
                }
                "codex" => {
                    if let Some(dir) = auth_dir {
                        add_target(dir.join("logs_2.sqlite-wal"), id);
                        add_target(dir.join("auth.json"), id);
                        add_target(dir.join("thread_history_1.sqlite-wal"), id);
                    }
                }
                "grok" => {
                    if let Some(dir) = auth_dir {
                        add_target(dir.join("auth.json"), id);
                        add_target(dir.join("settings_cache.json"), id);
                        add_target(dir.join("logs").join("unified.jsonl"), id);
                    }
                }
                "opencode-go" => {
                    add_target(get_opencode_db_path(), id);
                }
                "agy" => {
                    if let Some(dp) = acc.get("dockerProfile").and_then(|v| v.as_str()) {
                        add_target(
                            home_dir()
                                .join(".agy-docker")
                                .join("profiles")
                                .join(format!("{dp}.json")),
                            id,
                        );
                    } else {
                        add_target(get_antigravity_vscdb_path(), id);
                    }
                }
                _ => {}
            }
        }

        let callback = Arc::new(on_agent_active);
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();

        let debounce_handles = self.debounce_handles.clone();
        let last_triggers = self.last_triggers.clone();
        self.dispatch_handle = Some(tauri::async_runtime::spawn(async move {
            while let Some(account_id) = rx.recv().await {
                if account_id.starts_with("grok") && is_internal_grok_write() {
                    continue;
                }
                let cfg = get_config();
                if cfg
                    .get("visibility")
                    .and_then(|v| v.get(&account_id))
                    .and_then(|v| v.as_bool())
                    == Some(false)
                {
                    continue;
                }

                let mut handles = debounce_handles.lock().unwrap();
                if let Some(old) = handles.remove(&account_id) {
                    old.abort();
                }

                let acc_clone = account_id.clone();
                let last_map = last_triggers.clone();
                let cb = callback.clone();
                let handle = tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(4000)).await;
                    {
                        let mut last = last_map.lock().unwrap();
                        let now = Instant::now();
                        if let Some(prev) = last.get(&acc_clone) {
                            if now.duration_since(*prev) < Duration::from_secs(10) {
                                return;
                            }
                        }
                        last.insert(acc_clone.clone(), now);
                    }
                    cb(acc_clone);
                });
                handles.insert(account_id, handle);
            }
        }));

        for (dir, targets) in dir_targets {
            let tx_dir = tx.clone();
            let targets_arc = Arc::new(targets);
            let watcher_res = notify::recommended_watcher(move |res: notify::Result<Event>| {
                if let Ok(event) = res {
                    for p in event.paths {
                        if let Some(fname) = p.file_name().map(|n| n.to_string_lossy().to_string()) {
                            for (target, acc_ids) in targets_arc.iter() {
                                if fname == *target || fname.contains(target) {
                                    for id in acc_ids {
                                        let _ = tx_dir.send(id.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            });

            if let Ok(mut watcher) = watcher_res {
                if watcher.watch(&dir, RecursiveMode::NonRecursive).is_ok() {
                    self.watchers.push(watcher);
                }
            }
        }

        println!(
            "[Watcher] Agent file watchers initialized for {} active accounts ({} dirs).",
            list.len(),
            self.watchers.len()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_watcher_starts_outside_tokio_runtime() {
        let mut w = AgentFileWatcher::new();
        w.start(Some(vec![]), |_| {});
        w.stop();
    }
}
