export type VisualRegion = { x: number; y: number; width: number; height: number }
export type VisualImageData = { data_base64: string; mime_type: string; sha256: string; width: number; height: number }
export type VisualAnswerSummary = {
  id: string; source_id: string | null; source_title: string; kind: 'image' | 'pdf'; question: string; outcome: 'answered' | 'insufficient'
  page?: number | null; region?: VisualRegion | null; created_at: string
}
export type VisualAnswer = VisualAnswerSummary & { answer: string }
export type VisualEvidence = VisualImageData & {
  id: string; source_id: string | null; source_title: string; kind: 'image' | 'pdf'; page?: number | null
  region?: VisualRegion | null; original_sha256: string; open_current: boolean
}
export type VisualQuestion = {
  question: string; provider_id: string; page?: number; region?: VisualRegion; image_base64?: string; original_sha256?: string
}
export function selectionLabel(kind: 'image' | 'pdf', page?: number | null, region?: VisualRegion | null) {
  if (kind === 'image') return '原始图片 · 全图'
  const prefix = page == null ? 'PDF 页面' : `PDF 第 ${page} 页`
  if (!region || (region.x === 0 && region.y === 0 && region.width === 1 && region.height === 1)) return prefix + ' · 整页'
  const percent = (n: number) => Number((n * 100).toFixed(1)) + '%'
  return `${prefix} · 选区左 ${percent(region.x)}，上 ${percent(region.y)}，宽 ${percent(region.width)}，高 ${percent(region.height)}`
}
