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
  conectado: 'Ao vivo',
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
  let connection: Connection;
  const player = new Player(canvas, {
    serverToLocalMs: (us) => connection.serverToLocalMs(us),
    requestKeyframe: () => connection.requestKeyframe(),
  });
  connection = new Connection({ url: wsUrl(), viewerToken: key }, {
    onPacket: (packet) => {
      player.handle(packet);
      if (player.videoSupported === false) {
        notice.hidden = false;
        notice.textContent = 'O navegador não conseguiu decodificar este vídeo H.264.';
      }
    },
    onConnected: () => { failure = ''; player.reset(); },
    onError: (code, _message, fatal) => {
      if (fatal) failure = 'Link inválido. Peça o link atual ao grupo.';
      else if (code === 'room_full') failure = 'Canal cheio. Tentando novamente…';
    },
    onStatus: (value) => {
      const live = value === 'conectado';
      status.textContent = labels[value];
      status.classList.toggle('live', live);
      notice.hidden = live;
      fullscreen.disabled = !live;
      canvas.hidden = !live;
      if (!live) {
        player.reset();
        canvas.width = 1;
        notice.textContent = failure || (value === 'aguardando'
          ? 'A live vai aparecer aqui assim que começar.'
          : labels[value]);
      }
    },
  });
  fullscreen.onclick = async () => {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await stage.requestFullscreen();
  };
  window.addEventListener('pagehide', () => {
    connection.close();
    player.close();
  }, { once: true });
}

window.addEventListener('pageshow', (event) => { if (event.persisted) location.reload(); });
watch();
