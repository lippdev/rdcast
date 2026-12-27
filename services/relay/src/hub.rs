//! Hub privado do RdCast (`/api/hub/*`).
//!
//! Protegido por uma única chave secreta (`RDCAST_HUB_KEY`), entregue no
//! cabeçalho `Authorization: Bearer <chave>`. Mantém uma sala fixa permanente
//! (`hub.principal`, nunca expirada nem removida por inatividade) e permite
//! criar e gerenciar salas adicionais persistidas no SQLite.
//!
//! Suporta **múltiplas transmissões simultâneas por sala** (até 4): cada
//! transmissor recebe um sub-canal de mídia independente (`stream.<sala>.<id>`)
//! compatível com o protocolo binário v1 sem alterar o transporte nem recodificar.
//! Espectadores assinam apenas as lives que escolherem assistir (lado a lado ou
//! foco único), economizando banda da VPS e decodificação no cliente.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, Path, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use vellcast_protocol::messages::{ErrorCode, Participant};

use crate::api::{ApiError, guest_name};
use crate::room::{LiveRoom, RoomState};
use crate::store::RoomRecord;
use crate::token::Role;
use crate::{Relay, constant_time_eq, metrics, random_id, unix_now};

/// Prefixo exclusivo de salas do Hub privado.
pub const HUB_PREFIX: &str = "hub.";
/// Prefixo dos sub-canais de mídia (multi-live dentro de uma sala do Hub).
pub const STREAM_PREFIX: &str = "stream.";
/// ID fixo da sala principal permanente.
pub const DEFAULT_HUB_ROOM_ID: &str = "hub.principal";
/// Expiração permanente (~ano 2100, cabe com folga em `i64` do SQLite).
pub const PERMANENT_EXPIRES_AT: u64 = 4_102_444_800;
/// Máximo de transmissões simultâneas em uma mesma sala (calibrado p/ 300 Mbps).
pub const MAX_STREAMS_PER_HUB_ROOM: usize = 4;

const MAX_ROOM_NAME: usize = 64;

pub fn is_hub_room(id: &str) -> bool {
    id.starts_with(HUB_PREFIX)
}

pub fn is_stream_room(id: &str) -> bool {
    id.starts_with(STREAM_PREFIX)
}

pub fn stream_room_id(room_id: &str, stream_id: &str) -> String {
    format!("{STREAM_PREFIX}{room_id}.{stream_id}")
}

fn stream_prefix_for(room_id: &str) -> String {
    format!("{STREAM_PREFIX}{room_id}.")
}

/// Garante que a sala principal do Hub exista ao iniciar o relay.
pub fn ensure_default_room(relay: &Relay) {
    if relay.config.hub_key.is_none() {
        return;
    }
    let record = match relay.store.get(DEFAULT_HUB_ROOM_ID) {
        Some(existing) => existing,
        None => {
            let now = unix_now();
            let rec = RoomRecord {
                id: DEFAULT_HUB_ROOM_ID.to_owned(),
                name: relay.config.default_room_name.clone(),
                owner_id: "hub".to_owned(),
                created_at: now,
                expires_at: PERMANENT_EXPIRES_AT,
                max_viewers: relay.config.max_viewers_per_room,
                invites: HashMap::new(),
                revoked: HashMap::new(),
                viewers_revoked_before: 0,
            };
            if let Err(e) = relay.store.insert(rec.clone()) {
                tracing::error!(error = %e, "falha ao criar sala principal do hub");
                return;
            }
            tracing::info!(room = DEFAULT_HUB_ROOM_ID, name = %rec.name, "sala principal do hub criada");
            rec
        }
    };
    if relay.room(&record.id).is_none() {
        let live = Arc::new(relay.new_live_room(&record.id, record.max_viewers));
        relay.insert_room(live);
    }
}

/// Encerra todos os sub-streams de mídia vinculados a uma sala do Hub.
pub fn close_room_streams(relay: &Relay, room_id: &str) {
    let prefix = stream_prefix_for(room_id);
    let ids: Vec<String> = relay
        .live_rooms_matching(|id| id.starts_with(&prefix))
        .into_iter()
        .map(|r| r.id.clone())
        .collect();
    for id in ids {
        relay.close_room(&id, "sala do hub removida");
    }
}

pub fn router(relay: Arc<Relay>) -> Router {
    Router::new()
        .route("/api/hub/activity", post(activity_session))
        .route("/api/hub/rooms", get(list_rooms).post(create_room))
        .route("/api/hub/rooms/{id}", delete(delete_room))
        .route("/api/hub/rooms/{id}/join", post(join_room))
        .route("/api/hub/rooms/{id}/share", post(share_room))
        .route(
            "/api/hub/rooms/{id}/streams/{stream_id}/watch",
            post(watch_stream),
        )
        .route("/api/hub/desktop/latest", get(desktop_latest))
        .route("/api/hub/desktop/download", get(desktop_download))
        .with_state(relay)
}

fn rate_limit(relay: &Relay, peer: SocketAddr, headers: &HeaderMap) -> Result<(), ApiError> {
    if relay.api_limiter.check(relay.client_ip(peer, headers)) {
        Ok(())
    } else {
        metrics::inc(&relay.metrics.rate_limited);
        Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            ErrorCode::RateLimited,
            "muitas requisições",
        ))
    }
}

const ACTIVITY_SCOPE: &str = "discord:hub-viewer";

#[derive(Deserialize)]
struct ActivityRequest {
    instance: String,
}

async fn activity_session(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(req): Json<ActivityRequest>,
) -> Result<Json<String>, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    let denied = || {
        ApiError(
            StatusCode::UNAUTHORIZED,
            ErrorCode::Unauthorized,
            "atividade indisponível",
        )
    };
    let instance = req.instance;
    if relay.config.hub_key.is_none()
        || !crate::pairing::valid_instance_id(&instance)
        || instance == "."
        || instance == ".."
    {
        return Err(denied());
    }
    let bot = std::env::var("VELLCAST_DISCORD_BOT_TOKEN").map_err(|_| denied())?;
    let app = std::env::var("VELLCAST_DISCORD_CLIENT_ID").map_err(|_| denied())?;
    let active = tokio::task::spawn_blocking(move || {
        crate::discord::agent()
            .get(format!(
                "https://discord.com/api/v10/applications/{app}/activity-instances/{instance}"
            ))
            .header("Authorization", format!("Bot {bot}"))
            .call()
            .is_ok_and(|r| r.status() == StatusCode::OK)
    })
    .await
    .unwrap_or(false);
    if !active {
        return Err(denied());
    }
    let (token, _) = relay.signer.issue(
        ACTIVITY_SCOPE,
        Role::Viewer,
        std::time::Duration::from_secs(7200),
        unix_now(),
    );
    Ok(Json(token))
}

fn authorize_viewer(relay: &Relay, headers: &HeaderMap) -> Result<(), ApiError> {
    if relay.config.hub_key.is_some()
        && headers
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer "))
            .and_then(|t| relay.signer.verify(t, unix_now()).ok())
            .is_some_and(|c| c.room == ACTIVITY_SCOPE && c.role == Role::Viewer)
    {
        return Ok(());
    }
    authorize_hub(relay, headers)
}

fn authorize_hub(relay: &Relay, headers: &HeaderMap) -> Result<(), ApiError> {
    let Some(expected) = relay.config.hub_key.as_deref() else {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "hub privado desativado",
        ));
    };
    let given = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or_default();
    if !constant_time_eq(given.as_bytes(), expected.as_bytes()) {
        metrics::inc(&relay.metrics.auth_failures);
        return Err(ApiError(
            StatusCode::UNAUTHORIZED,
            ErrorCode::Unauthorized,
            "chave de acesso do hub inválida ou ausente",
        ));
    }
    Ok(())
}

fn sanitize_room_name(name: &str) -> Result<String, ApiError> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_ROOM_NAME || name.chars().any(char::is_control)
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            ErrorCode::ProtocolError,
            "nome de sala inválido (1 a 64 caracteres, sem caracteres de controle)",
        ));
    }
    Ok(name.to_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubStreamView {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sharer_name: Option<String>,
    pub state: RoomState,
    pub viewers: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubRoomView {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub state: RoomState,
    pub viewers: usize,
    pub max_viewers: usize,
    pub created_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sharer_name: Option<String>,
    pub participants: Vec<Participant>,
    pub streams: Vec<HubStreamView>,
}

fn active_streams(relay: &Relay, room_id: &str) -> Vec<HubStreamView> {
    let prefix = stream_prefix_for(room_id);
    let mut streams: Vec<HubStreamView> = relay
        .live_rooms_matching(|id| id.starts_with(&prefix))
        .into_iter()
        .filter_map(|live| {
            let state = live.state();
            if !matches!(state, RoomState::Live | RoomState::Paused) {
                return None;
            }
            let stream_id = live.id.strip_prefix(&prefix)?.to_owned();
            Some(HubStreamView {
                id: stream_id,
                sharer_name: live.sharer_name(),
                state,
                viewers: live.viewer_count(),
            })
        })
        .collect();
    streams.sort_by(|a, b| a.id.cmp(&b.id));
    streams
}

fn room_view(relay: &Relay, record: &RoomRecord, live: &LiveRoom) -> HubRoomView {
    let presence = live.presence();
    let streams = active_streams(relay, &record.id);
    let has_live = streams.iter().any(|s| s.state == RoomState::Live) || live.is_live();
    let state = if has_live {
        RoomState::Live
    } else if streams.iter().any(|s| s.state == RoomState::Paused) {
        RoomState::Paused
    } else {
        live.state()
    };
    let sharer_name = streams
        .first()
        .and_then(|s| s.sharer_name.clone())
        .or_else(|| live.sharer_name());
    let stream_viewers: usize = streams.iter().map(|s| s.viewers).max().unwrap_or(0);
    HubRoomView {
        id: record.id.clone(),
        name: record.name.clone(),
        is_default: record.id == DEFAULT_HUB_ROOM_ID,
        state,
        viewers: presence.count.max(live.viewer_count()).max(stream_viewers),
        max_viewers: record.max_viewers,
        created_at: record.created_at,
        sharer_name,
        participants: presence.participants,
        streams,
    }
}

fn lookup_hub_room(relay: &Relay, id: &str) -> Result<(RoomRecord, Arc<LiveRoom>), ApiError> {
    if !is_hub_room(id) {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "sala não encontrada",
        ));
    }
    match (relay.store.get(id), relay.room(id)) {
        (Some(r), Some(l)) => Ok((r, l)),
        _ => Err(ApiError(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "sala não encontrada",
        )),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HubOverview {
    pub hub_name: &'static str,
    pub default_room_id: &'static str,
    pub max_rooms: usize,
    pub max_streams_per_room: usize,
    pub max_viewers_per_room: usize,
    pub max_publisher_kbps: u64,
    pub rooms: Vec<HubRoomView>,
}

async fn list_rooms(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<HubOverview>, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_viewer(&relay, &headers)?;
    let mut records: Vec<RoomRecord> = relay
        .store
        .list()
        .into_iter()
        .filter(|r| is_hub_room(&r.id))
        .collect();
    records.sort_by(|a, b| {
        let a_def = a.id == DEFAULT_HUB_ROOM_ID;
        let b_def = b.id == DEFAULT_HUB_ROOM_ID;
        b_def
            .cmp(&a_def)
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });
    let mut rooms = Vec::with_capacity(records.len());
    for record in records {
        if let Some(live) = relay.room(&record.id) {
            rooms.push(room_view(&relay, &record, &live));
        }
    }
    Ok(Json(HubOverview {
        hub_name: "RdCast",
        default_room_id: DEFAULT_HUB_ROOM_ID,
        max_rooms: relay.config.max_hub_rooms,
        max_streams_per_room: MAX_STREAMS_PER_HUB_ROOM,
        max_viewers_per_room: relay.config.max_viewers_per_room,
        max_publisher_kbps: relay.config.max_publisher_kbps,
        rooms,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CreateHubRoom {
    name: String,
    max_viewers: Option<usize>,
}

async fn create_room(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<CreateHubRoom>,
) -> Result<(StatusCode, Json<HubRoomView>), ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_hub(&relay, &headers)?;
    let name = sanitize_room_name(&body.name)?;
    let hub_count = relay
        .store
        .list()
        .iter()
        .filter(|r| is_hub_room(&r.id))
        .count();
    if hub_count >= relay.config.max_hub_rooms || relay.room_count() >= relay.config.max_rooms {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::RoomFull,
            "limite de salas do hub atingido",
        ));
    }
    let max_viewers = body
        .max_viewers
        .unwrap_or(relay.config.max_viewers_per_room)
        .clamp(1, relay.config.max_viewers_per_room);
    let now = unix_now();
    let record = RoomRecord {
        id: format!("{HUB_PREFIX}{}", random_id(9)),
        name,
        owner_id: "hub".to_owned(),
        created_at: now,
        expires_at: PERMANENT_EXPIRES_AT,
        max_viewers,
        invites: HashMap::new(),
        revoked: HashMap::new(),
        viewers_revoked_before: 0,
    };
    let live = Arc::new(relay.new_live_room(&record.id, max_viewers));
    relay.store.insert(record.clone()).map_err(|_| {
        ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::Internal,
            "falha ao criar sala no hub",
        )
    })?;
    relay.insert_room(Arc::clone(&live));
    metrics::inc(&relay.metrics.rooms_created);
    tracing::info!(room = %record.id, name = %record.name, "sala do hub criada");
    Ok((StatusCode::CREATED, Json(room_view(&relay, &record, &live))))
}

async fn delete_room(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_hub(&relay, &headers)?;
    if id == DEFAULT_HUB_ROOM_ID {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            ErrorCode::ProtocolError,
            "a sala principal não pode ser removida",
        ));
    }
    let _ = lookup_hub_room(&relay, &id)?;
    close_room_streams(&relay, &id);
    relay.close_room(&id, "removida no hub");
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HubAccessRequest {
    name: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HubJoined {
    viewer_token: String,
    room: HubRoomView,
}

async fn join_room(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Option<Json<HubAccessRequest>>,
) -> Result<Json<HubJoined>, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_viewer(&relay, &headers)?;
    let (record, live) = lookup_hub_room(&relay, &id)?;
    let body = body.map(|Json(b)| b).unwrap_or_default();
    let name = guest_name(body.name.as_deref())?;
    let now = unix_now();
    let (viewer_token, _) =
        relay
            .signer
            .issue_with(&id, Role::Viewer, relay.config.viewer_token_ttl, now, |c| {
                c.member = true;
                c.name = name;
            });
    Ok(Json(HubJoined {
        viewer_token,
        room: room_view(&relay, &record, &live),
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HubShare {
    stream_id: String,
    stream_room_id: String,
    publisher_token: String,
    ws_path: &'static str,
    room: HubRoomView,
}

/// Abre um novo sub-stream simultâneo dentro da sala do Hub (até 4 por sala).
async fn share_room(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path(id): Path<String>,
    headers: HeaderMap,
    body: Option<Json<HubAccessRequest>>,
) -> Result<Json<HubShare>, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_hub(&relay, &headers)?;
    let (record, live) = lookup_hub_room(&relay, &id)?;
    if active_streams(&relay, &id).len() >= MAX_STREAMS_PER_HUB_ROOM {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            ErrorCode::RoomFull,
            "limite de transmissões simultâneas na sala atingido",
        ));
    }
    let body = body.map(|Json(b)| b).unwrap_or_default();
    let name = guest_name(body.name.as_deref())?;
    let stream_id = random_id(6);
    let target_room = stream_room_id(&id, &stream_id);
    let stream_live = Arc::new(relay.new_live_room(&target_room, record.max_viewers));
    relay.insert_room(stream_live);

    let now = unix_now();
    let (publisher_token, _) = relay.signer.issue_with(
        &target_room,
        Role::Publisher,
        relay.config.publisher_token_ttl,
        now,
        |c| {
            c.handoff = true;
            c.name = name;
        },
    );
    tracing::info!(room = %id, stream = %stream_id, "sub-stream multi-live criado");
    Ok(Json(HubShare {
        stream_id,
        stream_room_id: target_room,
        publisher_token,
        ws_path: "/ws",
        room: room_view(&relay, &record, &live),
    }))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HubWatchStream {
    stream_id: String,
    viewer_token: String,
}

/// Emite um token de espectador exclusivo para um sub-stream específico da sala.
async fn watch_stream(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Path((id, stream_id)): Path<(String, String)>,
    headers: HeaderMap,
    body: Option<Json<HubAccessRequest>>,
) -> Result<Json<HubWatchStream>, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_viewer(&relay, &headers)?;
    let _ = lookup_hub_room(&relay, &id)?;
    if stream_id.is_empty()
        || stream_id.len() > 32
        || !stream_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            ErrorCode::ProtocolError,
            "identificador de stream inválido",
        ));
    }
    let target_room = stream_room_id(&id, &stream_id);
    if relay.room(&target_room).is_none() {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            ErrorCode::RoomNotFound,
            "transmissão não encontrada",
        ));
    }
    let body = body.map(|Json(b)| b).unwrap_or_default();
    let name = guest_name(body.name.as_deref())?;
    let now = unix_now();
    let (viewer_token, _) = relay.signer.issue_with(
        &target_room,
        Role::Viewer,
        relay.config.viewer_token_ttl,
        now,
        |c| {
            c.member = true;
            c.name = name;
        },
    );
    Ok(Json(HubWatchStream {
        stream_id,
        viewer_token,
    }))
}

/// Manifesto servido em `GET /api/hub/desktop/latest` para auto-update do `.exe`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopReleaseManifest {
    pub version: String,
    pub sha256: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub notes: String,
    #[serde(default = "default_download_path")]
    pub download_path: String,
}

fn default_download_path() -> String {
    "/api/hub/desktop/download".to_owned()
}

const DESKTOP_MANIFEST_FILE: &str = "latest.json";
const DESKTOP_BINARY_FILE: &str = "RdCast.exe";

fn updates_dir(relay: &Relay) -> Result<&std::path::Path, ApiError> {
    relay.config.updates_dir.as_deref().ok_or(ApiError(
        StatusCode::NOT_FOUND,
        ErrorCode::RoomNotFound,
        "atualizações do desktop não configuradas",
    ))
}

async fn desktop_latest(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_hub(&relay, &headers)?;
    let dir = updates_dir(&relay)?;
    let manifest_bytes = tokio::fs::read(dir.join(DESKTOP_MANIFEST_FILE))
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::NOT_FOUND,
                ErrorCode::RoomNotFound,
                "nenhuma atualização publicada",
            )
        })?;
    let mut manifest: DesktopReleaseManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|_| {
            ApiError(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::Internal,
                "manifesto de atualização inválido no servidor",
            )
        })?;
    if manifest.version.trim().is_empty()
        || manifest.sha256.len() != 64
        || !manifest.sha256.chars().all(|c| c.is_ascii_hexdigit())
    {
        return Err(ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            ErrorCode::Internal,
            "manifesto de atualização malformado",
        ));
    }
    let meta = tokio::fs::metadata(dir.join(DESKTOP_BINARY_FILE))
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::NOT_FOUND,
                ErrorCode::RoomNotFound,
                "binário da atualização ausente",
            )
        })?;
    manifest.size = meta.len();
    manifest.download_path = default_download_path();
    let mut resp = Json(manifest).into_response();
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

async fn desktop_download(
    State(relay): State<Arc<Relay>>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    rate_limit(&relay, peer, &headers)?;
    authorize_hub(&relay, &headers)?;
    let dir = updates_dir(&relay)?;
    let file = tokio::fs::File::open(dir.join(DESKTOP_BINARY_FILE))
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::NOT_FOUND,
                ErrorCode::RoomNotFound,
                "binário da atualização não encontrado",
            )
        })?;
    let len = file
        .metadata()
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::INTERNAL_SERVER_ERROR,
                ErrorCode::Internal,
                "falha ao ler metadados da atualização",
            )
        })?
        .len();
    let stream = futures_util::stream::try_unfold(file, |mut f| async move {
        let mut buf = vec![0u8; 64 * 1024];
        match f.read(&mut buf).await {
            Ok(0) => Ok(None),
            Ok(n) => {
                buf.truncate(n);
                Ok(Some((Bytes::from(buf), f)))
            }
            Err(e) => Err(e),
        }
    });
    let mut resp = Response::new(Body::from_stream(stream));
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    h.insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_static("attachment; filename=\"RdCast.exe\""),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    if let Ok(v) = HeaderValue::from_str(&len.to_string()) {
        h.insert(header::CONTENT_LENGTH, v);
    }
    Ok(resp)
}
