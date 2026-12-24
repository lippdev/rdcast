//! Configuração do relay via variáveis de ambiente (ver `docs/DEPLOYMENT.md`).

use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::time::Duration;

use anyhow::{Context, Result, bail};

/// Tamanho mínimo do segredo HMAC.
pub const MIN_SECRET_LEN: usize = 32;
/// Tamanho mínimo da chave de acesso do Hub privado (`RDCAST_HUB_KEY`).
pub const MIN_HUB_KEY_LEN: usize = 16;

#[derive(Debug, Clone)]
pub struct Config {
    pub bind: SocketAddr,
    /// Segredo HMAC-SHA256 dos tokens. Nunca é registrado em log.
    pub secret: Vec<u8>,
    /// Segredo anterior, aceito só para verificar tokens durante a rotação.
    pub previous_secret: Option<Vec<u8>>,
    /// Banco SQLite das salas (`RDCAST_DB_PATH` / `VELLCAST_DB_PATH`). `None` = memória.
    pub db_path: Option<PathBuf>,
    /// Quando definido, `POST /api/rooms` exige `Authorization: Bearer <chave>`.
    pub create_room_key: Option<String>,
    /// Chave única do Hub privado (`/api/hub/*`, `RDCAST_HUB_KEY`).
    pub hub_key: Option<String>,
    /// Nome da sala fixa padrão criada automaticamente no Hub privado.
    pub default_room_name: String,
    /// Limite de salas simultâneas criadas dentro do Hub privado.
    pub max_hub_rooms: usize,
    /// Usa o último endereço de `X-Forwarded-For` (inserido pelo proxy reverso) como IP do cliente.
    pub trust_proxy: bool,
    pub max_rooms: usize,
    pub max_viewers_per_room: usize,
    pub max_publisher_kbps: u64,
    /// Mensagens na fila de cada espectador antes de descartar as mais antigas.
    pub viewer_queue: usize,
    /// Limite do cache do GOP atual (enviado a novos espectadores).
    pub gop_cache_bytes: usize,
    /// Quadros de vídeo há mais tempo que isso na fila do relay são descartados.
    pub stale_after: Duration,
    /// Tempo que a sala aguarda o transmissor reconectar.
    pub publisher_grace: Duration,
    pub room_ttl: Duration,
    /// Sala sem transmissor e sem espectadores por esse tempo é removida.
    pub room_idle_ttl: Duration,
    pub viewer_token_ttl: Duration,
    pub publisher_token_ttl: Duration,
    pub auth_timeout: Duration,
    pub client_idle_timeout: Duration,
    pub send_timeout: Duration,
    pub keyframe_request_interval: Duration,
    pub cleanup_interval: Duration,
    /// Requisições HTTP por IP: rajada e reposição por segundo.
    pub api_burst: f64,
    pub api_per_sec: f64,
    /// Conexões WebSocket por IP: rajada e reposição por segundo.
    pub ws_burst: f64,
    pub ws_per_sec: f64,
    /// Diretório do player web (S-011) servido em `/` e `/watch`. `None` desativa.
    pub static_dir: Option<PathBuf>,
    /// Diretório de atualizações do app desktop (`/api/hub/desktop/*`).
    /// Padrão: `<pasta do DB>/updates` quando `RDCAST_DB_PATH` está definido.
    pub updates_dir: Option<PathBuf>,
    /// Agrupa as mensagens pendentes de cada espectador em uma única escrita
    /// (`VELLCAST_BATCH_WRITES=0` desliga; usado para comparar no benchmark).
    pub batch_writes: bool,
    /// Modo hospedado (Vellcast Cloud): chave dos tokens de entitlement. `None`
    /// no self-hosting, em que nenhum limite de plano é aplicado (W-013).
    pub cloud_entitlement_key: Option<Vec<u8>>,
}

impl Config {
    /// Valores padrão com o segredo informado (base para testes e para `from_env`).
    pub fn with_secret(secret: Vec<u8>) -> Self {
        Self {
            bind: SocketAddr::from(([127, 0, 0, 1], 8788)),
            secret,
            previous_secret: None,
            db_path: None,
            create_room_key: None,
            hub_key: None,
            default_room_name: "Sala Principal".to_owned(),
            max_hub_rooms: 12,
            trust_proxy: false,
            max_rooms: 1000,
            max_viewers_per_room: 50,
            max_publisher_kbps: 40_000,
            viewer_queue: 256,
            gop_cache_bytes: 8 * 1024 * 1024,
            stale_after: Duration::from_millis(500),
            publisher_grace: Duration::from_secs(30),
            room_ttl: Duration::from_secs(24 * 3600),
            room_idle_ttl: Duration::from_secs(3600),
            viewer_token_ttl: Duration::from_secs(12 * 3600),
            publisher_token_ttl: Duration::from_secs(24 * 3600),
            auth_timeout: Duration::from_secs(5),
            client_idle_timeout: Duration::from_secs(30),
            send_timeout: Duration::from_secs(10),
            keyframe_request_interval: Duration::from_millis(1500),
            cleanup_interval: Duration::from_secs(15),
            api_burst: 30.0,
            api_per_sec: 10.0,
            ws_burst: 20.0,
            ws_per_sec: 5.0,
            static_dir: None,
            updates_dir: None,
            batch_writes: true,
            cloud_entitlement_key: None,
        }
    }

    pub fn from_env() -> Result<Self> {
        let secret = match env_var("RDCAST_RELAY_SECRET", "VELLCAST_RELAY_SECRET") {
            Some(s) if s.len() >= MIN_SECRET_LEN => s.into_bytes(),
            Some(_) => bail!("RDCAST_RELAY_SECRET/VELLCAST_RELAY_SECRET precisa ter pelo menos {MIN_SECRET_LEN} bytes"),
            None if env_flag("RDCAST_RELAY_INSECURE_DEV", "VELLCAST_RELAY_INSECURE_DEV") => {
                tracing::warn!(
                    "modo de desenvolvimento: segredo aleatório; tokens perdem validade ao reiniciar"
                );
                crate::random_bytes::<32>().to_vec()
            }
            None => bail!(
                "defina RDCAST_RELAY_SECRET (>= {MIN_SECRET_LEN} bytes) ou RDCAST_RELAY_INSECURE_DEV=1 para desenvolvimento"
            ),
        };
        let mut c = Self::with_secret(secret);
        c.previous_secret = match env_var("RDCAST_RELAY_SECRET_PREVIOUS", "VELLCAST_RELAY_SECRET_PREVIOUS") {
            Some(s) if s.is_empty() => None,
            Some(s) if s.len() < MIN_SECRET_LEN => bail!(
                "RDCAST_RELAY_SECRET_PREVIOUS precisa ter pelo menos {MIN_SECRET_LEN} bytes"
            ),
            Some(s) => Some(s.into_bytes()),
            None => None,
        };
        c.db_path = env_var("RDCAST_DB_PATH", "VELLCAST_DB_PATH")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from);
        c.bind = env_or("RDCAST_BIND", "VELLCAST_BIND", c.bind)?;
        c.create_room_key = env_var("RDCAST_CREATE_ROOM_KEY", "VELLCAST_CREATE_ROOM_KEY")
            .filter(|k| !k.is_empty());
        c.hub_key = match env_var("RDCAST_HUB_KEY", "VELLCAST_HUB_KEY") {
            Some(k) if k.is_empty() => None,
            Some(k) if k.len() < MIN_HUB_KEY_LEN => {
                bail!("RDCAST_HUB_KEY precisa ter pelo menos {MIN_HUB_KEY_LEN} caracteres")
            }
            Some(k) => Some(k),
            None => None,
        };
        if let Some(name) = env_var("RDCAST_DEFAULT_ROOM_NAME", "VELLCAST_DEFAULT_ROOM_NAME")
            .map(|n| n.trim().to_owned())
            .filter(|n| !n.is_empty() && n.chars().count() <= 64 && !n.chars().any(char::is_control))
        {
            c.default_room_name = name;
        }
        c.max_hub_rooms = env_or("RDCAST_MAX_HUB_ROOMS", "VELLCAST_MAX_HUB_ROOMS", c.max_hub_rooms)?;
        c.trust_proxy = env_flag("RDCAST_TRUST_PROXY", "VELLCAST_TRUST_PROXY");
        c.batch_writes = env_var("RDCAST_BATCH_WRITES", "VELLCAST_BATCH_WRITES").map_or(true, |v| v != "0");
        c.max_rooms = env_or("RDCAST_MAX_ROOMS", "VELLCAST_MAX_ROOMS", c.max_rooms)?;
        c.max_viewers_per_room = env_or("RDCAST_MAX_VIEWERS_PER_ROOM", "VELLCAST_MAX_VIEWERS_PER_ROOM", c.max_viewers_per_room)?;
        c.max_publisher_kbps = env_or("RDCAST_MAX_PUBLISHER_KBPS", "VELLCAST_MAX_PUBLISHER_KBPS", c.max_publisher_kbps)?;
        c.publisher_grace = secs("RDCAST_PUBLISHER_GRACE_SECS", "VELLCAST_PUBLISHER_GRACE_SECS", c.publisher_grace)?;
        c.room_ttl = secs("RDCAST_ROOM_TTL_SECS", "VELLCAST_ROOM_TTL_SECS", c.room_ttl)?;
        c.room_idle_ttl = secs("RDCAST_ROOM_IDLE_TTL_SECS", "VELLCAST_ROOM_IDLE_TTL_SECS", c.room_idle_ttl)?;
        c.viewer_token_ttl = secs("RDCAST_VIEWER_TOKEN_TTL_SECS", "VELLCAST_VIEWER_TOKEN_TTL_SECS", c.viewer_token_ttl)?;
        c.static_dir = static_dir_from_env();
        c.updates_dir = env_var("RDCAST_UPDATES_DIR", "VELLCAST_UPDATES_DIR")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .or_else(|| {
                c.db_path
                    .as_deref()
                    .and_then(|p| p.parent())
                    .filter(|d| !d.as_os_str().is_empty())
                    .map(|d| d.join("updates"))
            });
        c.cloud_entitlement_key = match env_var("RDCAST_CLOUD_ENTITLEMENT_KEY", "VELLCAST_CLOUD_ENTITLEMENT_KEY") {
            Some(k) if k.is_empty() => None,
            Some(k) if k.len() < vellcast_entitlement::MIN_KEY_LEN => bail!(
                "VELLCAST_CLOUD_ENTITLEMENT_KEY precisa ter pelo menos {} bytes",
                vellcast_entitlement::MIN_KEY_LEN
            ),
            Some(k) => Some(k.into_bytes()),
            None => None,
        };
        Ok(c)
    }
}

/// `RDCAST_STATIC_DIR` / `VELLCAST_STATIC_DIR` explícito (vazio desativa) ou a pasta `player`
/// ao lado do executável, quando existir (pacote Windows do MVP).
fn static_dir_from_env() -> Option<PathBuf> {
    match env_var("RDCAST_STATIC_DIR", "VELLCAST_STATIC_DIR") {
        Some(v) if v.is_empty() => None,
        Some(v) => Some(PathBuf::from(v)),
        None => std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(|d| d.join("player")))
            .filter(|d| d.join("index.html").is_file()),
    }
}

fn env_var(primary: &str, legacy: &str) -> Option<String> {
    std::env::var(primary)
        .ok()
        .or_else(|| std::env::var(legacy).ok())
}

fn env_flag(primary: &str, legacy: &str) -> bool {
    env_var(primary, legacy).is_some_and(|v| matches!(v.as_str(), "1" | "true" | "yes"))
}

fn env_or<T: FromStr>(primary: &str, legacy: &str, default: T) -> Result<T>
where
    T::Err: std::fmt::Display,
{
    match env_var(primary, legacy) {
        Some(v) => v
            .parse()
            .map_err(|e| anyhow::anyhow!("{e}"))
            .with_context(|| format!("{primary}/{legacy} inválido")),
        None => Ok(default),
    }
}

fn secs(primary: &str, legacy: &str, default: Duration) -> Result<Duration> {
    Ok(Duration::from_secs(env_or(primary, legacy, default.as_secs())?))
}
