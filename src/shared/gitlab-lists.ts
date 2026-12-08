/** Rows the GitLab dock shows. glab prints GitLab REST JSON (`-F json`). */

export interface GitLabMergeRequestRow {
  iid: number
  title: string
  sourceBranch: string
  targetBranch: string
  /** `head_pipeline.status`, else the older `pipeline.status`. Null when neither object is present. */
  pipelineStatus: string | null
  pipelineId: number | null
}

export interface GitLabPipelineRow {
  id: number
  ref: string
  status: string
  /** First 8 characters of `sha`. */
  sha: string
}

export interface GitLabMrListResult {
  ok: boolean
  items: GitLabMergeRequestRow[]
  error: string | null
}

export interface GitLabCiListResult {
  ok: boolean
  items: GitLabPipelineRow[]
  error: string | null
}

export const GLAB_UNEXPECTED_JSON = 'glab returned unexpected JSON'

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) return Number(value)
  return null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function pipelineOf(value: unknown): { status: string | null; id: number | null } {
  const row = record(value)
  if (row === null) return { status: null, id: null }
  const status = typeof row['status'] === 'string' && row['status'].length > 0 ? row['status'] : null
  return { status, id: positiveInt(row['id']) }
}

/** `glab mr list -F json`. Null when the payload is not an array. Rows without `iid` are skipped. */
export function parseMergeRequestList(data: unknown): GitLabMergeRequestRow[] | null {
  if (!Array.isArray(data)) return null
  const items: GitLabMergeRequestRow[] = []
  for (const entry of data) {
    const row = record(entry)
    if (row === null) continue
    const iid = positiveInt(row['iid'])
    if (iid === null) continue
    const head = pipelineOf(row['head_pipeline'])
    const pipeline = head.status !== null ? head : pipelineOf(row['pipeline'])
    items.push({
      iid,
      title: text(row['title']),
      sourceBranch: text(row['source_branch']),
      targetBranch: text(row['target_branch']),
      pipelineStatus: pipeline.status,
      pipelineId: pipeline.id
    })
  }
  return items
}

/** `glab ci list -F json`. Null when the payload is not an array. Rows without `id` are skipped. */
export function parsePipelineList(data: unknown): GitLabPipelineRow[] | null {
  if (!Array.isArray(data)) return null
  const items: GitLabPipelineRow[] = []
  for (const entry of data) {
    const row = record(entry)
    if (row === null) continue
    const id = positiveInt(row['id'])
    if (id === null) continue
    items.push({
      id,
      ref: text(row['ref']),
      status: text(row['status']),
      sha: text(row['sha']).slice(0, 8)
    })
  }
  return items
}
