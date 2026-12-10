import { Component, type ErrorInfo, type ReactNode } from 'react'
import { BrandSymbol } from './BrandSymbol'

/**
 * Keeps a render-phase exception inside the window instead of a blank page.
 *
 * A render error used to unmount the whole tree: the PDF viewer's destroy path
 * once left users with a white window and no way back. Saved workspace data is
 * not affected by a renderer crash; the boundary makes that visible and offers
 * a retry that remounts the tree.
 */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error) {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('renderer crashed:', error, info.componentStack)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="full-state crash-screen" role="alert">
        <div className="welcome-mark error-mark"><BrandSymbol size={40} /></div>
        <h1>界面遇到错误</h1>
        <p>已保存的工作区数据不受影响。可以重试；如果反复出现，请重启应用。</p>
        <pre>{this.state.error.message}</pre>
        <button className="button primary" onClick={() => this.setState({ error: null })}>重试</button>
      </div>
    )
  }
}
