mod collector;

use collector::{Collector, ORIGIN};
use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
};

fn main() {
    if let Err(error) = run() {
        alert(&error.to_string());
        std::process::exit(1);
    }
}

fn alert(message: &str) {
    rfd::MessageDialog::new()
        .set_title("TraceLocal")
        .set_level(rfd::MessageLevel::Error)
        .set_description(message)
        .show();
}

fn dashboard(code: &str) -> Url {
    // The query forces a document load on re-login, even when only the fragment changes.
    Url::parse(&format!("{ORIGIN}/?desktop#launch={code}")).unwrap()
}

fn show(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.unminimize()?;
        window.show()?;
        window.set_focus()?;
    }
    Ok(())
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let socket = dirs::data_local_dir()
        .ok_or("Cannot find Application Support")?
        .join("tracelocal/open.sock");
    let binary = std::env::current_exe()?.with_file_name("tracelocal");
    let (mut owned, code) = Collector::connect(&socket, &binary)?;
    let attached = owned.is_none();
    let app = tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(dashboard(&code)))
                .title("TraceLocal")
                .inner_size(1360., 860.)
                .min_inner_size(760., 540.)
                .center()
                .disable_drag_drop_handler()
                .on_navigation(|url| url.origin().ascii_serialization() == ORIGIN)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            let status = if attached {
                "Using existing collector"
            } else {
                "Collector managed by app"
            };
            let info = MenuItem::with_id(app, "info", status, false, None::<&str>)?;
            let open = MenuItem::with_id(app, "open", "Open dashboard", true, None::<&str>)?;
            let login = MenuItem::with_id(app, "login", "Sign in again", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit TraceLocal", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&info, &open, &login, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("TraceLocal")
                .menu(&menu)
                .on_menu_event(move |app, event| {
                    match event.id.as_ref() {
                        "quit" => return app.exit(0),
                        "login" => match collector::reopen(&socket) {
                            Ok(code) => {
                                if let Some(window) = app.get_webview_window("main")
                                    && let Err(error) = window.navigate(dashboard(&code))
                                {
                                    return alert(&error.to_string());
                                }
                            }
                            Err(_) => {
                                return alert(
                                    "Cannot reach the collector. Quit and reopen TraceLocal.",
                                );
                            }
                        },
                        "open" => (),
                        _ => return,
                    }
                    if let Err(error) = show(app) {
                        alert(&error.to_string());
                    }
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())?;
    app.run(move |app, event| match event {
        RunEvent::Reopen { .. } => {
            let _ = show(app);
        }
        RunEvent::Exit => drop(owned.take()),
        _ => (),
    });
    Ok(())
}
