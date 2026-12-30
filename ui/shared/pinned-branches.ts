/** Закреплённые ветки проекта (ключ projectKey) — всегда вверху списка переключателя веток.
 *  Хранятся в settings.pinnedBranches, переживают перезапуск. */
import type { Settings, SettingsPatch } from './ipc-contracts'

/** Закреплённые из файла/settings:set поверх дефолтов: строковые ключи, массивы непустых строк. */
export function mergePinnedBranches(value: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.length === 0 || !Array.isArray(raw)) continue
    const names: string[] = []
    for (const item of raw) {
      if (typeof item === 'string' && item.length > 0 && !names.includes(item)) names.push(item)
    }
    if (names.length > 0) out[key] = names
  }
  return out
}

/** Null or an empty list is stored as null so the core deletes the field. */
export function setPinnedBranches(settings: Settings, key: string, names: string[] | null): SettingsPatch {
  const next: Record<string, string[] | null> = { ...settings.pinnedBranches }
  next[key] = names === null || names.length === 0 ? null : names
  return { pinnedBranches: next }
}

/** Порядок списка веток: активная → закреплённые (в порядке закрепления) → main/master → остальные по алфавиту. */
export function sortBranches(branches: string[], pinned: readonly string[], current?: string | null): string[] {
  const pinIndex = new Map(pinned.map((name, index) => [name, index]))
  const isDefault = (name: string): boolean => name === 'main' || name === 'master'
  const sorted = [...branches].sort((a, b) => {
    const pa = pinIndex.get(a)
    const pb = pinIndex.get(b)
    if (pa !== undefined || pb !== undefined) {
      if (pa === undefined) return 1
      if (pb === undefined) return -1
      return pa - pb
    }
    const da = isDefault(a) ? 0 : 1
    const db = isDefault(b) ? 0 : 1
    if (da !== db) return da - db
    return a.localeCompare(b)
  })
  if (current == null) return sorted
  const i = sorted.indexOf(current)
  return i > 0 ? [current, ...sorted.slice(0, i), ...sorted.slice(i + 1)] : sorted
}
