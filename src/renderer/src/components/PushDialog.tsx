/** Диалог push одной ветки: коммиты диапазона и теги на них. Коммитов нет — локальные
 *  теги, которых нет на remote, и push только их. Галка тегов выключена. Force — то же окно плюс предупреждение. */
import { useEffect, useRef, useState } from 'react'
import { useGitStore } from '../stores/git'
import { useCenterProject } from '../stores/tabs'
import { projectKey } from '../stores/sessions'
import { useT } from '../lib/i18n'
import type { GitPushPreviewResult, ProjectEntry } from '../../../shared/ipc-contracts'
import { canConfirmPush, showDialogForcePush } from './push-confirm'

type PushDialogValue = {
  project: ProjectEntry
  repo: string
  branch: string | null
  forceWithLease: boolean
}

export function PushDialog(): React.JSX.Element | null {
  const project = useCenterProject()
  const dialog = useGitStore((s) => s.pushDialog)

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return
      if (e.key !== 'k' && e.key !== 'K') return
      if (e.repeat || project === null) return
      e.preventDefault()
      if (useGitStore.getState().pushDialog !== null) return
      void (async () => {
        const git = useGitStore.getState()
        if (git.projectKey !== projectKey(project) || git.status === null) {
          if (git.projectKey !== projectKey(project)) git.setProject(project)
          await useGitStore.getState().refresh(project)
        } else {
          const repo = git.repo.length > 0 ? git.repo : undefined
          const status = await window.piwright.gitStatus(project, repo)
          if (projectKey(project) !== useGitStore.getState().projectKey) return
          if (!status.ok || status.status === null) return
          useGitStore.setState({ status: status.status })
        }
        const after = useGitStore.getState()
        if (after.pushDialog !== null) return
        if (after.status === null || after.status.detached || after.status.branch === null) return
        void after.push(project)
      })()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [project])

  if (dialog === null) return null
  const key = `${projectKey(dialog.project)}\0${dialog.repo}\0${dialog.branch ?? ''}\0${dialog.forceWithLease ? '1' : '0'}`
  return <PushDialogBox key={key} dialog={dialog} />
}

function PushDialogBox({ dialog }: { dialog: PushDialogValue }): React.JSX.Element {
  const busy = useGitStore((s) => s.busy)
  const error = useGitStore((s) => s.error)
  const t = useT()
  const [preview, setPreview] = useState<GitPushPreviewResult | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [pushTags, setPushTags] = useState(false)
  const pushButtonRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let cancelled = false
    const repo = dialog.repo.length > 0 ? dialog.repo : undefined
    void window.piwright.gitPushPreview(dialog.project, dialog.branch ?? undefined, repo).then((result) => {
      if (cancelled) return
      setPreview(result)
      if (!result.ok) setLoadError(result.error)
    })
    return () => {
      cancelled = true
    }
  }, [dialog])

  useEffect(() => {
    if (preview?.ok && preview.commits.length > 0) pushButtonRef.current?.focus()
  }, [preview])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || useGitStore.getState().busy) return
      e.preventDefault()
      e.stopImmediatePropagation()
      useGitStore.setState({ pushDialog: null })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const close = (): void => {
    if (useGitStore.getState().busy) return
    useGitStore.setState({ pushDialog: null })
  }
  const branchLabel = dialog.branch ?? 'HEAD'
  const tags = preview?.ok ? preview.tags : []
  const tagsOnly = preview?.ok === true && preview.commits.length === 0 && preview.upstream !== null
  const canPush = canConfirmPush(preview, busy, pushTags)
  const showForce = showDialogForcePush(dialog.forceWithLease, dialog.branch, preview)
  const canForce = showForce && canPush && !tagsOnly && preview?.upstream !== null

  return (
    <div
      className="files-rename-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="files-rename-box push-dialog" role="dialog" aria-modal="true">
        <div className="conflict-title">
          <span>{dialog.forceWithLease ? t('Force push') : t('Push')}</span>
          <span className="conflict-op">
            {preview === null
              ? branchLabel
              : preview.upstream !== null
                ? t('{branch} → {upstream}', { branch: branchLabel, upstream: preview.upstream })
                : t('New upstream {upstream}', { upstream: `origin/${branchLabel}` })}
          </span>
        </div>
        {dialog.forceWithLease && (
          <div className="push-dialog-warn">{t('Force push with lease may overwrite commits on the remote.')}</div>
        )}
        {loadError !== null && <div className="push-dialog-warn">{loadError}</div>}
        {error !== null && <div className="push-dialog-warn">{error}</div>}
        {preview === null && loadError === null && <div className="panel-hint">{t('loading…')}</div>}
        {preview?.ok && (
          <>
            <div className="push-dialog-label">{t('Commits to push ({count})', { count: preview.commitCount })}</div>
            {preview.commits.length === 0 && <div className="panel-hint">{t('Nothing to push')}</div>}
            <div className="push-dialog-list">
              {preview.commits.map((c) => (
                <div key={c.hash} className="push-commit" title={`${c.hash} ${c.author}`}>
                  <span className="push-commit-hash">{c.hash.slice(0, 7)}</span>
                  <span className="push-commit-subject">{c.subject}</span>
                </div>
              ))}
            </div>
            {preview.commitCount > preview.commits.length && (
              <div className="panel-hint">
                {t('Showing latest {shown} of {count}', { shown: preview.commits.length, count: preview.commitCount })}
              </div>
            )}
            <div className="push-dialog-label">{t('Tags')}</div>
            {tags.length === 0 && (
              <div className="panel-hint">{t(tagsOnly ? 'No local tags to push' : 'No tags on these commits')}</div>
            )}
            <div className="push-dialog-tags">
              {tags.map((tag) => (
                <div key={tag.name} className="push-dialog-tag" title={tag.hash}>
                  {tag.name}
                </div>
              ))}
            </div>
            <label className="push-dialog-check">
              <input
                type="checkbox"
                checked={pushTags && tags.length > 0}
                disabled={busy || tags.length === 0}
                onChange={(e) => setPushTags(e.target.checked)}
              />
              <span>{t('Push these tags')}</span>
            </label>
          </>
        )}
        <div className="conflict-actions">
          <button disabled={busy} onClick={close}>
            {t('Cancel')}
          </button>
          {showForce && (
            <button
              className="danger"
              disabled={!canForce}
              title={t('Force push with lease may overwrite commits on the remote.')}
              onClick={() =>
                void useGitStore.getState().confirmPush(
                  pushTags ? tags.map((tag) => tag.name) : [],
                  tagsOnly && pushTags,
                  true
                )
              }
            >
              {t('Force push')}
            </button>
          )}
          <button
            ref={pushButtonRef}
            className="primary"
            disabled={!canPush}
            onClick={() =>
              void useGitStore.getState().confirmPush(pushTags ? tags.map((tag) => tag.name) : [], tagsOnly && pushTags)
            }
          >
            {dialog.forceWithLease ? t('Force push') : t('Push')}
          </button>
        </div>
      </div>
    </div>
  )
}
