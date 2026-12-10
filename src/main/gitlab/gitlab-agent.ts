/** Запросы tools агента GitLab. Расширение pi только пересылает JSON; glab зовёт этот модуль через GitLabService. */
import { Buffer } from 'node:buffer'
import type { ProjectEntry } from '../../shared/ipc-contracts'
import { toHostAbsolute, toProjectRelative } from '../../shared/file-paths'
import { JOB_LOG_TAIL_BYTES } from '../../shared/gitlab-ci'
import { diffMrArgs, parseCreateMrOptions, type GitLabMrActionResult, type GitLabMrCreateResult } from '../../shared/gitlab-mr'
import { GITLAB_AGENT_PREFIX } from '../../../resources/gitlab/catalog'
import {
  cancelJob,
  cancelPipeline,
  downloadJobArtifacts,
  retryJob,
  traceJob,
  triggerJob,
  viewPipeline
} from './gitlab-ci'
import { listMergeRequests, listPipelines } from './gitlab-lists'
import {
  approveMergeRequest,
  checkoutMergeRequest,
  commentMergeRequest,
  createMergeRequest,
  mergeMergeRequest,
  viewMergeRequest
} from './gitlab-mr'
import type { GitLabService } from './gitlab-service'

export { GITLAB_AGENT_PREFIX }

const CLIP_DESCRIPTION = 2000
const CLIP_NOTE = 500
const NOTE_LIMIT = 20
const MESSAGE_LIMIT = 500

type Runner = Pick<GitLabService, 'run' | 'runJson' | 'runToFile'>

function record(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER) return value
  return null
}

function repoOf(body: Record<string, unknown>): string | undefined {
  const repo = body['repo']
  if (typeof repo !== 'string' || repo.length === 0) return undefined
  return repo
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

function headUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text)
  if (bytes.length <= maxBytes) return { text, truncated: false }
  let end = maxBytes
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end -= 1
  return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true }
}

function failed(error: string | null): { ok: false; error: string } {
  return { ok: false, error: error !== null && error.length > 0 ? error : 'glab failed' }
}

function action(result: GitLabMrActionResult): { ok: boolean; error?: string; message?: string } {
  if (!result.ok) return failed(result.error)
  const message = result.stdout.trim()
  if (message.length === 0) return { ok: true }
  return { ok: true, message: clip(message, MESSAGE_LIMIT) }
}

/** Каталог для zip: внутри проекта, иначе null. Относительный путь — от корня проекта. */
export function resolveArtifactDir(project: ProjectEntry, dest: string): string | null {
  if (dest.includes('\0')) return null
  const slash = dest.trim().replace(/\\/g, '/')
  if (slash.length === 0) return null
  const windows = project.kind !== 'ssh' && (project.dir.includes('\\') || /^[a-zA-Z]:/.test(project.dir))
  const absolute = /^[a-z]:\//i.test(slash) || slash.startsWith('/')
  if (!absolute) {
    const parts = slash.split('/').filter((part) => part !== '.' && part.length > 0)
    if (parts.length === 0 || parts.some((part) => part === '..')) return null
    return toHostAbsolute(project.dir, parts.join('/'), windows)
  }
  const relative = toProjectRelative(project.dir, dest)
  if (relative === null) {
    const same =
      slash.replace(/\/+$/, '').toLowerCase() === project.dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    return same ? project.dir : null
  }
  if (relative.split('/').some((part) => part === '..' || part.length === 0)) return null
  return toHostAbsolute(project.dir, relative, windows)
}

async function dispatch(gitlab: Runner, project: ProjectEntry, body: Record<string, unknown>): Promise<unknown> {
  const repo = repoOf(body)
  const actionName = body['action']
  if (actionName === 'mr_list') {
    const result = await listMergeRequests(gitlab, project, repo)
    return result.ok ? { ok: true, items: result.items } : failed(result.error)
  }
  if (actionName === 'ci_list') {
    const result = await listPipelines(gitlab, project, repo)
    return result.ok ? { ok: true, items: result.items } : failed(result.error)
  }
  if (actionName === 'mr_view') {
    const iid = positiveInt(body['iid'])
    if (iid === null) return failed('Invalid request.')
    const result = await viewMergeRequest(gitlab, project, repo, iid)
    if (!result.ok || result.detail === null) return failed(result.error)
    const detail = result.detail
    return {
      ok: true,
      iid: detail.iid,
      title: detail.title,
      description: clip(detail.description, CLIP_DESCRIPTION),
      author: detail.author,
      sourceBranch: detail.sourceBranch,
      targetBranch: detail.targetBranch,
      state: detail.state,
      draft: detail.draft,
      webUrl: detail.webUrl,
      pipelineStatus: detail.pipelineStatus,
      pipelineId: detail.pipelineId,
      comments: result.comments.slice(0, NOTE_LIMIT).map((note) => ({
        author: note.author,
        body: clip(note.body, CLIP_NOTE),
        file: note.file,
        line: note.line
      })),
      ...(result.commentsError !== null ? { commentsError: result.commentsError } : {})
    }
  }
  if (actionName === 'mr_diff') {
    const iid = positiveInt(body['iid'])
    if (iid === null) return failed('Invalid request.')
    const result = await gitlab.run(project, repo, diffMrArgs(iid))
    if (result.code !== 0) {
      const stderr = result.stderr.trim()
      return failed(stderr.length > 0 ? stderr : result.stdout.trim())
    }
    const clipped = headUtf8(result.stdout, JOB_LOG_TAIL_BYTES)
    return { ok: true, patch: clipped.text, truncated: clipped.truncated }
  }
  if (actionName === 'mr_checkout') {
    const iid = positiveInt(body['iid'])
    if (iid === null) return failed('Invalid request.')
    return action(await checkoutMergeRequest(gitlab, project, repo, iid))
  }
  if (actionName === 'mr_approve') {
    const iid = positiveInt(body['iid'])
    if (iid === null) return failed('Invalid request.')
    return action(await approveMergeRequest(gitlab, project, repo, iid))
  }
  if (actionName === 'mr_comment') {
    const iid = positiveInt(body['iid'])
    const message = typeof body['message'] === 'string' ? body['message'] : ''
    if (iid === null || message.trim().length === 0 || message.length > 20_000) return failed('Invalid request.')
    return action(await commentMergeRequest(gitlab, project, repo, iid, message))
  }
  if (actionName === 'mr_create') {
    const options = parseCreateMrOptions({
      sourceBranch: body['source'],
      targetBranch: body['target'],
      title: body['title'],
      description: typeof body['description'] === 'string' ? body['description'] : '',
      draft: body['draft'] === true
    })
    if (options === null) return failed('Invalid request.')
    const result: GitLabMrCreateResult = await createMergeRequest(gitlab, project, repo, options)
    if (!result.ok) return failed(result.error)
    return { ok: true, iid: result.iid }
  }
  if (actionName === 'mr_merge') {
    const iid = positiveInt(body['iid'])
    if (iid === null) return failed('Invalid request.')
    return action(
      await mergeMergeRequest(gitlab, project, repo, iid, {
        squash: body['squash'] === true,
        removeSourceBranch: body['removeSourceBranch'] === true,
        autoMerge: false
      })
    )
  }
  if (actionName === 'ci_get') {
    const pipelineId = positiveInt(body['pipelineId'])
    if (pipelineId === null) return failed('Invalid request.')
    const result = await viewPipeline(gitlab, project, repo, pipelineId)
    if (!result.ok || result.pipeline === null) return failed(result.error)
    const pipeline = result.pipeline
    return {
      ok: true,
      id: pipeline.id,
      status: pipeline.status,
      ref: pipeline.ref,
      sha: pipeline.sha,
      webUrl: pipeline.webUrl,
      jobs: pipeline.jobs
    }
  }
  if (actionName === 'ci_log') {
    const pipelineId = positiveInt(body['pipelineId'])
    const jobId = positiveInt(body['jobId'])
    if (pipelineId === null || jobId === null) return failed('Invalid request.')
    const result = await traceJob(gitlab, project, repo, pipelineId, jobId)
    if (!result.ok) return failed(result.error)
    return { ok: true, text: result.text, truncated: result.truncated }
  }
  if (actionName === 'ci_retry' || actionName === 'ci_cancel_job' || actionName === 'ci_trigger') {
    const jobId = positiveInt(body['jobId'])
    if (jobId === null) return failed('Invalid request.')
    const run =
      actionName === 'ci_retry' ? retryJob : actionName === 'ci_cancel_job' ? cancelJob : triggerJob
    const result = await run(gitlab, project, repo, jobId)
    if (!result.ok) return failed(result.error)
    const message = result.stdout.trim()
    return message.length > 0 ? { ok: true, message: clip(message, MESSAGE_LIMIT) } : { ok: true }
  }
  if (actionName === 'ci_cancel_pipeline') {
    const pipelineId = positiveInt(body['pipelineId'])
    if (pipelineId === null) return failed('Invalid request.')
    const result = await cancelPipeline(gitlab, project, repo, pipelineId)
    if (!result.ok) return failed(result.error)
    const message = result.stdout.trim()
    return message.length > 0 ? { ok: true, message: clip(message, MESSAGE_LIMIT) } : { ok: true }
  }
  if (actionName === 'ci_artifacts') {
    const pipelineId = positiveInt(body['pipelineId'])
    const jobId = positiveInt(body['jobId'])
    const dest = typeof body['dest'] === 'string' ? body['dest'] : ''
    if (pipelineId === null || jobId === null || dest.length === 0) return failed('Invalid request.')
    const dir = resolveArtifactDir(project, dest)
    if (dir === null) return failed('Path is outside the project.')
    const result = await downloadJobArtifacts(gitlab, project, repo, pipelineId, jobId, dir)
    if (!result.ok) return failed(result.error)
    return { ok: true, path: result.path }
  }
  return failed('Invalid request.')
}

export async function gitlabAgentCall(gitlab: Runner, project: ProjectEntry, body: unknown): Promise<unknown> {
  const row = record(body)
  if (row === null) return failed('Invalid request.')
  return dispatch(gitlab, project, row)
}

export function decodeGitlabAgentTitle(title: string): unknown | undefined {
  if (!title.startsWith(GITLAB_AGENT_PREFIX)) return undefined
  try {
    return JSON.parse(Buffer.from(title.slice(GITLAB_AGENT_PREFIX.length), 'base64').toString('utf8'))
  } catch {
    return null
  }
}
