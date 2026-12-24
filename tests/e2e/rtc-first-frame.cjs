// Run after building apps/discord-activity with Playwright installed. No live credentials required.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('path');
const room = {
  id: 'one',
  name: 'Test',
  isDefault: true,
  state: 'live',
  viewers: 1,
  maxViewers: 5,
  participants: [],
  streams: [{ id: 's', sharerName: 'Test', state: 'live', viewers: 1 }],
};
(async () => {
  const b = await chromium.launch();
  try {
    await Promise.all(
      [true, false].map(async (video) => {
        const p = await b.newPage();
        p.on('pageerror', console.log);
        await p.route('https://test.invalid/**', (r) => {
          const u = new URL(r.request().url()).pathname;
          if (u.startsWith('/api/'))
            return r.fulfill({
              json: u.endsWith('/rooms')
                ? {
                    rooms: [room],
                    defaultRoomId: 'one',
                    maxRooms: 3,
                    maxStreamsPerRoom: 4,
                  }
                : { viewerToken: 'test', room, streamId: 's' },
            });
          return r.fulfill({
            path: path.resolve(
              'apps/discord-activity/dist',
              '.' + (u === '/' ? '/index.html' : u),
            ),
          });
        });
        await p.addInitScript((video) => {
          localStorage.setItem('rdcast.hubKey', 'test');
          localStorage.setItem('rdcast.displayName', 'Test');
          window.signals = [];
          window.WebSocket = class {
            static OPEN = 1;
            readyState = 1;
            constructor() {
              setTimeout(() => this.onopen?.(), 1);
            }
            close() {
              this.pc?.close();
            }
            emit(type, json) {
              const payload = new TextEncoder().encode(JSON.stringify(json)),
                d = new Uint8Array(28 + payload.length);
              d.set([1, type]);
              d.set(payload, 28);
              this.onmessage?.({ data: d.buffer });
            }
            async send(buffer) {
              const d = new Uint8Array(buffer);
              if (d[1] === 48) {
                queueMicrotask(() => this.emit(49, { live: true }));
                return;
              }
              if (d[1] !== 80) return;
              const m = JSON.parse(new TextDecoder().decode(d.slice(28)));
              signals.push(m.kind);
              if (m.kind === 'rtc_join') {
                const pc = (this.pc = new RTCPeerConnection());
                window.ctx = new AudioContext();
                const a = ctx.createMediaStreamDestination();
                pc.addTrack(a.stream.getAudioTracks()[0], a.stream);
                if (video) {
                  const c = document.createElement('canvas');
                  c.width = 320;
                  c.height = 180;
                  const g = c.getContext('2d');
                  setInterval(() => {
                    g.fillStyle = 'blue';
                    g.fillRect(0, 0, 320, 180);
                  }, 40);
                  const st = c.captureStream(25);
                  pc.addTrack(st.getVideoTracks()[0], st);
                }
                pc.onicecandidate = (e) => {
                  if (e.candidate)
                    this.emit(80, { kind: 'ice', candidate: e.candidate });
                };
                const offer = await pc.createOffer();
                await pc.setLocalDescription(offer);
                this.emit(80, { kind: 'offer', sdp: offer.sdp });
              } else if (m.kind === 'answer')
                await this.pc.setRemoteDescription({
                  type: 'answer',
                  sdp: m.sdp,
                });
              else if (m.kind === 'ice')
                await this.pc.addIceCandidate(m.candidate).catch(() => {});
            }
          };
        }, video);
        await p.goto('https://test.invalid/');
        await p.waitForFunction(() => signals.includes('answer'), null, {
          timeout: 5000,
        });
        await p.waitForTimeout(6800);
        const state = await p.evaluate(() => ({
          signals,
          width: document.querySelector('.stream-tile video')?.videoWidth,
          waiting: !!document.querySelector('.tile-loading'),
        }));
        console.log({ video, state });
        assert.equal(state.waiting, !video);
        assert.equal(state.signals.includes('ws_fallback'), !video);
        if (video) assert.equal(state.width, 320);
      }),
    );
  } finally {
    await b.close();
  }
})();
