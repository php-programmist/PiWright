/** Вкладка сравнения с внешним хостом (Sync With…, референс PHPStorm): двухпанельный список
 *  Name/Size/Date с обеих сторон, клик по ячейке операции циклит её (→/←/✕/—), дифф выбранного
 *  файла снизу. Фазы вкладки (бейдж + звук): сканирование — синяя пульсация, список готов —
 *  жёлтый, всё синхронизировано — зелёный. */
import { Fragment, useEffect, useMemo, useState } from 'react'
import { DiffEditor } from '../../components/DiffEditor'
import { parentTabKey, tabId, type ProjectTab } from '../../stores/tabs'
import { useSessionsStore } from '../../stores/sessions'
import { useDeploySyncStore, type DeploySyncTabState } from '../../stores/deploy-sync'
import { useT } from '../../lib/i18n'
import type { DeployCompareRow, DeploySyncOp, DeployTargetEntry } from '../../../../shared/ipc-contracts'

function formatSize(size: number | null): string {
  if (size === null) return ''
  if (size < 1024) return String(size)
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  return `${(size / (1024 * 1024)).toFixed(1)} MB`
}

function formatDate(mtimeMs: number | null): string {
  if (mtimeMs === null || mtimeMs === 0) return ''
  return new Date(mtimeMs).toLocaleString()
}

const OP_ICON: Record<DeploySyncOp, React.JSX.Element> = {
  upload: (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 8h10M9 4.5 12.5 8 9 11.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  download: (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13.5 8h-10M7 4.5 3.5 8 7 11.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ),
  'delete-remote': (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ),
  'delete-local': (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 4l8 8M12 4l-8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  ),
  none: (
    <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 8h9" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

const OP_TITLE: Record<DeploySyncOp, string> = {
  upload: 'Upload to server',
  download: 'Download from server',
  'delete-remote': 'Delete on server',
  'delete-local': 'Delete locally',
  none: 'No operation'
}

/** rel строки от корня сравнения + удалённый путь строки. */
function rowPaths(state: DeploySyncTabState, rowPath: string): { rel: string; remote: string } {
  const rel = state.rootRel === '' ? rowPath : rowPath.slice(state.rootRel.length + 1)
  return { rel, remote: rel === '' ? state.remoteRoot : `${state.remoteRoot}/${rel}` }
}

const FOLDER_ICON = (
  <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M1.5 3.5h4.2l1.6 2h7.2v7.2H1.5v-9.2Z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
  </svg>
)

/** Файлы сгруппированы по папкам: корень без шапки, затем шапка каждой папки с её файлами. */
function groupByDir(state: DeploySyncTabState): [string, DeployCompareRow[]][] {
  const map = new Map<string, DeployCompareRow[]>()
  for (const row of state.rows) {
    const { rel } = rowPaths(state, row.path)
    const dir = rel.includes('/') ? `${rel.slice(0, rel.lastIndexOf('/'))}/` : ''
    const list = map.get(dir)
    if (list !== undefined) list.push(row)
    else map.set(dir, [row])
  }
  return [...map.entries()].sort((a, b) => (a[0] === '' ? -1 : b[0] === '' ? 1 : a[0].localeCompare(b[0])))
}

export function DeploySyncTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const id = tabId(tab)
  const relPath = tab.path ?? ''
  const connectionId = tab.connectionId ?? ''
  const settings = useSessionsStore((s) => s.settings)
  const target = useMemo<DeployTargetEntry | null>(
    () => settings?.projectDeployTargets[parentTabKey(tab.project)]?.find((x) => x.id === connectionId) ?? null,
    [settings, tab.project, connectionId]
  )
  const state = useDeploySyncStore((s) => s.byTab[id])
  const select = useDeploySyncStore((s) => s.select)
  const cycleOp = useDeploySyncStore((s) => s.cycleOp)
  const [sideBySide, setSideBySide] = useState(true)
  const [diff, setDiff] = useState<{ local: string; remote: string; error: string | null }>({ local: '', remote: '', error: null })

  useEffect(() => {
    if (state === undefined && target !== null) {
      void useDeploySyncStore.getState().start(tab.project, target, relPath, id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state === undefined, target])

  const selectedRow = state?.rows.find((r) => r.path === state.selected) ?? null

  useEffect(() => {
    if (target === null || state === undefined || selectedRow === null) return
    let cancelled = false
    const { remote } = rowPaths(state, selectedRow.path)
    void (async () => {
      const [localResult, remoteResult] = await Promise.all([
        selectedRow.status === 'remote-only' ? Promise.resolve({ ok: true, content: '', error: null }) : window.piwright.filesRead(tab.project, selectedRow.path),
        selectedRow.status === 'local-only' ? Promise.resolve({ ok: true, content: '', error: null }) : window.piwright.deployReadFile(target, remote)
      ])
      if (cancelled) return
      const error = !localResult.ok ? localResult.error ?? 'Failed to read local file' : !remoteResult.ok ? remoteResult.error ?? 'Failed to read remote file' : null
      setDiff({ local: localResult.ok ? localResult.content : '', remote: remoteResult.ok ? remoteResult.content : '', error })
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state?.selected, state?.rows, target])

  if (target === null) {
    return <div className="panel-hint">{t('Deployment target not found')}</div>
  }
  if (state === undefined) {
    return <div className="panel-hint">{t('loading…')}</div>
  }

  const phaseLabel =
    state.phase === 'scanning' ? t('Scanning…')
    : state.phase === 'applying' ? t('Synchronizing…')
    : state.phase === 'done' ? t('Sync complete')
    : state.phase === 'error' ? t('Sync failed')
    : ''

  const pendingCount = state.rows.filter((r) => (state.ops[r.path] ?? 'none') !== 'none').length

  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (state.phase !== 'ready' || selectedRow === null) return
    if (e.key === ' ') {
      e.preventDefault()
      cycleOp(id, selectedRow)
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      void useDeploySyncStore.getState().apply(tab.project, target, id)
    }
  }

  return (
    <div className="deploy-sync-view">
      <div className="deploy-sync-head">
        <span className="diff-title" title={state.rootRel}>{state.rootRel === '' ? t('Whole project') : state.rootRel}</span>
        <span className="diff-title diff-sub" title={state.remoteRoot}>{state.remoteRoot}</span>
        <span className="spacer" />
        {state.error !== null && <span className="deploy-sync-error" title={state.error}>{state.error.split('\n')[0]}</span>}
        <span className="deploy-sync-phase">{phaseLabel}</span>
        <span className="deploy-sync-legend" title={t('Folder rows only group files — sync runs on files')}>
          <span className="deploy-sync-legend-item"><span className="legend-dot local-only" />{t('Missing on server')}</span>
          <span className="deploy-sync-legend-item"><span className="legend-dot remote-only" />{t('Missing locally')}</span>
          <span className="deploy-sync-legend-item"><span className="legend-dot differ" />{t('Different')}</span>
        </span>
        <button
          className="diff-mode"
          title={t('Refresh')}
          disabled={state.phase === 'scanning' || state.phase === 'applying'}
          onClick={() => void useDeploySyncStore.getState().refresh(tab.project, target, id)}
        >
          {t('Refresh')}
        </button>
        <button
          className="diff-mode active"
          title={t('Apply selected operations')}
          disabled={state.phase !== 'ready' || pendingCount === 0}
          onClick={() => void useDeploySyncStore.getState().apply(tab.project, target, id)}
        >
          {t('Apply')} ({pendingCount})
        </button>
      </div>
      <div className="deploy-sync-list" tabIndex={0} onKeyDown={onKeyDown}>
        <div className="deploy-sync-row deploy-sync-header">
          <span>{t('Name')}</span>
          <span>{t('Size')}</span>
          <span>{t('Date')}</span>
          <span className="deploy-sync-op" title={t('Space — change operation, Enter — apply')}>
            <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M2 5.5h8.5M8 3l2.5 2.5L8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M14 10.5H5.5M8 13 5.5 10.5 8 8" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <span>{t('Date')}</span>
          <span>{t('Size')}</span>
          <span>{t('Name')}</span>
        </div>
        {state.rows.length === 0 && <div className="panel-hint">{t('Nothing to sync')}</div>}
        {groupByDir(state).map(([dir, rows]) => (
          <Fragment key={dir === '' ? '__root__' : dir}>
            {dir !== '' && (
              <div className="deploy-sync-row deploy-sync-dir">
                <span className="deploy-sync-name" title={dir}>
                  {FOLDER_ICON}
                  {dir}
                </span>
                <span />
                <span />
                <span />
                <span />
                <span />
                <span />
              </div>
            )}
            {rows.map((row) => {
              const { rel } = rowPaths(state, row.path)
              const name = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel
              // Имя показывается только на стороне, где файл есть (как в PHPStorm).
              const localName = row.status === 'remote-only' ? '' : name
              const remoteName = row.status === 'local-only' ? '' : name
              const op = state.ops[row.path] ?? 'none'
              const selected = state.selected === row.path
              return (
                <div
                  key={row.path}
                  className={`deploy-sync-row ${row.status}${selected ? ' selected' : ''}`}
                  onClick={() => select(id, row.path)}
                >
                  <span className="deploy-sync-name" title={localName}>{localName}</span>
                  <span>{formatSize(row.localSize)}</span>
                  <span>{formatDate(row.localMtime)}</span>
                  <span
                    className={`deploy-sync-op op-${op}`}
                    title={`${t(OP_TITLE[op])} — ${t('Click to change operation')}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      select(id, row.path)
                      cycleOp(id, row)
                    }}
                  >
                    {OP_ICON[op]}
                  </span>
                  <span>{formatDate(row.remoteMtime)}</span>
                  <span>{formatSize(row.remoteSize)}</span>
                  <span className="deploy-sync-name" title={remoteName}>{remoteName}</span>
                </div>
              )
            })}
          </Fragment>
        ))}
      </div>
      <div className="deploy-sync-diff">
        {selectedRow === null ? (
          <div className="panel-hint">{t('Select a file to see the diff')}</div>
        ) : diff.error !== null ? (
          <div className="panel-hint">{diff.error}</div>
        ) : (
          <>
            <div className="deploy-sync-diff-head">
              <span className="diff-title">{selectedRow.path}</span>
              <span className="spacer" />
              <button className={`diff-mode${sideBySide ? '' : ' active'}`} title={t('Unified diff')} onClick={() => setSideBySide(false)}>
                {t('Unified')}
              </button>
              <button className={`diff-mode${sideBySide ? ' active' : ''}`} title={t('Side-by-side diff')} onClick={() => setSideBySide(true)}>
                {t('Split')}
              </button>
            </div>
            <div className="deploy-sync-diff-body">
              <DiffEditor path={selectedRow.path} original={diff.local} modified={diff.remote} sideBySide={sideBySide} />
            </div>
          </>
        )}
      </div>
    </div>
  )
}
