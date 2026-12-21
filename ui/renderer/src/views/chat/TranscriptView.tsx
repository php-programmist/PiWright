/** Транскрипт сессии субагента вместо чата: ленивое чтение JSONL без запуска pi,
 *  кнопка «назад к родителю». Перезмонтируется по key={path} при смене сессии. */
import { useEffect, useRef, useState } from 'react'
import { EntryView } from './ChatView'
import { useFeedWindow } from './useFeedWindow'
import { transcriptEntries } from '../../stores/chat'
import type { Entry } from '../../stores/chat'
import { tabId, useTabsStore, parentTabKey } from '../../stores/tabs'
import { useErrorToastsStore } from '../../stores/error-toasts'
import { useSessionsStore } from '../../stores/sessions'
import { useLang, useT } from '../../lib/i18n'
import type { ProjectEntry, SessionSummary } from '../../../../shared/ipc-contracts'

const noopAnswer = (): void => {}

export function TranscriptView({ project, summary }: { project: ProjectEntry; summary: SessionSummary }): React.JSX.Element {
  const t = useT()
  const lang = useLang()
  const closeTranscript = (): void => {
    useTabsStore.getState().closeTab(project, tabId({ kind: 'transcript', path: summary.path }))
  }
  const openChat = async (): Promise<void> => {
    const result = await window.piwright.openSession(project, summary.path, summary.title)
    if (!result.ok) {
      if (result.error !== null) useErrorToastsStore.getState().push(result.error)
      return
    }
    useTabsStore.getState().setActiveProject(parentTabKey(project))
    useTabsStore.getState().activateSession(project)
    useSessionsStore.getState().setActive(result.hostId)
  }
  const [entries, setEntries] = useState<Entry[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const transcriptRef = useRef<HTMLElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const feed = useFeedWindow(entries ?? [], transcriptRef)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const result = await window.piwright.sessionTranscript(project, summary.path)
      if (cancelled) return
      if (!result.ok) {
        setError(result.error ?? t('Transcript failed to load'))
        setEntries([])
        return
      }
      setEntries(transcriptEntries(result.events))
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, summary.path])

  useEffect(() => {
    if (entries === null) return
    bottomRef.current?.scrollIntoView({ behavior: 'auto' })
  }, [entries])

  const loaded = entries !== null && error === null && entries.length > 0
  return (
    <>
      <header className="header">
        <button className="icon" title={t('Back to parent session')} onClick={closeTranscript}>←</button>
        <button className="icon" title={t('Open in chat')} onClick={() => void openChat()}>
          <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M7 4.5v15l13-7.5z" fill="currentColor" />
          </svg>
        </button>
        <span className="state">{summary.title}</span>
        <span className="ext-status">
          {new Date(summary.lastActivityEpochMs).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-US', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit'
          })}
        </span>
        <span className="spacer" />
      </header>
      <main className="transcript" ref={transcriptRef} onScroll={feed.handleScroll}>
        {entries === null && <div className="panel-hint">{t('loading…')}</div>}
        {error !== null && <div className="error entry-error">{error}</div>}
        {entries !== null && error === null && entries.length === 0 && (
          <div className="panel-hint">{t('no past sessions')}</div>
        )}
        {loaded &&
          entries.slice(feed.windowStart).map((entry) => (
            <EntryView key={entry.id} entry={entry} project={project} onAnswer={noopAnswer} />
          ))}
        <div ref={bottomRef} />
      </main>
    </>
  )
}
