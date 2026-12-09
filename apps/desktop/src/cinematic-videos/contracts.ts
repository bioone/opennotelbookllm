import type { SourceCitation } from '../types'

export type CinematicClip = {
  id: string; origin: 'generated' | 'local'; duration_ms: number; width: number; height: number; sha256: string
  approved: boolean; model?: string | null; requested_seconds?: number | null
}
export type CinematicScene = {
  id: string; title: string; visual_prompt: string; narration: string; subtitle: string; citations: SourceCitation[]
  clip?: CinematicClip | null
}
export type CinematicRender = {
  revision: number; duration_ms: number; sha256: string; width: number; height: number
  timeline: { scene_id: string; start_ms: number; end_ms: number }[]
}
export type CinematicActivity = {
  id: string; kind: 'generate' | 'upload' | 'render'; scene_id?: string | null; revision: number
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'uncertain'; model?: string | null
  requested_seconds?: number | null; calls: number
}
export type CinematicDetail = {
  id: string; title: string; revision: number; scenes: CinematicScene[]
  render?: CinematicRender | null; active?: CinematicActivity | null
}
export type SceneText = Pick<CinematicScene, 'id' | 'title' | 'visual_prompt' | 'narration' | 'subtitle'>
export type ReferenceImage = { mime_type: 'image/png' | 'image/jpeg'; data_base64: string }
export const VISUAL_MODEL = 'gemini-omni-1.2-flash'
export const CLIP_SECONDS = 6

export function sceneText({ id, title, visual_prompt, narration, subtitle }: CinematicScene): SceneText {
  return { id, title, visual_prompt, narration, subtitle }
}

export function fileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取选定的文件。'))
    reader.onabort = () => reject(new Error('文件读取已取消。'))
    reader.onload = () => {
      const data = typeof reader.result === 'string' ? reader.result : ''
      const split = data.indexOf(',')
      if (split < 0 || !data.slice(0, split).endsWith(';base64') || split === data.length - 1) reject(new Error('选定文件没有可用内容。'))
      else resolve(data.slice(split + 1))
    }
    reader.readAsDataURL(file)
  })
}
