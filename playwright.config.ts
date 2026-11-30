import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  workers: 1,
  reporter: 'list',
  webServer: { command: 'node e2e/server.ts', url: 'http://localhost:4173/gallery.html', reuseExistingServer: true },
})
