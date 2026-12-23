import { memo, useEffect, useId, useState } from 'react'
import type { Job, Resource } from '../shared/types'
import { VIDEO_EXT } from '../shared/url'
import { fileType } from './format'
import { Icon } from './Icon'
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
  loadPreview,
}: {
  resource: Pick<Resource, 'url' | 'filename' | 'kind' | 'width' | 'poster'>
  small?: boolean
  onDims?: (url: string, w: number, h: number) => void
  /** Second chance for images whose server refuses the popup; resolves to a data: URL or null. */
  loadPreview?: ((url: string) => Promise<string | null>) | undefined
}) {
  const [broken, setBroken] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  useEffect(() => {
    setBroken(false)
    setPreview(null)
  }, [resource.url, resource.poster])
  const cls = `thumb${small ? ' small' : ''}`
  const imgSrc = resource.poster ?? (!isVideoResource(resource.url, resource.filename) ? resource.url : null)
  if (resource.kind === 'image' && imgSrc && !broken) {
    return (
      <img
        className={cls}
        src={preview ?? imgSrc}
        alt=""
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={(e) => {
          if (onDims && !resource.width && !resource.poster) {
            onDims(resource.url, e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)
          }
        }}
        onError={() => {
          if (preview || !loadPreview) return setBroken(true)
          void loadPreview(imgSrc).then((data) => (data ? setPreview(data) : setBroken(true)))
        }}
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
  title: string
  job: Job | undefined
  progress: [number, number] | undefined
  onCheck: (url: string) => void
  onDownload: (r: Resource) => void
  onCopy: (r: Resource) => Promise<boolean>
  onOpen: (r: Resource) => void
  onDims: (url: string, w: number, h: number) => void
  loadPreview: (url: string) => Promise<string | null>
}) {
  const { r } = props
  const checkId = useId()
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 1500)
    return () => clearTimeout(t)
  }, [copied])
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
        <label className="row-label" htmlFor={checkId} title={props.title}>
          <Thumb resource={r} onDims={props.onDims} loadPreview={props.loadPreview} />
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
          className={`icon${copied ? ' copied' : ''}`}
          onClick={() => void props.onCopy(r).then(setCopied)}
          aria-label={`Copy link to ${r.filename}`}
          title={copied ? 'Copied' : 'Copy link'}
        >
          <Icon name={copied ? 'check' : 'copy'} />
        </button>
        <button
          type="button"
          className="icon"
          onClick={() => props.onOpen(r)}
          aria-label={`Open ${r.filename} in a new tab`}
          title="Open in new tab"
        >
          <Icon name="open" />
        </button>
        <button
          type="button"
          className={`icon accent${props.busy ? ' busy' : ''}`}
          disabled={props.busy}
          aria-busy={props.busy}
          onClick={() => props.onDownload(r)}
          aria-label={props.busy ? `Downloading ${r.filename}` : `Download ${r.filename}`}
          title={props.busy ? 'Downloading…' : 'Download'}
        >
          <Icon name={props.busy ? 'busy' : 'download'} />
        </button>
      </div>
    </li>
  )
})
