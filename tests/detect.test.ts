import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bestImageUrl, scan, tooSmall, unwrapViewer } from '../src/content/detect'

function load(name: string) {
  const html = readFileSync(`tests/fixtures/${name}`, 'utf8')
  document.documentElement.innerHTML = html.replace(/^[\s\S]*?<html[^>]*>|<\/html>[\s\S]*$/g, '')
}

const B = 'http://localhost:3000'

afterEach(() => vi.restoreAllMocks())

describe('image detectors', () => {
  it('finds img, srcset, picture, lazy, zoom, linked, background, og and standalone images at best resolution', () => {
    load('images.html')
    const urls = scan(document, 32).resources.filter((r) => r.kind === 'image').map((r) => r.url)
    expect(urls.sort()).toEqual(
      [
        '/img/plain.jpg', '/img/s-1600.jpg', '/img/p-2000.avif', '/img/lazy.jpg', '/img/ls-1200.jpg',
        '/img/zoom-full.jpg', '/img/linked-full.jpg', '/img/bg.jpg', '/og.jpg', '/img/standalone.png',
      ].map((p) => B + p).sort(),
    )
  })

  it('excludes images below the size threshold and dedupes by normalized URL', () => {
    load('images.html')
    const urls = scan(document, 32).resources.map((r) => r.url)
    expect(urls).not.toContain(`${B}/track.gif`)
    expect(urls).not.toContain(`${B}/icon.png`)
    expect(urls.filter((u) => u === `${B}/img/plain.jpg`)).toHaveLength(1)
    expect(urls.some((u) => u.startsWith('blob:'))).toBe(false)
  })

  it('assigns filenames from the URL', () => {
    load('images.html')
    const r = scan(document, 32).resources.find((x) => x.url.endsWith('/img/zoom-full.jpg'))
    expect(r?.filename).toBe('zoom-full.jpg')
    expect(r?.width).toBe(400)
  })

  it('bestImageUrl handles background images and returns null for plain elements', () => {
    load('images.html')
    expect(bestImageUrl(document.getElementById('bg')!)).toBe(`${B}/img/bg.jpg`)
    expect(bestImageUrl(document.body)).toBeNull()
    expect(bestImageUrl(document.querySelector('a')!)).toBeNull()
  })

  it('tooSmall treats unknown sizes as passing', () => {
    expect(tooSmall(0, 0, 100)).toBe(false)
    expect(tooSmall(99, 500, 100)).toBe(true)
    expect(tooSmall(100, 100, 100)).toBe(false)
  })
})

describe('document detectors', () => {
  it('finds embedded PDFs, viewer-wrapped docs, document links and download links', () => {
    load('documents.html')
    const docs = scan(document, 32).resources.filter((r) => r.kind === 'document').map((r) => r.url)
    expect(docs.sort()).toEqual(
      [
        `${B}/files/embedded.pdf`, `${B}/files/object-doc`, `${B}/files/viewer.pdf`, 'https://example.org/report.docx',
        `${B}/files/sheet.xlsx`, `${B}/files/Annual%20Report.PDF?download=1`, `${B}/export?id=5`, 'https://example.org/slides.pptx',
      ].sort(),
    )
  })

  it('decodes filenames from document URLs', () => {
    load('documents.html')
    expect(scan(document, 32).resources.find((r) => r.url.includes('Annual'))?.filename).toBe('Annual Report.PDF')
  })

  it('unwrapViewer leaves non-viewer URLs alone', () => {
    expect(unwrapViewer('https://a.com/page?url=https%3A%2F%2Fb.com%2Fx.html')).toBe('https://a.com/page?url=https%3A%2F%2Fb.com%2Fx.html')
    expect(unwrapViewer('nonsense')).toBe('nonsense')
  })
})

