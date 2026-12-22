/** Rows the GitLab dock shows. glab prints GitLab REST JSON (`-F json`). */

export interface GitLabCiJobBrief {
  name: string
  status: string
}

export interface GitLabCiStageBrief {
  name: string
  status: string
  jobs: GitLabCiJobBrief[]
}

export interface GitLabMrPipeline {
  id: number
  status: string
  sha: string
  stages: GitLabCiStageBrief[]
}

export interface GitLabMergeRequestRow {
  iid: number
  title: string
  sourceBranch: string
  targetBranch: string
  /** `head_pipeline.status`, else the older `pipeline.status`. Null when neither object is present. */
  pipelineStatus: string | null
  pipelineId: number | null
  stages: GitLabCiStageBrief[]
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
      pipelineId: pipeline.id,
      stages: []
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
  return `query { project(fullPath: "${escaped}") { mergeRequests(iids: [${list}]) { nodes { iid headPipeline { id status stages(first: 20) { nodes { name status jobs(first: 50) { nodes { name status } } } } } } } } }`
}

export function mrPipelinesQuery(path: string, iid: number): string {
  const escaped = path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
  return `query { project(fullPath: "${escaped}") { mergeRequest(iid: "${iid}") { pipelines(first: 20) { nodes { id status sha stages(first: 20) { nodes { name status jobs(first: 50) { nodes { name status } } } } } } } } }`
}

const STATUS_RANK: Record<string, number> = {
  failed: 0,
  canceling: 1,
  canceled: 2,
  cancelled: 2,
  running: 3,
  pending: 4,
  preparing: 4,
  created: 4,
  waiting_for_resource: 4,
  scheduled: 4,
  manual: 5,
  success: 7,
  skipped: 8
}

function worstStatus(statuses: string[]): string {
  let worst: string | null = null
  let worstRank = Number.POSITIVE_INFINITY
  for (const status of statuses) {
    const rank = STATUS_RANK[status] ?? 6
    if (rank < worstRank) {
      worstRank = rank
      worst = status
    }
  }
  return worst ?? ''
}

function nodesOf(value: unknown): unknown[] | null {
  const obj = record(value)
  const nodes = obj === null ? null : obj['nodes']
  return Array.isArray(nodes) ? nodes : null
}

function parseJobs(value: unknown): GitLabCiJobBrief[] {
  const nodes = nodesOf(value)
  if (nodes === null) return []
  const jobs: GitLabCiJobBrief[] = []
  for (const entry of nodes) {
    const job = record(entry)
    if (job === null) continue
    const name = text(job['name'])
    if (name.length === 0) continue
    jobs.push({ name, status: text(job['status']).toLowerCase() })
  }
  return jobs
}

export function parseCiStages(value: unknown): GitLabCiStageBrief[] {
  const nodes = nodesOf(value)
  if (nodes === null) return []
  const stages: GitLabCiStageBrief[] = []
  for (const entry of nodes) {
    const stage = record(entry)
    if (stage === null) continue
    const name = text(stage['name'])
    if (name.length === 0) continue
    const jobs = parseJobs(stage['jobs'])
    const own = text(stage['status']).toLowerCase()
    stages.push({ name, jobs, status: jobs.length > 0 ? worstStatus(jobs.map((job) => job.status)) : own })
  }
  return stages
}

export function parseMrPipelines(data: unknown): GitLabMrPipeline[] {
  const root = record(data)
  const envelope = root === null ? null : record(root['data'])
  const project = envelope === null ? null : record(envelope['project'])
  const mergeRequest = project === null ? null : record(project['mergeRequest'])
  const nodes = mergeRequest === null ? null : nodesOf(mergeRequest['pipelines'])
  if (nodes === null) return []
  const pipelines: GitLabMrPipeline[] = []
  for (const entry of nodes) {
    const pipeline = record(entry)
    if (pipeline === null) continue
    const id = pipelineIdFromGid(pipeline['id'])
    if (id === null) continue
    pipelines.push({
      id,
      status: text(pipeline['status']).toLowerCase(),
      sha: text(pipeline['sha']).slice(0, 8),
      stages: parseCiStages(pipeline['stages'])
    })
  }
  return pipelines
}

function pipelineIdFromGid(value: unknown): number | null {
  if (typeof value === 'string') {
    const match = value.match(/^gid:\/\/gitlab\/Ci::Pipeline\/(\d+)$/)
    if (match !== null) return positiveInt(match[1])
  }
  return positiveInt(value)
}

/** Merge `glab api graphql` headPipeline data onto parsed rows. Unknown iids ignored; non-null status and id kept. */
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
    if (row === undefined) continue
    const pipeline = record(node['headPipeline'])
    if (pipeline === null) continue
    if (row.pipelineStatus === null) {
      const status = typeof pipeline['status'] === 'string' && pipeline['status'].length > 0
        ? pipeline['status'].toLowerCase()
        : null
      row.pipelineStatus = status
    }
    if (row.pipelineId === null) row.pipelineId = pipelineIdFromGid(pipeline['id'])
    if (nodesOf(pipeline['stages']) !== null) row.stages = parseCiStages(pipeline['stages'])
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
