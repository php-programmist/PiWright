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

export function projectPathFromRef(full: unknown): string | null {
  if (typeof full !== 'string') return null
  const idx = full.lastIndexOf('!')
  if (idx <= 0) return null
  const path = full.slice(0, idx)
  return path.length > 0 ? path : null
}

export function projectPathFromWebUrl(webUrl: unknown): string | null {
  if (typeof webUrl !== 'string') return null
  const idx = webUrl.indexOf('/-/merge_requests/')
  if (idx <= 0) return null
  const url = webUrl.slice(0, idx)
  const marker = '://'
  const schemeIdx = url.indexOf(marker)
  const afterScheme = schemeIdx >= 0 ? url.slice(schemeIdx + marker.length) : url
  const slash = afterScheme.indexOf('/')
  const path = slash >= 0 ? afterScheme.slice(slash + 1) : ''
  return path.length > 0 ? path : null
}

export function mrProjectPath(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null
  for (const entry of raw) {
    const row = record(entry)
    if (row === null) continue
    const references = record(row['references'])
    const fromRef = projectPathFromRef(references === null ? null : references['full'])
    if (fromRef !== null) return fromRef
    const fromUrl = projectPathFromWebUrl(row['web_url'])
    if (fromUrl !== null) return fromUrl
  }
  return null
}

export function mergeRequestPipelineQuery(path: string, iids: number[]): string {
  const escaped = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  const list = iids.map((iid) => `"${iid}"`).join(', ')
  return `query { project(fullPath: "${escaped}") { mergeRequests(iids: [${list}]) { nodes { iid headPipeline { id status } } } } }`
}

function pipelineIdFromGid(value: unknown): number | null {
  if (typeof value === 'string') {
    const match = value.match(/^gid:\/\/gitlab\/Ci::Pipeline\/(\d+)$/)
    if (match !== null) return positiveInt(match[1])
  }
  return positiveInt(value)
}

/** Merge `glab api graphql` headPipeline data onto parsed rows. Unknown iids ignored; non-null status kept. */
export function mergePipelineNodes(data: unknown, rows: GitLabMergeRequestRow[]): void {
  const root = record(data)
  const envelope = root === null ? null : record(root['data'])
  const project = envelope === null ? null : record(envelope['project'])
  const mergeRequests = project === null ? null : record(project['mergeRequests'])
  const nodes = mergeRequests === null ? null : mergeRequests['nodes']
  if (!Array.isArray(nodes)) return
  for (const entry of nodes) {
    const node = record(entry)
    if (node === null) continue
    const iid = positiveInt(node['iid'])
    if (iid === null) continue
    const row = rows.find((candidate) => candidate.iid === iid)
    if (row === undefined || row.pipelineStatus !== null) continue
    const pipeline = record(node['headPipeline'])
    if (pipeline === null) continue
    const status = typeof pipeline['status'] === 'string' && pipeline['status'].length > 0
      ? pipeline['status'].toLowerCase()
      : null
    row.pipelineStatus = status
    row.pipelineId = pipelineIdFromGid(pipeline['id'])
  }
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
