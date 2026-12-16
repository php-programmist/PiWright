import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ProjectEntry } from '../src/shared/ipc-contracts'
import {
  JOB_LOG_TAIL_BYTES,
  cancelJobArgs,
  cancelPipelineArgs,
  jobArtifactsArgs,
  jobTraceArgs,
  parsePipelineDetail,
  pipelineGetArgs,
  projectPathFromWebUrl,
  retryJobArgs,
  stripAnsi,
  tailJobLog,
  triggerJobArgs
} from '../src/shared/gitlab-ci'
import { artifactZipPath, downloadJobArtifacts, traceJob, viewPipeline, retryJob, cancelJob, cancelPipeline, triggerJob } from '../src/main/gitlab/gitlab-ci'
import type { GlabJsonResult, GlabRunResult } from '../src/main/gitlab/gitlab-service'

const project: ProjectEntry = { kind: 'native', dir: 'D:/proj' }

function json(data: unknown, ok = true, error: string | null = null): GlabJsonResult<unknown> {
  return { ok, data: ok ? data : null, error, code: ok ? 0 : 1, stdout: '', stderr: error ?? '' }
}

function runResult(code: number, stdout = '', stderr = ''): GlabRunResult {
  return { code, stdout, stderr }
}

const pipelineJson = {
  id: 90,
  status: 'running',
  ref: 'main',
  sha: 'abcdef1234567890',
  web_url: 'https://gitlab.example/group/sub/proj/-/pipelines/90',
  jobs: [
    { id: 5, name: 'unit', stage: 'test', status: 'failed' },
    { id: 6, name: 'ship', stage: 'deploy', status: 'manual' }
  ]
}

describe('parsePipelineDetail', () => {
  it('reads the header, a short sha, and job rows', () => {
    expect(parsePipelineDetail(pipelineJson)).toEqual({
      id: 90,
      status: 'running',
      ref: 'main',
      sha: 'abcdef12',
      webUrl: 'https://gitlab.example/group/sub/proj/-/pipelines/90',
      projectPath: 'group/sub/proj',
      jobs: [
        { id: 5, name: 'unit', stage: 'test', status: 'failed' },
        { id: 6, name: 'ship', stage: 'deploy', status: 'manual' }
      ]
    })
  })

  it('treats a missing jobs array as empty and rejects a bad payload', () => {
    expect(parsePipelineDetail({ id: 3, web_url: 'https://gitlab.example/group/proj/-/pipelines/3' })?.jobs).toEqual([])
    expect(parsePipelineDetail({ id: 3, jobs: {} })).toBeNull()
    expect(parsePipelineDetail([pipelineJson])).toBeNull()
    expect(parsePipelineDetail({ status: 'running' })).toBeNull()
  })
})

describe('projectPathFromWebUrl', () => {
  it('keeps subgroup slashes and rejects a path that climbs out', () => {
    expect(projectPathFromWebUrl('https://gitlab.example/group/sub/proj/-/jobs/5')).toBe('group/sub/proj')
    expect(projectPathFromWebUrl('https://gitlab.example/group/proj')).toBeNull()
    expect(projectPathFromWebUrl('https://gitlab.example/group/foo%2F..%2Fproj/-/pipelines/1')).toBeNull()
    expect(projectPathFromWebUrl('not a url')).toBeNull()
  })
})

describe('job log tail', () => {
  it('strips ANSI before keeping the tail', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m plain')).toBe('red plain')
    const raw = `HEAD${'я'.repeat(100)}\u001b[32mok\u001b[0m`
    const tailed = tailJobLog(raw, 10)
    expect(tailed.truncated).toBe(true)
    expect(tailed.text.startsWith('HEAD')).toBe(false)
    expect(tailed.text.includes('\u001b')).toBe(false)
    expect(new TextEncoder().encode(tailed.text).length).toBeLessThanOrEqual(10)
    expect(tailJobLog('short').truncated).toBe(false)
    expect(JOB_LOG_TAIL_BYTES).toBe(200 * 1024)
  })
})

describe('pipeline commands', () => {
  it('uses one get for the header and jobs, and api for the trace and the zip', () => {
    expect(pipelineGetArgs(90)).toEqual(['ci', 'get', '-p', '90', '--with-job-details'])
    expect(jobTraceArgs('group/sub/proj', 5)).toEqual(['api', 'projects/group%2Fsub%2Fproj/jobs/5/trace'])
    expect(jobArtifactsArgs('group/sub/proj', 5)).toEqual(['api', 'projects/group%2Fsub%2Fproj/jobs/5/artifacts'])
    expect(retryJobArgs(5)).toEqual(['ci', 'retry', '5'])
    expect(cancelJobArgs(5)).toEqual(['ci', 'cancel', 'job', '5'])
    expect(cancelPipelineArgs(90)).toEqual(['ci', 'cancel', 'pipeline', '90'])
    expect(triggerJobArgs(6)).toEqual(['ci', 'trigger', '6'])
    const flat = [
      ...pipelineGetArgs(90),
      ...jobTraceArgs('a/b', 1),
      ...retryJobArgs(1),
      ...cancelJobArgs(1),
      ...cancelPipelineArgs(1),
      ...triggerJobArgs(1)
    ]
    expect(flat.some((arg) => arg === '--live' || arg === '--wait' || arg === 'trace' || arg === 'run')).toBe(false)
  })
})

function scripted(data: unknown, run: GlabRunResult = runResult(0, 'line'), file: GlabRunResult = runResult(0)) {
  const calls: { kind: string; args: string[]; dest?: string; timeout?: number }[] = []
  const gitlab = {
    async runJson<T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> {
      calls.push({ kind: 'json', args })
      return json(data) as GlabJsonResult<T>
    },
    async run(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabRunResult> {
      calls.push({ kind: 'run', args })
      return run
    },
    async runToFile(
      _project: ProjectEntry,
      _repo: string | undefined,
      args: string[],
      dest: string,
      timeout?: number
    ): Promise<GlabRunResult> {
      calls.push({ kind: 'file', args, dest, timeout })
      return file
    }
  }
  return { calls, gitlab }
}

describe('viewPipeline', () => {
  it('loads jobs from glab ci get and keeps stderr when glab fails', async () => {
    const ok = scripted(pipelineJson)
    const viewed = await viewPipeline(ok.gitlab, project, 'web', 90)
    expect(viewed.ok).toBe(true)
    expect(viewed.pipeline?.jobs).toHaveLength(2)
    expect(ok.calls).toEqual([{ kind: 'json', args: ['ci', 'get', '-p', '90', '--with-job-details'] }])

    const bad = scripted(null, runResult(1, '', 'denied'))
    bad.gitlab.runJson = async <T>(_project: ProjectEntry, _repo: string | undefined, args: string[]): Promise<GlabJsonResult<T>> => {
      bad.calls.push({ kind: 'json', args })
      return json(null, false, 'denied') as GlabJsonResult<T>
    }
    const failed = await viewPipeline(bad.gitlab, project, undefined, 90)
    expect(failed).toMatchObject({ ok: false, pipeline: null, error: 'denied' })
  })
})

describe('traceJob', () => {
  it('asks glab api for a snapshot and returns the tail without ANSI', async () => {
    const raw = `\u001b[31m${'x'.repeat(JOB_LOG_TAIL_BYTES + 50)}\u001b[0m`
    const traced = scripted(pipelineJson, runResult(0, raw))
    const result = await traceJob(traced.gitlab, project, 'web', 90, 5)
    expect(result.ok).toBe(true)
    expect(result.truncated).toBe(true)
    expect(result.text.includes('\u001b')).toBe(false)
    expect(new TextEncoder().encode(result.text).length).toBeLessThanOrEqual(JOB_LOG_TAIL_BYTES)
    expect(traced.calls[1]).toEqual({ kind: 'run', args: ['api', 'projects/group%2Fsub%2Fproj/jobs/5/trace'] })
  })

  it('does not call the trace api when the pipeline URL has no project path', async () => {
    const traced = scripted({ id: 90, web_url: 'https://gitlab.example/group/proj' })
    const result = await traceJob(traced.gitlab, project, undefined, 90, 5)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Pipeline URL has no project path.')
    expect(traced.calls.some((call) => call.kind === 'run')).toBe(false)
  })
})

describe('job actions', () => {
  it('maps retry, cancel, and trigger onto glab ci', async () => {
    const box = scripted(pipelineJson, runResult(0, 'queued'))
    expect(await retryJob(box.gitlab, project, undefined, 5)).toMatchObject({ ok: true, stdout: 'queued' })
    expect(await cancelJob(box.gitlab, project, undefined, 5)).toMatchObject({ ok: true })
    expect(await cancelPipeline(box.gitlab, project, undefined, 90)).toMatchObject({ ok: true })
    expect(await triggerJob(box.gitlab, project, undefined, 6)).toMatchObject({ ok: true })
    expect(box.calls.map((call) => call.args)).toEqual([
      ['ci', 'retry', '5'],
      ['ci', 'cancel', 'job', '5'],
      ['ci', 'cancel', 'pipeline', '90'],
      ['ci', 'trigger', '6']
    ])
  })
})

describe('downloadJobArtifacts', () => {
  it('writes the zip under the chosen directory and does not unpack it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'piwright-ci-'))
    try {
      const dest = artifactZipPath(dir, 5)
      expect(dest?.endsWith('job-5-artifacts.zip')).toBe(true)
      expect(artifactZipPath(dir, 0)).toBeNull()
      const box = scripted(pipelineJson)
      const saved = await downloadJobArtifacts(box.gitlab, project, 'web', 90, 5, dir)
      expect(saved).toEqual({ ok: true, canceled: false, path: dest, error: null })
      const fileCall = box.calls.find((call) => call.kind === 'file')
      expect(fileCall?.args).toEqual(['api', 'projects/group%2Fsub%2Fproj/jobs/5/artifacts'])
      expect(fileCall?.dest).toBe(dest)
      expect(fileCall?.timeout).toBeGreaterThan(30_000)
      expect(box.calls.some((call) => call.args.includes('artifact') && call.args[0] === 'job')).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns stderr and does not invent a repo path', async () => {
    const box = scripted(pipelineJson, runResult(0), runResult(1, '', '404 no artifacts'))
    const saved = await downloadJobArtifacts(box.gitlab, project, undefined, 90, 5, 'D:/chosen')
    expect(saved.ok).toBe(false)
    expect(saved.error).toBe('404 no artifacts')
    expect(saved.path).toBeNull()
    expect(box.calls.find((call) => call.kind === 'file')?.dest?.startsWith('D:')).toBe(true)
    expect(box.calls.find((call) => call.kind === 'file')?.dest?.includes('D:/proj')).toBe(false)
  })
})
