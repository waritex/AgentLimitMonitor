use std::env;
#[cfg(not(target_os = "windows"))]
use std::fs;
use std::path::PathBuf;

pub fn get_autostart_label() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        "Start with Windows"
    }
    #[cfg(not(target_os = "windows"))]
    {
        "Start at Login"
    }
}

#[cfg(target_os = "linux")]
pub fn get_linux_desktop_file_path() -> PathBuf {
    let xdg = env::var("XDG_CONFIG_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| crate::paths::home_dir().join(".config"));
    xdg.join("autostart").join("agent-limits-monitor.desktop")
}

#[cfg(target_os = "macos")]
fn get_macos_plist_path() -> PathBuf {
    crate::paths::home_dir()
        .join("Library")
        .join("LaunchAgents")
        .join("com.waritex.agentlimitsmonitor.plist")
}

#[cfg(target_os = "windows")]
const WIN_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const WIN_VALUE_NAME: &str = "Agent Limits Monitor";

pub fn get_autostart_enabled() -> bool {
    #[cfg(target_os = "linux")]
    {
        get_linux_desktop_file_path().exists()
    }

    #[cfg(target_os = "macos")]
    {
        get_macos_plist_path().exists()
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        let out = Command::new("reg.exe")
            .args(["query", WIN_RUN_KEY, "/v", WIN_VALUE_NAME])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x08000000)
            .status();
        matches!(out, Ok(s) if s.success())
    }
}

pub fn set_autostart_enabled(enabled: bool) {
    #[cfg(target_os = "linux")]
    {
        let desktop_path = get_linux_desktop_file_path();
        if enabled {
            if let Some(parent) = desktop_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let exec_target = env::var("APPIMAGE")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    env::current_exe()
                        .unwrap_or_else(|_| PathBuf::from("agent-limits-monitor"))
                        .to_string_lossy()
                        .to_string()
                });
            let quoted = if exec_target.contains(' ') {
                format!("\"{exec_target}\"")
            } else {
                exec_target
            };
            let content = format!(
                "[Desktop Entry]\nType=Application\nVersion=1.0\nName=Agent Limits Monitor\nComment=System Tray & Widget Monitor for AI Agent Quotas\nExec={quoted}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n"
            );
            let _ = fs::write(&desktop_path, content);
        } else if desktop_path.exists() {
            let _ = fs::remove_file(&desktop_path);
        }
    }

    #[cfg(target_os = "macos")]
    {
        let plist_path = get_macos_plist_path();
        if enabled {
            if let Some(parent) = plist_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let exe = env::current_exe()
                .unwrap_or_else(|_| PathBuf::from("/Applications/Agent Limits Monitor.app/Contents/MacOS/agent-limits-monitor"))
                .to_string_lossy()
                .to_string();
            let content = format!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>com.waritex.agentlimitsmonitor</string>\n  <key>ProgramArguments</key><array><string>{exe}</string></array>\n  <key>RunAtLoad</key><true/>\n</dict>\n</plist>\n"
            );
            let _ = fs::write(&plist_path, content);
        } else if plist_path.exists() {
            let _ = fs::remove_file(&plist_path);
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        use std::process::{Command, Stdio};
        if enabled {
            let exe_target = env::var("PORTABLE_EXECUTABLE_FILE")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    env::current_exe()
                        .unwrap_or_else(|_| PathBuf::from("agent-limits-monitor.exe"))
                        .to_string_lossy()
                        .to_string()
                });
            let quoted = format!("\"{exe_target}\"");
            let _ = Command::new("reg.exe")
                .args([
                    "add",
                    WIN_RUN_KEY,
                    "/v",
                    WIN_VALUE_NAME,
                    "/t",
                    "REG_SZ",
                    "/d",
                    &quoted,
                    "/f",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x08000000)
                .status();
        } else {
            let _ = Command::new("reg.exe")
                .args(["delete", WIN_RUN_KEY, "/v", WIN_VALUE_NAME, "/f"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(0x08000000)
                .status();
        }
    }
}
