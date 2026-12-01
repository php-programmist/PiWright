/** Сравнение файла внешнего хоста с локальной версией (Compare With Local Version):
 *  original — локальный файл по обратному маппингу, modified — файл на хосте (SFTP). */
import { useEffect, useMemo, useState } from 'react'
import { DiffEditor } from '../../components/DiffEditor'
import { reverseMapDeployPath } from '../../../../shared/deploy-paths'
import { useSessionsStore } from '../../stores/sessions'
import { parentTabKey, type ProjectTab } from '../../stores/tabs'
import { useT } from '../../lib/i18n'
import type { DeployTargetEntry } from '../../../../shared/ipc-contracts'

export function RemoteDiffTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const path = tab.path ?? ''
  const connectionId = tab.connectionId ?? ''
  const settings = useSessionsStore((s) => s.settings)
  const target = useMemo<DeployTargetEntry | null>(
    () => settings?.projectDeployTargets[parentTabKey(tab.project)]?.find((x) => x.id === connectionId) ?? null,
    [settings, tab.project, connectionId]
  )
  const rel = target !== null ? reverseMapDeployPath(target.mappings, path) : null
  const [local, setLocal] = useState<{ content: string; error: string | null }>({ content: '', error: null })
  const [remote, setRemote] = useState<{ content: string; error: string | null }>({ content: '', error: null })
  const [sideBySide, setSideBySide] = useState(true)

  useEffect(() => {
    if (target === null || rel === null) return
    let cancelled = false
    void (async () => {
      const localResult = await window.piwright.filesRead(tab.project, rel)
      if (!cancelled) {
        setLocal(localResult.ok ? { content: localResult.content, error: null } : { content: '', error: localResult.error ?? 'Failed to read local file' })
      }
      const remoteResult = await window.piwright.deployReadFile(target, path)
      if (!cancelled) {
        setRemote(remoteResult.ok ? { content: remoteResult.content, error: null } : { content: '', error: remoteResult.error ?? 'Failed to read remote file' })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [target, rel, path, tab.project])

  const name = path.slice(path.lastIndexOf('/') + 1)

  return (
    <div className="diff-overlay">
      <div className="diff-head">
        <span className="diff-title" title={path}>{name}</span>
        <span className="diff-title diff-sub" title={rel ?? ''}>{rel !== null && rel.length > 0 ? rel : t('Whole project')}</span>
        <span className="spacer" />
        <button className={`diff-mode${sideBySide ? '' : ' active'}`} title={t('Unified diff')} onClick={() => setSideBySide(false)}>
          {t('Unified')}
        </button>
        <button className={`diff-mode${sideBySide ? ' active' : ''}`} title={t('Side-by-side diff')} onClick={() => setSideBySide(true)}>
          {t('Split')}
        </button>
      </div>
      <div className="diff-body">
        {local.error !== null || remote.error !== null ? (
          <div className="panel-hint">{local.error ?? remote.error}</div>
        ) : (
          <DiffEditor path={path} original={local.content} modified={remote.content} sideBySide={sideBySide} />
        )}
      </div>
    </div>
  )
}
