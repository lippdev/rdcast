import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, AudioLines, ChevronDown, Eye, Maximize, Minus, MonitorUp, PictureInPicture2, Radio, Signal, Volume2, VolumeX, WifiOff, X } from 'lucide-react';
import '@fontsource/source-sans-3/latin-500.css';
import '@fontsource/source-sans-3/latin-600.css';
import '@fontsource/bricolage-grotesque/latin-800.css';
import { fetchHub, type HubRoom } from './hub';
import { StreamTile, type TileStats } from './StreamTile';
import './desktop-viewer.css';

interface Config { key: string; room: string; name: string }
declare global {
  interface Window { rdViewer?: Config; ipc?: { postMessage(message: string): void } }
}
function send(action: string) {
  window.ipc?.postMessage(action);
}

function Viewer({ config }: { config: Config }) {
  const [rooms, setRooms] = useState<HubRoom[]>([]);
  const [roomId, setRoomId] = useState(config.room);
  const [chosen, setChosen] = useState('');
  const [error, setError] = useState(false);
  const [pip, setPip] = useState(false);
  const [volume, setVolume] = useState(.7);
  const [muted, setMuted] = useState(false);
  const [stats, setStats] = useState<TileStats>();
  const [details, setDetails] = useState(false);
  const [awake, setAwake] = useState(false);
  const timer = useRef<number>(0);
  const drag = useRef<{x: number; y: number} | null>(null);
  const room = rooms.find(r => r.id === roomId) ?? rooms[0];
  const active = room?.streams.find(s => s.id === chosen) ?? room?.streams[0];
  const id = active?.id;
  const name = active?.sharerName?.trim() || 'Participante';
  const height = stats?.resolution?.match(/×(\d+)/)?.[1];
  const quality = height ? height + 'p · ' + Math.round(stats?.decodedFps ?? 0) + ' FPS' : 'Conectando…';
  const live = active?.state === 'live';
  const wake = useCallback(() => {
    setAwake(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAwake(false), 1600);
  }, []);
  const toggle = useCallback(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    send(pip ? 'dock' : 'pip');
    setPip(!pip);
    setAwake(false);
  }, [pip]);
  useEffect(() => {
    send('ready');
    let done = false;
    let next = 0;
    async function refresh() {
      try {
        const data = await fetchHub(config.key);
        if (done) return;
        setRooms(data.rooms);
        setError(false);
      } catch {
        if (!done) setError(true);
      } finally {
        if (!done) next = window.setTimeout(refresh, 3500);
      }
    }
    void refresh();
    return () => { done = true; clearTimeout(next); clearTimeout(timer.current); };
  }, [config]);

  useEffect(() => { setStats(undefined); }, [id]);
  useEffect(() => { if (pip && !active) toggle(); }, [pip, active, toggle]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.repeat || (!pip && e.target instanceof HTMLSelectElement)) return;
      if (e.key === 'Escape') pip ? toggle() : send('back');
      if (e.key.toLowerCase() === 'm') { setMuted(v => !v); wake(); }
      if (e.key.toLowerCase() === 'f' && pip) send('maximize');
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [pip, toggle, wake]);

  return <main className={pip ? 'pip' : ''} onPointerDown={e => {
    if (e.button !== 0 || (e.target as Element).closest('button,select,input,.edge,.room')) return;
    if (pip || (e.target as Element).closest('header')) drag.current = { x: e.clientX, y: e.clientY };
  }} onPointerMove={e => {
    const start = drag.current;
    if (start && e.buttons === 1 && Math.hypot(e.clientX-start.x, e.clientY-start.y) > 4) {
      drag.current = null;
      send('move');
    }
  }} onPointerUp={() => drag.current = null} onPointerCancel={() => drag.current = null}>
    <header>
      <div className="brand"><img src="/favicon.png" alt="" draggable={false}/><span>RdCast</span></div>
      <label className="room">
        <select aria-label="Sala" disabled={!rooms.length} value={room?.id ?? ''} onChange={e => {
          setRoomId(e.target.value); setChosen(''); setDetails(false); e.currentTarget.blur();
        }}>
          {!rooms.length && <option value="">Salas</option>}
          {rooms.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
        <ChevronDown/>
      </label>
      <button className="right broadcast" title="Voltar para transmitir" onClick={() => send('back')}><MonitorUp/><span>Transmitir</span></button>
      <button title="Minimizar" onClick={() => send('minimize')}><Minus/></button>
      <button className="close" title="Fechar player e voltar ao RdCast" onClick={() => send('back')}><X/></button>
    </header>
    {active && room ? <>
      <div className={'player'+(awake ? ' awake' : '')} onPointerMove={wake} onPointerLeave={() => setAwake(false)}
        onDoubleClick={e => {if (!(e.target as Element).closest('button,input')) pip ? send('maximize') : toggle();}}>
        <StreamTile key={room.id + ':' + active.id} hubKey={config.key} roomId={room.id} streamId={active.id}
          label={name} displayName={config.name || undefined}
          inGrid={false} audioActive={!muted} audioUnlocked volume={volume}
          onSelect={wake} onSelectAudio={() => setMuted(false)} onStats={(_, s) => setStats(s)}/>

        <div className="controls">
          <button title={muted || !volume ? 'Ativar som' : 'Silenciar'} onClick={() => {
            if (!volume) {setVolume(.7); setMuted(false);} else setMuted(!muted);
          }}>{muted || !volume ? <VolumeX/> : <Volume2/>}</button>
          <input type="range" aria-label="Volume" value={muted ? 0 : volume} step=".01" min="0" max="1"
            onChange={e => {setMuted(false);setVolume(+e.target.value);}}/>
          {!pip && <span className="quality">{quality}</span>}
          <button title={pip ? 'Maximizar ou restaurar' : 'Destacar live'} onClick={() => pip ? send('maximize') : toggle()}>{pip ? <Maximize/> : <PictureInPicture2/>}</button>
          {pip && <button title="Voltar ao player (Esc)" onClick={toggle}><ArrowLeft/></button>}
        </div>
        {pip && ['n','s','e','w','ne','nw','se','sw'].map(d => <div key={d} className={'edge '+d}
          onPointerDown={e => { if (e.button === 0) send(d); }}/>)}
      </div>
      <div className="panel">
        <div className="heading">
          <span className="avatar" aria-hidden="true">{name[0].toUpperCase()}</span>
          <div className="identity">
            <h1 title={name}>{name}</h1>
            <div className="meta">
              <span className={live ? 'live' : ''}>{live ? 'Ao vivo' : 'Pausada'}</span>
              <Eye/><span>{active.viewers}<span className="people"> assistindo</span></span>
            </div>
          </div>
          <button className="right highlight" title="Destacar live" onClick={toggle}><PictureInPicture2/><span>Destacar live</span></button>
        </div>
        <button className="summary" aria-expanded={details} onClick={() => setDetails(!details)}>
          <Signal/><span>{error ? 'Reconectando à sala…' : live ? quality : 'Transmissão pausada'}</span>
          <span className="right">Estatísticas</span><ChevronDown/>
        </button>
        {details && <dl>
          <div><dt>Bitrate</dt><dd>{stats ? (stats.bitrateKbps/1000).toFixed(1).replace('.', ',')+' Mbps' : '—'}</dd></div>
          <div><dt>RTT</dt><dd>{stats?.rttMs != null ? Math.round(stats.rttMs)+' ms' : '—'}</dd></div>
          <div><dt>Descartes</dt><dd>{stats?.dropped ?? '—'}</dd></div>
        </dl>}
        {room.streams.length > 1 && <section>
          <h2>Lives na sala <span>{room.streams.length}</span></h2>
          <div className="list">{room.streams.map(s => <button key={s.id} aria-pressed={s.id === id}
            title={s.sharerName || 'Participante'} onClick={() => setChosen(s.id)}>
            <span className="avatar">{(s.sharerName?.trim() || '?')[0].toUpperCase()}</span>
            <span className="label">{s.sharerName || 'Participante'}</span>
            {s.id === id ? <AudioLines className="right"/> : s.state === 'paused' ? <small>Pausa</small> :
              <small className="right"><Eye/>{s.viewers}</small>}
          </button>)}</div>
        </section>}
      </div>
    </> : <div className="empty">
      <div className="symbol">{error ? <WifiOff/> : <Radio/>}</div>
      <h1>{error ? 'Sem conexão' : room ? 'Ninguém ao vivo' : 'Conectando à sala…'}</h1>
      <p>{error ? 'Tentando reconectar automaticamente…' : room ? 'Quando alguém transmitir nesta sala, a live aparecerá aqui.' : ''}</p>
      <button className="highlight" onClick={() => send('back')}><MonitorUp/>Voltar para transmitir</button>
    </div>}
  </main>;
}
const root = createRoot(document.getElementById('root')!);
if (window.rdViewer && window.ipc) {
  const config = window.rdViewer;
  delete window.rdViewer;
  root.render(<Viewer config={config}/>);
} else root.render(<p>Abra o player pelo aplicativo RdCast.</p>);
