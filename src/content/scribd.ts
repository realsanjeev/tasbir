import type { Classification, ScribdClass } from '../shared/types'
import { isScribdFamily } from '../shared/url'

/** Selector for Scribd's own Download control (observed: data-e2e="multi-format-download-button"). */
export const SCRIBD_DOWNLOAD_SELECTOR = '[data-e2e*="download-button"]'

const MESSAGES: Record<ScribdClass, string> = {
  downloadable: 'This document can be downloaded with Scribd’s own Download button. Your plan or trial limits may apply.',
  preview: 'Scribd shows only a preview of this document. The full document is available on Scribd.',
  auth: 'Sign in to Scribd to use its Download button. Scribd requires an account for downloads, and some need a subscription.',
  payment: 'This needs a Scribd subscription. Ebooks and audiobooks can’t be downloaded as files.',
  protected: 'The uploader has disabled downloads. You can read this document on Scribd.',
  page: 'On Scribd, open a document page to see its pages. Resource Saver saves the images a page embeds.',
}

/**
 * Classification only (docs/01-scribd-feasibility.md). Reads public page signals; never fetches.
 * Returns null for non-Scribd pages.
 */
export function classifyScribd(doc: Document, pageUrl: string): Classification | null {
  let u: URL
  try {
    u = new URL(pageUrl)
  } catch {
    return null
  }
  if (!isScribdFamily(u.hostname)) return null

  const meta = (p: string) => doc.querySelector(`meta[property="${p}"]`)?.getAttribute('content') ?? undefined
  const officialUrl = doc.querySelector('link[rel="canonical"]')?.getAttribute('href') || pageUrl
  const title = meta('og:title') || doc.title
  const scripts = [...doc.querySelectorAll('script')].map((s) => s.textContent ?? '').join('\n')
  const flag = /"is_downloadable"\s*:\s*(true|false)/.exec(scripts)?.[1]
  const pages = /"page_count"\s*:\s*(\d+)/.exec(scripts)?.[1]
  const freeFlag = /"isAccessibleForFree"\s*:\s*"?(true|false)/i.exec(scripts)?.[1]?.toLowerCase()
  const text = doc.body?.textContent ?? ''
  const controls = [...doc.querySelectorAll('a, button')].map((e) => e.textContent?.trim().toLowerCase())
  const signedOut = controls.some((t) => t === 'sign in' || t === 'log in')
  const hasDownload = !!doc.querySelector(SCRIBD_DOWNLOAD_SELECTOR)

  const cls: ScribdClass = (() => {
    if (/everand\.com$/i.test(u.hostname) || /^\/(book|audiobook|podcast|read)\//.test(u.pathname)) return 'payment'
    if (!/^\/(document|doc|presentation|embeds)\//.test(u.pathname)) return 'page'
    if (freeFlag === 'false' || /you['’]re reading a (free )?preview/i.test(text)) return 'preview'
    if (flag === 'false' || !hasDownload) return 'protected'
    if (signedOut) return 'auth'
    if (/subscribe to download|start your subscription/i.test(text)) return 'payment'
    return 'downloadable'
  })()

  return { site: 'scribd', cls, title, officialUrl, message: MESSAGES[cls], ...(pages ? { pageCount: Number(pages) } : {}) }
}
