import { describe, expect, it } from 'vitest'
import { GLAB_UNEXPECTED_JSON, parseMergeRequestList, parsePipelineList } from '../src/shared/gitlab-lists'
import { listMergeRequests, listPipelines } from '../src/main/gitlab/gitlab-lists'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import type { GlabJsonResult } from '../src/main/gitlab/gitlab-service'

const project: ProjectEntry = { kind: 'native', dir: 'D:/proj' }

function json<T>(data: unknown, ok = true, error: string | null = null): GlabJsonResult<T> {
  return { ok, data: ok ? (data as T) : null, error, code: ok ? 0 : 1, stdout: '', stderr: error ?? '' }
}

describe('parseMergeRequestList', () => {
  it('reads iid, branches and head_pipeline, and falls back to pipeline', () => {
    const rows = parseMergeRequestList([
      {
        iid: 12,
        title: 'Add feature',
        source_branch: 'feat',
        target_branch: 'main',
        head_pipeline: { id: 90, status: 'success' }
      },
      { iid: '7', title: 'Old', source_branch: 'old', target_branch: 'main', pipeline: { status: 'failed', id: 3 } },
      { iid: 8, title: 'Bare', source_branch: 'b', target_branch: 'main', head_pipeline: null },
      { title: 'no iid' }
    ])
    expect(rows).toEqual([
      { iid: 12, title: 'Add feature', sourceBranch: 'feat', targetBranch: 'main', pipelineStatus: 'success', pipelineId: 90 },
      { iid: 7, title: 'Old', sourceBranch: 'old', targetBranch: 'main', pipelineStatus: 'failed', pipelineId: 3 },
      { iid: 8, title: 'Bare', sourceBranch: 'b', targetBranch: 'main', pipelineStatus: null, pipelineId: null }
    ])
  })

  it('rejects a non-array', () => {
    expect(parseMergeRequestList({ merge_requests: [] })).toBeNull()
  })
})

describe('parsePipelineList', () => {
  it('keeps id, ref, status and an 8-char sha', () => {
    expect(parsePipelineList([{ id: 44, ref: 'main', status: 'running', sha: 'abcdef1234567890' }, { ref: 'nope' }])).toEqual([
      { id: 44, ref: 'main', status: 'running', sha: 'abcdef12' }
    ])
  })

  it('rejects a non-array', () => {
    expect(parsePipelineList({ pipelines: [] })).toBeNull()
  })
})

describe('gitlab list commands', () => {
  it('asks glab for open merge requests and pipelines without -F (runJson adds it)', async () => {
    const calls: string[][] = []
    const gitlab = {
      async runJson<T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> {
        calls.push(args)
        const data = args[0] === 'mr' ? [{ iid: 1, title: 'T', source_branch: 'a', target_branch: 'b' }] : [{ id: 5, ref: 'main', status: 'success', sha: '0123456789' }]
        return json(data as T)
      }
    }
    const mrs = await listMergeRequests(gitlab, project, 'web')
    const pipes = await listPipelines(gitlab, project, undefined)
    expect(calls).toEqual([['mr', 'list'], ['ci', 'list']])
    expect(mrs.ok).toBe(true)
    expect(mrs.items[0]?.iid).toBe(1)
    expect(pipes.items[0]?.sha).toBe('01234567')
  })

  it('returns stderr on a non-zero exit and does not treat an unexpected shape as an empty list', async () => {
    const denied = await listMergeRequests(
      { async runJson<T>() { return json<T>(null, false, '401 Unauthorized') } },
      project,
      undefined
    )
    expect(denied).toEqual({ ok: false, items: [], error: '401 Unauthorized' })
    const weird = await listPipelines(
      { async runJson<T>() { return json<T>({ pipelines: [] }) } },
      project,
      undefined
    )
    expect(weird).toEqual({ ok: false, items: [], error: GLAB_UNEXPECTED_JSON })
  })
})
