import type { ProjectEntry } from '../../shared/ipc-contracts'
import { GLAB_UNEXPECTED_JSON } from '../../shared/gitlab-lists'
import {
  approveMrArgs,
  commentMrArgs,
  mergeMrArgs,
  noteListArgs,
  parseMergeRequestDetail,
  parseMrNotes,
  viewMrArgs,
  type GitLabMrActionResult,
  type GitLabMrMergeOptions,
  type GitLabMrViewResult
} from '../../shared/gitlab-mr'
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
    return { ok: false, detail: null, comments: [], error: failed(viewed.error), commentsError: null }
  }
  const detail = parseMergeRequestDetail(viewed.data)
  if (detail === null) {
    return { ok: false, detail: null, comments: [], error: GLAB_UNEXPECTED_JSON, commentsError: null }
  }
  const notes = await gitlab.runJson<unknown>(project, repo, noteListArgs(iid))
  if (!notes.ok) {
    return { ok: true, detail, comments: [], error: null, commentsError: failed(notes.error) }
  }
  const comments = parseMrNotes(notes.data)
  if (comments === null) {
    return { ok: true, detail, comments: [], error: null, commentsError: GLAB_UNEXPECTED_JSON }
  }
  return { ok: true, detail, comments, error: null, commentsError: null }
}

/** `glab mr merge <iid> --yes` plus squash / remove-source-branch only when set. Stdout is kept. */
export async function mergeMergeRequest(
  gitlab: Runner,
  project: ProjectEntry,
  repo: string | undefined,
  iid: number,
  options: GitLabMrMergeOptions
): Promise<GitLabMrActionResult> {
  return actionResult(await gitlab.run(project, repo, mergeMrArgs(iid, options)))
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
