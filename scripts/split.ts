// Last step of `npm run build`: public/manifest.json holds both browsers' settings; this gives
// dist/ (Chrome) and dist-firefox/ (Firefox) each a copy without the other browser's.
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const manifest = JSON.parse(readFileSync(join(root, 'public/manifest.json'), 'utf8'))

const write = (dir: string, manifest: object) =>
  writeFileSync(join(root, dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

rmSync(join(root, 'dist-firefox'), { recursive: true, force: true })
cpSync(join(root, 'dist'), join(root, 'dist-firefox'), { recursive: true })

// JSON leaves out undefined keys.
write('dist', { ...manifest, browser_specific_settings: undefined, background: { ...manifest.background, scripts: undefined } })
write('dist-firefox', {
  ...manifest,
  minimum_chrome_version: undefined,
  permissions: manifest.permissions.filter((p: string) => p !== 'offscreen'),
  background: { ...manifest.background, service_worker: undefined },
})
