import { describe, expect, it } from 'vitest'
import { mergePinnedBranches, setPinnedBranches, sortBranches } from '../shared/pinned-branches'
import type { Settings } from '../shared/ipc-contracts'

const settings = { pinnedBranches: {} } as Settings

describe('mergePinnedBranches', () => {
  it('сохраняет строковые ключи с массивами непустых строк, дубли срезает', () => {
    const out = mergePinnedBranches({ 'dir\u0000D:\\proj': ['feat/x', 'main', 'feat/x', ''] })
    expect(out).toEqual({ 'dir\u0000D:\\proj': ['feat/x', 'main'] })
  })

  it('битые значения отбрасывает', () => {
    const out = mergePinnedBranches({ k: 'nope', empty: [], bad: [1, null], ok: ['a'] })
    expect(out).toEqual({ ok: ['a'] })
  })

  it('не-объект → пустая карта', () => {
    expect(mergePinnedBranches(null)).toEqual({})
    expect(mergePinnedBranches(['a'])).toEqual({})
    expect(mergePinnedBranches('x')).toEqual({})
  })
})

describe('setPinnedBranches', () => {
  it('пишет список и ставит null при пустом/null', () => {
    const withPin = setPinnedBranches(settings, 'k', ['main'])
    expect(withPin.pinnedBranches).toEqual({ k: ['main'] })
    const removed = setPinnedBranches({ ...settings, pinnedBranches: { k: ['main'], other: ['dev'] } }, 'k', null)
    expect(removed.pinnedBranches).toEqual({ k: null, other: ['dev'] })
    const emptied = setPinnedBranches({ ...settings, pinnedBranches: { k: ['main'], other: ['dev'] } }, 'k', [])
    expect(emptied.pinnedBranches).toEqual({ k: null, other: ['dev'] })
  })
})

describe('sortBranches', () => {
  it('закреплённые в порядке закрепления, затем main/master, затем алфавит', () => {
    const out = sortBranches(['zeta', 'feature', 'master', 'dev', 'main', 'alpha'], ['dev', 'zeta'])
    expect(out).toEqual(['dev', 'zeta', 'main', 'master', 'alpha', 'feature'])
  })

  it('без закреплённых main первый, master второй', () => {
    expect(sortBranches(['master', 'b', 'main', 'a'], [])).toEqual(['main', 'master', 'a', 'b'])
  })

  it('активная ветка поднимается на первое место, даже если закреплена другая', () => {
    expect(sortBranches(['zeta', 'feature', 'master', 'dev', 'main'], ['dev'], 'feature')).toEqual([
      'feature',
      'dev',
      'main',
      'master',
      'zeta',
    ])
    expect(sortBranches(['a', 'b'], [], 'b')).toEqual(['b', 'a'])
    expect(sortBranches(['a', 'b'], [], null)).toEqual(['a', 'b'])
    expect(sortBranches(['a', 'b'], [], 'нет такой')).toEqual(['a', 'b'])
  })

  it('не мутирует входной массив', () => {
    const list = ['main', 'x']
    sortBranches(list, [])
    expect(list).toEqual(['main', 'x'])
  })
})
