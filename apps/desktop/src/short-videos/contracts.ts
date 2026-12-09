import type { SourceCitation } from '../types'

export type Orientation = 'portrait' | 'landscape'
export type ShortVideoRender = { revision: number; duration_ms: number; width: number; height: number; sha256: string }
export type ShortScene = { id: string; title: string; fact: string; narration: string; subtitle: string; citations: SourceCitation[] }
export type ShortVideoDetail = {
  id: string; title: string; revision: number; orientation: Orientation; scenes: ShortScene[]; render?: ShortVideoRender | null
}
export type SceneDraft = ShortScene & { included: boolean }
export type SlideSelection = { id: string; sourceId: string; pages: { id: string; position: number }[] }
export type CreateShortVideo = {
  title: string; source_ids: string[]; prompt?: string; provider_id?: string; scene_count: number; orientation: Orientation
  slide_deck_id?: string; slide_page_ids?: string[]
}
