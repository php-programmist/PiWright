import { useState } from 'react'
import type { GitLabCiStageBrief } from '../../../../shared/gitlab-lists'

const PIPELINE_STATUSES = new Set([
  'success',
  'failed',
  'running',
  'pending',
  'canceled',
  'cancelled',
  'canceling',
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

export function PipelineStages({ stages, named }: { stages: GitLabCiStageBrief[]; named: boolean }): React.JSX.Element {
  const [open, setOpen] = useState<string | null>(null)
  const openStage = stages.find((stage) => stage.name === open) ?? null
  return (
    <div className={named ? 'gitlab-stages gitlab-stages-named' : 'gitlab-stages'}>
      {stages.map((stage) => (
        <button
          key={stage.name}
          type="button"
          className="gitlab-stage-hit"
          title={stage.name}
          aria-label={stage.name}
          aria-expanded={open === stage.name}
          onClick={(event) => {
            event.stopPropagation()
            setOpen(open === stage.name ? null : stage.name)
          }}
        >
          <span className={`gitlab-stage-dot gitlab-badge-${statusClass(stage.status)}`} />
          {named && <span className="gitlab-stage-name">{stage.name}</span>}
        </button>
      ))}
      {openStage !== null && (
        <div className="gitlab-stage-jobs" data-testid="gitlab-stage-jobs" onClick={(event) => event.stopPropagation()}>
          {openStage.jobs.map((job) => (
            <span className="gitlab-stage-job" key={job.name}>
              <span className="gitlab-stage-job-name">{job.name}</span>
              <span className="gitlab-stage-job-status">{job.status}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  )
}