const PATHS = {
  download: 'M12 4v10m0 0l-4-4m4 4l4-4M5 19h14',
  busy: 'M12 4a8 8 0 1 0 8 8',
  copy: 'M9 9h10v12H9zM5 15V5h10',
  open: 'M14 4h6v6M20 4l-9 9M18 14v5H5V6h5',
  check: 'M5 12.5l4.5 4.5L19 7',
  rescan: 'M20 5v5h-5M19.5 10A8 8 0 1 0 20 14',
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 2-2 5 5M15.5 9h.01',
  document: 'M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6',
  history: 'M12 7v5l3 2M4 12a8 8 0 1 0 8-8 8 8 0 0 0-7 4M4 4v4h4',
  alert: 'M12 8v5M12 16h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
}

/** Decorative only: every use sits beside visible text or inside a labelled button. */
export function Icon({ name }: { name: keyof typeof PATHS }) {
  return <svg className="glyph" viewBox="0 0 24 24" aria-hidden="true"><path d={PATHS[name]} /></svg>
}
