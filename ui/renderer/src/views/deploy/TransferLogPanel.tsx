/** Док «Журнал передачи файлов» (референс PHPStorm File Transfer): построчный журнал передач
 *  на внешний хост и обратно — автозагрузка, автоудаление, Upload/Download Here, Sync.
 *  Строки ошибок красным, фильтр Все/Ошибки/Успешные. Взаимоисключаем с терминалом и Историей Git. */
import { useEffect, useMemo, useRef } from 'react'
import { useTransferLogStore, type TransferFilter } from '../../stores/transfer-log'
import { persistPanel } from '../../stores/panels-prefs'
import { useT } from '../../lib/i18n'
import type { DeployJournalEntry } from '../../../../shared/ipc-contracts'

const FILTERS: { id: TransferFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'errors', label: 'Errors' },
  { id: 'success', label: 'Successful' }
]

/** [02.12.2026 8:12] — как в журнале PHPStorm (часы без ведущего нуля). */
function formatTs(ts: number): string {
  const d = new Date(ts)
  const day = String(d.getDate()).padStart(2, '0')
  const month = String(d.getMonth() + 1).padStart(2, '0')
  return `[${day}.${month}.${d.getFullYear()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}]`
}

/** Строка журнала в формате PHPStorm: Upload file '<local>' to '<remote>'. */
function lineText(entry: DeployJournalEntry): string {
  switch (entry.op) {
    case 'upload':
      return `Upload file '${entry.localPath}' to '${entry.remotePath}'`
    case 'download':
      return `Download file '${entry.remotePath}' to '${entry.localPath}'`
    case 'delete':
      return `Delete file '${entry.remotePath}'`
  }
}

function Row({ entry }: { entry: DeployJournalEntry }): React.JSX.Element {
  return (
    <div className={`tlog-row${entry.ok ? '' : ' error'}`}>
      <span className="tlog-ts">{formatTs(entry.ts)}</span>
      <span className="tlog-src" title={`${entry.project} · ${entry.target}`}>
        {entry.project} · {entry.target}
      </span>
      <span className="tlog-msg">{lineText(entry)}</span>
      {!entry.ok && <span className="tlog-err">{entry.error}</span>}
    </div>
  )
}

export function TransferLogPanel(): React.JSX.Element {
  const t = useT()
  const height = useTransferLogStore((s) => s.height)
  const entries = useTransferLogStore((s) => s.entries)
  const filter = useTransferLogStore((s) => s.filter)
  const listRef = useRef<HTMLDivElement | null>(null)
  const atBottomRef = useRef(true)

  const rows = useMemo(
    () => (filter === 'all' ? entries : entries.filter((e) => (filter === 'errors' ? !e.ok : e.ok))),
    [entries, filter]
  )

  // Автопрокрутка вниз на новых записях, пока пользователь стоит внизу журнала.
  useEffect(() => {
    const list = listRef.current
    if (list === null || !atBottomRef.current) return
    list.scrollTop = list.scrollHeight
  }, [rows])

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => useTransferLogStore.getState().setHeight(window.innerHeight - e.clientY)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('transferlog', { height: useTransferLogStore.getState().height })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'row-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const collapse = (): void => {
    useTransferLogStore.getState().toggleOpen()
    persistPanel('transferlog', { open: false })
  }

  return (
    <aside className="terminal-dock tlog-dock" style={{ height }}>
      <div className="terminal-resizer" onMouseDown={startResize} />
      <div className="tlog-head">
        <span className="tlog-title">{t('File Transfer')}</span>
        <div className="tlog-filters">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              className={`tlog-filter-btn${filter === f.id ? ' active' : ''}`}
              onClick={() => useTransferLogStore.getState().setFilter(f.id)}
            >
              {t(f.label)}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <button className="icon" title={t('Clear')} onClick={() => useTransferLogStore.getState().clear()}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 8.5h5.6l.7-8.5" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button className="term-new term-collapse" title={t('Collapse file transfer')} onClick={collapse}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      <div
        className="tlog-body"
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget
          atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
      >
        {rows.length === 0 ? (
          <div className="panel-hint">{t('No file transfers yet')}</div>
        ) : (
          rows.map((entry, i) => <Row key={`${entry.ts}-${i}`} entry={entry} />)
        )}
      </div>
    </aside>
  )
}
