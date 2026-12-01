use serde_json::Value;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

pub const APP_DIR_NAME: &str = "AgentLimitsMonitor";

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

pub fn is_writable_dir(dir_path: &Path) -> bool {
    if !dir_path.is_dir() {
        return false;
    }
    let probe = dir_path.join(format!(".alm_write_probe_{}", std::process::id()));
    match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

pub fn get_executable_dir() -> PathBuf {
    if let Ok(appimage) = env::var("APPIMAGE") {
        let trimmed = appimage.trim();
        if !trimmed.is_empty() {
            if let Some(parent) = Path::new(trimmed).parent() {
                return parent.to_path_buf();
            }
        }
    }

    let exe = env::current_exe().unwrap_or_else(|_| PathBuf::from("."));
    let exe_dir = exe.parent().unwrap_or_else(|| Path::new(".")).to_path_buf();

    #[cfg(target_os = "macos")]
    {
        let s = exe_dir.to_string_lossy().to_lowercase();
        if s.ends_with("/contents/macos") || s.ends_with("\\contents\\macos") {
            if let Some(bundle_parent) = exe_dir.parent().and_then(|p| p.parent()).and_then(|p| p.parent()) {
                return bundle_parent.to_path_buf();
            }
        }
    }

    exe_dir
}

pub fn has_portable_marker_at_exe() -> bool {
    let exe_dir = get_executable_dir();
    let has_marker = exe_dir.join(".portable").exists() || exe_dir.join("data").exists();
    has_marker && is_writable_dir(&exe_dir)
}

pub fn is_portable_mode() -> bool {
    if let Ok(val) = env::var("AGENT_MONITOR_DATA_DIR") {
        if !val.trim().is_empty() {
            return true;
        }
    }
    if let Ok(val) = env::var("PORTABLE_EXECUTABLE_DIR") {
        if !val.trim().is_empty() {
            return true;
        }
    }
    has_portable_marker_at_exe()
}

pub fn get_data_dir() -> PathBuf {
    if let Ok(val) = env::var("AGENT_MONITOR_DATA_DIR") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(val) = env::var("PORTABLE_EXECUTABLE_DIR") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("data");
        }
    }
    if has_portable_marker_at_exe() {
        return get_executable_dir().join("data");
    }

    let home = home_dir();
    #[cfg(target_os = "windows")]
    {
        let app_data = env::var("APPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        return app_data.join(APP_DIR_NAME);
    }

    #[cfg(target_os = "macos")]
    {
        return home.join("Library").join("Application Support").join(APP_DIR_NAME);
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let xdg_config = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        xdg_config.join(APP_DIR_NAME)
    }
}

pub fn get_config_path() -> PathBuf {
    get_data_dir().join("config.json")
}

pub fn read_config(default_val: Value, custom_path: Option<&Path>) -> Value {
    let target = custom_path
        .map(PathBuf::from)
        .unwrap_or_else(get_config_path);
    if target.exists() {
        if let Ok(raw) = fs::read_to_string(&target) {
            if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
                return parsed;
            }
        }
    }
    default_val
}

pub fn write_config(cfg: &Value, custom_path: Option<&Path>) -> Result<(), String> {
    let target = custom_path
        .map(PathBuf::from)
        .unwrap_or_else(get_config_path);
    if let Some(dir) = target.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let payload = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    let tmp_path = PathBuf::from(format!("{}.tmp", target.display()));

    if fs::write(&tmp_path, &payload).is_ok() {
        if fs::rename(&tmp_path, &target).is_ok() {
            return Ok(());
        }
        let _ = fs::remove_file(&tmp_path);
    }

    fs::write(&target, &payload).map_err(|e| e.to_string())
}

pub fn get_antigravity_vscdb_path() -> PathBuf {
    let home = home_dir();
    #[cfg(target_os = "windows")]
    {
        let app_data = env::var("APPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        return app_data
            .join("Antigravity IDE")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb");
    }

    #[cfg(target_os = "macos")]
    {
        return home
            .join("Library")
            .join("Application Support")
            .join("Antigravity IDE")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb");
    }

    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        let xdg_config = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        xdg_config
            .join("Antigravity IDE")
            .join("User")
            .join("globalStorage")
            .join("state.vscdb")
    }
}

pub fn get_opencode_db_path() -> PathBuf {
    let home = home_dir();
    let xdg_data = env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local").join("share"));
    let primary = xdg_data.join("opencode").join("opencode.db-wal");

    #[cfg(target_os = "macos")]
    {
        if !primary.exists() {
            let mac_alt = home
                .join("Library")
                .join("Application Support")
                .join("opencode")
                .join("opencode.db-wal");
            if mac_alt.exists() {
                return mac_alt;
            }
        }
    }

    primary
}

pub fn get_agy_docker_shim_path(profile_name: &str) -> PathBuf {
    let bin_dir = home_dir().join(".agy-docker").join("bin");
    #[cfg(target_os = "windows")]
    let candidates = [
        format!("{profile_name}.cmd"),
        format!("{profile_name}.exe"),
        profile_name.to_string(),
    ];
    #[cfg(not(target_os = "windows"))]
    let candidates = [profile_name.to_string(), format!("{profile_name}.sh")];

    for name in &candidates {
        let full = bin_dir.join(name);
        if full.exists() {
            return full;
        }
    }
    bin_dir.join(&candidates[0])
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    static ENV_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn test_installed_and_portable_paths() {
        let _guard = ENV_LOCK.lock().unwrap();
        env::remove_var("AGENT_MONITOR_DATA_DIR");
        env::remove_var("PORTABLE_EXECUTABLE_DIR");

        let installed = get_config_path();
        assert!(installed.to_string_lossy().contains(APP_DIR_NAME));

        let tmp = env::temp_dir().join(format!("alm-rust-smoke-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        env::set_var("AGENT_MONITOR_DATA_DIR", &tmp);
        assert!(is_portable_mode());
        assert_eq!(get_config_path(), tmp.join("config.json"));

        write_config(&json!({"refreshInterval": 7, "testKey": "ok"}), None).unwrap();
        let loaded = read_config(json!({}), None);
        assert_eq!(loaded["refreshInterval"], 7);
        assert_eq!(loaded["testKey"], "ok");

        env::remove_var("AGENT_MONITOR_DATA_DIR");
        let _ = fs::remove_dir_all(&tmp);
    }
}
