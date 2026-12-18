import { useEffect, useRef, useState } from 'react'
import type { GitLabCiJob, GitLabCiPipeline, GitLabCiViewResult } from '../../../../shared/gitlab-ci'
import { useT } from '../../lib/i18n'
import { useGitLabTabLoadStore } from '../../stores/gitlab-tab-load'
import { tabId, type ProjectTab } from '../../stores/tabs'
import { GITLAB_TAB_FRESH_MS, readPipeline, refreshPlan, writePipeline, type PipelineCacheValue } from './gitlab-tab-cache'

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

const KNOWN_ERRORS = new Set([
  'glab failed',
  'Invalid request.',
  'Invalid repository.',
  'glab returned unexpected JSON',
  'Pipeline URL has no project path.'
])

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

function showError(text: string | null, translate: (key: string) => string): string | null {
  if (text === null) return null
  return KNOWN_ERRORS.has(text) ? translate(text) : text
}

function cacheValue(result: GitLabCiViewResult): PipelineCacheValue {
  if (result.ok && result.pipeline !== null) return { pipeline: result.pipeline, error: null }
  return { pipeline: null, error: result.ok ? 'glab failed' : result.error ?? 'glab failed' }
}

export function GitLabPipelineTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const pipelineId = tab.pipelineId
  const scope = `${tab.project.kind}\0${tab.project.dir}\0${tab.project.serverId ?? ''}\0${tab.repo ?? ''}\0${pipelineId ?? ''}`
  const [hydrated] = useState<{ scope: string; pipeline: GitLabCiPipeline | null; error: string | null } | null>(() => {
    const cached = readPipeline(scope, Date.now())
    return cached === null ? null : { scope, pipeline: cached.pipeline, error: cached.error }
  })
  const [loadedScope, setLoadedScope] = useState<string | null>(hydrated?.scope ?? null)
  const [pipeline, setPipeline] = useState<GitLabCiPipeline | null>(hydrated?.pipeline ?? null)
  const [error, setError] = useState<string | null>(hydrated?.error ?? null)
  const [notice, setNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [selected, setSelected] = useState<number | null>(null)
  const [logText, setLogText] = useState('')
  const [logTruncated, setLogTruncated] = useState(false)
  const [logError, setLogError] = useState<string | null>(null)
  const [logNonce, setLogNonce] = useState(0)
  const [logLoaded, setLogLoaded] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<null | 'job' | 'pipeline'>(null)
  const [hiddenError, setHiddenError] = useState<string | null>(null)
  const alive = useRef(true)
  const loadGen = useRef(0)
  const logGen = useRef(0)
  const busyRef = useRef(false)
  const armRef = useRef<(waitMs: number) => void>(() => {})
  const paramsRef = useRef({ project: tab.project, repo: tab.repo })
  useEffect(() => {
    paramsRef.current = { project: tab.project, repo: tab.repo }
    busyRef.current = busy
  }, [tab.project, tab.repo, busy])
  const current = loadedScope === scope
  const shown = current ? pipeline : null
  const shownError = pipelineId === undefined ? t('Invalid request.') : current ? showError(error, t) : null
  const banner = shownError !== null && shownError !== hiddenError ? shownError : null
  const selectedJob: GitLabCiJob | null = shown?.jobs.find((job) => job.id === selected) ?? null
  const logKey = pipelineId !== undefined && selectedJob !== null ? `${scope}\0${selectedJob.id}\0${logNonce}` : null
  const logLoading = logKey !== null && logLoaded !== logKey
  const loading = pipelineId !== undefined && !current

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

  const applyView = (result: GitLabCiViewResult, requested: string): void => {
    setLoadedScope(requested)
    if (!result.ok || result.pipeline === null) {
      setPipeline(null)
      setError(result.error ?? 'glab failed')
      return
    }
    setError(null)
    setPipeline(result.pipeline)
    setSelected((jobId) => (result.pipeline?.jobs.some((job) => job.id === jobId) ? jobId : null))
  }

  useEffect(() => {
    if (pipelineId === undefined) return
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
      const result = await window.piwright.gitlabCiGet(paramsRef.current.project, pipelineId, paramsRef.current.repo)
      if (stopped || ticket !== loadGen.current) return
      applyView(result, scope)
      writePipeline(scope, cacheValue(result), Date.now())
      arm(GITLAB_TAB_FRESH_MS)
    }
    armRef.current = arm
    const now = Date.now()
    const cached = readPipeline(scope, now)
    const plan = refreshPlan(cached === null ? null : cached.at, now)
    if (plan.fetchNow) void fetchAuto()
    else arm(plan.waitMs)
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
      armRef.current = () => {}
      if (loadGen.current === ticket) loadGen.current += 1
    }
  }, [pipelineId, scope])

  useEffect(() => {
    if (pipelineId === undefined || selectedJob === null || logKey === null) return
    const ticket = ++logGen.current
    const jobId = selectedJob.id
    const requested = logKey
    // A refreshed pipeline payload replaces selectedJob with a new object, so this effect refetches the log without a loading flash: logKey stays the same.
    void window.piwright.gitlabCiTrace(tab.project, pipelineId, jobId, tab.repo).then((result) => {
      if (ticket !== logGen.current) return
      setLogLoaded(requested)
      if (!result.ok) {
        setLogText('')
        setLogTruncated(false)
        setLogError(result.error ?? 'glab failed')
        return
      }
      setLogError(null)
      setLogText(result.text)
      setLogTruncated(result.truncated)
    })
    return () => {
      if (logGen.current === ticket) logGen.current += 1
    }
  }, [pipelineId, selectedJob, logKey, logNonce, tab.project, tab.repo])

  useEffect(() => {
    if (confirm === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || busy) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setConfirm(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [confirm, busy])

  const reload = async (): Promise<void> => {
    if (pipelineId === undefined) return
    const ticket = ++loadGen.current
    const result = await window.piwright.gitlabCiGet(tab.project, pipelineId, tab.repo)
    if (!alive.current || ticket !== loadGen.current) return
    applyView(result, scope)
    writePipeline(scope, cacheValue(result), Date.now())
    armRef.current(GITLAB_TAB_FRESH_MS)
  }

  const runJobAction = async (kind: 'retry' | 'cancel-job' | 'trigger', jobId?: number): Promise<void> => {
    const id = jobId ?? selected
    if (pipelineId === undefined || id === null || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    setConfirm(null)
    const result =
      kind === 'retry'
        ? await window.piwright.gitlabCiRetry(tab.project, id, tab.repo)
        : kind === 'cancel-job'
          ? await window.piwright.gitlabCiCancelJob(tab.project, id, tab.repo)
          : await window.piwright.gitlabCiTrigger(tab.project, id, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    const stdout = result.stdout.trim()
    setNotice(stdout.length > 0 ? stdout : null)
    await reload()
  }

  const runCancelPipeline = async (): Promise<void> => {
    if (pipelineId === undefined || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    setConfirm(null)
    const result = await window.piwright.gitlabCiCancelPipeline(tab.project, pipelineId, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (!result.ok) {
      setError(result.error ?? result.stderr)
      return
    }
    const stdout = result.stdout.trim()
    setNotice(stdout.length > 0 ? stdout : null)
    await reload()
  }

  const runArtifacts = async (): Promise<void> => {
    if (pipelineId === undefined || selected === null || busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    const result = await window.piwright.gitlabCiArtifacts(tab.project, pipelineId, selected, tab.repo)
    if (!alive.current) return
    setBusy(false)
    if (result.canceled) return
    if (!result.ok || result.path === null) {
      setError(result.error ?? 'glab failed')
      return
    }
    setNotice(t('Artifacts saved to {path}', { path: result.path }))
  }

  const openWeb = (): void => {
    if (shown === null || !httpUrl(shown.webUrl)) return
    void window.piwright.shellOpenExternal(shown.webUrl)
  }

  const heading = pipelineId !== undefined ? `#${pipelineId}` : ''
  const title = shown?.ref || tab.title || ''
  const jobActionsDisabled = busy || pipelineId === undefined || selectedJob === null

  return (
    <div className="gitlab-tab" data-testid="gitlab-pipeline-tab">
      <div className="gitlab-tab-head">
        <div className="gitlab-mr-head">
          <h2 className="gitlab-mr-title" data-testid="gitlab-pipeline-title">
            {heading} {title}
          </h2>
          <button type="button" data-testid="gitlab-pipeline-refresh" disabled={busy || pipelineId === undefined} onClick={() => void reload()}>
            {t('Refresh')}
          </button>
        </div>
        {shown !== null && (
          <div className="gitlab-mr-meta" data-testid="gitlab-pipeline-meta">
            {shown.status.length > 0 && (
              <span className={`gitlab-badge gitlab-badge-${statusClass(shown.status)}`} data-testid="gitlab-pipeline-status">
                {shown.status}
              </span>
            )}
            {shown.sha.length > 0 && (
              <span className="gitlab-chip" data-testid="gitlab-pipeline-sha">
                {shown.sha}
              </span>
            )}
          </div>
        )}
        <div className="gitlab-mr-actions">
          <div className="gitlab-mr-actions-main">
            {shown !== null && httpUrl(shown.webUrl) && (
              <button type="button" data-testid="gitlab-pipeline-web" onClick={openWeb}>
                {t('Open in browser')}
              </button>
            )}
            <button type="button" data-testid="gitlab-job-artifacts" disabled={jobActionsDisabled} onClick={() => void runArtifacts()}>
              {t('Download artifacts')}
            </button>
          </div>
          <div className="gitlab-mr-actions-side">
            <button type="button" className="danger" data-testid="gitlab-job-cancel" disabled={jobActionsDisabled} onClick={() => setConfirm('job')}>
              {t('Cancel job')}
            </button>
            <button
              type="button"
              className="danger"
              data-testid="gitlab-pipeline-cancel"
              disabled={busy || pipelineId === undefined}
              onClick={() => setConfirm('pipeline')}
            >
              {t('Cancel pipeline')}
            </button>
          </div>
        </div>
        {banner !== null && (
          <div className="gitlab-alert" role="alert" data-testid="gitlab-pipeline-error">
            <span className="gitlab-alert-text">{banner}</span>
            <button type="button" data-testid="gitlab-pipeline-error-dismiss" aria-label={t('Close')} onClick={() => setHiddenError(banner)}>
              ×
            </button>
          </div>
        )}
      </div>
      {loading && <div className="panel-hint">{t('loading…')}</div>}
      {shown !== null && shown.jobs.length === 0 && (
        <div className="panel-hint" data-testid="gitlab-jobs-empty">
          {t('No jobs')}
        </div>
      )}
      {shown !== null && shown.jobs.length > 0 && (
        <ul className="gitlab-job-list" data-testid="gitlab-job-list">
          {shown.jobs.map((job) => {
            const retryable = job.status === 'success' || job.status === 'failed' || job.status === 'canceled' || job.status === 'cancelled'
            const manual = job.status === 'manual'
            return (
              <li key={job.id} className={job.id === selected ? 'gitlab-job-row active' : 'gitlab-job-row'}>
                <button
                  type="button"
                  className="gitlab-job-main"
                  data-testid="gitlab-job-row"
                  aria-pressed={job.id === selected}
                  onClick={() => setSelected(job.id)}
                >
                  <span>{job.stage}</span>
                  <span className="gitlab-job-name">{job.name}</span>
                  <span className={`gitlab-badge gitlab-badge-${statusClass(job.status)}`}>{job.status}</span>
                </button>
                <span className="gitlab-job-action-slot">
                  {retryable && (
                    <button
                      type="button"
                      className="gitlab-job-action"
                      data-testid="gitlab-job-retry"
                      title={t('Retry')}
                      aria-label={t('Retry')}
                      disabled={busy}
                      onClick={() => {
                        setSelected(job.id)
                        void runJobAction('retry', job.id)
                      }}
                    >
                      <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                        <path fill="currentColor" fillRule="evenodd" d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z" />
                        <path fill="currentColor" d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466" />
                      </svg>
                    </button>
                  )}
                  {manual && (
                    <button
                      type="button"
                      className="gitlab-job-action"
                      data-testid="gitlab-job-trigger"
                      title={t('Trigger')}
                      aria-label={t('Trigger')}
                      disabled={busy}
                      onClick={() => {
                        setSelected(job.id)
                        void runJobAction('trigger', job.id)
                      }}
                    >
                      <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M4.5 2.8v10.4L13 8z" fill="currentColor" />
                      </svg>
                    </button>
                  )}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      {notice !== null && (
        <p className="gitlab-mr-output" data-testid="gitlab-pipeline-output">
          {notice}
        </p>
      )}
      {selectedJob !== null && (
        <div className="gitlab-mr-actions">
          <button
            type="button"
            data-testid="gitlab-job-log-refresh"
            disabled={busy || logLoading}
            onClick={() => setLogNonce((value) => value + 1)}
          >
            {t('Refresh log')}
          </button>
        </div>
      )}
      {selectedJob === null && shown !== null && shown.jobs.length > 0 && (
        <div className="panel-hint" data-testid="gitlab-job-log-empty">
          {t('Select a job to see its log')}
        </div>
      )}
      {selectedJob !== null && logLoading && <div className="panel-hint">{t('loading…')}</div>}
      {selectedJob !== null && showError(logError, t) !== null && (
        <p className="gitlab-mr-error" data-testid="gitlab-job-log-error">
          {showError(logError, t)}
        </p>
      )}
      {selectedJob !== null && logTruncated && !logLoading && (
        <div className="panel-hint" data-testid="gitlab-job-log-tail">
          {t('Showing the last 200 KB of the job log')}
        </div>
      )}
      {selectedJob !== null && logError === null && !logLoading && (
        <pre className="gitlab-job-log" data-testid="gitlab-job-log">
          {logText}
        </pre>
      )}
      {confirm !== null && pipelineId !== undefined && (
        <div
          className="files-rename-overlay"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !busy) setConfirm(null)
          }}
        >
          <div className="files-rename-box" role="dialog" aria-modal="true" data-testid="gitlab-ci-confirm">
            <div className="files-rename-title">
              {confirm === 'job'
                ? t('Cancel job {name}?', { name: selectedJob?.name || String(selected ?? '') })
                : t('Cancel pipeline #{id}?', { id: pipelineId })}
            </div>
            <div className="conflict-actions">
              <button type="button" data-testid="gitlab-ci-confirm-no" disabled={busy} onClick={() => setConfirm(null)}>
                {t('Cancel')}
              </button>
              <button
                type="button"
                className="primary"
                data-testid="gitlab-ci-confirm-yes"
                disabled={busy || (confirm === 'job' && selected === null)}
                onClick={() => void (confirm === 'job' ? runJobAction('cancel-job') : runCancelPipeline())}
              >
                {confirm === 'job' ? t('Cancel job') : t('Cancel pipeline')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
