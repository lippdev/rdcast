//! Testes de integração do Hub privado do RdCast (`/api/hub/*`).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::net::SocketAddr;
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use vellcast_relay::Relay;
use vellcast_relay::config::Config;
use vellcast_relay::hub::DEFAULT_HUB_ROOM_ID;
use vellcast_relay::store_sqlite::SqliteStore;

const SECRET: &[u8] = b"hub-test-secret-hub-test-secret-xx";
const HUB_KEY: &str = "minha-chave-secreta-rdcast-2026";

async fn req(
    addr: SocketAddr,
    method: &str,
    path: &str,
    auth: Option<&str>,
    body: Option<&str>,
) -> (u16, String) {
    let mut s = TcpStream::connect(addr).await.unwrap();
    let payload = body.unwrap_or("");
    let auth_line = auth
        .map(|k| format!("Authorization: Bearer {k}\r\n"))
        .unwrap_or_default();
    let ct = if body.is_some() {
        "Content-Type: application/json\r\n"
    } else {
        ""
    };
    let raw_req = format!(
        "{method} {path} HTTP/1.1\r\nHost: test\r\nConnection: close\r\n{auth_line}{ct}Content-Length: {}\r\n\r\n{payload}",
        payload.len()
    );
    s.write_all(raw_req.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, resp_body) = text.split_once("\r\n\r\n").unwrap();
    let status = head.lines().next().unwrap()[9..12].parse().unwrap();
    (status, resp_body.to_owned())
}

async fn start_hub() -> SocketAddr {
    let mut config = Config::with_secret(SECRET.to_vec());
    config.hub_key = Some(HUB_KEY.to_owned());
    let store = Arc::new(SqliteStore::open_in_memory().unwrap());
    let relay = Relay::with_store(config, store);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(vellcast_relay::serve(Arc::clone(&relay), listener));
    addr
}

#[tokio::test]
async fn hub_requires_key_and_exposes_default_room() {
    let addr = start_hub().await;
    let (status, _) = req(addr, "GET", "/api/hub/rooms", None, None).await;
    assert_eq!(status, 401);
    let (status, _) = req(addr, "GET", "/api/hub/rooms", Some("errada"), None).await;
    assert_eq!(status, 401);

    let (status, body) = req(addr, "GET", "/api/hub/rooms", Some(HUB_KEY), None).await;
    assert_eq!(status, 200);
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json["hubName"], "RdCast");
    assert_eq!(json["defaultRoomId"], DEFAULT_HUB_ROOM_ID);
    let rooms = json["rooms"].as_array().unwrap();
    assert_eq!(rooms.len(), 1);
    assert_eq!(rooms[0]["id"], DEFAULT_HUB_ROOM_ID);
    assert_eq!(rooms[0]["isDefault"], true);
}

#[tokio::test]
async fn hub_can_create_join_share_and_delete_extra_rooms() {
    let addr = start_hub().await;
    // Não permite remover a sala principal.
    let (status, _) = req(
        addr,
        "DELETE",
        &format!("/api/hub/rooms/{DEFAULT_HUB_ROOM_ID}"),
        Some(HUB_KEY),
        None,
    )
    .await;
    assert_eq!(status, 400);

    // Cria uma segunda sala.
    let (status, body) = req(
        addr,
        "POST",
        "/api/hub/rooms",
        Some(HUB_KEY),
        Some(r#"{"name":"CS2 Ranked"}"#),
    )
    .await;
    assert_eq!(status, 201);
    let created: serde_json::Value = serde_json::from_str(&body).unwrap();
    let room_id = created["id"].as_str().unwrap().to_owned();
    assert!(room_id.starts_with("hub."));
    assert_eq!(created["isDefault"], false);

    // Pede token de espectador e de transmissor.
    let (status, join_body) = req(
        addr,
        "POST",
        &format!("/api/hub/rooms/{room_id}/join"),
        Some(HUB_KEY),
        Some(r#"{"name":"Lipp"}"#),
    )
    .await;
    assert_eq!(status, 200);
    let joined: serde_json::Value = serde_json::from_str(&join_body).unwrap();
    assert!(joined["viewerToken"].as_str().unwrap().starts_with("v1."));

    let (status, share_body) = req(
        addr,
        "POST",
        &format!("/api/hub/rooms/{room_id}/share"),
        Some(HUB_KEY),
        Some(r#"{"name":"Lipp"}"#),
    )
    .await;
    assert_eq!(status, 200);
    let shared: serde_json::Value = serde_json::from_str(&share_body).unwrap();
    assert!(
        shared["publisherToken"]
            .as_str()
            .unwrap()
            .starts_with("v1.")
    );
    let stream_id = shared["streamId"].as_str().unwrap().to_owned();
    assert!(!stream_id.is_empty());

    // Emite token de espectador para esse sub-stream específico (multi-live).
    let (status, watch_body) = req(
        addr,
        "POST",
        &format!("/api/hub/rooms/{room_id}/streams/{stream_id}/watch"),
        Some(HUB_KEY),
        Some(r#"{"name":"Lucas"}"#),
    )
    .await;
    assert_eq!(status, 200);
    let watched: serde_json::Value = serde_json::from_str(&watch_body).unwrap();
    assert_eq!(watched["streamId"], stream_id);
    assert!(watched["viewerToken"].as_str().unwrap().starts_with("v1."));

    // Segundo transmissor na mesma sala consegue abrir outro sub-stream simultâneo.
    let (status, share2_body) = req(
        addr,
        "POST",
        &format!("/api/hub/rooms/{room_id}/share"),
        Some(HUB_KEY),
        Some(r#"{"name":"Lucas"}"#),
    )
    .await;
    assert_eq!(status, 200);
    let shared2: serde_json::Value = serde_json::from_str(&share2_body).unwrap();
    assert_ne!(shared2["streamId"], stream_id);

    // Remove a sala extra.
    let (status, _) = req(
        addr,
        "DELETE",
        &format!("/api/hub/rooms/{room_id}"),
        Some(HUB_KEY),
        None,
    )
    .await;
    assert_eq!(status, 204);
}

#[tokio::test]
async fn hub_serves_authenticated_desktop_updates() {
    let dir = std::env::temp_dir().join(format!("rdcast-upd-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();

    let mut config = Config::with_secret(SECRET.to_vec());
    config.hub_key = Some(HUB_KEY.to_owned());
    config.updates_dir = Some(dir.clone());
    let store = Arc::new(SqliteStore::open_in_memory().unwrap());
    let relay = Relay::with_store(config, store);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(vellcast_relay::serve(Arc::clone(&relay), listener));

    // Sem chave: 401.
    let (status, _) = req(addr, "GET", "/api/hub/desktop/latest", None, None).await;
    assert_eq!(status, 401);
    let (status, _) = req(addr, "GET", "/api/hub/desktop/download", None, None).await;
    assert_eq!(status, 401);

    // Sem atualização publicada: 404.
    let (status, _) = req(addr, "GET", "/api/hub/desktop/latest", Some(HUB_KEY), None).await;
    assert_eq!(status, 404);

    // Publica manifesto + binário de teste.
    let payload = b"MZ-fake-rdcast-exe-payload";
    std::fs::write(dir.join("RdCast.exe"), payload).unwrap();
    let sha = "a".repeat(64);
    let manifest = format!(
        r#"{{"version":"0.2.0-alpha.2","sha256":"{sha}","notes":"WebRTC UDP + auto-update"}}"#
    );
    std::fs::write(dir.join("latest.json"), manifest).unwrap();

    let (status, body) = req(addr, "GET", "/api/hub/desktop/latest", Some(HUB_KEY), None).await;
    assert_eq!(status, 200);
    let json: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(json["version"], "0.2.0-alpha.2");
    assert_eq!(json["sha256"], sha);
    assert_eq!(json["size"], payload.len() as u64);
    assert_eq!(json["downloadPath"], "/api/hub/desktop/download");

    let (status, bin) = req(
        addr,
        "GET",
        "/api/hub/desktop/download",
        Some(HUB_KEY),
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(bin.as_bytes(), payload);

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn activity_is_viewer_only() {
    use vellcast_relay::token::{Role, TokenSigner};
    let addr = start_hub().await;
    let (token, _) = TokenSigner::new(SECRET).issue(
        "discord:hub-viewer",
        Role::Viewer,
        std::time::Duration::from_secs(60),
        vellcast_relay::unix_now(),
    );
    let rooms = "/api/hub/rooms";
    assert_eq!(req(addr, "GET", rooms, Some(&token), None).await.0, 200);
    assert_eq!(
        req(
            addr,
            "POST",
            rooms,
            Some(&token),
            Some(r#"{"name":"Teste"}"#)
        )
        .await
        .0,
        401
    );
    assert_eq!(
        req(
            addr,
            "POST",
            "/api/hub/activity",
            None,
            Some(r#"{"instance":".."}"#)
        )
        .await
        .0,
        401
    );
}
