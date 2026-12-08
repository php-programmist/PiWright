import type { ProjectTab } from '../../stores/tabs'

/** Identity shell. The pipeline card fills this view. */
export function GitLabPipelineTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const id = tab.pipelineId !== undefined ? `#${tab.pipelineId}` : ''
  return (
    <div className="gitlab-tab" data-testid="gitlab-pipeline-tab">
      <h2>
        {id} {tab.title ?? ''}
      </h2>
    </div>
  )
}
