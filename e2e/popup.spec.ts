import { SITE, downloads, expect, openPopup, test, waitForDownload } from './fixtures'

test('popup lists images and documents and bulk-downloads them', async ({ context, sw }) => {
  const page = await context.newPage()
  await page.goto(`${SITE}/gallery.html`)
  const popup = await openPopup(context, sw, `${SITE}/gallery.html`)
  // plain, linked, background, lazy (data-src) and icon: the popup filters by the file's natural size
  // (icon.png is a 128×128 file shown at 24px). Only the in-page button uses rendered size.
  await expect(popup.getByRole('tab', { name: 'Images (5)' })).toBeVisible()
  await expect(popup.getByRole('tab', { name: 'Documents (2)' })).toBeVisible()
  await popup.getByRole('button', { name: 'Download all (5)' }).click()
  for (const name of ['plain', 'linked', 'background', 'lazy', 'icon']) await waitForDownload(sw, (d) => d.url === `${SITE}/img/${name}.png`)
  await expect(popup.getByText('Downloaded')).toHaveCount(5)

  await popup.getByRole('tab', { name: 'Documents (2)' }).click()
  await popup.getByRole('button', { name: 'Download all (2)' }).click()
  const exp = await waitForDownload(sw, (d) => d.url === `${SITE}/files/export`)
  expect(exp.filename).toMatch(/Quarterly Export\.pdf$/) // Content-Disposition wins
  await waitForDownload(sw, (d) => d.url === `${SITE}/files/report.pdf`)
})

test('popup shows clear errors for 403, 404, 410, expired and wrong-type responses', async ({ context, sw }) => {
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
