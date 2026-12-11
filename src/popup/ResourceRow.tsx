import { memo, useEffect, useId, useState } from 'react'
import type { Job, Resource } from '../shared/types'
import { VIDEO_EXT } from '../shared/url'
import { fileType } from './format'
import { JobStatus } from './JobStatus'

function isVideoResource(url: string, filename: string): boolean {
  if (VIDEO_EXT.test(filename)) return true
  try {
    return VIDEO_EXT.test(new URL(url).pathname)
  } catch {
    return false
  }
}

export function Thumb({
  resource,
  small,
  onDims,
}: {
  resource: Pick<Resource, 'url' | 'filename' | 'kind' | 'width' | 'poster'>
  small?: boolean
  onDims?: (url: string, w: number, h: number) => void
}) {
  const [broken, setBroken] = useState(false)
  useEffect(() => setBroken(false), [resource.url, resource.poster])
  const cls = `thumb${small ? ' small' : ''}`
  const imgSrc = resource.poster ?? (!isVideoResource(resource.url, resource.filename) ? resource.url : null)
  if (resource.kind === 'image' && imgSrc && !broken) {
    return (
      <img
        className={cls}
        src={imgSrc}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={(e) => {
          if (onDims && !resource.width && !resource.poster) {
            onDims(resource.url, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
          }
        }}
        onError={() => setBroken(true)}
      />
    )
  }
  return <span className={`${cls} doc`} aria-hidden="true">{fileType(resource)}</span>
}

export const Row = memo(function Row(props: {
  r: Resource
  checked: boolean
  busy: boolean
  meta: string
  job: Job | undefined
  progress: [number, number] | undefined
  onCheck: (url: string) => void
  onDownload: (r: Resource) => void
  onCopy: (r: Resource) => void
  onOpen: (r: Resource) => void
  onDims: (url: string, w: number, h: number) => void
}) {
  const { r } = props
  const checkId = useId()
  return (
    <li className="row">
      <input
        id={checkId}
        className="row-check"
        type="checkbox"
        checked={props.checked}
        onChange={() => props.onCheck(r.url)}
        aria-label={`Select ${r.filename}`}
      />
      <div className="row-content">
        <label className="row-label" htmlFor={checkId}>
          <Thumb resource={r} onDims={props.onDims} />
          <div className="meta">
            <div className="name" title={r.url}>{r.filename}</div>
            <div className="sub">{props.meta}</div>
          </div>
        </label>
        {props.job && <JobStatus job={props.job} progress={props.progress} />}
      </div>
      <div className="row-actions">
        <button
          type="button"
          className="icon small"
          onClick={() => props.onCopy(r)}
          aria-label={`Copy link to ${r.filename}`}
          title="Copy link"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="9" y="9" width="10" height="12" rx="1.5" />
            <path d="M6 16V5h10" />
          </svg>
        </button>
        <button
          type="button"
          className="icon small"
          onClick={() => props.onOpen(r)}
          aria-label={`Open ${r.filename} in a new tab`}
          title="Open in new tab"
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M14 4h6v6M20 4l-9 9M18 14v5H5V6h5" />
          </svg>
        </button>
        <button
          type="button"
          className={`icon${props.busy ? ' busy' : ''}`}
          disabled={props.busy}
          aria-busy={props.busy}
          onClick={() => props.onDownload(r)}
          aria-label={props.busy ? `Downloading ${r.filename}` : `Download ${r.filename}`}
          title={props.busy ? 'Downloading…' : 'Download'}
        >
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d={props.busy ? 'M12 4a8 8 0 1 0 8 8' : 'M12 4v10m0 0l-4-4m4 4l4-4M5 19h14'} />
          </svg>
        </button>
      </div>
    </li>
  )
})
