import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusTarget, pickTarget, qualifies, startOverlay } from '../src/content/overlay'
import { DEFAULT_SETTINGS } from '../src/shared/types'
import { flush, installChrome, type ChromeMock } from './chrome'

const PAGE = 'http://localhost:3000/'

function sized<T extends Element>(el: T, width: number, height: number, left = 10, top = 10): T {
  el.getBoundingClientRect = () => ({ width, height, left, top, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect
  return el
}
const img = (src: string, w = 400, h = 300) => {
  const i = document.createElement('img')
  i.src = src
  document.body.append(i)
  return sized(i, w, h)
}

/** The overlay sends a clicked download after the next frame. */
const painted = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r)))

beforeEach(() => {
  document.body.replaceChildren()
})

describe('size threshold', () => {
  it('requires both rendered sides to reach the minimum', () => {
    expect(qualifies({ width: 100, height: 100 }, 100)).toBe(true)
    expect(qualifies({ width: 99.9, height: 400 }, 100)).toBe(false)
    expect(qualifies({ width: 400, height: 99 }, 100)).toBe(false)
    expect(qualifies({ width: 0, height: 0 }, 100)).toBe(false)
  })
})

describe('target selection', () => {
  it('looks through transparent overlay elements to the image underneath', () => {
    const cover = sized(document.createElement('div'), 400, 300)
    const i = img('/photo.jpg')
    expect(pickTarget([cover, i, document.body], 100)).toEqual({ el: i, url: `${PAGE}photo.jpg` })
  })

  it('ignores small images (icons, avatars, pixels)', () => {
    expect(pickTarget([img('/avatar.png', 48, 48)], 100)).toBeNull()
    expect(pickTarget([img('/pixel.gif', 1, 1)], 1.5)).toBeNull()
  })

  it('anchors to elements with CSS background images', () => {
    const d = sized(document.createElement('div'), 600, 200)
    d.style.backgroundImage = 'url("/hero.webp")'
    document.body.append(d)
    expect(pickTarget([d], 100)?.url).toBe(`${PAGE}hero.webp`)
  })

  it('uses the lazy/hi-res source', () => {
    const i = img('data:image/gif;base64,R0lGODlhAQABAAAAACw=')
    i.setAttribute('data-src', '/real.jpg')
    expect(pickTarget([i], 100)?.url).toBe(`${PAGE}real.jpg`)
  })

  it('skips our own host', () => {
    const i = img('/a.jpg')
    expect(pickTarget([i], 100, i)).toBeNull()
  })

  it('focus on a link selects the image inside it; body focus selects nothing', () => {
    const a = document.createElement('a')
    a.href = '/page'
    document.body.append(a)
    const i = sized(document.createElement('img'), 300, 300)
    i.src = '/inside.jpg'
    a.append(i)
    sized(a, 300, 20)
    expect(focusTarget(a, 100)?.el).toBe(i)
    expect(focusTarget(document.body, 100)).toBeNull()
  })

  it('targets looping video GIFs (including inside links) and ignores regular videos', () => {
    const cover = sized(document.createElement('div'), 400, 300)
    const gif = sized(document.createElement('video'), 400, 300)
    gif.setAttribute('autoplay', '')
    gif.setAttribute('loop', '')
    gif.setAttribute('muted', '')
    gif.src = '/loop.mp4'
    document.body.append(gif)
    expect(pickTarget([cover, gif], 100)).toEqual({ el: gif, url: `${PAGE}loop.mp4` })

    const movie = sized(document.createElement('video'), 640, 360)
    movie.setAttribute('controls', '')
    movie.src = '/movie.mp4'
    document.body.append(movie)
    expect(pickTarget([movie], 100)).toBeNull()

    const link = sized(document.createElement('a'), 400, 300)
    link.href = '/post'
    link.append(gif)
    document.body.append(link)
    expect(focusTarget(link, 100)).toEqual({ el: gif, url: `${PAGE}loop.mp4` })
  })
})

describe('overlay button', () => {
  let c: ChromeMock
  let root: ShadowRoot
  let stop: () => void

  beforeEach(() => {
    c = installChrome()
    Object.defineProperty(document.documentElement, 'clientWidth', { value: 1024, configurable: true })
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 768, configurable: true })
    const spy = vi.spyOn(HTMLElement.prototype, 'attachShadow')
    const ov = startOverlay(DEFAULT_SETTINGS)
    stop = ov.stop
    root = spy.mock.results[0]!.value as ShadowRoot
    spy.mockRestore()
    Object.assign(window, { __ov: ov })
  })
  afterEach(() => stop())

  const hover = async (stack: Element[]) => {
    document.elementsFromPoint = () => stack
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }))
    await new Promise((r) => requestAnimationFrame(r))
  }

  it('shows a labelled button on hover, downloads via the shared pipeline, and reports failures', async () => {
    const button = root.querySelector('button')!
    expect(button.hidden).toBe(true)
    const i = img('/big.jpg')
    await hover([i])
    expect(button.hidden).toBe(false)
    expect(button.getAttribute('aria-label')).toBe('Download image')
    expect(button.style.left).toBe(`${10 + 400 - 8 - 32}px`) // top-right corner

    const pageClick = vi.fn()
    document.addEventListener('click', pageClick)
    button.click()
    expect(button.dataset.state).toBe('busy') // shown before the page search and the request
    expect(c.runtime.sendMessage).not.toHaveBeenCalled()
    expect(pageClick).not.toHaveBeenCalled()
    await painted()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download', origin: 'overlay',
      items: [{ url: `${PAGE}big.jpg`, kind: 'image', filename: 'big.jpg', pageUrl: PAGE }],
    })
    expect(button.dataset.state).toBe('busy')

    const ov = (window as unknown as { __ov: ReturnType<typeof startOverlay> }).__ov
    ov.onJobUpdate({ url: `${PAGE}big.jpg`, state: 'failed', error: 'expired' })
    expect(button.dataset.state).toBe('failed')
    expect(button.title).toBe('Download failed: Link expired')
    ov.onJobUpdate({ url: `${PAGE}big.jpg`, state: 'done' })
    expect(button.getAttribute('aria-label')).toBe('Image downloaded')
  })

  it('shows a GIF download button on hover over a looping video and downloads it', async () => {
    const button = root.querySelector('button')!
    const v = sized(document.createElement('video'), 400, 300)
    v.setAttribute('autoplay', '')
    v.setAttribute('loop', '')
    v.setAttribute('muted', '')
    v.src = '/funny.mp4'
    document.body.append(v)

    await hover([v])
    expect(button.hidden).toBe(false)
    expect(button.getAttribute('aria-label')).toBe('Download GIF')

    button.click()
    await painted()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download', origin: 'overlay',
      items: [{ url: `${PAGE}funny.mp4`, kind: 'image', filename: 'funny.mp4', pageUrl: PAGE }],
    })
  })

  it('upgrades a hovered thumbnail to a higher-quality variant and keeps download state across pointer moves', async () => {
    const button = root.querySelector('button')!
    const thumb = img('/gallery/photo-300x200.jpg')
    const fullLink = document.createElement('a')
    fullLink.href = '/gallery/photo.jpg'
    document.body.append(fullLink)

    await hover([thumb])
    button.click()
    await painted()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download', origin: 'overlay',
      items: [{ url: `${PAGE}gallery/photo.jpg`, kind: 'image', filename: 'photo.jpg', pageUrl: PAGE }],
    })
    expect(button.dataset.state).toBe('busy')

    // Moving the pointer on the same thumbnail must not reset the upgraded target or drop job updates.
    await hover([thumb])
    expect(button.dataset.state).toBe('busy')
    const ov = (window as unknown as { __ov: ReturnType<typeof startOverlay> }).__ov
    button.click() // already downloading: not requested twice
    await painted()
    expect(c.runtime.sendMessage).toHaveBeenCalledTimes(1)
    ov.onJobUpdate({ url: `${PAGE}gallery/photo.jpg`, state: 'done' })
    expect(button.dataset.state).toBe('done')

    // Leaving and re-hovering the same thumbnail retains the upgraded download state.
    await hover([document.body])
    expect(button.hidden).toBe(true)
    await hover([thumb])
    expect(button.hidden).toBe(false)
    expect(button.dataset.state).toBe('done')
  })

  it('finds images inside open Shadow DOM on hover and keyboard focus, and skips shadow walks when hovering the overlay button', async () => {
    const button = root.querySelector('button')!
    const wc = sized(document.createElement('div'), 400, 300)
    document.body.append(wc)
    const sr = wc.attachShadow({ mode: 'open' })
    const link = sized(document.createElement('a'), 400, 300)
    link.href = '/post'
    const inner = sized(document.createElement('img'), 400, 300)
    inner.src = '/shadow-pic.jpg'
    link.append(inner)
    sr.append(link)
    const shadowHit = vi.fn(() => [inner])
    sr.elementsFromPoint = shadowHit

    await hover([wc])
    expect(button.hidden).toBe(false)
    button.click()
    await painted()
    expect(c.runtime.sendMessage).toHaveBeenCalledWith({
      type: 'download', origin: 'overlay',
      items: [{ url: `${PAGE}shadow-pic.jpg`, kind: 'image', filename: 'shadow-pic.jpg', pageUrl: PAGE }],
    })

    // Hovering our own overlay host returns early without querying underlying shadow roots.
    shadowHit.mockClear()
    await hover([document.querySelector('tasbir-overlay')!, wc])
    expect(shadowHit).not.toHaveBeenCalled()

    // Keyboard focus inside an open Shadow DOM still targets the inner link/image via composedPath().
    await hover([document.body])
    expect(button.hidden).toBe(true)
    link.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true }))
    await new Promise((r) => requestAnimationFrame(r))
    expect(button.hidden).toBe(false)
  })

  it('hides the button when a CSS-moved image slides off-screen during the idle check', async () => {
    const button = root.querySelector('button')!
    const i = img('/carousel.jpg')
    await hover([i])
    expect(button.hidden).toBe(false)

    sized(i, 400, 300, -500, 10) // moved off-screen without DOM mutation or scroll
    await new Promise((r) => setTimeout(r, 320))
    expect(button.hidden).toBe(true)
  })

  it('hides when the pointer moves to a non-image or the target is removed', async () => {
    const button = root.querySelector('button')!
    const i = img('/big.jpg')
    await hover([i])
    expect(button.hidden).toBe(false)
    await hover([document.body])
    expect(button.hidden).toBe(true)
    await hover([i])
    i.remove()
    await new Promise((r) => requestAnimationFrame(r))
    expect(button.hidden).toBe(true)
  })

  it('stays put while the pointer is over the button itself', async () => {
    const button = root.querySelector('button')!
    await hover([img('/big.jpg')])
    await hover([document.querySelector('tasbir-overlay')!])
    expect(button.hidden).toBe(false)
    await flush(1)
  })

  it('dismisses on Escape, shows visible error tooltip on failure, and stays within partially visible images', async () => {
    const button = root.querySelector('button')!
    const tip = root.querySelector<HTMLDivElement>('.tip')!
    const partial = sized(img('/partial.jpg', 400, 300), 400, 300, 10, -264) // only 36px visible at top
    await hover([partial])
    expect(button.hidden).toBe(false)
    const top = Number.parseInt(button.style.top, 10)
    expect(top).toBeGreaterThanOrEqual(0)
    expect(top + 32).toBeLessThanOrEqual(36)

    const ov = (window as unknown as { __ov: ReturnType<typeof startOverlay> }).__ov
    ov.onJobUpdate({ url: `${PAGE}partial.jpg`, state: 'failed', error: 'forbidden' })
    expect(tip.hidden).toBe(false)
    expect(tip.textContent).toBe('Access denied (403)')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(button.hidden).toBe(true)
    expect(tip.hidden).toBe(true)
  })

  it('uses the configured shortcut in focus mode, keeps button out of tab order, and clips to overflow-hidden ancestors', async () => {
    stop()
    c.runtime.sendMessage.mockImplementation((async (msg: unknown) => {
      if (typeof msg === 'object' && msg !== null && (msg as { type?: string }).type === 'getShortcut') return 'Ctrl+Shift+S'
      return true
    }) as never)
    const spy = vi.spyOn(HTMLElement.prototype, 'attachShadow')
    const ov = startOverlay(DEFAULT_SETTINGS)
    stop = ov.stop
    const r2 = spy.mock.results[0]!.value as ShadowRoot
    spy.mockRestore()
    await flush(2)

    const button = r2.querySelector('button')!
    const tip = r2.querySelector<HTMLDivElement>('.tip')!
    expect(button.tabIndex).toBe(-1)

    const container = sized(document.createElement('div'), 200, 200, 100, 100)
    container.style.overflow = 'hidden'
    const link = document.createElement('a')
    link.href = '/x'
    const i = sized(document.createElement('img'), 300, 300, 100, 100)
    i.src = '/inside.jpg'
    link.append(i)
    container.append(link)
    document.body.append(container)

    link.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
    await new Promise((r) => requestAnimationFrame(r))
    expect(button.hidden).toBe(false)
    expect(tip.hidden).toBe(false)
    expect(tip.textContent).toBe('Press Ctrl+Shift+S to download · Esc to hide')
    // Button is clamped inside the 200px overflow-hidden container (right edge = 300, not 400).
    expect(Number.parseInt(button.style.left, 10) + 32).toBeLessThanOrEqual(300)
  })

  it('loads the shortcut lazily on focus, clears pointer coordinates on leave, and surfaces false sendMessage responses', async () => {
    const button = root.querySelector('button')!
    // Startup alone must not wake the service worker for getShortcut.
    expect(c.runtime.sendMessage).not.toHaveBeenCalledWith({ type: 'getShortcut' })

    const i = img('/stale.jpg')
    await hover([i])
    expect(button.hidden).toBe(false)
    document.documentElement.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: null }))
    expect(button.hidden).toBe(true)
    window.dispatchEvent(new Event('scroll'))
    await new Promise((r) => requestAnimationFrame(r))
    expect(button.hidden).toBe(true)

    c.runtime.sendMessage.mockResolvedValueOnce(false as never)
    await hover([i])
    button.click()
    await painted()
    await flush(2)
    expect(button.dataset.state).toBe('failed')
  })
})

describe('overlay regressions', () => {
  it('keeps the button when the pointer moves from the image onto it (pointerleave with a relatedTarget)', async () => {
    installChrome()
    Object.defineProperty(document.documentElement, 'clientWidth', { value: 1024, configurable: true })
    Object.defineProperty(document.documentElement, 'clientHeight', { value: 768, configurable: true })
    const spy = vi.spyOn(HTMLElement.prototype, 'attachShadow')
    const ov = startOverlay(DEFAULT_SETTINGS)
    const button = (spy.mock.results[0]!.value as ShadowRoot).querySelector('button')!
    spy.mockRestore()
    const i = img('/big.jpg')
    document.elementsFromPoint = () => [i]
    document.dispatchEvent(new MouseEvent('pointermove', { clientX: 50, clientY: 50 }))
    await new Promise((r) => requestAnimationFrame(r))
    const host = document.querySelector('tasbir-overlay')!
    document.documentElement.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: host }))
    expect(button.hidden).toBe(false)
    document.documentElement.dispatchEvent(new MouseEvent('pointerleave', { relatedTarget: null }))
    expect(button.hidden).toBe(true)
    ov.stop()
  })
})
