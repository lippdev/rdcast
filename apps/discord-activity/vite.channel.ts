import { defineConfig } from 'vite';

// Bundle independente do React e do SDK do Discord, servido pelo relay.
export default defineConfig({
  publicDir: 'channel',
  build: {
    target: 'es2022',
    outDir: 'dist/channel',
    lib: { entry: 'src/channel.ts', formats: ['es'], fileName: () => 'channel.js' },
  },
});
