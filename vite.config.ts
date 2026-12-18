import { resolve } from 'node:path';
import { isBuiltin } from 'node:module';
import { defineConfig } from 'vite';

export default defineConfig(({ mode }) => mode === 'desktop' ? {
  build: {
    ssr: true,
    outDir: 'dist/desktop',
    rollupOptions: {
      input: {
        main: resolve('src/main/index.ts'),
        asr: resolve('src/worker/asrProcess.ts'),
        offline: resolve('src/worker/offlineProcess.ts'),
        preload: resolve('src/preload/index.ts'),
      },
      external: (id) => isBuiltin(id) || id === 'electron' || /^sherpa-onnx(?:-|\/|$)/.test(id),
      output: { format: 'cjs', entryFileNames: '[name].cjs', chunkFileNames: '[name]-[hash].cjs' },
    },
  },
} : {
  root: 'src/renderer',
  base: './',
  build: { outDir: '../../dist/renderer', emptyOutDir: true },
});
