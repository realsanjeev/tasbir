// Smoke test of dist-firefox/ in a real Firefox: `npm run e2e:firefox` (set FIREFOX to use another binary).
// Playwright can't load extensions into Firefox, so this talks WebDriver BiDi to it directly (no dependencies).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const SITE = 'http://localhost:4173'
await fetch(SITE).catch(() => import('./server.ts'))

const dir = mkdtempSync(join(tmpdir(), 'tasbir-firefox-'))
const prefs = {
  'browser.download.dir': dir,
  'browser.download.folderList': 2,
  // Below the default 30 s, so a job that doesn't survive the background page being suspended fails here quickly.
  'extensions.background.idle.timeout': 8000,
}
writeFileSync(join(dir, 'user.js'), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'))

const firefox = spawn(process.env.FIREFOX ?? 'firefox', ['--headless', '--no-remote', '--profile', dir, '--remote-debugging-port', '0'], { stdio: ['ignore', 'ignore', 'pipe'] })
let log = ''
firefox.stderr.on('data', (d) => (log += d))

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const value = await fn()
    if (value) return value
  }
  throw new Error(`Timed out: ${what}`)
}

try {
  const address = await until('Firefox to start', async () => /BiDi listening on (ws:\S+)/.exec(log)?.[1], 30_000)
  const ws = new WebSocket(`${address}/session`)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let nextId = 0
  const waiting = new Map<number, (msg: any) => void>() // oxlint-disable-line no-explicit-any -- raw protocol messages
  ws.onmessage = (e) => { const msg = JSON.parse(e.data as string); waiting.get(msg.id)?.(msg) }
  // oxlint-disable-next-line no-explicit-any -- raw protocol messages
  const call = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    waiting.set(++nextId, (msg) => (msg.type === 'error' ? reject(new Error(`${method}: ${msg.message}`)) : resolve(msg.result)))
    ws.send(JSON.stringify({ id: nextId, method, params }))
  })
  await call('session.new', { capabilities: {} })
  await call('webExtension.install', { extensionData: { type: 'path', path: join(import.meta.dirname, '..', 'dist-firefox') } })

  // Firefox doesn't allow navigating to extension pages from outside; the welcome page the extension opens is the way in.
  const ext: string = await until('the welcome page', async () =>
    (await call('browsingContext.getTree', {})).contexts.find((c: { url: string }) => c.url.endsWith('/welcome.html'))?.context)
  /** Run code in the extension's tab. */
  const run = async (code: string) => {
    const r = await call('script.evaluate', { expression: `(async () => JSON.stringify(await (async () => { ${code} })()))()`, target: { context: ext }, awaitPromise: true })
    if (r.type !== 'success') throw new Error(r.exceptionDetails.text)
    return r.result.value === undefined ? undefined : JSON.parse(r.result.value)
  }
  const { context: page } = await call('browsingContext.create', { type: 'tab' })
  /** Open a fixture page, and the popup for it in the extension's tab; returns the tab labels once `ready` shows up. */
  const openPopup = async (path: string, ready: string): Promise<string[]> => {
    await call('browsingContext.navigate', { context: page, url: SITE + path, wait: 'complete' })
    await run(`const t = (await chrome.tabs.query({})).find((t) => t.url === ${JSON.stringify(SITE + path)}); setTimeout(() => { location.href = 'popup.html?tab=' + t.id })`)
    return until(`${ready} on ${path}`, async () => {
      const tabs = await run(`return [...document.querySelectorAll('[role=tab]')].map((t) => t.textContent)`).catch(() => [])
      return tabs.includes(ready) && tabs
    }).catch(async (e: Error) => {
      throw new Error(`${e.message}\n${await run('return location.href + document.body.innerText')}`)
    })
  }
  const click = (selector: string) => until(`${selector} to click`, () => run(`const el = document.querySelector(${JSON.stringify(selector)}); el?.click(); return !!el`))
  /** Wait until `name` (relative to the downloads folder) is saved; returns its size. */
  const saved = (name: string, ms?: number) => until(`${name} to be saved`, async () => {
    const found = (await run(`return chrome.downloads.search({ state: 'complete' })`)) as chrome.downloads.DownloadItem[]
    return found.find((d) => relative(dir, d.filename) === name)?.fileSize
  }, ms).catch(async (e: Error) => {
    throw new Error(`${e.message}\n${JSON.stringify(await run('return [await chrome.downloads.search({}), await chrome.storage.local.get("history")]'))}`)
  })
  const send = (msg: object) => run(`return chrome.runtime.sendMessage(${JSON.stringify(msg)})`)
  const item = (url: string, filename: string) => ({ url, filename, kind: 'image', pageUrl: `${SITE}/gallery.html` })

  const tabs = await openPopup('/gallery.html', 'Images (5)')
  assert.ok(tabs.includes('Documents (2)'))
  await click('.bulk button.primary')
  assert.ok(await saved('E2E Gallery.zip') > 5 * 1000)
  console.log('ok  scan, and ZIP of all images')

  await call('browsingContext.activate', { context: page })
  const inPage = async (expression: string) => JSON.parse((await call('script.evaluate', { expression: `JSON.stringify(${expression})`, target: { context: page }, awaitPromise: true })).result.value)
  const img = await inPage(`document.querySelector('#plain').getBoundingClientRect()`)
  const move = (x: number, y: number) => ({ type: 'pointerMove', x: Math.round(x), y: Math.round(y) })
  const pointer = (actions: object[]) => call('input.performActions', { context: page, actions: [{ type: 'pointer', id: 'mouse', actions }] })
  await pointer([move(img.x + 100, img.y + 100), move(img.x + 110, img.y + 100)])
  await sleep(500)
  const corner = move(img.x + img.width - 24, img.y + 24) // the button's centre
  await pointer([corner, { type: 'pointerDown', button: 0 }, { type: 'pointerUp', button: 0 }])
  await saved('plain.png')
  console.log('ok  hover button')

  await run(`await chrome.storage.sync.set({ settings: { folder: 'Saved' } })`)
  await run(`document.querySelectorAll('[role=tab]')[1].click()`)
  await click('.row:nth-child(1) .row-actions button:last-child')
  await click('.row:nth-child(2) .row-actions button:last-child')
  await Promise.all([saved('Saved/report.pdf'), saved('Saved/Quarterly Export.pdf')])
  console.log('ok  server filename and downloads subfolder')

  const png = 'data:image/png;base64,iVBORw0KGgo='
  await send({ type: 'download', origin: 'popup', items: [item(png, 'inline.png')] })
  assert.equal(await saved('Saved/inline.png'), 8)
  console.log('ok  data: image')

  await openPopup('/hotlink.html', 'Images (2)')
  await click('.row:nth-child(1) .row-actions button:last-child')
  await click('.row:nth-child(2) .row-actions button:last-child')
  await Promise.all([saved('Saved/cors.png'), saved('Saved/framed.png')])
  console.log('ok  hotlink-protected images')

  await send({ type: 'downloadZip', archiveName: 'Slow', items: [item(`${SITE}/slow/a.png?ms=18000`, 'a.png')] })
  assert.ok(await saved('Saved/Slow.zip', 25_000) > 1000)
  console.log('ok  ZIP that takes longer than the background page may idle')
} catch (e) {
  console.error(e, '\n', log.split('\n').filter((l) => l.includes('moz-extension')).join('\n'))
  process.exitCode = 1
} finally {
  firefox.kill()
  await new Promise((r) => firefox.once('exit', r))
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  process.exit()
}
