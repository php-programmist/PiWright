import { useEffect, useRef, useState } from 'react'
import { advancedFlag } from '../../../../shared/advanced'
import { pipelineAwaitsChecks } from '../../../../shared/gitlab-mr'
import type { GitLabMrComment, GitLabMrDetail, GitLabMrDiffFile, GitLabMrViewResult } from '../../../../shared/gitlab-mr'
import type { GitLabMrPipeline } from '../../../../shared/gitlab-lists'
import { useT } from '../../lib/i18n'
import { useGitStore } from '../../stores/git'
import { refreshOpenGitLog } from '../../stores/refresh-open-git-log'
import { useGitLabTabLoadStore } from '../../stores/gitlab-tab-load'
import { openMrFileDiff } from '../../stores/mr-diff'
import { projectKey, useSessionsStore } from '../../stores/sessions'
import { tabId, useTabsStore, type ProjectTab } from '../../stores/tabs'
import { GITLAB_TAB_FRESH_MS, readMr, readMrDiff, refreshPlan, writeMr, writeMrDiff } from './gitlab-tab-cache'
import { PipelineStages } from './PipelineStages'

const PIPELINE_STATUSES = new Set([
  'success',
  'failed',
  'running',
  'pending',
  'canceled',
  'cancelled',
  'skipped',
  'manual',
  'created',
  'preparing',
  'scheduled',
  'waiting_for_resource'
])

const KNOWN_ERRORS = new Set(['glab failed', 'Invalid request.', 'Invalid repository.', 'Checkout and diff are disabled.'])

function statusClass(status: string): string {
  return PIPELINE_STATUSES.has(status) ? status.replaceAll('_', '-') : 'unknown'
}

function httpUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function commentPlace(comment: GitLabMrComment): string | null {
  if (comment.file === null) return null
  return comment.line !== null ? `${comment.file}:${comment.line}` : comment.file
}

function viewFields(result: GitLabMrViewResult): {
  detail: GitLabMrDetail | null
  comments: GitLabMrComment[]
  commentsError: string | null
  error: string | null
  pipelines: GitLabMrPipeline[]
} {
  if (!result.ok || result.detail === null) {
    return { detail: null, comments: [], commentsError: null, error: result.error ?? 'glab failed', pipelines: [] }
  }
  return { detail: result.detail, comments: result.comments, commentsError: result.commentsError, error: null, pipelines: result.pipelines }
}

function showError(text: string | null, translate: (key: string) => string): string | null {
  if (text === null) return null
  return KNOWN_ERRORS.has(text) ? translate(text) : text
}

export function GitLabMrTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const iid = tab.iid
  const scope = `${tab.project.kind}\0${tab.project.dir}\0${tab.project.serverId ?? ''}\0${tab.repo ?? ''}\0${iid ?? ''}`
  const [hydrated] = useState<{ scope: string; detail: GitLabMrDetail | null; comments: GitLabMrComment[]; commentsError: string | null; error: string | null; pipelines: GitLabMrPipeline[] } | null>(() => {
    const cached = readMr(scope, Date.now())
    return cached === null ? null : { scope, ...cached }
  })
  const [loadedScope, setLoadedScope] = useState<string | null>(hydrated?.scope ?? null)
  const [detail, setDetail] = useState<GitLabMrDetail | null>(hydrated?.detail ?? null)
  const [comments, setComments] = useState<GitLabMrComment[]>(hydrated?.comments ?? [])
  const [commentsError, setCommentsError] = useState<string | null>(hydrated?.commentsError ?? null)
  const [error, setError] = useState<string | null>(hydrated?.error ?? null)
  const [pipelines, setPipelines] = useState<GitLabMrPipeline[]>(hydrated?.pipelines ?? [])
  const [notice, setNotice] = useState<{ scope: string; text: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState('')
  const [diffFiles, setDiffFiles] = useState<GitLabMrDiffFile[] | null>(() => readMrDiff(scope))
  const [mergeScope, setMergeScope] = useState<string | null>(null)
  const localMr = useSessionsStore((s) => {
    const settings = s.settings
    if (settings === null) return false
    return advancedFlag(settings, tab.project, 'gitlabEnabled') && advancedFlag(settings, tab.project, 'gitlabCheckoutDiff')
  })
  const [squash, setSquash] = useState(false)
  const [removeSource, setRemoveSource] = useState(false)
  const [mergeAuto, setMergeAuto] = useState(false)
  const [hiddenError, setHiddenError] = useState<string | null>(null)
  const alive = useRef(true)
  const loadGen = useRef(0)
  const busyRef = useRef(false)
  const armRef = useRef<(waitMs: number) => void>(() => {})
  const paramsRef = useRef({ project: tab.project, repo: tab.repo })
  useEffect(() => {
    paramsRef.current = { project: tab.project, repo: tab.repo }
    busyRef.current = busy
  }, [tab.project, tab.repo, busy])
  const current = loadedScope === scope
  const mergeOpen = mergeScope === scope
  const shownDetail = current ? detail : null
  const actionable = shownDetail !== null && shownDetail.state !== 'merged' && shownDetail.state !== 'closed'
  const shownComments = current ? comments : []
  const shownCommentsError = current ? showError(commentsError, t) : null
  const shownPipelines = current ? pipelines : []
  const widget = shownPipelines.find((pipeline) => pipeline.id === shownDetail?.pipelineId) ?? shownPipelines[0] ?? null
  const shownError = iid === undefined ? t('Invalid request.') : current ? showError(error, t) : null
  const banner = shownError !== null && shownError !== hiddenError ? shownError : null
  const shownNotice = notice !== null && notice.scope === scope ? notice.text : null
  const loading = iid !== undefined && !current

  const tabKey = tabId(tab)
  useEffect(() => {
    useGitLabTabLoadStore.getState().setLoading(tabKey, loading)
    return () => useGitLabTabLoadStore.getState().setLoading(tabKey, false)
  }, [tabKey, loading])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (iid === undefined) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let ticket = -1
    const arm = (waitMs: number): void => {
      if (stopped) return
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(() => void fetchAuto(), waitMs)
    }
    const fetchAuto = async (): Promise<void> => {
      if (stopped) return
      if (busyRef.current) {
        arm(GITLAB_TAB_FRESH_MS)
        return
      }
      ticket = ++loadGen.current
      const result = await window.piwright.gitlabMrView(paramsRef.current.project, iid, paramsRef.current.repo)
      if (stopped || ticket !== loadGen.current) return
      const fields = viewFields(result)
      writeMr(scope, fields, Date.now())
      setLoadedScope(scope)
      setDetail(fields.detail)
      setComments(fields.comments)
      setCommentsError(fields.commentsError)
      setError(fields.error)
      setPipelines(fields.pipelines)
      arm(GITLAB_TAB_FRESH_MS)
    }
    armRef.current = arm
    const now = Date.now()
    const cached = readMr(scope, now)
    const plan = refreshPlan(cached === null ? null : cached.at, now)
    if (plan.fetchNow) void fetchAuto()
    else arm(plan.waitMs)
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      armRef.current = () => {}
      if (loadGen.current === ticket) loadGen.current += 1
    }
  }, [iid, scope])

  useEffect(() => {
    if (!mergeOpen) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || busy) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setMergeScope(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mergeOpen, busy])

  const acceptView = (result: GitLabMrViewResult): void => {
    const fields = viewFields(result)
    writeMr(scope, fields, Date.now())
    setLoadedScope(scope)
    setDetail(fields.detail)
    setComments(fields.comments)
    setCommentsError(fields.commentsError)
    setError(fields.error)
    setPipelines(fields.pipelines)
  }

  const reload = async (): Promise<void> => {
    if (iid === undefined) return
    const ticket = ++loadGen.current
    const result = await window.piwright.gitlabMrView(tab.project, iid, tab.repo)
    if (!alive.current || ticket !== loadGen.current) return
    acceptView(result)
    armRef.current(GITLAB_TAB_FRESH_MS)
  }

  const openMerge = (): void => {
    if (!actionable || busy) return
    setSquash(false)
    setRemoveSource(false)
    setMergeAuto(pipelineAwaitsChecks(shownDetail?.pipelineStatus ?? null))
    setMergeScope(scope)
  }

  const runMerge = async (): Promise<void> => {
    if (!actionable || iid === undefined || busy) return
    setBusy(true)
    setError(null)
    const result = await window.piwright.gitlabMrMerge(
      tab.project,
      iid,
      { squash, removeSourceBranch: removeSource, autoMerge: mergeAuto },
      tab.repo
    )
    if (!alive.current) return
    setBusy(false)
    setMergeScope(null)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    const stdout = result.stdout.trim()
    setNotice({ scope, text: stdout.length > 0 ? stdout : t('Merge requested') })
    await reload()
  }

  const runCancelAutoMerge = async (): Promise<void> => {
    if (!actionable || iid === undefined || busy) return
    setBusy(true)
    setError(null)
    const result = await window.piwright.gitlabMrCancelAutoMerge(tab.project, iid, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    setNotice(null)
    await reload()
  }

  const syncGitBranch = async (): Promise<void> => {
    const repo = tab.repo ?? ''
    const git = useGitStore.getState()
    if (git.projectKey !== projectKey(tab.project)) return
    if (git.repo !== repo) await git.setRepo(tab.project, repo)
    else {
      git.closeFile()
      await git.refresh(tab.project)
    }
  }

  const runCheckout = async (): Promise<void> => {
    if (iid === undefined || busy || !localMr) return
    setBusy(true)
    setError(null)
    const result = await window.piwright.gitlabMrCheckout(tab.project, iid, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    const stdout = result.stdout.trim()
    setNotice({ scope, text: stdout.length > 0 ? stdout : t('Checked out') })
    await syncGitBranch()
    refreshOpenGitLog(tab.project, tab.repo ?? '')
  }

  const runDiff = async (): Promise<void> => {
    if (iid === undefined || busy || !localMr) return
    setBusy(true)
    setError(null)
    const result = await window.piwright.gitlabMrDiff(tab.project, iid, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? 'glab failed')
      return
    }
    setDiffFiles(result.files)
    writeMrDiff(scope, result.files)
  }

  const openPatch = (file: GitLabMrDiffFile): void => {
    if (iid === undefined || diffFiles === null) return
    openMrFileDiff(tab.project, tab.repo, iid, file, diffFiles)
  }

  const runApprove = async (): Promise<void> => {
    if (!actionable || iid === undefined || busy) return
    setBusy(true)
    setError(null)
    const result = await window.piwright.gitlabMrApprove(tab.project, iid, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    const stdout = result.stdout.trim()
    setNotice({ scope, text: stdout.length > 0 ? stdout : t('Approved') })
    await reload()
  }

  const runComment = async (): Promise<void> => {
    const message = draft.trim()
    if (iid === undefined || busy || message.length === 0) return
    setBusy(true)
    setError(null)
    const result = await window.piwright.gitlabMrComment(tab.project, iid, message, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    setDraft('')
    const stdout = result.stdout.trim()
    setNotice({ scope, text: stdout.length > 0 ? stdout : t('Comment posted') })
    await reload()
  }

  const openPipeline = (): void => {
    if (shownDetail?.pipelineId == null) return
    useTabsStore.getState().openTab(tab.project, {
      kind: 'gitlab-pipeline',
      pipelineId: shownDetail.pipelineId,
      title: shownDetail.pipelineRef ?? undefined,
      ...(tab.repo !== undefined && tab.repo.length > 0 ? { repo: tab.repo } : {})
    })
  }

  const openPipelineTab = (id: number): void => {
    useTabsStore.getState().openTab(tab.project, {
      kind: 'gitlab-pipeline',
      pipelineId: id,
      ...(tab.repo !== undefined && tab.repo.length > 0 ? { repo: tab.repo } : {})
    })
  }

  const openWeb = (): void => {
    if (shownDetail === null || !httpUrl(shownDetail.webUrl)) return
    void window.piwright.shellOpenExternal(shownDetail.webUrl)
  }

  const autoMergePending = pipelineAwaitsChecks(shownDetail?.pipelineStatus ?? null)
  const heading = iid !== undefined ? `!${iid}` : ''
  const title = shownDetail?.title || tab.title || ''
  const stateLabel =
    shownDetail === null ? '' : shownDetail.draft ? `${shownDetail.state} · ${t('draft')}` : shownDetail.state

  return (
    <div className="gitlab-tab" data-testid="gitlab-mr-tab">
      <div className="gitlab-tab-head">
        <div className="gitlab-mr-head">
          <h2 className="gitlab-mr-title" data-testid="gitlab-mr-title">
            {heading} {title}
          </h2>
          <button type="button" data-testid="gitlab-mr-refresh" disabled={busy || iid === undefined} onClick={() => void reload()}>
            {t('Refresh')}
          </button>
        </div>
        {shownDetail !== null && (
          <div className="gitlab-mr-meta" data-testid="gitlab-mr-meta">
            <span className={`gitlab-badge gitlab-badge-${shownDetail.state}`}>{stateLabel}</span>
            <span>{shownDetail.author}</span>
            <span className="gitlab-chip">
              {shownDetail.sourceBranch} → {shownDetail.targetBranch}
            </span>
            {shownDetail.pipelineStatus !== null &&
              (shownDetail.pipelineId !== null ? (
                <button
                  type="button"
                  className={`gitlab-badge gitlab-badge-${statusClass(shownDetail.pipelineStatus)}`}
                  data-testid="gitlab-mr-pipeline"
                  onClick={openPipeline}
                >
                  {shownDetail.pipelineStatus}
                </button>
              ) : (
                <span className={`gitlab-badge gitlab-badge-${statusClass(shownDetail.pipelineStatus)}`} data-testid="gitlab-mr-pipeline">
                  {shownDetail.pipelineStatus}
                </span>
              ))}
          </div>
        )}
        <div className="gitlab-mr-actions">
          <div className="gitlab-mr-actions-main">
            {actionable && shownDetail?.mergeWhenPipelineSucceeds === true && (
              <button
                type="button"
                className="primary"
                data-testid="gitlab-mr-cancel-auto-merge"
                disabled={busy || iid === undefined}
                onClick={() => void runCancelAutoMerge()}
              >
                {t('Cancel auto-merge')}
              </button>
            )}
            {actionable && shownDetail?.mergeWhenPipelineSucceeds !== true && (
              <button type="button" className="primary" data-testid="gitlab-mr-merge" disabled={busy || iid === undefined} onClick={openMerge}>
                {autoMergePending ? t('Set to auto-merge') : t('Merge')}
              </button>
            )}
            {actionable && (
              <button type="button" data-testid="gitlab-mr-approve" disabled={busy || iid === undefined} onClick={() => void runApprove()}>
                {t('Approve')}
              </button>
            )}
          </div>
          <div className="gitlab-mr-actions-side">
            {localMr && (
              <button type="button" data-testid="gitlab-mr-checkout" disabled={busy || iid === undefined} onClick={() => void runCheckout()}>
                {t('Checkout')}
              </button>
            )}
            {localMr && (
              <button type="button" data-testid="gitlab-mr-diff" disabled={busy || iid === undefined} onClick={() => void runDiff()}>
                {t('Diff')}
              </button>
            )}
            {shownDetail !== null && httpUrl(shownDetail.webUrl) && (
              <button type="button" data-testid="gitlab-mr-web" onClick={openWeb}>
                {t('Open in browser')}
              </button>
            )}
          </div>
        </div>
        {banner !== null && (
          <div className="gitlab-alert" role="alert" data-testid="gitlab-mr-error">
            <span className="gitlab-alert-text">{banner}</span>
            <button type="button" data-testid="gitlab-mr-error-dismiss" aria-label={t('Close')} onClick={() => setHiddenError(banner)}>
              ×
            </button>
          </div>
        )}
      </div>
      {shownPipelines.length > 0 && (
        <div className="gitlab-mr-pipelines" data-testid="gitlab-mr-pipelines">
          {widget !== null && (
            <div className="gitlab-mr-pipeline-widget" data-testid="gitlab-mr-pipeline-widget">
              <div className="gitlab-mr-widget-line">
                <span>{t('Pipeline')} #{widget.id}</span>
                <span className={`gitlab-badge gitlab-badge-${statusClass(widget.status)}`}>{widget.status}</span>
              </div>
              <PipelineStages stages={widget.stages} named />
            </div>
          )}
          <h3 className="gitlab-mr-comments-title">{t('Pipelines')}</h3>
          {shownPipelines.map((pipeline) => (
            <div
              key={pipeline.id}
              className="gitlab-mr-pipeline-row"
              data-testid="gitlab-mr-pipeline-row"
              onClick={() => openPipelineTab(pipeline.id)}
            >
              <span className="gitlab-id">#{pipeline.id}</span>
              <span className={`gitlab-badge gitlab-badge-${statusClass(pipeline.status)}`}>{pipeline.status}</span>
              <span className="gitlab-sha">{pipeline.sha}</span>
              {pipeline.stages.length > 0 && (
                <span className="gitlab-row-stages" onClick={(event) => event.stopPropagation()}>
                  <PipelineStages stages={pipeline.stages} named={false} />
                </span>
              )}
            </div>
          ))}
        </div>
      )}
      {loading && <div className="panel-hint">{t('loading…')}</div>}
      {autoMergePending && (
        <div className="panel-hint" data-testid="gitlab-mr-auto-merge-hint">
          {t('Merge when all merge checks pass')}
        </div>
      )}
      {localMr && diffFiles !== null && diffFiles.length === 0 && (
        <div className="panel-hint" data-testid="gitlab-mr-diff-empty">
          {t('No diff')}
        </div>
      )}
      {localMr && diffFiles !== null && diffFiles.length > 0 && (
        <ul className="gitlab-mr-files" data-testid="gitlab-mr-files">
          {diffFiles.map((file) => (
            <li key={`${file.oldPath}\0${file.path}`}>
              <button type="button" data-testid="gitlab-mr-diff-file" onClick={() => openPatch(file)}>
                <span className="gitlab-mr-file-path">
                  {file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
                </span>
                {!file.binary && (
                  <span className="gitlab-mr-file-stat">
                    <span className="gitlab-mr-file-add">+{file.additions}</span>
                    <span className="gitlab-mr-file-del">−{file.deletions}</span>
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}
      {shownNotice !== null && (
        <pre className="gitlab-mr-output" data-testid="gitlab-mr-output">
          {shownNotice}
        </pre>
      )}
      {shownDetail !== null && (
        <div className="gitlab-mr-body" data-testid="gitlab-mr-description">
          {shownDetail.description.length > 0 ? shownDetail.description : t('No description')}
        </div>
      )}
      <h3 className="gitlab-mr-comments-title">{t('Comments')}</h3>
      {shownCommentsError !== null && (
        <pre className="gitlab-mr-error" data-testid="gitlab-mr-comments-error">
          {shownCommentsError}
        </pre>
      )}
      {shownDetail !== null && shownCommentsError === null && shownComments.length === 0 && (
        <div className="panel-hint">{t('No comments')}</div>
      )}
      <div className="gitlab-mr-comments" data-testid="gitlab-mr-comments">
        {shownComments.map((comment) => {
          const place = commentPlace(comment)
          return (
            <article key={comment.id} className="gitlab-mr-comment">
              <div className="gitlab-mr-comment-author">
                {comment.author}
                {place !== null ? ` · ${place}` : ''}
              </div>
              <div className="gitlab-mr-comment-body">{comment.body}</div>
            </article>
          )
        })}
      </div>
      <div className="gitlab-mr-form">
        <textarea
          data-testid="gitlab-mr-comment"
          value={draft}
          placeholder={t('Write a comment')}
          disabled={busy || iid === undefined}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button
          type="button"
          data-testid="gitlab-mr-comment-send"
          disabled={busy || iid === undefined || draft.trim().length === 0}
          onClick={() => void runComment()}
        >
          {t('Send')}
        </button>
      </div>
      {mergeOpen && actionable && iid !== undefined && (
        <div
          className="files-rename-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) setMergeScope(null)
          }}
        >
          <div className="files-rename-box" role="dialog" aria-modal="true" data-testid="gitlab-merge-dialog">
            <div className="files-rename-title">
              {mergeAuto ? t('Set auto-merge !{iid}?', { iid }) : t('Merge !{iid}?', { iid })}
            </div>
            <label className="push-dialog-check">
              <input
                type="checkbox"
                data-testid="gitlab-merge-squash"
                checked={squash}
                disabled={busy}
                onChange={(event) => setSquash(event.target.checked)}
              />
              <span>{t('Squash commits')}</span>
            </label>
            <label className="push-dialog-check">
              <input
                type="checkbox"
                data-testid="gitlab-merge-remove-source"
                checked={removeSource}
                disabled={busy}
                onChange={(event) => setRemoveSource(event.target.checked)}
              />
              <span>{t('Delete source branch')}</span>
            </label>
            <div className="conflict-actions">
              <button type="button" disabled={busy} onClick={() => setMergeScope(null)}>
                {t('Cancel')}
              </button>
              <button type="button" className="primary" data-testid="gitlab-merge-confirm" disabled={busy} onClick={() => void runMerge()}>
                {mergeAuto ? t('Set to auto-merge') : t('Merge')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
