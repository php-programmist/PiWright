import type { GitLabCiPipeline } from '../../../../shared/gitlab-ci'
import type { GitLabMrPipeline } from '../../../../shared/gitlab-lists'
import type { GitLabMrComment, GitLabMrDetail, GitLabMrDiffFile } from '../../../../shared/gitlab-mr'

export const GITLAB_TAB_FRESH_MS = 60_000

export interface MrCacheValue {
  detail: GitLabMrDetail | null
  comments: GitLabMrComment[]
  commentsError: string | null
  error: string | null
  pipelines: GitLabMrPipeline[]
}

export interface PipelineCacheValue {
  pipeline: GitLabCiPipeline | null
  error: string | null
}

interface Stamped<T> {
  at: number
  value: T
}

export function refreshPlan(fetchedAt: number | null, now: number, freshMs = GITLAB_TAB_FRESH_MS): { fetchNow: boolean; waitMs: number } {
  if (fetchedAt === null || now - fetchedAt >= freshMs) return { fetchNow: true, waitMs: freshMs }
  return { fetchNow: false, waitMs: fetchedAt + freshMs - now }
}

const mrCache = new Map<string, Stamped<MrCacheValue>>()
const pipelineCache = new Map<string, Stamped<PipelineCacheValue>>()
const mrDiffCache = new Map<string, GitLabMrDiffFile[]>()

function fresh<T>(entry: Stamped<T> | undefined, now: number): Stamped<T> | null {
  if (entry === undefined || now - entry.at >= GITLAB_TAB_FRESH_MS) return null
  return entry
}

export function readMr(scope: string, now: number): (MrCacheValue & { at: number }) | null {
  const entry = fresh(mrCache.get(scope), now)
  return entry === null ? null : { ...entry.value, at: entry.at }
}

export function writeMr(scope: string, value: MrCacheValue, now: number): void {
  mrCache.set(scope, { at: now, value })
}

export function readPipeline(scope: string, now: number): (PipelineCacheValue & { at: number }) | null {
  const entry = fresh(pipelineCache.get(scope), now)
  return entry === null ? null : { ...entry.value, at: entry.at }
}

export function writePipeline(scope: string, value: PipelineCacheValue, now: number): void {
  pipelineCache.set(scope, { at: now, value })
}

export function readMrDiff(scope: string): GitLabMrDiffFile[] | null {
  return mrDiffCache.get(scope) ?? null
}

export function writeMrDiff(scope: string, files: GitLabMrDiffFile[]): void {
  mrDiffCache.set(scope, files)
}

export function clearGitLabTabCaches(): void {
  mrCache.clear()
  pipelineCache.clear()
  mrDiffCache.clear()
}