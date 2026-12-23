# Tasbir – Image & Document Downloader

A free, open-source Manifest V3 browser extension for **Chrome** (and Chromium browsers like Brave, Edge, Opera, Vivaldi) and **Firefox** that finds and downloads images and publicly linked documents from the webpage you're viewing — individually, from a hover button, via keyboard shortcut, or bundled into a single `.zip` file.

[Website](https://realsanjeev.github.io/tasbir/) · [Privacy Policy](https://realsanjeev.github.io/tasbir/privacy.html) · [Report an Issue](https://github.com/realsanjeev/tasbir/issues)

## Features

- **Toolbar popup scanner:** Lists images and publicly linked documents on the current page (including iframes and CSS backgrounds) with previews, format, dimensions, and file size. Switch between grid and list views, search, sort, hide small icons (`<200px`), copy links, or open files in a new tab.
- **Full-resolution detection:** Automatically deduplicates resized thumbnails and selects the highest-resolution version linked on the page, including original-size Google and Facebook images.
- **One-click hover button:** Hover any image (default `≥100×100px`) and click the corner download button. Customize its corner and minimum size in Settings, or turn it off per site from the Images tab.
- **Keyboard shortcut & right-click menu:** Focus an image (or a link containing one) and press `Alt+Shift+D` to save it (customizable in your browser's extension shortcut settings), or right-click any image or document link.
- **Documents & bulk ZIP downloads:** Find embedded and linked PDFs, spreadsheets, slides, and other documents, then save selected items or everything on the page as one `.zip` archive (up to 500 files / 1 GiB).
- **Multi-photo posts:** Save full-size photos from multi-photo Instagram and Facebook posts you view.
- **Download history & settings:** Keeps the last 200 downloads with search, "Failed only" filtering, open-in-folder, cancel, and one-click retry. Configure simultaneous downloads (1–6), ZIP bundling, completion notifications, and an optional Downloads subfolder.

## Install (from source)

```bash
npm install
npm run build        # outputs dist/ (Chrome) and dist-firefox/ (Firefox)
```

- **Chrome / Brave / Edge / Opera / Vivaldi (Chrome 123+):** Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `dist/`.
- **Firefox (153+):** Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on…**, and select `dist-firefox/manifest.json`.

## Privacy & Permissions

Tasbir runs **100% locally** in your browser. There are no backend servers, no analytics, no tracking, and no remote code. See the full [Privacy Policy](https://realsanjeev.github.io/tasbir/privacy.html).

| Permission | Why it's needed |
| :--- | :--- |
| `activeTab` | Scan the current tab when you open the popup or press the shortcut |
| `scripting` | Inject the scanner into tabs and frames opened before install |
| `downloads` | Save files and ZIP archives, name them, track progress/errors, and cancel/retry |
| `storage` | Store settings (sync), active queue (session), and history + per-site off list (local) |
| `offscreen` | Pack bulk ZIP downloads locally in Chrome |
| `contextMenus` | Right-click download options for images, links, and pages |
| `notifications` | Optional batch-completion summary when the popup is closed |
| Host access (`<all_urls>`) | Show the hover button on pages/iframes and fetch page images locally when packing a ZIP |

### Restriction Policy

Tasbir downloads only files that a webpage publicly links or embeds. For Google Drive folders and Dropbox share links, it uses the service's own download links so owner restrictions still apply. It does not bypass logins, paywalls, DRM, expiring links, or other access controls.

## Development

| Command | Description |
| :--- | :--- |
| `npm run build` | Build Chrome (`dist/`) and Firefox (`dist-firefox/`) bundles |
| `npm run typecheck` | Run strict TypeScript typechecking |
| `npm run lint` | Run oxlint across `src`, `tests`, `e2e`, and `scripts` |
| `npm test` | Run Vitest unit tests |
| `npm run e2e` | Run Playwright E2E suite (`npx playwright install chromium` on first run) |
| `npm run e2e:firefox` | Run Firefox smoke test |
| `npm run zip` | Build store upload ZIPs into `build/` |

For internal design notes, message protocols, browser fallbacks, and known edge-case limits, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Support & License

Tasbir is free and released under the [MIT License](LICENSE). If you find it useful, you can [support development on Patreon](https://www.patreon.com/c/realsanjeev).
