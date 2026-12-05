import { lazy, Suspense, useState, type ComponentProps } from 'react'
import { LibrarySearch } from './LibrarySearch'
import type { Provider } from './types'

type Props = Omit<ComponentProps<typeof LibrarySearch>, 'defaultProvider' | 'action'> & { providers: Provider[]; onSaved: () => void }
const LibraryAsk = lazy(() => import('./LibraryAsk').then(module => ({ default: module.LibraryAsk })))

export function LibraryResearch({ providers, onSaved, ...shared }: Props) {
  const [ask, setAsk] = useState(false)
  const action = <button type="button" className="button secondary" onClick={() => setAsk(!ask)}>{ask ? '返回全库搜索' : '全库 Ask'}</button>
  return ask ? <Suspense fallback={<p className="source-library" role="status">正在打开全库 Ask…</p>}>
    <LibraryAsk {...shared} action={action} providers={providers} onSaved={onSaved} />
  </Suspense>
    : <LibrarySearch {...shared} action={action} defaultProvider={providers[0]} />
}
