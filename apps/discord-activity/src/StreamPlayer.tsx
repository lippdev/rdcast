import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Activity, Maximize2, Minimize2, PictureInPicture2, Volume2, VolumeX } from 'lucide-react';
import { Connection, wsUrl, type ConnectionStatus } from './connection';
import { Player } from './player';
import type { ErrorCode, Presence } from './protocol';
import { friendlyError } from './watch';

interface Stats {
  resolution: string | null;
  decodedFps: number;
  bitrateKbps: number;
  latencyMs: number | null;
  rttMs: number | null;
  dropped: number;
  videoSupported: boolean | null;
  audioSupported: boolean | null;
}

export const STATUS_LABEL: Record<ConnectionStatus, string> = {
  conectando: 'Conectando…',
  conectado: 'Ao vivo',
  reconectando: 'Reconectando…',
  aguardando: 'Aguardando transmissão',
  encerrado: 'Desconectado',
};

const fmt = (v: number | null | undefined, digits = 0) => (v == null ? '—' : v.toFixed(digits));
const HUD_IDLE_MS = 2400;

export interface StreamPlayerProps {
  /** Token de espectador; trocar o valor reconecta com o novo token. */
  token: string;
  /** Mensagem fixa exibida sobre o vídeo (ex.: falha antes de conectar). */
  notice?: string | null;
  /** HUD superior embutido no player (aparece no hover igual YouTube). */
  topHud?: ReactNode;
  /** Mantém o HUD visível enquanto um popover externo estiver aberto. */
  forceHudVisible?: boolean;
  /** Conteúdo central limpo quando a sala está aguardando transmissão. */
  emptyAction?: ReactNode;
  /** Erro fatal do relay (token expirado, sala encerrada…). */
  onFatal?(code: ErrorCode): void;
  onStatus?(status: ConnectionStatus): void;
  /** Participantes ativos da sala (mensagem `Presence` do relay). */
  onPresence?(presence: Presence): void;
  /** Quem compartilha agora (`null` quando o transmissor não informou um nome). */
  onSharer?(name: string | null): void;
}

/** Player cinema edge-to-edge com comandos embutidos no hover (estilo YouTube). */
export function StreamPlayer({
  token,
  notice,
  topHud,
  forceHudVisible = false,
  emptyAction,
  onFatal,
  onStatus,
  onPresence,
  onSharer,
}: StreamPlayerProps) {
  const [status, setStatus] = useState<{ s: ConnectionStatus; detail?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [stats, setStats] = useState<Stats | null>(null);
  const [showStats, setShowStats] = useState(false);
  const [audioOn, setAudioOn] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [hudVisible, setHudVisible] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pipVideoRef = useRef<HTMLVideoElement>(null);
  const pipStreamRef = useRef<MediaStream | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<Player | null>(null);
  const volumeRef = useRef(volume);
  const audioRef = useRef(audioOn);
  const hudTimerRef = useRef<number | undefined>(undefined);
  const pinnedRef = useRef(false);
  const callbacks = useRef({ onFatal, onStatus, onPresence, onSharer });
  callbacks.current = { onFatal, onStatus, onPresence, onSharer };

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  useEffect(() => {
    const video = pipVideoRef.current;
    if (!video) return;
    const onEnter = () => setIsPip(true);
    const onLeave = () => {
      setIsPip(false);
      pipStreamRef.current?.getTracks().forEach((t) => t.stop());
      pipStreamRef.current = null;
      video.srcObject = null;
    };
    video.addEventListener('enterpictureinpicture', onEnter);
    video.addEventListener('leavepictureinpicture', onLeave);
    return () => {
      video.removeEventListener('enterpictureinpicture', onEnter);
      video.removeEventListener('leavepictureinpicture', onLeave);
      if (document.pictureInPictureElement === video) {
        void document.exitPictureInPicture().catch(() => undefined);
      }
      pipStreamRef.current?.getTracks().forEach((t) => t.stop());
      pipStreamRef.current = null;
    };
  }, []);

  useEffect(() => {
    return () => window.clearTimeout(hudTimerRef.current);
  }, []);

  const revealHud = useCallback(() => {
    setHudVisible(true);
    window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => {
      if (!pinnedRef.current) setHudVisible(false);
    }, HUD_IDLE_MS);
  }, []);

  const hideHudNow = useCallback(() => {
    window.clearTimeout(hudTimerRef.current);
    if (!pinnedRef.current) setHudVisible(false);
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !token) return;
    let conn: Connection | null = null;
    const player = new Player(canvas, {
      serverToLocalMs: (us) => conn?.serverToLocalMs(us) ?? null,
      requestKeyframe: () => conn?.requestKeyframe(),
    });
    player.setVolume(volumeRef.current);
    if (audioRef.current) void player.enableAudio();
    playerRef.current = player;
    setError(null);
    conn = new Connection(
      { url: wsUrl(), viewerToken: token },
      {
        onPacket: (p) => player.handle(p),
        onConnected: () => {
          setError(null);
          player.reset();
        },
        onStatus: (s, detail) => {
          setStatus({ s, detail });
          callbacks.current.onStatus?.(s);
        },
        onShare: (info) => {
          if (info.handoff) player.reset();
          callbacks.current.onSharer?.(info.name ?? null);
        },
        onError: (code, _message, fatal) => {
          if (!fatal) return;
          setError(friendlyError(code));
          callbacks.current.onFatal?.(code);
        },
        onPresence: (presence) => callbacks.current.onPresence?.(presence),
      },
    );

    const timer = window.setInterval(() => {
      if (document.hidden) return;
      const st = player.stats;
      const init = player.videoInit;
      setStats({
        resolution: init ? `${init.codedWidth}×${init.codedHeight}@${init.framerate}` : null,
        decodedFps: st.decoded.rate(),
        bitrateKbps: (st.bytes.sumPerSecond() * 8) / 1000,
        latencyMs: player.latencySummary().p95,
        rttMs: conn?.rttMs() ?? null,
        dropped: st.framesDropped,
        videoSupported: player.videoSupported,
        audioSupported: player.audioSupported,
      });
    }, 1000);

    return () => {
      window.clearInterval(timer);
      conn?.close();
      player.close();
      playerRef.current = null;
    };
  }, [token]);

  const enableAudio = useCallback(() => {
    setAudioOn(true);
    audioRef.current = true;
    void playerRef.current?.enableAudio();
  }, []);

  const changeVolume = (v: number) => {
    setVolume(v);
    volumeRef.current = v;
    playerRef.current?.setVolume(v);
    if (v > 0 && !audioRef.current) {
      setAudioOn(true);
      audioRef.current = true;
      void playerRef.current?.enableAudio();
    }
  };

  const fullscreen = () => {
    const el = containerRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else el.requestFullscreen().catch(() => setError('Tela cheia bloqueada neste ambiente.'));
  };

  const pipSupported =
    typeof document !== 'undefined' &&
    'pictureInPictureEnabled' in document &&
    document.pictureInPictureEnabled;

  const togglePip = async () => {
    const canvas = canvasRef.current;
    const video = pipVideoRef.current;
    if (!canvas || !video || !pipSupported) return;
    try {
      if (document.pictureInPictureElement === video) {
        await document.exitPictureInPicture();
        return;
      }
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      }
      if (canvas.width < 2 || canvas.height < 2) {
        setError('Aguarde a imagem da live aparecer para abrir o PiP.');
        return;
      }
      pipStreamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = canvas.captureStream(60);
      pipStreamRef.current = stream;
      video.srcObject = stream;
      await video.play();
      await video.requestPictureInPicture();
    } catch {
      setError('Não foi possível abrir o Picture-in-Picture neste navegador.');
    }
  };

  const showEmpty = !notice && !error && Boolean(emptyAction) && status?.s !== 'conectado';
  const overlay =
    notice ??
    error ??
    (!showEmpty && status && status.s !== 'conectado'
      ? `${STATUS_LABEL[status.s]}${status.detail ? ` — ${status.detail}` : ''}`
      : null);
  const unsupported = stats?.videoSupported === false;
  const isLive = status?.s === 'conectado';
  const hudShown = hudVisible || showStats || forceHudVisible;

  return (
    <div
      ref={containerRef}
      className={`player-surface ${isLive ? 'hud-live' : 'hud-idle'} ${hudShown ? 'hud-visible' : ''}`}
      onPointerMove={revealHud}
      onPointerEnter={revealHud}
      onPointerLeave={hideHudNow}
      onFocus={() => {
        pinnedRef.current = true;
        setHudVisible(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          pinnedRef.current = false;
          revealHud();
        }
      }}
    >
      <canvas ref={canvasRef} className={`stage-media ${showEmpty ? 'hidden' : ''}`} />
      <video ref={pipVideoRef} className="pip-sink" muted playsInline aria-hidden="true" />

      {isPip && (
        <div className="pip-placeholder">
          <PictureInPicture2 size={24} strokeWidth={1.8} />
          <span>Assistindo em Picture-in-Picture</span>
          <button type="button" className="btn-surface" onClick={() => void togglePip()}>
            Voltar para esta janela
          </button>
        </div>
      )}

      {/* HUD superior embutido (só aparece no hover) */}
      {topHud && (
        <div
          className="hud-layer hud-top"
          onPointerEnter={() => {
            pinnedRef.current = true;
            setHudVisible(true);
          }}
          onPointerLeave={() => {
            pinnedRef.current = false;
            revealHud();
          }}
        >
          {topHud}
        </div>
      )}

      {/* Estado vazio centralizado sem barras nem bordas */}
      <AnimatePresence>
        {showEmpty && (
          <motion.div
            key="empty"
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.97 }}
            transition={{ duration: 0.18, ease: [0.23, 1, 0.32, 1] }}
            className="stage-empty-wrap"
          >
            {emptyAction}
          </motion.div>
        )}
        {overlay && (
          <motion.div
            key="overlay"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.18, ease: [0.23, 1, 0.32, 1] }}
            className={`watch-overlay ${notice || error ? 'error' : ''}`}
          >
            {overlay}
          </motion.div>
        )}
      </AnimatePresence>

      {unsupported && (
        <div className="watch-overlay error">
          Este ambiente não decodifica H.264 via WebCodecs. Use Chrome, Edge ou o app desktop RdCast.
        </div>
      )}

      {/* HUD inferior embutido (estilo YouTube: gradiente + aparece no hover) */}
      <div
        className="hud-layer hud-bottom"
        onPointerEnter={() => {
          pinnedRef.current = true;
          setHudVisible(true);
        }}
        onPointerLeave={() => {
          pinnedRef.current = false;
          revealHud();
        }}
      >
        <AnimatePresence>
          {showStats && (
            <motion.dl
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 6 }}
              transition={{ duration: 0.16, ease: [0.23, 1, 0.32, 1] }}
              className="floating-telemetry"
            >
              <div>
                <dt>Resolução</dt>
                <dd className="mono">{stats?.resolution ?? '—'}</dd>
              </div>
              <div>
                <dt>FPS</dt>
                <dd className="mono">{fmt(stats?.decodedFps)}</dd>
              </div>
              <div>
                <dt>Bitrate</dt>
                <dd className="mono">{fmt(stats?.bitrateKbps)} kbps</dd>
              </div>
              <div>
                <dt>Atraso p95</dt>
                <dd className="mono">{fmt(stats?.latencyMs)} ms</dd>
              </div>
              <div>
                <dt>RTT</dt>
                <dd className="mono">{fmt(stats?.rttMs, 1)} ms</dd>
              </div>
              <div>
                <dt>Drops</dt>
                <dd className="mono">{stats?.dropped ?? '—'}</dd>
              </div>
              <div>
                <dt>Áudio</dt>
                <dd className="mono">
                  {stats?.audioSupported === false ? 'indisponível' : audioOn ? 'opus · ativo' : 'mudo'}
                </dd>
              </div>
            </motion.dl>
          )}
        </AnimatePresence>

        <div className="hud-controls-row">
          <button
            type="button"
            className={audioOn ? 'hud-btn' : 'primary'}
            onClick={enableAudio}
            disabled={!token || audioOn}
          >
            {audioOn ? <Volume2 size={15} strokeWidth={1.9} /> : <VolumeX size={15} strokeWidth={1.9} />}
            <span>{audioOn ? 'Áudio ativo' : 'Ativar áudio'}</span>
          </button>

          <label className="volume" aria-label="Volume">
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={volume}
              onChange={(e) => changeVolume(Number(e.target.value))}
            />
            <span className="mono volume-pct">{Math.round(volume * 100)}%</span>
          </label>

          <span className="spacer" />

          {stats?.resolution && (
            <span className="mono dock-quick-metric">
              {stats.resolution} · {fmt(stats.decodedFps)} fps · {(stats.bitrateKbps / 1000).toFixed(1)} Mbps
            </span>
          )}

          <button
            type="button"
            className={`hud-btn ${showStats ? 'active-toggle' : ''}`}
            onClick={() => setShowStats((v) => !v)}
            aria-pressed={showStats}
          >
            <Activity size={15} strokeWidth={1.9} />
            <span>Métricas</span>
          </button>

          {pipSupported && (
            <button
              type="button"
              className={`hud-btn ${isPip ? 'active-toggle' : ''}`}
              disabled={!token || !isLive}
              aria-pressed={isPip}
              title={isPip ? 'Fechar Picture-in-Picture' : 'Abrir live flutuante (PiP)'}
              onClick={() => void togglePip()}
            >
              <PictureInPicture2 size={15} strokeWidth={1.9} />
              <span>{isPip ? 'Sair PiP' : 'PiP'}</span>
            </button>
          )}

          <button type="button" className="hud-btn" onClick={fullscreen} disabled={!token}>
            {isFullscreen ? <Minimize2 size={15} strokeWidth={1.9} /> : <Maximize2 size={15} strokeWidth={1.9} />}
            <span>{isFullscreen ? 'Sair' : 'Tela cheia'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
