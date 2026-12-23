# Tasbir – Image & Document Downloader

A Manifest V3 extension for Chrome, other Chromium browsers and Firefox that finds the images and public documents on the page you're viewing and downloads them — from the popup, from a hover button, or from the right-click menu.

## Install (unpacked)

```bash
npm install
npm run build        # → dist/ (Chrome) and dist-firefox/ (Firefox)
```

Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick `dist/`. Requires Chrome 123 or newer, or another browser built on it (Brave, Edge, Opera, Vivaldi, …).

**Firefox 153 or newer** uses `dist-firefox/`: open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…** and pick `dist-firefox/manifest.json`. It is removed when Firefox closes; a permanent install needs a build signed by [addons.mozilla.org](https://addons.mozilla.org/developers/).

## Use

- **Popup** (toolbar icon): the **Images** and **Documents** tabs list what was detected, with a preview, type, dimensions, size (when the server allows it) and filename. Images are shown as a grid (click a picture to select it; hover for copy, open and download) or a list, documents as a list. Search and sort by name, type, size or dimensions; copy a link or open a resource in a new tab. Download one item, a selection, or everything, optionally as one `.zip`. **History** keeps the last 200 downloads with text and “Failed only” filters, cancel/retry controls, and retry-all-failed.
- **In-page image button**: on for every site, including iframes. Hover an image (default ≥100×100 rendered px) and click the button in its corner (configurable). Turn it off for one site from the Images tab, or everywhere in Settings.
- **Right-click**: download the image under the pointer, download a linked image/document, or open the popup.
- **Keyboard**: focus an image or a link containing one and press **Alt+Shift+D**. Change it, or set a shortcut for opening the popup (none by default), at `chrome://extensions/shortcuts` (Firefox: `about:addons` → gear icon → **Manage Extension Shortcuts**).
- **Notifications**: one summary after a batch finishes (“X of Y saved, Z failed”), skipped while the popup is open. Disable it in Settings.

The first install opens a short welcome page explaining the site access and the three save methods.

## Settings

Open them with the gear icon at the top of the popup.

Hover button on/off, minimum image size, button corner, simultaneous downloads (1–6), ZIP bundling, completion notifications, original-size Google and Facebook images (on by default), and an optional Downloads subfolder. Settings sync across Chrome profiles; per-site off entries and history stay local. Reset settings or clear the per-site off list from the same panel.

## Scripts

| Command | What it does |
|---|---|
| `npm run build` | Two Vite builds: popup + welcome + offscreen + service worker (ES modules), then the content script (one IIFE); then `scripts/split.ts` writes `dist/` for Chrome and `dist-firefox/` for Firefox |
| `npm run typecheck` | `tsc` (strict, `noUncheckedIndexedAccess`) |
| `npm run lint` | oxlint, warnings fail |
| `npm test` | Vitest + jsdom unit tests (`tests/`) |
| `npm run e2e` | E2E build + Playwright against the local fixture server (`e2e/`). First run: `npx playwright install chromium` |
| `npm run e2e:firefox` | Build + smoke test in an installed Firefox (set `FIREFOX` to use another binary) |
| `npm run zip` | Build, then pack one zip per store: `build/tasbir-chrome-<version>.zip` and `build/tasbir-firefox-<version>.zip` |

## Architecture

```
src/shared/      types.ts (data model, message protocol, settings, error texts), url.ts (URL/filename/MIME/policy helpers), variants.ts (image variant canonicalization and quality ranking), zip.ts (zero-dependency STORE ZIP archive builder)
src/content/     index.ts (entry), detect.ts (detector pipeline), posts.ts (photos of a multi-photo Instagram or Facebook post), overlay.ts (in-page button)
src/background/  sw.ts (download queue, ZIP orchestration, filenames, MIME check, history, shortcuts, context menus, badge, notifications)
src/offscreen/   offscreen.ts (fetches and packs bulk ZIPs with byte/count caps, progress and cancel)
src/popup/       App.tsx, HistoryPanel.tsx, ResourceRow.tsx, SettingsPanel.tsx, JobStatus.tsx, scan.ts (frame merge), format.ts, hooks.ts, main.tsx, popup.css
src/welcome/     first-run page styles/script; welcome.html at the root
```

- **Content script** (`content.js`): declared for all sites and all frames, and re-injected on demand into tabs opened before install. Each frame exposes a scan function; the popup merges the frame results. Detectors cover `<img>`, `srcset`/`<picture>`, lazy attributes (`data-src`, `data-srcset`, `data-lazy`, `data-echo`, …), linked full-size images, CSS backgrounds plus `::before`/`::after` and `image-set()`, lazy background attributes, `og:image`/`twitter:image`/preload links, image inputs, SVG `<image>`, video posters, PDFs in `embed`/`object`/`iframe`, document links by extension/type/`download`, and viewer wrappers (pdf.js `?file=`, Google/Office viewers). Images are deduped across resized/re-encoded variants, keeping the highest-quality URL; documents are deduped by normalized URL. Inline `data:` payloads are capped at 8 MiB per merged scan.
- **Multi-photo posts** (`content/posts.ts`): Instagram keeps only 2–3 slides of a post in the page, and Facebook shows five tiles and “+N”. On those two sites the content script remembers each photo as it loads, including in Facebook's photo viewer, and keeps the largest version of each Facebook photo. An Instagram post opened directly embeds its full photo list, which is used when present. No extra requests are made to either site until you download. “Download post” on Facebook then reads each photo's own page, as the signed-in user, for the full, uncropped photo and the id of the next one, so photos behind “+N” are included; photos whose page can't be read are downloaded as the page shows them. This is skipped when original-size images are off in Settings.
- **Service worker**: one download pipeline shared by the popup, hover button and context menus. The queue (3 at a time by default, configurable 1–6) lives in `storage.session`; history (capped at 200) in `storage.local`. Filenames come from Content-Disposition, then the URL, then the page title, with a MIME-derived extension, Windows-safe names, and a path-length budget. Completion checks the MIME type and deletes HTML login/error pages saved under an image name. Errors map to: `network`, `timeout`, `forbidden`, `expired` (403/404 on signed URLs), `not-found`, `server`, `rate-limited`, `wrong-type`, `unsupported-url`, `too-large`, `disk`, `cancelled`, `unknown`.
- **ZIPs**: capped at 500 files / 1 GiB, fetched with a per-file 5-minute timeout and serialized body reads under the byte budget, with progress and cancel. ZIP32 overflow is guarded. A ZIP that exceeds a cap fails with “Too large for ZIP — download individually”.
- **Firefox**: the code is the same in both builds; only the manifest differs. `public/manifest.json` holds both browsers' settings, and `scripts/split.ts` gives each folder only its own. Where Firefox lacks a Chrome API, `sw.ts` checks for it: without `offscreen`, the background page hosts `offscreen.html` in a frame; without `downloads.onDeterminingFilename`, it reads the response headers first to name the file (one extra request per file); `data:` images are downloaded as blobs.
- **Message protocol** (`shared/types.ts → Msg`): `downloadFocused`, `getShortcut`, `sitesChanged`, `clearHistory`, `download`, `downloadZip`, `cancel`, `cancelAll`, `jobUpdate`. Every receiver validates messages with `isMsg()`, and the worker re-checks policy on every request. Popup state comes from `chrome.storage.onChanged`.
- **In-page button**: a single `<tasbir-overlay>` host with a **closed** shadow root and inline `!important` styles, so page CSS can't hide or restyle it. Only the button takes pointer events. Hit-testing uses `elementsFromPoint` and pierces open shadow roots; page DOM is never modified. Positioning is event-driven (`scroll`, `resize`, `ResizeObserver`, `MutationObserver`, plus a 250 ms fallback check), with `rAF` only while the target moves. SPA navigations reset it. Cross-origin images are downloaded by URL via `chrome.downloads`, never through a canvas.

## Permissions

| Permission | Why |
|---|---|
| `activeTab` | Scan the current tab when you open the popup or press the shortcut |
| `scripting` | Inject the scanner into tabs/frames that were open before install |
| `downloads` | Download files, name them, track progress/errors, cancel them, delete wrong-type files |
| `storage` | Settings (sync), queue (session), history and per-site off list (local) |
| `offscreen` | Pack bulk ZIP `Blob` URLs that stay valid while Chrome's Save As dialog opens |
| `contextMenus` | Right-click image/link/page items |
| `notifications` | One batch-completion summary (can be turned off in Settings) |
| Host permission & content script on `<all_urls>` | The hover button runs on every page before you click, including iframes; bulk ZIP packing fetches cross-origin images without CORS blocks. Chrome shows “Read and change all your data on all websites” at install. Nothing is sent to any third-party server |

There are no `tabs`, `cookies` or `webRequest` permissions, and no remote code. UI text is English-only for now; the code is structured so `_locales` can be added later.

## Restriction policy

Tasbir downloads only what the page publicly links or embeds, at the URLs the page itself declares. For files listed in a Google Drive folder and Dropbox share links it uses the service's own download link, so an owner's download restrictions still apply. For a Facebook post it opens the photo pages the post links to, so it only gets what your account can see. It does not bypass logins, paywalls, DRM, expiring links or other access controls.

## Support

Tasbir is free. If it's useful to you, you can [support it on Patreon](https://www.patreon.com/c/realsanjeev).

## Known limits

- Google Drive folders: only files already loaded in the list (scroll, then press the **Rescan** icon), with an image or document extension in their name. Google Docs/Sheets/Slides and subfolder contents are not included. OneDrive, Box and Mega folders are not supported.
- `blob:` URLs (in-page generated media and blob-backed PDF viewers), `<canvas>`, inline `<svg>`, closed shadow roots, and HLS/DASH streams can't be downloaded directly and are skipped.
- Hotlink-protected files are fetched through the open page when the server refuses the extension. That needs a tab of that site to still be open, is limited to 40 MB per file, and fails with “Access denied (403)” if the server allows neither cross-origin reads nor framing.
- File size before download needs the server to allow CORS; the popup probes only the first 40 resources.
- HTTP 410 shows as “Server error”: Chrome reports it the same as other server failures.
- A wrong-type response is fully downloaded before it's deleted.
- The queue lives in `storage.session`; queued (not yet started) items are lost on a full browser restart.
- Pause/resume is not implemented; cancel and retry-all are.
- The link context menu only downloads recognizable image/document URLs; other links are no-ops.
- A ZIP over 500 files / 1 GiB fails as “too large”; download those individually.
- The in-page button also appears inside third-party iframes, which is useful for embedded galleries but may show on some embeds.
