import { describe, expect, it } from 'vitest'
import {
  ADVANCED_KEYS,
  advancedFlag,
  advancedFlagAny,
  advancedProjectKey,
  clearProjectAdvanced,
  withAdvancedOverride,
  type AdvancedSource
} from '../src/shared/advanced'

const root = { kind: 'native', dir: 'D:\\Work\\api' }
const worktree = { kind: 'native', dir: 'D:\\Work\\api\\.pi\\worktrees\\glm' }
const ssh = { kind: 'ssh', dir: '/srv/api' }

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

describe('advanced feature overrides', () => {
  it('worktree uses the root project key', () => {
    expect(advancedProjectKey(worktree)).toBe(advancedProjectKey(root))
  })

  it('missing override follows global, equal value drops the key', () => {
    const base = source({ kanbanEnabled: true })
    expect(advancedFlag(base, root, 'kanbanEnabled')).toBe(true)
    const overridden = withAdvancedOverride(base, root, 'kanbanEnabled', false)
    const next = source({ kanbanEnabled: true, projectAdvanced: overridden })
    expect(advancedFlag(next, root, 'kanbanEnabled')).toBe(false)
    expect(advancedFlag(next, worktree, 'kanbanEnabled')).toBe(false)
    expect(withAdvancedOverride(next, root, 'kanbanEnabled', true)).toEqual({})
  })

  it('ssh ignores project overrides', () => {
    const key = advancedProjectKey(ssh)
    const settings = source({
      handoffEnabled: false,
      projectAdvanced: { [key]: { handoffEnabled: true } }
    })
    expect(advancedFlag(settings, ssh, 'handoffEnabled')).toBe(false)
  })

  it('any-flag stays on for a global service when another project still needs it', () => {
    const off = source({ backgroundSessions: false })
    expect(advancedFlagAny(off, 'backgroundSessions')).toBe(false)
    const on = source({
      backgroundSessions: false,
      projectAdvanced: { [advancedProjectKey(root)]: { backgroundSessions: true } }
    })
    expect(advancedFlagAny(on, 'backgroundSessions')).toBe(true)
    expect(advancedFlagAny(source({ backgroundSessions: true, projectAdvanced: { [advancedProjectKey(root)]: { backgroundSessions: false } } }), 'backgroundSessions')).toBe(true)
  })

  it('source lists every advanced key', () => {
    const keys = Object.keys(source()).filter((key) => key !== 'projectAdvanced')
    expect(keys.sort()).toEqual([...ADVANCED_KEYS].sort())
  })

  it('gitlab merge override follows project file rules and ssh stays global', () => {
    const base = source({ gitlabEnabled: false, gitlabAgentMerge: false })
    const map = withAdvancedOverride(base, root, 'gitlabAgentMerge', true)
    expect(advancedFlag(source({ gitlabAgentMerge: false, projectAdvanced: map }), root, 'gitlabAgentMerge')).toBe(true)
    expect(advancedFlag(source({ gitlabAgentMerge: true, projectAdvanced: { [advancedProjectKey(ssh)]: { gitlabAgentMerge: false } } }), ssh, 'gitlabAgentMerge')).toBe(true)
  })

  it('clear removes only the chosen project', () => {
    const other = { kind: 'wsl', dir: '\\\\wsl.localhost\\Ubuntu\\home\\a\\app' }
    const settings = source({
      projectAdvanced: {
        [advancedProjectKey(root)]: { loopsEnabled: true },
        [advancedProjectKey(other)]: { loopsEnabled: true }
      }
    })
    const cleared = clearProjectAdvanced(settings, root)
    expect(cleared[advancedProjectKey(root)]).toBeUndefined()
    expect(cleared[advancedProjectKey(other)]).toEqual({ loopsEnabled: true })
  })
})
