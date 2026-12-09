import type { InfographicDetail, InfographicOrientation, InfographicStyle } from './contracts'

export type Edits = Record<string, string>
export type CardField = 'heading' | 'body' | 'display_value'
export const cardField = (id: string, field: CardField) => `${id}/${field}`
type Field = { label: string; value: string }

export function editableFields(graphic: InfographicDetail): Map<string, Field> {
  const fields = new Map<string, Field>([
    ['title', { label: '信息图标题', value: graphic.title }],
    ['orientation', { label: '画布方向', value: graphic.orientation }],
    ['style', { label: '视觉风格', value: graphic.style }],
  ])
  graphic.cards.forEach((card, i) => {
    const prefix = `卡片 ${i + 1} · `
    fields.set(cardField(card.id, 'heading'), { label: prefix + '标题', value: card.heading })
    fields.set(cardField(card.id, 'body'), { label: prefix + '正文', value: card.body })
    if (card.metric) fields.set(cardField(card.id, 'display_value'), { label: prefix + '展示数值', value: card.metric.display_value ?? '' })
  })
  return fields
}

export function previewOf(graphic: InfographicDetail, edits: Edits): InfographicDetail {
  return { ...graphic, title: edits.title ?? graphic.title, orientation: (edits.orientation ?? graphic.orientation) as InfographicOrientation,
    style: (edits.style ?? graphic.style) as InfographicStyle, cards: graphic.cards.map(card => {
      const heading = edits[cardField(card.id, 'heading')], body = edits[cardField(card.id, 'body')]
      const display = edits[cardField(card.id, 'display_value')]
      return { ...card, heading: heading ?? card.heading, body: body ?? card.body,
        edited: card.edited || heading !== undefined || body !== undefined || display !== undefined,
        metric: card.metric && display !== undefined ? { ...card.metric, display_value: display.trim() || null } : card.metric }
    }) }
}

export function patchFor(graphic: InfographicDetail, edits: Edits) {
  const preview = previewOf(graphic, edits)
  return { revision: graphic.revision, title: preview.title, orientation: preview.orientation, style: preview.style,
    cards: preview.cards.map(card => ({
      id: card.id, heading: card.heading, body: card.body,
      ...(edits[cardField(card.id, 'display_value')] !== undefined ? { display_value: card.metric?.display_value ?? null } : {}),
    })) }
}

// The saved revision owns all source fields. Reapply only the user's changed
// fields, and ask for a choice when two writers changed the same one.
export function rebaseEdits(base: InfographicDetail, current: InfographicDetail, edits: Edits) {
  const before = editableFields(base), after = editableFields(current)
  const carried: Edits = {}, conflicts: string[] = []
  for (const [key, local] of Object.entries(edits)) {
    const old = before.get(key), latest = after.get(key)
    if (!old || !latest) throw new Error('已编辑的卡片发生结构变化。请先复制草稿，再重新打开最新版本。')
    if (local === latest.value) continue
    carried[key] = local
    if (old.value !== latest.value) conflicts.push(key)
  }
  return { edits: carried, conflicts }
}
