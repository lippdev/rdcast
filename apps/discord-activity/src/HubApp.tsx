import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Activity,
  Clock3,
  Download,
  Laptop,
  LayoutGrid,
  Link2,
  Maximize2,
  Minimize2,
  MonitorUp,
  Pencil,
  PictureInPicture2,
  Pin,
  Plus,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Trash2,
  Tv,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { OFFICIAL_SITE, openOfficialSite } from './discord';
import type { ActivitySession } from './DiscordHub';
import { BrandMark } from './BrandMark';
import { Connection, wsUrl } from './connection';
import {
  HubApiError,
  buildPrivateLink,
  createHubRoom,
  deleteHubRoom,
  extractHubKeyFromHash,
  fetchDesktopApp,
  fetchHub,
  joinHubRoom,
  loadDisplayName,
  loadSavedHubKey,
  saveDisplayName,
  saveHubKey,
  shareHubRoom,
  type HubOverview,
  type HubRoom,
} from './hub';
import type { Participant, Presence } from './protocol';
import {
  BrowserPublisher,
  FPS_OPTIONS,
  RESOLUTION_OPTIONS,
  STREAM_PRESETS,
  browserPublishSupported,
  type PublisherStats,
  type StreamQuality,
} from './publisher';
import { StreamTile, type TileStats } from './StreamTile';
import { MAX_GUEST_NAME, sanitizeGuestName } from './watch';

const POLL_INTERVAL_MS = 2500;
const HUD_IDLE_MS = 2400;
const EASE_OUT: [number, number, number, number] = [0.23, 1, 0.32, 1];
const fmt = (v: number | null | undefined, digits = 0) => (v == null ? '—' : v.toFixed(digits));

interface ActiveEntry {
  id: string;
  label: string;
  isLocal: boolean;
  viewers: number;
}

function participantLabel(p: Participant): string {
  return p.name ?? (p.role === 'publisher' ? 'Transmissor' : 'Participante');
}

function initialKey(): string | null {
  const fromHash = extractHubKeyFromHash(location.hash);
  if (fromHash) {
    saveHubKey(fromHash);
    return fromHash;
  }
  return loadSavedHubKey();
}

export function HubApp({ activity }: { activity?: ActivitySession }) {
  const activityToken = activity?.token;
  const [privateKey, setHubKey] = useState<string | null>(() => activityToken ? null : initialKey());
  const hubKey = activityToken ?? privateKey;
  const [keyInput, setKeyInput] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [webOverview, setOverview] = useState<HubOverview | null>(null);
  const overview = activity?.overview ?? webOverview;
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(activity?.overview.defaultRoomId ?? null);
  const [confirmedName, setConfirmedName] = useState<string | null>(() => {
    const saved = sanitizeGuestName(loadDisplayName());
    return saved ?? (activityToken ? 'Discord' : null);
  });
  const [nickDraft, setNickDraft] = useState(() => loadDisplayName());
  const [showRenameModal, setShowRenameModal] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [presence, setPresence] = useState<Presence | null>(null);

  // Criar sala (inline discreto)
  const [addingRoom, setAddingRoom] = useState(false);
  const [newRoomName, setNewRoomName] = useState('');
  const [roomBusy, setRoomBusy] = useState(false);

  // Configurações da live (editáveis antes e DURANTE a live)
  const [quality, setQuality] = useState<StreamQuality>({
    width: STREAM_PRESETS[0].width,
    height: STREAM_PRESETS[0].height,
    fps: STREAM_PRESETS[0].fps,
    bitrateBps: STREAM_PRESETS[0].bitrateBps,
  });
  const [includeAudio, setIncludeAudio] = useState(true);
  const [autoAdapt, setAutoAdapt] = useState(true);
  const [audioMuted, setAudioMuted] = useState(false);
  const [showStartModal, setShowStartModal] = useState(false);
  const [showQualityPopover, setShowQualityPopover] = useState(false);
  const [applyingQuality, setApplyingQuality] = useState(false);
  const [switchingScreen, setSwitchingScreen] = useState(false);

  // Estado da própria transmissão
  const [publishingRoomId, setPublishingRoomId] = useState<string | null>(null);
  const [myStreamId, setMyStreamId] = useState<string | null>(null);
  const [pubStats, setPubStats] = useState<PublisherStats | null>(null);
  const [pubStarting, setPubStarting] = useState(false);

  // Estado do player multi-live (Lado a lado vs Foco único + Áudio + Métricas + PiP + Fullscreen)
  const [viewMode, setViewMode] = useState<'grid' | string>('grid');
  const [audioStreamId, setAudioStreamId] = useState<string | null>(null);
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [volume, setVolume] = useState(0.8);
  const [showStats, setShowStats] = useState(false);
  const [tileStats, setTileStats] = useState<Record<string, TileStats>>({});
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [isPip, setIsPip] = useState(false);
  const [hudVisible, setHudVisible] = useState(false);

  const [downloadingDesktop, setDownloadingDesktop] = useState(false);
  const [desktopModal, setDesktopModal] = useState<string | null>(null);

  const publisherRef = useRef<BrowserPublisher | null>(null);
  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewStreamRef = useRef<MediaStream | null>(null);
  const qualityPopoverRef = useRef<HTMLDivElement | null>(null);
  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const pipVideoRef = useRef<HTMLVideoElement | null>(null);
  const pipStreamRef = useRef<MediaStream | null>(null);
  const tileCanvasesRef = useRef<Map<string, HTMLVideoElement | HTMLCanvasElement>>(new Map());
  const hudTimerRef = useRef<number | undefined>(undefined);
  const hudPinnedRef = useRef(false);

  useEffect(() => {
    if (!hubKey || activityToken) return;
    if (!extractHubKeyFromHash(location.hash)) {
      try {
        history.replaceState(null, '', `/#chave=${encodeURIComponent(hubKey)}`);
      } catch {
        // Opcional.
      }
    }
  }, [hubKey, activityToken]);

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
    document.addEventListener('enterpictureinpicture', onEnter, true);
    document.addEventListener('leavepictureinpicture', onLeave, true);
    return () => {
      document.removeEventListener('enterpictureinpicture', onEnter, true);
      document.removeEventListener('leavepictureinpicture', onLeave, true);
      if (document.pictureInPictureElement) {
        void document.exitPictureInPicture().catch(() => undefined);
      }
      pipStreamRef.current?.getTracks().forEach((t) => t.stop());
      pipStreamRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!desktopModal && !showQualityPopover && !showStartModal && !showRenameModal && !contextMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDesktopModal(null);
        setShowQualityPopover(false);
        setShowStartModal(false);
        setShowRenameModal(false);
        setContextMenu(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [desktopModal, showQualityPopover, showStartModal, showRenameModal, contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    window.addEventListener('pointerdown', close);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('pointerdown', close);
      window.removeEventListener('scroll', close, true);
    };
  }, [contextMenu]);

  useEffect(() => {
    if (!showQualityPopover) return;
    const onPointerDown = (e: PointerEvent) => {
      if (!qualityPopoverRef.current?.contains(e.target as Node)) {
        setShowQualityPopover(false);
      }
    };
    window.addEventListener('pointerdown', onPointerDown);
    return () => window.removeEventListener('pointerdown', onPointerDown);
  }, [showQualityPopover]);

  const refreshHub = useCallback(async (key: string) => {
    try {
      const data = await fetchHub(key);
      setOverview(data);
      setAuthError(null);
      setSelectedRoomId((current) => {
        if (current && data.rooms.some((r) => r.id === current)) return current;
        return data.defaultRoomId;
      });
    } catch (err) {
      if (err instanceof HubApiError && err.status === 401) {
        setAuthError('Chave de acesso inválida. Verifique o link privado do grupo.');
        setOverview(null);
        saveHubKey(null);
        setHubKey(null);
      }
    }
  }, []);

  useEffect(() => {
    if (!hubKey || activityToken) return;
    void refreshHub(hubKey);
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshHub(hubKey);
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [hubKey, refreshHub, activityToken]);

  // Conexão leve de presença no lobby da sala (só conecta após o usuário definir o nick).
  useEffect(() => {
    if (activityToken || !hubKey || !selectedRoomId || !confirmedName) return;
    let cancelled = false;
    let conn: Connection | null = null;
    setPresence(null);
    setViewMode('grid');
    setAudioStreamId(null);
    setTileStats({});

    joinHubRoom(hubKey, selectedRoomId, confirmedName)
      .then((res) => {
        if (cancelled) return;
        conn = new Connection(
          { url: wsUrl(), viewerToken: res.viewerToken },
          {
            onPacket: () => undefined,
            onConnected: () => undefined,
            onStatus: () => undefined,
            onPresence: (p) => {
              if (!cancelled) setPresence(p);
            },
          },
        );
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      conn?.close();
    };
  }, [hubKey, selectedRoomId, confirmedName, activityToken]);

  useEffect(() => {
    return () => {
      window.clearTimeout(hudTimerRef.current);
      publisherRef.current?.stop();
    };
  }, []);

  const revealHud = useCallback(() => {
    setHudVisible(true);
    window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => {
      if (!hudPinnedRef.current) setHudVisible(false);
    }, HUD_IDLE_MS);
  }, []);

  useEffect(() => {
    if (activityToken) revealHud();
  }, [activityToken, selectedRoomId, revealHud]);

  const hideHud = useCallback(() => {
    window.clearTimeout(hudTimerRef.current);
    if (!hudPinnedRef.current) setHudVisible(false);
  }, []);

  const registerCanvas = useCallback((streamId: string, el: HTMLVideoElement | HTMLCanvasElement | null) => {
    if (el) tileCanvasesRef.current.set(streamId, el);
    else tileCanvasesRef.current.delete(streamId);
  }, []);

  const handleTileStats = useCallback((streamId: string, st: TileStats) => {
    setTileStats((prev) => ({ ...prev, [streamId]: st }));
  }, []);

  const selectedRoom = overview?.rooms.find((r) => r.id === selectedRoomId) ?? overview?.rooms[0] ?? null;
  const isPublishingHere = Boolean(selectedRoom && publishingRoomId === selectedRoom.id && myStreamId);

  // Lista unificada de lives ativas na sala (sua live local + lives remotas dos outros).
  const activeEntries = useMemo<ActiveEntry[]>(() => {
    if (!selectedRoom) return [];
    const list: ActiveEntry[] = [];
    if (isPublishingHere && myStreamId) {
      const serverSelf = selectedRoom.streams.find((s) => s.id === myStreamId);
      list.push({
        id: myStreamId,
        label: confirmedName ? `${confirmedName} (você)` : 'Você',
        isLocal: true,
        viewers: serverSelf?.viewers ?? 0,
      });
    }
    for (const s of selectedRoom.streams) {
      if (isPublishingHere && s.id === myStreamId) continue;
      list.push({
        id: s.id,
        label: s.sharerName ?? 'Transmissor',
        isLocal: false,
        viewers: s.viewers,
      });
    }
    return list;
  }, [selectedRoom, isPublishingHere, myStreamId, confirmedName]);

  // Se a live focada acabou, volta automaticamente para 'grid'.
  useEffect(() => {
    if (viewMode !== 'grid' && !activeEntries.some((e) => e.id === viewMode)) {
      setViewMode('grid');
    }
  }, [viewMode, activeEntries]);

  // Mantém audioStreamId apontando para uma live remota visível.
  const visibleEntries = useMemo(() => {
    if (viewMode === 'grid') return activeEntries;
    const match = activeEntries.find((e) => e.id === viewMode);
    return match ? [match] : activeEntries;
  }, [viewMode, activeEntries]);

  useEffect(() => {
    const visibleRemotes = visibleEntries.filter((e) => !e.isLocal);
    if (visibleRemotes.length === 0) {
      setAudioStreamId(null);
      return;
    }
    if (!audioStreamId || !visibleRemotes.some((e) => e.id === audioStreamId)) {
      setAudioStreamId(visibleRemotes[0].id);
    }
  }, [visibleEntries, audioStreamId]);

  // Associa o preview local <video> sempre que o tile local estiver visível.
  const localTileVisible = visibleEntries.some((e) => e.isLocal);
  useEffect(() => {
    const el = previewVideoRef.current;
    if (el && previewStreamRef.current && localTileVisible) {
      if (el.srcObject !== previewStreamRef.current) {
        el.srcObject = previewStreamRef.current;
      }
      void el.play().catch(() => undefined);
    }
  }, [localTileVisible, myStreamId]);

  const submitKey = (e: FormEvent) => {
    e.preventDefault();
    const cleaned =
      extractHubKeyFromHash(keyInput.includes('#') ? keyInput.slice(keyInput.indexOf('#')) : '') ?? keyInput.trim();
    if (cleaned.length < 16) {
      setAuthError('Cole o link privado completo ou uma chave válida.');
      return;
    }
    saveHubKey(cleaned);
    setAuthError(null);
    setHubKey(cleaned);
    setKeyInput('');
  };

  const submitNickname = (e: FormEvent) => {
    e.preventDefault();
    const clean = sanitizeGuestName(nickDraft);
    if (!clean) return;
    saveDisplayName(clean);
    setConfirmedName(clean);
    setNickDraft(clean);
    if (showRenameModal) {
      setShowRenameModal(false);
      toast.success(`Nick alterado para "${clean}"`);
    }
  };

  const openNickContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const x = Math.min(e.clientX, window.innerWidth - 200);
    const y = Math.min(e.clientY, window.innerHeight - 104);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y) });
  };

  const openRenameModal = () => {
    setContextMenu(null);
    setNickDraft(confirmedName ?? '');
    setShowRenameModal(true);
  };

  const copyPrivateLink = async () => {
    if (!hubKey) return;
    try {
      await navigator.clipboard.writeText(buildPrivateLink(hubKey));
      toast.success('Link privado copiado');
    } catch {
      toast.info('Copie o link direto da barra de endereços.');
    }
  };

  const handleCreateRoom = async (e: FormEvent) => {
    e.preventDefault();
    if (!hubKey || roomBusy) return;
    const name = newRoomName.trim();
    if (!name) return;
    setRoomBusy(true);
    try {
      const created = await createHubRoom(hubKey, name);
      setNewRoomName('');
      setAddingRoom(false);
      await refreshHub(hubKey);
      setSelectedRoomId(created.id);
      toast.success(`Sala "${created.name}" criada`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Não foi possível criar a sala.');
    } finally {
      setRoomBusy(false);
    }
  };

  const handleDeleteRoom = async (room: HubRoom) => {
    if (!hubKey || room.isDefault) return;
    if (publishingRoomId === room.id) {
      publisherRef.current?.stop('Sala removida.');
    }
    try {
      await deleteHubRoom(hubKey, room.id);
      if (selectedRoomId === room.id && overview) {
        setSelectedRoomId(overview.defaultRoomId);
      }
      await refreshHub(hubKey);
      toast(`Sala "${room.name}" removida`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Falha ao remover a sala.');
    }
  };

  const warnIfNoAudio = (stream: MediaStream) => {
    if (includeAudio && !stream.getAudioTracks().some(track => track.readyState === 'live')) {
      toast.warning('O navegador compartilhou apenas o vídeo', {
        description: 'Use “Trocar tela” e marque a opção de compartilhar áudio. Se ela não aparecer, tente uma aba com som.',
        duration: 10000,
      });
    }
  };

  const startBrowserBroadcast = async () => {
    if (!hubKey || !selectedRoomId || !overview || pubStarting) return;
    setPubStarting(true);
    setShowQualityPopover(false);
    setShowStartModal(false);

    if (publisherRef.current) {
      publisherRef.current.stop();
      publisherRef.current = null;
    }

    try {
      const cleanName = confirmedName ?? undefined;
      const share = await shareHubRoom(hubKey, selectedRoomId, cleanName);
      setAudioMuted(false);
      const pub = new BrowserPublisher(
        share.publisherToken,
        cleanName ?? null,
        quality,
        overview.maxPublisherKbps,
        includeAudio,
        {
          onLive: (stream) => {
            warnIfNoAudio(stream);
            previewStreamRef.current = stream;
            setPublishingRoomId(selectedRoomId);
            setMyStreamId(share.streamId);
            setPubStarting(false);
            void refreshHub(hubKey);
            toast.success('Live aberta', {
              description: `${quality.height}p${quality.fps} · ${(quality.bitrateBps / 1e6).toFixed(1)} Mbps`,
            });
          },
          onStreamChanged: (stream) => {
            previewStreamRef.current = stream;
            if (previewVideoRef.current) {
              previewVideoRef.current.srcObject = stream;
              void previewVideoRef.current.play().catch(() => undefined);
            }
          },
          onStats: (st) => setPubStats(st),
          onEnded: (reason) => {
            previewStreamRef.current = null;
            publisherRef.current = null;
            setPublishingRoomId(null);
            setMyStreamId(null);
            setPubStats(null);
            setPubStarting(false);
            setShowQualityPopover(false);
            void refreshHub(hubKey);
            if (reason) toast(reason);
          },
          onError: (msg) => toast.error(msg),
        },
        autoAdapt,
      );
      publisherRef.current = pub;
      await pub.start();
    } catch (err) {
      publisherRef.current = null;
      setPubStarting(false);
      const message = err instanceof Error ? err.message : 'Não foi possível iniciar a transmissão.';
      if (!/Permission denied|NotAllowedError|cancel/i.test(message)) {
        toast.error(message);
      }
    }
  };

  const applyLiveQuality = async (next: StreamQuality) => {
    setQuality(next);
    if (!publisherRef.current) return;
    setApplyingQuality(true);
    try {
      await publisherRef.current.updateQuality(next);
      toast.success('Qualidade atualizada ao vivo', {
        description: `${next.height}p${next.fps} · ${(next.bitrateBps / 1e6).toFixed(1)} Mbps`,
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Não foi possível aplicar a qualidade.');
    } finally {
      setApplyingQuality(false);
    }
  };

  const handleSwitchScreen = async () => {
    if (!publisherRef.current || switchingScreen) return;
    setSwitchingScreen(true);
    try {
      const next = await publisherRef.current.switchScreen(includeAudio);
      if (next) {
        warnIfNoAudio(next);
        toast.success('Tela trocada ao vivo');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Não foi possível trocar a tela.');
    } finally {
      setSwitchingScreen(false);
    }
  };

  const toggleLiveAudioMute = () => {
    const next = !audioMuted;
    setAudioMuted(next);
    publisherRef.current?.setAudioMuted(next);
    toast(next ? 'Áudio da live mutado' : 'Áudio da live reativado');
  };

  const toggleAutoAdapt = () => {
    const next = !autoAdapt;
    setAutoAdapt(next);
    publisherRef.current?.setAutoAdapt(next);
    toast(next ? 'Auto-ajuste de rede ativado' : 'Qualidade fixa ativada (sem auto-ajuste)');
  };

  const stopBroadcast = () => {
    publisherRef.current?.stop('Transmissão encerrada.');
  };

  const downloadDesktop = async () => {
    if (!hubKey || downloadingDesktop) return;
    setDownloadingDesktop(true);
    try {
      const file = await fetchDesktopApp(hubKey);
      const link = document.createElement('a');
      link.href = URL.createObjectURL(file);
      link.download = 'RdCast.exe';
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    } catch {
      toast.error('Não foi possível baixar o RdCast. Tente novamente.');
    } finally {
      setDownloadingDesktop(false);
    }
  };

  const openDesktopModal = () => {
    if (selectedRoom) setDesktopModal(selectedRoom.name);
  };

  const toggleFullscreen = () => {
    const el = playerContainerRef.current;
    if (!el) return;
    if (document.fullscreenElement) void document.exitFullscreen();
    else el.requestFullscreen().catch(() => toast.error('Tela cheia bloqueada neste ambiente.'));
  };

  const pipSupported =
    typeof document !== 'undefined' &&
    'pictureInPictureEnabled' in document &&
    document.pictureInPictureEnabled;

  const togglePip = async () => {
    if (!pipSupported) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      const targetId =
        (viewMode !== 'grid' ? viewMode : audioStreamId) ??
        visibleEntries.find((e) => !e.isLocal)?.id ??
        null;
      const mediaEl = targetId ? tileCanvasesRef.current.get(targetId) : null;
      if (!mediaEl) {
        toast.info('Selecione uma live ativa com imagem para abrir o PiP.');
        return;
      }
      // WebRTC <video>: PiP nativo direto em GPU sem captureStream.
      if (mediaEl instanceof HTMLVideoElement) {
        if (mediaEl.readyState < 2) {
          toast.info('Aguarde a imagem carregar para abrir o PiP.');
          return;
        }
        await mediaEl.requestPictureInPicture();
        return;
      }
      // Fallback WebCodecs <canvas>: usa captureStream(60).
      const video = pipVideoRef.current;
      if (!video || mediaEl.width < 2 || mediaEl.height < 2) {
        toast.info('Selecione uma live ativa com imagem para abrir o PiP.');
        return;
      }
      pipStreamRef.current?.getTracks().forEach((t) => t.stop());
      const stream = mediaEl.captureStream(60);
      pipStreamRef.current = stream;
      video.srcObject = stream;
      await video.play();
      await video.requestPictureInPicture();
    } catch {
      toast.error('Não foi possível abrir o Picture-in-Picture.');
    }
  };

  // Tela de acesso privado (sem chave válida)
  if (!hubKey || !overview) {
    return (
      <div className="hub-gate">
        <motion.form
          className="hub-gate-card"
          onSubmit={submitKey}
          noValidate
          initial={{ opacity: 0, scale: 0.97, y: 6 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ duration: 0.24, ease: EASE_OUT }}
        >
          <div className="gate-brand-row">
            <BrandMark size={36} />
            <div>
              <div className="brand-title">RdCast</div>
              <div className="brand-sub">GoLive privado · 1080p60</div>
            </div>
            <span className="spacer" />
            <span className="pill-yellow">PRIVADO</span>
          </div>

          <div className="gate-headline">
            <h1>
              Entrar no grupo<span className="accent-dot">.</span>
            </h1>
            <p className="muted">
              {hubKey && !authError
                ? 'Conectando ao RdCast…'
                : 'Abra o link privado ou cole a chave abaixo para entrar nas salas.'}
            </p>
          </div>

          {(!hubKey || authError) && (
            <div className="gate-fields">
              <label htmlFor="hub-key-input">Link privado ou chave</label>
              <input
                id="hub-key-input"
                type="password"
                className="rd-input"
                placeholder="https://rdcast.nextestudios.com/#chave=…"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value)}
                autoFocus
              />
              {authError && (
                <p className="error small" role="alert">
                  {authError}
                </p>
              )}
              <button type="submit" className="primary btn-lg" disabled={!keyInput.trim()}>
                Entrar
              </button>
            </div>
          )}
        </motion.form>
      </div>
    );
  }

  // Primeiro acesso: pede o nick uma única vez e guarda em cache (localStorage)
  if (!confirmedName) {
    return (
      <div className="hub-gate">
        <motion.form
          className="hub-gate-card"
          onSubmit={submitNickname}
          noValidate
          initial={{ opacity: 0, scale: 0.97, y: 6 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ duration: 0.24, ease: EASE_OUT }}
        >
          <div className="gate-brand-row">
            <BrandMark size={36} />
            <div>
              <div className="brand-title">RdCast</div>
              <div className="brand-sub">GoLive privado · 1080p60</div>
            </div>
            <span className="spacer" />
            <span className="pill-yellow">PRIVADO</span>
          </div>

          <div className="gate-headline">
            <h1>
              Como você quer aparecer<span className="accent-dot">?</span>
            </h1>
            <p className="muted">
              Seu nick fica salvo neste navegador para entrar direto nas próximas vezes. Depois você pode alterar clicando com o botão direito no seu nome.
            </p>
          </div>

          <div className="gate-fields">
            <label htmlFor="rd-nick-input">Seu nick</label>
            <input
              id="rd-nick-input"
              className="rd-input"
              placeholder="Ex: Lipp, João…"
              maxLength={MAX_GUEST_NAME}
              autoComplete="nickname"
              autoFocus
              value={nickDraft}
              onChange={(e) => setNickDraft(e.target.value)}
            />
            <button type="submit" className="primary btn-lg" disabled={!sanitizeGuestName(nickDraft)}>
              Entrar nas salas
            </button>
          </div>
        </motion.form>
      </div>
    );
  }

  const pubCheck = browserPublishSupported();
  const maxBitrateMbps = 25;
  const bitrateMbps = Number((quality.bitrateBps / 1_000_000).toFixed(1));
  const qualityBadge =
    isPublishingHere && pubStats?.adapted
      ? `${pubStats.height}p${pubStats.targetFps} · ${(pubStats.targetBitrateKbps / 1000).toFixed(1)}M auto`
      : `${quality.height}p${quality.fps} · ${bitrateMbps}M`;
  const displayedParticipants: Participant[] = presence
    ? presence.participants
    : (selectedRoom?.participants ?? []);
  const displayedCount = presence ? presence.count : displayedParticipants.length;

  const hasAnyLive = activeEntries.length > 0;
  const inGrid = visibleEntries.length > 1;
  const remoteEntries = activeEntries.filter((e) => !e.isLocal);
  const activeAudioEntry = remoteEntries.find((e) => e.id === audioStreamId) ?? null;
  const activeStats =
    (audioStreamId ? tileStats[audioStreamId] : undefined) ??
    (visibleEntries[0] && !visibleEntries[0].isLocal ? tileStats[visibleEntries[0].id] : undefined);
  const hudShown = hudVisible || showStats || showQualityPopover;
  const canTransmitMore =
    !isPublishingHere && activeEntries.length < (overview.maxStreamsPerRoom || 4);

  return (
    <div className={activity ? 'activity-player' : 'discord-shell'}>
      {/* Sidebar esquerda enxuta */}
      {!activity && <aside className="hub-sidebar" aria-label="Salas e participantes">
        <div className="sidebar-brand">
          <BrandMark size={30} />
          <div className="sidebar-brand-copy">
            <span className="brand-title">RdCast</span>
            <span className="brand-sub">1080p60 · privado</span>
          </div>
          <span className="spacer" />
          <button
            type="button"
            className="icon-btn"
            title="Copiar link privado do grupo"
            aria-label="Copiar link privado"
            onClick={() => void copyPrivateLink()}
          >
            <Link2 size={15} strokeWidth={1.9} />
          </button>
        </div>

        <div className="sidebar-divider" />

        <div className="sidebar-section-head">
          <span>SALAS</span>
          <div className="sidebar-head-right">
            <span className="mono">
              {overview.rooms.length}/{overview.maxRooms}
            </span>
            <button
              type="button"
              className="icon-btn"
              title="Criar nova sala"
              aria-label="Criar nova sala"
              disabled={overview.rooms.length >= overview.maxRooms}
              onClick={() => setAddingRoom((v) => !v)}
            >
              <Plus size={15} strokeWidth={2} />
            </button>
          </div>
        </div>

        <AnimatePresence initial={false}>
          {addingRoom && (
            <motion.form
              className="inline-create-room"
              onSubmit={handleCreateRoom}
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.16, ease: EASE_OUT }}
            >
              <input
                className="rd-input"
                placeholder="Nome da sala…"
                maxLength={64}
                autoFocus
                value={newRoomName}
                onChange={(e) => setNewRoomName(e.target.value)}
              />
              <button type="submit" className="primary" disabled={roomBusy || !newRoomName.trim()}>
                Criar
              </button>
            </motion.form>
          )}
        </AnimatePresence>

        <ul className="hub-room-list">
          {overview.rooms.map((room) => {
            const active = selectedRoom?.id === room.id;
            const liveCount = room.streams.length;
            const streamingMine = publishingRoomId === room.id;
            const totalLives = Math.max(liveCount, streamingMine ? 1 : 0);
            const live = totalLives > 0;
            return (
              <li key={room.id} className={`hub-room-item ${active ? 'active' : ''}`}>
                {active && (
                  <motion.span
                    layoutId="room-active-pill"
                    className="room-active-bg"
                    transition={{ type: 'spring', bounce: 0, duration: 0.22 }}
                    aria-hidden="true"
                  />
                )}
                <button
                  type="button"
                  className="hub-room-btn"
                  onClick={() => setSelectedRoomId(room.id)}
                >
                  <span className={`room-icon ${live ? 'live' : ''}`}>
                    {live ? (
                      <Radio size={15} strokeWidth={2.1} />
                    ) : room.isDefault ? (
                      <Pin size={14} strokeWidth={1.9} />
                    ) : (
                      <Tv size={15} strokeWidth={1.85} />
                    )}
                  </span>
                  <span className="hub-room-copy">
                    <span className="hub-room-title">{room.name}</span>
                    {live && (
                      <span className="hub-room-live-sub">
                        {totalLives > 1
                          ? `${totalLives} pessoas ao vivo`
                          : streamingMine
                            ? 'Você ao vivo'
                            : room.sharerName
                              ? `${room.sharerName} ao vivo`
                              : 'Ao vivo'}
                      </span>
                    )}
                  </span>
                  {live ? (
                    <span className="room-live-tag mono">
                      {totalLives > 1 ? `${totalLives} LIVE` : 'LIVE'}
                    </span>
                  ) : (
                    <span className="room-count mono">{room.viewers}</span>
                  )}
                </button>
                {!room.isDefault && (
                  <button
                    type="button"
                    className="room-delete"
                    title={`Remover sala ${room.name}`}
                    aria-label={`Remover sala ${room.name}`}
                    onClick={() => void handleDeleteRoom(room)}
                  >
                    <Trash2 size={13} strokeWidth={1.9} />
                  </button>
                )}
              </li>
            );
          })}
        </ul>

        <div className="sidebar-divider" />

        <div className="sidebar-section-head">
          <span>NA SALA</span>
          <span className="mono">{displayedCount}</span>
        </div>

        <ul className="sidebar-people">
          {activeEntries.map((entry) => {
            const focused = viewMode === entry.id;
            return (
              <li key={`live-${entry.id}`}>
                <button
                  type="button"
                  className={`sidebar-live-btn ${focused ? 'focused' : ''}`}
                  title={focused ? 'Voltar para lado a lado' : `Assistir somente ${entry.label}`}
                  onClick={() => setViewMode((m) => (m === entry.id ? 'grid' : entry.id))}
                >
                  <span className="avatar live" aria-hidden>
                    {Array.from(entry.label)[0]?.toUpperCase()}
                  </span>
                  <span className="participant-name">{entry.label}</span>
                  <span className="role mono">LIVE</span>
                </button>
              </li>
            );
          })}
          {displayedParticipants.map((p) => {
            const label = participantLabel(p);
            const isSelf = p.name !== null && p.name === confirmedName;
            return (
              <li
                key={p.id}
                className={`${p.name ? '' : 'anonymous'} ${isSelf ? 'is-self' : ''}`}
                title={isSelf ? 'Botão direito para alterar seu nick' : label}
                onContextMenu={isSelf ? openNickContextMenu : undefined}
              >
                <span className="avatar" aria-hidden>
                  {Array.from(label)[0]?.toUpperCase()}
                </span>
                <span className="participant-name">{label}</span>
                {isSelf && <span className="self-tag">você</span>}
              </li>
            );
          })}
          {activeEntries.length === 0 && displayedParticipants.length === 0 && (
            <li className="people-empty">Só você por enquanto</li>
          )}
        </ul>

        <div className="sidebar-footer">
          <div
            className="sidebar-profile"
            role="button"
            tabIndex={0}
            title="Clique com o botão direito para alterar seu nick"
            onContextMenu={openNickContextMenu}
            onClick={openRenameModal}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openRenameModal();
              }
            }}
          >
            <span className="avatar self-avatar" aria-hidden>
              {Array.from(confirmedName)[0]?.toUpperCase()}
            </span>
            <div className="sidebar-profile-copy">
              <span className="sidebar-profile-name">{confirmedName}</span>
              <span className="sidebar-profile-hint">Botão direito p/ alterar nick</span>
            </div>
            <span className={`status-dot ${hasAnyLive ? 'live' : 'ready'}`} />
          </div>
        </div>
      </aside>}

      {/* Palco principal 100% edge-to-edge — Multi-Live + HUD embutido no hover */}
      <main className="stage-shell">
        <div
          ref={playerContainerRef}
          className={`player-surface ${hasAnyLive ? 'hud-live' : 'hud-idle'} ${hudShown ? 'hud-visible' : ''}`}
          onPointerMove={revealHud}
          onPointerDown={activity ? revealHud : undefined}
          onPointerEnter={revealHud}
          onPointerLeave={hideHud}
        >
          <video ref={pipVideoRef} className="pip-sink" muted playsInline aria-hidden="true" />

          {/* HUD Superior — só existe quando há live ativa na sala (OnHover) */}
          {activity && selectedRoom && (
            <div className="hud-layer hud-top">
              <div className="hud-top-row">
                {overview.rooms.length > 1 && (
                  <select aria-label="Trocar sala" value={selectedRoom.id}
                    onChange={event => { setSelectedRoomId(event.target.value); setViewMode('grid'); }}>
                    {overview.rooms.map(room => <option key={room.id} value={room.id}>{room.name}</option>)}
                  </select>
                )}
                <div className="activity-delay" role="note">
                  <Clock3 size={14} aria-hidden="true" />
                  <span>A live tem mais atraso no Discord. Para reduzir, use o{' '}
                    <button type="button" onClick={async () => {
                      if (!(await openOfficialSite())) toast.info(`Abra no navegador: ${OFFICIAL_SITE}`);
                    }}>site oficial</button> ou o app desktop.</span>
                </div>
              </div>
            </div>
          )}
          {!activity && hasAnyLive && selectedRoom && (
            <div
              className="hud-layer hud-top"
              onPointerEnter={() => {
                hudPinnedRef.current = true;
                setHudVisible(true);
              }}
              onPointerLeave={() => {
                hudPinnedRef.current = false;
                revealHud();
              }}
            >
              <div className="hud-top-row">
                <div className="stage-topbar-left">
                  <span className="pill-live">
                    <span className="live-dot on" />
                    {activeEntries.length > 1 ? `${activeEntries.length} AO VIVO` : 'AO VIVO'}
                  </span>
                  <h1 className="stage-room-title">{selectedRoom.name}</h1>
                  {viewMode !== 'grid' && visibleEntries[0] && (
                    <span className="stage-sharer">· Só {visibleEntries[0].label}</span>
                  )}
                </div>

                <div className="stage-topbar-right">
                  {isPublishingHere ? (
                    <>
                      {/* Popover de Qualidade ao vivo (só para quem está transmitindo) */}
                      <div className="popover-anchor" ref={qualityPopoverRef}>
                        <button
                          type="button"
                          className={`hud-btn mono ${showQualityPopover ? 'active-toggle' : ''}`}
                          aria-expanded={showQualityPopover}
                          title="Editar resolução, FPS e bitrate ao vivo"
                          onClick={() => setShowQualityPopover((v) => !v)}
                        >
                          <SlidersHorizontal size={14} strokeWidth={2} />
                          <span>{qualityBadge}</span>
                        </button>

                        <AnimatePresence>
                          {showQualityPopover && (
                            <motion.div
                              className="quality-popover"
                              initial={{ opacity: 0, scale: 0.95, y: -4 }}
                              animate={{ opacity: 1, scale: 1, y: 0 }}
                              exit={{ opacity: 0, scale: 0.95, y: -4 }}
                              transition={{ duration: 0.16, ease: EASE_OUT }}
                            >
                              <div className="popover-head">
                                <span>Qualidade ao vivo</span>
                                {applyingQuality && <span className="mono popover-applying">aplicando…</span>}
                              </div>

                              <div className="preset-chips">
                                {STREAM_PRESETS.map((p) => {
                                  const active =
                                    quality.width === p.width &&
                                    quality.height === p.height &&
                                    quality.fps === p.fps &&
                                    quality.bitrateBps === p.bitrateBps;
                                  return (
                                    <button
                                      key={p.id}
                                      type="button"
                                      className={`preset-chip mono ${active ? 'active' : ''}`}
                                      onClick={() =>
                                        void applyLiveQuality({
                                          width: p.width,
                                          height: p.height,
                                          fps: p.fps,
                                          bitrateBps: p.bitrateBps,
                                        })
                                      }
                                    >
                                      {p.height}p{p.fps} · {(p.bitrateBps / 1e6).toFixed(1)}M
                                    </button>
                                  );
                                })}
                              </div>

                              <div className="popover-row">
                                <span className="popover-label">Resolução</span>
                                <div className="seg-group">
                                  {RESOLUTION_OPTIONS.map((res) => {
                                    const active = quality.width === res.width && quality.height === res.height;
                                    return (
                                      <button
                                        key={res.short}
                                        type="button"
                                        className={`seg-btn mono ${active ? 'active' : ''}`}
                                        onClick={() =>
                                          void applyLiveQuality({
                                            ...quality,
                                            width: res.width,
                                            height: res.height,
                                          })
                                        }
                                      >
                                        {res.short}
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>

                              <div className="popover-row">
                                <span className="popover-label">FPS</span>
                                <div className="seg-group">
                                  {FPS_OPTIONS.map((fps) => (
                                    <button
                                      key={fps}
                                      type="button"
                                      className={`seg-btn mono ${quality.fps === fps ? 'active' : ''}`}
                                      onClick={() => void applyLiveQuality({ ...quality, fps })}
                                    >
                                      {fps} fps
                                    </button>
                                  ))}
                                </div>
                              </div>

                              <div className="popover-row popover-slider-row">
                                <div className="popover-slider-head">
                                  <span className="popover-label">Bitrate</span>
                                  <span className="mono popover-bitrate-val">
                                    {bitrateMbps.toFixed(1)} Mbps{' '}
                                    <span className="muted">(UDP direto)</span>
                                  </span>
                                </div>
                                <input
                                  type="range"
                                  min={2}
                                  max={maxBitrateMbps}
                                  step={0.5}
                                  value={Math.min(maxBitrateMbps, bitrateMbps)}
                                  onChange={(e) => {
                                    const mbps = Number(e.target.value);
                                    setQuality((q) => ({ ...q, bitrateBps: Math.round(mbps * 1_000_000) }));
                                  }}
                                  onPointerUp={(e) => {
                                    const mbps = Number((e.target as HTMLInputElement).value);
                                    void applyLiveQuality({
                                      ...quality,
                                      bitrateBps: Math.round(mbps * 1_000_000),
                                    });
                                  }}
                                  onKeyUp={(e) => {
                                    const mbps = Number((e.target as HTMLInputElement).value);
                                    void applyLiveQuality({
                                      ...quality,
                                      bitrateBps: Math.round(mbps * 1_000_000),
                                    });
                                  }}
                                />
                              </div>

                              <div className="popover-row popover-audio-row">
                                <span className="popover-label">Auto-ajuste de rede</span>
                                <button
                                  type="button"
                                  className={`hud-btn ${autoAdapt ? 'active-toggle' : ''}`}
                                  title="Reduz bitrate, FPS ou resolução automaticamente se a internet oscilar"
                                  onClick={toggleAutoAdapt}
                                >
                                  <span>{autoAdapt ? 'Automático' : 'Fixo'}</span>
                                </button>
                              </div>

                              <div className="popover-row popover-audio-row">
                                <span className="popover-label">Áudio da transmissão</span>
                                <button
                                  type="button"
                                  className={`hud-btn ${!audioMuted && pubStats?.audioActive ? 'active-toggle' : ''}`}
                                  disabled={!pubStats?.audioActive}
                                  onClick={toggleLiveAudioMute}
                                >
                                  {audioMuted || !pubStats?.audioActive ? (
                                    <VolumeX size={14} strokeWidth={2} />
                                  ) : (
                                    <Volume2 size={14} strokeWidth={2} />
                                  )}
                                  <span>
                                    {!pubStats?.audioActive ? 'Sem áudio' : audioMuted ? 'Mutado' : 'Ativo'}
                                  </span>
                                </button>
                              </div>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>

                      <button
                        type="button"
                        className="hud-btn"
                        disabled={switchingScreen}
                        title="Trocar monitor, janela ou aba sem encerrar a live"
                        onClick={() => void handleSwitchScreen()}
                      >
                        <RefreshCw size={14} strokeWidth={2} />
                        <span>{switchingScreen ? 'Trocando…' : 'Trocar tela'}</span>
                      </button>
                      <button type="button" className="danger-btn" onClick={stopBroadcast}>
                        <Square size={14} strokeWidth={2.2} />
                        <span>Encerrar</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="primary"
                        disabled={!pubCheck.ok || pubStarting || !canTransmitMore}
                        title={
                          !canTransmitMore
                            ? 'Limite de transmissões simultâneas na sala atingido'
                            : pubCheck.reason
                        }
                        onClick={() => setShowStartModal(true)}
                      >
                        <MonitorUp size={15} strokeWidth={2.1} />
                        <span>{pubStarting ? 'Abrindo…' : 'Transmitir também'}</span>
                      </button>
                      <button
                        type="button"
                        className="hud-btn"
                        title="Baixar app desktop"
                        onClick={() => void openDesktopModal()}
                      >
                        <Laptop size={15} strokeWidth={1.9} />
                        <span>Desktop</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* Grade Multi-Live (lado a lado ou tela única em foco) */}
          {hasAnyLive && selectedRoom ? (
            <div
              className={`multi-grid ${
                visibleEntries.length === 1
                  ? 'count-1'
                  : visibleEntries.length === 2
                    ? 'count-2'
                    : 'count-many'
              }`}
            >
              {visibleEntries.map((entry) =>
                entry.isLocal ? (
                  <div
                    key={`local-${entry.id}`}
                    className={`stream-tile ${inGrid ? 'is-grid' : 'is-single'}`}
                    role="button"
                    tabIndex={0}
                    aria-label={inGrid ? 'Focar na sua prévia' : 'Sua transmissão ao vivo'}
                    onClick={() => {
                      if (activeEntries.length > 1) {
                        setViewMode((m) => (m === entry.id ? 'grid' : entry.id));
                      }
                    }}
                    onKeyDown={(e) => {
                      if ((e.key === 'Enter' || e.key === ' ') && activeEntries.length > 1) {
                        e.preventDefault();
                        setViewMode((m) => (m === entry.id ? 'grid' : entry.id));
                      }
                    }}
                  >
                    <video ref={previewVideoRef} className="stage-media" muted autoPlay playsInline />
                    {inGrid && (
                      <div className="tile-bar">
                        <span className="tile-label">
                          <span className="dot-y" />
                          <span>{entry.label}</span>
                        </span>
                        <span className="tile-audio-btn mono">
                          {pubStats ? `${pubStats.height}p${pubStats.fps.toFixed(0)}` : 'Prévia'}
                        </span>
                      </div>
                    )}
                  </div>
                ) : (
                  <StreamTile
                    key={`${selectedRoom.id}:${entry.id}`}
                    hubKey={hubKey}
                    roomId={selectedRoom.id}
                    streamId={entry.id}
                    label={entry.label}
                    displayName={confirmedName ?? undefined}
                    inGrid={inGrid}
                    audioActive={audioStreamId === entry.id}
                    audioUnlocked={audioUnlocked}
                    volume={volume}
                    onSelect={() => {
                      if (activeEntries.length > 1) {
                        setViewMode((m) => (m === entry.id ? 'grid' : entry.id));
                      }
                    }}
                    onSelectAudio={() => {
                      if (!volume) setVolume(0.8);
                      setAudioUnlocked(true);
                      setAudioStreamId(entry.id);
                    }}
                    onStats={handleTileStats}
                    registerCanvas={registerCanvas}
                  />
                ),
              )}
            </div>
          ) : selectedRoom ? (
            <div className="stage-empty-wrap">
              <div className="stage-idle-cta">
                <p className="stage-idle-title">Ninguém transmitindo em {selectedRoom.name}</p>
                <p className="stage-idle-sub">
                  Assim que alguém abrir a live ela aparece aqui — até {overview.maxStreamsPerRoom || 4} lives
                  simultâneas lado a lado.
                </p>
                <div className="stage-idle-buttons">
                  <button
                    type="button"
                    className="primary btn-lg"
                    disabled={!pubCheck.ok || pubStarting}
                    title={pubCheck.reason}
                    onClick={() => setShowStartModal(true)}
                  >
                    <MonitorUp size={16} strokeWidth={2.1} />
                    <span>{pubStarting ? 'Abrindo captura…' : 'Transmitir tela'}</span>
                  </button>
                  <button type="button" className="btn-surface btn-lg" onClick={() => void openDesktopModal()}>
                    <Laptop size={15} strokeWidth={1.9} />
                    <span>App Desktop</span>
                  </button>
                  <button type="button" className="btn-surface btn-lg" onClick={() => void copyPrivateLink()}>
                    <Link2 size={15} strokeWidth={1.9} />
                    <span>Copiar link</span>
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {isPip && (
            <div className="pip-placeholder">
              <PictureInPicture2 size={24} strokeWidth={1.8} />
              <span>Assistindo em Picture-in-Picture</span>
              <button type="button" className="btn-surface" onClick={() => void togglePip()}>
                Voltar para esta janela
              </button>
            </div>
          )}

          {/* HUD Inferior — só existe quando há live ativa na sala (OnHover) */}
          {hasAnyLive && (
          <div
            className="hud-layer hud-bottom"
            onPointerEnter={() => {
              hudPinnedRef.current = !activity;
              setHudVisible(true);
            }}
            onPointerLeave={() => {
              hudPinnedRef.current = false;
              revealHud();
            }}
          >
            {/* Métricas flutuantes */}
            <AnimatePresence>
              {showStats && (
                <motion.dl
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 6 }}
                  transition={{ duration: 0.16, ease: EASE_OUT }}
                  className="floating-telemetry"
                >
                  {isPublishingHere && (!activeStats || viewMode === myStreamId) ? (
                    <>
                      <div>
                        <dt>Sua live</dt>
                        <dd className="mono">
                          {pubStats ? `${pubStats.width}×${pubStats.height}@${pubStats.fps.toFixed(0)}` : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>Bitrate envio</dt>
                        <dd className="mono">
                          {pubStats
                            ? `${(pubStats.bitrateKbps / 1000).toFixed(2)} / ${(pubStats.targetBitrateKbps / 1000).toFixed(1)} Mbps`
                            : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt>Rede (ABR)</dt>
                        <dd className="mono">
                          {!pubStats
                            ? '—'
                            : !pubStats.autoAdapt
                              ? 'fixo'
                              : pubStats.adapted
                                ? `auto (${pubStats.adaptReason === 'viewers' ? 'espectador' : pubStats.adaptReason === 'encoder' ? 'GPU/CPU' : 'upload'})`
                                : 'estável'}
                        </dd>
                      </div>
                      <div>
                        <dt>RTT envio</dt>
                        <dd className="mono">{pubStats?.rttMs != null ? `${pubStats.rttMs.toFixed(0)} ms` : '—'}</dd>
                      </div>
                      <div>
                        <dt>Áudio</dt>
                        <dd className="mono">
                          {!pubStats?.audioActive ? 'sem áudio' : audioMuted ? 'mutado' : 'Opus 128k'}
                        </dd>
                      </div>
                      <div>
                        <dt>Drops</dt>
                        <dd className="mono">{pubStats?.framesDropped ?? 0}</dd>
                      </div>
                    </>
                  ) : (
                    <>
                      <div>
                        <dt>Resolução</dt>
                        <dd className="mono">{activeStats?.resolution ?? '—'}</dd>
                      </div>
                      <div>
                        <dt>FPS</dt>
                        <dd className="mono">{fmt(activeStats?.decodedFps)}</dd>
                      </div>
                      <div>
                        <dt>Bitrate</dt>
                        <dd className="mono">{fmt(activeStats?.bitrateKbps)} kbps</dd>
                      </div>
                      <div>
                        <dt>Atraso p95</dt>
                        <dd className="mono">{fmt(activeStats?.latencyMs)} ms</dd>
                      </div>
                      <div>
                        <dt>RTT</dt>
                        <dd className="mono">{fmt(activeStats?.rttMs, 1)} ms</dd>
                      </div>
                      <div>
                        <dt>Drops</dt>
                        <dd className="mono">{activeStats?.dropped ?? '—'}</dd>
                      </div>
                    </>
                  )}
                </motion.dl>
              )}
            </AnimatePresence>

            {/* Faixa inferior de todas as lives ativas (troque ou foque em só uma com 1 clique!) */}
            {activeEntries.length > (activity ? 1 : 0) && (
              <div className="active-streams-strip" aria-label="Lives ativas nesta sala">
                {activeEntries.map((entry) => {
                  const watching = viewMode === 'grid' || viewMode === entry.id;
                  const solo = viewMode === entry.id;
                  const st = entry.isLocal ? null : tileStats[entry.id];
                  return (
                    <button
                      key={`strip-${entry.id}`}
                      type="button"
                      className={`stream-pill-btn ${watching ? 'selected' : ''}`}
                      title={
                        solo
                          ? 'Assistindo somente esta (clique para voltar ao lado a lado)'
                          : `Assistir somente ${entry.label} (desconecta as outras)`
                      }
                      onClick={() => {
                        if (activeEntries.length === 1) return;
                        setViewMode((m) => (m === entry.id ? 'grid' : entry.id));
                      }}
                    >
                      <span className="dot-y" />
                      <span>{entry.label}</span>
                      {st?.resolution && <span className="mono strip-meta">{st.resolution}</span>}
                      {entry.isLocal && pubStats && (
                        <span className="mono strip-meta">
                          {pubStats.height}p{pubStats.fps.toFixed(0)}
                        </span>
                      )}
                      {solo && activeEntries.length > 1 && <span className="solo-tag mono">SÓ ESTA</span>}
                    </button>
                  );
                })}

                {activeEntries.length > 1 && (
                  <button
                    type="button"
                    className={`stream-pill-btn ${viewMode === 'grid' ? 'selected' : ''}`}
                    onClick={() => setViewMode('grid')}
                  >
                    <LayoutGrid size={13} strokeWidth={2} />
                    <span>Lado a lado ({activeEntries.length})</span>
                  </button>
                )}
              </div>
            )}

            {/* Linha principal de controles embutidos */}
            <div className="hud-controls-row">
              {remoteEntries.length > 0 ? (
                <>
                  <button
                    type="button"
                    className={audioUnlocked ? 'hud-btn' : 'primary'}
                    aria-label={audioUnlocked ? 'Silenciar' : 'Ativar áudio'}
                    title={audioUnlocked ? 'Silenciar' : 'Ativar áudio'}
                    onClick={() => {
                      if (!volume) setVolume(0.8);
                      setAudioUnlocked(!audioUnlocked || !volume);
                    }}
                  >
                    {audioUnlocked ? <Volume2 size={15} strokeWidth={1.9} /> : <VolumeX size={15} strokeWidth={1.9} />}
                    <span hidden={!!activity && audioUnlocked}>
                      {audioUnlocked
                        ? activeAudioEntry && remoteEntries.length > 1
                          ? `Áudio: ${activeAudioEntry.label}`
                          : 'Áudio ativo'
                        : 'Ativar áudio'}
                    </span>
                  </button>

                  <label className="volume" aria-label="Volume">
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={volume}
                      onChange={(e) => {
                        const v = Number(e.target.value);
                        setVolume(v);
                        setAudioUnlocked(v > 0);
                      }}
                    />
                    {!activity && <span className="mono volume-pct">{Math.round(volume * 100)}%</span>}
                  </label>
                </>
              ) : isPublishingHere ? (
                <button
                  type="button"
                  className={`hud-btn ${!audioMuted && pubStats?.audioActive ? 'active-toggle' : ''}`}
                  disabled={!pubStats?.audioActive}
                  onClick={toggleLiveAudioMute}
                >
                  {audioMuted || !pubStats?.audioActive ? (
                    <VolumeX size={15} strokeWidth={1.9} />
                  ) : (
                    <Volume2 size={15} strokeWidth={1.9} />
                  )}
                  <span>
                    {!pubStats?.audioActive ? 'Sem áudio' : audioMuted ? 'Áudio mutado' : 'Áudio ativo'}
                  </span>
                </button>
              ) : null}

              <span className="spacer" />

              {!activity && activeStats?.resolution && (
                <span className="mono dock-quick-metric">
                  {activeStats.resolution} · {fmt(activeStats.decodedFps)} fps ·{' '}
                  {(activeStats.bitrateKbps / 1000).toFixed(1)} Mbps
                </span>
              )}

              <button
                type="button"
                className={`hud-btn ${showStats ? 'active-toggle' : ''}`}
                disabled={!hasAnyLive}
                onClick={() => setShowStats((v) => !v)}
                aria-label="Métricas" title="Métricas"
                aria-pressed={showStats}
              >
                <Activity size={15} strokeWidth={1.9} />
                {!activity && <span>Métricas</span>}
              </button>

              {pipSupported && remoteEntries.length > 0 && (
                <button
                  type="button"
                  className={`hud-btn ${isPip ? 'active-toggle' : ''}`}
                  aria-pressed={isPip}
                  title={isPip ? 'Fechar Picture-in-Picture' : 'Abrir live flutuante (PiP)'}
                  onClick={() => void togglePip()}
                >
                  <PictureInPicture2 size={15} strokeWidth={1.9} />
                  {!activity && <span>{isPip ? 'Sair PiP' : 'PiP'}</span>}
                </button>
              )}

              {(!activity || document.fullscreenEnabled) && <button type="button" className="hud-btn" onClick={toggleFullscreen}
                title={isFullscreen ? 'Sair da tela cheia' : 'Tela cheia'}>
                {isFullscreen ? <Minimize2 size={15} strokeWidth={1.9} /> : <Maximize2 size={15} strokeWidth={1.9} />}
                {!activity && <span>{isFullscreen ? 'Sair' : 'Tela cheia'}</span>}
              </button>}
            </div>
          </div>
          )}
        </div>
      </main>

      {/* Modal de configuração da transmissão (abre ao clicar em Transmitir tela) */}
      <AnimatePresence>
        {showStartModal && selectedRoom && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE_OUT }}
            onClick={() => setShowStartModal(false)}
          >
            <motion.div
              className="modal-card start-live-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="start-live-title"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.2, ease: EASE_OUT }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-head">
                <div>
                  <h2 id="start-live-title">Transmitir em {selectedRoom.name}</h2>
                  <p className="muted small">
                    Escolha a qualidade e clique abaixo para selecionar o monitor, janela ou aba.
                  </p>
                </div>
                <button
                  type="button"
                  className="icon-close"
                  aria-label="Fechar"
                  onClick={() => setShowStartModal(false)}
                >
                  <X size={16} strokeWidth={1.9} />
                </button>
              </div>

              <div className="preset-chips">
                {STREAM_PRESETS.map((p) => {
                  const active =
                    quality.width === p.width &&
                    quality.height === p.height &&
                    quality.fps === p.fps &&
                    quality.bitrateBps === p.bitrateBps;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className={`preset-chip mono ${active ? 'active' : ''}`}
                      onClick={() =>
                        setQuality({
                          width: p.width,
                          height: p.height,
                          fps: p.fps,
                          bitrateBps: p.bitrateBps,
                        })
                      }
                    >
                      {p.height}p{p.fps} · {(p.bitrateBps / 1e6).toFixed(1)}M
                    </button>
                  );
                })}
              </div>

              <div className="popover-row">
                <span className="popover-label">Resolução</span>
                <div className="seg-group">
                  {RESOLUTION_OPTIONS.map((res) => {
                    const active = quality.width === res.width && quality.height === res.height;
                    return (
                      <button
                        key={res.short}
                        type="button"
                        className={`seg-btn mono ${active ? 'active' : ''}`}
                        onClick={() => setQuality((q) => ({ ...q, width: res.width, height: res.height }))}
                      >
                        {res.short}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="popover-row">
                <span className="popover-label">Taxa de quadros (FPS)</span>
                <div className="seg-group">
                  {FPS_OPTIONS.map((fps) => (
                    <button
                      key={fps}
                      type="button"
                      className={`seg-btn mono ${quality.fps === fps ? 'active' : ''}`}
                      onClick={() => setQuality((q) => ({ ...q, fps }))}
                    >
                      {fps} fps
                    </button>
                  ))}
                </div>
              </div>

              <div className="popover-row popover-slider-row">
                <div className="popover-slider-head">
                  <span className="popover-label">Bitrate</span>
                  <span className="mono popover-bitrate-val">
                    {bitrateMbps.toFixed(1)} Mbps{' '}
                    <span className="muted">(UDP direto · até 25 Mbps)</span>
                  </span>
                </div>
                <input
                  type="range"
                  min={2}
                  max={maxBitrateMbps}
                  step={0.5}
                  value={Math.min(maxBitrateMbps, bitrateMbps)}
                  onChange={(e) => {
                    const mbps = Number(e.target.value);
                    setQuality((q) => ({ ...q, bitrateBps: Math.round(mbps * 1_000_000) }));
                  }}
                />
              </div>

              <div className="popover-row popover-audio-row">
                <span className="popover-label">Auto-ajuste de rede (evita slow-motion)</span>
                <button
                  type="button"
                  className={`hud-btn ${autoAdapt ? 'active-toggle' : ''}`}
                  onClick={() => setAutoAdapt((v) => !v)}
                >
                  <span>{autoAdapt ? 'Automático' : 'Fixo'}</span>
                </button>
              </div>

              <div className="popover-row popover-audio-row">
                <span className="popover-label">Áudio da fonte
                  {includeAudio && <small style={{ display: 'block' }}>Marque também “Compartilhar áudio” no seletor do navegador.</small>}
                </span>
                <button
                  type="button"
                  className={`hud-btn ${includeAudio ? 'active-toggle' : ''}`}
                  onClick={() => setIncludeAudio((v) => !v)}
                >
                  {includeAudio ? <Volume2 size={14} strokeWidth={2} /> : <VolumeX size={14} strokeWidth={2} />}
                  <span>{includeAudio ? 'Com áudio' : 'Sem áudio'}</span>
                </button>
              </div>

              <div className="modal-footer modal-footer-between">
                <button type="button" className="btn-surface" onClick={() => setShowStartModal(false)}>
                  Cancelar
                </button>
                <button
                  type="button"
                  className="primary btn-lg"
                  disabled={!pubCheck.ok || pubStarting}
                  onClick={() => void startBrowserBroadcast()}
                >
                  <MonitorUp size={16} strokeWidth={2.1} />
                  <span>{pubStarting ? 'Abrindo seletor…' : 'Escolher tela e abrir live'}</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Modal centralizado do App Desktop */}
      <AnimatePresence>
        {desktopModal && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE_OUT }}
            onClick={() => setDesktopModal(null)}
          >
            <motion.div
              className="modal-card"
              role="dialog"
              aria-modal="true"
              aria-labelledby="desktop-modal-title"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.2, ease: EASE_OUT }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-head">
                <div>
                  <h2 id="desktop-modal-title">RdCast para Windows</h2>
                  <p className="muted small">
                    <strong>{desktopModal}</strong> · Windows x64
                  </p>
                </div>
                <button
                  type="button"
                  className="icon-close"
                  aria-label="Fechar"
                  onClick={() => setDesktopModal(null)}
                >
                  <X size={16} strokeWidth={1.9} />
                </button>
              </div>

              <p>
                Abra o <strong>RdCast.exe</strong>, confira a tela selecionada e clique em{' '}
                <strong>Iniciar transmissão</strong>.
              </p>
              <p className="muted small">
                O aplicativo já inclui o acesso ao grupo. Compartilhe o arquivo apenas com pessoas autorizadas.
              </p>
              <div className="modal-footer">
                <button
                  type="button"
                  className="primary"
                  disabled={downloadingDesktop}
                  onClick={() => void downloadDesktop()}
                >
                  <Download size={16} />
                  {downloadingDesktop ? 'Baixando…' : 'Baixar para Windows'}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Menu de contexto (botão direito no nome) */}
      <AnimatePresence>
        {contextMenu && (
          <motion.div
            className="context-menu"
            role="menu"
            style={{ top: contextMenu.y, left: contextMenu.x }}
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.14, ease: EASE_OUT }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <button type="button" role="menuitem" className="context-item" onClick={openRenameModal}>
              <Pencil size={14} strokeWidth={1.9} />
              <span>Alterar nick</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="context-item"
              onClick={() => {
                setContextMenu(null);
                void copyPrivateLink();
              }}
            >
              <Link2 size={14} strokeWidth={1.9} />
              <span>Copiar link privado</span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Modal para alterar nick */}
      <AnimatePresence>
        {showRenameModal && (
          <motion.div
            className="modal-backdrop"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease: EASE_OUT }}
            onClick={() => setShowRenameModal(false)}
          >
            <motion.form
              className="modal-card rename-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="rename-modal-title"
              onSubmit={submitNickname}
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ duration: 0.2, ease: EASE_OUT }}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="modal-head">
                <div>
                  <h2 id="rename-modal-title">Alterar nick</h2>
                  <p className="muted small">O novo nome aparece na hora para todo mundo na sala.</p>
                </div>
                <button
                  type="button"
                  className="icon-close"
                  aria-label="Fechar"
                  onClick={() => setShowRenameModal(false)}
                >
                  <X size={16} strokeWidth={1.9} />
                </button>
              </div>
              <input
                className="rd-input"
                maxLength={MAX_GUEST_NAME}
                placeholder="Digite seu novo nick"
                autoFocus
                value={nickDraft}
                onChange={(e) => setNickDraft(e.target.value)}
              />
              <div className="modal-footer modal-footer-between">
                <button type="button" className="btn-surface" onClick={() => setShowRenameModal(false)}>
                  Cancelar
                </button>
                <button type="submit" className="primary" disabled={!sanitizeGuestName(nickDraft)}>
                  Salvar nick
                </button>
              </div>
            </motion.form>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
