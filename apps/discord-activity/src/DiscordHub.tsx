import { Component, useEffect, useState, type ReactNode } from 'react';
import { Radio, RefreshCw } from 'lucide-react';
import { fetchHub, HubApiError, type HubOverview } from './hub';
import { HubApp } from './HubApp';

export interface ActivitySession {
  token: string;
  overview: HubOverview;
}

async function startSession(signal: AbortSignal): Promise<string> {
  const instance = new URLSearchParams(location.search).get('instance_id');
  const response = await fetch('/api/hub/activity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instance }),
    signal,
  });
  if (!response.ok) throw new Error('Atividade indisponível');
  const token: unknown = await response.json();
  if (typeof token !== 'string' || !token) throw new Error('Sessão inválida');
  return token;
}

function Waiting({ status, retry }: { status: 'loading' | 'empty' | 'offline'; retry: () => void }) {
  return (
    <main className="activity-wait" role="status">
      <Radio size={36} strokeWidth={1.6} aria-hidden />
      <h1>{status === 'empty' ? 'Aguardando transmissão' :
        status === 'loading' ? 'Conectando ao RdCast…' : 'Reconectando ao RdCast…'}</h1>
      {status === 'empty' && <p>Quando alguém iniciar uma live, ela vai aparecer aqui.</p>}
      {status === 'offline' && <button onClick={retry}><RefreshCw size={15} />Tentar agora</button>}
    </main>
  );
}

// Uma falha ao montar o player não deve deixar a Activity com uma tela vazia.
class PlayerBoundary extends Component<{ children: ReactNode; retry: () => void }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <Waiting status="offline" retry={() => {
      this.props.retry();
      this.setState({ failed: false });
    }} />;
  }
}

export function DiscordHub() {
  const [session, setSession] = useState<ActivitySession>();
  const [offline, setOffline] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = () => {
    setSession(undefined);
    setOffline(false);
    setAttempt(n => n + 1);
  };

  useEffect(() => {
    let token: string | undefined;
    let timer = 0;
    let failures = 0;
    let request: AbortController | undefined;
    let disposed = false;

    async function refresh() {
      if (disposed || request) return;
      window.clearTimeout(timer);
      const controller = new AbortController();
      request = controller;
      const timeout = window.setTimeout(() => controller.abort(), 12_000);
      try {
        // O Discord pode demorar alguns instantes para registrar uma nova instância.
        token ??= await startSession(controller.signal);
        const overview = await fetchHub(token, controller.signal);
        if (disposed) return;
        if (!Array.isArray(overview.rooms)) throw new Error('Resposta inválida');
        // Não abre o lobby nem instancia decodificadores enquanto não houver mídia.
        const rooms = overview.rooms.flatMap(room => {
          if (!room || !Array.isArray(room.streams)) return [];
          const streams = room.streams.filter(s => s?.id && s.state === 'live');
          return streams.length ? [{ ...room, streams }] : [];
        });
        setSession({ token, overview: { ...overview, rooms } });
        failures = 0;
        setOffline(false);
      } catch (error) {
        if (disposed) return;
        if (error instanceof HubApiError && error.status === 401) token = undefined;
        failures++;
        setOffline(true);
      } finally {
        window.clearTimeout(timeout);
        request = undefined;
        const delay = failures ? Math.min(1000 * 2 ** Math.min(failures - 1, 4), 15000) : 2500;
        if (!disposed) timer = window.setTimeout(refresh, delay);
      }
    }
    const onVisible = () => { if (!document.hidden) void refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    void refresh();
    return () => {
      disposed = true;
      request?.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [attempt]);

  if (!session?.overview.rooms.length) {
    return <Waiting status={offline ? 'offline' : session ? 'empty' : 'loading'} retry={retry} />;
  }
  return <PlayerBoundary retry={retry}><HubApp activity={session} /></PlayerBoundary>;
}
