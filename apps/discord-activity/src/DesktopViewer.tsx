import { useCallback, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, AudioLines, Eye, Maximize, Minus, PictureInPicture2, Radio, Volume2, VolumeX, X } from 'lucide-react';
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
  const [awake, setAwake] = useState(false);
  const timer = useRef<number>(0);
  const drag = useRef<{x: number; y: number} | null>(null);
  const room = rooms.find(r => r.id === roomId) ?? rooms[0];
  const active = room?.streams.find(s => s.id === chosen) ?? room?.streams[0];
  const id = active?.id;
  const wake = useCallback(() => {
    setAwake(true);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setAwake(false), 1600);
  }, []);
  const toggle = useCallback(() => {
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
      if (e.repeat || e.target instanceof HTMLSelectElement) return;
      if (e.key === 'Escape') pip ? toggle() : send('back');
      if (e.key.toLowerCase() === 'm') { setMuted(v => !v); wake(); }
      if (e.key.toLowerCase() === 'f' && pip) send('maximize');
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [pip, toggle, wake]);

  return <main className={pip ? 'pip' : ''} onPointerDown={e => {
    if (e.button !== 0 || (e.target as Element).closest('button,select,input,.edge')) return;
    if (pip || (e.target as Element).closest('header')) drag.current = { x: e.clientX, y: e.clientY };
  }} onPointerMove={e => {
    const start = drag.current;
    if (start && e.buttons === 1 && Math.hypot(e.clientX-start.x, e.clientY-start.y) > 4) {
      drag.current = null;
      send('move');
    }
  }} onPointerUp={() => drag.current = null} onPointerCancel={() => drag.current = null}>
    <header>
      <img src="/favicon.png" alt="" draggable={false}/>RdCast
      <button className="right" title="Minimizar" onClick={() => send('minimize')}><Minus/></button>
      <button title="Voltar ao RdCast" onClick={() => send('back')}><X/></button>
    </header>
    <nav>
      <strong>Assistir</strong><button onClick={() => send('back')}>Transmitir</button>
      <select className="right" aria-label="Sala" value={room?.id ?? ''} onChange={e => { setRoomId(e.target.value); setChosen(''); }}>
        {rooms.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
      </select>
    </nav>
    {active && room ? <>
      <div className={'player'+(awake ? ' awake' : '')} onPointerMove={wake} onPointerLeave={() => setAwake(false)}
        onDoubleClick={e => {if (!(e.target as Element).closest('button,input')) pip ? send('maximize') : toggle();}}>
        <StreamTile key={room.id + ':' + active.id} hubKey={config.key} roomId={room.id} streamId={active.id}
          label={active.sharerName || 'Participante'} displayName={config.name || undefined}
          inGrid={false} audioActive={!muted} audioUnlocked volume={volume}
          onSelect={wake} onSelectAudio={() => setMuted(false)} onStats={(_, s) => setStats(s)}/>
        <div className="badges"><b>AO VIVO</b><span><Eye/>{active.viewers}</span></div>
        <div className="controls">
          <button title={muted || !volume ? 'Ativar som' : 'Silenciar'} onClick={() => {
            if (!volume) {setVolume(.7); setMuted(false);} else setMuted(!muted);
          }}>{muted || !volume ? <VolumeX/> : <Volume2/>}</button>
          <input type="range" aria-label="Volume" value={muted ? 0 : volume} step=".01" min="0" max="1"
            onChange={e => {setMuted(false);setVolume(+e.target.value);}}/>
          <button title={pip ? 'Maximizar ou restaurar' : 'Destacar live'} onClick={() => pip ? send('maximize') : toggle()}><Maximize/></button>
          {pip && <button title="Voltar ao player (Esc)" onClick={toggle}><ArrowLeft/></button>}
        </div>
        {pip && ['n','s','e','w','ne','nw','se','sw'].map(d => <div key={d} className={'edge '+d}
          onPointerDown={e => { if (e.button === 0) send(d); }}/>)}
      </div>
      <div className="heading">Ao vivo na sala<button className="right highlight" onClick={toggle}><PictureInPicture2/>Destacar live</button></div>
      <div className="list">{room.streams.map(s => <button key={s.id} aria-pressed={s.id === id}
        onClick={() => setChosen(s.id)}>
        <span className="avatar">{(s.sharerName || '?')[0]}</span>
        <span>{s.sharerName || 'Participante'}<small>{s.state === 'paused' ? 'Pausada' :
          s.id === id && stats?.resolution ? stats.resolution+' · '+Math.round(stats.decodedFps)+' FPS' : 'Ao vivo'}</small></span>
        {s.id === id ? <AudioLines className="right"/> : <><Eye className="right"/>{s.viewers}</>}
      </button>)}</div>
    </> : <div className="empty"><Radio/>{error ? 'Sem conexão. Tentando novamente…' :
      room ? 'Ninguém ao vivo nesta sala' : 'Conectando à sala…'}
      <button className="highlight" onClick={() => send('back')}>Voltar para transmitir</button></div>}
  </main>;
}
const root = createRoot(document.getElementById('root')!);
if (window.rdViewer && window.ipc) {
  const config = window.rdViewer;
  delete window.rdViewer;
  root.render(<Viewer config={config}/>);
} else root.render(<p>Abra o player pelo aplicativo RdCast.</p>);
