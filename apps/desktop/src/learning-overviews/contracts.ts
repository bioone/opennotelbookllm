import type { OverviewActivityKind } from '../types'

export type { OverviewActivityKind, OverviewActivityLink } from '../types'

export type OverviewActivityItem = { id: string; title: string; kind: OverviewActivityKind }
export type OverviewActivityTarget = {
  kind: OverviewActivityKind; artifactId?: string; title: string; sourceIds: string[]
  onCreated: (id: string) => void; onReturn: () => void; onLockChange: (locked: boolean) => void
}
