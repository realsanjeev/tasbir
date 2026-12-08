import { getSettings, isMsg, type Sites } from '../shared/types'
import { bestPageImageUrl, scan } from './detect'
import { focusTarget, requestDownload, startOverlay, type Overlay } from './overlay'

function deepActiveElement(doc: Document): Element | null {
  let el: Element | null = doc.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  return el
}

// Declared for all sites in the manifest, and re-injected by the popup/shortcut on pages opened before install; run once per page.
const w = window as { __resourceSaver?: boolean }
if (!w.__resourceSaver) {
  w.__resourceSaver = true
  let overlay: Overlay | null = null

  const sync = async () => {
    const [s, sites] = await Promise.all([getSettings(), chrome.storage.local.get('sites').then((r) => (r.sites ?? {}) as Sites)])
    const enabled = s.overlay && sites[location.origin] !== false
    if (enabled && !overlay) overlay = startOverlay(s)
    else if (!enabled && overlay) {
      overlay.stop()
      overlay = null
    } else overlay?.update(s)
  }
  void sync()
  chrome.storage.onChanged.addListener((changes, area) => {
    if ((area === 'sync' && changes.settings) || (area === 'local' && changes.sites)) void sync()
  })

  chrome.runtime.onMessage.addListener((msg: unknown, _sender, respond) => {
    if (!isMsg(msg)) return
    switch (msg.type) {
      case 'scan':
        respond(scan(document, msg.minSize))
        return
      case 'downloadFocused': {
        if (overlay?.download()) return respond(true)
        const active = deepActiveElement(document)
        const t = active && focusTarget(active, 1)
        if (t) void requestDownload(bestPageImageUrl(t.el) ?? t.url)
        respond(!!t)
        return
      }
      case 'jobUpdate':
        overlay?.onJobUpdate(msg)
        return
      default:
        return
    }
  })
}
