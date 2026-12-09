import { useEffect, type ReactNode } from 'react'
import { MindMapStudio } from '../MindMapStudio'
import { QuizStudio } from '../QuizStudio'
import { StudySession } from '../StudySession'
import type { Provider, SavedCitationResolution, Source, SourceCitation, Workspace } from '../types'
import type { OverviewActivityItem, OverviewActivityTarget } from './contracts'

export function overviewActivityItems(workspace: Workspace): OverviewActivityItem[] {
  return [
    ...(workspace.mind_maps ?? []).map(({ id, title }) => ({ id, title, kind: 'mind_map' as const })),
    ...(workspace.decks ?? []).map(({ id, title }) => ({ id, title, kind: 'flashcards' as const })),
    ...(workspace.quizzes ?? []).map(({ id, title }) => ({ id, title, kind: 'quiz' as const })),
  ]
}

function EmbeddedEditor({ children, locked, onLockChange }: {
  children: ReactNode; locked: boolean; onLockChange: (locked: boolean) => void
}) {
  useEffect(() => { onLockChange(locked) }, [locked, onLockChange])
  return children
}

export function EmbeddedActivity({ target, notebookId, providers, sources, draftDisabled, onAsk, onChanged, renderSource }: {
  target: OverviewActivityTarget; notebookId: string; providers: Provider[]; sources: Source[]; draftDisabled: boolean
  onAsk: (question: string) => void; onChanged: () => void
  renderSource: (studio: '思维导图' | '测验', citation: SourceCitation, resolution: SavedCitationResolution, onReturn: () => void) => ReactNode
}) {
  const preset = { title: target.title, sourceIds: target.sourceIds }
  const shared = { notebookId, sources, preset, onChanged, onCreated: target.onCreated }
  if (target.kind === 'flashcards') {
    return <StudySession {...shared} deckId={target.artifactId} onLockChange={target.onLockChange} />
  }
  function renderEditor(content: ReactNode, locked = false) {
    return <EmbeddedEditor locked={locked} onLockChange={target.onLockChange}>{content}</EmbeddedEditor>
  }
  if (target.kind === 'mind_map') {
    return <MindMapStudio {...shared} initialMapId={target.artifactId} providers={providers}
      draftDisabled={draftDisabled} onAsk={onAsk} renderEditor={renderEditor}
      renderSource={(...args) => renderSource('思维导图', ...args)} />
  }
  return <QuizStudio {...shared} initialQuizId={target.artifactId} providers={providers} renderEditor={renderEditor}
    renderSource={(...args) => renderSource('测验', ...args)} />
}
