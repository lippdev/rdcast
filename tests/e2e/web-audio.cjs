// Playwright + relay de teste isolado com o dist web e RDCAST_HUB_KEY=local-only-test-key.
// node tests/e2e/web-audio.cjs [--start-silent] (reinicie o relay de teste entre as execuções).
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const origin = 'http://127.0.0.1:18879';
const silent = process.argv.includes('--start-silent');

async function run() {
  const browser = await chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
  });
  const errors = [];
  async function open(role) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(15000);
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(({ role, silent }) => {
      localStorage.setItem('rdcast.hubKey', 'local-only-test-key');
      localStorage.setItem('rdcast.displayName', role);
      if (role === 'publisher') {
        // Simula somente o seletor. A captura usa os dispositivos de teste do Chromium.
        window.withAudio = !silent;
        navigator.mediaDevices.getDisplayMedia = async options => {
          const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: 320, height: 180, frameRate: 24 },
            audio: window.withAudio && options.audio,
          });
          window.source = stream;
          return stream;
        };
      } else if (role === 'relay') {
        window.RTCPeerConnection = undefined;
        window.blocks = 0;
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
          if (this.buffer.getChannelData(0).some(v => Math.abs(v) > 0.001)) window.blocks++;
          return start.apply(this, args);
        };
      } else {
        window.RTCPeerConnection = class extends RTCPeerConnection {
          constructor(...args) {
            super(...args);
            window.peer = this;
          }
        };
        window.energy = async () => {
          const stats = await window.peer?.getStats();
          return [...(stats?.values() ?? [])].find(s =>
            s.type === 'inbound-rtp' && s.kind === 'audio')?.totalAudioEnergy ?? 0;
        };
      }
    }, { role, silent });
    await page.goto(origin);
    return page;
  }

  try {
    const pub = await open('publisher');
    await pub.getByRole('button', { name: 'Transmitir tela' }).first().click();
    await pub.getByRole('button', { name: 'Escolher tela e abrir live' }).click();
    await pub.waitForSelector('.stream-tile');
    if (silent) await pub.getByText('O navegador compartilhou apenas o vídeo').waitFor();
    const [rtc, relay] = await Promise.all([open('rtc'), open('relay')]);
    async function toggle(page, name) {
      await page.mouse.move(640, 450);
      await page.getByRole('button', { name, exact: true }).click();
    }
    await Promise.all([rtc, relay].map(async p => {
      await p.waitForSelector('.stream-tile');
      await toggle(p, 'Ativar áudio');
      await p.waitForSelector('.tile-loading', { state: 'hidden' });
    }));
    async function changeSource() {
      await pub.evaluate(() => { window.withAudio = true; window.oldSource = window.source; });
      await pub.mouse.move(640, 450);
      await pub.getByTitle('Trocar monitor, janela ou aba sem encerrar a live').click();
      await pub.waitForFunction(() => oldSource !== source && !oldSource.active);
    }
    async function expectSound() {
      const energy = await rtc.evaluate(() => window.energy());
      const blocks = await relay.evaluate(() => window.blocks);
      await Promise.all([
        rtc.waitForFunction(async before => {
          const v = document.querySelector('.stream-tile video');
          return !v.muted && !v.paused && (await window.energy()) > before + 0.01;
        }, energy),
        relay.waitForFunction(before => window.blocks >= before + 5, blocks),
      ]);
    }
    if (silent) await changeSource();
    await expectSound();
    await Promise.all([rtc, relay].map(p => toggle(p, 'Silenciar')));
    assert(await rtc.locator('.stream-tile video').evaluate(v => v.muted));
    await Promise.all([rtc, relay].map(p => toggle(p, 'Ativar áudio')));
    await expectSound();

    async function publisherMute(name) {
      await pub.mouse.move(640, 450);
      await pub.getByTitle('Editar resolução, FPS e bitrate ao vivo').click();
      await pub.getByRole('button', { name, exact: true }).click();
      await pub.keyboard.press('Escape');
    }
    await publisherMute('Ativo');
    await changeSource();
    assert.equal(await pub.evaluate(() => source.getAudioTracks()[0].enabled), false);
    await publisherMute('Mutado');
    await expectSound();
    assert.deepEqual(errors, []);
    console.log('OK: WebRTC e relay com captura inicial', silent ? 'sem áudio' : 'com áudio');
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
