/** Модель графа веток для дока Git Log: раскладка коммитов по дорожкам (lanes)
 *  и форматирование дат. Чистые функции — покрываются юнит-тестами. */
import { classifyCommitGraph, type GraphMark } from '../../../../shared/git-log-color'

export { classifyCommitGraph, type GraphMark }

export interface LaneInput {
  hash: string
  parents: string[]
}

export interface LaneRow {
  /** Дорожка, на которой стоит точка коммита. */
  lane: number
  /** Состояние дорожек ПОСЛЕ строки: hash, который ждём в дорожке, либо null (свободна). */
  nextLanes: (string | null)[]
  /** Кривые из точки коммита к дорожкам родителей: индексы дорожек в nextLanes. */
  edges: number[]
  /** Дорожки, сходящиеся в точку коммита сверху (дети из других дорожек), кроме row.lane. */
  inLanes: number[]
}

/** Раскладка дорожек: идём от новых к старым, точка коммита — в дорожке, где ждут его hash
 *  (иначе первая свободная/новая). Первая дорожка после строки — первый родитель, остальные
 *  родители — существующая дорожка с их hash или новая дорожка (ветвление). Если коммита ждут
 *  несколько дорожек (дети из боковых веток), точка — в первой, остальные сходятся в неё сверху. */
export function computeLanes(entries: LaneInput[]): LaneRow[] {
  const rows: LaneRow[] = []
  let lanes: (string | null)[] = []
  for (const entry of entries) {
    const matches: number[] = []
    lanes.forEach((h, i) => {
      if (h === entry.hash) matches.push(i)
    })
    let lane = matches.length > 0 ? matches[0]! : -1
    if (lane < 0) {
      lane = lanes.findIndex((x) => x === null)
      if (lane < 0) {
        lane = lanes.length
        lanes.push(null)
      }
    }
    const nextLanes = [...lanes]
    const edges: number[] = []
    const inLanes = matches.slice(1)
    for (const m of inLanes) nextLanes[m] = null
    if (entry.parents.length > 0) {
      // Первый родитель наследует дорожку коммита, остальные — существующая дорожка с их hash или новая.
      nextLanes[lane] = entry.parents[0]!
      edges.push(lane)
      for (const parent of entry.parents.slice(1)) {
        let target = nextLanes.indexOf(parent)
        if (target < 0) {
          target = nextLanes.findIndex((x) => x === null)
          if (target < 0) {
            target = nextLanes.length
            nextLanes.push(null)
          }
        }
        nextLanes[target] = parent
        edges.push(target)
      }
    } else {
      nextLanes[lane] = null
    }
    lanes = nextLanes
    rows.push({ lane, nextLanes, edges, inLanes })
  }
  return rows
}

const LANE_COLORS = [
  '#4f8ccb',
  '#4caf6e',
  '#c9a227',
  '#c96f27',
  '#b0568f',
  '#5fb3b3',
  '#8f7fd4',
  '#c95f5f'
]

export function laneColor(lane: number): string {
  return LANE_COLORS[lane % LANE_COLORS.length]!
}

export interface PaintedLane {
  dot: string
  /** Color of the vertical segment above the dot per lane index. null = inactive. */
  above: (string | null)[]
  /** Color of the vertical segment below the dot / outgoing edge per lane. null = inactive. */
  below: (string | null)[]
}

interface FragmentGroup {
  branch: string
  pushed: boolean
  lanes: Set<number>
  rows: number[]
}

function hashName(name: string): number {
  let h = 0
  for (let i = 0; i < name.length; i++) {
    h = (h * 33 + name.charCodeAt(i)) >>> 0
  }
  return h
}

function assignFragmentColors(rows: readonly LaneRow[], marks: readonly (GraphMark | null)[]): Map<number, string> {
  const groups = new Map<string, FragmentGroup>()
  for (let i = 0; i < rows.length; i++) {
    const mark = marks[i]
    if (mark === null || mark === undefined) continue
    const key = `${mark.branch}\u0000${mark.pushed}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { branch: mark.branch, pushed: mark.pushed, lanes: new Set(), rows: [] }
      groups.set(key, group)
    }
    group.lanes.add(rows[i]!.lane)
    group.rows.push(i)
  }
  // pushed-группа красится раньше unpushed-сестры, чтобы unpushed мог её избежать.
  const ordered = [...groups.values()].sort((a, b) => {
    if (a.branch !== b.branch) return a.branch < b.branch ? -1 : 1
    return a.pushed === b.pushed ? 0 : a.pushed ? -1 : 1
  })
  const chosen = new Map<string, string>()
  const result = new Map<number, string>()
  for (const group of ordered) {
    const forbidden = new Set([...group.lanes].map((lane) => laneColor(lane)))
    const sibling = chosen.get(`${group.branch}\u0000${!group.pushed}`) ?? null
    let color: string | null = null
    for (let i = 0; color === null && i < LANE_COLORS.length; i++) {
      const candidate = LANE_COLORS[(hashName(group.branch) + (group.pushed ? 0 : 1) + i) % LANE_COLORS.length]!
      if (!forbidden.has(candidate) && candidate !== sibling) color = candidate
    }
    color ??= LANE_COLORS.find((c) => c !== sibling) ?? LANE_COLORS[0]!
    chosen.set(`${group.branch}\u0000${group.pushed}`, color)
    for (const i of group.rows) result.set(i, color)
  }
  return result
}

export function paintLaneColors(rows: readonly LaneRow[], marks: readonly (GraphMark | null)[]): PaintedLane[] {
  const colors = assignFragmentColors(rows, marks)
  const painted: PaintedLane[] = []
  const down: (string | null)[] = []
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const own = colors.get(i) ?? null
    const above: (string | null)[] = []
    const below: (string | null)[] = []
    for (let c = 0; c < row.nextLanes.length; c++) {
      above.push(down[c] ?? null)
      if (row.nextLanes[c] === null) below.push(null)
      else if (row.edges.includes(c)) below.push(own ?? laneColor(c))
      else below.push(down[c] ?? laneColor(c))
    }
    painted.push({ dot: own ?? laneColor(row.lane), above, below })
    for (let c = 0; c < below.length; c++) down[c] = below[c] ?? null
  }
  return painted
}

const LANE_STEP = 14
export const ROW_HEIGHT = 22

export interface GraphLine {
  x: number
  y1: number
  y2: number
  color: string
}

export interface GraphCurve {
  d: string
  color: string
}

export interface LaneGraphGeometry {
  width: number
  lines: GraphLine[]
  curves: GraphCurve[]
  dot: { cx: number; cy: number; color: string }
}

/** Геометрия SVG одной строки графа: вертикали дорожек, кривые к родителям, точка коммита.
 *  Вертикаль рисуется только на участке, где дорожка активна: сходящуюся ветку и ответвление
 *  рисует кривая, поэтому хвостов над точкой и под ней нет. */
export function laneGraphGeometry(row: LaneRow, paint: PaintedLane, maxLanes: number): LaneGraphGeometry {
  const x = (lane: number): number => lane * LANE_STEP + 8
  const midY = ROW_HEIGHT / 2
  const converging = new Set(row.inLanes)
  const branching = new Set(row.edges.filter((target) => target !== row.lane))
  const lines: GraphLine[] = []
  for (let c = 0; c < row.nextLanes.length; c++) {
    const above = paint.above[c] ?? null
    const below = paint.below[c] ?? null
    if (above !== null && !converging.has(c)) lines.push({ x: x(c), y1: 0, y2: midY, color: above })
    if (below !== null && !(branching.has(c) && above === null)) {
      lines.push({ x: x(c), y1: midY, y2: ROW_HEIGHT, color: below })
    }
  }
  const curves: GraphCurve[] = []
  for (const target of row.edges) {
    if (target === row.lane) continue
    curves.push({
      d: `M ${x(row.lane)} ${midY} C ${x(row.lane)} ${ROW_HEIGHT}, ${x(target)} ${midY}, ${x(target)} ${ROW_HEIGHT}`,
      color: paint.below[target] ?? laneColor(target)
    })
  }
  for (const source of row.inLanes) {
    curves.push({
      d: `M ${x(source)} 0 C ${x(source)} ${midY}, ${x(row.lane)} ${midY}, ${x(row.lane)} ${midY}`,
      color: paint.above[source] ?? laneColor(source)
    })
  }
  return {
    width: Math.max(maxLanes, row.nextLanes.length) * LANE_STEP + 4,
    lines,
    curves,
    dot: { cx: x(row.lane), cy: midY, color: paint.dot }
  }
}

const RU_MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const EN_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function pad(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Дата коммита в стиле PHPStorm: «только что», «N минут назад», «Сегодня HH:MM»,
 *  «Вчера HH:MM», «D мес HH:MM» (текущий год) или «YYYY-MM-DD». */
export function formatGitDate(unixSeconds: number, lang: 'ru' | 'en', now = new Date()): string {
  const date = new Date(unixSeconds * 1000)
  const diffMs = now.getTime() - date.getTime()
  const diffMin = Math.floor(diffMs / 60_000)
  if (diffMin < 1) return lang === 'ru' ? 'только что' : 'just now'
  if (diffMin < 60) {
    if (lang === 'ru') {
      const mod10 = diffMin % 10
      const mod100 = diffMin % 100
      const word = mod10 === 1 && mod100 !== 11 ? 'минуту' : mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14) ? 'минуты' : 'минут'
      return `${diffMin} ${word} назад`
    }
    return `${diffMin} minute${diffMin === 1 ? '' : 's'} ago`
  }
  const hhmm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const startOfDay = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate())
  const dayDiff = Math.round((startOfDay(now).getTime() - startOfDay(date).getTime()) / 86_400_000)
  if (dayDiff === 0) return lang === 'ru' ? `Сегодня ${hhmm}` : `Today ${hhmm}`
  if (dayDiff === 1) return lang === 'ru' ? `Вчера ${hhmm}` : `Yesterday ${hhmm}`
  const months = lang === 'ru' ? RU_MONTHS : EN_MONTHS
  const dayMonth = `${date.getDate()} ${months[date.getMonth()]}`
  if (date.getFullYear() === now.getFullYear()) return `${dayMonth}, ${hhmm}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
