import { test as base, chromium, type BrowserContext, type Page, type Worker } from '@playwright/test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export const SITE = 'http://localhost:4173'
const DIST = resolve('dist')

type Fixtures = { context: BrowserContext; sw: Worker; downloadsDir: string }

export const test = base.extend<Fixtures>({
  downloadsDir: async ({}, use) => use(mkdtempSync(join(tmpdir(), 'rs-downloads-'))), // oxlint-disable-line no-empty-pattern
  context: async ({ downloadsDir }, use) => {
    const profile = mkdtempSync(join(tmpdir(), 'rs-profile-'))
    // Keep downloads out of the real ~/Downloads.
    mkdirSync(join(profile, 'Default'), { recursive: true })
    writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloadsDir, prompt_for_download: false } }))
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium',
      args: [`--disable-extensions-except=${DIST}`, `--load-extension=${DIST}`],
    })
    // Playwright intercepts downloads (GUID names, no onDeterminingFilename); hand them back to Chrome.
    const page = context.pages()[0] ?? (await context.newPage())
    const cdp = await context.newCDPSession(page)
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'default' })
    await use(context)
    await context.close()
  },
  sw: async ({ context }, use) => {
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'))
    await use(sw)
  },
})
export const expect = test.expect

export type DL = { id: number; url: string; filename: string; state: string; error?: string; mime: string }

/** Downloads as chrome.downloads sees them (extension-initiated downloads aren't Playwright page downloads). */
export async function downloads(sw: Worker): Promise<DL[]> {
  return sw.evaluate(async () =>
    (await chrome.downloads.search({})).map((d) => ({ id: d.id, url: d.url, filename: d.filename, state: d.state, error: d.error, mime: d.mime })),
  )
}

export async function waitForDownload(sw: Worker, match: (d: DL) => boolean, state = 'complete'): Promise<DL> {
  let found: DL | undefined
  await expect.poll(async () => {
    found = (await downloads(sw)).find((d) => match(d) && d.state === state)
    return !!found
  }, { timeout: 10_000 }).toBe(true)
  return found!
}

/** Where the overlay button should sit for a target (top-right, 8px inset, 32px button) — its centre. */
export async function buttonPoint(page: Page, selector: string) {
  const box = (await page.locator(selector).boundingBox())!
  return { x: box.x + box.width - 8 - 16, y: box.y + 8 + 16 }
}

/** The overlay root is a closed shadow root, so detect our button by hit-testing: our host is what's on top. */
export async function overlayAt(page: Page, p: { x: number; y: number }) {
  return page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName === 'RESOURCE-SAVER-OVERLAY', p)
}

export async function openPopup(context: BrowserContext, sw: Worker, pageUrl: string) {
  const id = new URL(sw.url()).host
  const tabId = await sw.evaluate(async (url) => (await chrome.tabs.query({ url }))[0]?.id, pageUrl)
  const popup = await context.newPage()
  await popup.goto(`chrome-extension://${id}/popup.html?tab=${tabId}`)
  return popup
}
