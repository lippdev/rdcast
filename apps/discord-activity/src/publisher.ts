// Transmissor pelo navegador (WebCodecs VideoEncoder H.264 Annex B + AudioEncoder Opus).
// Compatível byte-a-byte com o protocolo binário v1 do relay RdCast.
// Suporta troca de tela, reconfiguração manual ao vivo e ABR automático
// (ajuste dinâmico de bitrate, FPS e resolução conforme upload/RTT/espectadores).

import { wsUrl } from './connection';
import { Window, nowMs } from './metrics';
import {
  Flags,
  MessageType,
  decodePacket,
  encodeMediaPacket,
  encodePacket,
  type ErrorCode,
} from './protocol';

export interface StreamPreset {
  id: string;
  label: string;
  detail: string;
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
}

export interface StreamQuality {
  width: number;
  height: number;
  fps: number;
  bitrateBps: number;
}

export type AdaptReason = 'upload' | 'viewers' | 'encoder' | null;

export const RESOLUTION_OPTIONS: readonly { label: string; short: string; width: number; height: number }[] = [
  { label: '720p (1280×720)', short: '720p', width: 1280, height: 720 },
  { label: '900p (1600×900)', short: '900p', width: 1600, height: 900 },
  { label: '1080p (1920×1080)', short: '1080p', width: 1920, height: 1080 },
  { label: '1440p (2560×1440)', short: '1440p', width: 2560, height: 1440 },
];

export const FPS_OPTIONS = [30, 60] as const;

/** Presets rápidos calibrados para WebRTC UDP direto (2 a 5 espectadores) com fallback automático. */
export const STREAM_PRESETS: readonly StreamPreset[] = [
  {
    id: '1080p60-balanced',
    label: '1080p60 · Recomendado',
    detail: '10 Mbps (nítido e fluido em UDP direto)',
    width: 1920,
    height: 1080,
    fps: 60,
    bitrateBps: 10_000_000,
  },
  {
    id: '1080p60-ultra',
    label: '1080p60 · Ultra',
    detail: '16 Mbps (jogos rápidos / filmes sem blocos)',
    width: 1920,
    height: 1080,
    fps: 60,
    bitrateBps: 16_000_000,
  },
  {
    id: '1440p60-max',
    label: '1440p60 · Máxima',
    detail: '20 Mbps (2K60 ultra nítido)',
    width: 2560,
    height: 1440,
    fps: 60,
    bitrateBps: 20_000_000,
  },
  {
    id: '720p60',
    label: '720p60 · Leve',
    detail: '6 Mbps (menor uso de upload)',
    width: 1280,
    height: 720,
    fps: 60,
    bitrateBps: 6_000_000,
  },
  {
    id: '1080p30',
    label: '1080p30 · Desktop',
    detail: '6 Mbps (texto/código ultra nítido)',
    width: 1920,
    height: 1080,
    fps: 30,
    bitrateBps: 6_000_000,
  },
];

export interface PublisherStats {
  width: number;
  height: number;
  fps: number;
  targetFps: number;
  targetBitrateKbps: number;
  ceilingHeight: number;
  ceilingFps: number;
  ceilingBitrateKbps: number;
  bitrateKbps: number;
  framesSent: number;
  framesDropped: number;
  codec: string;
  audioActive: boolean;
  audioMuted: boolean;
  bufferedBytes: number;
  rttMs: number | null;
  autoAdapt: boolean;
  adapted: boolean;
  adaptReason: AdaptReason;
}

export interface PublisherCallbacks {
  onLive(stream: MediaStream): void;
  onStreamChanged?(stream: MediaStream): void;
  onStats(stats: PublisherStats): void;
  onEnded(reason: string): void;
  onError(message: string): void;
}

interface MediaStreamTrackProcessorCtor {
  new <T>(init: { track: MediaStreamTrack }): { readable: ReadableStream<T> };
}

const H264_CODEC_CANDIDATES = [
  'avc1.42e02a', // Constrained Baseline Level 4.2 (1080p60, SEM B-frames por spec → zero reordenação)
  'avc1.42e032', // Constrained Baseline Level 5.0 (1440p60, SEM B-frames)
  'avc1.42002a', // Baseline Level 4.2 (SEM B-frames)
  'avc1.4d002a', // Main Profile Level 4.2 (fallback)
  'avc1.64002a', // High Profile Level 4.2 (fallback)
  'avc1.4d0032', // Main Profile Level 5.0 (fallback)
  'avc1.640032', // High Profile Level 5.0 (fallback)
];

const MAX_ENCODER_QUEUE = 3;
const MIN_BITRATE_BPS = 700_000;
export const MAX_RTC_BITRATE_BPS = 25_000_000;
const PING_INTERVAL_MS = 2000;
const ABR_TICK_MS = 500;
const KEYFRAME_INTERVAL_SECS = 4;

export const RTC_ICE_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

/**
 * Ajusta o SDP WebRTC para liberar bitrates altos no Chrome (sem travar no teto padrão de ~2,5–4 Mbps)
 * e ativa Opus estéreo 192 kbps para jogos/filmes.
 */
export function tuneSdpForQuality(sdp: string, maxBitrateBps: number): string {
  const maxKbps = Math.max(2000, Math.min(25000, Math.round(maxBitrateBps / 1000)));
  const startKbps = Math.max(4000, Math.min(maxKbps, Math.round(maxKbps * 0.75)));
  const minKbps = Math.max(1500, Math.min(startKbps, Math.round(maxKbps * 0.35)));
  const lines = sdp.split('\r\n');
  const out: string[] = [];
  let section: 'none' | 'video' | 'audio' = 'none';
  let opusPt: string | null = null;

  for (const line of lines) {
    const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line);
    if (m) opusPt = m[1];
  }

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (line.startsWith('m=video')) {
      section = 'video';
      out.push(line);
      continue;
    }
    if (line.startsWith('m=audio')) {
      section = 'audio';
      out.push(line);
      continue;
    }
    if (line.startsWith('m=')) {
      section = 'none';
      out.push(line);
      continue;
    }

    if (section === 'video' && line.startsWith('b=AS:')) {
      continue;
    }
    if (section === 'video' && line.startsWith('c=IN ')) {
      out.push(line);
      out.push(`b=AS:${maxKbps}`);
      continue;
    }
    if (section === 'video' && line.startsWith('a=fmtp:')) {
      if (!line.includes('x-google-max-bitrate')) {
        line = `${line};x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
      }
      out.push(line);
      continue;
    }
    if (section === 'audio' && opusPt && line.startsWith(`a=fmtp:${opusPt} `)) {
      if (!line.includes('stereo=1')) line += ';stereo=1;sprop-stereo=1';
      if (!line.includes('maxaveragebitrate=')) line += ';maxaveragebitrate=192000';
      out.push(line);
      continue;
    }
    out.push(line);
  }
  return out.join('\r\n');
}

interface RtcPeerState {
  pc: RTCPeerConnection;
  videoSender: RTCRtpSender | null;
  audioSender: RTCRtpSender;
  pendingIce: RTCIceCandidateInit[];
  prevBytesSent: number;
  prevStatsAt: number;
}

export function browserPublishSupported(): { ok: boolean; reason?: string } {
  if (!window.isSecureContext) {
    return { ok: false, reason: 'Transmitir pelo navegador exige HTTPS.' };
  }
  if (!navigator.mediaDevices?.getDisplayMedia) {
    return { ok: false, reason: 'Este navegador não suporta captura de tela (getDisplayMedia).' };
  }
  if (typeof VideoEncoder === 'undefined') {
    return { ok: false, reason: 'WebCodecs VideoEncoder indisponível. Use Chrome ou Edge.' };
  }
  return { ok: true };
}

async function pickH264Config(
  width: number,
  height: number,
  fps: number,
  bitrateBps: number,
): Promise<VideoEncoderConfig | null> {
  const evenW = Math.max(2, width & ~1);
  const evenH = Math.max(2, height & ~1);
  const hwPrefs: HardwareAcceleration[] = ['prefer-hardware', 'no-preference'];
  // VBR primeiro: no macOS (VideoToolbox) e Chrome evita padding desnecessário de CBR
  // e responde de forma muito mais suave a mudanças dinâmicas de bitrate via configure().
  const modes: VideoEncoderBitrateMode[] = ['variable', 'constant'];

  for (const hardwareAcceleration of hwPrefs) {
    for (const codec of H264_CODEC_CANDIDATES) {
      for (const bitrateMode of modes) {
        const config: VideoEncoderConfig = {
          codec,
          width: evenW,
          height: evenH,
          bitrate: bitrateBps,
          framerate: fps,
          latencyMode: 'realtime',
          bitrateMode,
          hardwareAcceleration,
          avc: { format: 'annexb' },
        };
        try {
          const support = await VideoEncoder.isConfigSupported(config);
          if (support.supported) return support.config ?? config;
        } catch {
          // Tenta próximo candidato.
        }
      }
    }
  }
  return null;
}

/** Escolhe o próximo degrau de resolução/FPS para o bitrate atual, respeitando o teto do usuário. */
function pickAdaptiveRung(
  ceiling: StreamQuality,
  current: StreamQuality,
  bitrateBps: number,
  direction: 'down' | 'up',
): { width: number; height: number; fps: number } {
  if (direction === 'down') {
    if (current.height > 1080 && bitrateBps < 6_500_000) {
      return { width: 1920, height: 1080, fps: current.fps };
    }
    if (current.height > 720 && current.fps >= 50 && bitrateBps < 2_500_000) {
      // Só cai 1080p60 → 720p60 no fallback WS se a banda cair abaixo de 2,5 Mbps.
      return { width: 1280, height: 720, fps: 60 };
    }
    if (current.height > 720 && current.fps < 50 && bitrateBps < 2_200_000) {
      return { width: 1280, height: 720, fps: 30 };
    }
    if (current.height >= 720 && current.fps >= 50 && bitrateBps < 1_900_000) {
      return { width: 1280, height: 720, fps: 30 };
    }
    if (current.height >= 720 && current.fps < 50 && bitrateBps < 1_050_000) {
      return { width: 960, height: 540, fps: 30 };
    }
    return { width: current.width, height: current.height, fps: current.fps };
  }

  // Subida com histerese generosa para não ficar oscilando.
  if (current.height < 720 && bitrateBps >= 1_450_000) {
    return {
      width: Math.min(1280, ceiling.width),
      height: Math.min(720, ceiling.height),
      fps: Math.min(30, ceiling.fps),
    };
  }
  if (current.height <= 720 && current.fps < 50 && ceiling.fps >= 50 && bitrateBps >= 2_600_000) {
    return {
      width: Math.min(1280, ceiling.width),
      height: Math.min(720, ceiling.height),
      fps: ceiling.fps,
    };
  }
  if (
    current.height <= 720 &&
    current.fps < 50 &&
    ceiling.fps < 50 &&
    ceiling.height > 720 &&
    bitrateBps >= 2_900_000
  ) {
    return {
      width: Math.min(1920, ceiling.width),
      height: Math.min(1080, ceiling.height),
      fps: ceiling.fps,
    };
  }
  if (current.height < Math.min(1080, ceiling.height) && current.fps >= 50 && bitrateBps >= 4_900_000) {
    return {
      width: Math.min(1920, ceiling.width),
      height: Math.min(1080, ceiling.height),
      fps: ceiling.fps,
    };
  }
  if (current.height < ceiling.height && bitrateBps >= 8_200_000) {
    return { width: ceiling.width, height: ceiling.height, fps: ceiling.fps };
  }
  return { width: current.width, height: current.height, fps: current.fps };
}

export class BrowserPublisher {
  private ws: WebSocket | null = null;
  private stream: MediaStream | null = null;
  private videoEncoder: VideoEncoder | null = null;
  private currentVideoConfig: VideoEncoderConfig | null = null;
  private audioEncoder: AudioEncoder | null = null;
  private videoReader: ReadableStreamDefaultReader<VideoFrame> | null = null;
  private audioReader: ReadableStreamDefaultReader<AudioData> | null = null;
  private fallbackVideo: HTMLVideoElement | null = null;
  private fallbackRaf = 0;
  private pingTimer: number | undefined;
  private statsTimer: number | undefined;
  private abrTimer: number | undefined;

  private stopped = false;
  private pumpGen = 0;
  private videoSeq = 0;
  private audioSeq = 0;
  private pingSeq = 0;
  private forceKeyframe = true;
  private hasSentInitialKey = false;
  private framesSinceKey = 0;
  private framesSent = 0;
  private framesDropped = 0;
  private lastEncodedFrameMs = 0;
  private lastKeyframeSentMs = 0;

  private codecName = '';
  private codedWidth = 0;
  private codedHeight = 0;
  private targetFps = 60;
  /** Teto escolhido pelo usuário (o ABR nunca ultrapassa isto). */
  private ceilingQuality: StreamQuality;
  /** Qualidade efetiva em uso agora (igual ao teto ou reduzida pelo ABR). */
  private activeQuality: StreamQuality;
  private autoAdapt: boolean;
  private adaptReason: AdaptReason = null;

  // Estado do controlador ABR
  private rttMs: number | null = null;
  private minRttMs: number | null = null;
  private highBufferTicks = 0;
  private highRttTicks = 0;
  private cleanTicks = 0;
  private lastAbrDrops = 0;
  private lastAbrDownMs = 0;
  private lastAbrUpMs = 0;
  private lastRelayCongestionMs = 0;
  private abrBusy = false;

  private includeAudio: boolean;
  private audioActive = false;
  private audioMuted = false;
  private startMs = 0;
  private sentFps = new Window(2000);
  private sentBytes = new Window(2000);
  private capturePtsByFrameTs = new Map<number, number>();
  private reconfiguring = false;
  private wsFallbackActive = false;
  private rtcPeers = new Map<string, RtcPeerState>();
  private rtcStatsCache: {
    width: number;
    height: number;
    fps: number;
    bitrateKbps: number;
    rttMs: number | null;
    codec: string;
  } | null = null;

  constructor(
    private readonly token: string,
    private readonly displayName: string | null,
    initialQuality: StreamQuality,
    private readonly maxPublisherKbps: number,
    includeAudio: boolean,
    private readonly callbacks: PublisherCallbacks,
    autoAdapt = true,
  ) {
    this.ceilingQuality = { ...initialQuality };
    this.activeQuality = { ...initialQuality };
    this.autoAdapt = autoAdapt;
    this.includeAudio = includeAudio;
  }

  /** Limite suave do buffer TCP/WS (~450 ms, mín. 320 KB para um keyframe normal não disparar ABR). */
  private softBufferBytes(): number {
    return Math.max(320_000, Math.min(700_000, Math.round((this.activeQuality.bitrateBps / 8) * 0.45)));
  }

  /** Limite rígido do buffer TCP/WS (~850 ms, mín. 550 KB): evita slow-motion sem derrubar keyframes. */
  private hardBufferBytes(): number {
    return Math.max(550_000, Math.min(1_200_000, Math.round((this.activeQuality.bitrateBps / 8) * 0.85)));
  }

  private maxAllowedBitrateBps(): number {
    return Math.max(1_000_000, Math.floor(this.maxPublisherKbps * 1000 * 0.9));
  }

  private clampBitrate(bps: number): number {
    return Math.min(Math.max(MIN_BITRATE_BPS, Math.round(bps)), this.maxAllowedBitrateBps());
  }

  private async captureScreen(includeAudio: boolean): Promise<MediaStream> {
    const options: DisplayMediaStreamOptions & {
      systemAudio: 'include' | 'exclude';
      windowAudio: 'window' | 'exclude';
    } = {
      systemAudio: includeAudio ? 'include' : 'exclude',
      windowAudio: includeAudio ? 'window' : 'exclude',
      video: {
        width: { ideal: this.ceilingQuality.width },
        height: { ideal: this.ceilingQuality.height },
        frameRate: { ideal: this.ceilingQuality.fps },
      },
      audio: includeAudio
        ? {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            channelCount: 2,
            sampleRate: 48000,
          }
        : false,
    };
    return navigator.mediaDevices.getDisplayMedia(options);
  }

  private computeVideoTarget(
    videoTrack: MediaStreamTrack,
    desired: StreamQuality,
  ): {
    width: number;
    height: number;
    fps: number;
    bitrateBps: number;
  } {
    const settings = videoTrack.getSettings();
    const rawW = settings.width ?? desired.width;
    const rawH = settings.height ?? desired.height;
    const scale = Math.min(1, desired.width / rawW, desired.height / rawH);
    const width = Math.max(2, Math.round(rawW * scale) & ~1);
    const height = Math.max(2, Math.round(rawH * scale) & ~1);
    const fps = Math.min(desired.fps, Math.max(15, Math.round(settings.frameRate ?? desired.fps)));
    const bitrateBps = this.clampBitrate(desired.bitrateBps);
    return { width, height, fps, bitrateBps };
  }

  async start(): Promise<void> {
    const check = browserPublishSupported();
    if (!check.ok) {
      throw new Error(check.reason ?? 'Navegador sem suporte a transmissão.');
    }

    const stream = await this.captureScreen(this.includeAudio);
    const videoTrack = stream.getVideoTracks()[0];
    if (!videoTrack) {
      stream.getTracks().forEach((t) => t.stop());
      throw new Error('Nenhuma faixa de vídeo capturada.');
    }

    this.stream = stream;
    if ('contentHint' in videoTrack) {
      // 'detail' evita que o WebRTC do Chrome rebaixe 1080p → 720p agressivamente em capturas de tela.
      videoTrack.contentHint = 'detail';
    }
    const target = this.computeVideoTarget(videoTrack, this.activeQuality);
    this.activeQuality = { ...target };
    this.codedWidth = target.width;
    this.codedHeight = target.height;
    this.targetFps = target.fps;
    this.codecName = typeof RTCPeerConnection !== 'undefined' ? 'WebRTC UDP' : 'H.264';
    this.monitorAudio(stream);

    try {
      await this.connectAndAuth();
    } catch (err) {
      this.cleanup(false);
      throw err;
    }

    if (this.stopped) return;
    this.startMs = performance.now();
    this.attachTrackEndHandler(videoTrack);

    // Só sobe o pipeline WebCodecs/WS imediatamente se o navegador não suportar WebRTC;
    // caso contrário, sobe sob demanda se algum espectador precisar de fallback TCP.
    if (typeof RTCPeerConnection === 'undefined') {
      await this.ensureWsFallbackStarted();
    }

    this.sendPing();
    this.pingTimer = window.setInterval(() => this.sendPing(), PING_INTERVAL_MS);
    this.abrTimer = window.setInterval(() => void this.tickAbr(), ABR_TICK_MS);
    this.statsTimer = window.setInterval(() => void this.emitStats(), 1000);
    this.callbacks.onLive(stream);
  }

  /** Inicia o pipeline WebCodecs sobre WebSocket sob demanda (fallback p/ NAT estrito ou cliente sem WebRTC). */
  private async ensureWsFallbackStarted(): Promise<void> {
    if (this.wsFallbackActive || this.stopped || !this.stream) return;
    const videoTrack = this.stream.getVideoTracks()[0];
    if (!videoTrack) return;
    const target = this.computeVideoTarget(videoTrack, this.activeQuality);
    const videoConfig = await pickH264Config(target.width, target.height, target.fps, target.bitrateBps);
    // Dois espectadores podem pedir o relay durante a mesma consulta de codec.
    if (!videoConfig || this.stopped || this.wsFallbackActive) return;
    if (this.stream?.getVideoTracks()[0] !== videoTrack) return this.ensureWsFallbackStarted();
    this.wsFallbackActive = true;
    this.configureVideoEncoder(videoConfig, target.fps);
    this.startVideoPump(videoTrack);
    const audioTrack = this.stream.getAudioTracks()[0];
    if (audioTrack) this.setupAudio(audioTrack);
  }

  private clampRtcBitrate(bps: number): number {
    return Math.min(Math.max(MIN_BITRATE_BPS, Math.round(bps)), MAX_RTC_BITRATE_BPS);
  }

  private async applyRtcSenderParams(sender: RTCRtpSender | null, videoTrack: MediaStreamTrack): Promise<void> {
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      const settings = videoTrack.getSettings();
      const rawH = settings.height ?? this.ceilingQuality.height;
      const scaleDown = rawH > this.ceilingQuality.height ? rawH / this.ceilingQuality.height : 1;
      params.encodings[0].maxBitrate = this.clampRtcBitrate(this.ceilingQuality.bitrateBps);
      params.encodings[0].maxFramerate = this.ceilingQuality.fps;
      params.encodings[0].scaleResolutionDownBy = Math.max(1, scaleDown);
      // Mantém a resolução escolhida (ex.: 1080p) travada em vez de dropar para 720p durante picos de BWE/CPU.
      params.degradationPreference = 'maintain-resolution';
      await sender.setParameters(params);
    } catch {
      // Alguns navegadores ignoram parte dos parâmetros opcionais.
    }
  }

  private async handleSignal(msg: Record<string, unknown>): Promise<void> {
    const from = typeof msg.from === 'string' ? msg.from : null;
    const kind = typeof msg.kind === 'string' ? msg.kind : null;
    if (!from || !kind || this.stopped) return;

    if (kind === 'ws_fallback') {
      this.closeRtcPeer(from);
      await this.ensureWsFallbackStarted();
      return;
    }

    if (kind === 'rtc_leave') {
      this.closeRtcPeer(from);
      return;
    }

    if (kind === 'rtc_join') {
      if (!this.stream || typeof RTCPeerConnection === 'undefined') {
        await this.ensureWsFallbackStarted();
        return;
      }
      this.closeRtcPeer(from);

      const pc = new RTCPeerConnection({
        iceServers: RTC_ICE_SERVERS,
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
      });

      const videoTrack = this.stream.getVideoTracks()[0];
      const audioTrack = this.stream.getAudioTracks()[0];
      let videoSender: RTCRtpSender | null = null;

      if (videoTrack) {
        videoSender = pc.addTrack(videoTrack, this.stream);
        const transceiver = pc.getTransceivers().find((t) => t.sender === videoSender);
        if (transceiver && typeof transceiver.setCodecPreferences === 'function') {
          const caps = RTCRtpSender.getCapabilities?.('video');
          if (caps?.codecs) {
            // Prioriza H.264 de nível alto (4.2+/1080p60+) e VP9; evita colocar Level 3.1 (42e01f = 720p) na frente.
            const h264Level = (fmtp?: string): number => {
              const m = /profile-level-id=[0-9a-f]{4}([0-9a-f]{2})/i.exec(fmtp ?? '');
              return m ? parseInt(m[1], 16) : 0;
            };
            const h264High = caps.codecs
              .filter((c) => c.mimeType.toLowerCase() === 'video/h264' && h264Level(c.sdpFmtpLine) >= 0x28)
              .sort((a, b) => h264Level(b.sdpFmtpLine) - h264Level(a.sdpFmtpLine));
            const vp9 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/vp9');
            const h264Other = caps.codecs.filter(
              (c) => c.mimeType.toLowerCase() === 'video/h264' && h264Level(c.sdpFmtpLine) < 0x28,
            );
            const rest = caps.codecs.filter(
              (c) => c.mimeType.toLowerCase() !== 'video/h264' && c.mimeType.toLowerCase() !== 'video/vp9',
            );
            try {
              transceiver.setCodecPreferences([...h264High, ...vp9, ...h264Other, ...rest]);
            } catch {
              // Ignora se o navegador rejeitar a lista.
            }
          }
        }
      }
      // Negocie áudio mesmo se o primeiro compartilhamento vier sem som.
      // Uma troca de fonte pode então ativá-lo sem reconectar quem já está assistindo.
      const audioSender = audioTrack
        ? pc.addTrack(audioTrack, this.stream)
        : pc.addTransceiver('audio', { direction: 'sendonly', streams: [this.stream] }).sender;

      const peerState: RtcPeerState = {
        pc,
        videoSender,
        audioSender,
        pendingIce: [],
        prevBytesSent: 0,
        prevStatsAt: 0,
      };
      this.rtcPeers.set(from, peerState);

      pc.onicecandidate = (ev) => {
        if (ev.candidate && !this.stopped) {
          this.sendJson(MessageType.Signal, {
            to: from,
            kind: 'ice',
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          const activeTrack = this.stream?.getVideoTracks()[0];
          if (activeTrack) {
            void this.applyRtcSenderParams(peerState.videoSender, activeTrack);
          }
        } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
          this.closeRtcPeer(from);
        }
      };

      try {
        const offer = await pc.createOffer();
        const tunedSdp = offer.sdp
          ? tuneSdpForQuality(offer.sdp, this.clampRtcBitrate(this.ceilingQuality.bitrateBps))
          : offer.sdp;
        await pc.setLocalDescription({ type: 'offer', sdp: tunedSdp });
        this.sendJson(MessageType.Signal, {
          to: from,
          kind: 'offer',
          sdp: tunedSdp,
        });
      } catch {
        this.closeRtcPeer(from);
      }
      return;
    }

    const peer = this.rtcPeers.get(from);
    if (!peer) return;

    if (kind === 'answer' && typeof msg.sdp === 'string') {
      try {
        const tunedAnswer = tuneSdpForQuality(msg.sdp, this.clampRtcBitrate(this.ceilingQuality.bitrateBps));
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: tunedAnswer });
        // Aplica maxBitrate, maxFramerate e maintain-resolution APÓS a negociação SDP (antes o Chrome ignora/rejeita).
        const activeTrack = this.stream?.getVideoTracks()[0];
        if (activeTrack) {
          await this.applyRtcSenderParams(peer.videoSender, activeTrack);
        }
        for (const cand of peer.pendingIce.splice(0)) {
          await peer.pc.addIceCandidate(cand).catch(() => undefined);
        }
      } catch {
        this.closeRtcPeer(from);
      }
      return;
    }

    if (kind === 'ice' && msg.candidate && typeof msg.candidate === 'object') {
      const cand = msg.candidate as RTCIceCandidateInit;
      if (peer.pc.remoteDescription) {
        await peer.pc.addIceCandidate(cand).catch(() => undefined);
      } else {
        peer.pendingIce.push(cand);
      }
    }
  }

  private closeRtcPeer(viewerId: string): void {
    const peer = this.rtcPeers.get(viewerId);
    if (!peer) return;
    this.rtcPeers.delete(viewerId);
    try {
      peer.pc.close();
    } catch {
      // Ignora.
    }
  }

  /** Liga ou desliga o auto-ajuste dinâmico de rede ao vivo. */
  setAutoAdapt(enabled: boolean): void {
    this.autoAdapt = enabled;
    if (!enabled && this.isAdapted()) {
      void this.updateQuality(this.ceilingQuality);
    } else {
      this.emitStats();
    }
  }

  /** Reconfigura resolução, FPS e bitrate manualmente (define o novo teto). */
  async updateQuality(next: StreamQuality): Promise<void> {
    if (this.stopped || !this.stream) return;
    const videoTrack = this.stream.getVideoTracks()[0];
    if (!videoTrack) return;

    this.ceilingQuality = { ...next, bitrateBps: this.clampRtcBitrate(next.bitrateBps) };
    this.activeQuality = { ...this.ceilingQuality };
    this.adaptReason = null;
    this.cleanTicks = 0;
    this.highBufferTicks = 0;
    this.highRttTicks = 0;
    this.lastAbrDownMs = nowMs();

    this.reconfiguring = true;
    try {
      await videoTrack
        .applyConstraints({
          width: { ideal: next.width, max: next.width },
          height: { ideal: next.height, max: next.height },
          frameRate: { ideal: next.fps, max: next.fps },
        })
        .catch(() => undefined);

      const target = this.computeVideoTarget(videoTrack, this.activeQuality);
      this.activeQuality = { ...target };
      this.codedWidth = target.width;
      this.codedHeight = target.height;
      this.targetFps = target.fps;
      if ('contentHint' in videoTrack) {
        videoTrack.contentHint = 'detail';
      }

      // Atualiza todos os peers WebRTC ao vivo sem reconectar.
      for (const peer of this.rtcPeers.values()) {
        await this.applyRtcSenderParams(peer.videoSender, videoTrack);
      }

      if (this.wsFallbackActive) {
        const videoConfig = await pickH264Config(target.width, target.height, target.fps, target.bitrateBps);
        if (!videoConfig) {
          throw new Error('O navegador não suportou essa combinação de resolução/FPS/bitrate.');
        }
        this.configureVideoEncoder(videoConfig, target.fps);
      }
      void this.emitStats();
    } finally {
      this.reconfiguring = false;
    }
  }

  /** Troca a tela, janela ou aba capturada ao vivo. Se o usuário cancelar, a live atual continua intacta. */
  async switchScreen(includeAudio?: boolean): Promise<MediaStream | null> {
    if (this.stopped) return null;
    const wantAudio = includeAudio ?? this.includeAudio;
    let nextStream: MediaStream;
    try {
      nextStream = await this.captureScreen(wantAudio);
    } catch {
      return null;
    }

    const nextVideo = nextStream.getVideoTracks()[0];
    if (!nextVideo) {
      nextStream.getTracks().forEach((t) => t.stop());
      return null;
    }

    this.reconfiguring = true;
    try {
      const target = this.computeVideoTarget(nextVideo, this.activeQuality);
      let videoConfig: VideoEncoderConfig | null = null;
      if (this.wsFallbackActive) {
        videoConfig = await pickH264Config(target.width, target.height, target.fps, target.bitrateBps);
        if (!videoConfig) {
          nextStream.getTracks().forEach((t) => t.stop());
          throw new Error('Não foi possível codificar a nova fonte de vídeo.');
        }
      }

      const prevStream = this.stream;
      this.stopMediaPumps();
      this.stream = nextStream;
      this.includeAudio = wantAudio;
      this.codedWidth = target.width;
      this.codedHeight = target.height;
      this.targetFps = target.fps;
      const nextAudio = nextStream.getAudioTracks()[0] ?? null;
      this.monitorAudio(nextStream);
      if (nextAudio) nextAudio.enabled = !this.audioMuted;
      if ('contentHint' in nextVideo) {
        nextVideo.contentHint = 'detail';
      }
      this.attachTrackEndHandler(nextVideo);

      // Troca instantânea de tela em todos os peers WebRTC ativos via replaceTrack.
      for (const peer of this.rtcPeers.values()) {
        if (peer.videoSender) {
          await peer.videoSender.replaceTrack(nextVideo).catch(() => undefined);
          await this.applyRtcSenderParams(peer.videoSender, nextVideo);
        }
        try {
          await peer.audioSender.replaceTrack(nextAudio);
        } catch {
          if (peer.pc.connectionState !== 'closed') {
            this.callbacks.onError('Não foi possível trocar o áudio de uma conexão. Peça ao espectador para reabrir a live.');
          }
        }
      }

      if (this.wsFallbackActive && videoConfig) {
        this.configureVideoEncoder(videoConfig, target.fps);
        this.startVideoPump(nextVideo);
        if (nextAudio) this.setupAudio(nextAudio);
      }

      prevStream?.getTracks().forEach((t) => t.stop());
      this.callbacks.onStreamChanged?.(nextStream);
      void this.emitStats();
      return nextStream;
    } finally {
      this.reconfiguring = false;
    }
  }

  /** Silencia ou reativa o envio de áudio ao vivo sem interromper o vídeo. */
  setAudioMuted(muted: boolean): void {
    this.audioMuted = muted;
    this.stream?.getAudioTracks().forEach((t) => {
      t.enabled = !muted;
    });
    void this.emitStats();
  }

  private isAdapted(): boolean {
    return (
      this.activeQuality.bitrateBps < this.ceilingQuality.bitrateBps - 150_000 ||
      this.activeQuality.height < this.ceilingQuality.height ||
      this.activeQuality.fps < this.ceilingQuality.fps
    );
  }

  private isCongestedNow(): boolean {
    const buf = this.ws?.bufferedAmount ?? 0;
    return (
      buf > this.softBufferBytes() ||
      nowMs() - this.lastRelayCongestionMs < 2000 ||
      this.highRttTicks >= 2
    );
  }

  /** Ajusta apenas o bitrate no encoder ativo sem fechar nem piscar o vídeo. */
  private applyBitrateInPlace(newBitrateBps: number): boolean {
    const encoder = this.videoEncoder;
    const cfg = this.currentVideoConfig;
    if (!encoder || encoder.state !== 'configured' || !cfg) return false;
    const nextCfg: VideoEncoderConfig = { ...cfg, bitrate: newBitrateBps };
    try {
      encoder.configure(nextCfg);
      this.currentVideoConfig = nextCfg;
      this.activeQuality = { ...this.activeQuality, bitrateBps: newBitrateBps };
      return true;
    } catch {
      return false;
    }
  }

  /** Aplica mudança de resolução/FPS/bitrate pelo ABR sem derrubar a captura da tela. */
  private async applyAdaptiveQuality(next: StreamQuality): Promise<void> {
    if (this.stopped || !this.stream || this.reconfiguring || this.abrBusy) return;
    const videoTrack = this.stream.getVideoTracks()[0];
    if (!videoTrack) return;

    const clampedBps = this.clampBitrate(next.bitrateBps);
    const sameShape =
      next.width === this.activeQuality.width &&
      next.height === this.activeQuality.height &&
      next.fps === this.activeQuality.fps;

    if (sameShape) {
      const minDelta = Math.max(400_000, this.activeQuality.bitrateBps * 0.14);
      if (Math.abs(clampedBps - this.activeQuality.bitrateBps) < minDelta) return;
      if (this.applyBitrateInPlace(clampedBps)) {
        this.emitStats();
        return;
      }
    }

    this.abrBusy = true;
    this.reconfiguring = true;
    try {
      const target = this.computeVideoTarget(videoTrack, { ...next, bitrateBps: clampedBps });
      const videoConfig = await pickH264Config(target.width, target.height, target.fps, target.bitrateBps);
      if (!videoConfig || this.stopped) return;
      this.activeQuality = { ...target };
      this.configureVideoEncoder(videoConfig, target.fps);
      this.emitStats();
    } finally {
      this.reconfiguring = false;
      this.abrBusy = false;
    }
  }

  /** Loop ABR a cada 500 ms: reduz rápido sob congestionamento, recupera devagar quando sobra rede. */
  private async tickAbr(): Promise<void> {
    if (
      !this.wsFallbackActive ||
      this.stopped ||
      this.reconfiguring ||
      this.abrBusy ||
      !this.ws ||
      this.ws.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    const now = nowMs();
    const buffered = this.ws.bufferedAmount;
    const soft = this.softBufferBytes();
    const hard = this.hardBufferBytes();
    const dropsDelta = this.framesDropped - this.lastAbrDrops;
    this.lastAbrDrops = this.framesDropped;

    const rttInflated =
      this.rttMs !== null &&
      this.minRttMs !== null &&
      this.rttMs > Math.max(this.minRttMs + 140, this.minRttMs * 1.85);

    if (buffered > soft) this.highBufferTicks++;
    else this.highBufferTicks = 0;

    if (rttInflated) this.highRttTicks++;
    else this.highRttTicks = 0;

    const relayCongested = now - this.lastRelayCongestionMs < 1600;
    const severeUpload = buffered > hard || dropsDelta >= 5;
    const mildUpload = this.highBufferTicks >= 4 || this.highRttTicks >= 3;
    const encoderOverloaded = (this.videoEncoder?.encodeQueueSize ?? 0) >= MAX_ENCODER_QUEUE && dropsDelta >= 4;

    const congested = severeUpload || mildUpload || relayCongested || encoderOverloaded;

    if (!this.autoAdapt) return;

    if (congested) {
      this.cleanTicks = 0;
      if (now - this.lastAbrDownMs < 3500) return;
      this.lastAbrDownMs = now;

      const reason: AdaptReason = relayCongested
        ? 'viewers'
        : encoderOverloaded && buffered < soft
          ? 'encoder'
          : 'upload';
      this.adaptReason = reason;

      const factor = severeUpload ? 0.68 : 0.78;
      const nextBitrate = this.clampBitrate(this.activeQuality.bitrateBps * factor);
      const rung = pickAdaptiveRung(this.ceilingQuality, this.activeQuality, nextBitrate, 'down');
      await this.applyAdaptiveQuality({
        width: rung.width,
        height: rung.height,
        fps: rung.fps,
        bitrateBps: nextBitrate,
      });
      return;
    }

    // Rede limpa: conta ticks seguidos para recuperar gradualmente até o teto escolhido.
    if (buffered < 120_000 && dropsDelta === 0 && !rttInflated) {
      this.cleanTicks++;
    } else {
      this.cleanTicks = 0;
    }

    if (!this.isAdapted()) {
      this.adaptReason = null;
      return;
    }

    // Só tenta subir depois de 6 s limpos, >= 8 s desde a última queda e >= 6 s desde a última subida.
    if (this.cleanTicks >= 12 && now - this.lastAbrDownMs >= 8000 && now - this.lastAbrUpMs >= 6000) {
      this.lastAbrUpMs = now;
      const nextBitrate = Math.min(
        this.ceilingQuality.bitrateBps,
        this.clampBitrate(Math.max(this.activeQuality.bitrateBps * 1.18, this.activeQuality.bitrateBps + 450_000)),
      );
      const rung = pickAdaptiveRung(this.ceilingQuality, this.activeQuality, nextBitrate, 'up');
      await this.applyAdaptiveQuality({
        width: rung.width,
        height: rung.height,
        fps: rung.fps,
        bitrateBps: nextBitrate,
      });
      if (!this.isAdapted()) {
        this.adaptReason = null;
      }
    }
  }

  private attachTrackEndHandler(videoTrack: MediaStreamTrack): void {
    videoTrack.addEventListener('ended', () => {
      if (!this.stopped && this.stream?.getVideoTracks()[0] === videoTrack) {
        this.stop('Compartilhamento encerrado pelo navegador.');
      }
    });
  }

  private configureVideoEncoder(videoConfig: VideoEncoderConfig, fps: number): void {
    try {
      if (this.videoEncoder && this.videoEncoder.state !== 'closed') {
        this.videoEncoder.close();
      }
    } catch {
      // Ignora erro ao fechar encoder anterior.
    }

    this.currentVideoConfig = { ...videoConfig };
    this.codedWidth = videoConfig.width;
    this.codedHeight = videoConfig.height;
    this.targetFps = fps;
    this.codecName = videoConfig.codec;
    this.forceKeyframe = true;
    this.hasSentInitialKey = false;
    this.framesSinceKey = 0;
    this.lastEncodedFrameMs = 0;

    this.sendJson(MessageType.VideoInit, {
      codec: this.codecName,
      codedWidth: this.codedWidth,
      codedHeight: this.codedHeight,
      framerate: this.targetFps,
    });

    this.videoEncoder = new VideoEncoder({
      output: (chunk) => this.onVideoChunk(chunk),
      error: (err) => {
        if (!this.stopped && !this.reconfiguring) {
          this.callbacks.onError(`Erro no encoder de vídeo: ${err.message}`);
          this.stop('Erro no codificador de vídeo.');
        }
      },
    });
    this.videoEncoder.configure(videoConfig);
  }

  private connectAndAuth(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl());
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      let settled = false;

      const fail = (message: string) => {
        if (!settled) {
          settled = true;
          reject(new Error(message));
        } else if (!this.stopped) {
          this.callbacks.onError(message);
          this.stop(message);
        }
      };

      ws.onopen = () => {
        const authPayload = this.displayName
          ? { token: this.token, role: 'publisher', name: this.displayName }
          : { token: this.token, role: 'publisher' };
        ws.send(
          encodePacket(MessageType.Auth, 0, 0, new TextEncoder().encode(JSON.stringify(authPayload))),
        );
      };

      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        const packet = decodePacket(ev.data);
        if (!packet) return;
        switch (packet.header.type) {
          case MessageType.AuthOk:
            if (!settled) {
              settled = true;
              resolve();
            }
            break;
          case MessageType.Pong: {
            if (packet.payload.byteLength >= 8) {
              const sentAt = new DataView(
                packet.payload.buffer,
                packet.payload.byteOffset,
                packet.payload.byteLength,
              ).getFloat64(0, true);
              const rtt = Math.max(1, nowMs() - sentAt);
              this.rttMs = rtt;
              if (this.minRttMs === null || rtt < this.minRttMs) {
                this.minRttMs = rtt;
              } else {
                // Deriva mínima para acompanhar mudança real de rota/Wi-Fi.
                this.minRttMs = Math.min(rtt, this.minRttMs + 0.5);
              }
            }
            break;
          }
          case MessageType.KeyframeRequest: {
            const minGap = this.isCongestedNow() ? 3500 : 2000;
            if (nowMs() - this.lastKeyframeSentMs >= minGap) {
              this.forceKeyframe = true;
            }
            break;
          }
          case MessageType.Congestion: {
            this.lastRelayCongestionMs = nowMs();
            break;
          }
          case MessageType.Signal: {
            const msg = parseJson<Record<string, unknown>>(packet.payload);
            if (msg) void this.handleSignal(msg);
            break;
          }
          case MessageType.PublisherReplaced: {
            const info = parseJson<{ name?: string }>(packet.payload);
            const who = info?.name ? `${info.name} assumiu a transmissão.` : 'Outro participante assumiu a transmissão.';
            this.stop(who);
            break;
          }
          case MessageType.Error: {
            const body = parseJson<{ code?: ErrorCode; message?: string }>(packet.payload);
            fail(body?.message || `Erro do servidor (${body?.code ?? 'desconhecido'})`);
            break;
          }
          default:
            break;
        }
      };

      ws.onerror = () => {
        fail('Falha na conexão WebSocket com o relay.');
      };

      ws.onclose = () => {
        if (!settled) {
          fail('Conexão encerrada antes da autenticação.');
        } else if (!this.stopped) {
          this.stop('Conexão com o relay encerrada.');
        }
      };
    });
  }

  private startVideoPump(videoTrack: MediaStreamTrack): void {
    const gen = ++this.pumpGen;
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor })
      .MediaStreamTrackProcessor;
    if (Processor) {
      const processor = new Processor<VideoFrame>({ track: videoTrack });
      const reader = processor.readable.getReader();
      this.videoReader = reader;
      void this.readVideoLoop(reader, gen);
      return;
    }

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([videoTrack]);
    this.fallbackVideo = video;
    void video.play().then(() => {
      let lastCapture = 0;
      const tick = (ts: number) => {
        if (this.stopped || this.pumpGen !== gen) return;
        const intervalMs = 1000 / this.targetFps;
        if (ts - lastCapture >= intervalMs * 0.88 && video.readyState >= 2) {
          lastCapture = ts;
          try {
            const frame = new VideoFrame(video, {
              timestamp: Math.round((performance.now() - this.startMs) * 1000),
            });
            this.encodeVideoFrame(frame);
          } catch {
            // Ignora quadro transitório.
          }
        }
        this.fallbackRaf = requestAnimationFrame(tick);
      };
      this.fallbackRaf = requestAnimationFrame(tick);
    });
  }

  private async readVideoLoop(reader: ReadableStreamDefaultReader<VideoFrame>, gen: number): Promise<void> {
    try {
      while (!this.stopped && this.pumpGen === gen) {
        const { value: frame, done } = await reader.read();
        if (done || !frame) break;
        this.encodeVideoFrame(frame);
      }
    } catch {
      // Stream encerrada ou trocada.
    }
  }

  private encodeVideoFrame(frame: VideoFrame): void {
    const encoder = this.videoEncoder;
    const ws = this.ws;
    if (
      this.stopped ||
      this.reconfiguring ||
      !encoder ||
      encoder.state !== 'configured' ||
      !ws ||
      ws.readyState !== WebSocket.OPEN
    ) {
      frame.close();
      return;
    }

    const now = performance.now();
    // Limitador de FPS por software: garante cadência exata mesmo em telas ProMotion 120Hz
    // ou quando o ABR cai para 30 fps (macOS muitas vezes ignora applyConstraints de FPS).
    const minIntervalMs = (1000 / this.targetFps) * 0.88;
    if (this.lastEncodedFrameMs > 0 && now - this.lastEncodedFrameMs < minIntervalMs) {
      frame.close();
      return;
    }

    const keyInterval = Math.max(30, this.targetFps * KEYFRAME_INTERVAL_SECS);
    const keyFrame = !this.hasSentInitialKey || this.forceKeyframe || this.framesSinceKey >= keyInterval;
    const hardCap = this.hardBufferBytes();
    const queueFull = encoder.encodeQueueSize > MAX_ENCODER_QUEUE;
    const bufferFull = ws.bufferedAmount > hardCap;

    // Nunca acumula fila gigante no WebSocket (evita slow-motion de vários segundos).
    // Se até um keyframe periódico bater com o buffer muito cheio, aguarda drenar.
    if (this.hasSentInitialKey && (queueFull || (keyFrame ? ws.bufferedAmount > hardCap * 1.5 : bufferFull))) {
      this.framesDropped++;
      frame.close();
      return;
    }

    this.lastEncodedFrameMs = now;
    this.forceKeyframe = false;
    if (keyFrame) {
      this.hasSentInitialKey = true;
      this.lastKeyframeSentMs = nowMs();
    }
    this.framesSinceKey = keyFrame ? 0 : this.framesSinceKey + 1;
    const capturePtsUs = Math.max(0, Math.round((now - this.startMs) * 1000));
    this.capturePtsByFrameTs.set(frame.timestamp, capturePtsUs);
    if (this.capturePtsByFrameTs.size > 64) {
      const oldest = this.capturePtsByFrameTs.keys().next().value;
      if (oldest !== undefined) this.capturePtsByFrameTs.delete(oldest);
    }
    try {
      encoder.encode(frame, { keyFrame });
    } catch {
      this.capturePtsByFrameTs.delete(frame.timestamp);
      this.framesDropped++;
    } finally {
      frame.close();
    }
  }

  private onVideoChunk(chunk: EncodedVideoChunk): void {
    const ws = this.ws;
    if (this.stopped || !ws || ws.readyState !== WebSocket.OPEN) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const isKey = chunk.type === 'key';
    if (isKey) {
      // Se o encoder emitiu um keyframe por conta própria (ex.: corte de cena ou configure),
      // zera o contador para evitar keyframes duplicados consecutivos.
      this.framesSinceKey = 0;
      this.lastKeyframeSentMs = nowMs();
      this.forceKeyframe = false;
      this.hasSentInitialKey = true;
    }
    const flags = isKey ? Flags.Keyframe : 0;
    const mappedPts = this.capturePtsByFrameTs.get(chunk.timestamp);
    if (mappedPts !== undefined) this.capturePtsByFrameTs.delete(chunk.timestamp);
    const ptsUs = mappedPts ?? Math.max(0, Math.round((performance.now() - this.startMs) * 1000));
    const sentAtUs = Date.now() * 1000;
    ws.send(
      encodeMediaPacket(MessageType.VideoFrame, flags, 0, this.videoSeq++, ptsUs, sentAtUs, data),
    );
    this.framesSent++;
    this.sentFps.push(1);
    this.sentBytes.push(data.byteLength);
  }

  private monitorAudio(stream: MediaStream): void {
    const track = stream.getAudioTracks()[0];
    this.audioActive = !!track && track.readyState === 'live';
    if (track) {
      track.addEventListener('ended', () => {
        if (this.stopped || this.stream !== stream) return;
        this.audioActive = false;
        this.teardownAudio();
        this.callbacks.onError('A captura de áudio terminou. Use “Trocar tela” para compartilhar o som novamente.');
        void this.emitStats();
      }, { once: true });
    }
  }

  private teardownAudio(): void {
    void this.audioReader?.cancel().catch(() => undefined);
    this.audioReader = null;
    try {
      if (this.audioEncoder && this.audioEncoder.state !== 'closed') {
        this.audioEncoder.close();
      }
    } catch {
      // Ignora.
    }
    this.audioEncoder = null;
  }

  private setupAudio(audioTrack: MediaStreamTrack): void {
    this.teardownAudio();
    const Processor = (globalThis as unknown as { MediaStreamTrackProcessor?: MediaStreamTrackProcessorCtor })
      .MediaStreamTrackProcessor;
    const warn = () => this.callbacks.onError(
      'Não foi possível enviar o áudio pelo relay. Tente compartilhar uma aba com som no Chrome ou Edge.',
    );
    if (!Processor || typeof AudioEncoder === 'undefined') {
      warn();
      return;
    }
    // O ciclo do áudio pertence ao leitor da fonte. Reiniciar o vídeo não o invalida.
    let reader: ReadableStreamDefaultReader<AudioData>;
    try {
      reader = new Processor<AudioData>({ track: audioTrack }).readable.getReader();
    } catch {
      warn();
      return;
    }
    this.audioReader = reader;
    const fail = () => {
      if (this.audioReader !== reader) return;
      this.teardownAudio();
      if (!this.stopped && audioTrack.readyState === 'live') warn();
    };

    // Alguns navegadores entregam blocos com formato diferente de getSettings().
    // Configure o Opus e o receptor com o formato efetivamente capturado.
    void this.readAudioLoop(reader, fail).catch(fail);
  }

  private async readAudioLoop(reader: ReadableStreamDefaultReader<AudioData>, fail: () => void): Promise<void> {
    while (this.audioReader === reader && !this.stopped) {
      const { value: data, done } = await reader.read();
      if (done || !data) {
        fail();
        return;
      }
      try {
        if (this.audioReader !== reader || this.stopped) return;
        if (!this.audioEncoder) {
          const { sampleRate, numberOfChannels } = data;
          const config = { codec: 'opus', sampleRate, numberOfChannels, bitrate: 128_000 };
          const support = await AudioEncoder.isConfigSupported(config);
          if (this.audioReader !== reader || this.stopped) return;
          if (!support.supported) {
            fail();
            return;
          }
          this.audioEncoder = new AudioEncoder({
            output: (chunk) => {
              if (this.audioReader === reader) this.onAudioChunk(chunk);
            },
            error: fail,
          });
          this.audioEncoder.configure(config);
          this.sendJson(MessageType.AudioInit, { codec: 'opus', sampleRate, numberOfChannels });
        }
        if (!this.audioMuted) this.audioEncoder.encode(data);
      } finally {
        data.close();
      }
    }
  }

  private onAudioChunk(chunk: EncodedAudioChunk): void {
    const ws = this.ws;
    if (this.stopped || this.audioMuted || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > this.hardBufferBytes() * 1.5) return;
    const data = new Uint8Array(chunk.byteLength);
    chunk.copyTo(data);
    const ptsUs = Math.max(0, Math.round((performance.now() - this.startMs) * 1000));
    const sentAtUs = Date.now() * 1000;
    ws.send(
      encodeMediaPacket(MessageType.AudioFrame, 0, 1, this.audioSeq++, ptsUs, sentAtUs, data),
    );
    this.sentBytes.push(data.byteLength);
  }

  private sendJson(kind: MessageType, body: unknown): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodePacket(kind, 0, 0, new TextEncoder().encode(JSON.stringify(body))));
  }

  private sendPing(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const payload = new Uint8Array(8);
    new DataView(payload.buffer).setFloat64(0, nowMs(), true);
    this.ws.send(encodePacket(MessageType.Ping, 0, this.pingSeq++, payload));
  }

  private async emitStats(): Promise<void> {
    if (this.stopped) return;
    if (!this.wsFallbackActive && this.rtcPeers.size > 0) {
      let totalKbps = 0;
      let width = this.codedWidth;
      let height = this.codedHeight;
      let fps = 0;
      let rttMs: number | null = null;
      const now = performance.now();

      for (const peer of this.rtcPeers.values()) {
        if (peer.pc.connectionState !== 'connected' && peer.pc.iceConnectionState !== 'connected') {
          continue;
        }
        try {
          const report = await peer.pc.getStats();
          let bytesSent = 0;
          report.forEach((stat) => {
            if (stat.type === 'outbound-rtp' && (stat as RTCOutboundRtpStreamStats).kind === 'video') {
              const s = stat as RTCOutboundRtpStreamStats & {
                frameWidth?: number;
                frameHeight?: number;
                framesPerSecond?: number;
              };
              bytesSent += s.bytesSent ?? 0;
              if (s.frameWidth) width = s.frameWidth;
              if (s.frameHeight) height = s.frameHeight;
              if (typeof s.framesPerSecond === 'number' && s.framesPerSecond > fps) {
                fps = s.framesPerSecond;
              }
            } else if (stat.type === 'candidate-pair') {
              const p = stat as RTCIceCandidatePairStats;
              if (p.state === 'succeeded' && typeof p.currentRoundTripTime === 'number') {
                rttMs = p.currentRoundTripTime * 1000;
              }
            }
          });
          if (peer.prevStatsAt > 0 && now > peer.prevStatsAt && bytesSent >= peer.prevBytesSent) {
            totalKbps += ((bytesSent - peer.prevBytesSent) * 8) / (now - peer.prevStatsAt);
          }
          peer.prevBytesSent = bytesSent;
          peer.prevStatsAt = now;
        } catch {
          // Ignora erro transitório de getStats.
        }
      }
      this.rtcStatsCache = {
        width,
        height,
        fps,
        bitrateKbps: totalKbps,
        rttMs,
        codec: `WebRTC UDP (${this.rtcPeers.size})`,
      };
    } else if (!this.wsFallbackActive) {
      this.rtcStatsCache = null;
    }

    const rtc = this.rtcStatsCache;
    this.callbacks.onStats({
      width: rtc ? rtc.width : this.codedWidth,
      height: rtc ? rtc.height : this.codedHeight,
      fps: rtc ? rtc.fps : this.sentFps.rate(),
      targetFps: this.targetFps,
      targetBitrateKbps: Math.round(this.activeQuality.bitrateBps / 1000),
      ceilingHeight: this.ceilingQuality.height,
      ceilingFps: this.ceilingQuality.fps,
      ceilingBitrateKbps: Math.round(this.ceilingQuality.bitrateBps / 1000),
      bitrateKbps: rtc ? rtc.bitrateKbps : (this.sentBytes.sumPerSecond() * 8) / 1000,
      framesSent: this.framesSent,
      framesDropped: this.framesDropped,
      codec: rtc ? rtc.codec : this.codecName,
      audioActive: this.audioActive,
      audioMuted: this.audioMuted,
      bufferedBytes: this.ws?.bufferedAmount ?? 0,
      rttMs: rtc?.rttMs ?? this.rttMs,
      autoAdapt: this.autoAdapt,
      adapted: this.wsFallbackActive ? this.isAdapted() : false,
      adaptReason: this.wsFallbackActive ? this.adaptReason : null,
    });
  }

  private stopMediaPumps(): void {
    this.pumpGen++;
    if (this.fallbackRaf) {
      cancelAnimationFrame(this.fallbackRaf);
      this.fallbackRaf = 0;
    }
    void this.videoReader?.cancel().catch(() => undefined);
    this.videoReader = null;
    if (this.fallbackVideo) {
      this.fallbackVideo.srcObject = null;
      this.fallbackVideo = null;
    }
    this.teardownAudio();
  }

  stop(reason = 'Transmissão encerrada.'): void {
    if (this.stopped) return;
    this.stopped = true;
    this.cleanup(true);
    this.callbacks.onEnded(reason);
  }

  private cleanup(sendStreamEnd: boolean): void {
    window.clearInterval(this.pingTimer);
    window.clearInterval(this.statsTimer);
    window.clearInterval(this.abrTimer);
    for (const id of [...this.rtcPeers.keys()]) {
      this.closeRtcPeer(id);
    }
    this.wsFallbackActive = false;
    this.stopMediaPumps();

    if (sendStreamEnd && this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(encodePacket(MessageType.StreamEnd, 0, 0));
      } catch {
        // Ignora erro ao encerrar.
      }
    }

    try {
      if (this.videoEncoder && this.videoEncoder.state !== 'closed') this.videoEncoder.close();
    } catch {
      // Ignora.
    }
    this.videoEncoder = null;
    this.currentVideoConfig = null;

    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;

    try {
      this.ws?.close(1000);
    } catch {
      // Ignora.
    }
    this.ws = null;
  }
}

function parseJson<T>(payload: Uint8Array): T | null {
  try {
    return JSON.parse(new TextDecoder().decode(payload)) as T;
  } catch {
    return null;
  }
}
