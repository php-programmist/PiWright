import { resolve, sep } from 'node:path'
import type { ProjectEntry } from '../../shared/ipc-contracts'
import { GLAB_UNEXPECTED_JSON } from '../../shared/gitlab-lists'
import {
  cancelJobArgs,
  cancelPipelineArgs,
  jobArtifactsArgs,
  jobTraceArgs,
  parsePipelineDetail,
  pipelineGetArgs,
  retryJobArgs,
  tailJobLog,
  triggerJobArgs,
  type GitLabCiActionResult,
  type GitLabCiArtifactResult,
  type GitLabCiTraceResult,
  type GitLabCiViewResult
} from '../../shared/gitlab-ci'
import type { GlabRunResult, GitLabService } from './gitlab-service'

type Runner = Pick<GitLabService, 'run' | 'runJson' | 'runToFile'>

const ARTIFACT_TIMEOUT_MS = 5 * 60 * 1000

function failed(error: string | null): string {
  return error !== null && error.length > 0 ? error : 'glab failed'
}

function failedRun(result: GlabRunResult): string {
  const stderr = result.stderr.trim()
  if (stderr.length > 0) return stderr
  const stdout = result.stdout.trim()
  if (stdout.length > 0) return stdout
  return `glab exited with code ${result.code}`
}

function actionResult(result: GlabRunResult): GitLabCiActionResult {
  if (result.code !== 0) {
    return { ok: false, error: failedRun(result), stdout: result.stdout, stderr: result.stderr }
  }
  return { ok: true, error: null, stdout: result.stdout, stderr: result.stderr }
}

/** Zip name inside the directory the user picked. Null when the path would leave that directory. */
export function artifactZipPath(dir: string, jobId: number): string | null {
  if (!Number.isInteger(jobId) || jobId <= 0) return null
  const root = resolve(dir)
  const dest = resolve(root, `job-${jobId}-artifacts.zip`)
  const prefix = root.endsWith(sep) ? root : root + sep
  return dest.startsWith(prefix) ? dest : null
}

/** `glab ci get -p <id> --with-job-details`. `-F json` is added by runJson. Header and jobs are one payload. */
export async function viewPipeline(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  pipelineId: number
): Promise<GitLabCiViewResult> {
  const result = await gitlab.runJson<unknown>(project, repo, pipelineGetArgs(pipelineId))
  if (!result.ok) return { ok: false, pipeline: null, error: failed(result.error) }
  const pipeline = parsePipelineDetail(result.data)
  if (pipeline === null) return { ok: false, pipeline: null, error: GLAB_UNEXPECTED_JSON }
  return { ok: true, pipeline, error: null }
}

/** Trace snapshot for one job. ANSI is stripped and a huge log is cut to its tail. */
export async function traceJob(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  pipelineId: number,
  jobId: number
): Promise<GitLabCiTraceResult> {
  const viewed = await viewPipeline(gitlab, project, repo, pipelineId)
  if (!viewed.ok || viewed.pipeline === null) {
    return { ok: false, text: '', truncated: false, error: viewed.error ?? 'glab failed' }
  }
  if (viewed.pipeline.projectPath === null) {
    return { ok: false, text: '', truncated: false, error: 'Pipeline URL has no project path.' }
  }
  const result = await gitlab.run(project, repo, jobTraceArgs(viewed.pipeline.projectPath, jobId))
  if (result.code !== 0) return { ok: false, text: '', truncated: false, error: failedRun(result) }
  const tailed = tailJobLog(result.stdout)
  return { ok: true, text: tailed.text, truncated: tailed.truncated, error: null }
}

export async function retryJob(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  jobId: number
): Promise<GitLabCiActionResult> {
  return actionResult(await gitlab.run(project, repo, retryJobArgs(jobId)))
}

export async function cancelJob(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  jobId: number
): Promise<GitLabCiActionResult> {
  return actionResult(await gitlab.run(project, repo, cancelJobArgs(jobId)))
}

export async function cancelPipeline(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  pipelineId: number
): Promise<GitLabCiActionResult> {
  return actionResult(await gitlab.run(project, repo, cancelPipelineArgs(pipelineId)))
}

export async function triggerJob(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  jobId: number
): Promise<GitLabCiActionResult> {
  return actionResult(await gitlab.run(project, repo, triggerJobArgs(jobId)))
}

/** Download this job's artifacts zip into destDir. Does not unzip and does not pick the repo as a default. */
export async function downloadJobArtifacts(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  pipelineId: number,
  jobId: number,
  destDir: string
): Promise<GitLabCiArtifactResult> {
  const dest = artifactZipPath(destDir, jobId)
  if (dest === null) return { ok: false, canceled: false, path: null, error: 'Invalid request.' }
  const viewed = await viewPipeline(gitlab, project, repo, pipelineId)
  if (!viewed.ok || viewed.pipeline === null) {
    return { ok: false, canceled: false, path: null, error: viewed.error ?? 'glab failed' }
  }
  if (viewed.pipeline.projectPath === null) {
    return { ok: false, canceled: false, path: null, error: 'Pipeline URL has no project path.' }
  }
  const result = await gitlab.runToFile(
    project,
    repo,
    jobArtifactsArgs(viewed.pipeline.projectPath, jobId),
    dest,
    ARTIFACT_TIMEOUT_MS
  )
  if (result.code !== 0) return { ok: false, canceled: false, path: null, error: failedRun(result) }
  return { ok: true, canceled: false, path: dest, error: null }
}
