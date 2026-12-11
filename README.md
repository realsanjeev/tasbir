# Resource Saver

A Chrome / Chromium (Manifest V3) extension that finds the images and public documents on the page you're viewing and downloads them, either from the popup (bulk, documents, history, errors) or with a small download button that appears when you hover an image.

## Install (unpacked)

```bash
npm install
npm run build        # → dist/
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick `dist/`. Requires Chrome 123 or newer.

## Use

- **Popup** (toolbar icon): the **Images** and **Documents** tabs list what was detected, with a preview, type, dimensions, size (when the server allows it) and filename. Download one item directly, or bundle a selection / all items into a single `.zip` archive (so Chrome's "Ask where to save each file before downloading" only prompts once). **History** keeps the last 200 downloads and their errors. **Settings** covers the image button, minimum size, button position, ZIP bundling, and an optional subfolder (by default files go straight into your Downloads folder).
- **In-page image button**: on for every site. Hover an image (default ≥100×100 rendered px) and click the button in its top-right corner (the corner is configurable). Turn it off for one site from the Images tab, or everywhere in Settings.
- **Keyboard**: focus an image or a link containing one and press **Alt+Shift+D** (changeable at `chrome://extensions/shortcuts`). This works on any site, even where the in-page button is turned off.

## Scripts

| Command | What it does |
|---|---|
| `npm run build` | Two Vite builds: popup + service worker (ES modules), then the content script (one IIFE) |
| `npm run typecheck` | `tsc` (strict, `noUncheckedIndexedAccess`) |
| `npm run lint` | oxlint, warnings fail |
| `npm test` | Vitest + jsdom unit tests (`tests/`) |
| `npm run e2e` | E2E build + Playwright against the local fixture server (`e2e/`). First run: `npx playwright install chromium` |
| `npm run zip` | Build and zip `dist/` |

## Architecture

```
src/shared/      types.ts (data model, message protocol, settings, error texts), url.ts (URL/filename/MIME/policy helpers), variants.ts (image variant canonicalization and quality ranking), zip.ts (zero-dependency STORE ZIP archive builder)
src/content/     index.ts (entry), detect.ts (detector pipeline), overlay.ts (in-page button)
src/background/  sw.ts (download queue, ZIP orchestration, filenames, MIME check, history, shortcut)
src/offscreen/   offscreen.ts (offscreen document that fetches and packs bulk ZIP Blobs)
src/popup/       App.tsx, HistoryPanel.tsx, ResourceRow.tsx, SettingsPanel.tsx, JobStatus.tsx, format.ts, hooks.ts, main.tsx, popup.css
```

- **Content script** (`content.js`): declared in the manifest for all sites (`<all_urls>`), and re-injected by the popup or shortcut into tabs opened before install. It runs once per page. `scan()` runs the detectors: `<img>`, `srcset`/`<picture>`, lazy attributes (`data-src`, `data-srcset`, `data-zoom-image`, …), linked full-size images, CSS backgrounds, `og:image`, PDFs in `embed`/`object`/`iframe`, document links by extension or `download` attribute, and viewer wrappers (pdf.js `?file=`, Google/Office viewers). Images are deduped across resized/re-encoded variants of the same asset, keeping only the highest-quality URL (while preserving original query/signature params for downloading); documents are deduped by normalized URL.
- **Service worker**: one download pipeline shared by the popup and the in-page button. The queue (3 at a time) lives in `storage.session` and history (capped at 200) in `storage.local`, so nothing is lost when MV3 suspends the worker. Filenames come from Chrome's Content-Disposition parse, then the URL, then the page title, with an extension added from the MIME type. After a download completes, its MIME type is checked against what was expected; an HTML login or error page saved as "image.jpg" is deleted and reported. Errors map to a fixed set: `network`, `timeout`, `forbidden`, `expired` (403/404 on signed URLs), `not-found`, `server`, `wrong-type`, `unsupported-url`, `disk`, `cancelled`.
- **Message protocol** (`shared/types.ts → Msg`): `scan`, `downloadFocused`, `getShortcut`, `clearHistory`, `download`, `jobUpdate`. Every receiver validates messages with `isMsg()`, and the worker re-checks policy on every request. Popup state comes from `chrome.storage.onChanged`, not from messages.
- **In-page button**: a single `<resource-saver-overlay>` host with a **closed** shadow root and inline `!important` host styles, so page CSS can't hide or restyle it. Only the `<button>` takes pointer events. Hit-testing uses `elementsFromPoint` (piercing open shadow roots), so images under transparent overlays or inside Web Components are found, and page DOM is never modified. Positioning is event-driven (scroll, resize, `ResizeObserver`, `MutationObserver`, plus a 250 ms fallback check while visible), chaining `requestAnimationFrame` only while the target is actively moving. SPA navigations (`navigatesuccess`) reset it. Cross-origin images are downloaded by URL via `chrome.downloads`, never through a canvas.

## Permissions

| Permission | Why |
|---|---|
| `activeTab` | Scan the current tab only when you open the popup or press the shortcut. No standing access to any site |
| `scripting` | Inject the scanner into tabs that were open before install |
| `downloads` | Download files, name them, track progress and errors, delete wrong-type files |
| `storage` | Settings (sync), active queue (session), history and per-site off list (local) |
| `offscreen` | Create a temporary offscreen document to pack bulk ZIP `Blob` URLs that stay valid even if the popup closes when Chrome's Save As dialog opens |
| Host permission & content script on `<all_urls>` | The hover button runs on every page before you click anything, and bulk ZIP packing fetches cross-origin images without CORS blocks. Chrome shows "Read and change all your data on all websites" at install. Nothing is sent to any third-party server |

There are no `tabs`, `cookies` or `webRequest` permissions, and no remote code.

## Restriction policy

Resource Saver downloads only what the page publicly links or embeds, at the URLs the page itself declares. It does not bypass logins, paywalls, DRM, expiring links or other access controls.


## Known limits

- `blob:` URLs (in-page generated media and blob-backed PDF viewers), `<canvas>`, inline `<svg>`, and cross-origin iframes can't be downloaded directly and are skipped.
- Hotlink-protected images may fail with "Access denied (403)", because extension downloads send no page referrer.
- File size before download needs the server to allow CORS; otherwise it appears after the download.
- HTTP 410 shows as "Server error": Chrome reports it the same as other server failures.
- A wrong-type response is fully downloaded before it's deleted.
