import { insideDiscord } from './discord';
// Tile individual de uma live no modo Multi-Live do RdCast.
// Prioriza WebRTC Direct (UDP, ~20 ms Brasil↔Brasil, <video> nativo sem stutter)
// com sinalização pelo relay e fallback automático para WebSocket + WebCodecs
// quando a conexão direta não entrega imagem.

import { useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';
import { Connection, wsUrl, type ConnectionStatus } from './connection';
import { watchHubStream } from './hub';
import { Player } from './player';
import { MessageType, type Packet } from './protocol';
import { MAX_RTC_BITRATE_BPS, RTC_ICE_SERVERS, tuneSdpForQuality } from './publisher';

export interface TileStats {
  resolution: string | null;
  decodedFps: number;
  bitrateKbps: number;
  latencyMs: number | null;
  rttMs: number | null;
  dropped: number;
  audioSupported: boolean | null;
}

interface StreamTileProps {
  hubKey: string;
  roomId: string;
  streamId: string;
  label: string;
  displayName?: string;
  /** `true` quando há 2+ lives visíveis lado a lado. */
  inGrid: boolean;
  /** `true` se este tile é o dono do áudio ativo. */
  audioActive: boolean;
  /** Gesto do usuário já liberou áudio globalmente. */
  audioUnlocked: boolean;
  volume: number;
  onSelect(): void;
  onSelectAudio(): void;
  onStats?(streamId: string, stats: TileStats): void;
  registerCanvas?(streamId: string, el: HTMLVideoElement | HTMLCanvasElement | null): void;
}

const RTC_FALLBACK_MS = 6000;

export function StreamTile({
  hubKey,
  roomId,
  streamId,
  label,
  displayName,
  inGrid,
  audioActive,
  audioUnlocked,
  volume,
  onSelect,
  onSelectAudio,
  onStats,
  registerCanvas,
}: StreamTileProps) {
  const [token, setToken] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>('conectando');
  const [hasFrame, setHasFrame] = useState(false);
  const [mode, setMode] = useState<'rtc' | 'ws'>(
    !insideDiscord() && typeof RTCPeerConnection !== 'undefined' ? 'rtc' : 'ws',
  );

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playerRef = useRef<Player | null>(null);
  const modeRef = useRef<'rtc' | 'ws'>(mode);
  const audioActiveRef = useRef(audioActive);
  const audioUnlockedRef = useRef(audioUnlocked);
  const volumeRef = useRef(volume);
  const onStatsRef = useRef(onStats);
  modeRef.current = mode;
  audioActiveRef.current = audioActive;
  audioUnlockedRef.current = audioUnlocked;
  volumeRef.current = volume;
  onStatsRef.current = onStats;

  useEffect(() => {
    const el = mode === 'rtc' ? videoRef.current : canvasRef.current;
    registerCanvas?.(streamId, el);
    return () => registerCanvas?.(streamId, null);
  }, [streamId, mode, registerCanvas]);

  // Busca token de espectador apenas para este sub-stream.
  useEffect(() => {
    let cancelled = false;
    let retry: number | undefined;
    async function connect() {
      try {
        const res = await watchHubStream(hubKey, roomId, streamId, displayName);
        if (!cancelled) setToken(res.viewerToken);
      } catch {
        if (cancelled) return;
        if (insideDiscord()) {
          setStatus('reconectando');
          retry = window.setTimeout(connect, 3000);
        } else {
          setStatus('encerrado');
        }
      }
    }
    void connect();
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
    };
  }, [hubKey, roomId, streamId, displayName]);

  // Abre sinalização WebSocket + WebRTC Direct UDP (com fallback automático para WebCodecs/WS).
  useEffect(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video || !token) return;

    let conn: Connection | null = null;
    let pc: RTCPeerConnection | null = null;
    let pendingIce: RTCIceCandidateInit[] = [];
    let fallbackTimer: number | undefined;
    let fallbackRequested = false;
    let videoInit: Packet | undefined;
    let audioInit: Packet | undefined;
    let prevBytes = 0;
    let prevStatsAt = 0;
    const activity = insideDiscord();
    const rtcSupported = !activity && typeof RTCPeerConnection !== 'undefined';

    setHasFrame(false);
    setMode(rtcSupported ? 'rtc' : 'ws');

    const player = new Player(canvas, {
      activity,
      serverToLocalMs: (us) => conn?.serverToLocalMs(us) ?? null,
      requestKeyframe: () => conn?.requestKeyframe(),
      onFrameRendered: () => {
        if (modeRef.current === 'ws') setHasFrame(true);
      },
    });
    player.setVolume(audioActiveRef.current && audioUnlockedRef.current ? volumeRef.current : 0);
    if (audioActiveRef.current && audioUnlockedRef.current) {
      void player.enableAudio();
    }
    playerRef.current = player;

    const closeRtc = () => {
      window.clearTimeout(fallbackTimer);
      video.onloadeddata = video.onresize = null;
      pendingIce = [];
      if (pc) {
        try {
          pc.close();
        } catch {
          // Ignora.
        }
        pc = null;
      }
      if (video.srcObject) {
        video.srcObject = null;
      }
    };

    const triggerWsFallback = () => {
      if (fallbackRequested) return;
      fallbackRequested = true;
      closeRtc();
      modeRef.current = 'ws';
      setMode('ws');
      setHasFrame(false);
      if (videoInit) player.handle(videoInit);
      if (audioInit) player.handle(audioInit);
      conn?.sendSignal({ kind: 'ws_fallback' });
      conn?.requestKeyframe();
    };

    const waitForVideo = () => {
      window.clearTimeout(fallbackTimer);
      fallbackTimer = window.setTimeout(triggerWsFallback, RTC_FALLBACK_MS);
    };

    const startRtcJoin = () => {
      setHasFrame(false);
      videoInit = audioInit = undefined;
      if (!rtcSupported || fallbackRequested) {
        conn?.sendSignal({ kind: 'ws_fallback' });
        return;
      }
      closeRtc();
      modeRef.current = 'rtc';
      setMode('rtc');
      conn?.sendSignal({ kind: 'rtc_join' });
      waitForVideo();
    };

    const handleSignal = async (payload: Uint8Array) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(new TextDecoder().decode(payload)) as Record<string, unknown>;
      } catch {
        return;
      }
      const kind = typeof msg.kind === 'string' ? msg.kind : null;
      if (!kind || fallbackRequested) return;

      if (kind === 'offer' && typeof msg.sdp === 'string') {
        const earlyIce = pc ? [] : pendingIce;
        closeRtc();
        pendingIce = earlyIce;
        setHasFrame(false);
        waitForVideo();
        const nextPc = new RTCPeerConnection({
          iceServers: RTC_ICE_SERVERS,
          bundlePolicy: 'max-bundle',
          rtcpMuxPolicy: 'require',
        });
        pc = nextPc;

        const remoteStream = new MediaStream();
        // A track (especially audio) can arrive before the first decodable image.
        video.onloadeddata = video.onresize = () => {
          if (pc !== nextPc || !video.videoWidth || video.readyState < 2) return;
          window.clearTimeout(fallbackTimer);
          setHasFrame(true);
        };
        nextPc.ontrack = (ev) => {
          if (pc !== nextPc) return;
          remoteStream.addTrack(ev.track);
          if (video.srcObject !== remoteStream) video.srcObject = remoteStream;
          video.muted = !(audioActiveRef.current && audioUnlockedRef.current);
          video.volume = volumeRef.current;
          void video.play().catch((err) => {
            if (pc !== nextPc || err.name !== 'NotAllowedError') return;
            // Uma tentativa antiga não pode silenciar um play() posterior que já iniciou.
            if (video.paused) {
              video.muted = true;
              void video.play().catch(() => undefined);
            }
          });
        };

        nextPc.onicecandidate = (ev) => {
          if (pc === nextPc && ev.candidate) {
            conn?.sendSignal({ kind: 'ice', candidate: ev.candidate.toJSON() });
          }
        };

        nextPc.onconnectionstatechange = () => {
          if (pc === nextPc && nextPc.connectionState === 'failed') {
            triggerWsFallback();
          }
        };

        try {
          await nextPc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
          if (pc !== nextPc) return;
          for (const cand of pendingIce.splice(0)) {
            await nextPc.addIceCandidate(cand).catch(() => undefined);
          }
          const answer = await nextPc.createAnswer();
          const tunedAnswer = answer.sdp
            ? tuneSdpForQuality(answer.sdp, MAX_RTC_BITRATE_BPS)
            : answer.sdp;
          await nextPc.setLocalDescription({ type: 'answer', sdp: tunedAnswer });
          if (pc === nextPc) conn?.sendSignal({ kind: 'answer', sdp: tunedAnswer });
        } catch {
          if (pc === nextPc) triggerWsFallback();
        }
        return;
      }

      if (kind === 'ice' && msg.candidate && typeof msg.candidate === 'object') {
        const cand = msg.candidate as RTCIceCandidateInit;
        if (pc?.remoteDescription) {
          await pc.addIceCandidate(cand).catch(() => undefined);
        } else {
          pendingIce.push(cand);
        }
      }
    };

    conn = new Connection(
      { url: wsUrl(), viewerToken: token, liveEdge: activity || undefined },
      {
        onPacket: (p) => {
          if (p.header.type === MessageType.Signal) {
            void handleSignal(p.payload);
            return;
          }
          // Other viewers can be on WS while this viewer negotiates UDP.
          // Keep only codec configuration so fallback can decode the next IDR.
          if (p.header.type === MessageType.VideoInit) videoInit = p;
          if (p.header.type === MessageType.AudioInit) audioInit = p;
          if (modeRef.current === 'ws') {
            player.handle(p);
          }
        },
        onConnected: () => {
          player.reset();
          startRtcJoin();
        },
        onStatus: (s) => setStatus(s),
      },
    );

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      if (modeRef.current === 'rtc' && pc) {
        void pc.getStats().then((report) => {
          let width = video.videoWidth || 0;
          let height = video.videoHeight || 0;
          let fps = 0;
          let bytesReceived = 0;
          let dropped = 0;
          let rttMs: number | null = null;
          let jitterMs: number | null = null;

          report.forEach((stat) => {
            if (stat.type === 'inbound-rtp' && (stat as RTCInboundRtpStreamStats).kind === 'video') {
              const s = stat as RTCInboundRtpStreamStats & {
                frameWidth?: number;
                frameHeight?: number;
                framesPerSecond?: number;
                framesDropped?: number;
                jitterBufferDelay?: number;
                jitterBufferEmittedCount?: number;
              };
              if (s.frameWidth) width = s.frameWidth;
              if (s.frameHeight) height = s.frameHeight;
              if (typeof s.framesPerSecond === 'number') fps = s.framesPerSecond;
              bytesReceived += s.bytesReceived ?? 0;
              dropped = s.framesDropped ?? 0;
              if (s.jitterBufferDelay && s.jitterBufferEmittedCount) {
                jitterMs = (s.jitterBufferDelay / s.jitterBufferEmittedCount) * 1000;
              }
            } else if (stat.type === 'candidate-pair') {
              const p = stat as RTCIceCandidatePairStats;
              if (p.state === 'succeeded' && typeof p.currentRoundTripTime === 'number') {
                rttMs = p.currentRoundTripTime * 1000;
              }
            }
          });

          const now = performance.now();
          let bitrateKbps = 0;
          if (prevStatsAt > 0 && now > prevStatsAt && bytesReceived >= prevBytes) {
            bitrateKbps = ((bytesReceived - prevBytes) * 8) / (now - prevStatsAt);
          }
          prevBytes = bytesReceived;
          prevStatsAt = now;

          onStatsRef.current?.(streamId, {
            resolution: width > 0 && height > 0 ? `${width}×${height} UDP` : null,
            decodedFps: fps,
            bitrateKbps,
            latencyMs: jitterMs !== null && rttMs !== null ? rttMs / 2 + jitterMs : rttMs,
            rttMs,
            dropped,
            audioSupported: true,
          });
        }).catch(() => undefined);
        return;
      }

      const st = player.stats;
      const init = player.videoInit;
      onStatsRef.current?.(streamId, {
        resolution: init ? `${init.codedWidth}×${init.codedHeight}@${init.framerate}` : null,
        decodedFps: st.decoded.rate(),
        bitrateKbps: (st.bytes.sumPerSecond() * 8) / 1000,
        latencyMs: player.latencySummary().p95,
        rttMs: conn?.rttMs() ?? null,
        dropped: st.framesDropped,
        audioSupported: player.audioSupported,
      });
    }, 1000);

    return () => {
      window.clearInterval(timer);
      conn?.sendSignal({ kind: 'rtc_leave' });
      closeRtc();
      conn?.close();
      player.close();
      playerRef.current = null;
    };
  }, [token, streamId]);

  // Atualiza áudio/volume dinamicamente em ambos os modos (WebRTC <video> e fallback WebCodecs).
  useEffect(() => {
    const video = videoRef.current;
    if (video) {
      video.volume = volume;
      video.muted = !(audioActive && audioUnlocked);
      if (audioActive && audioUnlocked && video.srcObject) {
        void video.play().catch(() => undefined);
      }
    }
    const player = playerRef.current;
    if (!player) return;
    player.setVolume(audioActive && audioUnlocked ? volume : 0);
    if (audioActive && audioUnlocked) {
      void player.enableAudio();
    }
  }, [audioActive, audioUnlocked, volume]);

  return (
    <div
      className={`stream-tile ${inGrid ? 'is-grid' : 'is-single'}`}
      role="button"
      tabIndex={0}
      aria-label={inGrid ? `Assistir somente ${label}` : `Live de ${label}`}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
    >
      <video ref={videoRef} className="stage-media" playsInline autoPlay hidden={mode !== 'rtc'} />
      <canvas ref={canvasRef} className="stage-media" hidden={mode !== 'ws'} />

      {!hasFrame && (
        <div className="tile-loading">
          <span>{status === 'conectado' ? `Carregando imagem de ${label}…` : `Conectando a ${label}…`}</span>
        </div>
      )}

      {inGrid && (
        <div className="tile-bar">
          <span className="tile-label">
            <span className="dot-y" />
            <span>{label}</span>
          </span>
          <button
            type="button"
            className={`tile-audio-btn ${audioActive && audioUnlocked ? 'active' : ''}`}
            title={audioActive && audioUnlocked ? 'Áudio ativo nesta live' : `Ouvir áudio de ${label}`}
            onClick={(e) => {
              e.stopPropagation();
              onSelectAudio();
            }}
          >
            {audioActive && audioUnlocked ? (
              <Volume2 size={13} strokeWidth={2} />
            ) : (
              <VolumeX size={13} strokeWidth={2} />
            )}
            <span>{audioActive && audioUnlocked ? 'Áudio' : 'Mudo'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
