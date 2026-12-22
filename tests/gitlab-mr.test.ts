import { describe, expect, it } from 'vitest'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import {
  approveMrArgs,
  checkoutMrArgs,
  commentMrArgs,
  createMrArgs,
  diffMrArgs,
  cancelAutoMergeArgs,
  cancelAutoMergeLegacyArgs,
  mergeMrArgs,
  noteListArgs,
  parseCreateMrOptions,
  parseCreatedMrIid,
  parseMergeOutcome,
  parseMergeRequestDetail,
  parseMrNotes,
  parseRepoDefaultBranch,
  parseUnifiedDiff,
  pipelineAwaitsChecks,
  firstCommitSubject,
  viewMrArgs
} from '../src/shared/gitlab-mr'
import {
  approveMergeRequest,
  checkoutMergeRequest,
  commentMergeRequest,
  createMergeRequest,
  defaultBranchOf,
  diffMergeRequest,
  cancelAutoMerge,
  mergeMergeRequest,
  viewMergeRequest
} from '../src/main/gitlab/gitlab-mr'
import type { GlabJsonResult, GlabRunResult } from '../src/main/gitlab/gitlab-service'
import { useSessionsStore } from '../src/renderer/src/stores/sessions'
import { tabId, useTabsStore } from '../src/renderer/src/stores/tabs'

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
  web_url: 'https://gitlab.example/group/proj/-/merge_requests/12',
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
      webUrl: 'https://gitlab.example/group/proj/-/merge_requests/12',
      pipelineStatus: 'running',
      pipelineId: 90,
      pipelineRef: 'feat',
      mergeWhenPipelineSucceeds: false
    })
    expect(parseMergeRequestDetail({ ...detailJson, merge_when_pipeline_succeeds: true })?.mergeWhenPipelineSucceeds).toBe(true)
  })

  it('falls back to pipeline and rejects a list payload', () => {
    expect(parseMergeRequestDetail({ iid: 3, title: 'Old', pipeline: { id: 4, status: 'failed' } })?.pipelineStatus).toBe('failed')
    expect(parseMergeRequestDetail([detailJson])).toBeNull()
    expect(parseMergeRequestDetail({ title: 'no iid' })).toBeNull()
  })
})

describe('parseMergeOutcome', () => {
  it('reads state and the head pipeline, falling back to pipeline', () => {
    expect(parseMergeOutcome({ iid: 12, state: 'opened', head_pipeline: { status: 'running' } })).toEqual({
      merged: false,
      pipelineStatus: 'running'
    })
    expect(parseMergeOutcome({ iid: 12, state: 'merged', head_pipeline: { status: 'running' } })).toEqual({
      merged: true,
      pipelineStatus: 'running'
    })
    expect(parseMergeOutcome({ iid: 12, state: 'merged', head_pipeline: { status: 'success' } })).toEqual({
      merged: true,
      pipelineStatus: 'success'
    })
    expect(parseMergeOutcome({ iid: 12, state: 'merged', pipeline: { status: 'failed' } })).toEqual({
      merged: true,
      pipelineStatus: 'failed'
    })
    expect(parseMergeOutcome({ state: 'merged' })).toBeNull()
    expect(parseMergeOutcome(['merged'])).toBeNull()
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
  it('waits through the merge API when auto-merge is on, and merges immediately otherwise', () => {
    const cases = [
      mergeMrArgs(12, { squash: false, removeSourceBranch: false, autoMerge: false }),
      mergeMrArgs(12, { squash: true, removeSourceBranch: false, autoMerge: false }),
      mergeMrArgs(12, { squash: false, removeSourceBranch: true, autoMerge: false }),
      mergeMrArgs(12, { squash: true, removeSourceBranch: true, autoMerge: false }),
      mergeMrArgs(12, { squash: true, removeSourceBranch: true, autoMerge: true }),
      mergeMrArgs(12, { squash: false, removeSourceBranch: false, autoMerge: true })
    ]
    expect(cases[0]).toEqual(['mr', 'merge', '12', '--yes'])
    expect(cases[1]).toEqual(['mr', 'merge', '12', '--yes', '--squash'])
    expect(cases[2]).toEqual(['mr', 'merge', '12', '--yes', '--remove-source-branch'])
    expect(cases[3]).toEqual(['mr', 'merge', '12', '--yes', '--squash', '--remove-source-branch'])
    expect(cases[4]).toEqual([
      'api',
      '--method',
      'PUT',
      'projects/:fullpath/merge_requests/12/merge',
      '--field',
      'auto_merge=true',
      '--field',
      'merge_when_pipeline_succeeds=true',
      '--field',
      'squash=true',
      '--field',
      'should_remove_source_branch=true'
    ])
    expect(cases[5]).toEqual([
      'api',
      '--method',
      'PUT',
      'projects/:fullpath/merge_requests/12/merge',
      '--field',
      'auto_merge=true',
      '--field',
      'merge_when_pipeline_succeeds=true'
    ])
    for (const args of cases.slice(0, 4)) {
      expect(args.join(' ')).not.toContain('auto-merge')
      expect(args.join(' ')).not.toContain('auto_merge')
    }
    for (const args of cases.slice(4)) expect(args).not.toContain('--auto-merge')
    expect(approveMrArgs(12)).toEqual(['mr', 'approve', '12'])
    expect(commentMrArgs(12, 'hello')).toEqual(['mr', 'note', 'create', '12', '-m', 'hello'])
    expect(cancelAutoMergeArgs(12)).toEqual([
      'api',
      '--method',
      'POST',
      'projects/:fullpath/merge_requests/12/cancel_auto_merge'
    ])
    expect(cancelAutoMergeLegacyArgs(12)).toEqual([
      'api',
      '--method',
      'POST',
      'projects/:fullpath/merge_requests/12/cancel_merge_when_pipeline_succeeds'
    ])
    expect(viewMrArgs(12)).toEqual(['mr', 'view', '12'])
    expect(noteListArgs(12)).toEqual(['mr', 'note', 'list', '12'])
  })

  it('reports awaiting pipeline checks', () => {
    for (const status of ['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled', 'manual']) {
      expect(pipelineAwaitsChecks(status)).toBe(true)
    }
    for (const status of [null, 'success', 'failed', 'canceled', 'cancelled', 'skipped', '']) {
      expect(pipelineAwaitsChecks(status)).toBe(false)
    }
  })

  it('cancels auto-merge, retries the old route only on 404, and rejects a legacy status error', async () => {
    const calls: string[][] = []
    const gitlab = {
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        calls.push(args)
        const path = args[3] ?? ''
        if (path.endsWith('/cancel_auto_merge') && calls.length === 1) return runResult(1, '', '404 Not Found')
        if (path.endsWith('/cancel_merge_when_pipeline_succeeds') && calls.length === 2) {
          return runResult(0, '{"message":"Can\'t cancel the automatic merge","status":"error"}\n')
        }
        if (path.endsWith('/cancel_auto_merge')) return runResult(1, '', '409 Conflict')
        return runResult(0, '{"id":12}\n')
      },
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        throw new Error('unused')
      }
    }
    const legacy = await cancelAutoMerge(gitlab, project, 'web', 12)
    expect(legacy.ok).toBe(false)
    expect(legacy.error).toBe("Can't cancel the automatic merge")
    const denied = await cancelAutoMerge(gitlab, project, 'web', 12)
    expect(denied.ok).toBe(false)
    expect(denied.error).toContain('409')
    expect(calls.map((args) => args[3])).toEqual([
      'projects/:fullpath/merge_requests/12/cancel_auto_merge',
      'projects/:fullpath/merge_requests/12/cancel_merge_when_pipeline_succeeds',
      'projects/:fullpath/merge_requests/12/cancel_auto_merge'
    ])
  })

  it('judges the auto-merge outcome from the merge API response', async () => {
    const gitlab = {
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        const path = args[3] ?? ''
        if (path.endsWith('/merge_requests/21/merge')) return runResult(0, '{"iid":21,"state":"opened","head_pipeline":{"status":"running"}}\n')
        if (path.endsWith('/merge_requests/22/merge')) return runResult(0, '{"iid":22,"state":"merged","head_pipeline":{"status":"running"}}\n')
        if (path.endsWith('/merge_requests/23/merge')) return runResult(0, '{"iid":23,"state":"merged","head_pipeline":{"status":"success"}}\n')
        if (path.endsWith('/merge_requests/24/merge')) return runResult(0, 'Auto-merge enabled\nflag-auto-merge\n')
        return runResult(1, '', '405 Method Not Allowed')
      },
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        throw new Error('unused')
      }
    }
    const waiting = await mergeMergeRequest(gitlab, project, 'web', 21, { squash: false, removeSourceBranch: false, autoMerge: true })
    expect(waiting).toEqual({ ok: true, error: null, stdout: 'Will auto-merge', stderr: '' })
    const mergedNow = await mergeMergeRequest(gitlab, project, 'web', 22, { squash: false, removeSourceBranch: false, autoMerge: true })
    expect(mergedNow.ok).toBe(false)
    expect(mergedNow.error).toContain('merged before the pipeline succeeded')
    expect(mergedNow.error).toContain('running')
    const mergedOk = await mergeMergeRequest(gitlab, project, 'web', 23, { squash: false, removeSourceBranch: false, autoMerge: true })
    expect(mergedOk).toEqual({ ok: true, error: null, stdout: 'Merged', stderr: '' })
    const plain = await mergeMergeRequest(gitlab, project, 'web', 24, { squash: false, removeSourceBranch: false, autoMerge: true })
    expect(plain).toEqual({ ok: true, error: null, stdout: 'Auto-merge enabled\nflag-auto-merge\n', stderr: '' })
    const denied = await mergeMergeRequest(gitlab, project, 'web', 25, { squash: false, removeSourceBranch: false, autoMerge: true })
    expect(denied).toEqual({ ok: false, error: '405 Method Not Allowed', stdout: '', stderr: '405 Method Not Allowed' })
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
    const merged = await mergeMergeRequest(gitlab, project, 'web', 12, { squash: true, removeSourceBranch: false, autoMerge: false })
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
      ['api', 'graphql', '-f', 'query=query { project(fullPath: "group/proj") { mergeRequest(iid: "12") { pipelines(first: 20) { nodes { id status sha stages(first: 20) { nodes { name status jobs(first: 50) { nodes { name status } } } } } } } } }'],
      ['mr', 'merge', '12', '--yes', '--squash'],
      ['mr', 'approve', '12'],
      ['mr', 'note', 'create', '12', '-m', 'hello']
    ])
  })
})

describe('create merge request', () => {
  const options = {
    sourceBranch: 'feat',
    targetBranch: 'main',
    title: 'Add feature',
    description: 'Body',
    draft: false
  }

  it('passes --yes and the form fields, and adds --draft only when asked', () => {
    const plain = createMrArgs(options)
    const draft = createMrArgs({ ...options, draft: true })
    expect(plain).toEqual([
      'mr', 'create', '--yes',
      '--source-branch', 'feat',
      '--target-branch', 'main',
      '--title', 'Add feature',
      '--description', 'Body',
      '-F', 'json'
    ])
    expect(draft.slice(0, -2)).toEqual([...plain.slice(0, -2), '--draft'])
    for (const args of [plain, draft]) {
      expect(args).not.toContain('--fill')
      expect(args).not.toContain('--web')
      expect(args).not.toContain('push')
    }
  })

  it('rejects an empty title and a branch that looks like a flag', () => {
    expect(parseCreateMrOptions({ ...options, title: '  ' })).toBeNull()
    expect(parseCreateMrOptions({ ...options, sourceBranch: '--force' })).toBeNull()
    expect(parseCreateMrOptions(options)).toMatchObject({ title: 'Add feature', draft: false })
  })

  it('reads iid from JSON, then from text', () => {
    expect(parseCreatedMrIid('{"iid":42,"title":"Add"}')).toBe(42)
    expect(parseCreatedMrIid('Creating merge request\n{"iid":"7","web_url":"https://gitlab.example/x"}')).toBe(7)
    expect(parseCreatedMrIid('https://gitlab.example/group/app/-/merge_requests/15')).toBe(15)
    expect(parseCreatedMrIid('!9 Add feature')).toBe(9)
    expect(parseCreatedMrIid('no id here')).toBeNull()
    expect(parseRepoDefaultBranch({ default_branch: 'main' })).toBe('main')
    expect(parseRepoDefaultBranch({ name: 'app' })).toBeNull()
  })

  it('returns iid on success and keeps stderr when glab fails', async () => {
    const calls: string[][] = []
    const gitlab = {
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        calls.push(args)
        if (args.includes('--draft')) return runResult(1, '', 'create denied')
        return runResult(0, 'https://gitlab.example/group/app/-/merge_requests/15\n')
      },
      async runJson<T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> {
        calls.push(args)
        return json({ default_branch: 'main' })
      }
    }
    const created = await createMergeRequest(gitlab, project, 'web', options)
    expect(created).toMatchObject({ ok: true, iid: 15, error: null })
    expect(calls[0]).toContain('--yes')
    expect(calls[0]).not.toContain('--fill')
    expect(calls[0]).not.toContain('push')
    const denied = await createMergeRequest(gitlab, project, undefined, { ...options, draft: true })
    expect(denied.ok).toBe(false)
    expect(denied.error).toBe('create denied')
    const legacy = {
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        if (args.includes('-F')) return runResult(1, '', "unknown shorthand flag: 'F' in -F")
        return runResult(0, 'https://gitlab.example/group/app/-/merge_requests/8\n')
      },
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        return json(null, false, 'unused')
      }
    }
    const retried = await createMergeRequest(legacy, project, undefined, options)
    expect(retried).toMatchObject({ ok: true, iid: 8, error: null })
    expect(denied.iid).toBeNull()
    const branch = await defaultBranchOf(gitlab, project, 'web')
    expect(branch).toEqual({ ok: true, branch: 'main', error: null })
    expect(calls[2]).toEqual(['repo', 'view'])
  })
})

const PATCH = [
  'Merge request !4',
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,2 +1,2 @@',
  ' same',
  '-old',
  '+new',
  'diff --git a/old.ts b/new.ts',
  'rename from old.ts',
  'rename to new.ts',
  '--- a/old.ts',
  '+++ b/new.ts',
  '@@ -1 +1 @@',
  '-a',
  '\\ No newline at end of file',
  '+b',
  'diff --git a/pic.bin b/pic.bin',
  'Binary files a/pic.bin and b/pic.bin differ',
  'diff --git "a/my file.ts" "b/my file.ts"',
  '--- "a/my file.ts"',
  '+++ "b/my file.ts"',
  '@@ -0,0 +1 @@',
  '+hi'
].join('\n')

const GLAB_PATCH = [
  'Merge request !4',
  '--- src/a.ts',
  '+++ src/a.ts',
  '@@ -1,2 +1,2 @@',
  ' same',
  '-old',
  '+new',
  '--- old.ts',
  '+++ new.ts',
  '@@ -1 +1 @@',
  '-a',
  '\\ No newline at end of file',
  '+b',
  '--- pic.bin',
  '+++ pic.bin',
  '--- my file.ts',
  '+++ my file.ts',
  '@@ -0,0 +1 @@',
  '+hi'
].join('\n')

describe('merge request checkout and diff', () => {
  it('checkout stays on the repo branch and diff asks for a raw patch', () => {
    expect(checkoutMrArgs(4)).toEqual(['mr', 'checkout', '4'])
    expect(diffMrArgs(4)).toEqual(['mr', 'diff', '4', '--color', 'never'])
    expect(checkoutMrArgs(4).join(' ')).not.toMatch(/worktree|force|stash|clean/)
  })

  it('splits a raw patch into files and treats an empty patch as no files', () => {
    expect(parseUnifiedDiff('')).toEqual([])
    expect(parseUnifiedDiff('\n\n')).toEqual([])
    const files = parseUnifiedDiff(PATCH)
    expect(files.map((file) => [file.oldPath, file.path, file.binary])).toEqual([
      ['src/a.ts', 'src/a.ts', false],
      ['old.ts', 'new.ts', false],
      ['pic.bin', 'pic.bin', true],
      ['my file.ts', 'my file.ts', false]
    ])
    expect(files[0]).toMatchObject({ original: 'same\nold\n', modified: 'same\nnew\n', additions: 1, deletions: 1 })
    expect(files[1]).toMatchObject({ original: 'a', modified: 'b\n', additions: 1, deletions: 1 })
    expect(files[2]).toMatchObject({ original: '', modified: '', additions: 0, deletions: 0 })
    expect(files[3]).toMatchObject({ original: '', modified: 'hi\n', additions: 1, deletions: 0 })
  })

  it('splits a glab patch without `diff --git` headers into the same files', () => {
    const files = parseUnifiedDiff(GLAB_PATCH)
    expect(files.map((file) => [file.oldPath, file.path, file.binary])).toEqual([
      ['src/a.ts', 'src/a.ts', false],
      ['old.ts', 'new.ts', false],
      ['pic.bin', 'pic.bin', false],
      ['my file.ts', 'my file.ts', false]
    ])
    expect(files[0]).toMatchObject({ original: 'same\nold\n', modified: 'same\nnew\n', additions: 1, deletions: 1 })
    expect(files[1]).toMatchObject({ original: 'a', modified: 'b\n', additions: 1, deletions: 1 })
    expect(files[2]).toMatchObject({ original: '', modified: '', additions: 0, deletions: 0 })
    expect(files[3]).toMatchObject({ original: '', modified: 'hi\n', additions: 1, deletions: 0 })
  })

  it('keeps a hunk that looks like a glab header inside one file', () => {
    const files = parseUnifiedDiff(
      [
        '--- src/a.ts',
        '+++ src/a.ts',
        '@@ -1,3 +1,2 @@',
        ' keep',
        '--- not-a-path',
        '+++ also-not',
        ' stay'
      ].join('\n')
    )
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({
      path: 'src/a.ts',
      original: 'keep\n-- not-a-path\nstay\n',
      modified: 'keep\n++ also-not\nstay\n',
      additions: 1,
      deletions: 1
    })
  })

  it('keeps a glab path that starts with a/ or b/', () => {
    const files = parseUnifiedDiff(['--- a/foo.ts', '+++ b/bar.ts', '@@ -1 +1 @@', '-a', '+b'].join('\n'))
    expect(files.map((file) => [file.oldPath, file.path])).toEqual([['a/foo.ts', 'b/bar.ts']])
  })

  it('keeps a non-zero glab exit and parses a successful patch', async () => {
    const gitlab = {
      async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
        if (args[1] === 'checkout') return runResult(1, '', 'local changes would be overwritten')
        if (args.join(' ') === 'mr diff 4 --color never') return runResult(0, '')
        return runResult(0, PATCH)
      },
      async runJson<T>(): Promise<GlabJsonResult<T>> {
        return json(null, false, 'unused')
      }
    }
    const denied = await checkoutMergeRequest(gitlab, project, 'web', 4)
    expect(denied.ok).toBe(false)
    expect(denied.error).toBe('local changes would be overwritten')
    const empty = await diffMergeRequest(gitlab, project, undefined, 4)
    expect(empty).toEqual({ ok: true, files: [], error: null })
    const parsed = await diffMergeRequest(gitlab, project, 'web', 9)
    expect(parsed.ok).toBe(true)
    expect(parsed.files).toHaveLength(4)
    expect(parsed.error).toBeNull()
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

  it('keeps a merge-request file diff apart from the working-tree diff of the same path', () => {
    useSessionsStore.setState({ settings: null })
    useTabsStore.setState({ mru: [], byProject: {}, activeProjectKey: null })
    useTabsStore.getState().openTab(project, { kind: 'diff', path: 'src/a.ts' })
    useTabsStore.getState().openTab(project, { kind: 'diff', path: 'src/a.ts', iid: 4, repo: 'web' })
    const entry = Object.values(useTabsStore.getState().byProject)[0]
    expect(entry?.tabs).toHaveLength(2)
    expect(tabId({ kind: 'diff', path: 'src/a.ts', iid: 4, repo: 'web' })).toBe('diff\u0000web\u00004\u0000src/a.ts')
    expect(entry?.activeId).toBe('diff\u0000web\u00004\u0000src/a.ts')
  })
})

describe('firstCommitSubject', () => {
  it('returns the subject of the oldest entry of a newest-first list', () => {
    expect(firstCommitSubject([{ subject: 'new' }, { subject: 'old' }])).toBe('old')
  })

  it('skips empty and whitespace-only subjects at the end', () => {
    expect(firstCommitSubject([{ subject: 'real' }, { subject: '  ' }, { subject: '' }])).toBe('real')
  })

  it('collapses a multiline subject to its first line', () => {
    expect(firstCommitSubject([{ subject: 'fix: thing\n\nbody line' }])).toBe('fix: thing')
    expect(firstCommitSubject([{ subject: 'a\r\nb' }])).toBe('a')
  })

  it('truncates to 255 characters', () => {
    const result = firstCommitSubject([{ subject: 'x'.repeat(300) }])
    expect(result).toHaveLength(255)
  })

  it('returns null for an empty list or an all-blank list', () => {
    expect(firstCommitSubject([])).toBeNull()
    expect(firstCommitSubject([{ subject: '' }, { subject: '   ' }])).toBeNull()
  })
})
