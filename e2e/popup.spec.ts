import { readFileSync } from 'node:fs'
import { SITE, downloads, expect, openPopup, test, waitForDownload } from './fixtures'

/** Read filenames from the Central Directory of a downloaded ZIP file on disk. */
function zipFileNames(filePath: string): string[] {
  const buf = readFileSync(filePath)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const eocd = buf.byteLength - 22
  if (view.getUint32(eocd, true) !== 0x06054b50) throw new Error('Not a valid ZIP archive')
  const count = view.getUint16(eocd + 10, true)
  let off = view.getUint32(eocd + 16, true)
  const names: string[] = []
  const dec = new TextDecoder()
  for (let i = 0; i < count; i++) {
    const nameLen = view.getUint16(off + 28, true)
    names.push(dec.decode(buf.subarray(off + 46, off + 46 + nameLen)))
    off += 46 + nameLen
  }
  return names
}

test('welcome page explains the extension', async ({ context, sw }) => {
  const id = new URL(sw.url()).host
  const page = await context.newPage()
  await page.goto(`chrome-extension://${id}/welcome.html`)
  await expect(page.getByRole('heading', { name: 'Tasbir is ready' })).toBeVisible()
  await expect(page.getByText(/Nothing is sent to a server/i)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Got it' })).toBeVisible()
})

test('popup scans images and documents inside iframes', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/frames.html`)
  const popup = await openPopup(context, sw, `${SITE}/frames.html`)
  await expect(popup.getByRole('tab', { name: 'Images (2)' })).toBeVisible()
  await expect(popup.getByRole('tab', { name: 'Documents (1)' })).toBeVisible()
  await expect(popup.getByText('in-frame.png')).toBeVisible()
  await popup.getByRole('tab', { name: 'Documents (1)' }).click()
  await expect(popup.getByText('report.pdf')).toBeVisible()
})

test('popup bundles bulk images and documents into a single ZIP by default', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/gallery.html`)
  const popup = await openPopup(context, sw, `${SITE}/gallery.html`)
  await expect(popup.getByRole('tab', { name: 'Images (5)' })).toBeVisible()
  await expect(popup.getByRole('tab', { name: 'Documents (2)' })).toBeVisible()

  await popup.getByRole('button', { name: 'Download all as ZIP (5)' }).click()
  const imgZip = await waitForDownload(sw, (d) => d.filename.endsWith('E2E Gallery.zip'))
  expect(zipFileNames(imgZip.filename).sort()).toEqual(['background.png', 'icon.png', 'lazy.png', 'linked.png', 'plain.png'])

  await popup.getByRole('tab', { name: 'Documents (2)' }).click()
  await popup.getByRole('button', { name: 'Download all as ZIP (2)' }).click()
  const docZip = await waitForDownload(sw, (d) => d.id !== imgZip.id && d.filename.endsWith('.zip'))
  expect(zipFileNames(docZip.filename).sort()).toEqual(['Quarterly Export.pdf', 'report.pdf'])
})

test('reports ZIP packing progress from the offscreen document', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/slow.html`)
  const popup = await openPopup(context, sw, `${SITE}/slow.html`)
  await expect(popup.getByRole('tab', { name: 'Images (6)' })).toBeVisible()
  await popup.getByRole('button', { name: 'Download all as ZIP (6)' }).click()
  await expect.poll(async () => sw.evaluate(async () => {
    type StoredJob = { url?: string; filename?: string; zipProgress?: { done: number } }
    const { jobs = [] } = (await chrome.storage.session.get('jobs')) as { jobs?: StoredJob[] }
    const { history = [] } = (await chrome.storage.local.get('history')) as { history?: StoredJob[] }
    const zip = [...jobs, ...history].find((j) => j.url?.startsWith('zip:') || j.filename?.endsWith('.zip'))
    return zip?.zipProgress?.done ?? 0
  })).toBeGreaterThan(0)
})

test('popup shows clear errors for 403, 404, 410, expired and wrong-type responses (individual mode)', async ({ context, sw }) => {
  await sw.evaluate(async () => {
    await chrome.storage.sync.set({ settings: { zipBulk: false } })
  })
  const page = await context.newPage()
  await page.goto(`${SITE}/errors.html`)
  const popup = await openPopup(context, sw, `${SITE}/errors.html`)
  await popup.getByRole('button', { name: 'Download all (6)' }).click()
  const row = (name: string) => popup.getByRole('listitem').filter({ hasText: name })
  await expect(row('ok.png')).toContainText('Downloaded')
  await expect(row('403.png')).toContainText('Access denied (403)')
  await expect(row('404.png')).toContainText('File not found or removed')
  await expect(row('410.png')).toContainText(/File not found or removed|Server error/)
  await expect(row('expired.png')).toContainText('Link expired')
  await expect(row('fake.png')).toContainText('Not a valid file of this type')
  // Wrong-type download was cancelled and erased from Chrome's list.
  await expect.poll(async () => (await downloads(sw)).some((d) => d.url.endsWith('/fake.png'))).toBe(false)

  await popup.getByRole('tab', { name: 'History' }).click()
  await expect(popup.getByRole('listitem')).toHaveCount(6)
})

test('a successful retry replaces the failed history entry', async ({ context, sw }) => {
  await sw.evaluate(async (site) => {
    await chrome.storage.local.set({ history: [
      { id: 'old', url: `${site}/img/plain.png`, kind: 'image', filename: 'plain.png', pageUrl: `${site}/gallery.html`, origin: 'popup', state: 'failed', error: 'network', time: Date.now() },
    ] })
  }, SITE)
  const page = await context.newPage()
  await page.goto(`${SITE}/gallery.html`)
  const popup = await openPopup(context, sw, `${SITE}/gallery.html`)
  await popup.getByRole('tab', { name: 'History' }).click()
  await expect(popup.getByRole('listitem')).toContainText('Network error')
  await popup.getByRole('button', { name: 'Retry downloading plain.png' }).click()
  // Wait for the new entry first: until the retry shows up, the old one alone also counts as one row.
  await expect(popup.getByRole('listitem').filter({ hasText: 'Downloaded' })).toHaveCount(1)
  await expect(popup.getByRole('listitem')).toHaveCount(1)
})

test('downloads hotlink-protected images through the page, one by one and as a ZIP', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/hotlink.html`)
  const popup = await openPopup(context, sw, `${SITE}/hotlink.html`)
  await expect(popup.getByRole('tab', { name: 'Images (2)' })).toBeVisible()
  // The popup's own preview request is refused too; the readable one comes back through the page.
  await expect(popup.locator('img.thumb[src^="data:image/png"]')).toHaveCount(1)

  for (const name of ['cors.png', 'framed.png']) {
    await popup.getByRole('button', { name: `Download ${name}` }).click()
    const saved = await waitForDownload(sw, (d) => d.filename.endsWith(name))
    expect(readFileSync(saved.filename).subarray(1, 4).toString()).toBe('PNG')
    await expect(popup.getByRole('listitem').filter({ hasText: name })).toContainText('Downloaded')
  }
  await popup.getByRole('button', { name: 'Download all as ZIP (2)' }).click()
  const zip = await waitForDownload(sw, (d) => d.filename.endsWith('.zip'))
  expect(zipFileNames(zip.filename).sort()).toEqual(['cors.png', 'framed.png'])
  await expect(page.locator('iframe')).toHaveCount(0)
})
