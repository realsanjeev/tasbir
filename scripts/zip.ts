// Packs dist/ into one zip per store: `npm run zip`. The manifest in dist/ works in both browsers as it is;
// each store's copy just leaves out the other browser's settings.
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const { background, permissions, minimum_chrome_version, browser_specific_settings, ...shared } =
  JSON.parse(readFileSync(join(root, 'dist/manifest.json'), 'utf8'))

const manifests = {
  chrome: { ...shared, minimum_chrome_version, permissions, background: { service_worker: background.service_worker, type: background.type } },
  firefox: {
    ...shared,
    browser_specific_settings,
    permissions: permissions.filter((p: string) => p !== 'offscreen'),
    background: { scripts: background.scripts, type: background.type },
  },
}

mkdirSync(join(root, 'build'), { recursive: true })
for (const [browser, manifest] of Object.entries(manifests)) {
  const name = `build/tasbir-${browser}-${shared.version}.zip`
  const dir = mkdtempSync(join(tmpdir(), 'tasbir-zip-'))
  cpSync(join(root, 'dist'), dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  rmSync(join(root, name), { force: true }) // zip would add to an existing archive
  execFileSync('zip', ['-qr', join(root, name), '.'], { cwd: dir })
  rmSync(dir, { recursive: true })
  console.log(name)
}
