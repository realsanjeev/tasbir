import { MAX_RESOURCES, type Resource, type ScanResult } from '../shared/types'

/** One `chrome.scripting.executeScript` result: the scan returned by a frame, or null when the frame has no scanner. */
interface FrameScanResult {
  frameId?: number
  result?: unknown
}

/**
 * Merge per-frame scans into one result. The top frame (lowest frameId, normally 0) supplies the page info
 * and its resources come first; duplicates are removed by kind+URL and the total is capped at MAX_RESOURCES.
 */
export function mergeScans(results: readonly FrameScanResult[]): ScanResult | null {
  const scans = results
    .filter((entry) => Array.isArray((entry.result as ScanResult | null)?.resources))
    .sort((a, b) => (a.frameId ?? 0) - (b.frameId ?? 0))
    .map((entry) => entry.result as ScanResult)
  if (!scans.length) return null

  const seen = new Set<string>()
  const resources: Resource[] = []
  for (const r of scans.flatMap((scan) => scan.resources)) {
    const key = `${r.kind}:${r.url}`
    if (seen.has(key)) continue
    seen.add(key)
    resources.push(r)
  }
  const skippedData = scans.some((scan) => scan.skippedData)
  const { page, post } = scans[0]!
  return { page, resources: resources.slice(0, MAX_RESOURCES), ...(skippedData ? { skippedData: true } : {}), ...(post ? { post } : {}) }
}
