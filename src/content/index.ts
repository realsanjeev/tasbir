import { getSettings, isMsg } from '../shared/types'
import { isRestrictedHost } from '../shared/url'
import { scan } from './detect'
import { focusTarget, requestDownload, startOverlay, type Overlay } from './overlay'
import { SCRIBD_DOWNLOAD_SELECTOR } from './scribd'

// Declared for all sites in the manifest, and re-injected by the popup/shortcut on pages opened before install; run once per page.
const w = window as { __resourceSaver?: boolean }
if (!w.__resourceSaver) {
  w.__resourceSaver = true
  let overlay: Overlay | null = null

  const sync = async () => {
    const s = await getSettings()
    const enabled = s.overlay && s.sites[location.origin] !== false && !isRestrictedHost(location.hostname)
    if (enabled && !overlay) overlay = startOverlay(s)
    else if (!enabled && overlay) {
      overlay.stop()
      overlay = null
    } else overlay?.update(s)
  }
  void sync()
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.settings) void sync()
  })

  chrome.runtime.onMessage.addListener((msg: unknown, _sender, respond) => {
    if (!isMsg(msg)) return
    switch (msg.type) {
      case 'scan':
        respond(scan(document, msg.minSize))
        return
      case 'reveal': {
        // Scribd class 1: show the official control; the user clicks it.
        const el = document.querySelector<HTMLElement>(SCRIBD_DOWNLOAD_SELECTOR)
        el?.scrollIntoView({ block: 'center' })
        el?.focus()
        respond(!!el)
        return
      }
      case 'downloadFocused': {
        if (overlay?.download()) return respond(true)
        const t = document.activeElement && focusTarget(document.activeElement, 1, location.href)
        if (t) void requestDownload(t.url)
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
