import { useEffect } from 'react'
import type { GitLabMergeRequestRow, GitLabPipelineRow } from '../../../../shared/gitlab-lists'
import { GLAB_CHECK_FAILED } from '../../../../shared/glab-probe'
import { useGitLabStore } from '../../stores/gitlab'
import { persistPanel } from '../../stores/panels-prefs'
import { useTabsStore, useCenterProject } from '../../stores/tabs'
import { useT } from '../../lib/i18n'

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

function statusClass(status: string): string {
  return PIPELINE_STATUSES.has(status) ? status.replaceAll('_', '-') : 'unknown'
}

export function GitLabPanel(): React.JSX.Element {
  const t = useT()
  const project = useCenterProject()
  const open = useGitLabStore((s) => s.open)
  const height = useGitLabStore((s) => s.height)
  const setHeight = useGitLabStore((s) => s.setHeight)
  const segment = useGitLabStore((s) => s.segment)
  const repos = useGitLabStore((s) => s.repos)
  const repo = useGitLabStore((s) => s.repo)
  const mrs = useGitLabStore((s) => s.mrs)
  const pipelines = useGitLabStore((s) => s.pipelines)
  const loading = useGitLabStore((s) => s.loading)
  const error = useGitLabStore((s) => s.error)
  const probe = useGitLabStore((s) => s.probe)

  useEffect(() => {
    useGitLabStore.getState().setProject(project)
  }, [project])

  useEffect(() => {
    if (project === null || !open) return
    let cancelled = false
    void (async () => {
      await useGitLabStore.getState().loadRepos(project)
      if (!cancelled) await useGitLabStore.getState().refresh(project)
    })()
    return () => {
      cancelled = true
    }
  }, [project, open])

  const startResize = (down: React.MouseEvent): void => {
    down.preventDefault()
    const move = (e: MouseEvent): void => setHeight(window.innerHeight - e.clientY)
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      document.body.style.userSelect = ''
      document.body.style.cursor = ''
      persistPanel('gitlab', { height: useGitLabStore.getState().height })
    }
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'row-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const collapse = (): void => {
    useGitLabStore.getState().toggleOpen()
    persistPanel('gitlab', { open: false })
  }

  const openMr = (row: GitLabMergeRequestRow): void => {
    if (project === null) return
    useTabsStore.getState().openTab(project, {
      kind: 'gitlab-mr',
      iid: row.iid,
      title: row.title,
      ...(repo.length > 0 ? { repo } : {})
    })
  }

  const openPipeline = (row: GitLabPipelineRow): void => {
    if (project === null) return
    useTabsStore.getState().openTab(project, {
      kind: 'gitlab-pipeline',
      pipelineId: row.id,
      title: row.ref,
      ...(repo.length > 0 ? { repo } : {})
    })
  }

  const rows = segment === 'mrs' ? mrs : pipelines

  return (
    <aside className="terminal-dock gitlab-dock" style={{ height }} data-testid="gitlab-dock">
      <div className="terminal-resizer" onMouseDown={startResize} />
      <div className="gitlab-head">
        <div className="gitlab-segments" role="tablist">
          <button
            type="button"
            role="tab"
            className={segment === 'mrs' ? 'active' : ''}
            aria-selected={segment === 'mrs'}
            data-testid="gitlab-segment-mrs"
            onClick={() => useGitLabStore.getState().setSegment('mrs')}
          >
            {t('Merge requests')}
          </button>
          <button
            type="button"
            role="tab"
            className={segment === 'pipelines' ? 'active' : ''}
            aria-selected={segment === 'pipelines'}
            data-testid="gitlab-segment-pipelines"
            onClick={() => useGitLabStore.getState().setSegment('pipelines')}
          >
            {t('Pipelines')}
          </button>
        </div>
        {repos.length > 1 && (
          <select
            className="gitlab-repo-select"
            value={repo}
            title={t('Repository filter')}
            data-testid="gitlab-repo-select"
            onChange={(e) => {
              if (project !== null) void useGitLabStore.getState().setRepo(project, e.target.value)
            }}
          >
            {repos.map((entry) => (
              <option key={entry.rel} value={entry.rel}>
                {entry.name}
              </option>
            ))}
          </select>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="gitlab-create"
          data-testid="gitlab-create-mr"
          disabled={project === null}
          onClick={() => useGitLabStore.getState().requestCreateMr()}
        >
          {t('Create merge request')}
        </button>
        <button
          type="button"
          className="icon"
          title={t('Refresh')}
          onClick={() => {
            if (project !== null) void useGitLabStore.getState().refresh(project)
          }}
        >
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M13.2 8A5.2 5.2 0 1 1 11.5 4.3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <path d="M13.5 2.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        <button type="button" className="term-new term-collapse" title={t('Collapse GitLab')} onClick={collapse}>
          <svg width="18" height="18" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
        </button>
      </div>
      {project === null ? (
        <div className="panel-hint">{t('Pick a session to see GitLab')}</div>
      ) : probe !== null ? (
        <div className={probe.error !== null ? 'gitlab-probe gitlab-error' : 'gitlab-probe'} data-testid="gitlab-probe">
          {probe.lines.map((line, index) =>
            line.kind === 'command' ? (
              <code key={index} className="glab-probe-cmd">{line.text}</code>
            ) : (
              <p key={index}>{t(line.text)}</p>
            )
          )}
          {probe.lines.length === 0 && probe.error !== null && <p>{t(probe.error)}</p>}
        </div>
      ) : error !== null ? (
        <div className="gitlab-error" data-testid="gitlab-error">{error === GLAB_CHECK_FAILED ? t(error) : error}</div>
      ) : (
        <div className="gitlab-list">
          {loading && rows.length === 0 && <div className="panel-hint">{t('loading…')}</div>}
          {!loading && rows.length === 0 && (
            <div className="panel-hint">{segment === 'mrs' ? t('No open merge requests') : t('No pipelines')}</div>
          )}
          {segment === 'mrs'
            ? mrs.map((row) => (
                <button key={row.iid} type="button" className="gitlab-row" data-testid="gitlab-mr-row" onClick={() => openMr(row)}>
                  <span className="gitlab-id">!{row.iid}</span>
                  <span className="gitlab-title">{row.title}</span>
                  <span className="gitlab-branches">
                    {row.sourceBranch} → {row.targetBranch}
                  </span>
                  {row.pipelineStatus !== null && (
                    <span className={`gitlab-badge gitlab-badge-${statusClass(row.pipelineStatus)}`}>{row.pipelineStatus}</span>
                  )}
                </button>
              ))
            : pipelines.map((row) => (
                <button key={row.id} type="button" className="gitlab-row" data-testid="gitlab-pipeline-row" onClick={() => openPipeline(row)}>
                  <span className="gitlab-id">{row.id}</span>
                  <span className="gitlab-title">{row.ref}</span>
                  <span className={`gitlab-badge gitlab-badge-${statusClass(row.status)}`}>{row.status}</span>
                  <span className="gitlab-sha">{row.sha}</span>
                </button>
              ))}
        </div>
      )}
    </aside>
  )
}
