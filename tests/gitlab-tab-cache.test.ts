import { beforeEach, describe, expect, it } from 'vitest'
import type { GitLabCiPipeline } from '../src/shared/gitlab-ci'
import type { GitLabMrDetail, GitLabMrDiffFile } from '../src/shared/gitlab-mr'
import {
  GITLAB_TAB_FRESH_MS,
  clearGitLabTabCaches,
  readMr,
  readMrDiff,
  readPipeline,
  refreshPlan,
  writeMr,
  writeMrDiff,
  writePipeline
} from '../src/renderer/src/views/gitlab/gitlab-tab-cache'

const mrValue = {
  detail: { title: 't' } as GitLabMrDetail,
  comments: [],
  commentsError: null,
  error: null,
  pipelines: []
}

describe('gitlab tab cache', () => {
  beforeEach(() => {
    clearGitLabTabCaches()
  })

  it('refreshPlan fetches immediately when nothing was fetched', () => {
    expect(refreshPlan(null, 1000)).toEqual({ fetchNow: true, waitMs: GITLAB_TAB_FRESH_MS })
  })

  it('refreshPlan waits for the remaining TTL just before expiry', () => {
    expect(refreshPlan(1000, 1000 + 59_999)).toEqual({ fetchNow: false, waitMs: 1 })
  })

  it('refreshPlan fetches immediately at exactly the TTL boundary', () => {
    expect(refreshPlan(1000, 1000 + GITLAB_TAB_FRESH_MS)).toEqual({ fetchNow: true, waitMs: GITLAB_TAB_FRESH_MS })
  })

  it('refreshPlan honors a custom freshMs', () => {
    expect(refreshPlan(1000, 1500, 2000)).toEqual({ fetchNow: false, waitMs: 1500 })
    expect(refreshPlan(1000, 3000, 2000)).toEqual({ fetchNow: true, waitMs: 2000 })
  })

  it('writeMr/readMr roundtrips before expiry and drops at exactly 60s', () => {
    writeMr('scope-a', mrValue, 10_000)
    expect(readMr('scope-a', 10_000)).toEqual({ ...mrValue, at: 10_000 })
    expect(readMr('scope-a', 69_999)).toEqual({ ...mrValue, at: 10_000 })
    expect(readMr('scope-a', 70_000)).toBeNull()
    expect(readMr('scope-b', 10_000)).toBeNull()
  })

  it('MR and pipeline caches do not collide on the same scope string', () => {
    writeMr('same-scope', mrValue, 10_000)
    const pipeline = { id: 1 } as GitLabCiPipeline
    writePipeline('same-scope', { pipeline, error: null }, 10_000)
    expect(readPipeline('same-scope', 10_000)).toEqual({ pipeline, error: null, at: 10_000 })
    expect(readMr('same-scope', 10_000)).toEqual({ ...mrValue, at: 10_000 })
  })

  it('stores and returns error payloads while fresh', () => {
    writeMr('scope-err', { detail: null, comments: [], commentsError: null, error: 'glab failed', pipelines: [] }, 10_000)
    expect(readMr('scope-err', 20_000)).toEqual({
      detail: null,
      comments: [],
      commentsError: null,
      error: 'glab failed',
      pipelines: [],
      at: 10_000
    })
    writePipeline('scope-err', { pipeline: null, error: 'boom' }, 10_000)
    expect(readPipeline('scope-err', 20_000)).toEqual({ pipeline: null, error: 'boom', at: 10_000 })
  })

  it('clearGitLabTabCaches empties both caches', () => {
    writeMr('scope-a', mrValue, 10_000)
    writePipeline('scope-b', { pipeline: null, error: null }, 10_000)
    writeMrDiff('scope-a', [])
    clearGitLabTabCaches()
    expect(readMr('scope-a', 10_000)).toBeNull()
    expect(readPipeline('scope-b', 10_000)).toBeNull()
    expect(readMrDiff('scope-a')).toBeNull()
  })

  it('keeps the mr diff list after the detail TTL', () => {
    const files: GitLabMrDiffFile[] = [
      { path: 'a.ts', oldPath: 'a.ts', binary: false, original: '', modified: 'x\n', additions: 1, deletions: 0 }
    ]
    writeMr('scope-a', mrValue, 10_000)
    writeMrDiff('scope-a', files)
    expect(readMr('scope-a', 80_000)).toBeNull()
    expect(readMrDiff('scope-a')).toEqual(files)
    expect(readMrDiff('scope-b')).toBeNull()
  })
})