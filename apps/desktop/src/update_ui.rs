//! Auto-update do RdCast desktop via backend privado na VPS (`/api/hub/desktop/*`).
//!
//! - Verifica silenciosamente 5 s após abrir e a cada 1 min em segundo plano.
//! - Baixa e confere o SHA-256 em thread separada (nunca trava a interface).
//! - Se não houver transmissão ativa, aplica a troca atômica e reinicia o app.
//! - Se houver live ativa, aguarda o fim da transmissão.

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use slint::{ComponentHandle, SharedString};

use crate::settings::Language;
use crate::ui::AppWindow;
use crate::updater::{self, CheckOutcome, HubCheckOutcome, HubManifest, Manifest};
use crate::with_state;

const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(5);
const PERIODIC_CHECK_INTERVAL: Duration = Duration::from_secs(60);

struct StagedUpdate {
    manifest: HubManifest,
    path: PathBuf,
}

/// Manifesto legado (GitHub) aguardando clique do usuário quando não há Hub configurado.
static PENDING_LEGACY: Mutex<Option<Manifest>> = Mutex::new(None);
/// Binário já baixado e verificado via VPS aguardando fim da live para reiniciar.
static STAGED_HUB: Mutex<Option<StagedUpdate>> = Mutex::new(None);

fn t(pt: &str, en: &str) -> SharedString {
    let english = with_state(|st| st.settings.language == Language::En).unwrap_or(false);
    SharedString::from(if english { en } else { pt })
}

fn set_status(ui: &AppWindow, text: SharedString, error: bool) {
    ui.set_update_status(text);
    ui.set_update_error(error);
}

fn hub_credentials() -> Option<(String, String)> {
    if let Some(creds) = crate::provision::hub_credentials() {
        return Some(creds);
    }
    with_state(|st| {
        st.rooms
            .rooms
            .iter()
            .find(|r| r.id.starts_with("hub.") && !r.relay.is_empty() && !r.viewer_token.is_empty())
            .map(|r| (r.relay.clone(), r.viewer_token.clone()))
    })
    .flatten()
}

fn spawn<T: Send + 'static>(
    ui: &AppWindow,
    work: impl FnOnce() -> T + Send + 'static,
    done: impl FnOnce(&AppWindow, T) + Send + 'static,
) {
    let weak = ui.as_weak();
    let spawned = std::thread::Builder::new()
        .name("rdcast-update".into())
        .spawn(move || {
            let result = work();
            let _ = weak.upgrade_in_event_loop(move |ui| done(&ui, result));
        });
    if let Err(e) = spawned {
        ui.set_restarting(false);
        ui.set_update_busy(false);
        set_status(ui, e.to_string().into(), true);
        tracing::error!(%e, "não foi possível criar thread de atualização");
    }
}

fn is_idle(ui: &AppWindow) -> bool {
    !ui.get_live() && !ui.get_starting() && !ui.get_watching()
}

fn apply_staged_now(ui: &AppWindow, staged: StagedUpdate) {
    let version = staged.manifest.version.clone();
    let mode = updater::WindowMode::from_state(
        with_state(|st| st.window_visible).unwrap_or(true),
        ui.window().is_minimized(),
    );
    ui.set_restarting(true);
    ui.set_update_busy(true);
    set_status(
        ui,
        t(
            &format!("Atualizando para v{version}…"),
            &format!("Updating to v{version}…"),
        ),
        false,
    );
    let path = staged.path;
    spawn(
        ui,
        move || updater::apply_and_restart(&path, &staged.manifest.sha256, mode),
        move |ui, result| match result {
            Ok(()) => {
                tracing::info!(%version, "atualização aplicada; reiniciando RdCast");
                let _ = slint::quit_event_loop();
            }
            Err(e) => {
                ui.set_restarting(false);
                ui.set_update_busy(false);
                tracing::warn!(%e, "falha ao substituir executável na atualização");
                set_status(ui, SharedString::from(e.to_string()), true);
            }
        },
    );
}

/// Se houver atualização já baixada e verificada esperando o fim da live, aplica agora.
fn apply_staged_if_idle(ui: &AppWindow) {
    if !is_idle(ui) {
        return;
    }
    let staged = STAGED_HUB.lock().ok().and_then(|mut s| s.take());
    if let Some(staged) = staged {
        apply_staged_now(ui, staged);
    }
}

fn run_hub_check(ui: &AppWindow, base_url: String, hub_key: String, silent: bool) {
    if ui.get_update_busy() {
        return;
    }
    if STAGED_HUB.lock().ok().is_some_and(|s| s.is_some()) {
        apply_staged_if_idle(ui);
        return;
    }
    ui.set_update_busy(true);
    if !silent {
        ui.set_update_available(false);
        set_status(ui, t("Verificando atualizações…", "Checking for updates…"), false);
    }

    let dl_base = base_url.clone();
    let dl_key = hub_key.clone();
    spawn(
        ui,
        move || updater::check_hub(&base_url, &hub_key),
        move |ui, result| match result {
            Ok(HubCheckOutcome::UpToDate { current }) => {
                ui.set_update_busy(false);
                if !silent {
                    set_status(
                        ui,
                        t(
                            &format!("RdCast já está atualizado (v{current})."),
                            &format!("RdCast is up to date (v{current})."),
                        ),
                        false,
                    );
                }
            }
            Ok(HubCheckOutcome::Available(manifest)) => {
                let version = manifest.version.clone();
                tracing::info!(%version, "nova versão encontrada na VPS; baixando");
                set_status(
                    ui,
                    t(
                        &format!("Baixando atualização v{version}…"),
                        &format!("Downloading update v{version}…"),
                    ),
                    false,
                );
                let m_for_dl = manifest.clone();
                spawn(
                    ui,
                    move || updater::download_and_stage_hub(&dl_base, &dl_key, &m_for_dl),
                    move |ui, dl_result| {
                        ui.set_update_busy(false);
                        match dl_result {
                            Ok(path) => {
                                let staged = StagedUpdate { manifest, path };
                                if is_idle(ui) {
                                    apply_staged_now(ui, staged);
                                } else {
                                    let v = staged.manifest.version.clone();
                                    if let Ok(mut slot) = STAGED_HUB.lock() {
                                        *slot = Some(staged);
                                    }

                                    set_status(
                                        ui,
                                        t(
                                            &format!("Atualização v{v} pronta (aplica ao encerrar a live)."),
                                            &format!("Update v{v} ready (applies when stream ends)."),
                                        ),
                                        false,
                                    );
                                }
                            }
                            Err(e) => {
                                tracing::warn!(%e, "falha ao baixar atualização da VPS");
                                if !silent {
                                    set_status(ui, SharedString::from(e.to_string()), true);
                                } else {
                                    set_status(ui, SharedString::new(), false);
                                }
                            }
                        }
                    },
                );
            }
            Err(e) => {
                ui.set_update_busy(false);
                tracing::debug!(%e, "verificação de atualização na VPS não retornou atualização");
                if !silent {
                    set_status(ui, SharedString::from(e.to_string()), true);
                }
            }
        },
    );
}

pub fn check_if_idle(ui: &AppWindow) {
    if !is_idle(ui) || ui.get_update_busy() {
        return;
    }
    apply_staged_if_idle(ui);
    if !ui.get_update_busy() && let Some((base, key)) = hub_credentials() {
        run_hub_check(ui, base, key, true);
    }
}

/// Agenda verificação automática silenciosa ao iniciar e periodicamente.
pub fn start_auto_check(ui: &AppWindow) {
    let weak = ui.as_weak();
    slint::Timer::single_shot(INITIAL_CHECK_DELAY, move || {
        let Some(ui) = weak.upgrade() else { return };
        check_if_idle(&ui);
    });

    let timer = slint::Timer::default();
    let weak = ui.as_weak();
    timer.start(
        slint::TimerMode::Repeated,
        PERIODIC_CHECK_INTERVAL,
        move || {
            let Some(ui) = weak.upgrade() else { return };
            check_if_idle(&ui);
        },
    );
    with_state(|st| {
        st.update_timer = Some(timer);
    });
}

pub fn wire(ui: &AppWindow) {
    let weak = ui.as_weak();
    ui.on_check_updates(move || {
        let Some(ui) = weak.upgrade() else { return };
        if let Some((base, key)) = hub_credentials() {
            run_hub_check(&ui, base, key, false);
            return;
        }
        // Fallback legado (GitHub releases) quando o app não está vinculado ao Hub privado.
        ui.set_update_busy(true);
        ui.set_update_available(false);
        set_status(&ui, t("Verificando…", "Checking…"), false);
        spawn(&ui, updater::check, |ui, result| {
            ui.set_update_busy(false);
            match result {
                Ok(CheckOutcome::UpToDate { current }) => {
                    set_status(
                        ui,
                        t(
                            &format!("Você já tem a versão mais recente ({current})."),
                            &format!("You already have the latest version ({current})."),
                        ),
                        false,
                    );
                }
                Ok(CheckOutcome::Available(manifest)) => {
                    set_status(
                        ui,
                        t(
                            &format!("Versão {} disponível. {}", manifest.version, manifest.notes),
                            &format!("Version {} available. {}", manifest.version, manifest.notes),
                        ),
                        false,
                    );
                    ui.set_update_available(true);
                    if let Ok(mut p) = PENDING_LEGACY.lock() {
                        *p = Some(manifest);
                    }
                }
                Err(e) => {
                    tracing::warn!(%e, "verificação de atualização falhou");
                    set_status(ui, SharedString::from(e.to_string()), true);
                }
            }
        });
    });

    let weak = ui.as_weak();
    ui.on_install_update(move || {
        let Some(ui) = weak.upgrade() else { return };
        if !is_idle(&ui) || ui.get_update_busy() {
            return;
        }
        let Some(manifest) = PENDING_LEGACY.lock().ok().and_then(|p| p.clone()) else {
            return;
        };
        ui.set_update_busy(true);
        set_status(
            &ui,
            t(
                "Baixando e verificando o instalador…",
                "Downloading and verifying the installer…",
            ),
            false,
        );
        spawn(
            &ui,
            move || updater::download(&manifest).and_then(|p| updater::launch(&p)),
            |ui, result| {
                ui.set_update_busy(false);
                match result {
                    Ok(()) => {
                        set_status(
                            ui,
                            t(
                                "Instalador verificado e aberto. Feche o RdCast para concluir.",
                                "Installer verified and opened. Close RdCast to finish.",
                            ),
                            false,
                        );
                    }
                    Err(e) => set_status(ui, SharedString::from(e.to_string()), true),
                }
            },
        );
    });
}
