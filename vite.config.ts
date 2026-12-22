import { defineConfig } from 'vitest/config'

const TARGET = ['chrome123', 'firefox153'] // keep in step with public/manifest.json

// Two builds: `vite build` (popup + offscreen + ES-module service worker) and
// `vite build --mode content` (content script as one IIFE; content scripts can't be ES modules).
export default defineConfig(({ mode }) => ({
  publicDir: mode === 'content' ? false : 'public',
  build:
    mode === 'content'
      ? {
          target: TARGET,
          emptyOutDir: false,
          lib: { entry: 'src/content/index.ts', formats: ['iife'], name: 'tasbir', fileName: () => 'content.js' },
        }
      : {
          target: TARGET,
          cssTarget: TARGET,
          rolldownOptions: {
            input: { popup: 'popup.html', offscreen: 'offscreen.html', welcome: 'welcome.html', sw: 'src/background/sw.ts' },
            output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js', assetFileNames: 'assets/[name]-[hash][extname]' },
          },
        },
  test: { environment: 'jsdom', include: ['tests/**/*.test.ts?(x)'], setupFiles: ['tests/setup.ts'] },
}))
