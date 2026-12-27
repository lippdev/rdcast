// Player WebCodecs: H.264 → canvas, Opus → Web Audio.
//
// Vídeo e áudio começam com a mesma margem para variações de entrega.
// Se o decoder acumular quadros, os quadros delta são descartados até
// o próximo keyframe (nunca cresce uma fila sem limite).

import { Flags, MessageType, type Packet } from './protocol';
import { Window, mean, nowMs, percentile } from './metrics';

/**
 * Quadros pendentes no decoder acima disso disparam descarte até o próximo keyframe.
 * Valor de 24 (~400 ms a 60 fps) absorve retransmissões de 1-2 RTTs TCP (~155-310 ms)
 * sem jogar o GOP fora nem disparar tempestade de KeyframeRequest.
 */
const MAX_DECODE_QUEUE = 24;
/** Limite máximo de quadros decodificados na fila de apresentação (~500 ms a 60 fps). */
const MAX_RENDER_QUEUE = 30;
/**
 * Jitter buffer de vídeo (ms): na rota Brasil ↔ EUA (~155 ms de RTT), 1 retransmissão TCP
 * trava a entrega por ~160-300 ms (Head-of-Line blocking). 260 ms absorve 1-2 RTTs mantendo
 * 60 fps contínuos sem congelamento perceptível.
 */
const VIDEO_BUFFER_MIN_MS = 260;
const VIDEO_BUFFER_MAX_MS = 380;
/**
 * Ao entrar, o relay envia de uma vez o GOP em cache (até ~1 s de vídeo) para
 * a imagem aparecer na hora. Nessa janela a fila do decoder cresce de propósito
 * e não deve disparar descarte.
 */
const CATCH_UP_WINDOW_MS = 1500;
const CATCH_UP_MAX_QUEUE = 120;
/** Jitter buffer de áudio (s) — sincronizado com VIDEO_BUFFER_MIN_MS (260 ms). */
const AUDIO_LEAD_S = 0.26;
/** Áudio agendado além disso é considerado atrasado e o relógio é reiniciado. */
const AUDIO_MAX_AHEAD_S = 0.65;
/** Limite de PTS rastreados para o cálculo de latência. */
const MAX_PENDING_PTS = 120;
/** Reinicializações do decoder após erro antes de desistir. */
const MAX_DECODER_RESTARTS = 20;

interface VideoInit {
  codec: string;
  codedWidth: number;
  codedHeight: number;
  framerate: number;
}

interface AudioInit {
  codec: string;
  sampleRate: number;
  numberOfChannels: number;
}

export interface PlayerHooks {
  activity?: boolean;
  /** Converte um timestamp do servidor (µs) para o relógio local (ms). */
  serverToLocalMs(serverUs: number): number | null;
  requestKeyframe(): void;
  onFrameRendered?(): void;
}

export class Player {
  private video: VideoDecoder | null = null;
  private audio: AudioDecoder | null = null;
  private audioCtx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private nextAudioTime = 0;
  /** (instante do AudioContext, PTS em µs) dos blocos agendados, para medir A/V skew. */
  private audioSchedule: { at: number; ptsUs: number }[] = [];
  private lastVideoPtsUs: number | null = null;
  private waitingKeyframe = true;
  private catchUpUntil = 0;
  private sentAtByPts = new Map<number, number>();
  private renderQueue: { frame: VideoFrame; ptsMs: number; sentAt: number | undefined }[] = [];
  private renderRaf = 0;
  private clockAnchorLocalMs: number | null = null;
  private clockAnchorPtsMs = 0;
  private playoutDelayMs = VIDEO_BUFFER_MIN_MS;
  private lastUnderrunMs = 0;
  private ctx2d: CanvasRenderingContext2D | null;
  private volume = 0.8;

  videoInit: VideoInit | null = null;
  videoSupported: boolean | null = null;
  audioSupported: boolean | null = null;

  readonly stats = {
    received: new Window(2000),
    decoded: new Window(2000),
    bytes: new Window(2000),
    latency: new Window(5000),
    lastLatency: null as number | null,
    framesDecoded: 0,
    framesDropped: 0,
    decodeErrors: 0,
    audioUnderruns: 0,
    keyframeRequests: 0,
  };

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly hooks: PlayerHooks,
  ) {
    // Sem `desynchronized: true`: no Chrome/Windows (ANGLE D3D11) isso gera artefatos brancos e tearing.
    this.ctx2d = canvas.getContext('2d', { alpha: false });
  }

  handle(packet: Packet): void {
    const { header, payload } = packet;
    switch (header.type) {
      case MessageType.VideoInit:
        this.configureVideo(JSON.parse(new TextDecoder().decode(payload)) as VideoInit);
        break;
      case MessageType.AudioInit:
        this.configureAudio(JSON.parse(new TextDecoder().decode(payload)) as AudioInit);
        break;
      case MessageType.VideoFrame:
        this.onVideoFrame(packet);
        break;
      case MessageType.AudioFrame:
        this.onAudioFrame(packet);
        break;
    }
  }

  private configureVideo(init: VideoInit): void {
    this.videoInit = init;
    const config: VideoDecoderConfig = {
      codec: init.codec,
      codedWidth: init.codedWidth,
      codedHeight: init.codedHeight,
      optimizeForLatency: true,
      // Sem `description`: o fluxo é Annex B, com SPS/PPS em cada keyframe.
    };
    if (typeof VideoDecoder === 'undefined') {
      this.videoSupported = false;
      return;
    }
    // A verificação de suporte roda em paralelo para não perder o primeiro keyframe.
    VideoDecoder.isConfigSupported(config).then(
      (s) => (this.videoSupported = s.supported === true),
      () => (this.videoSupported = false),
    );

    this.video?.close();
    this.video = new VideoDecoder({
      output: (frame) => this.renderFrame(frame),
      error: (e) => {
        console.warn('[vellcast] erro no VideoDecoder', e);
        this.stats.decodeErrors++;
        this.video = null;
        // Reconfigura e retoma a partir do próximo keyframe, com limite de tentativas.
        if (this.videoInit && this.videoSupported !== false && this.stats.decodeErrors < MAX_DECODER_RESTARTS) {
          this.configureVideo(this.videoInit);
        }
      },
    });
    this.video.configure(config);
    this.waitingKeyframe = true;
  }

  private onVideoFrame({ header, payload }: Packet): void {
    this.stats.received.push(1);
    this.stats.bytes.push(payload.byteLength);
    const decoder = this.video;
    if (!decoder || decoder.state !== 'configured') return;

    const keyframe = (header.flags & Flags.Keyframe) !== 0;
    if (keyframe && this.waitingKeyframe) this.catchUpUntil = nowMs() + CATCH_UP_WINDOW_MS;
    const limit = nowMs() < this.catchUpUntil ? CATCH_UP_MAX_QUEUE : MAX_DECODE_QUEUE;
    if (!keyframe && decoder.decodeQueueSize > limit && (!this.hooks.activity || !this.waitingKeyframe)) {
      this.waitingKeyframe = true;
      this.hooks.requestKeyframe();
      this.stats.keyframeRequests++;
    }
    if (this.waitingKeyframe) {
      if (!keyframe) {
        this.stats.framesDropped++;
        return;
      }
      this.waitingKeyframe = false;
    }

    this.sentAtByPts.set(header.ptsUs, header.sentAtUs);
    if (this.sentAtByPts.size > MAX_PENDING_PTS) {
      const oldest = this.sentAtByPts.keys().next().value;
      if (oldest !== undefined) this.sentAtByPts.delete(oldest);
    }
    decoder.decode(
      new EncodedVideoChunk({ type: keyframe ? 'key' : 'delta', timestamp: header.ptsUs, data: payload }),
    );
  }

  private renderFrame(frame: VideoFrame): void {
    const sentAt = this.sentAtByPts.get(frame.timestamp);
    if (sentAt !== undefined) {
      this.sentAtByPts.delete(frame.timestamp);
    }
    const ptsMs = frame.timestamp / 1000;

    // Com a aba oculta, não acumula quadros em memória nem trava o retorno.
    if (typeof document !== 'undefined' && document.hidden) {
      this.lastVideoPtsUs = frame.timestamp;
      this.stats.decoded.push(1, nowMs());
      this.stats.framesDecoded++;
      frame.close();
      return;
    }

    const now = performance.now();
    // Ancora ou re-ancora o relógio de apresentação no primeiro quadro ou após pausa/descontinuidade.
    if (this.clockAnchorLocalMs === null) {
      this.clockAnchorLocalMs = now;
      this.clockAnchorPtsMs = ptsMs;
    } else {
      const expectedPtsMs = this.clockAnchorPtsMs + (now - this.clockAnchorLocalMs);
      const driftMs = ptsMs - expectedPtsMs;
      if (Math.abs(driftMs) > 450) {
        // Pausa longa de tela estática ou reconfiguração do encoder: reancora sem travar.
        this.clockAnchorLocalMs = now;
        this.clockAnchorPtsMs = ptsMs;
      } else if (this.hooks.activity && this.lastVideoPtsUs === null && driftMs > 0) {
        // Antes da primeira apresentação, a rajada do cache pode chegar em poucos ms.
        // Alinha ao quadro mais recente sem acelerar a reprodução depois de começar.
        this.clockAnchorPtsMs += driftMs;
      } else if (driftMs > 20) {
        // Relógio do emissor ligeiramente adiantado (ou rajada recuperada): acompanha suave.
        this.clockAnchorPtsMs += driftMs * 0.15;
      }
    }

    this.renderQueue.push({ frame, ptsMs, sentAt });
    while (this.renderQueue.length > MAX_RENDER_QUEUE) {
      const dropped = this.renderQueue.shift();
      dropped?.frame.close();
    }

    if (!this.renderRaf) {
      this.renderRaf = requestAnimationFrame((ts) => this.drainRenderQueue(ts));
    }
  }

  private drainRenderQueue(rafNow: number): void {
    this.renderRaf = 0;
    if (this.renderQueue.length === 0 || this.clockAnchorLocalMs === null) return;

    const playheadPtsMs =
      this.clockAnchorPtsMs + (rafNow - this.clockAnchorLocalMs) - this.playoutDelayMs;

    // Escolhe o quadro mais recente cujo PTS já venceu (respeita 60 fps mesmo em monitores 144/240 Hz).
    let chosen: { frame: VideoFrame; ptsMs: number; sentAt: number | undefined } | null = null;
    while (this.renderQueue.length > 0 && this.renderQueue[0].ptsMs <= playheadPtsMs) {
      chosen?.frame.close();
      chosen = this.renderQueue.shift()!;
    }

    if (chosen) {
      const { frame, sentAt } = chosen;
      const now = nowMs();

      if (sentAt !== undefined) {
        const sentLocal = this.hooks.serverToLocalMs(sentAt);
        if (sentLocal !== null) {
          const latency = now - sentLocal;
          this.stats.latency.push(latency, now);
          this.stats.lastLatency = latency;
        }
      }
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth;
        this.canvas.height = frame.displayHeight;
      }
      this.ctx2d?.drawImage(frame, 0, 0);
      this.lastVideoPtsUs = frame.timestamp;
      this.stats.decoded.push(1, now);
      this.stats.framesDecoded++;
      frame.close();
      if (this.ctx2d) this.hooks.onFrameRendered?.();

      // Na Activity, preserve a margem por mais tempo após uma falha. A recuperação
      // lenta evita saltos de vários quadros durante uma oscilação do proxy.
      const recoveryMs = this.hooks.activity ? 12_000 : 6000;
      const recoveryStep = this.hooks.activity ? 0.25 : 2;
      if (this.renderQueue.length === 0 && rafNow - this.lastUnderrunMs > 800) {
        this.lastUnderrunMs = rafNow;
        this.playoutDelayMs = Math.min(VIDEO_BUFFER_MAX_MS, this.playoutDelayMs + 25);
      } else if (this.renderQueue.length > 0 && rafNow - this.lastUnderrunMs > recoveryMs) {
        this.playoutDelayMs = Math.max(VIDEO_BUFFER_MIN_MS, this.playoutDelayMs - recoveryStep);
      }
    }

    if (this.renderQueue.length > 0) {
      this.renderRaf = requestAnimationFrame((ts) => this.drainRenderQueue(ts));
    }
  }

  private clearRenderQueue(): void {
    if (this.renderRaf) {
      cancelAnimationFrame(this.renderRaf);
      this.renderRaf = 0;
    }
    while (this.renderQueue.length > 0) {
      this.renderQueue.shift()?.frame.close();
    }
    this.clockAnchorLocalMs = null;
    this.clockAnchorPtsMs = 0;
    this.playoutDelayMs = VIDEO_BUFFER_MIN_MS;
    this.lastUnderrunMs = 0;
  }

  private configureAudio(init: AudioInit): void {
    if (typeof AudioDecoder === 'undefined') {
      this.audioSupported = false;
      return;
    }
    const config: AudioDecoderConfig = {
      codec: init.codec,
      sampleRate: init.sampleRate,
      numberOfChannels: init.numberOfChannels,
    };
    AudioDecoder.isConfigSupported(config).then(
      (s) => (this.audioSupported = s.supported === true),
      () => (this.audioSupported = false),
    );

    this.audio?.close();
    this.audio = new AudioDecoder({
      output: (data) => this.playAudio(data),
      error: (e) => {
        console.warn('[vellcast] erro no AudioDecoder', e);
        this.audio = null;
      },
    });
    this.audio.configure(config);
  }

  private onAudioFrame({ header, payload }: Packet): void {
    // Sem AudioContext ativo (precisa de gesto do usuário) o áudio não é decodificado.
    if (!this.audio || this.audio.state !== 'configured' || this.audioCtx?.state !== 'running') return;
    this.audio.decode(new EncodedAudioChunk({ type: 'key', timestamp: header.ptsUs, data: payload }));
  }

  private playAudio(data: AudioData): void {
    const ctx = this.audioCtx;
    if (!ctx || !this.gain) {
      data.close();
      return;
    }
    const buffer = ctx.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
    for (let ch = 0; ch < data.numberOfChannels; ch++) {
      const plane = new Float32Array(data.numberOfFrames);
      data.copyTo(plane, { planeIndex: ch, format: 'f32-planar' });
      buffer.copyToChannel(plane, ch);
    }
    const ptsUs = data.timestamp;
    data.close();

    const now = ctx.currentTime;
    const lead = this.hooks.activity ? this.playoutDelayMs / 1000 : AUDIO_LEAD_S;
    if (this.nextAudioTime < now) {
      if (this.nextAudioTime > 0) this.stats.audioUnderruns++;
      this.nextAudioTime = now + lead;
    } else if (this.nextAudioTime - now > AUDIO_MAX_AHEAD_S) {
      // Acúmulo excessivo: descarta este bloco e reancora o relógio.
      this.nextAudioTime = now + lead;
      return;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    source.start(this.nextAudioTime);
    this.audioSchedule.push({ at: this.nextAudioTime, ptsUs });
    if (this.audioSchedule.length > 50) this.audioSchedule.shift();
    this.nextAudioTime += buffer.duration;
  }

  /** Deve ser chamado a partir de um gesto do usuário (política de autoplay). */
  async enableAudio(): Promise<void> {
    if (!this.audioCtx) {
      this.audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.gain = this.audioCtx.createGain();
      this.gain.gain.value = this.volume;
      this.gain.connect(this.audioCtx.destination);
    }
    await this.audioCtx.resume();
  }

  setVolume(v: number): void {
    this.volume = v;
    if (this.gain) this.gain.gain.value = v;
  }

  audioState(): string {
    if (this.audioSupported === false) return 'decoder indisponível';
    return this.audioCtx?.state ?? 'desativado';
  }

  /** Diferença entre o PTS do vídeo exibido e o PTS do áudio audível (ms). Positivo = vídeo adiantado. */
  avSkewMs(): number | null {
    const ctx = this.audioCtx;
    if (!ctx || ctx.state !== 'running' || this.lastVideoPtsUs === null) return null;
    const t = ctx.currentTime - (ctx.outputLatency || ctx.baseLatency || 0);
    let playing: { at: number; ptsUs: number } | undefined;
    for (const s of this.audioSchedule) {
      if (s.at <= t) playing = s;
      else break;
    }
    if (!playing) return null;
    const audioPtsUs = playing.ptsUs + (t - playing.at) * 1e6;
    return (this.lastVideoPtsUs - audioPtsUs) / 1000;
  }

  latencySummary() {
    const values = this.stats.latency.values();
    return { mean: mean(values), p95: percentile(values, 95), last: this.stats.lastLatency };
  }

  decodeQueue(): number {
    return this.video?.decodeQueueSize ?? 0;
  }

  /** Descarta o estado de decodificação (nova conexão ou nova transmissão). */
  reset(): void {
    this.clearRenderQueue();
    this.video?.close();
    this.audio?.close();
    this.video = null;
    this.videoInit = null;
    this.videoSupported = null;
    this.stats.decodeErrors = 0;
    this.audio = null;
    this.sentAtByPts.clear();
    this.audioSchedule = [];
    this.nextAudioTime = 0;
    this.lastVideoPtsUs = null;
    this.waitingKeyframe = true;
  }

  close(): void {
    this.reset();
    void this.audioCtx?.close();
    this.audioCtx = null;
  }
}
