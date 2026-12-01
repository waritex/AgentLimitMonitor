use std::sync::Mutex;
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, WebviewWindow};

pub const WINDOW_WIDTH: f64 = 440.0;
pub const WINDOW_HEIGHT: f64 = 630.0;
pub const WIDGET_WIDTH: f64 = 460.0;
pub const WIDGET_HEIGHT: f64 = 150.0;

pub struct WindowState {
    pub current_pin_mode: Mutex<String>,
    pub saved_position: Mutex<Option<(i32, i32)>>,
    pub last_tray_rect: Mutex<Option<(i32, i32, u32, u32)>>,
    pub is_quitting: std::sync::atomic::AtomicBool,
}

impl Default for WindowState {
    fn default() -> Self {
        Self {
            current_pin_mode: Mutex::new("normal".to_string()),
            saved_position: Mutex::new(None),
            last_tray_rect: Mutex::new(None),
            is_quitting: std::sync::atomic::AtomicBool::new(false),
        }
    }
}

pub fn position_window_near_tray(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let state = app.state::<WindowState>();
    let tray_rect = *state.last_tray_rect.lock().unwrap();

    let scale = win.scale_factor().unwrap_or(1.0);
    let win_size = win
        .outer_size()
        .map(|s| (s.width as f64 / scale, s.height as f64 / scale))
        .unwrap_or((WINDOW_WIDTH, WINDOW_HEIGHT));

    let monitor = if let Some((tx, ty, _, _)) = tray_rect {
        app.monitor_from_point(tx as f64, ty as f64)
            .ok()
            .flatten()
            .or_else(|| win.primary_monitor().ok().flatten())
    } else {
        win.primary_monitor().ok().flatten()
    };

    let (wa_x, wa_y, wa_w, wa_h) = if let Some(m) = monitor {
        let wa = m.work_area();
        let ms = m.scale_factor();
        (
            wa.position.x as f64 / ms,
            wa.position.y as f64 / ms,
            wa.size.width as f64 / ms,
            wa.size.height as f64 / ms,
        )
    } else {
        (0.0, 0.0, 1920.0, 1080.0)
    };

    let (mut x, mut y) = match tray_rect {
        Some((tx, ty, tw, th)) if tw > 0 || th > 0 => {
            let ltx = tx as f64 / scale;
            let lty = ty as f64 / scale;
            let ltw = tw as f64 / scale;
            let lth = th as f64 / scale;
            let cx = ltx + (ltw / 2.0) - (win_size.0 / 2.0);
            let is_top_bar = lty < (wa_y + wa_h / 2.0);
            let cy = if is_top_bar {
                lty + lth + 6.0
            } else {
                lty - win_size.1 - 6.0
            };
            (cx, cy)
        }
        _ => (wa_x + wa_w - win_size.0 - 15.0, wa_y + 15.0),
    };

    x = x.clamp(wa_x + 10.0, (wa_x + wa_w - win_size.0 - 10.0).max(wa_x + 10.0));
    y = y.clamp(wa_y + 10.0, (wa_y + wa_h - win_size.1 - 10.0).max(wa_y + 10.0));

    let phys_x = (x * scale).round() as i32;
    let phys_y = (y * scale).round() as i32;
    *state.saved_position.lock().unwrap() = Some((phys_x, phys_y));
    let _ = win.set_position(LogicalPosition::new(x, y));
}

pub fn toggle_window(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let state = app.state::<WindowState>();
    let visible = win.is_visible().unwrap_or(false);

    if visible {
        let mode = state.current_pin_mode.lock().unwrap().clone();
        if mode == "normal" || win.is_focused().unwrap_or(false) {
            let _ = win.hide();
        } else {
            let _ = win.set_focus();
        }
    } else {
        if state.saved_position.lock().unwrap().is_none() {
            position_window_near_tray(app);
        }
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn show_window(app: &AppHandle) {
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let state = app.state::<WindowState>();
    if state.saved_position.lock().unwrap().is_none() {
        position_window_near_tray(app);
    }
    let _ = win.show();
    let _ = win.set_focus();
}

pub fn apply_pin_mode(app: &AppHandle, mode: &str) {
    let state = app.state::<WindowState>();
    *state.current_pin_mode.lock().unwrap() = mode.to_string();

    let Some(win) = app.get_webview_window("main") else {
        return;
    };

    let scale = win.scale_factor().unwrap_or(1.0);
    let pos = win
        .outer_position()
        .unwrap_or(PhysicalPosition::new(100, 100));
    let cur_x = pos.x as f64 / scale;
    let cur_y = pos.y as f64 / scale;

    let (wa_y, wa_h) = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
        .map(|m| {
            let wa = m.work_area();
            let ms = m.scale_factor();
            (wa.position.y as f64 / ms, wa.size.height as f64 / ms)
        })
        .unwrap_or((0.0, 1080.0));

    if mode == "mini-widget" {
        let _ = win.set_always_on_top(true);
        let _ = win.set_skip_taskbar(false);
        #[cfg(target_os = "macos")]
        let _ = win.set_visible_on_all_workspaces(true);
        let _ = win.set_size(LogicalSize::new(WIDGET_WIDTH, WIDGET_HEIGHT));
    } else if mode == "pinned-full" {
        let _ = win.set_always_on_top(true);
        let _ = win.set_skip_taskbar(false);
        #[cfg(target_os = "macos")]
        let _ = win.set_visible_on_all_workspaces(true);
        let target_y = if cur_y + WINDOW_HEIGHT > wa_y + wa_h {
            (wa_y + wa_h - WINDOW_HEIGHT - 10.0).max(wa_y + 10.0)
        } else {
            cur_y
        };
        let _ = win.set_position(LogicalPosition::new(cur_x, target_y));
        let _ = win.set_size(LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT));
    } else {
        let _ = win.set_always_on_top(false);
        let _ = win.set_skip_taskbar(true);
        #[cfg(target_os = "macos")]
        let _ = win.set_visible_on_all_workspaces(false);
        let target_y = if cur_y + WINDOW_HEIGHT > wa_y + wa_h {
            (wa_y + wa_h - WINDOW_HEIGHT - 10.0).max(wa_y + 10.0)
        } else {
            cur_y
        };
        let _ = win.set_position(LogicalPosition::new(cur_x, target_y));
        let _ = win.set_size(LogicalSize::new(WINDOW_WIDTH, WINDOW_HEIGHT));
    }
}

pub fn attach_window_events(win: &WebviewWindow, app: AppHandle) {
    win.on_window_event(move |event| {
        let state = app.state::<WindowState>();
        match event {
            tauri::WindowEvent::Moved(pos) => {
                *state.saved_position.lock().unwrap() = Some((pos.x, pos.y));
            }
            tauri::WindowEvent::Focused(false) => {
                let mode = state.current_pin_mode.lock().unwrap().clone();
                if mode == "normal" {
                    if let Some(w) = app.get_webview_window("main") {
                        if w.is_visible().unwrap_or(false) {
                            let _ = w.hide();
                        }
                    }
                }
            }
            tauri::WindowEvent::CloseRequested { api, .. } => {
                if !state.is_quitting.load(std::sync::atomic::Ordering::SeqCst) {
                    api.prevent_close();
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.hide();
                    }
                }
            }
            _ => {}
        }
    });
}
