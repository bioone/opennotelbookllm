import type { SourceCitation } from '../types'

export type InfographicOrientation = 'portrait' | 'landscape' | 'square'
export type InfographicStyle = 'editorial' | 'technical' | 'warm'
export type InfographicLevel = 'concise' | 'standard' | 'detailed'
export type InfographicCell = { source_id: string | null; sheet: string; coordinate: string; raw: string; unit: string | null }
export type InfographicMetric = {
  label: string; value: string; unit: string; display_value?: string | null; cell?: InfographicCell | null
}
export type InfographicCard = {
  id: string; heading: string; body: string; edited?: boolean; citations: SourceCitation[]; metric?: InfographicMetric | null
}
export type InfographicDetail = {
  id: string; title: string; revision: number; orientation: InfographicOrientation; detail: InfographicLevel
  style: InfographicStyle; language?: string | null; cards: InfographicCard[]
}
export type InfographicCreateInput = {
  title: string; source_ids: string[]; provider_id?: string; prompt?: string; orientation: InfographicOrientation
  detail: InfographicLevel; style: InfographicStyle; language?: string
}
