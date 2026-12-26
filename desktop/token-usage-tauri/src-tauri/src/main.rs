#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]
mod antigravity;
mod applog;
mod codex;
mod collector;
mod credentials;
mod cursor_csv;
mod local_adapters;
mod model;
#[cfg(target_os = "macos")]
mod resume;
mod source_catalog;
mod store;
mod updater;
#[cfg(test)]
mod updater_tests;
mod workbuddy;
use serde_json::{json, Value};
use std::sync::Arc;
use tauri::{
    window::Color, Emitter, LogicalSize, Manager, PhysicalPosition, Theme, WebviewUrl,
    WebviewWindowBuilder,
};
use tauri_plugin_autostart::ManagerExt;

const TRAY_PATH: &str = if cfg!(target_os = "macos") {
    "/renderer/tray-mac.html"
} else {
    "/renderer/tray.html"
};

fn native_theme(mode: &str) -> Option<Theme> {
    match mode {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    }
}
fn window_background(mode: &str, tray: bool) -> Option<Color> {
    // The Mac tray's renderer paints the rounded panel over a transparent window.
    if tray && cfg!(target_os = "macos") {
        return None;
    }
    match mode {
        "dark" if tray => Some(Color(20, 28, 25, 255)),
        "dark" => Some(Color(13, 18, 16, 255)),
        "light" if tray => Some(Color(247, 249, 246, 255)),
        "light" => Some(Color(245, 247, 246, 255)),
        _ => None,
    }
}
fn apply_window_background(app: &tauri::AppHandle, effective_mode: &str) {
    for (label, is_tray) in [("main", false), ("tray", true)] {
        if let (Some(window), Some(color)) = (
            app.get_webview_window(label),
            window_background(effective_mode, is_tray),
        ) {
            let _ = window.set_background_color(Some(color));
        }
    }
}
fn apply_window_theme(app: &tauri::AppHandle, mode: &str) {
    for label in ["main", "tray"] {
        if let Some(window) = app.get_webview_window(label) {
            let _ = window.set_theme(native_theme(mode));
        }
    }
    let effective_mode = if mode == "system" {
        match app.get_webview_window("main").and_then(|w| w.theme().ok()) {
            Some(Theme::Dark) => "dark",
            _ => "light",
        }
    } else {
        mode
    };
    apply_window_background(app, effective_mode);
}

fn verify(window: &tauri::WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "Invalid renderer")?;
    let path = match window.label() {
        "main" => "/renderer/index.html",
        "tray" => TRAY_PATH,
        _ => return Err("Invalid renderer".into()),
    };
    if !local_url(&url, path) {
        return Err("Invalid renderer".into());
    }
    Ok(())
}
fn local_url(url: &tauri::Url, path: &str) -> bool {
    (url.scheme() == "tauri" && url.host_str() == Some("localhost")
        || url.scheme() == "http" && url.host_str() == Some("tauri.localhost"))
        && url.path() == path
}
fn show(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}
fn handle_tray_event(icon: &tauri::tray::TrayIcon, event: tauri::tray::TrayIconEvent) {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
    let TrayIconEvent::Click {
        button,
        button_state: MouseButtonState::Up,
        rect,
        ..
    } = event
    else {
        return;
    };
    if button != MouseButton::Left && !(cfg!(target_os = "macos") && button == MouseButton::Right) {
        return;
    }
    let Some(w) = icon.app_handle().get_webview_window("tray") else {
        return;
    };
    if w.is_visible().unwrap_or(false) {
        let _ = w.hide();
        return;
    }

    // The hidden window may still be on a different display from the menu bar.
    let scale = w.scale_factor().unwrap_or(1.0);
    let pos = rect.position.to_physical::<f64>(scale);
    let size = rect.size.to_physical::<f64>(scale);
    let center = pos.x + size.width / 2.0;
    #[cfg(target_os = "macos")]
    let monitor = w
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .find(|m| {
            let origin = m.position();
            let size = m.size();
            (origin.x..origin.x + size.width as i32).contains(&(center as i32))
                && (origin.y..origin.y + size.height as i32).contains(&(pos.y as i32))
        })
        .or_else(|| w.current_monitor().ok().flatten());
    #[cfg(not(target_os = "macos"))]
    let monitor = w.current_monitor().ok().flatten();
    let target_scale = monitor.as_ref().map_or(scale, |m| m.scale_factor());
    let mut x = center - 190.0 * target_scale;
    let mut y = pos.y + size.height + 6.0 * target_scale;
    if let Some(m) = monitor {
        #[cfg(target_os = "macos")]
        let (origin, screen) = (&m.work_area().position, &m.work_area().size);
        #[cfg(not(target_os = "macos"))]
        let (origin, screen) = (m.position(), m.size());
        let left = origin.x as f64;
        let top = origin.y as f64;
        let height = w.outer_size().map_or(520.0, |s| s.height as f64 / scale);
        x = x
            .min(left + screen.width as f64 - 380.0 * target_scale)
            .max(left);
        y = y
            .min(top + screen.height as f64 - height * target_scale)
            .max(top);
    }
    #[cfg(target_os = "macos")]
    let _ = w.set_position(tauri::LogicalPosition::new(
        x / target_scale,
        y / target_scale,
    ));
    #[cfg(not(target_os = "macos"))]
    let _ = w.set_position(PhysicalPosition::new(x as i32, y as i32));
    let _ = w.show();
    let _ = w.set_focus();
}

// Linux tray icons do not emit click events, so the quick panel opens from the tray menu
// and is centered because the platform does not report the icon rectangle.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn show_tray(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("tray") {
        let monitor = w
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| w.primary_monitor().ok().flatten());
        if let Some(monitor) = monitor {
            let scale = w.scale_factor().unwrap_or(1.0);
            let origin = monitor.position();
            let screen = monitor.size();
            let size = w.outer_size().unwrap_or_else(|_| {
                tauri::PhysicalSize::new((380.0 * scale) as u32, (520.0 * scale) as u32)
            });
            let x = origin.x + (screen.width as i32 - size.width as i32) / 2;
            let y = origin.y + (screen.height as i32 - size.height as i32) / 2;
            let _ = w.set_position(PhysicalPosition::new(x, y));
        }
        let _ = w.show();
        let _ = w.set_focus();
    }
}
#[tauri::command]
fn usage_state(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    store: tauri::State<'_, Arc<store::Store>>,
) -> Result<Value, String> {
    verify(&window)?;
    Ok(store.state(&app))
}
#[tauri::command]
async fn usage_action(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    store: tauri::State<'_, Arc<store::Store>>,
    action: String,
    value: Value,
) -> Result<Value, String> {
    verify(&window)?;
    if action == "tray-hide" && window.label() == "tray" {
        window.hide().map_err(|_| "无法收起速览。")?;
        return Ok(json!({"ok":true}));
    }
    if action == "tray-height" {
        if window.label() != "tray" {
            return Err("Invalid renderer".into());
        }
        let height = value
            .as_u64()
            .filter(|v| (200..=800).contains(v))
            .ok_or("无效面板尺寸。")?;
        window
            .set_size(LogicalSize::new(380.0, height as f64))
            .map_err(|_| "无法调整面板。")?;
        return Ok(json!({"ok":true}));
    }
    if action == "open" {
        let view = value
            .as_str()
            .filter(|v| ["overview", "tools", "report", "sources", "leaderboard", "settings"].contains(v))
            .ok_or("无效页面。")?;
        if let Some(w) = app.get_webview_window("tray") {
            let _ = w.hide();
        }
        show(&app);
        app.emit_to("main", "usage-navigate", view)
            .map_err(|_| "无法切换页面。")?;
        return Ok(json!({"ok":true}));
    }
    if action == "leaderboard" {
        return store.leaderboard(value).await;
    }
    if action == "theme" {
        if let Err(message) = store.set_theme(value) {
            return Ok(json!({"ok":false,"message":message}));
        }
        let state = Arc::clone(store.inner());
        let handle = app.clone();
        // Read the committed theme on the UI thread so queued updates can't reapply an older mode.
        app.run_on_main_thread(move || {
            apply_window_theme(&handle, &state.current_theme());
            state.emit(&handle);
        })
        .map_err(|_| "无法刷新窗口外观。")?;
        return Ok(json!({"ok":true}));
    }
    if action == "quit" {
        if app.state::<Arc<updater::Updates>>().installing() {
            return Err("正在安装更新，请稍候。".into());
        }
        app.exit(0);
        return Ok(json!({"ok":true}));
    }
    let Ok(_guard) = store.operation.try_lock() else {
        return Ok(json!({"ok":false,"message":"正在读取或连接，请稍后重试。"}));
    };
    if action == "profile" {
        store.refresh_profile(&app, true).await;
        return Ok(json!({"ok":true}));
    }
    store.busy(true, "working");
    store.emit(&app);
    let result: Result<(), String> = match action.as_str() {
        "collect" => store.sync(&app, false).await,
        "sync" => store.sync(&app, true).await,
        "login" => store.login(&app).await,
        "restore" => store.restore_connection(),
        "cancel" => store.cancel().await,
        "disconnect" => store.disconnect().await,
        "source" => store.source(value),
        "cursor-import" => store.import_cursor(&value),
        "site" => store.site(value),
        "pause" => match store.pause() {
            Ok(true) => store.sync(&app, true).await,
            Ok(false) => Ok(()),
            Err(e) => Err(e),
        },
        "board" => store.open(&app, "/token-usage"),
        "startup" => match value.as_bool() {
            Some(true) => app
                .autolaunch()
                .enable()
                .map_err(|_| "无法设置开机启动。".into()),
            Some(false) => app
                .autolaunch()
                .disable()
                .map_err(|_| "无法关闭开机启动。".into()),
            None => Err("无效启动设置。".into()),
        },
        _ => Err("不支持的操作。".into()),
    };
    store.busy(false, "idle");
    let response = match result {
        Ok(()) => json!({"ok":true}),
        Err(message) => {
            store.message(message.clone());
            json!({"ok":false,"message":message})
        }
    };
    store.emit(&app);
    Ok(response)
}

#[tauri::command]
fn update_state(
    window: tauri::WebviewWindow,
    updates: tauri::State<'_, Arc<updater::Updates>>,
) -> Result<updater::Status, String> {
    verify(&window)?;
    Ok(updates.state())
}
#[tauri::command]
async fn update_action(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    updates: tauri::State<'_, Arc<updater::Updates>>,
    store: tauri::State<'_, Arc<store::Store>>,
    action: String,
) -> Result<(), String> {
    verify(&window)?;
    if window.label() != "main" {
        return Err("Invalid renderer".into());
    }
    match action.as_str() {
        "check" => updates.check(&app).await,
        "install" => {
            let _guard = store
                .operation
                .try_lock()
                .map_err(|_| "正在读取或同步，请完成后再更新。")?;
            updates.install(&app).await
        }
        _ => Err("不支持的更新操作。".into()),
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            usage_state,
            usage_action,
            update_state,
            update_action
        ])
        .setup(|app| {
            let state = Arc::new(store::Store::new(app.handle()).map_err(std::io::Error::other)?);
            let initial_theme = state.current_theme();
            let mut main_builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::App("renderer/index.html".into()),
            )
            .title("AI Club Token 用量助手")
            .inner_size(1080.0, 860.0)
            .min_inner_size(820.0, 650.0)
            .theme(native_theme(&initial_theme))
            .on_navigation(|u| local_url(u, "/renderer/index.html"))
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
            if let Some(bg) = window_background(&initial_theme, false) {
                main_builder = main_builder.background_color(bg);
            }
            let main = main_builder.build()?;
            let mut tray_builder = WebviewWindowBuilder::new(
                app,
                "tray",
                WebviewUrl::App(TRAY_PATH.trim_start_matches('/').into()),
            )
            .title("Token 用量速览")
            .inner_size(380.0, 520.0)
            .visible(false)
            .decorations(false)
            .resizable(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .theme(native_theme(&initial_theme))
            .on_navigation(|u| local_url(u, TRAY_PATH))
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
            #[cfg(target_os = "macos")]
            {
                tray_builder = tray_builder
                    .transparent(true)
                    .accept_first_mouse(true)
                    .visible_on_all_workspaces(true);
            }
            if let Some(bg) = window_background(&initial_theme, true) {
                tray_builder = tray_builder.background_color(bg);
            }
            let tray = tray_builder.build()?;
            apply_window_theme(app.handle(), &initial_theme);
            let tray_copy = tray.clone();
            tray.on_window_event(move |event| {
                if matches!(event, tauri::WindowEvent::Focused(false)) {
                    let _ = tray_copy.hide();
                }
            });
            let main_copy = main.clone();
            let app_for_theme = app.handle().clone();
            let state_for_theme = state.clone();
            main.on_window_event(move |event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = main_copy.hide();
                }
                tauri::WindowEvent::ThemeChanged(theme) => {
                    if state_for_theme.current_theme() == "system" {
                        let effective = match theme {
                            Theme::Dark => "dark",
                            _ => "light",
                        };
                        apply_window_background(&app_for_theme, effective);
                    }
                }
                _ => {}
            });
            let updates = Arc::new(updater::Updates::default());
            app.manage(updates.clone());
            let update_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                loop {
                    let _ = updates.check(&update_handle).await;
                    tokio::time::sleep(std::time::Duration::from_secs(24 * 60 * 60)).await;
                }
            });
            app.manage(state.clone());
            let tray = tauri::tray::TrayIconBuilder::with_id("usage")
                .icon(tauri::image::Image::from_bytes(include_bytes!(
                    "../resources/tray@2x.png"
                ))?)
                .icon_as_template(false)
                .tooltip("AI Club Token 用量助手");
            // A native NSMenu consumes right clicks before the WebView can open.
            #[cfg(not(target_os = "macos"))]
            let tray = {
                let open =
                    tauri::menu::MenuItem::with_id(app, "open", "打开面板", true, None::<&str>)?;
                #[cfg(target_os = "linux")]
                let quick =
                    tauri::menu::MenuItem::with_id(app, "quick", "打开速览", true, None::<&str>)?;
                let quit = tauri::menu::MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
                #[cfg(target_os = "linux")]
                let menu = tauri::menu::Menu::with_items(app, &[&open, &quick, &quit])?;
                #[cfg(not(target_os = "linux"))]
                let menu = tauri::menu::Menu::with_items(app, &[&open, &quit])?;
                tray.menu(&menu)
                    .show_menu_on_left_click(false)
                    .on_menu_event(|app, event| match event.id.as_ref() {
                        "open" => show(app),
                        #[cfg(target_os = "linux")]
                        "quick" => show_tray(app),
                        "quit" => {
                            if !app.state::<Arc<updater::Updates>>().installing() {
                                app.exit(0);
                            }
                        }
                        _ => {}
                    })
            };
            let tray = tray.on_tray_icon_event(handle_tray_event).build(app);
            // A missing StatusNotifier host must not prevent the main panel from starting.
            #[cfg(target_os = "linux")]
            if let Err(error) = tray {
                eprintln!("托盘图标不可用：{error}");
            }
            #[cfg(not(target_os = "linux"))]
            tray?;
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                    let Ok(_guard) = state.operation.try_lock() else {
                        continue;
                    };
                    let result = if state.has_pending() {
                        state.poll(&handle).await
                    } else if state.due() {
                        state.sync(&handle, true).await
                    } else if state.profile_due() {
                        state.refresh_profile(&handle, false).await;
                        continue;
                    } else {
                        continue;
                    };
                    if let Err(e) = result {
                        state.message(e);
                    }
                    state.busy(false, "idle");
                    state.emit(&handle);
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("无法启动 Tauri 用量助手")
        .run(|app, event| {
            #[cfg(not(target_os = "macos"))]
            let _ = (app, &event);
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show(app);
            }
        });
}
