// Packs dist/ and dist-firefox/ into one zip per store: `npm run zip`.
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const { version } = JSON.parse(readFileSync(join(root, 'dist/manifest.json'), 'utf8'))

mkdirSync(join(root, 'build'), { recursive: true })
for (const [browser, dir] of [['chromium', 'dist'], ['firefox', 'dist-firefox']] as const) {
  const name = `build/tasbir-${browser}-${version}.zip`
  rmSync(join(root, name), { force: true }) // zip would add to an existing archive
  execFileSync('zip', ['-qr', join(root, name), '.'], { cwd: join(root, dir) })
  console.log(name)
}
