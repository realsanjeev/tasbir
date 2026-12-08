import { useEffect, useRef, useState } from 'react'
import type { Job, Msg } from '../shared/types'
import { hostOf } from './format'
import { JobStatus } from './JobStatus'
import { Thumb } from './ResourceRow'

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
  const [showError, setShowError] = useState<Record<string, string>>({})
  const clearBtnRef = useRef<HTMLButtonElement>(null)
  const cancelClearRef = useRef<HTMLButtonElement>(null)

  // Optimistic retry markers only bridge the gap until the queue updates; inFlightUrls takes over from there.
  useEffect(() => setRetryingUrls(new Set()), [jobs, history])

  // Move focus cleanly when opening or cancelling the destructive clear confirmation.
  const wasConfirmClear = useRef(false)
  useEffect(() => {
    if (confirmClear) cancelClearRef.current?.focus()
    else if (wasConfirmClear.current) clearBtnRef.current?.focus()
    wasConfirmClear.current = confirmClear
  }, [confirmClear])

  const retryJob = (j: Job) => {
    if (inFlightUrls.has(j.url) || retryingUrls.has(j.url)) return
    setRetryingUrls((s) => new Set(s).add(j.url))
    const msg: Msg = {
      type: 'download',
      origin: 'popup',
      items: [{ url: j.url, kind: j.kind, filename: j.filename, pageUrl: j.pageUrl }],
    }
    const failRetry = () => {
      setRetryingUrls((prev) => {
        const next = new Set(prev)
        next.delete(j.url)
        return next
      })
      onAnnounce(`Couldn’t retry ${j.filename}.`)
    }
    void chrome.runtime.sendMessage(msg).catch(() => false).then((ok) => ok === true || failRetry())
    onAnnounce(`Retrying download for ${j.filename}.`)
  }

  const showFile = async (j: Job) => {
    if (j.downloadId === undefined) return
    try {
      const found = await chrome.downloads.search({ id: j.downloadId })
      if (found.length === 0 || found[0]?.exists === false) {
        setShowError((prev) => ({ ...prev, [j.id]: 'File was moved or deleted' }))
        onAnnounce(`${j.filename} was moved or deleted.`)
        return
      }
      chrome.downloads.show(j.downloadId)
      setShowError((prev) => {
        const { [j.id]: _, ...rest } = prev
        return rest
      })
    } catch {
      setShowError((prev) => ({ ...prev, [j.id]: 'Couldn’t open file location' }))
      onAnnounce(`Couldn’t open location for ${j.filename}.`)
    }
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
          <div className="section-label">In progress ({jobs.length})</div>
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
          </span>
          <div className="bulk-actions">
            {confirmClear ? (
              <>
                <button type="button" className="danger" onClick={clearHistory}>
                  Confirm clear
                </button>
                <button ref={cancelClearRef} type="button" className="ghost" onClick={() => setConfirmClear(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <button ref={clearBtnRef} type="button" className="ghost" onClick={() => setConfirmClear(true)}>
                Clear history
              </button>
            )}
          </div>
        </div>
      )}

      {history.length ? (
        <ul className="list">
          {history.map((j) => {
            const host = hostOf(j.pageUrl)
            const sub = [new Date(j.time).toLocaleString(), host].filter(Boolean).join(' · ')
            const retrying = inFlightUrls.has(j.url) || retryingUrls.has(j.url)
            const missingNote = showError[j.id]
            return (
              <li key={j.id} className="row">
                <Thumb resource={j} small />
                <div className="meta">
                  <div className="name" title={j.url}>{j.filename}</div>
                  <div className="sub">{sub}</div>
                  <JobStatus job={j} />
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
      ) : jobs.length === 0 ? (
        <p className="empty">No downloads yet.</p>
      ) : null}
    </>
  )
}
