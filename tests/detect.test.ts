import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bestImageUrl, bestPageImageUrl, scan, tooSmall, unwrapViewer } from '../src/content/detect'
import { flush, installChrome } from './chrome'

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

  it('assigns filenames from the URL and avoids inheriting thumbnail dimensions for upgraded images', () => {
    load('images.html')
    const res = scan(document, 32).resources
    const plain = res.find((x) => x.url.endsWith('/img/plain.jpg'))
    expect(plain?.width).toBe(400)
    const zoom = res.find((x) => x.url.endsWith('/img/zoom-full.jpg'))
    expect(zoom?.filename).toBe('zoom-full.jpg')
    expect(zoom?.width).toBeUndefined()
  })

  it('keeps linked full-size images even when the inner thumbnail is below minSize', () => {
    document.documentElement.innerHTML = `
      <head><title>Thumbs</title></head>
      <body>
        <a href="/img/full-4k.jpg"><img src="/img/tiny.jpg" width="24" height="24"></a>
      </body>
    `
    const urls = scan(document, 32).resources.filter((r) => r.kind === 'image').map((r) => r.url)
    expect(urls).toContain(`${B}/img/full-4k.jpg`)
  })

  it('handles mixed x and w srcset descriptors across <picture> sources', () => {
    document.documentElement.innerHTML = `
      <head><title>Mixed</title></head>
      <body>
        <picture>
          <source type="image/avif" srcset="/img/retina.avif 2x">
          <img src="/img/fallback.jpg" srcset="/img/small.jpg 400w" width="400" height="300">
        </picture>
      </body>
    `
    expect(bestImageUrl(document.querySelector('img')!)).toBe(`${B}/img/retina.avif`)
  })

  it('detects images and documents inside open Shadow DOM', () => {
    document.documentElement.innerHTML = '<head><title>Shadow</title></head><body><div id="host"></div></body>'
    const host = document.getElementById('host')!
    const sr = host.attachShadow({ mode: 'open' })
    sr.innerHTML = '<img id="simg" src="/shadow/photo-300x200.jpg" width="300" height="200"><a href="/shadow/photo.jpg">Full</a><a href="/shadow/spec.pdf">Spec</a>'
    const res = scan(document, 32).resources
    expect(res.find((r) => r.kind === 'image')?.url).toBe(`${B}/shadow/photo.jpg`)
    expect(res.find((r) => r.kind === 'document')?.url).toBe(`${B}/shadow/spec.pdf`)
    expect(bestPageImageUrl(sr.getElementById('simg')!)).toBe(`${B}/shadow/photo.jpg`)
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

  it('deduplicates image variants across the page and keeps only the highest-quality URL', () => {
    document.documentElement.innerHTML = `
      <head>
        <title>Variants</title>
        <meta property="og:image" content="/photos/hero.jpg?w=1200&q=80">
      </head>
      <body>
        <img src="/photos/hero.jpg?w=400&q=70" width="400" height="300">
        <img src="/photos/hero.jpg?w=2000&q=90" width="400" height="300">
        <img src="/wp/sunset-300x200.jpg" width="300" height="200">
        <a href="/wp/sunset.jpg">Full sunset</a>
        <img src="/_next/image?url=%2Fproduct.jpg&w=384&q=75" width="384" height="384">
        <img src="/_next/image?url=%2Fproduct.jpg&w=1920&q=85" width="384" height="384">
        <img src="/pages/1.jpeg" width="400" height="600">
        <img src="/pages/2.jpeg" width="400" height="600">
      </body>
    `
    const urls = scan(document, 32).resources.filter((r) => r.kind === 'image').map((r) => r.url)
    expect(urls.sort()).toEqual(
      [
        '/photos/hero.jpg?w=2000&q=90',
        '/wp/sunset.jpg',
        '/_next/image?url=%2Fproduct.jpg&w=1920&q=85',
        '/pages/1.jpeg',
        '/pages/2.jpeg',
      ].map((p) => B + p).sort(),
    )
  })

  it('compares srcset widths across all <picture> sources and picks the largest', () => {
    document.documentElement.innerHTML = `
      <head><title>Picture</title></head>
      <body>
        <picture>
          <source type="image/avif" srcset="/img/hero-800w.avif 800w">
          <source type="image/webp" srcset="/img/hero-2400w.webp 2400w">
          <img src="/img/hero-400w.jpg" srcset="/img/hero-1200w.jpg 1200w" width="400" height="300">
        </picture>
      </body>
    `
    const img = document.querySelector('img')!
    expect(bestImageUrl(img)).toBe(`${B}/img/hero-2400w.webp`)
  })

  it('prefers an unresized src over smaller srcset variants of the same image', () => {
    document.documentElement.innerHTML = `
      <head><title>WordPress</title></head>
      <body>
        <img src="/wp/photo.jpg" srcset="/wp/photo-300x200.jpg 300w, /wp/photo-1024x683.jpg 1024w" width="400" height="300">
      </body>
    `
    const img = document.querySelector('img')!
    Object.defineProperty(img, 'currentSrc', { value: `${B}/wp/photo-1024x683.jpg`, configurable: true })
    expect(bestImageUrl(img)).toBe(`${B}/wp/photo.jpg`)
  })

  it('downloads a focused Shadow DOM image via downloadFocused when the overlay is disabled', async () => {
    vi.resetModules()
    delete (window as { __resourceSaver?: boolean }).__resourceSaver
    const c = installChrome()
    await c.storage.sync.set({ settings: { overlay: false } })
    document.documentElement.innerHTML = '<head><title>ShadowFocus</title></head><body><div id="host"></div></body>'
    const host = document.getElementById('host')!
    const sr = host.attachShadow({ mode: 'open' })
    sr.innerHTML = '<a id="lnk" href="/post"><img id="pic" src="/shadow/focused.jpg"></a>'
    const lnk = sr.getElementById('lnk')!
    const pic = sr.getElementById('pic')!
    pic.getBoundingClientRect = () => ({ width: 300, height: 200, left: 0, top: 0, right: 300, bottom: 200, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
    Object.defineProperty(document, 'activeElement', { value: host, configurable: true })
    Object.defineProperty(sr, 'activeElement', { value: lnk, configurable: true })

    await import('../src/content/index')
    await flush()
    const [onMessage] = c.runtime.onMessage.listeners
    const respond = vi.fn()
    onMessage!({ type: 'downloadFocused' }, { id: 'ext' }, respond)
    await flush()

    expect(respond).toHaveBeenCalledWith(true)
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download',
      origin: 'overlay',
      items: [{ url: `${B}/shadow/focused.jpg`, kind: 'image', filename: 'focused.jpg', pageUrl: `${B}/` }],
    })
  })

  it('detects looping/silent video GIFs, prefers MP4 over WebM, skips regular videos and streams', () => {
    document.documentElement.innerHTML = `
      <head><title>GIFs</title></head>
      <body>
        <video id="twitter" autoplay loop muted playsinline poster="/gif/cat.jpg" src="/gif/cat.mp4" width="480" height="270"></video>
        <video id="tenor" autoplay loop muted>
          <source src="/gif/dance.webm" type="video/webm">
          <source src="/gif/dance.mp4" type="video/mp4">
        </video>
        <video id="webm-only" loop muted>
          <source src="/gif/wave.webm" type="video/webm">
        </video>
        <video id="hls-fallback" autoplay muted playsinline>
          <source src="/gif/clip.m3u8" type="application/x-mpegURL">
          <source src="/gif/clip.mp4" type="video/mp4">
        </video>
        <video id="lazy-gif" autoplay loop muted data-src="/gif/lazy.mp4" width="320" height="240"></video>
        <a href="/gif/full.webm"><video id="linked-webm" autoplay loop muted src="/gif/preview.webm" width="320" height="240"></video></a>
        <video id="tiny" autoplay loop muted src="/gif/tiny.mp4" width="16" height="16"></video>
        <video id="movie" controls src="/video/movie.mp4" width="1280" height="720"></video>
        <video id="mse" autoplay loop muted src="blob:http://localhost:3000/abc" width="480" height="270"></video>
        <video id="hls-only" autoplay loop muted src="/video/live.m3u8" width="480" height="270"></video>
      </body>
    `
    Object.defineProperty(document.getElementById('linked-webm')!, 'currentSrc', {
      value: `${B}/gif/preview.webm`,
      configurable: true,
    })
    const res = scan(document, 32).resources.filter((r) => r.kind === 'image')
    expect(res.map((r) => r.url).sort()).toEqual(
      ['/gif/cat.mp4', '/gif/dance.mp4', '/gif/wave.webm', '/gif/clip.mp4', '/gif/lazy.mp4', '/gif/full.webm'].map((p) => B + p).sort(),
    )
    const cat = res.find((r) => r.url.endsWith('/gif/cat.mp4'))
    expect(cat).toMatchObject({ filename: 'cat.mp4', width: 480, height: 270, poster: `${B}/gif/cat.jpg` })
    expect(bestImageUrl(document.getElementById('twitter')!)).toBe(`${B}/gif/cat.mp4`)
    expect(bestImageUrl(document.getElementById('tenor')!)).toBe(`${B}/gif/dance.mp4`)
    expect(bestImageUrl(document.getElementById('movie')!)).toBeNull()
    expect(bestImageUrl(document.getElementById('mse')!)).toBeNull()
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

  it('unwrapViewer leaves non-viewer URLs alone and does not fabricate relative document URLs from links or iframes', () => {
    expect(unwrapViewer('https://a.com/page?url=https%3A%2F%2Fb.com%2Fx.html')).toBe('https://a.com/page?url=https%3A%2F%2Fb.com%2Fx.html')
    expect(unwrapViewer('https://github.com/org/repo/blame?file=README.txt')).toBe('https://github.com/org/repo/blame?file=README.txt')
    expect(unwrapViewer('https://example.com/diff?doc=notes.pdf')).toBe('https://example.com/diff?doc=notes.pdf')
    expect(unwrapViewer('nonsense')).toBe('nonsense')

    document.documentElement.innerHTML = '<head><title>Embed</title></head><body><iframe src="https://codesandbox.io/s/abc?file=README.txt"></iframe></body>'
    expect(scan(document, 32).resources.filter((r) => r.kind === 'document')).toEqual([])
  })
})

