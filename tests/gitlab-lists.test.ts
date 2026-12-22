import { describe, expect, it } from 'vitest'
import {
  GLAB_UNEXPECTED_JSON,
  mergePipelineNodes,
  mergeRequestPipelineQuery,
  mrPipelinesQuery,
  mrProjectPath,
  parseMergeRequestList,
  parseMrPipelines,
  parsePipelineList,
  projectPathFromRef,
  projectPathFromWebUrl
} from '../src/shared/gitlab-lists'
import { listMergeRequests, listPipelines } from '../src/main/gitlab/gitlab-lists'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import type { GlabJsonResult, GlabRunResult } from '../src/main/gitlab/gitlab-service'

const project: ProjectEntry = { kind: 'native', dir: 'D:/proj' }

function braceBalance(query: string): [number, number] {
  return [query.split('{').length - 1, query.split('}').length - 1]
}

describe('graphql query templates', () => {
  it('mrPipelinesQuery is brace-balanced', () => {
    expect(braceBalance(mrPipelinesQuery('overseer/core', 431))).toEqual([9, 9])
  })
  it('mergeRequestPipelineQuery is brace-balanced', () => {
    expect(braceBalance(mergeRequestPipelineQuery('overseer/core', [1, 2]))).toEqual([9, 9])
  })
})

function json<T>(data: unknown, ok = true, error: string | null = null): GlabJsonResult<T> {
  return { ok, data: ok ? (data as T) : null, error, code: ok ? 0 : 1, stdout: '', stderr: error ?? '' }
}

function run(code: number, stdout: string, stderr = ''): GlabRunResult {
  return { code, stdout, stderr }
}

describe('project path extraction', () => {
  it('reads the path from references.full before the last !', () => {
    expect(projectPathFromRef('group/sub/proj!425')).toBe('group/sub/proj')
    expect(projectPathFromRef('no-bang')).toBeNull()
    expect(mrProjectPath([{ references: { full: 'g/p!1' } }])).toBe('g/p')
  })

  it('reads the path from the web_url pathname', () => {
    expect(projectPathFromWebUrl('https://git.example.com/group/proj/-/merge_requests/12')).toBe('group/proj')
    expect(projectPathFromWebUrl('https://git.example.com/group/proj')).toBeNull()
    expect(mrProjectPath([{ web_url: 'https://git.example.com/g/s/p/-/merge_requests/3' }])).toBe('g/s/p')
  })
})

describe('mergePipelineNodes', () => {
  it('lowercases SUCCESS and maps the gid to a numeric id', () => {
    const rows = parseMergeRequestList([{ iid: 425, title: 'T', source_branch: 'a', target_branch: 'b' }])
    expect(rows).not.toBeNull()
    mergePipelineNodes(
      { data: { project: { mergeRequests: { nodes: [{ iid: '425', headPipeline: { id: 'gid://gitlab/Ci::Pipeline/99', status: 'SUCCESS' } }] } } } },
      rows as NonNullable<typeof rows>
    )
    expect(rows?.[0]).toEqual({
      iid: 425, title: 'T', sourceBranch: 'a', targetBranch: 'b', pipelineStatus: 'success', pipelineId: 99, stages: []
    })
  })

  it('leaves a null headPipeline null and does not clobber an existing status', () => {
    const rows = parseMergeRequestList([
      { iid: 1, title: 'A', source_branch: 'a', target_branch: 'b' },
      { iid: 2, title: 'B', source_branch: 'a', target_branch: 'b', head_pipeline: { id: 5, status: 'failed' } }
    ])
    expect(rows).not.toBeNull()
    mergePipelineNodes(
      {
        data: {
          project: {
            mergeRequests: {
              nodes: [
                { iid: 1, headPipeline: null },
                { iid: 2, headPipeline: { id: 'gid://gitlab/Ci::Pipeline/6', status: 'SUCCESS' } },
                { iid: 99, headPipeline: { id: 7, status: 'FAILED' } }
              ]
            }
          }
        }
      },
      rows as NonNullable<typeof rows>
    )
    expect(rows?.[0]?.pipelineStatus).toBeNull()
    expect(rows?.[1]?.pipelineStatus).toBe('failed')
    expect(rows?.[1]?.pipelineId).toBe(5)
    expect(rows).toHaveLength(2)
  })
})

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
      { iid: 12, title: 'Add feature', sourceBranch: 'feat', targetBranch: 'main', pipelineStatus: 'success', pipelineId: 90, stages: [] },
      { iid: 7, title: 'Old', sourceBranch: 'old', targetBranch: 'main', pipelineStatus: 'failed', pipelineId: 3, stages: [] },
      { iid: 8, title: 'Bare', sourceBranch: 'b', targetBranch: 'main', pipelineStatus: null, pipelineId: null, stages: [] }
    ])
  })

  it('rejects a non-array', () => {
    expect(parseMergeRequestList({ merge_requests: [] })).toBeNull()
  })
})

describe('parseMrPipelines', () => {
  const payload = {
    data: {
      project: {
        mergeRequest: {
          pipelines: {
            nodes: [
              {
                id: 'gid://gitlab/Ci::Pipeline/900',
                status: 'RUNNING',
                sha: 'a1b2c3d899',
                stages: {
                  nodes: [
                    { name: 'build', status: 'SUCCESS', jobs: { nodes: [{ name: 'compile', status: 'SUCCESS' }] } },
                    { name: 'test', status: 'SUCCESS', jobs: { nodes: [{ name: 'rspec', status: 'FAILED' }, { name: 'lint', status: 'SUCCESS' }] } }
                  ]
                }
              }
            ]
          }
        }
      }
    }
  }

  it('reads gid ids, 8-char shas, lowercased statuses and the worst job per stage', () => {
    expect(parseMrPipelines(payload)).toEqual([
      {
        id: 900,
        status: 'running',
        sha: 'a1b2c3d8',
        stages: [
          { name: 'build', status: 'success', jobs: [{ name: 'compile', status: 'success' }] },
          { name: 'test', status: 'failed', jobs: [{ name: 'rspec', status: 'failed' }, { name: 'lint', status: 'success' }] }
        ]
      }
    ])
  })

  it('returns an empty list for a bad payload', () => {
    expect(parseMrPipelines(null)).toEqual([])
    expect(parseMrPipelines({ data: {} })).toEqual([])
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
      },
      async run(): Promise<GlabRunResult> {
        return run(0, '{}')
      }
    }
    const mrs = await listMergeRequests(gitlab, project, 'web')
    const pipes = await listPipelines(gitlab, project, undefined)
    expect(calls).toEqual([['mr', 'list'], ['repo', 'view'], ['ci', 'list']])
    expect(mrs.ok).toBe(true)
    expect(mrs.items[0]?.iid).toBe(1)
    expect(pipes.items[0]?.sha).toBe('01234567')
  })

  it('returns stderr on a non-zero exit and does not treat an unexpected shape as an empty list', async () => {
    const denied = await listMergeRequests(
      { async runJson<T>() { return json<T>(null, false, '401 Unauthorized') }, async run() { return run(0, '{}') } },
      project,
      undefined
    )
    expect(denied).toEqual({ ok: false, items: [], error: '401 Unauthorized' })
  })

  it('enriches a pipeline-less list with one graphql call, no repo view', async () => {
    const calls: string[][] = []
    let query = ''
    const gitlab = {
      async runJson<T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> {
        calls.push(args)
        return json<T>([
          { iid: 425, title: 'A', source_branch: 'a', target_branch: 'main', references: { full: 'group/proj!425' } },
          { iid: 12, title: 'B', source_branch: 'b', target_branch: 'main' }
        ])
      },
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        calls.push(args)
        query = args[3] ?? ''
        return run(0, JSON.stringify({
          data: {
            project: {
              mergeRequests: {
                nodes: [
                  { iid: '425', headPipeline: { id: 'gid://gitlab/Ci::Pipeline/99', status: 'SUCCESS' } },
                  { iid: 12, headPipeline: null }
                ]
              }
            }
          }
        }))
      }
    }
    const result = await listMergeRequests(gitlab, project, 'web')
    expect(calls[0]).toEqual(['mr', 'list'])
    expect(calls[1]?.[0]).toBe('api')
    expect(calls[1]?.[1]).toBe('graphql')
    expect(calls[1]?.[2]).toBe('-f')
    expect(query).toContain('fullPath: "group/proj"')
    expect(query).toContain('iids: ["425", "12"]')
    expect(result.ok).toBe(true)
    expect(result.items[0]?.pipelineStatus).toBe('success')
    expect(result.items[0]?.pipelineId).toBe(99)
    expect(result.items[1]?.pipelineStatus).toBeNull()
    expect(calls.every((args) => !(args[0] === 'repo'))).toBe(true)
  })

  it('falls back to repo view path_with_namespace when the list has no references or web_url', async () => {
    const gitlab = {
      async runJson<T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> {
        if (args[0] === 'mr') return json<T>([{ iid: 1, title: 'T', source_branch: 'a', target_branch: 'b' }])
        return json<T>({ path_with_namespace: 'g/p' })
      },
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        expect(args[3]).toContain('fullPath: "g/p"')
        return run(0, JSON.stringify({ data: { project: { mergeRequests: { nodes: [{ iid: 1, headPipeline: { id: 3, status: 'RUNNING' } }] } } } }))
      }
    }
    const result = await listMergeRequests(gitlab, project, undefined)
    expect(result.items[0]?.pipelineStatus).toBe('running')
    expect(result.items[0]?.pipelineId).toBe(3)
  })

  it('keeps the list ok with null statuses when graphql fails', async () => {
    const gitlab = {
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        return json<T>([{ iid: 1, title: 'T', source_branch: 'a', target_branch: 'b', references: { full: 'g/p!1' } }])
      },
      async run(): Promise<GlabRunResult> {
        return run(1, '', 'boom')
      }
    }
    const result = await listMergeRequests(gitlab, project, undefined)
    expect(result).toEqual({
      ok: true,
      items: [{ iid: 1, title: 'T', sourceBranch: 'a', targetBranch: 'b', pipelineStatus: null, pipelineId: null, stages: [] }],
      error: null
    })
  })

  it('attaches graphql stages onto a row that already carries a REST status without clobbering it', async () => {
    const gitlab = {
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        return json<T>([{ iid: 1, title: 'T', source_branch: 'a', target_branch: 'b', head_pipeline: { id: 4, status: 'failed' }, references: { full: 'g/p!1' } }])
      },
      async run(): Promise<GlabRunResult> {
        return run(0, JSON.stringify({
          data: {
            project: {
              mergeRequests: {
                nodes: [
                  { iid: 1, headPipeline: { id: 9, status: 'SUCCESS', stages: { nodes: [{ name: 'test', status: 'SUCCESS', jobs: { nodes: [{ name: 'rspec', status: 'FAILED' }] } }] } } }
                ]
              }
            }
          }
        }))
      }
    }
    const result = await listMergeRequests(gitlab, project, undefined)
    expect(result.items[0]?.pipelineStatus).toBe('failed')
    expect(result.items[0]?.pipelineId).toBe(4)
    expect(result.items[0]?.stages).toEqual([{ name: 'test', status: 'failed', jobs: [{ name: 'rspec', status: 'failed' }] }])
  })

  it('keeps the REST status and empty stages when graphql fails', async () => {
    const gitlab = {
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        return json<T>([{ iid: 1, title: 'T', source_branch: 'a', target_branch: 'b', head_pipeline: { id: 4, status: 'failed' }, references: { full: 'g/p!1' } }])
      },
      async run(): Promise<GlabRunResult> {
        return run(1, '', 'boom')
      }
    }
    const result = await listMergeRequests(gitlab, project, undefined)
    expect(result.items[0]?.pipelineStatus).toBe('failed')
    expect(result.items[0]?.pipelineId).toBe(4)
    expect(result.items[0]?.stages).toEqual([])
  })

  it('skips enrichment for an empty list', async () => {
    const gitlab = {
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        return json<T>([])
      },
      async run(): Promise<GlabRunResult> {
        throw new Error('run must not be called')
      }
    }
    const result = await listMergeRequests(gitlab, project, undefined)
    expect(result).toEqual({ ok: true, items: [], error: null })
    const weird = await listPipelines(
      { async runJson<T>() { return json<T>({ pipelines: [] }) }, async run() { return run(0, '{}') } },
      project,
      undefined
    )
    expect(weird).toEqual({ ok: false, items: [], error: GLAB_UNEXPECTED_JSON })
  })
})
