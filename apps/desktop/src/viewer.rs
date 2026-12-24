//! One WebView2 controller for the lifetime of the player, including PiP.
use crate::{
    rooms::SavedRoom,
    ui::{AppWindow, ViewerWindow},
};
use slint::{
    ComponentHandle,
    winit_030::{
        WinitWindowAccessor,
        winit::{
            dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
            window::{ResizeDirection, WindowLevel},
        },
    },
};
use std::cell::RefCell;
use wry::{WebViewBuilder, WebViewBuilderExtWindows};

struct Player {
    web: wry::WebView,
    window: ViewerWindow,
    restore: Option<(PhysicalSize<u32>, PhysicalPosition<i32>)>,
    ready: bool,
    smoke: bool,
}
thread_local! {
    static PLAYER: RefCell<Option<Player>> = const { RefCell::new(None) };
}

pub fn shutdown() {
    if let Some(player) = PLAYER.with(|p| p.take()) {
        drop(player.web);
        let _ = player.window.hide();
    }
}

pub fn focus() -> bool {
    PLAYER.with_borrow(|p| {
        let Some(player) = p else { return false };
        player.window.window().with_winit_window(|w| {
            w.set_minimized(false);
            w.focus_window();
        });
        true
    })
}

fn back(ui: &AppWindow) {
    shutdown();
    ui.set_watching(false);
    if let Err(e) = ui.show() {
        tracing::error!(%e,"falha ao voltar ao transmissor");
    }
    crate::with_state(|st| st.window_visible = true);
    ui.window().with_winit_window(|w| {
        crate::repaint::round_window(w);
        w.focus_window();
    });
    crate::actions::update_live_timer(ui);
    crate::update_ui::check_if_idle(ui);
}

fn command(ui: &AppWindow, cmd: &str) {
    if cmd == "back" {
        back(ui);
        return;
    }
    PLAYER.with_borrow_mut(|slot| {
        let Some(p) = slot else { return };
        if cmd == "ready" {
            p.ready = true;
            return;
        }
        p.window.window().with_winit_window(|w| {
            use ResizeDirection::*;
            match cmd {
                "pip" if p.restore.is_none() => {
                    p.restore = Some((w.inner_size(), w.outer_position().unwrap_or_default()));
                    w.set_window_level(WindowLevel::AlwaysOnTop);
                    let _ = w.request_inner_size(LogicalSize::new(480., 270.));
                }
                "dock" => {
                    if let Some((size, pos)) = p.restore.take() {
                        w.set_maximized(false);
                        w.set_window_level(WindowLevel::Normal);
                        let _ = w.request_inner_size(size);
                        w.set_outer_position(pos);
                        if p.smoke {
                            tracing::info!("viewer pip roundtrip ok");
                        }
                    }
                }
                "maximize" => w.set_maximized(!w.is_maximized()),
                "minimize" => w.set_minimized(true),
                "move" => {
                    let _ = w.drag_window();
                }
                dir if p.restore.is_some() && !w.is_maximized() => {
                    let direction = match dir {
                        "n" => North,
                        "s" => South,
                        "e" => East,
                        "w" => West,
                        "ne" => NorthEast,
                        "nw" => NorthWest,
                        "se" => SouthEast,
                        "sw" => SouthWest,
                        _ => return,
                    };
                    let _ = w.drag_resize_window(direction);
                }
                _ => {}
            }
        });
    });
}

pub fn open(ui: &AppWindow, room: Option<&SavedRoom>) -> anyhow::Result<()> {
    if focus() || ui.get_restarting() || ui.get_watching() {
        return Ok(());
    }
    let main = ui.clone_strong();
    let room = room.cloned();
    slint::spawn_local(async move {
        if let Err(e) = attach(&main, room.as_ref()).await {
            tracing::error!(%e, "falha ao criar player");
            main.set_watching(false);
            main.set_stream_message_error(true);
            main.set_stream_message("Falha no player. Verifique o WebView2 do Windows.".into());
        }
    })?;
    ui.set_watching(true);
    Ok(())
}

async fn attach(ui: &AppWindow, room: Option<&SavedRoom>) -> anyhow::Result<()> {
    let window = ViewerWindow::new()?;
    let weak = ui.as_weak();
    window.window().on_close_requested(move || {
        let weak = weak.clone();
        let _ = weak.upgrade_in_event_loop(|ui| back(&ui));
        slint::CloseRequestResponse::KeepWindowShown
    });
    window.show()?;
    // Slint may defer native window creation until the next event loop iteration.
    let native = window.window().winit_window().await?;
    if let Some(pos) = ui
        .window()
        .with_winit_window(|main| main.outer_position().ok())
        .flatten()
    {
        native.set_outer_position(pos);
    }
    let weak = ui.as_weak();
    let mut context = wry::WebContext::new(crate::paths::data_dir().map(|p| p.join("Player")));
    let mut builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_background_color((20, 22, 24, 255))
        .with_autoplay(true)
        .with_browser_accelerator_keys(false)
        .with_default_context_menus(false)
        .with_hotkeys_zoom(false)
        .with_devtools(false)
        .with_new_window_req_handler(|_, _| wry::NewWindowResponse::Deny)
        .with_ipc_handler(move |req| {
            let cmd = req.into_body();
            let _ = weak.upgrade_in_event_loop(move |ui| command(&ui, &cmd));
        });
    if let Some(room) = room {
        let url = format!("{}/viewer.html", crate::settings::DEFAULT_RELAY_URL);
        let config = serde_json::json!({"key":room.viewer_token,"room":room.id,"name":ui.get_display_name().as_str()});
        let init = format!(
            "if(window===top && location.href==={})window.rdViewer={config};",
            serde_json::to_string(&url)?
        );
        builder = builder
            .with_initialization_script_for_main_only(init, true)
            .with_url(url.clone())
            .with_navigation_handler(move |next| next == url);
    } else {
        builder=builder.with_html("<script>for(const m of ['ready','pip','dock','back'])window.ipc.postMessage(m)</script>");
    }
    let web = match builder.build(native.as_ref()) {
        Ok(web) => web,
        Err(e) => {
            let _ = window.hide();
            anyhow::bail!("WebView2: {e:?}")
        }
    };
    let weak = window.as_weak();
    PLAYER.with(|p| {
        p.replace(Some(Player {
            web,
            window,
            restore: None,
            ready: false,
            smoke: room.is_none(),
        }))
    });
    crate::ensure_hidden(ui);
    crate::actions::update_live_timer(ui);
    let main = ui.as_weak();
    slint::Timer::single_shot(std::time::Duration::from_secs(15), move || {
        if weak.upgrade().is_some()
            && PLAYER.with_borrow(|p| p.as_ref().is_some_and(|v| !v.ready))
            && let Some(ui) = main.upgrade()
        {
            back(&ui);
            ui.set_stream_message_error(true);
            ui.set_stream_message("Não foi possível carregar o player. Confira a conexão.".into());
        }
    });
    Ok(())
}
