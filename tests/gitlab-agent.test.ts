import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { GITLAB_MERGE_TOOL, GITLAB_TOOL_NAMES, gitlabToolNames } from '../resources/gitlab/catalog'
import { gitlabAgentCall, resolveArtifactDir } from '../src/main/gitlab/gitlab-agent'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import type { GitLabService } from '../src/main/gitlab/gitlab-service'
import { createMrArgs } from '../src/shared/gitlab-mr'
import { triggerJobArgs } from '../src/shared/gitlab-ci'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\Work\\api' }

type RunArgs = string[]

function runner(script: {
  run?: (args: string[]) => { code: number; stdout: string; stderr: string }
  runJson?: (args: string[]) => { ok: boolean; data: unknown; error: string | null }
  runToFile?: (args: string[], dest: string) => { code: number; stdout: string; stderr: string }
}): { gitlab: Pick<GitLabService, 'run' | 'runJson' | 'runToFile'>; calls: RunArgs[] } {
  const calls: RunArgs[] = []
  const gitlab = {
    async run(_project: ProjectEntry, _repo: string | undefined, args: string[]) {
      calls.push(args)
      return script.run?.(args) ?? { code: 1, stdout: '', stderr: 'denied by gitlab\n' }
    },
    async runJson(_project: ProjectEntry, _repo: string | undefined, args: string[]) {
      calls.push(args)
      const result = script.runJson?.(args) ?? { ok: false, data: null, error: 'nope' }
      return { ...result, code: result.ok ? 0 : 1, stdout: '', stderr: result.error ?? '' }
    },
    async runToFile(_project: ProjectEntry, _repo: string | undefined, args: string[], dest: string) {
      calls.push([...args, dest])
      return script.runToFile?.(args, dest) ?? { code: 0, stdout: '', stderr: '' }
    }
  }
  return { gitlab: gitlab as Pick<GitLabService, 'run' | 'runJson' | 'runToFile'>, calls }
}

describe('gitlab agent tools', () => {
  it('lists tool names with and without merge', () => {
    expect(gitlabToolNames(false)).toEqual([...GITLAB_TOOL_NAMES])
    expect(gitlabToolNames(false)).not.toContain(GITLAB_MERGE_TOOL)
    expect(gitlabToolNames(true)).toEqual([...GITLAB_TOOL_NAMES, GITLAB_MERGE_TOOL])
    const source = readFileSync('resources/gitlab/index.ts', 'utf8')
    for (const name of GITLAB_TOOL_NAMES) expect(source).toContain(`name: '${name}'`)
    const gate = source.indexOf("process.env[GITLAB_AGENT_MERGE_ENV] === '1'")
    const merge = source.indexOf('name: GITLAB_MERGE_TOOL')
    expect(gate).toBeGreaterThan(-1)
    expect(merge).toBeGreaterThan(gate)
    expect(source).toContain('changes the current branch')
    expect(source).toContain('--yes')
    expect(source).toContain('`--fill`')
    expect(source).toContain('`glab ci trigger`')
    expect(source).toContain('`glab ci run` is not used')
    expect(source).not.toContain('--show-token')
    expect(source).toContain('Do not merge a merge request unless the user explicitly asked')
  })

  it('returns open merge requests and glab stderr', async () => {
    const listed = runner({
      runJson: () => ({
        ok: true,
        data: [{ iid: 2, title: 'T', source_branch: 'a', target_branch: 'main' }],
        error: null
      })
    })
    const rows = await gitlabAgentCall(listed.gitlab, project, { action: 'mr_list' })
    expect(rows).toEqual({
      ok: true,
      items: [{ iid: 2, title: 'T', sourceBranch: 'a', targetBranch: 'main', pipelineStatus: null, pipelineId: null, stages: [] }]
    })
    expect(listed.calls[0]?.slice(0, 2)).toEqual(['mr', 'list'])

    const failed = runner({ run: () => ({ code: 1, stdout: '', stderr: 'denied by gitlab\n' }) })
    const error = await gitlabAgentCall(failed.gitlab, project, { action: 'mr_checkout', iid: 4 })
    expect(error).toEqual({ ok: false, error: 'denied by gitlab' })
  })

  it('cuts a long patch and keeps the start', async () => {
    const patch = `diff --git a/a b/a\n${'x'.repeat(200 * 1024)}`
    const { gitlab, calls } = runner({ run: () => ({ code: 0, stdout: patch, stderr: '' }) })
    const result = await gitlabAgentCall(gitlab, project, { action: 'mr_diff', iid: 3 })
    expect(calls[0]).toEqual(['mr', 'diff', '3', '--color', 'never'])
    expect(result).toMatchObject({ ok: true, truncated: true })
    const text = (result as { patch: string }).patch
    expect(text.startsWith('diff --git')).toBe(true)
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(200 * 1024)
  })

  it('creates with --yes and without --fill, merges only with the flags asked', async () => {
    const { gitlab, calls } = runner({
      run: (args) => ({
        code: 0,
        stdout: args[1] === 'create' ? '{"iid":9}\n' : 'merged\n',
        stderr: ''
      })
    })
    const created = await gitlabAgentCall(gitlab, project, {
      action: 'mr_create',
      title: 'Add',
      source: 'feature',
      target: 'main',
      draft: false
    })
    expect(created).toEqual({ ok: true, iid: 9 })
    expect(calls[0]).toEqual(createMrArgs({ sourceBranch: 'feature', targetBranch: 'main', title: 'Add', description: '', draft: false }))
    expect(calls[0]).not.toContain('--fill')
    const merged = await gitlabAgentCall(gitlab, project, { action: 'mr_merge', iid: 9, squash: true, removeSourceBranch: false })
    expect(merged).toEqual({ ok: true, message: 'merged' })
    expect(calls[1]).toEqual(['mr', 'merge', '9', '--yes', '--squash'])
    expect(calls[1]).not.toContain('--remove-source-branch')
    expect(calls[1]).not.toContain('--auto-merge')
  })

  it('triggers a manual job and refuses an artifact path outside the project', async () => {
    const pipeline = {
      id: 5,
      status: 'success',
      ref: 'main',
      sha: 'abcdef1234567890',
      web_url: 'https://gitlab.example/group/proj/-/pipelines/5',
      jobs: [{ id: 8, name: 'unit', stage: 'test', status: 'manual' }]
    }
    const { gitlab, calls } = runner({
      runJson: () => ({ ok: true, data: pipeline, error: null }),
      run: () => ({ code: 0, stdout: 'job started\n', stderr: '' })
    })
    const triggered = await gitlabAgentCall(gitlab, project, { action: 'ci_trigger', jobId: 8 })
    expect(triggered).toEqual({ ok: true, message: 'job started' })
    expect(calls[0]).toEqual(triggerJobArgs(8))
    expect(calls[0]).not.toContain('run')

    const saved = await gitlabAgentCall(gitlab, project, { action: 'ci_artifacts', pipelineId: 5, jobId: 8, dest: 'out' })
    expect(saved).toMatchObject({ ok: true, path: resolve(resolveArtifactDir(project, 'out') ?? '', 'job-8-artifacts.zip') })
    const outside = await gitlabAgentCall(gitlab, project, {
      action: 'ci_artifacts',
      pipelineId: 5,
      jobId: 8,
      dest: 'C:\\Windows\\Temp'
    })
    expect(outside).toEqual({ ok: false, error: 'Path is outside the project.' })
  })

  it('keeps artifact directories inside the project', () => {
    expect(resolveArtifactDir(project, 'out')).toBe('D:\\Work\\api\\out')
    expect(resolveArtifactDir(project, '..\\secret')).toBeNull()
    expect(resolveArtifactDir(project, 'C:\\Windows')).toBeNull()
    const wsl: ProjectEntry = { kind: 'wsl', dir: '\\\\wsl.localhost\\Ubuntu\\home\\u\\proj' }
    expect(resolveArtifactDir(wsl, '/home/u/proj/out')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\u\\proj\\out')
    const ssh: ProjectEntry = { kind: 'ssh', dir: '/srv/api' }
    expect(resolveArtifactDir(ssh, '/etc/passwd')).toBeNull()
    expect(resolveArtifactDir(ssh, 'out')).toBe('/srv/api/out')
  })
})
