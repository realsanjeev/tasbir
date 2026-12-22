// Local fixture server for e2e (no dependencies). Every /img/*.png serves the same real PNG.
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'

const PORT = Number(process.env.PORT ?? 4173)
const SITE = join(import.meta.dirname, 'site')
const PNG = readFileSync(join(import.meta.dirname, '..', 'public', 'icons', 'icon128.png'))
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n')
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' }

createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`)
  const p = url.pathname
  const send = (status: number, type: string, body: Buffer | string, headers: Record<string, string> = {}) => {
    res.writeHead(status, { 'content-type': type, 'access-control-allow-origin': '*', ...headers })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
  if (p === '/status/403.png' || p === '/expired.png') return send(403, 'text/plain', 'forbidden')
  if (p === '/status/410.png') return send(410, 'text/plain', 'gone')
  if (p === '/status/404.png') return send(404, 'text/plain', 'missing')
  if (p === '/fake.png') return send(200, 'text/html', '<html>login required</html>')
  // Hotlink protection: only the site itself (or the image host) may load these; /nocors/ also hides them from scripts.
  if (p.startsWith('/hotlink/')) {
    const ok = /^http:\/\/(localhost|127\.0\.0\.1):/.test(req.headers.referer ?? '')
    res.writeHead(ok ? 200 : 403, { 'content-type': ok ? 'image/png' : 'text/html', ...(p.includes('/nocors/') ? {} : { 'access-control-allow-origin': '*' }) })
    return void res.end(req.method === 'HEAD' ? undefined : ok ? PNG : 'denied')
  }
  if (p.startsWith('/img/')) return send(200, 'image/png', PNG)
  if (p.startsWith('/slow/')) {
    setTimeout(() => send(200, 'image/png', PNG), Number(url.searchParams.get('ms') ?? 400))
    return
  }
  if (p === '/files/report.pdf') return send(200, 'application/pdf', PDF)
  if (p === '/files/export') return send(200, 'application/pdf', PDF, { 'content-disposition': 'attachment; filename="Quarterly Export.pdf"' })
  const file = normalize(join(SITE, p === '/' || p.startsWith('/spa/') ? '/spa.html' : p))
  if (!file.startsWith(SITE)) return send(403, 'text/plain', 'no')
  try {
    send(200, TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(file))
  } catch {
    send(404, 'text/plain', 'not found')
  }
}).listen(PORT, () => console.log(`fixture server on http://localhost:${PORT}`))
