pub mod agy_sqlite;
pub mod autostart;
pub mod collectors;
pub mod discovery;
pub mod http_server;
pub mod paths;
pub mod platform;
pub mod tray;
pub mod watcher;
pub mod window;

use collectors::{collect_all_usage, collect_single_usage, get_active_accounts};
use discovery::{discover_agents, sync_discovered_config};
use http_server::{broadcast_report, start_server};
use paths::{is_portable_mode, read_config, write_config};
use platform::hydrate_gui_path;
use serde_json::{json, Map, Value};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tray::{create_tray, refresh_tray_menu_interval, update_tray_status};
use watcher::AgentFileWatcher;
use window::{
    apply_pin_mode, attach_window_events, position_window_near_tray, show_window, toggle_window,
    WindowState, WINDOW_HEIGHT, WINDOW_WIDTH,
};

static REFRESH_INTERVAL_MINS: AtomicI64 = AtomicI64::new(3);

pub fn current_refresh_interval() -> i64 {
    REFRESH_INTERVAL_MINS.load(Ordering::SeqCst)
}

fn auto_refresh_task() -> &'static Mutex<Option<tauri::async_runtime::JoinHandle<()>>> {
    static TASK: OnceLock<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>> = OnceLock::new();
    TASK.get_or_init(|| Mutex::new(None))
}

pub fn setup_auto_refresh(app: Option<AppHandle>, interval_minutes: i64) {
    let mins = interval_minutes.max(1);
    REFRESH_INTERVAL_MINS.store(mins, Ordering::SeqCst);

    if let Some(old) = auto_refresh_task().lock().unwrap().take() {
        old.abort();
    }

    let handle = tauri::async_runtime::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs((mins as u64) * 60));
        ticker.tick().await; // skip immediate first tick
        loop {
            ticker.tick().await;
            let report = collect_all_usage(false).await;
            broadcast_report(&report);
            if let Some(ref a) = app {
                update_tray_status(a, &report);
            }
        }
    });

    *auto_refresh_task().lock().unwrap() = Some(handle);
}

pub fn update_config_interval_and_save(app: &AppHandle, new_minutes: i64) {
    let mins = new_minutes.max(1);
    setup_auto_refresh(Some(app.clone()), mins);
    let mut cfg = read_config(json!({}), None);
    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("refreshInterval".to_string(), json!(mins));
    }
    let _ = write_config(&cfg, None);
    refresh_tray_menu_interval(app, mins);
}

#[tauri::command]
fn window_minimize(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[tauri::command]
fn set_pin_mode(app: AppHandle, mode: String) {
    apply_pin_mode(&app, &mode);
}

#[tauri::command]
async fn refresh_now(app: AppHandle) -> Result<(), String> {
    let report = collect_all_usage(true).await;
    broadcast_report(&report);
    update_tray_status(&app, &report);
    Ok(())
}

#[tauri::command]
fn discover_agents_cmd() -> Map<String, Value> {
    discover_agents()
}

#[tauri::command]
fn sync_discovery_cmd() -> Value {
    let (discovered, config) = sync_discovered_config(None);
    json!({ "discovered": discovered, "config": config })
}

#[tauri::command]
fn get_app_info(app: AppHandle) -> Value {
    let platform = if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    };
    json!({
        "platform": platform,
        "version": app.package_info().version.to_string(),
        "isPortable": is_portable_mode()
    })
}

#[tauri::command]
fn set_refresh_interval(app: AppHandle, minutes: i64) {
    setup_auto_refresh(Some(app.clone()), minutes);
    refresh_tray_menu_interval(&app, minutes.max(1));
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    if url.starts_with("http://") || url.starts_with("https://") {
        tauri_plugin_opener::open_url(url, None::<&str>).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn start_dragging(app: AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.start_dragging();
    }
}

pub fn run_headless() {
    hydrate_gui_path();
    tauri::async_runtime::block_on(async {
        let (_, cfg) = sync_discovered_config(None);
        let watcher_arc = Arc::new(Mutex::new(AgentFileWatcher::new()));
        let w_cb = watcher_arc.clone();

        let _port = start_server(
            None,
            None,
            Some(Arc::new(move |new_cfg: Value| {
                if let Some(mins) = new_cfg.get("refreshInterval").and_then(|v| v.as_i64()) {
                    REFRESH_INTERVAL_MINS.store(mins.max(1), Ordering::SeqCst);
                }
                let active = get_active_accounts(Some(&new_cfg));
                if let Ok(mut w) = w_cb.lock() {
                    w.start(Some(active), |acc_id| {
                        tauri::async_runtime::spawn(async move {
                            if let Some(r) = collect_single_usage(&acc_id, false).await {
                                broadcast_report(&r);
                            }
                        });
                    });
                }
            })),
        )
        .await
        .expect("http server");

        let initial = collect_all_usage(false).await;
        broadcast_report(&initial);

        let mins = cfg
            .get("refreshInterval")
            .and_then(|v| v.as_i64())
            .unwrap_or(3)
            .max(1);
        REFRESH_INTERVAL_MINS.store(mins, Ordering::SeqCst);

        if let Ok(mut w) = watcher_arc.lock() {
            w.start(None, |acc_id| {
                tauri::async_runtime::spawn(async move {
                    if let Some(r) = collect_single_usage(&acc_id, false).await {
                        broadcast_report(&r);
                    }
                });
            });
        }

        tauri::async_runtime::spawn(async {
            loop {
                let secs = (REFRESH_INTERVAL_MINS.load(Ordering::SeqCst).max(1) as u64) * 60;
                tokio::time::sleep(Duration::from_secs(secs)).await;
                let report = collect_all_usage(false).await;
                broadcast_report(&report);
            }
        });

        let _ = tokio::signal::ctrl_c().await;
    });
}

pub fn run() {
    hydrate_gui_path();

    let builder = tauri::Builder::default()
        .manage(WindowState::default())
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == ShortcutState::Pressed {
                        toggle_window(app);
                    }
                })
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            window_minimize,
            set_pin_mode,
            refresh_now,
            discover_agents_cmd,
            sync_discovery_cmd,
            get_app_info,
            set_refresh_interval,
            open_external,
            start_dragging
        ])
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let (_, startup_cfg) = sync_discovered_config(None);
            let initial_interval = startup_cfg
                .get("refreshInterval")
                .and_then(|v| v.as_i64())
                .unwrap_or(3)
                .max(1);

            let watcher_arc = Arc::new(Mutex::new(AgentFileWatcher::new()));
            let app_for_rep = app.handle().clone();
            let app_for_cfg = app.handle().clone();
            let watcher_for_cfg = watcher_arc.clone();

            let port = tauri::async_runtime::block_on(async move {
                start_server(
                    None,
                    Some(Arc::new(move |report: Value| {
                        update_tray_status(&app_for_rep, &report);
                    })),
                    Some(Arc::new(move |new_cfg: Value| {
                        if let Some(mins) = new_cfg.get("refreshInterval").and_then(|v| v.as_i64()) {
                            setup_auto_refresh(Some(app_for_cfg.clone()), mins);
                        }
                        let active = get_active_accounts(Some(&new_cfg));
                        let app_w = app_for_cfg.clone();
                        if let Ok(mut w) = watcher_for_cfg.lock() {
                            w.start(Some(active), move |acc_id| {
                                let app_inner = app_w.clone();
                                tauri::async_runtime::spawn(async move {
                                    if let Some(r) = collect_single_usage(&acc_id, false).await {
                                        broadcast_report(&r);
                                        update_tray_status(&app_inner, &r);
                                    }
                                });
                            });
                        }
                    })),
                )
                .await
            })
            .expect("Failed to start localhost server");

            let _tray = create_tray(app.handle(), initial_interval)?;

            let url = WebviewUrl::External(
                format!("http://127.0.0.1:{port}")
                    .parse()
                    .expect("valid localhost URL"),
            );
            let win = WebviewWindowBuilder::new(app, "main", url)
                .title("Agent Limits Monitor")
                .inner_size(WINDOW_WIDTH, WINDOW_HEIGHT)
                .min_inner_size(320.0, 90.0)
                .visible(false)
                .decorations(false)
                .transparent(true)
                .resizable(true)
                .skip_taskbar(true)
                .always_on_top(false)
                .build()?;

            attach_window_events(&win, app.handle().clone());

            if let Some(pin_mode) = startup_cfg.get("pinMode").and_then(|v| v.as_str()) {
                if pin_mode == "pinned-full" || pin_mode == "mini-widget" {
                    apply_pin_mode(app.handle(), pin_mode);
                    position_window_near_tray(app.handle());
                    let _ = win.show();
                }
            }

            if let Err(e) = app.global_shortcut().register("CommandOrControl+Alt+U") {
                eprintln!("[Hotkey] Could not register CommandOrControl+Alt+U: {e}");
            }

            let app_init = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let initial_report = collect_all_usage(false).await;
                broadcast_report(&initial_report);
                update_tray_status(&app_init, &initial_report);
            });

            setup_auto_refresh(Some(app.handle().clone()), initial_interval);

            let app_w = app.handle().clone();
            if let Ok(mut w) = watcher_arc.lock() {
                w.start(None, move |acc_id| {
                    let app_inner = app_w.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Some(r) = collect_single_usage(&acc_id, false).await {
                            broadcast_report(&r);
                            update_tray_status(&app_inner, &r);
                        }
                    });
                });
            }

            // Keep watcher_arc alive for the lifetime of the app
            app.manage(watcher_arc);

            Ok(())
        });

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
