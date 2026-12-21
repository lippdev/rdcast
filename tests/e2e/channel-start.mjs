// Execute depois de npm run build em apps/discord-activity.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import assert from 'node:assert/strict';

const script = readFileSync(new URL('../../apps/discord-activity/dist/channel/channel.js', import.meta.url), 'utf8');
const nodes = {
  canvas: { getContext: () => ({ drawImage() {} }) },
  '#status': { classList: { toggle() {} } },
  '#notice': {},
  main: {},
  button: {},
};
let socket, decoder;
const browser = {
  isSecureContext: true,
  document: { querySelector: (name) => nodes[name] },
  location: { hash: '#canal=v1.test.' + 'x'.repeat(43), protocol: 'https:', host: 'example.test' },
  WebSocket: class { constructor() { socket = this; } send() {} },
  VideoDecoder: class {
    static async isConfigSupported() { return { supported: true }; }
    constructor(callbacks) { decoder = callbacks; }
    configure() { this.state = 'configured'; }
    close() {}
    decode() {}
  },
  EncodedVideoChunk: class {},
  addEventListener() {}, setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {},
  TextDecoder, TextEncoder, URLSearchParams, ArrayBuffer, performance,
};
browser.window = browser;
runInNewContext(script, browser);
function receive(kind, json = {}) {
  const payload = new TextEncoder().encode(JSON.stringify(json));
  const data = new Uint8Array(28 + payload.length);
  data.set([1, kind, 1]);
  data.set(payload, 28);
  socket.onmessage({ data: data.buffer });
}
receive(49, { live: true });
assert.notEqual(nodes['#status'].textContent, 'Ao vivo', 'autenticação sem vídeo');
assert.equal(nodes.canvas.hidden, true);
const init = { codec: 'avc1.42E01F', codedWidth: 1280, codedHeight: 720, framerate: 30 };
for (let i = 0; i < 2; i++) {
  receive(34, { handoff: false });
  assert.equal(nodes['#status'].textContent, 'Aguardando imagem');
  receive(1, init);
  receive(2);
  assert.notEqual(nodes['#status'].textContent, 'Ao vivo', 'ainda não houve imagem');
  decoder.output({displayWidth: 1280, displayHeight: 720, timestamp: 0, close() {}});
  assert.equal(nodes['#status'].textContent, 'Ao vivo');
  assert.equal(nodes.canvas.hidden, false);
  receive(32);
  assert.equal(nodes.canvas.hidden, true);
  assert.equal(nodes['#status'].textContent, 'Aguardando transmissão');
}
