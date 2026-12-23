import { MAX_SCAN_DATA_BYTES, getSettings, isMsg, type Post, type ScanResult, type Sites } from '../shared/types'
import { bestPageImageUrl, scan } from './detect'
import { focusTarget, requestDownload, startOverlay, type Overlay } from './overlay'
import { fetchPost, postSite, trackPosts } from './posts'

function deepActiveElement(doc: Document): Element | null {
  let el: Element | null = doc.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el
}

// Declared for all sites in the manifest, and re-injected by the popup/shortcut on pages opened before install; run once per page.
const w = window as { __tasbir?: boolean; __tasbirPost?: ReturnType<typeof trackPosts>; __tasbirFetchPost?: (post: Post) => Promise<Post>; __tasbirScan?: (minSize: number) => ScanResult }
// The popup's chrome.scripting.executeScript call runs in this same isolated world, so it can call this per frame.
// Iframes get a smaller inline-data budget so a page full of frames can't send N full budgets to the popup.
w.__tasbirScan = (minSize) => {
  const post = w.__tasbirPost?.()
  return { ...scan(document, minSize, window === top ? MAX_SCAN_DATA_BYTES : MAX_SCAN_DATA_BYTES / 8), ...(post ? { post } : {}) }
}
// Kept on the window: each popup opening injects this script again, and the photos seen so far must survive that.
const site = window === top ? postSite(location.hostname) : undefined
if (site) {
  w.__tasbirPost ??= trackPosts(document, site)
  w.__tasbirFetchPost = (post) => fetchPost(document, site, post)
}
if (!w.__tasbir) {
  w.__tasbir = true
  let overlay: Overlay | null = null

  const sync = async () => {
    const [s, sites] = await Promise.all([getSettings(), chrome.storage.local.get('sites').then((r) => (r.sites ?? {}) as Sites)])
    // The per-site switch is keyed by the top page's origin, so it also covers that page's iframes.
    const site = location.ancestorOrigins?.[location.ancestorOrigins.length - 1] ?? location.origin
    const enabled = s.overlay && sites[site] !== false
    if (enabled && !overlay) overlay = startOverlay(s)
    else if (!enabled && overlay) {
      overlay.stop()
      overlay = null
    } else overlay?.update(s)
  }
  void sync()
  // Not storage.onChanged: it would copy the whole download history into every frame of every tab after each download.
  // Changes to `sites`, which is stored next to the history, are announced by the worker instead.
  chrome.storage.sync.onChanged.addListener((changes) => {
    if (changes.settings) void sync()
  })

  chrome.runtime.onMessage.addListener((msg: unknown, _sender, respond) => {
    if (!isMsg(msg)) return
    switch (msg.type) {
      case 'downloadFocused': {
        if (overlay?.download()) return respond(true)
        // Every frame gets the shortcut; only the focused one may act on its focused element.
        const active = document.hasFocus() ? deepActiveElement(document) : null
        const t = active && focusTarget(active, 1)
        if (t) void requestDownload(bestPageImageUrl(t.el) ?? t.url)
        respond(!!t)
        return
      }
      case 'sitesChanged':
        void sync()
        return
      case 'jobUpdate':
        overlay?.onJobUpdate(msg)
        return
      default:
        return
    }
  })
}
