import { lazy, Suspense, useState, type ComponentProps } from 'react'
import { LibrarySearch } from './LibrarySearch'
import { ResearchInbox } from './ResearchInbox'
import type { Provider } from './types'

type Props = Omit<ComponentProps<typeof LibrarySearch>, 'defaultProvider' | 'action'> & { providers: Provider[]; onSaved: () => void }
const LibraryAsk = lazy(() => import('./LibraryAsk').then(module => ({ default: module.LibraryAsk })))

export function LibraryResearch({ providers, onSaved, notebooks, ...shared }: Props) {
  const [view, setView] = useState<'search' | 'ask' | 'discover'>('search')
  const action = <>
    <button type="button" className="button secondary" onClick={() => setView(view === 'ask' ? 'search' : 'ask')}>{view === 'ask' ? '返回全库搜索' : '全库 Ask'}</button>
    <button type="button" className="button secondary" onClick={() => setView(view === 'discover' ? 'search' : 'discover')}>{view === 'discover' ? '返回全库搜索' : '外部检索'}</button>
  </>
  if (view === 'discover') return <div className="library-page">
    <div className="library-toolbar">{action}</div>
    <ResearchInbox notebooks={notebooks} onImported={onSaved} />
  </div>
  return view === 'ask' ? <Suspense fallback={<p className="source-library" role="status">正在打开全库 Ask…</p>}>
    <LibraryAsk {...shared} notebooks={notebooks} action={action} providers={providers} onSaved={onSaved} />
  </Suspense>
    : <LibrarySearch {...shared} notebooks={notebooks} action={action} defaultProvider={providers[0]} />
}
