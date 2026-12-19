import { useEffect, useRef, useState } from 'react'
import type { ProjectEntry } from '../../../../shared/ipc-contracts'
import { branchArg } from '../../../../shared/gitlab-mr'
import { useT } from '../../lib/i18n'
import { projectKey } from '../../stores/sessions'
import { useTabsStore } from '../../stores/tabs'
import { useGitLabStore } from '../../stores/gitlab'

const KNOWN_ERRORS = new Set([
  'glab failed',
  'Invalid request.',
  'Invalid repository.',
  'glab returned unexpected JSON',
  'glab did not return a merge request id'
])

type DialogValue = { project: ProjectEntry; repo: string }

export function CreateMrDialog(): React.JSX.Element | null {
  const dialog = useGitLabStore((s) => s.createDialog)
  if (dialog === null) return null
  const key = `${projectKey(dialog.project)}\0${dialog.repo}`
  return <CreateMrBox key={key} dialog={dialog} />
}

function CreateMrBox({ dialog }: { dialog: DialogValue }): React.JSX.Element {
  const t = useT()
  const repos = useGitLabStore((s) => s.repos)
  const [source, setSource] = useState<string | null>(null)
  const [branches, setBranches] = useState<string[]>([])
  const [target, setTarget] = useState('')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [draft, setDraft] = useState(false)
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [hint, setHint] = useState<string | null>(null)
  const titleTouched = useRef(false)

  const repoArg = dialog.repo.length > 0 ? dialog.repo : undefined
  const repoLabel =
    repos.find((entry) => entry.rel === dialog.repo)?.name ?? (dialog.repo.length > 0 ? dialog.repo : t('Repository'))

  useEffect(() => {
    let alive = true
    void (async () => {
      const [status, branchList, defaults] = await Promise.all([
        window.piwright.gitStatus(dialog.project, repoArg).catch(() => null),
        window.piwright.gitBranches(dialog.project, false, repoArg).catch(() => null),
        window.piwright.gitlabDefaultBranch(dialog.project, repoArg).catch(() => null)
      ])
      if (!alive) return
      const current =
        status !== null && status.ok && status.status !== null && !status.status.detached
          ? branchArg(status.status.branch ?? '')
          : null
      const local =
        branchList !== null && branchList.ok
          ? branchList.branches.flatMap((name) => {
              const arg = branchArg(name)
              return arg === null ? [] : [arg]
            })
          : []
      const fallback = defaults !== null && defaults.ok && defaults.branch !== null ? branchArg(defaults.branch) : null
      const options = fallback !== null && !local.includes(fallback) ? [fallback, ...local] : local
      setSource(current)
      setBranches(options)
      setTarget(fallback !== null && options.includes(fallback) ? fallback : (options[0] ?? ''))
      if (fallback === null && defaults !== null && !defaults.ok && defaults.error !== null) setHint(defaults.error)
      else if (status !== null && !status.ok && status.error !== null) setHint(status.error)
      setReady(true)
    })()
    return () => {
      alive = false
    }
  }, [dialog.project, repoArg])

  useEffect(() => {
    if (!ready || source === null || target.length === 0 || titleTouched.current) return
    let alive = true
    void (async () => {
      const result = await window.piwright
        .gitFirstCommitSubject(dialog.project, source, target, repoArg)
        .catch(() => null)
      if (!alive || titleTouched.current || result === null || !result.ok || result.subject === null) return
      const subject = result.subject
      setTitle((current) => (current.length === 0 ? subject : current))
    })()
    return () => {
      alive = false
    }
  }, [ready, source, target, dialog.project, repoArg])

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || busy) return
      event.preventDefault()
      useGitLabStore.getState().closeCreateDialog()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy])

  const close = (): void => {
    if (busy) return
    useGitLabStore.getState().closeCreateDialog()
  }

  const submit = async (): Promise<void> => {
    if (busy || source === null || target.length === 0 || title.trim().length === 0) return
    setBusy(true)
    setError(null)
    const result = await window.piwright
      .gitlabMrCreate(
        dialog.project,
        { sourceBranch: source, targetBranch: target, title: title.trim(), description, draft },
        repoArg
      )
      .catch(() => null)
    if (useGitLabStore.getState().createDialog === null) return
    if (result === null || !result.ok || result.iid === null) {
      setBusy(false)
      setError(result?.error ?? result?.stderr ?? 'glab failed')
      return
    }
    const iid = result.iid
    const createdTitle = title.trim()
    useGitLabStore.getState().closeCreateDialog()
    void useGitLabStore.getState().reloadMergeRequests(dialog.project)
    useTabsStore.getState().openTab(dialog.project, {
      kind: 'gitlab-mr',
      iid,
      title: createdTitle,
      ...(dialog.repo.length > 0 ? { repo: dialog.repo } : {})
    })
  }

  const shownError = error === null ? null : KNOWN_ERRORS.has(error) ? t(error) : error
  const shownHint = hint === null ? null : KNOWN_ERRORS.has(hint) ? t(hint) : hint
  const canSend = ready && !busy && source !== null && target.length > 0 && title.trim().length > 0

  return (
    <div
      className="files-rename-overlay"
      data-testid="gitlab-create-mr-dialog"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close()
      }}
    >
      <div className="files-rename-box gitlab-create-dialog" role="dialog" aria-modal="true" aria-labelledby="gitlab-create-title">
        <div className="files-rename-title" id="gitlab-create-title">
          {t('Create merge request')}
        </div>
        <label className="gitlab-create-field">
          <span>{t('Repository')}</span>
          <input readOnly value={repoLabel} data-testid="gitlab-create-repo" />
        </label>
        <label className="gitlab-create-field">
          <span>{t('Source branch')}</span>
          <input readOnly value={source ?? (ready ? t('No current branch') : '')} data-testid="gitlab-create-source" />
        </label>
        <label className="gitlab-create-field">
          <span>{t('Target branch')}</span>
          <select
            value={target}
            disabled={!ready || busy || branches.length === 0}
            data-testid="gitlab-create-target"
            onChange={(event) => setTarget(event.target.value)}
          >
            {branches.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label className="gitlab-create-field">
          <span>{t('Title')}</span>
          <input
            value={title}
            disabled={!ready || busy}
            data-testid="gitlab-create-title-input"
            onChange={(event) => {
              titleTouched.current = true
              setTitle(event.target.value)
            }}
          />
        </label>
        <label className="gitlab-create-field">
          <span>{t('Description')}</span>
          <textarea
            value={description}
            disabled={!ready || busy}
            data-testid="gitlab-create-description"
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <label className="push-dialog-check">
          <input
            type="checkbox"
            checked={draft}
            disabled={!ready || busy}
            data-testid="gitlab-create-draft"
            onChange={(event) => setDraft(event.target.checked)}
          />
          <span>{t('Draft')}</span>
        </label>
        {shownHint !== null && error === null && (
          <div className="panel-hint" data-testid="gitlab-create-hint">
            {shownHint}
          </div>
        )}
        {shownError !== null && (
          <pre className="gitlab-mr-error" data-testid="gitlab-create-error">
            {shownError}
          </pre>
        )}
        <div className="conflict-actions">
          <button type="button" disabled={busy} onClick={close}>
            {t('Cancel')}
          </button>
          <button type="button" className="primary" data-testid="gitlab-create-submit" disabled={!canSend} onClick={() => void submit()}>
            {t('Create')}
          </button>
        </div>
      </div>
    </div>
  )
}
