type SlideObject = { id: string; kind: string; text: string; value: string | null; citation: string | null }
type SlideNumber = { label: string; value: string; unit: string; source_cell: string }
type SlideEvidence = { source_cell: string; sheet?: string; coordinate?: string; raw?: string; unit?: string | null; missing?: boolean }
type SlideOutlinePage = { position: number; page_id: string | null; layout: string; title: string; bullets: string[]; instruction: string; numbers: SlideNumber[]; evidence: SlideEvidence[] }
type SlideReview = { reason: string; differences: { field: string; old: unknown; new: unknown }[] }
export type SlidePage = { id: string; position: number; title?: string; content_hash?: string | null; review_state?: string; review?: SlideReview | null; outline?: SlideOutlinePage | null; objects: SlideObject[] }
export type Deck = { id: string; source_id: string; title: string; outline?: { version: number; deck_title: string; pages: SlideOutlinePage[] }; pages: SlidePage[]; video_id?: string | null }

export type Line = { narration: string; subtitle: string }
export type SceneDecision = 'approved' | 'rejected'
export type Scene = Line & {
  position: number
  segment_sha256: string
  built_at: string
  rebuilt: boolean
  page?: { id: string; content_hash: string | null; review_state: string }
  evidence?: { numbers?: SlideNumber[] | null; evidence?: SlideEvidence[] | null }
  revision_id?: string | null
  content_review?: SceneDecision | 'needs_review' | 'legacy_review_required' | 'unreviewed'
  reviewed_at?: string
  source_state?: 'current' | 'changed' | 'missing' | 'legacy_unknown'
  audio_state?: 'valid' | 'stale' | 'absent' | 'invalid'
}
export type NarratedVideo = {
  id: string; deck_id: string; final_sha256: string
  encoder: { playable: boolean; video_sha256?: string | null; state?: string }
  duration_check: { ok: boolean | null; planned_ms: number; decoded_ms?: number; tolerance_ms?: number; checked_by?: string; reason?: string } | null
  scenes: Scene[]
}

export type PageBinding = { page: SlidePage; scene?: Scene; line: Line; dirty: boolean }
export type HistoricalScene = { scene: Scene; reason: 'deleted' | 'unknown' | 'ambiguous' }

/** A page's position can change. Only a unique stored page ID justifies
 * displaying a scene inline or offering a rebuild of that scene. */
export function bindScenes(pages: SlidePage[], video: NarratedVideo | null, drafts: ReadonlyMap<string, Line>) {
  const byPage = new Map<string, Scene[]>()
  for (const page of pages) byPage.set(page.id, [])
  const history: HistoricalScene[] = []
  for (const scene of video?.scenes ?? []) {
    const id = scene.page?.id
    const matches = id ? byPage.get(id) : undefined
    if (matches) matches.push(scene)
    else history.push({ scene, reason: id ? 'deleted' : 'unknown' })
  }
  const bindings: PageBinding[] = pages.map(page => {
    const matches = byPage.get(page.id) ?? []
    if (matches.length > 1) {
      for (const scene of matches) history.push({ scene, reason: 'ambiguous' })
    }
    const scene = matches.length === 1 ? matches[0] : undefined
    const saved = { narration: scene?.narration ?? '', subtitle: scene?.subtitle ?? '' }
    const line = drafts.get(page.id) ?? saved
    return { page, scene, line, dirty: line.narration !== saved.narration || line.subtitle !== saved.subtitle }
  })
  return { bindings, history }
}

export function sceneInput({ page, line }: PageBinding) {
  return { ...line, page_id: page.id, expected_page_hash: page.content_hash ?? undefined }
}
