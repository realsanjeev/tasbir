# Resource Saver — functionality hardening plan

**Scope:** app behavior only. Store listing, privacy policy, screenshots and dashboard paperwork are a separate track.
**Baseline:** 2026-12-11 — `typecheck`, `lint`, 96 unit tests and 11 e2e tests pass.

## How we work

- One phase at a time; one commit (or small PR) per phase.
- Every phase ends with: regression tests, `npm run typecheck`, `npm run lint`, `npm test`, relevant e2e, and a short manual check.
- A phase is done only when its **exit criteria** are met. Do not start the next phase with a red suite.
- Keep phases independently shippable where possible; if we need to publish early, the last completed phase is the release point.
- Anything marked **(decision)** needs a product call before implementation; defaults are proposed below.

## Phase map

| Phase | Outcome | Priority | Effort | Depends on |
|---|---|---|---|---|
| 0 | Clean baseline, branch, plan committed | P0 | 0.5 day | — |
| 1 | Correct image/doc selection (lazy, links, PDFs) | P0 | 1–1.5 days | 0 |
| 2 | Scan coverage: iframes + extra image sources | P1 | 1.5–2 days | 1 |
| 3 | ZIP hardening: caps, progress, cancel, no duplicates | P0 | 1.5–2 days | 0 |
| 4 | Download lifecycle: cancel, erase, retry-all, errors | P1 | 1–1.5 days | 3 |
| 5 | Popup scale + search/sort/copy/open | P1 | 1.5–2 days | 1 |
| 6 | Context menu, badge, notifications, onboarding | P1 | 1.5 days | 3, 4 |
| 7 | Settings polish, Windows filenames, i18n (optional) | P2 | 1–1.5 days | 4 |
| 8 | RC validation and release candidate | P0 | 1 day | all |

Estimates assume manual review of each change. Phases 1/2 and 3/4 can overlap if needed, but keep one phase's changes reviewable at a time.

---

## Phase 0 — Baseline and guardrails

**Goal:** make the current working tree the reproducible starting point.

- [ ] Review `git status` (15 modified + 4 untracked files) and commit as one or two logical commits.
- [ ] Create branch `feat/functionality-hardening` (recommended) or confirm work on `main`.
- [ ] Run and record: `npm run typecheck`, `npm run lint`, `npm test`, `npm run e2e`, `npm run zip`.
- [ ] Confirm `dist/manifest.json` version and zip contents are what we expect.
- [ ] Tag baseline: `v0.1.0-baseline`.
- [ ] Commit this plan.
- [ ] **(decision)** Release version: recommend `1.0.0` at Phase 8.

**Exit:** clean tree, baseline tag, all four checks green, plan committed.

---

## Phase 1 — Detection correctness

**Goal:** stop saving the wrong asset and catch the common document patterns.

### 1a. Image candidate ranking
- [ ] Refactor `imageMatches` / `bestImageMatch` (`src/content/detect.ts`) to build candidates from: linked full-size, hi-res attributes, lazy `src`/`srcset`, `srcset`/`picture`, `src`.
- [ ] Rank candidates with `compareImageQuality` instead of array order, so a real low-res `src` cannot beat a high-res `data-src`.
- [ ] Stop blindly preferring `<a href>`: only prefer the link when its variant key matches, or when it ranks higher as a same-key upgrade.
- [ ] Decide what `imageCandidatesFromRoots` does when the link is a different asset: recommend keeping both (they are genuinely two resources) and deduping only same-key variants.
- [ ] Keep `bestPageImageUrl` semantics: upgrade only within the same variant key.

### 1b. Document detection
- [ ] Accept `<a type="application/pdf">` and common Office MIME types.
- [ ] Read `<meta name="citation_pdf_url">`.
- [ ] Read `<link rel="alternate" type="application/pdf">`.
- [ ] Use `type` on `embed`/`object` (already partly done) and `iframe`.
- [ ] Decide whether to probe extensionless download links with HEAD (recommend: only for links with `download` or a known document `type`, to avoid request storms).

### 1c. Tests
- [ ] Real low-res `src` + `data-src` high-res → high-res wins.
- [ ] Real low-res `src` + `data-srcset` high-res → high-res wins.
- [ ] Linked thumbnail pointing at a different image → both resources preserved / correct one chosen.
- [ ] Linked thumbnail pointing at its own full-size → full-size wins (existing behavior).
- [ ] `a[type=application/pdf]`, `citation_pdf_url`, `link rel=alternate`.
- [ ] Existing `images.html` / `documents.html` expectations still pass intentionally.

### 1d. Manual checks
- [ ] Wikipedia article (images + PDF links).
- [ ] Unsplash / a gallery with lazy thumbnails.
- [ ] A WordPress post with `-300x200` variants.
- [ ] An arXiv abstract page (`citation_pdf_url`).

**Exit:** the three reproduced probe cases return the expected URL; all tests green; no unintended changes to existing fixture expectations.

---

## Phase 2 — Scan coverage

**Goal:** find resources that are in frames or exposed through less common markup, without hurting scan time.

### 2a. Frames
- [ ] Add `"all_frames": true` to `content_scripts` in `public/manifest.json`.
- [ ] Expose the scan entry point on the content script's isolated-world global.
- [ ] In the popup, aggregate results with `chrome.scripting.executeScript({ target: { tabId, allFrames: true }, ... })`; merge resources, dedupe, cap at `MAX_RESOURCES`, keep top-frame page info.
- [ ] Verify overlay placement/hit-testing inside frames; `pageUrl` uses the frame URL; `jobUpdate` reaches the right frame.
- [ ] (decision) Keep `all_frames` given the `<all_urls>` review cost; functionality choice, not store paperwork.

### 2b. Additional sources
- [ ] `meta[name="twitter:image"]`.
- [ ] `<link rel="preload" as="image">`.
- [ ] `<input type="image">`.
- [ ] SVG `<image href>` / `xlink:href`.
- [ ] Non-GIF `<video poster>` as an image candidate.
- [ ] `::before` / `::after` background images (guard cost; possibly opt-in).
- [ ] CSS `image-set()` (pick best URL).
- [ ] `<body>` / `<html>` background image (decide).
- [ ] More lazy attributes: `data-lazy`, `data-echo`, `data-bg`, `data-background-image`.
- [ ] Lazy background attributes.

### 2c. Lazy-loading reality
- [ ] (decision) Add an opt-in "scan whole page" that scrolls/pokes the page before scanning, or leave as a documented limit.

### 2d. Tests and performance
- [ ] E2E fixture with a same-origin iframe containing images/PDF.
- [ ] Unit tests for each new source.
- [ ] Scan-time smoke test on a large fixture; keep under an agreed budget (e.g., <300 ms typical, <1 s worst case).

**Exit:** iframe gallery and paper page scan completely; all new sources have tests; scan performance acceptable.

---

## Phase 3 — ZIP hardening

**Goal:** bulk downloads never corrupt, hang, or OOM.

- [ ] Add limits: `MAX_ZIP_FILES` (recommend 500) and `MAX_ZIP_BYTES` (recommend 1 GiB). Keep under the 4 GB ZIP32 boundary.
- [ ] Check `Content-Length` before `arrayBuffer()`; track bytes for chunked responses; abort with `too-large`.
- [ ] Add a belt-and-braces guard in `buildZip` for offsets/entry counts (no silent corruption).
- [ ] Raise the per-file timeout from 30 s to something realistic (recommend 5 min) or remove it and rely on cancel.
- [ ] Progress: offscreen sends `zipProgress` (done/total/bytes); worker stores it on the job; popup shows a real progress bar.
- [ ] Cancel: `cancelZip` message + `AbortController`; aborts fetches and packing; job becomes cancelled; offscreen closes.
- [ ] Filter in-flight items before ZIP: use `bulkActionable`, fall back to individual downloads if 1 or fewer remain.
- [ ] Add error `too-large` with text "Too large for ZIP — download individually"; UI offers the fallback.
- [ ] Tests: injected small cap, cancel, progress, in-flight filter, existing ZIP e2e still passes.

**Exit:** 100-image ZIP works; a deliberately small cap aborts cleanly; cancel works; no duplicate downloads; no >4 GB path.

---

## Phase 4 — Download lifecycle

**Goal:** users can stop, recover, and understand downloads.

- [ ] Add `chrome.downloads.onErased`: remove the job, mark cancelled, release blob, pump.
- [ ] Add cancel: per-job and cancel-all. Queued jobs are removed from session; downloading jobs use `chrome.downloads.cancel`; ZIP uses `cancelZip`.
- [ ] Add retry-all failed in History (one batched `download` message).
- [ ] (decision) Add pause/resume for direct downloads (`chrome.downloads.pause/resume`).
- [ ] Fix `start()` error mapping: stop reporting every rejection as `unsupported-url`.
- [ ] Add `rate-limited` (429) to the error taxonomy; decide no-Content-Type handling.
- [ ] (decision) Persist the queue across browser restart (currently `storage.session` is lost).
- [ ] Tests: erase, cancel queued/downloading/ZIP, retry-all, error mapping.

**Exit:** cancel and erase behave correctly in all three states; retry-all works; errors are accurate.

---

## Phase 5 — Popup scale and UX

**Goal:** large pages stay usable and resources are actionable.

- [ ] Render incrementally: pagination/"Load more" or windowing; add `content-visibility` as a quick win.
- [ ] Thumbnail attributes: `loading="lazy"`, `decoding="async"`.
- [ ] Add image search (Documents already has it).
- [ ] Add sort: name, type, size, dimensions; keep unknown sizes last.
- [ ] History: search/filter, "Failed only", retry-all.
- [ ] Row actions: copy URL, open image in new tab, preview (modal or open).
- [ ] Data-URL budget in scan; show a notice if some inline images were skipped.
- [ ] Keyboard/focus/ARIA for the new controls; live-region counts.
- [ ] Tests: 2000-resource render, search/sort, copy/open (mocked), data-URL cap.

**Exit:** a 2000-image page opens and filters smoothly; search/sort/copy/open work; no layout regressions.

---

## Phase 6 — Entry points and feedback

**Goal:** users can trigger the app naturally and know when work finishes.

- [ ] Context menus: image → download; link → download when image/doc; page → open Resource Saver. Create on install/startup, remove stale items.
- [ ] Badge: active job count; update on every queue transition; clear at zero.
- [ ] Notifications: batch complete/fail when the popup is closed; setting toggle; `notifications` permission.
- [ ] `_execute_action` command with a suggested key to open the popup.
- [ ] First-run welcome page: explain the all-sites permission, hover button, shortcut, settings; open only on install.
- [ ] Tests: context-menu handler, badge logic, manifest/e2e, welcome build.

**Exit:** right-click works for image/link/page; badge and notification appear; shortcut opens the popup; welcome page is built and only opens on install.

---

## Phase 7 — Settings, filenames, i18n (optional)

**Goal:** make the edges reliable.

- [ ] Settings: concurrency (1–6, default 3), notifications toggle, reset settings, clear site list.
- [ ] Save folder/min-size on change with debounce (no lost edit when the popup closes).
- [ ] Windows-safe filenames: reserved names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`…), trailing dots/spaces, path length.
- [ ] Surface storage quota/sync failures.
- [ ] (decision) i18n: add `_locales` (English only vs English + Nepali) and `default_locale`; migrate strings.
- [ ] README / CHANGELOG updates for everything shipped.
- [ ] Tests: concurrency, reset, debounced saves, filename sanitizer.

**Exit:** settings never lose edits; filenames extract safely on Windows; i18n decision implemented; docs updated.

---

## Phase 8 — Release candidate

**Goal:** prove the app, then freeze it.

- [ ] Full suite on branded Chrome stable (not just Playwright Chromium) plus the e2e suite.
- [ ] Manual matrix: fresh install; upgrade from 0.1.0; browser restart mid-queue; cancel direct/ZIP; 500-file ZIP; 2000-image page; iframe page; `chrome://` and Web Store pages; file:// if enabled.
- [ ] Windows/macOS folder-path checks if available.
- [ ] Performance/memory: popup open time, scan time, ZIP memory under the cap.
- [ ] Accessibility smoke: keyboard-only popup, overlay focus mode, screen-reader announcements.
- [ ] Bump version to `1.0.0` in one place; build; inspect zip (manifest at root, no sourcemaps); tag `v1.0.0`.
- [ ] Release notes / CHANGELOG.
- [ ] Hand off store packaging as a separate track.

**Exit:** RC checklist signed off; reproducible artifact; tag created.

---

## Decisions needed (defaults proposed)

1. **Branch:** `feat/functionality-hardening` (recommended) vs `main`.
2. **ZIP cap:** 500 files / 1 GiB, abort with "download individually" (recommended).
3. **Context menu scope:** image + link + page open (recommended).
4. **Notifications:** add `notifications` permission with a setting (recommended) vs badge only.
5. **i18n:** English only for 1.0 (recommended) vs English + Nepali.
6. **Looping MP4s:** keep under "Images" (current) vs separate "Media" tab or drop.
7. **Queue persistence:** browser-restart resume (recommended if time) vs session-only.
8. **Pause/resume:** in scope (recommended) vs cancel only.
9. **Auto-scroll lazy scan:** opt-in (recommended) vs never.
10. **Preview modal:** open-in-new-tab only (recommended) vs full modal.

## Progress log

| Date | Phase | Status | Notes |
|---|---|---|---|
| 2026-12-11 | Plan | Draft | Awaiting Phase 0 start |
