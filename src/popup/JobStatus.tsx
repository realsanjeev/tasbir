import { ERROR_TEXT, type Job } from '../shared/types'

export function JobStatus({ job, progress }: { job: Job; progress?: [number, number] | undefined }) {
  if (job.state === 'failed') return <div className="status failed">{ERROR_TEXT[job.error ?? 'unknown']}</div>
  if (job.state === 'done') return <div className="status done">Downloaded</div>
  const pct = progress && progress[1] > 0 ? Math.round((progress[0] / progress[1]) * 100) : undefined
  return (
    <div className="status">
      {job.state === 'queued' ? 'Queued' : job.url.startsWith('zip:') ? 'Packing ZIP…' : 'Downloading'}
      {pct !== undefined && <progress max={100} value={pct} aria-label="Download progress" />}
    </div>
  )
}
