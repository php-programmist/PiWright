import type { ProjectEntry } from '../../shared/ipc-contracts'
import {
  GLAB_UNEXPECTED_JSON,
  parseMergeRequestList,
  parsePipelineList,
  type GitLabCiListResult,
  type GitLabMrListResult
} from '../../shared/gitlab-lists'
import type { GitLabService } from './gitlab-service'

type Runner = Pick<GitLabService, 'runJson'>

function failed(error: string | null): string {
  return error !== null && error.length > 0 ? error : 'glab failed'
}

/** Open merge requests: `glab mr list` (default state is opened). `-F json` is added by runJson. */
export async function listMergeRequests(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined
): Promise<GitLabMrListResult> {
  const result = await gitlab.runJson<unknown>(project, repo, ['mr', 'list'])
  if (!result.ok) return { ok: false, items: [], error: failed(result.error) }
  const items = parseMergeRequestList(result.data)
  if (items === null) return { ok: false, items: [], error: GLAB_UNEXPECTED_JSON }
  return { ok: true, items, error: null }
}

/** Pipelines: `glab ci list`. `-F json` is added by runJson. */
export async function listPipelines(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined
): Promise<GitLabCiListResult> {
  const result = await gitlab.runJson<unknown>(project, repo, ['ci', 'list'])
  if (!result.ok) return { ok: false, items: [], error: failed(result.error) }
  const items = parsePipelineList(result.data)
  if (items === null) return { ok: false, items: [], error: GLAB_UNEXPECTED_JSON }
  return { ok: true, items, error: null }
}
