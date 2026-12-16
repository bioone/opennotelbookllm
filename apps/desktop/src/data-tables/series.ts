// R4-T06: one materialized series interpretation shared by the analysis chart
// and the offline-artifact preview.
//
// The core returns `series_v2` next to the legacy `chart`/`rows` fields. This
// module is the only place the renderer reads a graph: it validates the
// versioned point list, derives the table projection and computes the chart
// geometry with the same constants the Rust export template uses
// (`crates/notebook-core/src/interactive.rs`). A result without a valid
// `series_v2` is never guessed at; callers fall back to the original table.

export type SeriesKind = 'bar' | 'line' | 'table'

export type SeriesPoint = {
  key: string
  value: number | null
  unit: string | null
  missing: boolean
}

export type SeriesV2 = {
  version: 2
  kind: SeriesKind
  x: string
  unit: string | null
  aggregate: string | null
  valid_count: number
  missing_count: number
  points: SeriesPoint[]
}

// The shared geometry test vector. Changing any value here requires the same
// change in `interactive.rs`'s CHART_* constants.
export const SERIES_GEOMETRY = {
  width: 520,
  height: 200,
  left: 40,
  right: 20,
  top: 12,
  bottom: 28,
} as const

export type ChartPoint = {
  index: number
  key: string
  value: number | null
  missing: boolean
  defined: boolean
  x: number
  y: number
}

export type ChartSegment = { from: number; to: number; x1: number; y1: number; x2: number; y2: number }
export type ChartBar = { index: number; key: string; value: number; x: number; y: number; width: number; height: number }
export type ChartLabel = { index: number; key: string; x: number }
export type ChartGeometry = {
  kind: 'bar' | 'line'
  width: number
  height: number
  zeroY: number
  points: ChartPoint[]
  segments: ChartSegment[]
  bars: ChartBar[]
  labels: ChartLabel[]
}

const round1 = (value: number) => Math.round(value * 10) / 10

/** Validate the versioned, nullable point list. Anything ambiguous is null. */
export function readSeriesV2(input: unknown): SeriesV2 | null {
  if (!input || typeof input !== 'object') return null
  const candidate = input as Record<string, unknown>
  if (candidate.version !== 2) return null
  if (candidate.kind !== 'bar' && candidate.kind !== 'line' && candidate.kind !== 'table') return null
  if (typeof candidate.x !== 'string' || !Array.isArray(candidate.points)) return null
  const points: SeriesPoint[] = []
  for (const raw of candidate.points) {
    if (!raw || typeof raw !== 'object') return null
    const point = raw as Record<string, unknown>
    if (typeof point.key !== 'string' || typeof point.missing !== 'boolean') return null
    if (point.value === null || point.value === undefined) {
      if (!point.missing) return null
      points.push({ key: point.key, value: null, unit: typeof point.unit === 'string' ? point.unit : null, missing: true })
      continue
    }
    if (typeof point.value !== 'number' || !Number.isFinite(point.value) || point.missing) return null
    points.push({ key: point.key, value: point.value, unit: typeof point.unit === 'string' ? point.unit : null, missing: false })
  }
  return {
    version: 2,
    kind: candidate.kind,
    x: candidate.x,
    unit: typeof candidate.unit === 'string' ? candidate.unit : null,
    aggregate: typeof candidate.aggregate === 'string' ? candidate.aggregate : null,
    valid_count: points.filter(point => point.value !== null).length,
    missing_count: points.filter(point => point.value === null).length,
    points,
  }
}

/** The result table is a projection of the same point list. */
export function seriesTableRows(series: SeriesV2): string[][] {
  return series.points.map(point => [point.key, point.value === null ? '' : String(Number(point.value.toFixed(6)))])
}

/** True when the returned table rows are exactly the series projection. */
export function rowsMatchSeries(columns: unknown, rows: unknown, series: SeriesV2): boolean {
  if (!Array.isArray(columns) || !Array.isArray(rows) || rows.length !== series.points.length) return false
  return series.points.every((point, index) => {
    const row = rows[index]
    if (!Array.isArray(row) || row.length < 2) return false
    return row[0] === point.key && (row[1] === '' || row[1] === null ? null : Number(row[1])) === point.value
  })
}

/**
 * Geometry for the exported and in-app chart. `null` means "do not draw": no
 * chart kind, or every point missing (the caller shows the explanation).
 */
export function chartGeometry(series: SeriesV2): ChartGeometry | null {
  if (series.kind === 'table') return null
  const definedPoints = series.points.filter(point => point.value !== null)
  if (definedPoints.length === 0) return null
  const { width, height, left, right, top, bottom } = SERIES_GEOMETRY
  const plotWidth = width - left - right
  const plotHeight = height - top - bottom
  let min = 0
  let max = 0
  for (const point of definedPoints) {
    min = Math.min(min, point.value as number)
    max = Math.max(max, point.value as number)
  }
  if (min === max) max = min + 1
  const pointX = (index: number) => series.kind === 'line'
    ? (series.points.length <= 1 ? left + plotWidth / 2 : left + index * plotWidth / (series.points.length - 1))
    : left + (index + 0.5) * plotWidth / series.points.length
  const pointY = (value: number) => top + ((max - value) / (max - min)) * plotHeight
  const zeroY = pointY(0)
  const points: ChartPoint[] = series.points.map((point, index) => {
    const value = point.value !== null && Number.isFinite(point.value) ? point.value : null
    return {
      index,
      key: point.key,
      value,
      missing: value === null,
      defined: value !== null,
      x: round1(pointX(index)),
      y: round1(value === null ? zeroY : pointY(value)),
    }
  })
  const segments: ChartSegment[] = []
  for (let index = 0; index + 1 < points.length; index++) {
    if (!points[index].defined || !points[index + 1].defined) continue
    segments.push({
      from: index, to: index + 1,
      x1: points[index].x, y1: points[index].y,
      x2: points[index + 1].x, y2: points[index + 1].y,
    })
  }
  const slot = plotWidth / points.length
  const bars: ChartBar[] = points.filter(point => point.defined).map(point => ({
    index: point.index,
    key: point.key,
    value: point.value as number,
    x: round1(point.x - slot * 0.3),
    y: round1(Math.min(point.y, zeroY)),
    width: round1(slot * 0.6),
    height: round1(Math.abs(point.y - zeroY)),
  }))
  const labels: ChartLabel[] = points.map(point => ({ index: point.index, key: point.key, x: point.x }))
  return { kind: series.kind, width, height, zeroY: round1(zeroY), points, segments, bars, labels }
}
