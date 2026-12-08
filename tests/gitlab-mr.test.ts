import { describe, expect, it } from 'vitest'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import {
  approveMrArgs,
  commentMrArgs,
  mergeMrArgs,
  noteListArgs,
  parseMergeRequestDetail,
  parseMrNotes,
  viewMrArgs
} from '../src/shared/gitlab-mr'
import { approveMergeRequest, commentMergeRequest, mergeMergeRequest, viewMergeRequest } from '../src/main/gitlab/gitlab-mr'
import type { GlabJsonResult, GlabRunResult } from '../src/main/gitlab/gitlab-service'
import { useSessionsStore } from '../src/renderer/src/stores/sessions'
import { useTabsStore } from '../src/renderer/src/stores/tabs'

const project: ProjectEntry = { kind: 'native', dir: 'D:/proj' }

function json<T>(data: unknown, ok = true, error: string | null = null): GlabJsonResult<T> {
  return { ok, data: ok ? (data as T) : null, error, code: ok ? 0 : 1, stdout: '', stderr: error ?? '' }
}

function runResult(code: number, stdout = '', stderr = ''): GlabRunResult {
  return { code, stdout, stderr }
}

const detailJson = {
  iid: 12,
  title: 'Add feature',
  description: 'Body',
  author: { username: 'ada' },
  source_branch: 'feat',
  target_branch: 'main',
  state: 'opened',
  draft: false,
  web_url: 'https://gitlab.example/mr/12',
  head_pipeline: { id: 90, status: 'running', ref: 'feat' }
}

describe('parseMergeRequestDetail', () => {
  it('reads the merge request and the head pipeline', () => {
    expect(parseMergeRequestDetail(detailJson)).toEqual({
      iid: 12,
      title: 'Add feature',
      description: 'Body',
      author: 'ada',
      sourceBranch: 'feat',
      targetBranch: 'main',
      state: 'opened',
      draft: false,
      webUrl: 'https://gitlab.example/mr/12',
      pipelineStatus: 'running',
      pipelineId: 90,
      pipelineRef: 'feat'
    })
  })

  it('falls back to pipeline and rejects a list payload', () => {
    expect(parseMergeRequestDetail({ iid: 3, title: 'Old', pipeline: { id: 4, status: 'failed' } })?.pipelineStatus).toBe('failed')
    expect(parseMergeRequestDetail([detailJson])).toBeNull()
    expect(parseMergeRequestDetail({ title: 'no iid' })).toBeNull()
  })
})

describe('parseMrNotes', () => {
  it('flattens non-system notes and keeps a diff location', () => {
    const notes = parseMrNotes([
      {
        id: 'disc-1',
        notes: [
          { id: 7, system: false, body: '  LGTM  ', author: { username: 'ada' } },
          { id: 8, system: true, body: 'assigned to bob', author: { username: 'gitlab' } }
        ]
      },
      {
        id: 'disc-2',
        notes: [
          {
            id: 9,
            body: 'line',
            author: { name: 'Bea' },
            position: { new_path: 'src/a.ts', new_line: 4 }
          }
        ]
      }
    ])
    expect(notes).toEqual([
      { id: 'disc-1:7', author: 'ada', body: 'LGTM', file: null, line: null },
      { id: 'disc-2:9', author: 'Bea', body: 'line', file: 'src/a.ts', line: 4 }
    ])
  })

  it('rejects a non-array', () => {
    expect(parseMrNotes({ notes: [] })).toBeNull()
  })
})

describe('merge request commands', () => {
  it('adds squash and remove-source-branch only when set, and never auto-merge', () => {
    const cases = [
      mergeMrArgs(12, { squash: false, removeSourceBranch: false }),
      mergeMrArgs(12, { squash: true, removeSourceBranch: false }),
      mergeMrArgs(12, { squash: false, removeSourceBranch: true }),
      mergeMrArgs(12, { squash: true, removeSourceBranch: true })
    ]
    expect(cases[0]).toEqual(['mr', 'merge', '12', '--yes'])
    expect(cases[1]).toEqual(['mr', 'merge', '12', '--yes', '--squash'])
    expect(cases[2]).toEqual(['mr', 'merge', '12', '--yes', '--remove-source-branch'])
    expect(cases[3]).toEqual(['mr', 'merge', '12', '--yes', '--squash', '--remove-source-branch'])
    for (const args of cases) expect(args.join(' ')).not.toContain('auto-merge')
    expect(approveMrArgs(12)).toEqual(['mr', 'approve', '12'])
    expect(commentMrArgs(12, 'hello')).toEqual(['mr', 'note', 'create', '12', '-m', 'hello'])
    expect(viewMrArgs(12)).toEqual(['mr', 'view', '12'])
    expect(noteListArgs(12)).toEqual(['mr', 'note', 'list', '12'])
  })

  it('views the merge request even when note list fails, and keeps merge stdout', async () => {
    const calls: string[][] = []
    const gitlab = {
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        calls.push(args)
        if (args[1] === 'merge') return runResult(0, '✓ Auto-merge enabled\n')
        if (args[1] === 'approve') return runResult(1, '', 'approve denied')
        return runResult(3, '', 'note failed')
      },
      async runJson<T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> {
        calls.push(args)
        if (args[1] === 'view') return json(detailJson)
        return json<T>(null, false, 'notes unavailable')
      }
    }
    const viewed = await viewMergeRequest(gitlab, project, 'web', 12)
    expect(viewed.ok).toBe(true)
    expect(viewed.detail?.iid).toBe(12)
    expect(viewed.comments).toEqual([])
    expect(viewed.commentsError).toBe('notes unavailable')
    const merged = await mergeMergeRequest(gitlab, project, 'web', 12, { squash: true, removeSourceBranch: false })
    expect(merged).toEqual({ ok: true, error: null, stdout: '✓ Auto-merge enabled\n', stderr: '' })
    const approved = await approveMergeRequest(gitlab, project, undefined, 12)
    expect(approved.ok).toBe(false)
    expect(approved.error).toBe('approve denied')
    const noted = await commentMergeRequest(gitlab, project, undefined, 12, 'hello')
    expect(noted.ok).toBe(false)
    expect(noted.error).toBe('note failed')
    expect(noted.stderr).toBe('note failed')
    expect(calls).toEqual([
      ['mr', 'view', '12'],
      ['mr', 'note', 'list', '12'],
      ['mr', 'merge', '12', '--yes', '--squash'],
      ['mr', 'approve', '12'],
      ['mr', 'note', 'create', '12', '-m', 'hello']
    ])
  })
})

describe('gitlab mr tab identity', () => {
  it('focuses the already open merge request and does not store iid in path', () => {
    useSessionsStore.setState({ settings: null })
    useTabsStore.setState({ mru: [], byProject: {}, activeProjectKey: null })
    const open = (iid: number, repo: string): void => {
      useTabsStore.getState().openTab(project, { kind: 'gitlab-mr', iid, title: `MR ${iid}`, repo })
    }
    open(4, 'web')
    open(9, 'web')
    open(4, 'web')
    open(4, 'api')
    const entry = Object.values(useTabsStore.getState().byProject)[0]
    expect(entry?.tabs).toHaveLength(3)
    expect(entry?.activeId).toBe('gitlab-mr\u0000api\u00004')
    expect(entry?.tabs.every((tab) => tab.path === undefined && tab.kind === 'gitlab-mr')).toBe(true)
  })
})
