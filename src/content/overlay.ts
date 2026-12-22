import { ERROR_TEXT, type DownloadError, type JobState, type Msg, type Settings } from '../shared/types'
import { filenameFromUrl, policyError } from '../shared/url'
import { bestImageUrl, bestPageImageUrl } from './detect'

interface Target {
  el: Element
  url: string
}

const BTN = 32
const INSET = 8
const STACK_DEPTH = 12
const IDLE_CHECK_MS = 250
const CLIP_OVERFLOW = /^(hidden|clip|scroll|auto)$/

/** Rendered-size threshold: both sides must reach minSize. */
export function qualifies(rect: { width: number; height: number }, minSize: number): boolean {
  return rect.width >= minSize && rect.height >= minSize
}

/**
 * First element in a hit-test stack (topmost first) that is a large-enough <img> or CSS background image
 * with an allowed URL. Looking through the stack finds images under transparent overlay divs.
 */
export function pickTarget(stack: Element[], minSize: number, skip?: Element): Target | null {
  const limit = Math.min(stack.length, STACK_DEPTH)
  for (let i = 0; i < limit; i++) {
    const el = stack[i]!
    const doc = el.ownerDocument
    if (el === skip || el === doc.body || el === doc.documentElement) continue
    if (!qualifies(el.getBoundingClientRect(), minSize)) continue
    const url = bestImageUrl(el)
    if (url && !policyError(url)) return { el, url }
  }
  return null
}

/** Target for a focused element: itself, or an image/looping GIF inside it (typically a link wrapping media). */
export function focusTarget(el: Element, minSize: number): Target | null {
  if (el === el.ownerDocument.body || el === el.ownerDocument.documentElement) return null
  return pickTarget([el, ...el.querySelectorAll('img, video')], minSize)
}

export function requestDownload(url: string): Promise<unknown> {
  const msg: Msg = {
    type: 'download',
    origin: 'overlay',
    items: [{ url, kind: 'image', filename: filenameFromUrl(url, document.title || 'image'), pageUrl: location.href }],
  }
  return chrome.runtime.sendMessage(msg)
}

type View = 'idle' | 'busy' | 'done' | 'failed'
const ICONS: Record<View, string> = {
  idle: 'M12 4v10m0 0l-4-4m4 4l4-4M5 19h14',
  busy: 'M12 4a8 8 0 1 0 8 8',
  done: 'M5 12.5l4.5 4.5L19 7',
  failed: 'M12 6v8m0 3.5v.5',
}

const CSS = `
:host{
  --bg:rgb(17 24 39 / 88%);
  --bg-tip:rgb(17 24 39 / 94%);
  --fg:#fff;
  --border:rgb(255 255 255 / 28%);
  --border-tip:rgb(255 255 255 / 24%);
  --accent:#60a5fa;
  --ok:rgb(21 128 61 / 95%);
  --bad:rgb(185 28 28 / 95%);
  --bad-tip:rgb(153 27 27 / 96%);
  --shadow:0 2px 6px rgb(0 0 0 / 45%);
  --shadow-tip:0 2px 6px rgb(0 0 0 / 35%);
}
button{position:fixed;top:0;left:0;width:${BTN}px;height:${BTN}px;margin:0;padding:0;border:1px solid var(--border);
  border-radius:8px;display:grid;place-items:center;background:var(--bg);color:var(--fg);opacity:.86;cursor:pointer;
  pointer-events:auto;box-shadow:var(--shadow);transition:opacity .15s,transform .12s,background-color .15s}
button:hover,button:focus-visible{opacity:1}
button:active{transform:scale(.94)}
button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button[hidden]{display:none}
button[data-state=done]{background:var(--ok);opacity:1}
button[data-state=failed]{background:var(--bad);opacity:1}
button[data-state=busy]{opacity:1;cursor:progress}
button[data-state=busy] svg{animation:spin 1s linear infinite}
svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:2.2;stroke-linecap:round;stroke-linejoin:round}
.tip{box-sizing:border-box;position:fixed;top:0;left:0;max-width:min(300px,calc(100vw - 16px));padding:5px 8px;border-radius:6px;
  border:1px solid var(--border-tip);background:var(--bg-tip);color:var(--fg);font:12px/1.35 system-ui,sans-serif;
  white-space:normal;overflow-wrap:anywhere;pointer-events:none;box-shadow:var(--shadow-tip)}
.tip[data-tone=failed]{background:var(--bad-tip)}
.tip[hidden]{display:none}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){button{transition:none}button:active{transform:none}button[data-state=busy] svg{animation:none}}
`

/** Inline !important declarations beat page stylesheets, even `* {…!important}`. */
const HOST_STYLE: [string, string][] = [
  ['all', 'initial'], ['position', 'fixed'], ['top', '0'], ['left', '0'], ['width', '0'], ['height', '0'],
  ['display', 'block'], ['z-index', '2147483000'], ['pointer-events', 'none'], ['opacity', '1'],
  ['visibility', 'visible'], ['transform', 'none'], ['filter', 'none'], ['clip-path', 'none'], ['contain', 'none'],
]

/** Pierce open shadow roots (excluding our own host) so images inside web components are hit-tested. */
function deepElementsFromPoint(x: number, y: number, skip?: Element): Element[] {
  const out: Element[] = []
  const seen = new Set<Element>()
  const visit = (root: Document | ShadowRoot): boolean => {
    for (const el of root.elementsFromPoint(x, y)) {
      if (seen.has(el)) continue
      seen.add(el)
      if (el === skip) {
        if (out.length === 0) return true
        out.push(el)
        continue
      }
      if (el.shadowRoot && visit(el.shadowRoot)) return true
      out.push(el)
    }
    return false
  }
  if (visit(document)) return [skip!]
  return out
}

/** Walk up through light DOM and shadow hosts so clipping ancestors outside shadow roots are respected. */
function parentInTree(el: Element): Element | null {
  if (el.parentElement) return el.parentElement
  const root = el.getRootNode()
  return root instanceof ShadowRoot ? root.host : null
}

/** Intersect a rect with viewport and clipping ancestors; returns null early if unqualified or clipped below button size. */
function visibleBounds(el: Element, vw: number, vh: number, minSize: number) {
  const r = el.getBoundingClientRect()
  if (!qualifies(r, minSize)) return null
  let left = Math.max(r.left, 0)
  let right = Math.min(r.right, vw)
  let top = Math.max(r.top, 0)
  let bottom = Math.min(r.bottom, vh)
  if (right - left < BTN || bottom - top < BTN) return null
  for (let p = parentInTree(el); p && p !== document.body && p !== document.documentElement; p = parentInTree(p)) {
    const cs = getComputedStyle(p)
    const clipX = CLIP_OVERFLOW.test(cs.overflowX)
    const clipY = CLIP_OVERFLOW.test(cs.overflowY)
    if (!clipX && !clipY) continue
    const ar = p.getBoundingClientRect()
    if (ar.width === 0 && ar.height === 0) continue
    if (clipX) {
      left = Math.max(left, ar.left)
      right = Math.min(right, ar.right)
      if (right - left < BTN) return null
    }
    if (clipY) {
      top = Math.max(top, ar.top)
      bottom = Math.min(bottom, ar.bottom)
      if (bottom - top < BTN) return null
    }
  }
  return { left, right, top, bottom }
}

export function startOverlay(initial: Settings) {
  let settings = initial
  let shortcut = 'Alt+Shift+D'
  const ac = new AbortController()
  const on = { signal: ac.signal, capture: true, passive: true } as const

  const host = document.createElement('tasbir-overlay')
  for (const [k, v] of HOST_STYLE) host.style.setProperty(k, v, 'important')
  const root = host.attachShadow({ mode: 'closed' })
  const sheet = new CSSStyleSheet()
  sheet.replaceSync(CSS)
  root.adoptedStyleSheets = [sheet]
  const button = document.createElement('button')
  button.type = 'button'
  button.tabIndex = -1
  button.hidden = true
  const svgNS = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(svgNS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(svgNS, 'path')
  svg.append(path)
  button.append(svg)
  const tip = document.createElement('div')
  tip.className = 'tip'
  tip.hidden = true
  tip.setAttribute('aria-hidden', 'true')
  const live = document.createElement('span')
  live.className = 'sr'
  live.setAttribute('role', 'status')
  root.append(button, tip, live)
  document.documentElement.append(host)

  // Fetch the user's configured shortcut lazily on first focus so page loads don't wake the service worker.
  let shortcutLoaded = false
  function loadShortcut() {
    if (shortcutLoaded) return
    shortcutLoaded = true
    void chrome.runtime.sendMessage({ type: 'getShortcut' } satisfies Msg)
      .then((res) => {
        if (typeof res === 'string') {
          shortcut = res
          if (focusMode && target) render()
        }
      })
      .catch(() => {})
  }

  let target: Target | null = null
  let targetRawUrl = ''
  let focusMode = false
  let x = -1
  let y = -1
  let dirty = false
  let raf = 0
  let idleTimer: ReturnType<typeof setInterval> | undefined
  let lastTop = Number.NaN
  let lastLeft = Number.NaN
  const states = new Map<string, { state: JobState; error?: DownloadError | undefined }>()
  /** Remember upgraded full-res URLs per element (keyed by raw thumbnail URL so recycled nodes reset). */
  const resolvedUrls = new WeakMap<Element, { raw: string; url: string }>()

  function positionTip(top: number, left: number) {
    if (tip.hidden) return
    const vw = document.documentElement.clientWidth
    const vh = document.documentElement.clientHeight
    const tipW = tip.offsetWidth || 240
    const tipH = tip.offsetHeight || 28
    const tipTop = top + BTN + 6 + tipH <= vh ? top + BTN + 6 : Math.max(4, top - tipH - 6)
    const alignedLeft = settings.position.endsWith('right') ? left + BTN - tipW : left
    const tipLeft = Math.max(4, Math.min(alignedLeft, vw - tipW - 4))
    tip.style.top = `${tipTop}px`
    tip.style.left = `${tipLeft}px`
  }

  function render() {
    if (!target) {
      tip.hidden = true
      return
    }
    const s = states.get(target.url)
    const view: View = !s ? 'idle' : s.state === 'done' || s.state === 'failed' ? s.state : 'busy'
    const isGif = target.el instanceof HTMLVideoElement
    const label =
      view === 'idle' ? (isGif ? 'Download GIF' : 'Download image')
      : view === 'busy' ? (isGif ? 'Downloading GIF…' : 'Downloading image…')
      : view === 'done' ? (isGif ? 'GIF downloaded' : 'Image downloaded')
      : `Download failed: ${ERROR_TEXT[s?.error ?? 'unknown']}`
    button.dataset.state = view
    button.setAttribute('aria-label', label)
    if (view === 'failed') button.setAttribute('aria-description', 'Click to retry download')
    else if (view === 'done') button.setAttribute('aria-description', 'Click to download again')
    else button.removeAttribute('aria-description')
    if (view === 'busy') button.setAttribute('aria-busy', 'true')
    else button.removeAttribute('aria-busy')
    button.title = label
    path.setAttribute('d', ICONS[view])

    const focusHint = shortcut ? `Press ${shortcut} to download · Esc to hide` : 'Esc to hide'
    const tipText =
      view === 'failed' ? ERROR_TEXT[s?.error ?? 'unknown']
      : focusMode && view === 'idle' ? focusHint
      : ''
    if (tipText) {
      tip.textContent = tipText
      tip.dataset.tone = view === 'failed' ? 'failed' : 'info'
      tip.hidden = false
      if (!Number.isNaN(lastTop) && !Number.isNaN(lastLeft)) positionTip(lastTop, lastLeft)
    } else {
      tip.hidden = true
    }

    if (view !== 'idle' && live.textContent !== label) live.textContent = label
  }

  const mo = new MutationObserver(() => {
    if (target) schedule()
  })
  const ro = new ResizeObserver(() => { if (target) schedule() })

  function stopTracking() {
    mo.disconnect()
    ro.disconnect()
    if (idleTimer !== undefined) {
      clearInterval(idleTimer)
      idleTimer = undefined
    }
  }

  function startTracking(el: Element) {
    stopTracking()
    if (el.parentNode) mo.observe(el.parentNode, { childList: true })
    ro.observe(el)
    // Low-frequency fallback for CSS/JS-driven carousels or ancestor removals without mutating the immediate parent.
    idleTimer = setInterval(() => {
      if (!target) return stopTracking()
      if (place() === 'gone') setTarget(null)
    }, IDLE_CHECK_MS)
  }

  function setTarget(t: Target | null) {
    if (t && target && t.el === target.el && t.url === targetRawUrl) return
    if (!t && !target) return
    targetRawUrl = t?.url ?? ''
    if (t) {
      const remembered = resolvedUrls.get(t.el)
      target = remembered && remembered.raw === t.url ? { el: t.el, url: remembered.url } : t
    } else {
      target = null
    }
    button.hidden = !target
    if (!target) {
      tip.hidden = true
      lastTop = Number.NaN
      lastLeft = Number.NaN
      stopTracking()
    } else {
      if (!host.isConnected) document.documentElement.append(host) // page re-rendered <html> children
      startTracking(target.el)
    }
    render()
  }

  /** Returns `'ok'` if placed unchanged, `'moved'` if position changed, or `'gone'` if invalid/hidden. */
  function place(): 'ok' | 'moved' | 'gone' {
    if (!target?.el.isConnected) return 'gone'
    const vw = document.documentElement.clientWidth
    const vh = document.documentElement.clientHeight
    const bounds = visibleBounds(target.el, vw, vh, settings.minSize)
    if (!bounds) return 'gone'
    const { left: visLeft, right: visRight, top: visTop, bottom: visBottom } = bounds
    const visW = visRight - visLeft
    const visH = visBottom - visTop

    const insetX = Math.min(INSET, Math.max(0, Math.floor((visW - BTN) / 2)))
    const insetY = Math.min(INSET, Math.max(0, Math.floor((visH - BTN) / 2)))
    const pos = settings.position
    const top = Math.round(pos.startsWith('top') ? visTop + insetY : visBottom - insetY - BTN)
    const left = Math.round(pos.endsWith('right') ? visRight - insetX - BTN : visLeft + insetX)

    if (top !== lastTop || left !== lastLeft) {
      lastTop = top
      lastLeft = left
      button.style.top = `${top}px`
      button.style.left = `${left}px`
      positionTip(top, left)
      return 'moved'
    }
    return 'ok'
  }

  /** Event-driven layout pass; only chains another rAF while the target is actively moving. */
  function tick() {
    raf = 0
    if (dirty && !focusMode && x >= 0) {
      dirty = false
      const stack = deepElementsFromPoint(x, y, host)
      if (stack[0] !== host) setTarget(pickTarget(stack, settings.minSize, host))
    }
    if (target) {
      const status = place()
      if (status === 'gone') setTarget(null)
      else if (status === 'moved') raf = requestAnimationFrame(tick)
    }
  }
  const schedule = () => {
    if (!raf) raf = requestAnimationFrame(tick)
  }

  document.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return
    x = e.clientX
    y = e.clientY
    dirty = true
    if (focusMode) {
      focusMode = false
      render()
    }
    schedule()
  }, on)
  // Only a real exit from the window (relatedTarget null). Chrome also fires pointerleave on <html> when the
  // pointer enters our shadow host, which would hide the button just as the user reaches it.
  document.documentElement.addEventListener('pointerleave', (e) => {
    if (e.relatedTarget === null) {
      x = -1
      y = -1
      if (!focusMode) setTarget(null)
    }
  }, on)
  addEventListener('scroll', () => {
    dirty = true
    schedule()
  }, on)
  addEventListener('resize', () => {
    lastTop = Number.NaN
    lastLeft = Number.NaN
    if (target) schedule()
  }, on)
  document.addEventListener('focusin', (e) => {
    const focused = e.composedPath()[0] ?? e.target
    if (focused === host) return
    const t = focused instanceof Element ? focusTarget(focused, settings.minSize) : null
    if (t) {
      loadShortcut()
      focusMode = true
      setTarget(t)
      render()
      schedule()
    }
  }, on)
  document.addEventListener('focusout', (e) => {
    if (focusMode && e.relatedTarget !== host) {
      focusMode = false
      setTarget(null)
    }
  }, on)
  const reset = () => {
    focusMode = false
    setTarget(null)
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && target) reset()
  }, on)
  ;(globalThis as { navigation?: EventTarget }).navigation?.addEventListener('navigatesuccess', reset, on)

  // Our button is not inside the page's link, so it can't activate it; stopping propagation keeps
  // page-level delegated handlers (lightboxes, drag, shortcuts) from seeing our clicks either.
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'keydown', 'keyup']) {
    button.addEventListener(type, (e) => {
      if (type === 'keydown' && (e as KeyboardEvent).key === 'Escape') {
        reset()
        return
      }
      e.stopPropagation()
      if (type !== 'keydown' && type !== 'keyup') e.preventDefault()
      if (type === 'click') download()
    }, { signal: ac.signal })
  }

  const inFlight = (url: string) => {
    const state = states.get(url)?.state
    return state === 'queued' || state === 'downloading'
  }

  function download(): boolean {
    if (!target) return false
    const { el, url: shown } = target
    const raw = targetRawUrl
    if (inFlight(shown)) return true
    states.set(shown, { state: 'queued' })
    render()
    // Searching a big gallery takes a while: let the busy state paint first.
    requestAnimationFrame(() => setTimeout(() => {
      const url = bestPageImageUrl(el) ?? shown // re-read & upgrade to highest-res page variant
      resolvedUrls.set(el, { raw, url })
      if (url !== shown) {
        states.delete(shown)
        if (target?.el === el && targetRawUrl === raw) target.url = url
        if (inFlight(url)) return render()
        states.set(url, { state: 'queued' })
        render()
      }
      void requestDownload(url).catch(() => false).then((ok) => {
        if (ok !== true) onJobUpdate({ url, state: 'failed', error: 'unknown' })
      })
    }))
    return true
  }

  function onJobUpdate(m: { url: string; state: JobState; error?: DownloadError | undefined }) {
    states.set(m.url, { state: m.state, error: m.error })
    if (target?.url === m.url) render()
  }

  return {
    update(s: Settings) {
      settings = s
      lastTop = Number.NaN
      lastLeft = Number.NaN
      if (target && place() === 'gone') setTarget(null)
    },
    stop() {
      ac.abort()
      cancelAnimationFrame(raf)
      stopTracking()
      host.remove()
    },
    download,
    onJobUpdate,
  }
}

export type Overlay = ReturnType<typeof startOverlay>
