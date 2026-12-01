/** Вкладка сравнения с внешним хостом (Sync With…, референс PHPStorm): двухпанельный список
 *  Name/Size/Date с обеих сторон, клик по ячейке операции циклит её (→/←/✕/—), дифф выбранного
 *  файла снизу. Фазы вкладки (бейдж + звук): сканирование — синяя пульсация, список готов —
 *  жёлтый, всё синхронизировано — зелёный. */
import { useEffect, useMemo, useState } from 'react'
import { DiffEditor } from '../../components/DiffEditor'
import { parentTabKey, tabId, type ProjectTab } from '../../stores/tabs'
import { useSessionsStore } from '../../stores/sessions'
import { useDeploySyncStore, type DeploySyncTabState } from '../../stores/deploy-sync'
import { useT } from '../../lib/i18n'
import type { DeployTargetEntry } from '../../../../shared/ipc-contracts'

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

const OP_ICON: Record<string, string> = { upload: '→', download: '←', 'delete-remote': '✕', 'delete-local': '✕', none: '—' }

/** rel строки от корня сравнения + удалённый путь строки. */
function rowPaths(state: DeploySyncTabState, rowPath: string): { rel: string; remote: string } {
  const rel = state.rootRel === '' ? rowPath : rowPath.slice(state.rootRel.length + 1)
  return { rel, remote: rel === '' ? state.remoteRoot : `${state.remoteRoot}/${rel}` }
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
    if (target === null || state === undefined || selectedRow === null || selectedRow.isDir) return
    let cancelled = false
    const { rel, remote } = rowPaths(state, selectedRow.path)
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
    <div className="deploy-sync">
      <div className="deploy-sync-head">
        <span className="diff-title" title={state.rootRel}>{state.rootRel === '' ? t('Whole project') : state.rootRel}</span>
        <span className="diff-title diff-sub" title={state.remoteRoot}>{state.remoteRoot}</span>
        <span className="spacer" />
        {state.error !== null && <span className="deploy-sync-error" title={state.error}>{state.error.split('\n')[0]}</span>}
        <span className="deploy-sync-phase">{phaseLabel}</span>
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
          <span title={t('Space — change operation, Enter — apply')}>⇄</span>
          <span>{t('Date')}</span>
          <span>{t('Size')}</span>
          <span>{t('Name')}</span>
        </div>
        {state.rows.length === 0 && <div className="panel-hint">{t('Nothing to sync')}</div>}
        {state.rows.map((row) => {
          const { rel } = rowPaths(state, row.path)
          const name = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel
          const op = state.ops[row.path] ?? 'none'
          const selected = state.selected === row.path
          return (
            <div
              key={row.path}
              className={`deploy-sync-row ${row.status}${selected ? ' selected' : ''}`}
              onClick={() => select(id, row.path)}
            >
              <span className="deploy-sync-name" title={rel}>{row.isDir ? '▸ ' : ''}{name}</span>
              <span>{formatSize(row.localSize)}</span>
              <span>{formatDate(row.localMtime)}</span>
              <span
                className={`deploy-sync-op op-${op}`}
                title={t('Click to change operation')}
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
              <span className="deploy-sync-name" title={rel}>{name}</span>
            </div>
          )
        })}
      </div>
      <div className="deploy-sync-diff">
        {selectedRow === null || selectedRow.isDir ? (
          <div className="panel-hint">{selectedRow !== null ? t('Folder — no diff') : t('Select a file to see the diff')}</div>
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
