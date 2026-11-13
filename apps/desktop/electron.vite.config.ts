import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import type { Plugin } from 'vite';
import { contentSecurityPolicy } from './src/main/security';

/** The built page carries the CSP in a meta tag (file:// pages get no response headers). */
const cspMeta = (): Plugin => ({
  name: 'agent-rooms-csp',
  apply: 'build',
  transformIndexHtml: (html) =>
    html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(undefined, { meta: true })}" />`),
});

export default defineConfig({
  main: {
    // The protocol package (and zod) are bundled in; electron and Node built-ins stay external.
    build: { externalizeDeps: { exclude: ['@agent-rooms/protocol'] } },
  },
  preload: {
    // A sandboxed preload must be one CommonJS file with nothing to require but electron.
    build: {
      externalizeDeps: false,
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } },
    },
  },
  renderer: {
    plugins: [react(), tailwindcss(), cspMeta()],
    build: { minify: true },
  },
});
