/** Нижний док поиска по файлам проекта. Ctrl+Shift+F открывает, Esc и «свернуть» закрывают. */
import { useEffect, useRef } from 'react'
import type { ContentSearchHit } from '../../../../shared/ipc-contracts'
import { useT } from '../../lib/i18n'
import { useFilesStore } from '../../stores/files'
import { useFindStore } from '../../stores/find'
import { useTabsStore, useCenterProject } from '../../stores/tabs'

export function FindHost(): React.JSX.Element | null {
  const open = useFindStore((s) => s.open)
  const project = useCenterProject()
  const text = useFindStore((s) => s.text)
  const matchCase = useFindStore((s) => s.matchCase)
  const wholeWord = useFindStore((s) => s.wholeWord)
  const regex = useFindStore((s) => s.regex)
  const fileMask = useFindStore((s) => s.fileMask)
  const seq = useRef(0)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.code === 'KeyF') {
        e.preventDefault()
        e.stopPropagation()
        useFindStore.getState().show()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  useEffect(() => {
    const id = ++seq.current
    if (project === null || text.trim() === '') {
      useFindStore.setState({ hits: [], error: null, truncated: false, loading: false })
      return
    }
    useFindStore.setState({ loading: true })
    const handle = setTimeout(() => {
      void window.piwright
        .filesContentSearch(project, { text, matchCase, wholeWord, regex, fileMask })
        .then((result) => {
          if (seq.current !== id) return
          if (!result.ok) {
            useFindStore.setState({ hits: [], error: result.error, truncated: false, loading: false })
            return
          }
          useFindStore.setState({ hits: result.hits, error: null, truncated: result.truncated, loading: false })
        })
    }, 300)
    return () => clearTimeout(handle)
  }, [project, text, matchCase, wholeWord, regex, fileMask])

  if (!open) return null
  return <FindPanel />
}

function FindPanel(): React.JSX.Element {
  const t = useT()
  const project = useCenterProject()
  const height = useFindStore((s) => s.height)
  const focusNonce = useFindStore((s) => s.focusNonce)
  const text = useFindStore((s) => s.text)
  const matchCase = useFindStore((s) => s.matchCase)
  const wholeWord = useFindStore((s) => s.wholeWord)
  const regex = useFindStore((s) => s.regex)
  const fileMask = useFindStore((s) => s.fileMask)
  const hits = useFindStore((s) => s.hits)
  const loading = useFindStore((s) => s.loading)
  const error = useFindStore((s) => s.error)
  const truncated = useFindStore((s) => s.truncated)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [focusNonce])

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => useFindStore.getState().setHeight(window.innerHeight - e.clientY)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'row-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const openHit = (hit: ContentSearchHit): void => {
    if (project === null) return
    useTabsStore.getState().openTab(project, { kind: 'file', path: hit.path })
    useFilesStore.getState().requestJump(hit.path, hit.line, hit.column)
    void useFilesStore.getState().openFile(project, hit.path)
  }

  const queryEmpty = text.trim() === ''

  return (
    <aside
      className="terminal-dock find-dock"
      style={{ height }}
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return
        e.preventDefault()
        e.stopPropagation()
        useFindStore.getState().hide()
      }}
    >
      <div className="terminal-resizer" onMouseDown={startResize} />
      <div className="gitlog-head find-head">
        <span className="gitlog-title">{t('Find in Files')}</span>
        <input
          ref={inputRef}
          className="find-query"
          type="text"
          placeholder={t('Search in files')}
          value={text}
          spellCheck={false}
          onChange={(e) => useFindStore.getState().setText(e.target.value)}
        />
        <button
          type="button"
          className={`diff-mode${matchCase ? ' active' : ''}`}
          title={t('Match case')}
          onClick={() => useFindStore.getState().toggleMatchCase()}
        >
          Aa
        </button>
        <button
          type="button"
          className={`diff-mode${wholeWord ? ' active' : ''}`}
          title={t('Whole words')}
          onClick={() => useFindStore.getState().toggleWholeWord()}
        >
          W
        </button>
        <button
          type="button"
          className={`diff-mode${regex ? ' active' : ''}`}
          title={t('Regex')}
          onClick={() => useFindStore.getState().toggleRegex()}
        >
          .*
        </button>
        <input
          className="find-mask"
          type="text"
          placeholder="*.ts, *.md"
          title={t('File mask')}
          value={fileMask}
          spellCheck={false}
          onChange={(e) => useFindStore.getState().setFileMask(e.target.value)}
        />
        <span className="spacer" />
        <button type="button" className="term-new term-collapse" title={t('Collapse find')} onClick={() => useFindStore.getState().hide()}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div className="find-body">
        {project === null && <div className="panel-hint">{t('Pick a project to search its files')}</div>}
        {project !== null && queryEmpty && <div className="panel-hint">{t('Type to search project files')}</div>}
        {error !== null && <div className="panel-hint find-error">{error}</div>}
        {project !== null && !queryEmpty && error === null && loading && hits.length === 0 && (
          <div className="panel-hint">{t('Searching…')}</div>
        )}
        {project !== null && !queryEmpty && error === null && !loading && !truncated && hits.length === 0 && (
          <div className="panel-hint">{t('No matches')}</div>
        )}
        {hits.map((hit, index) => (
          <button key={`${hit.path}:${hit.line}:${hit.column}:${index}`} type="button" className="find-hit" onClick={() => openHit(hit)}>
            <span className="find-path">{hit.path}</span>
            <span className="find-line">{hit.line}</span>
            <Preview hit={hit} />
          </button>
        ))}
        {truncated && <div className="panel-hint find-warn">{t('Search stopped early')}</div>}
      </div>
    </aside>
  )
}

function Preview({ hit }: { hit: ContentSearchHit }): React.JSX.Element {
  const start = Math.max(0, Math.min(hit.matchStart, hit.preview.length))
  const end = Math.max(start, Math.min(hit.matchEnd, hit.preview.length))
  return (
    <span className="find-preview">
      {hit.preview.slice(0, start)}
      <mark>{hit.preview.slice(start, end)}</mark>
      {hit.preview.slice(end)}
    </span>
  )
}
