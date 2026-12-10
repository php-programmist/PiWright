import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { advancedProjectKey, type AdvancedSource } from '../src/shared/advanced'
import { GITLAB_AGENT_MERGE_ENV } from '../resources/gitlab/catalog'
import { GITLAB_EXTENSION_VERSION, gitlabMergeEnv, installGitlabExtension } from '../src/main/pi/gitlab-extension'
import { hostProjectFs } from '../src/main/fs/project-fs'

const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function source(patch: Partial<AdvancedSource> = {}): AdvancedSource {
  return {
    loopsEnabled: false,
    loopCloseSession: false,
    kanbanEnabled: false,
    browserEnabled: false,
    browserAgentPanel: false,
    dbSqlPreview: true,
    backgroundSessions: false,
    autoSessionRename: false,
    handoffEnabled: false,
    gitlabEnabled: false,
    gitlabAgentMerge: false,
    gitlabCheckoutDiff: false,
    projectAdvanced: {},
    ...patch
  }
}

describe('gitlab extension install', () => {
  it('writes the bundle and skips a matching version', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'piwright-gitlab-ext-'))
    dirs.push(dir)
    expect(await installGitlabExtension({ pfs: hostProjectFs, dir })).toBe(dir)
    expect(readFileSync(join(dir, '.version'), 'utf8').trim()).toBe(GITLAB_EXTENSION_VERSION)
    expect(readFileSync(join(dir, 'index.ts'), 'utf8')).toContain('gitlab_mr_list')
    expect(readFileSync(join(dir, 'catalog.ts'), 'utf8')).toContain('gitlab_mr_merge')
  })

  it('sets the merge env only when both flags are effective', () => {
    const native = { kind: 'native', dir: 'D:\\Work\\api' }
    const ssh = { kind: 'ssh', dir: '/srv/api' }
    expect(gitlabMergeEnv(source(), native)).toBeNull()
    expect(gitlabMergeEnv(source({ gitlabEnabled: true }), native)).toBeNull()
    expect(gitlabMergeEnv(source({ gitlabEnabled: true, gitlabAgentMerge: true }), native)).toEqual({
      [GITLAB_AGENT_MERGE_ENV]: '1'
    })
    expect(gitlabMergeEnv(source({ gitlabAgentMerge: true }), native)).toBeNull()
    const overridden = source({
      gitlabEnabled: false,
      gitlabAgentMerge: false,
      projectAdvanced: { [advancedProjectKey(native)]: { gitlabEnabled: true, gitlabAgentMerge: true } }
    })
    expect(gitlabMergeEnv(overridden, native)).toEqual({ [GITLAB_AGENT_MERGE_ENV]: '1' })
    expect(
      gitlabMergeEnv(
        source({
          gitlabEnabled: true,
          gitlabAgentMerge: false,
          projectAdvanced: { [advancedProjectKey(ssh)]: { gitlabAgentMerge: true } }
        }),
        ssh
      )
    ).toBeNull()
  })
})
