use regex_lite::Regex;
#[cfg(not(target_os = "windows"))]
use std::collections::HashSet;
use std::env;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Once, OnceLock};
use std::time::Duration;
use tokio::process::Command;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

static PATH_HYDRATE_ONCE: Once = Once::new();

pub fn hydrate_gui_path() {
    PATH_HYDRATE_ONCE.call_once(|| {
        #[cfg(not(target_os = "windows"))]
        {
            use std::process::Command as StdCommand;
            let home = crate::paths::home_dir();
            let fallback_dirs = [
                "/opt/homebrew/bin".to_string(),
                "/opt/homebrew/sbin".to_string(),
                "/usr/local/bin".to_string(),
                "/usr/bin".to_string(),
                "/bin".to_string(),
                home.join(".local").join("bin").to_string_lossy().to_string(),
                home.join(".npm-global").join("bin").to_string_lossy().to_string(),
                home.join(".cargo").join("bin").to_string_lossy().to_string(),
                home.join(".volta").join("bin").to_string_lossy().to_string(),
                home.join(".asdf").join("shims").to_string_lossy().to_string(),
                home.join(".local").join("share").join("mise").join("shims").to_string_lossy().to_string(),
            ];

            let mut shell_entries: Vec<String> = Vec::new();
            let shell = env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
            if let Ok(mut child) = StdCommand::new(&shell)
                .args(["-ilc", "printf \"__ALM_PATH__%s__ALM_PATH__\" \"$PATH\""])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                let start = std::time::Instant::now();
                loop {
                    if let Ok(Some(_)) = child.try_wait() {
                        if let Ok(output) = child.wait_with_output() {
                            let s = String::from_utf8_lossy(&output.stdout);
                            if let Some(a) = s.find("__ALM_PATH__") {
                                let rest = &s[a + "__ALM_PATH__".len()..];
                                if let Some(b) = rest.find("__ALM_PATH__") {
                                    shell_entries = rest[..b]
                                        .split(':')
                                        .filter(|p| !p.is_empty())
                                        .map(|p| p.to_string())
                                        .collect();
                                }
                            }
                        }
                        break;
                    }
                    if start.elapsed() >= Duration::from_millis(2000) {
                        let _ = child.kill();
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(25));
                }
            }

            let existing = env::var("PATH").unwrap_or_default();
            let existing_entries: Vec<String> = existing
                .split(':')
                .filter(|p| !p.is_empty())
                .map(|p| p.to_string())
                .collect();

            let mut merged: Vec<String> = Vec::new();
            let mut seen: HashSet<String> = HashSet::new();
            for dir in shell_entries
                .into_iter()
                .chain(existing_entries)
                .chain(fallback_dirs)
            {
                if !dir.is_empty() && seen.insert(dir.clone()) {
                    merged.push(dir);
                }
            }
            env::set_var("PATH", merged.join(":"));
        }
    });
}

pub fn is_file_safe(path: &Path) -> bool {
    path.is_file()
}

pub fn find_binary(name: &str, extra_candidates: &[PathBuf]) -> Option<PathBuf> {
    for candidate in extra_candidates {
        if is_file_safe(candidate) {
            return Some(candidate.clone());
        }
    }

    #[cfg(target_os = "windows")]
    let locator = "where.exe";
    #[cfg(not(target_os = "windows"))]
    let locator = "which";

    let mut cmd = std::process::Command::new(locator);
    cmd.arg(name)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if let Ok(output) = cmd.output() {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let lines: Vec<PathBuf> = stdout
                .lines()
                .map(|s| PathBuf::from(s.trim()))
                .filter(|p| !p.as_os_str().is_empty() && is_file_safe(p))
                .collect();

            if !lines.is_empty() {
                #[cfg(target_os = "windows")]
                {
                    if let Some(pref) = lines.iter().find(|p| {
                        let low = p.to_string_lossy().to_lowercase();
                        low.ends_with(".exe") || low.ends_with(".cmd") || low.ends_with(".bat")
                    }) {
                        return Some(pref.clone());
                    }
                }
                return Some(lines[0].clone());
            }
        }
    }

    None
}

pub async fn exec_file_async(
    bin: &str,
    args: &[&str],
    timeout_ms: u64,
) -> Result<(String, String), String> {
    let mut target_bin = bin.to_string();
    let mut target_args: Vec<String> = args.iter().map(|s| s.to_string()).collect();

    #[cfg(target_os = "windows")]
    {
        let has_sep = target_bin.contains('\\') || target_bin.contains('/');
        let low = target_bin.to_lowercase();
        let has_win_ext = low.ends_with(".exe")
            || low.ends_with(".cmd")
            || low.ends_with(".bat")
            || low.ends_with(".com");

        if !has_sep && !has_win_ext {
            if let Some(resolved) = find_binary(&target_bin, &[]) {
                target_bin = resolved.to_string_lossy().to_string();
            }
        } else if has_sep && !has_win_ext {
            for ext in [".cmd", ".exe", ".bat"] {
                let candidate = PathBuf::from(format!("{target_bin}{ext}"));
                if is_file_safe(&candidate) {
                    target_bin = candidate.to_string_lossy().to_string();
                    break;
                }
            }
        }

        let low_final = target_bin.to_lowercase();
        if low_final.ends_with(".cmd") || low_final.ends_with(".bat") {
            let mut cmd_args = vec![
                "/d".to_string(),
                "/s".to_string(),
                "/c".to_string(),
                target_bin,
            ];
            cmd_args.extend(target_args);
            target_args = cmd_args;
            target_bin = env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string());
        }
    }

    let mut cmd = Command::new(&target_bin);
    cmd.args(&target_args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(target_os = "windows")]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let fut = cmd.output();
    let output = tokio::time::timeout(Duration::from_millis(timeout_ms), fut)
        .await
        .map_err(|_| format!("Command timed out after {}ms: {}", timeout_ms, bin))?
        .map_err(|e| format!("Failed to execute {}: {}", bin, e))?;

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).to_string();

    if !output.status.success() {
        let code = output.status.code().unwrap_or(-1);
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            format!("Command failed with exit code {code}")
        };
        return Err(detail);
    }

    Ok((stdout, stderr))
}

pub fn is_valid_profile_name(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"^[a-zA-Z0-9._-]+$").unwrap());
    re.is_match(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn test_profile_name_validation() {
        assert!(is_valid_profile_name("agy2"));
        assert!(is_valid_profile_name("work_profile-1.0"));
        assert!(!is_valid_profile_name("bad; calc"));
        assert!(!is_valid_profile_name(""));
        assert!(!is_valid_profile_name("a/b"));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn test_windows_extensionless_shim_upgrade() {
        let tmp = env::temp_dir().join(format!("alm-shim-rust-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let bare = tmp.join("fake-cli");
        fs::write(&bare, "#!/bin/sh\necho posix\n").unwrap();
        fs::write(tmp.join("fake-cli.cmd"), "@echo off\r\necho win-cmd-ok\r\n").unwrap();

        let (stdout, _) = exec_file_async(&bare.to_string_lossy(), &[], 5000)
            .await
            .unwrap();
        assert!(stdout.contains("win-cmd-ok"), "Unexpected stdout: {stdout}");

        let _ = fs::remove_dir_all(&tmp);
    }
}
