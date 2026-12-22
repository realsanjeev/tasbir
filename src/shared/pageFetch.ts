import type { DownloadRequest } from './types'

/** Results travel as base64 through extension messaging, which caps a message at 64 MiB. */
const MAX_BYTES = 40 * 1024 * 1024

const originOf = (url = ''): string | null =>
  /^https?:/i.test(url) && URL.canParse(url) ? new URL(url).origin : null

// The three functions below are serialized into the page by executeScript: they can't use anything from this module.

/** Fetch `url` as the page would, or this frame's own address when `frameName` names it. */
async function readInPage(url: string, max: number, frameName: string | null): Promise<string | null> {
  if (frameName !== null && window.name !== frameName) return null
  try {
    const res = await fetch(frameName === null ? url : location.href, { signal: AbortSignal.timeout(60_000) })
    if (!res.ok || /^text\/html/i.test(res.headers.get('content-type') ?? '') || Number(res.headers.get('content-length')) > max) return null
    const blob = await res.blob()
    if (blob.size > max) return null
    return await new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result as string)
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(blob)
    })
  } catch {
    return null
  }
}

function addFrame(url: string, name: string): Promise<void> {
  return new Promise((resolve) => {
    const frame = document.createElement('iframe')
    frame.name = name
    frame.setAttribute('sandbox', 'allow-same-origin') // no scripts, popups or downloads if the server answers with a web page
    frame.style.setProperty('display', 'none', 'important')
    frame.onload = () => resolve()
    setTimeout(resolve, 15_000)
    frame.src = url
    document.documentElement.append(frame)
  })
}

function removeFrame(name: string): void {
  document.querySelector(`iframe[name="${name}"]`)?.remove()
}

/**
 * Read a file the way the open page does, for servers that only answer requests coming from their own site
 * (hotlink protection): extension requests carry no Referer, and Chrome doesn't let extensions set one.
 * Returns a data: URL, or null when no tab of that site is open or the server refuses the page as well.
 */
export async function fetchViaPage(
  item: Pick<DownloadRequest, 'url' | 'kind' | 'pageUrl'>,
  { tabId, preview = false }: { tabId?: number | undefined; preview?: boolean } = {},
): Promise<string | null> {
  const origin = originOf(item.pageUrl)
  if (!origin || !originOf(item.url)) return null
  try {
    // Any tab on the same site will do: cross-origin requests only reveal the origin by default.
    const tab = tabId ?? (await chrome.tabs.query({})).find((t) => originOf(t.url) === origin)?.id
    if (tab === undefined) return null
    const frames = await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, func: () => location.origin })
    const frameId = frames.find((f) => f.result === origin)?.frameId
    if (frameId === undefined) return null
    const inPage = { tabId: tab, frameIds: [frameId] }

    const [direct] = await chrome.scripting.executeScript({ target: inPage, func: readInPage, args: [item.url, MAX_BYTES, null] })
    if (typeof direct?.result === 'string') return direct.result
    if (preview || item.kind !== 'image') return null

    // The server doesn't share the image with the page's scripts (no CORS): open it in a hidden frame and read it from inside.
    const name = `tasbir-${crypto.randomUUID()}`
    try {
      await chrome.scripting.executeScript({ target: inPage, func: addFrame, args: [item.url, name] })
      const read = await chrome.scripting.executeScript({ target: { tabId: tab, allFrames: true }, func: readInPage, args: [item.url, MAX_BYTES, name] })
      return read.map((f) => f.result).find((r) => typeof r === 'string') ?? null
    } finally {
      await chrome.scripting.executeScript({ target: inPage, func: removeFrame, args: [name] }).catch(() => {})
    }
  } catch {
    return null // tab closed or navigated away, or a page extensions can't touch
  }
}
