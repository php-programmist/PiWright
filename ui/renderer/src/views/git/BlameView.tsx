import { useCallback, useEffect, useRef, useState } from 'react'
import { useT } from '../../lib/i18n'
import { baseName } from './GitPanel'
import type { ProjectTab } from '../../stores/tabs'
import type { GitBlameEntry } from '../../../../shared/ipc-contracts'

export function BlameView({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const path = tab.path ?? ''
  const [entries, setEntries] = useState<GitBlameEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestRef = useRef(0)

  const load = useCallback((): void => {
    const id = ++requestRef.current
    setLoading(true)
    void window.piwright.gitBlame(tab.project, path, tab.repo).then((result) => {
      if (requestRef.current !== id) return
      setLoading(false)
      if (result.ok) {
        setEntries(result.entries)
        setError(null)
        return
      }
      setError(result.error)
    })
  }, [tab.project, path, tab.repo])

  useEffect(() => {
    load()
  }, [load])

  return (
    <div className="blame-overlay">
      <div className="blame-head">
        <span className="diff-title" title={path}>{baseName(path)}</span>
        <span className="spacer" />
        <button className="icon" title={t('Refresh')} onClick={load}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M13.2 8A5.2 5.2 0 1 1 11.5 4.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <path d="M13.5 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      </div>
      {error !== null && (
        <div className="git-error">
          <span>{error}</span>
          <button className="icon" onClick={() => setError(null)}>×</button>
        </div>
      )}
      <div className="blame-body">
        {loading && entries.length === 0 && <div className="panel-hint">{t('loading…')}</div>}
        {entries.map((entry) => (
          <div className="blame-row" key={entry.line}>
            <span className="blame-line">{entry.line}</span>
            <span className="blame-hash" title={entry.hash}>{entry.hash.slice(0, 7)}</span>
            <span className="blame-author">{entry.author}</span>
            <span className="blame-date">{new Date(entry.date * 1000).toLocaleDateString()}</span>
            <span className="blame-text">{entry.text}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
