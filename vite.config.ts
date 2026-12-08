import { defineConfig } from 'vitest/config'
import { readFileSync, writeFileSync } from 'node:fs'

// Two builds: `vite build` (popup + ES-module service worker) and
// `vite build --mode content` (content script as one IIFE; content scripts can't be ES modules).
export default defineConfig(({ mode }) => ({
  publicDir: mode === 'content' ? false : 'public', // copy once, or the 2nd build overwrites the E2E manifest
  build:
    mode === 'content'
      ? {
          target: 'chrome123',
          emptyOutDir: false,
          lib: { entry: 'src/content/index.ts', formats: ['iife'], name: 'resourceSaver', fileName: () => 'content.js' },
        }
      : {
          target: 'chrome123',
          cssTarget: 'chrome123',
          rolldownOptions: {
            input: { popup: 'popup.html', sw: 'src/background/sw.ts' },
            output: { entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js', assetFileNames: 'assets/[name]-[hash][extname]' },
          },
        },
  plugins: [
    {
      // E2E opens the popup as a tab (no activeTab gesture), so grant localhost for tabs.query and executeScript.
      name: 'e2e-manifest',
      apply: 'build',
      writeBundle() {
        if (!process.env.E2E || mode === 'content') return
        const m = JSON.parse(readFileSync('dist/manifest.json', 'utf8'))
        m.host_permissions = ['http://localhost/*', 'http://127.0.0.1/*']
        writeFileSync('dist/manifest.json', JSON.stringify(m, null, 2))
      },
    },
  ],
  test: { environment: 'jsdom', include: ['tests/**/*.test.ts?(x)'], setupFiles: ['tests/setup.ts'] },
}))
