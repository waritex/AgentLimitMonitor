use crate::autostart::{get_autostart_enabled, get_autostart_label, set_autostart_enabled};
use crate::collectors::collect_all_usage;
use crate::discovery::sync_discovered_config;
use crate::http_server::{broadcast_report, get_server_port};
use crate::paths::read_config;
use crate::window::{position_window_near_tray, show_window, toggle_window, WindowState};
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

const TRAY_GREEN: &[u8] = include_bytes!("../../assets/tray-green.png");
const TRAY_YELLOW: &[u8] = include_bytes!("../../assets/tray-yellow.png");
const TRAY_RED: &[u8] = include_bytes!("../../assets/tray-red.png");

fn load_tray_image(status: &str) -> Image<'static> {
    let bytes = match status {
        "exceeded" => TRAY_RED,
        "warning" => TRAY_YELLOW,
        _ => TRAY_GREEN,
    };
    Image::from_bytes(bytes).expect("valid embedded tray PNG")
}

pub fn build_tray_menu(app: &AppHandle, refresh_interval: i64) -> tauri::Result<Menu<tauri::Wry>> {
    let open_label = if cfg!(target_os = "linux") {
        "Toggle Limits Dashboard"
    } else {
        "Open Limits Dashboard"
    };

    let open_item = MenuItem::with_id(app, "open_dashboard", open_label, true, None::<&str>)?;
    let refresh_item = MenuItem::with_id(app, "refresh_all", "Refresh All Limits", true, None::<&str>)?;
    let detect_item = MenuItem::with_id(
        app,
        "auto_detect",
        "Auto-Detect Installed Agents",
        true,
        None::<&str>,
    )?;

    let intervals = [
        (1, "Every 1 minute"),
        (3, "Every 3 minutes"),
        (5, "Every 5 minutes"),
        (10, "Every 10 minutes"),
        (15, "Every 15 minutes"),
        (30, "Every 30 minutes"),
        (60, "Every 1 hour (60 min)"),
    ];
    let mut sub_items: Vec<CheckMenuItem<tauri::Wry>> = Vec::new();
    for (mins, lbl) in intervals {
        sub_items.push(CheckMenuItem::with_id(
            app,
            format!("interval_{mins}"),
            lbl,
            true,
            refresh_interval == mins,
            None::<&str>,
        )?);
    }
    let mut sub_refs: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = Vec::new();
    for item in &sub_items {
        sub_refs.push(item);
    }
    let custom_item;
    if ![1, 3, 5, 10, 15, 30, 60].contains(&refresh_interval) {
        custom_item = CheckMenuItem::with_id(
            app,
            "interval_custom",
            format!("Custom ({refresh_interval} min)"),
            true,
            true,
            None::<&str>,
        )?;
        sub_refs.push(&custom_item);
    }

    let sync_submenu = Submenu::with_items(
        app,
        format!("Auto-Sync: Every {refresh_interval}m"),
        true,
        &sub_refs,
    )?;

    let autostart_item = CheckMenuItem::with_id(
        app,
        "autostart_toggle",
        get_autostart_label(),
        true,
        get_autostart_enabled(),
        None::<&str>,
    )?;
    let reset_pos_item = MenuItem::with_id(app, "reset_pos", "Reset Window to Tray", true, None::<&str>)?;
    let open_browser_item = MenuItem::with_id(app, "open_browser", "Open in Browser", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;

    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;

    Menu::with_items(
        app,
        &[
            &open_item,
            &refresh_item,
            &detect_item,
            &sync_submenu,
            &sep1,
            &autostart_item,
            &reset_pos_item,
            &open_browser_item,
            &sep2,
            &quit_item,
        ],
    )
}

pub fn create_tray(app: &AppHandle, initial_interval: i64) -> tauri::Result<TrayIcon<tauri::Wry>> {
    let menu = build_tray_menu(app, initial_interval)?;
    let mut builder = TrayIconBuilder::with_id("main-tray")
        .icon(load_tray_image("healthy"))
        .tooltip("AI Agent Limits Monitor (Click to open)")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "linux"));

    builder = builder
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == "open_dashboard" {
                if cfg!(target_os = "linux") {
                    toggle_window(app);
                } else {
                    show_window(app);
                }
            } else if id == "refresh_all" {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let report = collect_all_usage(true).await;
                    broadcast_report(&report);
                    update_tray_status(&handle, &report);
                });
            } else if id == "auto_detect" {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = sync_discovered_config(None);
                    let report = collect_all_usage(false).await;
                    broadcast_report(&report);
                    update_tray_status(&handle, &report);
                    if let Some(w) = handle.get_webview_window("main") {
                        let _ = w.eval("window.location.reload()");
                    }
                });
            } else if let Some(rest) = id.strip_prefix("interval_") {
                if let Ok(mins) = rest.parse::<i64>() {
                    crate::update_config_interval_and_save(app, mins);
                }
            } else if id == "autostart_toggle" {
                let current = get_autostart_enabled();
                set_autostart_enabled(!current);
                let interval = crate::current_refresh_interval();
                if let Some(tray) = app.tray_by_id("main-tray") {
                    if let Ok(new_menu) = build_tray_menu(app, interval) {
                        let _ = tray.set_menu(Some(new_menu));
                    }
                }
            } else if id == "reset_pos" {
                let state = app.state::<WindowState>();
                *state.saved_position.lock().unwrap() = None;
                position_window_near_tray(app);
            } else if id == "open_browser" {
                let url = format!("http://127.0.0.1:{}", get_server_port());
                let _ = tauri_plugin_opener::open_url(url, None::<&str>);
            } else if id == "quit" {
                let state = app.state::<WindowState>();
                state.is_quitting.store(true, Ordering::SeqCst);
                app.exit(0);
            }
        })
        .on_tray_icon_event(|tray, event| {
            let app = tray.app_handle();
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                let state = app.state::<WindowState>();
                let pos = rect.position.to_physical::<i32>(1.0);
                let size = rect.size.to_physical::<u32>(1.0);
                *state.last_tray_rect.lock().unwrap() =
                    Some((pos.x, pos.y, size.width, size.height));
                if !cfg!(target_os = "linux") {
                    toggle_window(app);
                }
            } else if let TrayIconEvent::Click { rect, .. } = event {
                let state = app.state::<WindowState>();
                let pos = rect.position.to_physical::<i32>(1.0);
                let size = rect.size.to_physical::<u32>(1.0);
                *state.last_tray_rect.lock().unwrap() =
                    Some((pos.x, pos.y, size.width, size.height));
            }
        });

    builder.build(app)
}

pub fn update_tray_status(app: &AppHandle, report: &Value) {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };
    let status = report
        .get("overallStatus")
        .and_then(|v| v.as_str())
        .unwrap_or("healthy");
    let _ = tray.set_icon(Some(load_tray_image(status)));

    let mut lines = vec!["AI Agent Limits Monitor".to_string()];
    if let Some(agents) = report.get("agents").and_then(|v| v.as_array()) {
        for a in agents {
            let name = a
                .get("shortName")
                .or_else(|| a.get("displayName"))
                .and_then(|v| v.as_str())
                .unwrap_or("Agent");
            let left = a
                .get("primaryWindow")
                .and_then(|w| w.get("remainingPercent"))
                .and_then(|v| v.as_i64())
                .unwrap_or_else(|| {
                    100 - a
                        .get("primaryWindow")
                        .and_then(|w| w.get("usedPercent"))
                        .and_then(|v| v.as_i64())
                        .unwrap_or(0)
                });
            lines.push(format!("{name}: {left}% left"));
        }
    }

    let mut tooltip = lines.join(" | ");
    if cfg!(target_os = "windows") && tooltip.chars().count() > 127 {
        tooltip = format!("{}...", tooltip.chars().take(124).collect::<String>());
    }
    let _ = tray.set_tooltip(Some(&tooltip));
}

pub fn refresh_tray_menu_interval(app: &AppHandle, interval: i64) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        if let Ok(menu) = build_tray_menu(app, interval) {
            let _ = tray.set_menu(Some(menu));
        }
    }
    let cfg = read_config(json!({}), None);
    let _ = app.emit("config-updated", cfg);
}
