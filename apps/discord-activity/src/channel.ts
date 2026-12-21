// Player do canal hospedado. O fragmento nunca entra na requisição HTTP.
// A mesma conexão fica na sala entre lives e reconecta após reiniciar o relay.
import { Connection, wsUrl, type ConnectionStatus } from './connection';
import { Player } from './player';

const canvas = document.querySelector('canvas')!;
const status = document.querySelector('#status')!;
const notice = document.querySelector<HTMLElement>('#notice')!;
const stage = document.querySelector('main')!;
const fullscreen = document.querySelector('button')!;
const labels: Record<ConnectionStatus, string> = {
  conectando: 'Conectando…',
  aguardando: 'Aguardando transmissão',
  conectado: 'Aguardando imagem',
  reconectando: 'Reconectando…',
  encerrado: 'Desconectado',
};

function watch() {
  const key = new URLSearchParams(location.hash.slice(1)).get('canal');
  if (!key || !/^v1\.[\w-]{1,950}\.[\w-]{43}$/.test(key)) {
    notice.textContent = 'Abra o link privado que você recebeu do grupo.';
    return;
  }
  if (!window.isSecureContext || typeof VideoDecoder === 'undefined') {
    notice.textContent = 'Abra o link HTTPS no Chrome ou Edge com suporte a vídeo H.264.';
    return;
  }
  let failure = '';
  let connected = false;
  let lastFrame = 0;
  function display(label: string, live = false) {
    status.textContent = label;
    status.classList.toggle('live', live);
    notice.hidden = live;
    fullscreen.disabled = !live;
    canvas.hidden = !live;
  }
  function waitForVideo() {
    connected = true;
    lastFrame = performance.now();
    display(labels.conectado);
    notice.textContent = 'O transmissor está conectado. Aguardando a primeira imagem…';
  }
  let connection: Connection;
  const player = new Player(canvas, {
    serverToLocalMs: (us) => connection.serverToLocalMs(us),
    requestKeyframe: () => connection.requestKeyframe(),
    onFrameRendered: () => {
      if (!connected) return;
      lastFrame = performance.now();
      if (canvas.hidden) display('Ao vivo', true);
    },
  });
  connection = new Connection({ url: wsUrl(), viewerToken: key }, {
    onPacket: (packet) => player.handle(packet),
    onShare: () => { player.reset(); waitForVideo(); },
    onConnected: () => { failure = ''; player.reset(); },
    onError: (code, _message, fatal) => {
      if (fatal) failure = 'Link inválido. Peça o link atual ao grupo.';
      else if (code === 'room_full') failure = 'Canal cheio. Tentando novamente…';
    },
    onStatus: (value) => {
      if (value === 'conectado') return waitForVideo();
      connected = false;
      display(labels[value]);
      player.reset();
      canvas.width = 1;
      notice.textContent = failure || (value === 'aguardando'
        ? 'A live vai aparecer aqui assim que começar.'
        : labels[value]);
    },
  });
  const watchdog = window.setInterval(() => {
    if (!connected) return;
    if (player.videoSupported === false) {
      display('Vídeo indisponível');
      notice.textContent = 'O navegador não conseguiu decodificar este vídeo H.264.';
    } else if (performance.now() - lastFrame >= 5000) {
      display('Sem imagem');
      notice.textContent = player.videoInit
        ? 'O vídeo parou. Tentando retomar…'
        : 'O transmissor está conectado, mas ainda não enviou vídeo. Verifique a captura no Vellcast.';
      connection.requestKeyframe();
    }
  }, 2000);
  fullscreen.onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await stage.requestFullscreen();
  };
  window.addEventListener('pagehide', () => {
    window.clearInterval(watchdog);
    connection.close();
    player.close();
  }, { once: true });
}

window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
watch();
