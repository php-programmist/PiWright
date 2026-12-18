import type { ProjectEntry } from '../../shared/ipc-contracts'
import { GLAB_UNEXPECTED_JSON, mrPipelinesQuery, parseMrPipelines, projectPathFromWebUrl, type GitLabMrPipeline } from '../../shared/gitlab-lists'
import {
  approveMrArgs,
  cancelAutoMergeArgs,
  cancelAutoMergeLegacyArgs,
  checkoutMrArgs,
  commentMrArgs,
  createMrArgs,
  diffMrArgs,
  mergeMrArgs,
  noteListArgs,
  parseCreatedMrIid,
  parseMergeOutcome,
  parseMergeRequestDetail,
  parseMrNotes,
  parseRepoDefaultBranch,
  parseUnifiedDiff,
  repoViewArgs,
  viewMrArgs,
  type GitLabDefaultBranchResult,
  type GitLabMrActionResult,
  type GitLabMrComment,
  type GitLabMrCreateOptions,
  type GitLabMrCreateResult,
  type GitLabMrDetail,
  type GitLabMrDiffResult,
  type GitLabMrMergeOptions,
  type GitLabMrViewResult
} from '../../shared/gitlab-mr'
import { glabJsonFormatUnsupported } from '../../shared/glab-probe'
import type { GlabRunResult, GitLabService } from './gitlab-service'

type Runner = Pick<GitLabService, 'run' | 'runJson'>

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

function actionResult(result: GlabRunResult): GitLabMrActionResult {
  if (result.code !== 0) {
    return { ok: false, error: failedRun(result), stdout: result.stdout, stderr: result.stderr }
  }
  return { ok: true, error: null, stdout: result.stdout, stderr: result.stderr }
}

/** `glab mr view` plus `glab mr note list`. A note-list failure still returns the merge request. */
export async function viewMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number
): Promise<GitLabMrViewResult> {
  const viewed = await gitlab.runJson<unknown>(project, repo, viewMrArgs(iid))
  if (!viewed.ok) {
    return { ok: false, detail: null, comments: [], error: failed(viewed.error), commentsError: null, pipelines: [] }
  }
  const detail = parseMergeRequestDetail(viewed.data)
  if (detail === null) {
    return { ok: false, detail: null, comments: [], error: GLAB_UNEXPECTED_JSON, commentsError: null, pipelines: [] }
  }
  const notes = await gitlab.runJson<unknown>(project, repo, noteListArgs(iid))
  let comments: GitLabMrComment[] = []
  let commentsError: string | null
  if (!notes.ok) {
    commentsError = failed(notes.error)
  } else {
    const parsed = parseMrNotes(notes.data)
    if (parsed === null) commentsError = GLAB_UNEXPECTED_JSON
    else {
      comments = parsed
      commentsError = null
    }
  }
  const pipelines = await mrPipelinesOf(gitlab, project, repo, detail)
  return { ok: true, detail, comments, error: null, commentsError, pipelines }
}

async function mrPipelinesOf(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  detail: GitLabMrDetail
): Promise<GitLabMrPipeline[]> {
  const path = projectPathFromWebUrl(detail.webUrl)
  if (path === null) return []
  const query = mrPipelinesQuery(path, detail.iid)
  const ran = await gitlab.run(project, repo, ['api', 'graphql', '-f', `query=${query}`])
  if (ran.code !== 0) return []
  try {
    return parseMrPipelines(JSON.parse(ran.stdout))
  } catch {
    return []
  }
}

function glabNotFound(result: GlabRunResult): boolean {
  return result.code !== 0 && /\b404\b/.test(`${result.stdout}\n${result.stderr}`)
}

/** Pre-19.5 cancel answers HTTP 201 even when `status` is `error`. */
function legacyCancelError(stdout: string): string | null {
  const trimmed = stdout.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const row = JSON.parse(trimmed) as unknown
    if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
    const record = row as Record<string, unknown>
    if (record['status'] !== 'error') return null
    return typeof record['message'] === 'string' && record['message'].length > 0
      ? record['message']
      : "Can't cancel the automatic merge"
  } catch {
    return null
  }
}

/** POST `cancel_auto_merge`. A 404 retries the pre-19.5 route. */
export async function cancelAutoMerge(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number
): Promise<GitLabMrActionResult> {
  const current = await gitlab.run(project, repo, cancelAutoMergeArgs(iid))
  const result = glabNotFound(current) ? await gitlab.run(project, repo, cancelAutoMergeLegacyArgs(iid)) : current
  if (result.code !== 0) return actionResult(result)
  const legacyError = legacyCancelError(result.stdout)
  if (legacyError !== null) return { ok: false, error: legacyError, stdout: result.stdout, stderr: result.stderr }
  return { ok: true, error: null, stdout: result.stdout, stderr: result.stderr }
}

/** Immediate merge keeps `mr merge`; auto-merge calls the merge API and judges its response. */
export async function mergeMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number,
  options: GitLabMrMergeOptions
): Promise<GitLabMrActionResult> {
  const result = await gitlab.run(project, repo, mergeMrArgs(iid, options))
  if (!options.autoMerge || result.code !== 0) return actionResult(result)
  let data: unknown
  try {
    data = JSON.parse(result.stdout)
  } catch {
    return { ok: true, error: null, stdout: result.stdout, stderr: result.stderr }
  }
  const outcome = parseMergeOutcome(data)
  if (outcome === null) return { ok: true, error: null, stdout: result.stdout, stderr: result.stderr }
  if (!outcome.merged) return { ok: true, error: null, stdout: 'Will auto-merge', stderr: result.stderr }
  if (outcome.pipelineStatus === 'success' || outcome.pipelineStatus === 'skipped') {
    return { ok: true, error: null, stdout: 'Merged', stderr: result.stderr }
  }
  const status = outcome.pipelineStatus
  return {
    ok: false,
    error:
      status !== null
        ? `Merge request merged before the pipeline succeeded (${status})`
        : 'Merge request merged before the pipeline succeeded',
    stdout: result.stdout,
    stderr: result.stderr
  }
}

/** `glab mr checkout <iid>` in the repo cwd. Does not pass `--worktree` or `--force`. */
export async function checkoutMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number
): Promise<GitLabMrActionResult> {
  return actionResult(await gitlab.run(project, repo, checkoutMrArgs(iid)))
}

/** `glab mr diff <iid> --color never`. Empty stdout is a successful empty file list. */
export async function diffMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number
): Promise<GitLabMrDiffResult> {
  const result = await gitlab.run(project, repo, diffMrArgs(iid))
  if (result.code !== 0) return { ok: false, files: [], error: failedRun(result) }
  return { ok: true, files: parseUnifiedDiff(result.stdout), error: null }
}

/** `glab mr approve <iid>`. No confirmation flag — the command does not prompt. */
export async function approveMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number
): Promise<GitLabMrActionResult> {
  return actionResult(await gitlab.run(project, repo, approveMrArgs(iid)))
}

/** `glab mr note create <iid> -m`. Non-zero exit keeps stderr for the tab. */
export async function commentMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number,
  message: string
): Promise<GitLabMrActionResult> {
  return actionResult(await gitlab.run(project, repo, commentMrArgs(iid, message)))
}

/** `glab repo view -F json`, field `default_branch`. */
export async function defaultBranchOf(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined
): Promise<GitLabDefaultBranchResult> {
  const viewed = await gitlab.runJson<unknown>(project, repo, repoViewArgs())
  if (!viewed.ok) return { ok: false, branch: null, error: failed(viewed.error) }
  const branch = parseRepoDefaultBranch(viewed.data)
  if (branch === null) return { ok: false, branch: null, error: GLAB_UNEXPECTED_JSON }
  return { ok: true, branch, error: null }
}

function withoutJsonFormat(args: string[]): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? ''
    if (arg === '-F=json' || arg === '--format=json') continue
    if ((arg === '-F' || arg === '--format') && args[i + 1] === 'json') {
      i += 1
      continue
    }
    out.push(arg)
  }
  return out
}

/** `glab mr create --yes -F json`. Does not push itself — glab may push when the source has no upstream. */
export async function createMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  options: GitLabMrCreateOptions
): Promise<GitLabMrCreateResult> {
  let result = await gitlab.run(project, repo, createMrArgs(options))
  if (result.code !== 0 && glabJsonFormatUnsupported(result)) {
    result = await gitlab.run(project, repo, withoutJsonFormat(createMrArgs(options)))
  }
  if (result.code !== 0) {
    return { ok: false, iid: null, error: failedRun(result), stdout: result.stdout, stderr: result.stderr }
  }
  const iid = parseCreatedMrIid(result.stdout)
  if (iid === null) {
    const stdout = result.stdout.trim()
    return {
      ok: false,
      iid: null,
      error: stdout.length > 0 ? stdout : 'glab did not return a merge request id',
      stdout: result.stdout,
      stderr: result.stderr
    }
  }
  return { ok: true, iid, error: null, stdout: result.stdout, stderr: result.stderr }
}
