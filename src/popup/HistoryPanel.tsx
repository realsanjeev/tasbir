import { useEffect, useMemo, useRef, useState } from 'react'
import { ERROR_TEXT, type Job, type Msg } from '../shared/types'
import { hostOf } from './format'
import { showDownload } from './hooks'
import { Icon } from './Icon'
import { JobStatus } from './JobStatus'
import { Thumb } from './ResourceRow'

/** Shared: toLocaleString() with options builds a new formatter for every row. */
const timeFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

const without = (set: Set<string>, keys: string[]) => new Set([...set].filter((k) => !keys.includes(k)))

export function HistoryPanel({
  jobs,
  history,
  progress,
  inFlightUrls,
  onAnnounce,
  onCleared,
}: {
  jobs: Job[]
  history: Job[]
  progress: Record<number, [number, number]>
  inFlightUrls: Set<string>
  onAnnounce: (msg: string) => void
  onCleared: () => void
}) {
  const [confirmClear, setConfirmClear] = useState(false)
  const [retryingUrls, setRetryingUrls] = useState<Set<string>>(new Set())
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(new Set())
  const [showError, setShowError] = useState<Record<string, string>>({})
  const [historyQuery, setHistoryQuery] = useState('')
  const [failedOnly, setFailedOnly] = useState(false)
  const clearBtnRef = useRef<HTMLButtonElement>(null)
  const cancelClearRef = useRef<HTMLButtonElement>(null)

  // Optimistic retry/cancel markers only bridge the gap until the queue updates; storage takes over from there.
  useEffect(() => {
    setRetryingUrls(new Set())
    setCancellingIds(new Set())
  }, [jobs, history])

  // Move focus cleanly when opening or cancelling the destructive clear confirmation.
  const wasConfirmClear = useRef(false)
  useEffect(() => {
    if (confirmClear) cancelClearRef.current?.focus()
    else if (wasConfirmClear.current) clearBtnRef.current?.focus()
    wasConfirmClear.current = confirmClear
  }, [confirmClear])

  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toLowerCase()
    return history.filter((j) => {
      if (failedOnly && j.state !== 'failed') return false
      if (!q) return true
      const haystack = `${j.filename} ${hostOf(j.pageUrl)} ${j.error ? ERROR_TEXT[j.error] : ''}`.toLowerCase()
      return haystack.includes(q)
    })
  }, [history, historyQuery, failedOnly])
  const historyFiltered = historyQuery.trim() !== '' || failedOnly

  const retryTargets = useMemo(() => {
    const seen = new Set<string>()
    const targets: Job[] = []
    for (const j of history) {
      if (j.state !== 'failed' || !j.url || j.url.endsWith(',omitted')) continue
      if (inFlightUrls.has(j.url) || retryingUrls.has(j.url) || seen.has(j.url)) continue
      seen.add(j.url)
      targets.push(j)
    }
    return targets
  }, [history, inFlightUrls, retryingUrls])

  const retryAll = () => {
    if (!retryTargets.length) return
    const urls = retryTargets.map((j) => j.url)
    setRetryingUrls((prev) => new Set([...prev, ...urls]))
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: retryTargets.map(({ url, kind, filename, pageUrl }) => ({ url, kind, filename, pageUrl })),
    }
    void chrome.runtime.sendMessage(msg).catch(() => false).then((ok) => {
      if (ok === true) {
        onAnnounce(`Retrying ${retryTargets.length} failed downloads.`)
        return
      }
      setRetryingUrls((prev) => without(prev, urls))
      onAnnounce('Couldn’t retry failed downloads.')
    })
  }

  const retryJob = (j: Job) => {
    if (inFlightUrls.has(j.url) || retryingUrls.has(j.url)) return
    setRetryingUrls((s) => new Set(s).add(j.url))
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: [{ url: j.url, kind: j.kind, filename: j.filename, pageUrl: j.pageUrl }],
    }
    const failRetry = () => {
      setRetryingUrls((prev) => without(prev, [j.url]))
      onAnnounce(`Couldn’t retry ${j.filename}.`)
    }
    void chrome.runtime.sendMessage(msg).catch(() => false).then((ok) => ok === true || failRetry())
    onAnnounce(`Retrying download for ${j.filename}.`)
  }

  const cancelAll = () => {
    if (!jobs.length) return
    const ids = jobs.map((j) => j.id)
    setCancellingIds((prev) => new Set([...prev, ...ids]))
    void chrome.runtime.sendMessage({ type: 'cancelAll' } satisfies Msg).catch(() => false).then((ok) => {
      if (ok === true) return
      setCancellingIds(new Set())
      onAnnounce('Couldn’t cancel downloads.')
    })
  }

  const cancelJob = (j: Job) => {
    if (cancellingIds.has(j.id)) return
    setCancellingIds((s) => new Set(s).add(j.id))
    void chrome.runtime.sendMessage({ type: 'cancel', id: j.id } satisfies Msg).catch(() => false).then((ok) => {
      if (ok === true) return
      setCancellingIds((prev) => without(prev, [j.id]))
      onAnnounce(`Couldn’t cancel ${j.filename}.`)
    })
  }

  const showFile = async (j: Job) => {
    if (j.downloadId === undefined) return
    const result = await showDownload(j.downloadId)
    if (result === 'ok') {
      setShowError((prev) => {
        const { [j.id]: _, ...rest } = prev
        return rest
      })
      return
    }
    const text = result === 'missing' ? 'File was moved or deleted' : 'Couldn’t open file location'
    setShowError((prev) => ({ ...prev, [j.id]: text }))
    onAnnounce(result === 'missing' ? `${j.filename} was moved or deleted.` : `Couldn’t open location for ${j.filename}.`)
  }

  const clearHistory = () => {
    setConfirmClear(false)
    onCleared()
    void chrome.runtime.sendMessage({ type: 'clearHistory' } satisfies Msg).catch(() => false)
      .then((ok) => onAnnounce(ok === true ? 'Download history cleared.' : 'Couldn’t clear download history.'))
  }

  return (
    <>
      {jobs.length > 0 && (
        <>
          <div className="bulk">
            <span className="muted">In progress ({jobs.length})</span>
            {jobs.length > 1 && (
              <div className="bulk-actions">
                <button type="button" className="ghost" disabled={cancellingIds.size > 0} onClick={cancelAll}>
                  Cancel all
                </button>
              </div>
            )}
          </div>
          <ul className="list list-active">
            {jobs.map((j) => {
              const p = j.downloadId !== undefined ? progress[j.downloadId] : undefined
              const host = hostOf(j.pageUrl)
              return (
                <li key={j.id} className="row">
                  <Thumb resource={j} small />
                  <div className="meta">
                    <div className="name" title={j.url}>{j.filename}</div>
                    {host && <div className="sub">{host}</div>}
                    <JobStatus job={j} progress={p} />
                  </div>
                  <div className="row-actions">
                    <button
                      type="button"
                      className="ghost"
                      disabled={cancellingIds.has(j.id)}
                      aria-busy={cancellingIds.has(j.id)}
                      aria-label={`Cancel ${j.filename}`}
                      onClick={() => cancelJob(j)}
                    >
                      {cancellingIds.has(j.id) ? 'Cancelling…' : 'Cancel'}
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}

      {history.length > 0 && (
        <div
          className="bulk"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && confirmClear) setConfirmClear(false)
          }}
        >
          <span className="muted">
            {history.length} recent {history.length === 1 ? 'download' : 'downloads'}
            {historyFiltered && <span className="filter-count"> ({filteredHistory.length} shown)</span>}
          </span>
          <div className="bulk-actions">
            {confirmClear ? (
              <>
                <button type="button" className="danger" onClick={clearHistory}>
                  Confirm clear
                </button>
                <button ref={cancelClearRef} type="button" className="ghost" aria-label="Cancel clearing history" onClick={() => setConfirmClear(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                {retryTargets.length > 0 && (
                  <button type="button" className="ghost" onClick={retryAll}>
                    Retry all failed{retryTargets.length > 1 ? ` (${retryTargets.length})` : ''}
                  </button>
                )}
                <button ref={clearBtnRef} type="button" className="ghost" onClick={() => setConfirmClear(true)}>
                  Clear history
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {history.length > 3 && (
        <div className="filter-bar">
          <input
            type="search"
            className="filter-input"
            value={historyQuery}
            onChange={(e) => setHistoryQuery(e.target.value)}
            placeholder="Filter history by file, site or error…"
            aria-label="Filter history"
          />
          <button type="button" className="chip" aria-pressed={failedOnly} onClick={() => setFailedOnly((v) => !v)}>
            Failed only
          </button>
        </div>
      )}

      {history.length ? (
        filteredHistory.length ? (
        <ul className="list">
          {filteredHistory.map((j) => {
            const host = hostOf(j.pageUrl)
            const sub = [timeFormat.format(j.time), host].filter(Boolean).join(' · ')
            const retrying = inFlightUrls.has(j.url) || retryingUrls.has(j.url)
            const missingNote = showError[j.id]
            return (
              <li key={j.id} className="row">
                <Thumb resource={j} small />
                <div className="meta">
                  <div className="name" title={j.url}>{j.filename}</div>
                  <div className="meta-line">
                    <JobStatus job={j} />
                    <div className="sub">{sub}</div>
                  </div>
                  {missingNote && <div className="status failed">{missingNote}</div>}
                </div>
                <div className="row-actions">
                  {j.state === 'done' && j.downloadId !== undefined && (
                    <button
                      type="button"
                      className="ghost"
                      aria-label={`Show ${j.filename} in folder`}
                      onClick={() => void showFile(j)}
                    >
                      Show
                    </button>
                  )}
                  {j.state === 'failed' && j.url && !j.url.endsWith(',omitted') && (
                    <button
                      type="button"
                      className="ghost"
                      disabled={retrying}
                      aria-busy={retrying}
                      aria-label={`Retry downloading ${j.filename}`}
                      onClick={() => retryJob(j)}
                    >
                      {retrying ? 'Retrying…' : 'Retry'}
                    </button>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
        ) : (
          <p className="empty">No matching downloads.</p>
        )
      ) : jobs.length === 0 ? (
        <div className="empty">
          <Icon name="history" />
          <p>No downloads yet.</p>
          <p className="empty-hint">Files you save from the popup or a page show up here.</p>
        </div>
      ) : null}
    </>
  )
}
