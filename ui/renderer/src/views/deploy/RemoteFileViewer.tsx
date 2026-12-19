/** Редактор файла внешнего хоста (Edit Remote File): клик по файлу в дереве панели
 *  «Внешний хост» читает его по SFTP (deploy:read-file), сохранение (Ctrl+S/авто)
 *  загружает файл обратно на сервер (deploy:write-file). Кэш содержимого — deploy-стор. */
import { useEffect, useMemo } from 'react'
import { FileEditor } from '../../components/FileEditor'
import { remoteFileKey, useDeployStore } from '../../stores/deploy'
import { useFilesStore } from '../../stores/files'
import { useSessionsStore } from '../../stores/sessions'
import { parentTabKey, type ProjectTab } from '../../stores/tabs'
import { useT } from '../../lib/i18n'
import type { DeployTargetEntry } from '../../../../shared/ipc-contracts'

export function RemoteFileViewer({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const path = tab.path ?? ''
  const connectionId = tab.connectionId ?? ''
  const key = remoteFileKey(connectionId, path)
  const state = useDeployStore((s) => s.remoteFiles[key])
  const wordWrap = useFilesStore((s) => s.wordWrap)
  const toggleWordWrap = useFilesStore((s) => s.toggleWordWrap)
  const settings = useSessionsStore((s) => s.settings)
  const target = useMemo<DeployTargetEntry | null>(
    () => settings?.projectDeployTargets[parentTabKey(tab.project)]?.find((x) => x.id === connectionId) ?? null,
    [settings, tab.project, connectionId]
  )

  useEffect(() => {
    if (target === null) return
    void useDeployStore.getState().openRemoteFile(target, path)
  }, [target, path])

  const retry = (): void => {
    if (target === null) return
    useDeployStore.getState().closeRemoteFile(target.id, path)
    void useDeployStore.getState().openRemoteFile(target, path)
  }

  const onSave = (value: string): void => {
    if (target === null) return
    void useDeployStore.getState().saveRemoteFile(target, path, value)
  }

  return (
    <div className="file-view">
      <div className="file-view-head">
        <span className="spacer" />
        <button className={`diff-mode${wordWrap ? ' active' : ''}`} title={t('Soft wrap long lines')} onClick={toggleWordWrap}>
          {t('Wrap')}
        </button>
      </div>
      {state?.error != null && (
        <div className="files-error">
          <span>{state.error}</span>
          <button className="icon" title={t('Refresh')} onClick={retry}>⟳</button>
        </div>
      )}
      <div className="file-body">
        {state === undefined || state.loading ? (
          <div className="db-tree-hint" style={{ paddingLeft: 12 }}>{t('loading…')}</div>
        ) : state.error === null ? (
          <FileEditor project={tab.project} path={path} content={state.content} wordWrap={wordWrap} onSave={onSave} scrollScope={`remote:${connectionId}`} />
        ) : null}
      </div>
    </div>
  )
}
