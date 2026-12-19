/** One pipeline (`glab ci get --with-job-details`) plus a job trace snapshot and job actions. */

export const JOB_LOG_TAIL_BYTES = 200 * 1024

export interface GitLabCiJob {
  id: number
  name: string
  stage: string
  status: string
}

export interface GitLabCiPipeline {
  id: number
  status: string
  ref: string
  sha: string
  webUrl: string
  /** Path from `web_url` (`group/project`). Null when the URL has no `/-/pipelines` or `/-/jobs` segment. */
  projectPath: string | null
  jobs: GitLabCiJob[]
}

export interface GitLabCiViewResult {
  ok: boolean
  pipeline: GitLabCiPipeline | null
  error: string | null
}

export interface GitLabCiTraceResult {
  ok: boolean
  text: string
  truncated: boolean
  error: string | null
}

export interface GitLabCiActionResult {
  ok: boolean
  error: string | null
  stdout: string
  stderr: string
}

export interface GitLabCiArtifactResult {
  ok: boolean
  canceled: boolean
  path: string | null
  error: string | null
}

export function pipelineGetArgs(id: number): string[] {
  return ['ci', 'get', '-p', String(id), '--with-job-details']
}

/** Snapshot via `glab api`, not `glab ci trace` (that one can wait on a running job). */
export function jobTraceArgs(projectPath: string, jobId: number): string[] {
  return ['api', `projects/${encodeURIComponent(projectPath)}/jobs/${jobId}/trace`]
}

/** Zip of this job. `glab job artifact <ref>` would download the latest ref, not this job. */
export function jobArtifactsArgs(projectPath: string, jobId: number): string[] {
  return ['api', `projects/${encodeURIComponent(projectPath)}/jobs/${jobId}/artifacts`]
}

export function retryJobArgs(jobId: number): string[] {
  return ['ci', 'retry', String(jobId)]
}

export function cancelJobArgs(jobId: number): string[] {
  return ['ci', 'cancel', 'job', String(jobId)]
}

export function cancelPipelineArgs(id: number): string[] {
  return ['ci', 'cancel', 'pipeline', String(id)]
}

/** Manual job. `glab ci run` would start a new pipeline instead. */
export function triggerJobArgs(jobId: number): string[] {
  return ['ci', 'trigger', String(jobId)]
}

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER) return value
  if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) return Number(value)
  return null
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** `group/sub/project` from a pipeline or job `web_url`. Null for any other shape. */
export function projectPathFromWebUrl(url: string): string | null {
  let pathname: string
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    pathname = decodeURIComponent(parsed.pathname)
  } catch {
    return null
  }
  const match = /^\/(.+)\/-\/(?:pipelines|jobs)(?:\/|$)/.exec(pathname)
  const path = match?.[1]
  if (path === undefined || path.length === 0) return null
  if (path.split('/').some((part) => part.length === 0 || part === '.' || part === '..')) return null
  return path
}

function parseJobs(value: unknown): GitLabCiJob[] | null {
  if (value === undefined) return []
  if (!Array.isArray(value)) return null
  const jobs: GitLabCiJob[] = []
  for (const entry of value) {
    const row = record(entry)
    if (row === null) continue
    const id = positiveInt(row['id'])
    if (id === null) continue
    jobs.push({
      id,
      name: text(row['name']),
      stage: text(row['stage']),
      status: text(row['status'])
    })
  }
  return jobs
}

/** `glab ci get -F json`. Null when the payload is not a pipeline object or `jobs` is not an array. */
export function parsePipelineDetail(data: unknown): GitLabCiPipeline | null {
  const row = record(data)
  if (row === null) return null
  const id = positiveInt(row['id'])
  if (id === null) return null
  const jobs = parseJobs(row['jobs'])
  if (jobs === null) return null
  const webUrl = text(row['web_url'])
  return {
    id,
    status: text(row['status']),
    ref: text(row['ref']),
    sha: text(row['sha']).slice(0, 8),
    webUrl,
    projectPath: projectPathFromWebUrl(webUrl),
    jobs
  }
}

const ANSI = /\u001B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\))/g

export function stripAnsi(value: string): string {
  return value.replace(ANSI, '')
}

/** ANSI stripped first, then the tail so a color sequence is not cut in half. */
export function tailJobLog(raw: string, maxBytes = JOB_LOG_TAIL_BYTES): { text: string; truncated: boolean } {
  const clean = stripAnsi(raw)
  const bytes = new TextEncoder().encode(clean)
  if (bytes.length <= maxBytes) return { text: clean, truncated: false }
  let start = bytes.length - maxBytes
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start += 1
  return { text: new TextDecoder().decode(bytes.subarray(start)), truncated: true }
}
