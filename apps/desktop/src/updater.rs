//! Atualizações seguras (S-012).
//!
//! Fluxo legado do GitHub, iniciado pelo usuário. O Hub privado é automático.
//! 1. baixa o manifesto JSON e a assinatura Ed25519 destacada (`.sig`, base64);
//! 2. verifica a assinatura com a chave pública embutida no app;
//! 3. compara a versão com a instalada;
//! 4. se o usuário confirmar, baixa o instalador para a pasta temporária,
//!    confere o SHA-256 do manifesto e só então abre o instalador.
//!
//! O manifesto é publicado pelo workflow de release (`.github/workflows/release.yml`)
//! e assinado com `tools/release-sign`. URL padrão: o último release do GitHub;
//! `VELLCAST_UPDATE_URL` permite apontar para outro servidor.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};

/// Chave pública Ed25519 (32 bytes, base64) que assina os manifestos de atualização.
/// A chave privada correspondente fica só no segredo `UPDATE_SIGNING_KEY` do repositório.
pub const UPDATE_PUBLIC_KEY: &str = "V3koZ2VF+7DFB9NJAQaOPblSkSn9EOzLHySucAhQhxA=";

/// Manifesto padrão: ativo do último release do GitHub.
pub const DEFAULT_MANIFEST_URL: &str =
    "https://github.com/lippdev/rdcast/releases/latest/download/vellcast-update.json";

/// Limites de tamanho para não baixar conteúdo inesperado sem fim.
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_INSTALLER_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Manifest {
    pub version: String,
    /// URL HTTPS do instalador.
    pub url: String,
    /// SHA-256 do instalador em hexadecimal.
    pub sha256: String,
    #[serde(default)]
    pub notes: String,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum UpdateError {
    #[error("não foi possível consultar atualizações: {0}")]
    Network(String),
    #[error("manifesto de atualização inválido: {0}")]
    BadManifest(String),
    #[error("assinatura do manifesto inválida")]
    BadSignature,
    #[error("o arquivo baixado não confere com o manifesto")]
    HashMismatch,
    #[error("chave de verificação de atualizações não configurada nesta versão")]
    NoKey,
    #[error("{0}")]
    Io(String),
}

/// Resultado de uma verificação.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckOutcome {
    UpToDate { current: String },
    Available(Manifest),
}

pub fn current_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn manifest_url() -> String {
    std::env::var("VELLCAST_UPDATE_URL").unwrap_or_else(|_| DEFAULT_MANIFEST_URL.into())
}

/// Núcleo `MAJOR.MINOR.PATCH` da versão (prefixo `v` e sufixos ignorados).
pub fn parse_version(v: &str) -> Option<(u64, u64, u64)> {
    let v = v.trim().trim_start_matches('v');
    let core = v.split(['-', '+']).next()?;
    let mut parts = core.split('.').map(|p| p.parse::<u64>().ok());
    let major = parts.next()??;
    let minor = parts.next().unwrap_or(Some(0))?;
    let patch = parts.next().unwrap_or(Some(0))?;
    Some((major, minor, patch))
}

/// Pré-lançamento (`alpha.2` em `0.2.0-alpha.2`), sem os metadados de build (`+...`).
fn prerelease(v: &str) -> Option<&str> {
    let v = v.trim().split('+').next()?;
    v.split_once('-').map(|(_, pre)| pre)
}

/// Precedência do SemVer 2.0 entre pré-lançamentos: identificadores numéricos
/// comparados como números e antes dos alfanuméricos; mais campos vence empate.
fn compare_prerelease(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (mut x, mut y) = (a.split('.'), b.split('.'));
    loop {
        match (x.next(), y.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(p), Some(q)) => {
                let ord = match (p.parse::<u64>(), q.parse::<u64>()) {
                    (Ok(m), Ok(n)) => m.cmp(&n),
                    (Ok(_), Err(_)) => Ordering::Less,
                    (Err(_), Ok(_)) => Ordering::Greater,
                    (Err(_), Err(_)) => p.cmp(q),
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
}

/// `candidate` é mais nova que `current` pela precedência do SemVer
/// (`0.2.0-alpha.1` < `0.2.0-alpha.2` < `0.2.0`).
pub fn is_newer(candidate: &str, current: &str) -> bool {
    use std::cmp::Ordering;
    let (Some(a), Some(b)) = (parse_version(candidate), parse_version(current)) else {
        return false;
    };
    match a.cmp(&b) {
        Ordering::Equal => match (prerelease(candidate), prerelease(current)) {
            (None, Some(_)) => true,
            (Some(p), Some(q)) => compare_prerelease(p, q) == Ordering::Greater,
            _ => false,
        },
        ord => ord == Ordering::Greater,
    }
}

fn verifying_key(public_key_b64: &str) -> Result<VerifyingKey, UpdateError> {
    let bytes = STANDARD
        .decode(public_key_b64.trim())
        .map_err(|_| UpdateError::NoKey)?;
    let bytes: [u8; 32] = bytes.try_into().map_err(|_| UpdateError::NoKey)?;
    VerifyingKey::from_bytes(&bytes).map_err(|_| UpdateError::NoKey)
}

/// Verifica a assinatura destacada (base64) sobre os bytes exatos do manifesto
/// e interpreta o JSON. Nada do manifesto é usado antes da verificação.
pub fn verify_manifest(
    manifest_bytes: &[u8],
    signature_b64: &str,
    public_key_b64: &str,
) -> Result<Manifest, UpdateError> {
    let key = verifying_key(public_key_b64)?;
    let sig = STANDARD
        .decode(signature_b64.trim())
        .map_err(|_| UpdateError::BadSignature)?;
    let sig: [u8; 64] = sig.try_into().map_err(|_| UpdateError::BadSignature)?;
    key.verify(manifest_bytes, &Signature::from_bytes(&sig))
        .map_err(|_| UpdateError::BadSignature)?;
    let manifest: Manifest = serde_json::from_slice(manifest_bytes)
        .map_err(|e| UpdateError::BadManifest(e.to_string()))?;
    if parse_version(&manifest.version).is_none() {
        return Err(UpdateError::BadManifest("versão inválida".into()));
    }
    if !manifest.url.starts_with("https://") {
        return Err(UpdateError::BadManifest(
            "o instalador precisa ser HTTPS".into(),
        ));
    }
    if manifest.sha256.len() != 64 || !manifest.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(UpdateError::BadManifest("SHA-256 inválido".into()));
    }
    Ok(manifest)
}

/// Decide, a partir de um manifesto já verificado, se há versão nova.
pub fn evaluate(manifest: Manifest, current: &str) -> CheckOutcome {
    if is_newer(&manifest.version, current) {
        CheckOutcome::Available(manifest)
    } else {
        CheckOutcome::UpToDate {
            current: current.to_string(),
        }
    }
}

fn get_bytes(url: &str, limit: u64) -> Result<Vec<u8>, UpdateError> {
    let mut resp = ureq::get(url)
        .call()
        .map_err(|e| UpdateError::Network(e.to_string()))?;
    let mut out = Vec::new();
    resp.body_mut()
        .as_reader()
        .take(limit + 1)
        .read_to_end(&mut out)
        .map_err(|e| UpdateError::Network(e.to_string()))?;
    if out.len() as u64 > limit {
        return Err(UpdateError::Network("arquivo maior que o permitido".into()));
    }
    Ok(out)
}

/// Consulta o manifesto (bloqueante; chamar fora da thread da interface).
pub fn check() -> Result<CheckOutcome, UpdateError> {
    let url = manifest_url();
    let manifest = get_bytes(&url, MAX_MANIFEST_BYTES)?;
    let signature = get_bytes(&format!("{url}.sig"), 1024)?;
    let signature = String::from_utf8(signature).map_err(|_| UpdateError::BadSignature)?;
    let manifest = verify_manifest(&manifest, &signature, UPDATE_PUBLIC_KEY)?;
    Ok(evaluate(manifest, current_version()))
}

pub fn sha256_hex(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Confere o hash e grava o instalador em `dir`. Retorna o caminho do arquivo.
pub fn store_verified(
    manifest: &Manifest,
    data: &[u8],
    dir: &Path,
) -> Result<PathBuf, UpdateError> {
    if !sha256_hex(data).eq_ignore_ascii_case(&manifest.sha256) {
        return Err(UpdateError::HashMismatch);
    }
    let name = format!(
        "Vellcast-Setup-{}.exe",
        manifest
            .version
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '.')
            .collect::<String>()
    );
    let path = dir.join(name);
    std::fs::write(&path, data).map_err(|e| UpdateError::Io(e.to_string()))?;
    Ok(path)
}

/// Baixa e verifica o instalador (bloqueante). Não executa nada.
pub fn download(manifest: &Manifest) -> Result<PathBuf, UpdateError> {
    let data = get_bytes(&manifest.url, MAX_INSTALLER_BYTES)?;
    store_verified(manifest, &data, &std::env::temp_dir())
}

/// Abre o instalador verificado. Chamado só depois da confirmação do usuário.
pub fn launch(installer: &Path) -> Result<(), UpdateError> {
    std::process::Command::new(installer)
        .spawn()
        .map(|_| ())
        .map_err(|e| UpdateError::Io(e.to_string()))
}

// ---------------------------------------------------------------------------
// Auto-update privado servido pelo backend do RdCast na VPS (`/api/hub/desktop/*`)

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubManifest {
    pub version: String,
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub download_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HubCheckOutcome {
    UpToDate { current: String },
    Available(HubManifest),
}

fn hub_agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .root_certs(ureq::tls::RootCerts::PlatformVerifier)
                .build(),
        )
        .timeout_global(Some(Duration::from_secs(90)))
        .user_agent(concat!("rdcast-desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .into()
}

/// Remove a cópia `.old` deixada pela troca atômica da atualização anterior.
pub fn cleanup_old_binary() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let old = old_path_for(&exe);
    if old.exists() {
        let _ = std::fs::remove_file(&old);
    }
}

fn old_path_for(exe: &Path) -> PathBuf {
    let mut name = exe
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "RdCast.exe".into());
    name.push(".old");
    exe.with_file_name(name)
}

fn staged_path_for(exe: &Path) -> PathBuf {
    let mut name = exe
        .file_name()
        .map(|n| n.to_os_string())
        .unwrap_or_else(|| "RdCast.exe".into());
    name.push(".new");
    exe.with_file_name(name)
}

pub fn file_sha256_hex(path: &Path) -> Result<String, UpdateError> {
    let mut f = std::fs::File::open(path).map_err(|e| UpdateError::Io(e.to_string()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f
            .read(&mut buf)
            .map_err(|e| UpdateError::Io(e.to_string()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Compara o manifesto da VPS com a versão e o SHA-256 do executável atual.
/// Evita downgrade acidental e garante zero loop quando o hash já coincide.
pub fn evaluate_hub(
    manifest: HubManifest,
    current_ver: &str,
    current_sha256: Option<&str>,
) -> HubCheckOutcome {
    if current_sha256.is_some_and(|sha| sha.eq_ignore_ascii_case(&manifest.sha256)) {
        return HubCheckOutcome::UpToDate {
            current: current_ver.to_owned(),
        };
    }
    if is_newer(current_ver, &manifest.version) {
        return HubCheckOutcome::UpToDate {
            current: current_ver.to_owned(),
        };
    }
    HubCheckOutcome::Available(manifest)
}

/// Consulta `GET <base>/api/hub/desktop/latest` autenticado pela chave privada do Hub.
pub fn check_hub(base_url: &str, hub_key: &str) -> Result<HubCheckOutcome, UpdateError> {
    let base = base_url.trim_end_matches('/');
    let url = format!("{base}/api/hub/desktop/latest");
    let mut resp = hub_agent()
        .get(&url)
        .header("Authorization", &format!("Bearer {hub_key}"))
        .call()
        .map_err(|e| match e {
            ureq::Error::StatusCode(404) => {
                UpdateError::Network("nenhuma atualização publicada no servidor".into())
            }
            other => UpdateError::Network(other.to_string()),
        })?;
    let mut raw = Vec::new();
    resp.body_mut()
        .as_reader()
        .take(MAX_MANIFEST_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| UpdateError::Network(e.to_string()))?;
    if raw.len() as u64 > MAX_MANIFEST_BYTES {
        return Err(UpdateError::BadManifest("manifesto grande demais".into()));
    }
    let manifest: HubManifest =
        serde_json::from_slice(&raw).map_err(|e| UpdateError::BadManifest(e.to_string()))?;
    if parse_version(&manifest.version).is_none() {
        return Err(UpdateError::BadManifest("versão inválida".into()));
    }
    if manifest.sha256.len() != 64 || !manifest.sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(UpdateError::BadManifest("SHA-256 inválido".into()));
    }
    static CURRENT_SHA: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    if CURRENT_SHA.get().is_none() {
        let exe = std::env::current_exe().map_err(|e| UpdateError::Io(e.to_string()))?;
        let _ = CURRENT_SHA.set(file_sha256_hex(&exe)?);
    }
    Ok(evaluate_hub(
        manifest,
        current_version(),
        CURRENT_SHA.get().map(String::as_str),
    ))
}

/// Baixa o novo `.exe` em streaming para `<exe>.new`, validando SHA-256 e cabeçalho PE (`MZ`).
pub fn download_and_stage_hub(
    base_url: &str,
    hub_key: &str,
    manifest: &HubManifest,
) -> Result<PathBuf, UpdateError> {
    let exe = std::env::current_exe().map_err(|e| UpdateError::Io(e.to_string()))?;
    let staged = staged_path_for(&exe);
    let base = base_url.trim_end_matches('/');
    let path = if manifest.download_path.starts_with('/') {
        manifest.download_path.as_str()
    } else {
        "/api/hub/desktop/download"
    };
    let url = format!("{base}{path}");

    let mut resp = hub_agent()
        .get(&url)
        .header("Authorization", &format!("Bearer {hub_key}"))
        .call()
        .map_err(|e| UpdateError::Network(e.to_string()))?;

    let mut file =
        std::fs::File::create(&staged).map_err(|e| UpdateError::Io(e.to_string()))?;
    let mut reader = resp.body_mut().as_reader().take(MAX_INSTALLER_BYTES + 1);
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    let mut magic = [0u8; 2];
    let mut magic_len = 0usize;

    let write_res: Result<(), UpdateError> = (|| {
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|e| UpdateError::Network(e.to_string()))?;
            if n == 0 {
                break;
            }
            total += n as u64;
            if total > MAX_INSTALLER_BYTES {
                return Err(UpdateError::Network("binário maior que o permitido".into()));
            }
            if magic_len < 2 {
                let take = (2 - magic_len).min(n);
                magic[magic_len..magic_len + take].copy_from_slice(&buf[..take]);
                magic_len += take;
            }
            hasher.update(&buf[..n]);
            file.write_all(&buf[..n])
                .map_err(|e| UpdateError::Io(e.to_string()))?;
        }
        file.sync_all().map_err(|e| UpdateError::Io(e.to_string()))?;
        Ok(())
    })();

    drop(file);
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&staged);
        return Err(e);
    }

    let got_sha: String = hasher.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if !got_sha.eq_ignore_ascii_case(&manifest.sha256) {
        let _ = std::fs::remove_file(&staged);
        return Err(UpdateError::HashMismatch);
    }
    if cfg!(windows) && (magic_len < 2 || &magic != b"MZ") {
        let _ = std::fs::remove_file(&staged);
        return Err(UpdateError::BadManifest(
            "arquivo baixado não é um executável Windows válido".into(),
        ));
    }
    Ok(staged)
}

/// Troca atômica do executável atual (Windows permite renomear um `.exe` em execução).
pub fn replace_binary(current_exe: &Path, staged: &Path) -> Result<(), UpdateError> {
    let old = old_path_for(current_exe);
    if old.exists() {
        let _ = std::fs::remove_file(&old);
    }
    std::fs::rename(current_exe, &old).map_err(|e| UpdateError::Io(e.to_string()))?;
    if let Err(e) = std::fs::rename(staged, current_exe) {
        // Restaura o binário anterior se a substituição falhar.
        let _ = std::fs::rename(&old, current_exe);
        return Err(UpdateError::Io(e.to_string()));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowMode {
    Visible,
    Minimized,
    Tray,
}

impl WindowMode {
    pub fn from_state(visible: bool, minimized: bool) -> Self {
        if !visible {
            Self::Tray
        } else if minimized {
            Self::Minimized
        } else {
            Self::Visible
        }
    }

    fn flag(self) -> &'static str {
        match self {
            Self::Visible => "--show-window",
            Self::Minimized => "--minimized",
            Self::Tray => "--tray",
        }
    }

    pub fn startup(args: impl Iterator<Item = std::ffi::OsString>, tray_default: bool) -> Self {
        let modes = [Self::Visible, Self::Minimized, Self::Tray];
        for arg in args {
            if let Some(mode) = modes.into_iter().find(|mode| arg == mode.flag()) {
                return mode;
            }
        }
        Self::from_state(!tray_default, false)
    }
}

pub fn apply_and_restart(staged: &Path, sha: &str, mode: WindowMode) -> Result<(), UpdateError> {
    let current = std::env::current_exe().map_err(|e| UpdateError::Io(e.to_string()))?;
    // The staged file may have waited on disk throughout a stream.
    if !file_sha256_hex(staged)?.eq_ignore_ascii_case(sha) {
        return Err(UpdateError::HashMismatch);
    }
    replace_binary(&current, staged)?;
    if let Err(e) = std::process::Command::new(&current).arg(mode.flag()).spawn() {
        if std::fs::rename(&current, staged).is_ok() {
            std::fs::rename(old_path_for(&current), &current)
                .map_err(|restore| UpdateError::Io(format!("{e} / {restore}")))?;
        }
        return Err(UpdateError::Io(e.to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn restart_preserves_window_despite_startup_preferences() {
        use WindowMode::*;
        for (visible, minimized, expected) in [
            (true, false, Visible), (true, true, Minimized),
            (false, false, Tray), (false, true, Tray),
        ] {
            let mode = WindowMode::from_state(visible, minimized);
            for default in [true, false] {
                assert_eq!(WindowMode::startup(std::iter::once(mode.flag().into()), default), expected);
            }
        }
        assert_eq!(WindowMode::startup(std::iter::empty(), true), Tray);
        assert_eq!(WindowMode::startup(std::iter::empty(), false), Visible);
    }

    fn keypair() -> (SigningKey, String) {
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let public = STANDARD.encode(signing.verifying_key().to_bytes());
        (signing, public)
    }

    fn manifest_json(version: &str, sha: &str) -> Vec<u8> {
        format!(
            r#"{{"version":"{version}","url":"https://example.com/Vellcast-Setup-x64.exe","sha256":"{sha}","notes":"teste"}}"#
        )
        .into_bytes()
    }

    #[test]
    fn valid_signature_is_accepted() {
        let (key, public) = keypair();
        let body = manifest_json("1.2.3", &"a".repeat(64));
        let sig = STANDARD.encode(key.sign(&body).to_bytes());
        let m = verify_manifest(&body, &sig, &public).expect("válido");
        assert_eq!(m.version, "1.2.3");
    }

    #[test]
    fn tampered_manifest_is_rejected() {
        let (key, public) = keypair();
        let body = manifest_json("1.2.3", &"a".repeat(64));
        let sig = STANDARD.encode(key.sign(&body).to_bytes());
        let tampered = manifest_json("9.9.9", &"a".repeat(64));
        assert_eq!(
            verify_manifest(&tampered, &sig, &public),
            Err(UpdateError::BadSignature)
        );
    }

    #[test]
    fn signature_from_other_key_is_rejected() {
        let (_, public) = keypair();
        let other = SigningKey::from_bytes(&[9u8; 32]);
        let body = manifest_json("1.2.3", &"a".repeat(64));
        let sig = STANDARD.encode(other.sign(&body).to_bytes());
        assert_eq!(
            verify_manifest(&body, &sig, &public),
            Err(UpdateError::BadSignature)
        );
        assert_eq!(
            verify_manifest(&body, "não-é-base64", &public),
            Err(UpdateError::BadSignature)
        );
    }

    #[test]
    fn placeholder_key_disables_updates() {
        let (key, _) = keypair();
        let body = manifest_json("1.2.3", &"a".repeat(64));
        let sig = STANDARD.encode(key.sign(&body).to_bytes());
        assert_eq!(
            verify_manifest(&body, &sig, "UPDATE_PUBLIC_KEY_PLACEHOLDER"),
            Err(UpdateError::NoKey)
        );
    }

    #[test]
    fn rejects_insecure_or_malformed_manifests() {
        let (key, public) = keypair();
        let http = br#"{"version":"1.0.0","url":"http://x/y.exe","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}"#;
        let sig = STANDARD.encode(key.sign(http).to_bytes());
        assert!(matches!(
            verify_manifest(http, &sig, &public),
            Err(UpdateError::BadManifest(_))
        ));
        let bad_hash = manifest_json("1.0.0", "xyz");
        let sig = STANDARD.encode(key.sign(&bad_hash).to_bytes());
        assert!(matches!(
            verify_manifest(&bad_hash, &sig, &public),
            Err(UpdateError::BadManifest(_))
        ));
    }

    #[test]
    fn compares_versions() {
        assert!(is_newer("0.2.0-alpha.4", "0.2.0-alpha.3"));
        assert!(is_newer("0.1.0", "0.0.1"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(is_newer("1.10.0", "1.9.9"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("0.9.0", "1.0.0"));
        assert!(!is_newer("lixo", "1.0.0"));
        assert_eq!(parse_version("2.3.4-beta.1"), Some((2, 3, 4)));
        assert_eq!(parse_version("2"), Some((2, 0, 0)));
        assert!(is_newer("0.2.0-alpha.1", "0.1.2"));
        assert!(is_newer("v0.2.0-alpha.2", "0.2.0-alpha.1"));
        assert!(is_newer("0.2.0-alpha.10", "0.2.0-alpha.9"));
        assert!(is_newer("0.2.0-beta.1", "0.2.0-alpha.3"));
        assert!(is_newer("0.2.0", "0.2.0-alpha.3"));
        assert!(!is_newer("0.2.0-alpha.3", "0.2.0"));
        assert!(!is_newer("0.2.0-alpha.1", "0.2.0-alpha.1"));
        assert!(!is_newer("0.2.0-alpha", "0.2.0-alpha.1"));
    }

    #[test]
    fn evaluates_availability() {
        let m = Manifest {
            version: "9.0.0".into(),
            url: "https://x/y.exe".into(),
            sha256: "a".repeat(64),
            notes: String::new(),
        };
        assert!(matches!(
            evaluate(m.clone(), "0.0.1"),
            CheckOutcome::Available(_)
        ));
        assert!(matches!(
            evaluate(m, "9.0.0"),
            CheckOutcome::UpToDate { .. }
        ));
    }

    #[test]
    fn hash_mismatch_is_rejected_and_match_is_stored() {
        let dir = std::env::temp_dir().join(format!("vellcast-upd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let data = b"instalador";
        let mut m = Manifest {
            version: "1.0.0".into(),
            url: "https://x/y.exe".into(),
            sha256: "0".repeat(64),
            notes: String::new(),
        };
        assert_eq!(
            store_verified(&m, data, &dir),
            Err(UpdateError::HashMismatch)
        );
        m.sha256 = sha256_hex(data);
        let path = store_verified(&m, data, &dir).expect("gravar");
        assert_eq!(std::fs::read(&path).expect("ler"), data);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn hub_evaluate_prevents_loops_and_downgrades() {
        let sha = "b".repeat(64);
        let m = HubManifest {
            version: "0.2.0-alpha.2".into(),
            sha256: sha.clone(),
            size: 100,
            notes: String::new(),
            download_path: "/api/hub/desktop/download".into(),
        };
        assert!(matches!(
            evaluate_hub(m.clone(), "0.2.0-alpha.2", Some(&sha)),
            HubCheckOutcome::UpToDate { .. }
        ));
        assert!(matches!(
            evaluate_hub(m.clone(), "0.2.0-alpha.1", Some(&"c".repeat(64))),
            HubCheckOutcome::Available(_)
        ));
        assert!(matches!(
            evaluate_hub(m.clone(), "0.2.0-alpha.2", Some(&"c".repeat(64))),
            HubCheckOutcome::Available(_)
        ));
        assert!(matches!(
            evaluate_hub(m, "0.2.0-alpha.3", Some(&"c".repeat(64))),
            HubCheckOutcome::UpToDate { .. }
        ));
    }

    #[test]
    fn replace_binary_swaps_atomically() {
        let dir = std::env::temp_dir().join(format!("rdcast-swap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("dir");
        let cur = dir.join("RdCast.exe");
        let staged = dir.join("RdCast.exe.new");
        std::fs::write(&cur, b"old-bin").expect("old");
        std::fs::write(&staged, b"new-bin").expect("new");
        replace_binary(&cur, &staged).expect("swap");
        assert_eq!(std::fs::read(&cur).expect("cur"), b"new-bin");
        assert_eq!(std::fs::read(old_path_for(&cur)).expect("old"), b"old-bin");
        let _ = std::fs::remove_dir_all(dir);
    }
}
