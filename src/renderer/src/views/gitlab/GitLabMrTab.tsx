import type { ProjectTab } from '../../stores/tabs'

/** Identity shell. The merge-request card fills this view. */
export function GitLabMrTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const iid = tab.iid !== undefined ? `!${tab.iid}` : ''
  return (
    <div className="gitlab-tab" data-testid="gitlab-mr-tab">
      <h2>
        {iid} {tab.title ?? ''}
      </h2>
    </div>
  )
}
