//! One UDP connection per viewer. Share encoded buffers, never capture or encode per peer.

use super::health::Health;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use bytes::Bytes;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};
use vellcast_protocol::{MAX_MESSAGE_LEN, MessageType, decode, flags};
use webrtc::api::APIBuilder;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::api::media_engine::MediaEngine;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::interceptor::registry::Registry;
use webrtc::media::Sample;
use webrtc::peer_connection::RTCPeerConnection;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState as State;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::rtp_transceiver::rtp_codec::{
    RTCRtpCodecCapability, RTCRtpCodecParameters, RTPCodecType,
};
use webrtc::rtp_transceiver::rtp_sender::RTCRtpSender;
use webrtc::track::track_local::track_local_static_sample::TrackLocalStaticSample;

use super::{PublisherEvent, Shared, Stats};

pub(super) struct Peers {
    peers: HashMap<String, mpsc::Sender<Value>>,
    pub tx: mpsc::Sender<Value>,
    pub rx: mpsc::Receiver<Value>,
}

impl Peers {
    pub fn new() -> Self {
        let (tx, rx) = mpsc::channel(128);
        Self {
            peers: HashMap::new(),
            tx,
            rx,
        }
    }

    pub fn signal(&mut self, shared: &Arc<Shared>, msg: Value) {
        let Some(id) = msg["from"].as_str() else {
            return;
        };
        self.peers.retain(|_, p| !p.is_closed());
        match msg["kind"].as_str() {
            Some("rtc_join") => {
                self.peers.remove(id);
                if self.peers.len() >= 16 {
                    return;
                }
                let (tx, rx) = mpsc::channel(48);
                self.peers.insert(id.to_owned(), tx);
                let out = self.tx.clone();
                let id = id.to_owned();
                let frames = shared.media.subscribe();
                let events = shared.events.clone();
                let stats = shared.stats.clone();
                tokio::spawn(async move {
                    if let Err(e) = serve(id, out, rx, frames, events, stats).await {
                        tracing::warn!(%e, "WebRTC negotiation failed");
                    }
                });
            }
            Some("rtc_leave" | "ws_fallback") => {
                self.peers.remove(id);
            }
            Some("answer" | "ice") => {
                if let Some(p) = self.peers.get(id) {
                    let _ = p.try_send(msg);
                }
            }
            _ => {}
        }
    }
}

fn codec(video: bool, profile: &str) -> RTCRtpCodecCapability {
    if video {
        RTCRtpCodecCapability {
            mime_type: "video/H264".into(),
            clock_rate: 90000,
            sdp_fmtp_line: format!(
                "level-asymmetry-allowed=1;packetization-mode=1;profile-level-id={profile};\
                 x-google-min-bitrate=2000;x-google-start-bitrate=8000;x-google-max-bitrate=20000"
            ),
            ..Default::default()
        }
    } else {
        RTCRtpCodecCapability {
            mime_type: "audio/opus".into(),
            clock_rate: 48000,
            channels: 2,
            sdp_fmtp_line:
                "minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000".into(),
            ..Default::default()
        }
    }
}

async fn serve(
    id: String,
    out: mpsc::Sender<Value>,
    rx: mpsc::Receiver<Value>,
    frames: broadcast::Receiver<Bytes>,
    events: mpsc::Sender<PublisherEvent>,
    stats: Arc<Stats>,
) -> webrtc::error::Result<()> {
    let mut m = MediaEngine::default();
    for (pt, profile) in [(102, "64002a"), (103, "4d002a"), (104, "42e02a"), (111, "")] {
        let video = pt != 111;
        m.register_codec(
            RTCRtpCodecParameters {
                capability: codec(video, profile),
                payload_type: pt,
                ..Default::default()
            },
            if video {
                RTPCodecType::Video
            } else {
                RTPCodecType::Audio
            },
        )?;
    }
    let registry = register_default_interceptors(Registry::new(), &mut m)?;
    let api = APIBuilder::new()
        .with_media_engine(m)
        .with_interceptor_registry(registry)
        .build();
    let pc = api
        .new_peer_connection(RTCConfiguration {
            ice_servers: vec![RTCIceServer {
                urls: vec![
                    "stun:stun.cloudflare.com:3478".into(),
                    "stun:stun.l.google.com:19302".into(),
                ],
                ..Default::default()
            }],
            ..Default::default()
        })
        .await?;
    let result = stream(&pc, id, out, rx, frames, events, stats).await;
    let _ = pc.close().await;
    result
}

async fn feedback(
    sender: Arc<RTCRtpSender>,
    events: mpsc::Sender<PublisherEvent>,
    health: Option<Weak<Mutex<Health>>>,
) {
    let params = sender.get_parameters().await;
    while let Ok((packets, _)) = sender.read_rtcp().await {
        if let Some(peer) = health.as_ref().and_then(Weak::upgrade)
            && let Some(loss) = packets
                .iter()
                .filter_map(|p| {
                    p.as_any()
                        .downcast_ref::<webrtc::rtcp::receiver_report::ReceiverReport>()
                })
                .flat_map(|rr| &rr.reports)
                .filter(|block| params.encodings.iter().any(|e| e.ssrc == block.ssrc))
                .map(|block| block.fraction_lost)
                .max()
        {
            peer.lock().unwrap().report(std::time::Instant::now(), loss);
        }
        if packets.iter().any(|p| {
            p.as_any()
                .is::<webrtc::rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication>()
                || p.as_any()
                    .is::<webrtc::rtcp::payload_feedbacks::full_intra_request::FullIntraRequest>()
        }) {
            let _ = events.try_send(PublisherEvent::KeyframeRequested);
        }
    }
}

async fn stream(
    pc: &RTCPeerConnection,
    id: String,
    out: mpsc::Sender<Value>,
    mut rx: mpsc::Receiver<Value>,
    mut frames: broadcast::Receiver<Bytes>,
    events: mpsc::Sender<PublisherEvent>,
    stats: Arc<Stats>,
) -> webrtc::error::Result<()> {
    let video = Arc::new(TrackLocalStaticSample::new(
        codec(true, "64002a"),
        "screen".into(),
        "rdcast".into(),
    ));
    let audio = Arc::new(TrackLocalStaticSample::new(
        codec(false, ""),
        "audio".into(),
        "rdcast".into(),
    ));
    let health = Arc::new(Mutex::new(Health::default()));
    for track in [&video, &audio] {
        let sender = pc.add_track(track.clone()).await?;
        let receiver = Arc::ptr_eq(track, &video).then(|| Arc::downgrade(&health));
        tokio::spawn(feedback(sender, events.clone(), receiver));
    }
    let (ice_tx, mut ice_rx) = mpsc::channel(48);
    pc.on_ice_candidate(Box::new(move |candidate| {
        if let Some(c) = candidate
            && let Ok(c) = c.to_json()
        {
            let _ = ice_tx.try_send(c);
        }
        Box::pin(async {})
    }));
    let offer = pc.create_offer(None).await?;
    pc.set_local_description(offer.clone()).await?;
    if out
        .send(json!({ "to": id, "kind": "offer", "sdp": offer.sdp }))
        .await
        .is_err()
    {
        return Ok(());
    }
    let mut pending = Vec::new();
    let mut answered = false;
    let mut connected = false;
    let mut waiting = true;
    let mut last = [None, None];
    let deadline = tokio::time::sleep(Duration::from_secs(12));
    tokio::pin!(deadline);
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    loop {
        tokio::select! {
            _ = &mut deadline, if !connected => break,
            _ = tick.tick() => match pc.connection_state() {
                State::Connected if !connected => {
                    tracing::info!(viewer = %id, "WebRTC UDP conectado");
                    connected = true;
                    stats.viewers.register(&health);
                    frames = frames.resubscribe();
                    let _ = events.try_send(PublisherEvent::KeyframeRequested);
                }
                State::Closed | State::Failed => break,
                _ => {}
            },
            Some(c) = ice_rx.recv() => {
                if out
                    .send(json!({ "to": id, "kind": "ice", "candidate": c }))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            msg = rx.recv() => {
                let Some(msg) = msg else { break };
                if let Some(sdp) = msg["sdp"]
                    .as_str()
                    .filter(|_| !answered && msg["kind"] == "answer")
                {
                    pc.set_remote_description(RTCSessionDescription::answer(sdp.to_owned())?)
                        .await?;
                    answered = true;
                    for c in pending.drain(..) {
                        let _ = pc.add_ice_candidate(c).await;
                    }
                } else if msg["kind"] == "ice"
                    && let Ok(c) = serde_json::from_value(msg["candidate"].clone())
                {
                    if answered {
                        let _ = pc.add_ice_candidate(c).await;
                    } else if pending.len() < 48 {
                        pending.push(c);
                    }
                }
            }
            frame = frames.recv(), if connected => {
                let data = match frame {
                    Ok(data) => data,
                    Err(broadcast::error::RecvError::Closed) => break,
                    Err(_) => {
                        // Only this receiver lagged behind the shared broadcast buffer.
                        frames = frames.resubscribe();
                        waiting = true;
                        let _ = events.try_send(PublisherEvent::KeyframeRequested);
                        continue;
                    }
                };
                let Ok((h, data)) = decode(&data, MAX_MESSAGE_LEN) else {
                    continue;
                };
                let is_video = h.kind == MessageType::VideoFrame;
                if is_video && waiting {
                    if h.flags & flags::KEYFRAME == 0 {
                        continue;
                    }
                    waiting = false;
                }
                let previous = last[usize::from(is_video)].replace(h.pts_us);
                let micros = previous.map_or(
                    if is_video { 16_667 } else { 20_000 },
                    |p| h.pts_us.saturating_sub(p).clamp(1_000, 250_000),
                );
                let track = if is_video { &video } else { &audio };
                let size = data.len();
                track
                    .write_sample(&Sample {
                        data,
                        duration: Duration::from_micros(micros),
                        ..Default::default()
                    })
                    .await?;
                stats.messages_sent.fetch_add(1, Ordering::Relaxed);
                stats.bytes_sent.fetch_add(size as u64, Ordering::Relaxed);
            }
        }
    }
    Ok(())
}
