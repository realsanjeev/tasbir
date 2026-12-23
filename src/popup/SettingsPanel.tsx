import { useEffect, useRef, useState } from 'react'
import type { Position, Settings, Sites } from '../shared/types'
import { openShortcutSettings } from '../shared/shortcuts'
import { sanitizeFolder } from '../shared/url'

const MIN_OVERLAY_SIZE = 32
const MAX_OVERLAY_SIZE = 2000

export type SettingsSave = (patch: Partial<Settings>) => Promise<void>

export function SettingsPanel({ settings, save, sites, setSite, reset, clearSites }: {
  settings: Settings
  save: SettingsSave
  sites: Sites
  setSite: (site: string, on: boolean) => Promise<void>
  reset: () => Promise<void>
  clearSites: () => Promise<void>
}) {
  const [shortcut, setShortcut] = useState<string | null>(null)
  const [minSizeDraft, setMinSizeDraft] = useState(String(settings.minSize))
  const [minSizeError, setMinSizeError] = useState<string | null>(null)
  const [folderDraft, setFolderDraft] = useState(settings.folder)
  const [notice, setNotice] = useState<{ ok: boolean } | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const minSizeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const folderTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const minSizeFocused = useRef(false)
  const folderFocused = useRef(false)

  useEffect(() => {
    void chrome.commands.getAll().then((c) => {
      const cmd = c.find((x) => x.name === 'download-image')
      if (cmd) setShortcut(cmd.shortcut ?? '')
    })
    return () => {
      clearTimeout(savedTimer.current)
      clearTimeout(minSizeTimer.current)
      clearTimeout(folderTimer.current)
    }
  }, [])

  // Don't let a debounced save's storage echo overwrite what the user is currently typing.
  useEffect(() => {
    if (minSizeFocused.current) return
    setMinSizeDraft(String(settings.minSize))
    setMinSizeError(null)
  }, [settings.minSize])

  useEffect(() => {
    if (folderFocused.current) return
    setFolderDraft(settings.folder)
  }, [settings.folder])

  /** Report every write: storage.sync rejects on quota and rate limits. */
  const persist = (write: Promise<void>) => {
    const show = (ok: boolean) => {
      setNotice({ ok })
      clearTimeout(savedTimer.current)
      savedTimer.current = setTimeout(() => setNotice(null), ok ? 1800 : 5000)
    }
    write.then(() => show(true), (e: unknown) => {
      console.warn('Saving settings failed', e)
      show(false)
    })
  }

  /** Validates as you type; saves only on blur/Enter, since storage.sync allows 120 writes a minute. */
  const checkMinSize = (raw: string): number | null => {
    const trimmed = raw.trim()
    const n = Number(trimmed)
    const ok = trimmed !== '' && Number.isInteger(n) && n >= MIN_OVERLAY_SIZE && n <= MAX_OVERLAY_SIZE
    setMinSizeError(ok ? null : `Enter a whole number between ${MIN_OVERLAY_SIZE} and ${MAX_OVERLAY_SIZE}.`)
    return ok ? n : null
  }
  const commitMinSize = (raw: string) => {
    clearTimeout(minSizeTimer.current)
    const n = checkMinSize(raw)
    if (n !== null && n !== settings.minSize) persist(save({ minSize: n }))
  }

  /** Save after a short pause so closing the popup mid-edit doesn't lose the value. */
  const scheduleMinSize = (raw: string) => {
    clearTimeout(minSizeTimer.current)
    const n = checkMinSize(raw)
    if (n === null || n === settings.minSize) return
    minSizeTimer.current = setTimeout(() => persist(save({ minSize: n })), 600)
  }

  const sanitizedFolder = sanitizeFolder(folderDraft)
  const folderChangedBySanitizer = folderDraft.trim() !== '' && sanitizedFolder !== folderDraft.trim()

  const commitFolder = (raw: string) => {
    clearTimeout(folderTimer.current)
    const next = sanitizeFolder(raw)
    setFolderDraft(next)
    if (next !== settings.folder) {
      persist(save({ folder: next }))
    }
  }

  const scheduleFolder = (raw: string) => {
    clearTimeout(folderTimer.current)
    const next = sanitizeFolder(raw)
    if (next === settings.folder) return
    folderTimer.current = setTimeout(() => persist(save({ folder: next })), 600)
  }

  const offSites = Object.keys(sites)

  return (
    <form
      className="settings"
      onSubmit={(e) => {
        e.preventDefault()
        commitMinSize(minSizeDraft)
        commitFolder(folderDraft)
      }}
    >
      <fieldset>
        <legend>Image button</legend>
        <div className="field check">
          <label>
            <input
              type="checkbox"
              checked={settings.overlay}
              onChange={(e) => persist(save({ overlay: e.target.checked }))}
            />
            In-page image download button on hover
          </label>
        </div>
        <div className="field">
          <label>
            Button position
            <select
              disabled={!settings.overlay}
              value={settings.position}
              onChange={(e) => persist(save({ position: e.target.value as Position }))}
            >
              <option value="top-right">Top right</option>
              <option value="top-left">Top left</option>
              <option value="bottom-right">Bottom right</option>
              <option value="bottom-left">Bottom left</option>
            </select>
          </label>
        </div>
        <div className="field">
          <label>
            Minimum image size (px)
            <input
              type="number"
              min={MIN_OVERLAY_SIZE}
              max={MAX_OVERLAY_SIZE}
              disabled={!settings.overlay}
              value={minSizeDraft}
              aria-invalid={minSizeError !== null}
              aria-describedby={minSizeError ? 'min-size-error' : undefined}
              onFocus={() => { minSizeFocused.current = true }}
              onChange={(e) => {
                setMinSizeDraft(e.target.value)
                scheduleMinSize(e.target.value)
              }}
              onBlur={() => {
                minSizeFocused.current = false
                commitMinSize(minSizeDraft)
              }}
            />
          </label>
          {minSizeError && (
            <p id="min-size-error" className="field-error" aria-live="polite">
              <span>{minSizeError}</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => {
                  setMinSizeDraft(String(settings.minSize))
                  setMinSizeError(null)
                }}
              >
                Reset
              </button>
            </p>
          )}
        </div>
        <p className="muted settings-note">
          {shortcut === ''
            ? 'Keyboard: no shortcut is set for downloading a focused image.'
            : `Keyboard: focus an image or its link and press ${shortcut ?? 'Alt+Shift+D'} to download it.`}{' '}
          <button type="button" className="link-btn" onClick={openShortcutSettings}>
            Configure shortcut
          </button>
        </p>
      </fieldset>

      <fieldset>
        <legend>Downloads</legend>
        <div className="field check">
          <label>
            <input
              type="checkbox"
              checked={settings.zipBulk}
              onChange={(e) => persist(save({ zipBulk: e.target.checked }))}
            />
            Bundle multiple downloads into a single ZIP file
          </label>
        </div>
        <div className="field">
          <label>
            Simultaneous downloads
            <select
              value={Math.min(6, Math.max(1, settings.concurrency))}
              onChange={(e) => persist(save({ concurrency: Number(e.target.value) }))}
            >
              {[1, 2, 3, 4, 5, 6].map((n) => (
                <option key={n} value={n}>{n}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="field">
          <label>
            Save into subfolder of Downloads
            <input
              type="text"
              placeholder="(Downloads folder)"
              value={folderDraft}
              aria-describedby={folderChangedBySanitizer ? 'folder-hint' : undefined}
              onFocus={() => { folderFocused.current = true }}
              onChange={(e) => {
                setFolderDraft(e.target.value)
                scheduleFolder(e.target.value)
              }}
              onBlur={() => {
                folderFocused.current = false
                commitFolder(folderDraft)
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  if (!e.nativeEvent.isComposing) commitFolder(folderDraft)
                }
              }}
            />
          </label>
          {folderChangedBySanitizer && (
            <p id="folder-hint" className="field-hint">
              Saves to Downloads/{sanitizedFolder || '(root)'}
            </p>
          )}
        </div>
        <div className="field check">
          <label>
            <input
              type="checkbox"
              checked={settings.googleOriginal}
              onChange={(e) => persist(save({ googleOriginal: e.target.checked }))}
            />
            Save Google (Photos, Drive, Blogger) and Facebook images at original size
          </label>
        </div>
        <div className="field check">
          <label>
            <input
              type="checkbox"
              checked={settings.notify}
              onChange={(e) => persist(save({ notify: e.target.checked }))}
            />
            Notify when a batch finishes
          </label>
        </div>
      </fieldset>

      <fieldset>
        <legend>Sites where the image button is off</legend>
        {offSites.length ? (
          <ul className="sites">
            {offSites.map((o) => (
              <li key={o}>
                <span className="site-origin" title={o}>{o}</span>
                <button
                  type="button"
                  className="ghost"
                  aria-label={`Turn image button back on for ${o}`}
                  onClick={() => persist(setSite(o, true))}
                >
                  Turn back on
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted settings-note">None. Turn it off for a site from the Images tab.</p>
        )}
      </fieldset>

      <div className="field settings-actions">
        {confirmReset ? (
          <>
            <button type="button" className="danger" onClick={() => { setConfirmReset(false); persist(reset()) }}>
              Confirm reset
            </button>
            <button type="button" className="ghost" onClick={() => setConfirmReset(false)}>Cancel</button>
          </>
        ) : (
          <button type="button" className="ghost" onClick={() => setConfirmReset(true)}>Reset settings</button>
        )}
        {offSites.length > 0 && (
          <button type="button" className="ghost" onClick={() => persist(clearSites())}>
            Turn image button on for all sites
          </button>
        )}
      </div>

      <p className="muted settings-note">
        Tasbir is free.{' '}
        <a href="https://www.patreon.com/c/realsanjeev" target="_blank" rel="noreferrer">Support it on Patreon</a>
      </p>

      <div className="settings-status" role="status" aria-live="polite" aria-atomic="true">
        {notice && (
          <p className={notice.ok ? 'field-ok' : 'field-error'}>{notice.ok ? 'Settings saved' : 'Couldn’t save settings'}</p>
        )}
      </div>
    </form>
  )
}
