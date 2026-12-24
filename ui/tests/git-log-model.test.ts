/** computeLanes (раскладка графа), paintLaneColors (цвета фрагментов), laneGraphGeometry (SVG строки),
 *  classifyCommitGraph и formatGitDate. */
import { describe, expect, it } from 'vitest'
import { classifyCommitGraph, computeLanes, formatGitDate, laneColor, laneGraphGeometry, paintLaneColors } from '../renderer/src/views/git/git-log-model'

describe('computeLanes', () => {
  it('linear history stays on lane 0', () => {
    const rows = computeLanes([
      { hash: 'a', parents: ['b'] },
      { hash: 'b', parents: ['c'] },
      { hash: 'c', parents: [] }
    ])
    expect(rows.map((r) => r.lane)).toEqual([0, 0, 0])
    expect(rows[0]?.nextLanes).toEqual(['b'])
    expect(rows[2]?.nextLanes).toEqual([null])
  })

  it('branch puts the forked commit on a new lane', () => {
    // c — ветвление от b: родители a и b
    const rows = computeLanes([
      { hash: 'a', parents: ['c'] },
      { hash: 'c', parents: ['b', 'b2'] },
      { hash: 'b', parents: [] },
      { hash: 'b2', parents: [] }
    ])
    expect(rows[0]?.lane).toBe(0)
    // c: первая дорожка уходит в первого родителя b, второй родитель b2 — новая дорожка
    expect(rows[1]?.lane).toBe(0)
    expect(rows[1]?.nextLanes).toEqual(['b', 'b2'])
    expect(rows[1]?.edges).toEqual([0, 1])
  })

  it('merge continues into the lane of the merged parent', () => {
    // m сливает ветку: родители main и side, side уже ждёт на своей дорожке
    const rows = computeLanes([
      { hash: 'm', parents: ['main', 'side'] },
      { hash: 'side', parents: ['main'] },
      { hash: 'main', parents: [] }
    ])
    expect(rows[0]?.lane).toBe(0)
    expect(rows[0]?.edges).toEqual([0, 1])
    expect(rows[1]?.lane).toBe(1)
  })

  it('free lane is reused', () => {
    const rows = computeLanes([
      { hash: 'a', parents: ['b', 'x'] },
      { hash: 'b', parents: [] },
      { hash: 'x', parents: [] }
    ])
    // после a: lane0 → b, lane1 → x; b освобождает lane0, x — lane1
    expect(rows[1]?.lane).toBe(0)
    expect(rows[2]?.lane).toBe(1)
  })

  it('side branches converge into the shared parent dot', () => {
    // два ребёнка base в разных дорожках — оба сходятся в точку base
    const rows = computeLanes([
      { hash: 'x', parents: ['base'] },
      { hash: 'y', parents: ['base'] },
      { hash: 'base', parents: [] }
    ])
    expect(rows[0]?.lane).toBe(0)
    expect(rows[1]?.lane).toBe(1)
    expect(rows[2]?.lane).toBe(0)
    expect(rows[2]?.inLanes).toEqual([1])
    expect(rows[2]?.nextLanes).toEqual([null, null])
  })
})

describe('laneColor', () => {
  it('cycles the palette', () => {
    expect(laneColor(0)).toBe(laneColor(8))
    expect(laneColor(1)).not.toBe(laneColor(0))
  })
})

describe('classifyCommitGraph', () => {
  it('unpushed wins over pushed for the same hash', () => {
    const marks = classifyCommitGraph(
      ['x'],
      new Map([['feat', new Set(['x'])]]),
      new Map([['feat', new Set(['x'])]]),
      null
    )
    expect(marks.get('x')).toEqual({ branch: 'feat', pushed: false })
  })

  it('prefers the head branch, else the lexicographically smallest name', () => {
    const unpushed = new Map([
      ['aa', new Set(['x'])],
      ['zz', new Set(['x'])]
    ])
    expect(classifyCommitGraph(['x'], unpushed, new Map(), null).get('x')).toEqual({ branch: 'aa', pushed: false })
    expect(classifyCommitGraph(['x'], unpushed, new Map(), 'zz').get('x')).toEqual({ branch: 'zz', pushed: false })
  })

  it('leaves hashes that hit no set unmarked', () => {
    const marks = classifyCommitGraph(['y'], new Map([['feat', new Set(['x'])]]), new Map(), null)
    expect(marks.has('y')).toBe(false)
    expect(marks.size).toBe(0)
  })
})

describe('paintLaneColors', () => {
  it('all-null marks keep today lane colors on a linear history', () => {
    const rows = computeLanes([
      { hash: 'a', parents: ['b'] },
      { hash: 'b', parents: [] }
    ])
    const paints = paintLaneColors(rows, [null, null])
    expect(paints[0]?.dot).toBe(laneColor(0))
    expect(paints[0]?.below[0]).toBe(laneColor(0))
    expect(paints[1]?.dot).toBe(laneColor(0))
    expect(paints[1]?.above[0]).toBe(laneColor(0))
    expect(paints[1]?.below[0]).toBeNull()
  })

  it('fragment rows get pairwise distinct colors and pass them down', () => {
    const rows = computeLanes([
      { hash: 'a', parents: ['b'] },
      { hash: 'b', parents: ['c'] },
      { hash: 'c', parents: [] }
    ])
    const paints = paintLaneColors(rows, [
      { branch: 'feature', pushed: false },
      { branch: 'feature', pushed: true },
      null
    ])
    expect(paints[0]?.dot).not.toBe(laneColor(0))
    expect(paints[1]?.dot).not.toBe(laneColor(0))
    expect(paints[2]?.dot).toBe(laneColor(0))
    expect(new Set([paints[0]?.dot, paints[1]?.dot, paints[2]?.dot]).size).toBe(3)
    expect(paints[0]?.below[0]).toBe(paints[1]?.above[0])
    expect(paints[1]?.below[0]).toBe(paints[2]?.above[0])
  })

  it('a lane that ended does not keep painting its color', () => {
    const rows = computeLanes([
      { hash: 'tip', parents: ['base', 'side'] },
      { hash: 'side', parents: [] },
      { hash: 'base', parents: [] }
    ])
    const paints = paintLaneColors(rows, [null, { branch: 'feature', pushed: false }, null])
    expect(paints[2]?.above[1] ?? null).toBeNull()
    expect(paints[2]?.below[1] ?? null).toBeNull()
  })

  it('different branch names on the same lane get different colors', () => {
    const rows = computeLanes([
      { hash: 'a', parents: ['b'] },
      { hash: 'b', parents: [] }
    ])
    const paints = paintLaneColors(rows, [
      { branch: 'alpha', pushed: true },
      { branch: 'beta', pushed: true }
    ])
    expect(paints[0]?.dot).not.toBe(laneColor(0))
    expect(paints[1]?.dot).not.toBe(laneColor(0))
    expect(paints[0]?.dot).not.toBe(paints[1]?.dot)
  })
})

describe('laneGraphGeometry', () => {
  const geometryOf = (entries: { hash: string; parents: string[] }[], index: number): ReturnType<typeof laneGraphGeometry> => {
    const rows = computeLanes(entries)
    const paints = paintLaneColors(rows, rows.map(() => null))
    return laneGraphGeometry(rows[index]!, paints[index]!, 3)
  }

  it('linear history draws one continuous vertical through the dot', () => {
    const g = geometryOf(
      [
        { hash: 'a', parents: ['b'] },
        { hash: 'b', parents: [] }
      ],
      0
    )
    expect(g.dot).toEqual({ cx: 8, cy: 11, color: laneColor(0) })
    expect(g.lines).toEqual([{ x: 8, y1: 11, y2: 22, color: laneColor(0) }])
  })

  it('a fresh lane has no vertical above its dot', () => {
    const g = geometryOf(
      [
        { hash: 'x', parents: ['base'] },
        { hash: 'y', parents: ['base'] },
        { hash: 'base', parents: [] }
      ],
      1
    )
    expect(g.dot.cx).toBe(22)
    expect(g.lines.filter((l) => l.x === 22 && l.y1 === 0)).toEqual([])
  })

  it('a converging lane has no vertical below the dot, only the curve', () => {
    const g = geometryOf(
      [
        { hash: 'x', parents: ['base'] },
        { hash: 'y', parents: ['base'] },
        { hash: 'base', parents: [] }
      ],
      2
    )
    expect(g.lines.filter((l) => l.x === 22)).toEqual([])
    expect(g.curves.map((c) => c.d)).toContain('M 22 0 C 22 11, 8 11, 8 11')
  })

  it('a branch lane has no vertical above the dot, only the curve', () => {
    const g = geometryOf(
      [
        { hash: 'a', parents: ['c'] },
        { hash: 'c', parents: ['b', 'b2'] },
        { hash: 'b', parents: [] },
        { hash: 'b2', parents: [] }
      ],
      1
    )
    expect(g.lines.filter((l) => l.x === 22)).toEqual([])
    expect(g.curves.map((c) => c.d)).toContain('M 8 11 C 8 22, 22 11, 22 22')
  })
})

describe('formatGitDate', () => {
  const now = new Date(2026, 10, 22, 18, 0) // 2026-11-22 18:00

  it('just now for less than a minute', () => {
    const ts = Math.floor(now.getTime() / 1000) - 30
    expect(formatGitDate(ts, 'ru', now)).toBe('только что')
    expect(formatGitDate(ts, 'en', now)).toBe('just now')
  })

  it('minutes ago with ru pluralization', () => {
    const ts = Math.floor(now.getTime() / 1000) - 22 * 60
    expect(formatGitDate(ts, 'ru', now)).toBe('22 минуты назад')
    const ts1 = Math.floor(now.getTime() / 1000) - 1 * 60
    expect(formatGitDate(ts1, 'ru', now)).toBe('1 минуту назад')
    const ts5 = Math.floor(now.getTime() / 1000) - 5 * 60
    expect(formatGitDate(ts5, 'ru', now)).toBe('5 минут назад')
    expect(formatGitDate(ts, 'en', now)).toBe('22 minutes ago')
  })

  it('today and yesterday with time', () => {
    const today = new Date(2026, 10, 22, 9, 5).getTime() / 1000
    expect(formatGitDate(today, 'ru', now)).toBe('Сегодня 09:05')
    expect(formatGitDate(today, 'en', now)).toBe('Today 09:05')
    const yesterday = new Date(2026, 10, 21, 23, 1).getTime() / 1000
    expect(formatGitDate(yesterday, 'ru', now)).toBe('Вчера 23:01')
    expect(formatGitDate(yesterday, 'en', now)).toBe('Yesterday 23:01')
  })

  it('day month for this year, full date for older', () => {
    const march = new Date(2026, 2, 5, 12, 30).getTime() / 1000
    expect(formatGitDate(march, 'ru', now)).toBe('5 мар, 12:30')
    expect(formatGitDate(march, 'en', now)).toBe('5 Mar, 12:30')
    const old = new Date(2024, 0, 2, 3, 4).getTime() / 1000
    expect(formatGitDate(old, 'ru', now)).toBe('2024-01-02')
  })
})
