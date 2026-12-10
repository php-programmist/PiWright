import type { ProjectEntry } from '../../shared/ipc-contracts'
import {
  GLAB_UNEXPECTED_JSON,
  mergePipelineNodes,
  mergeRequestPipelineQuery,
  type GitLabCiListResult,
  mrProjectPath,
  parseMergeRequestList,
  parsePipelineList,
  type GitLabMergeRequestRow,
  type GitLabMrListResult
} from '../../shared/gitlab-lists'
import type { GitLabService } from './gitlab-service'

type Runner = Pick<GitLabService, 'runJson' | 'run'>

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
  await enrichPipelineStatuses(gitlab, project, repo, result.data, items)
  return { ok: true, items, error: null }
}

async function enrichPipelineStatuses(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  rawList: unknown,
  items: GitLabMergeRequestRow[]
): Promise<void> {
  if (items.length === 0) return
  if (items.some((item) => item.pipelineStatus !== null)) return
  let path = mrProjectPath(rawList)
  if (path === null) {
    const repoView = await gitlab.runJson<unknown>(project, repo, ['repo', 'view'])
    if (repoView.ok) {
      const row = recordOf(repoView.data)
      const ns = row === null ? null : row['path_with_namespace']
      path = typeof ns === 'string' && ns.length > 0 ? ns : null
    }
  }
  if (path === null) return
  const query = mergeRequestPipelineQuery(path, items.map((item) => item.iid))
  const ran = await gitlab.run(project, repo, ['api', 'graphql', '-f', `query=${query}`])
  if (ran.code !== 0) return
  let payload: unknown
  try {
    payload = JSON.parse(ran.stdout)
  } catch {
    return
  }
  mergePipelineNodes(payload, items)
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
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
