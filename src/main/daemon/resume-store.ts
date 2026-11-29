/** Персист прерванных ходов: демон пишет каждого стрмящего ребёнка (agent_start) и снимает
 *  запись на конце хода (agent_end/agent_settled). Демон убит посреди хода (обновление, skew,
 *  падение) — файл остаётся, main при старте возобновляет сессии промптом «Continue».
 *  Модуль общий для демона и main, electron не тянет. */
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface DaemonResumeEntry {
  sessionFile: string
  projectDir: string
  title: string | null
  updatedAt: number
}

export function daemonResumePath(userDataDir: string): string {
  return join(userDataDir, 'daemon-resume.json')
}

export function loadResumeEntries(userDataDir: string): DaemonResumeEntry[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(daemonResumePath(userDataDir), 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (entry): entry is DaemonResumeEntry =>
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as Record<string, unknown>)['sessionFile'] === 'string' &&
        typeof (entry as Record<string, unknown>)['projectDir'] === 'string'
    )
  } catch {
    return []
  }
}

/** Атомарная запись tmp+rename; false — не удалось (ход просто не возобновится). */
export function saveResumeEntries(userDataDir: string, entries: DaemonResumeEntry[]): boolean {
  const path = daemonResumePath(userDataDir)
  const tmp = `${path}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(entries), 'utf8')
    renameSync(tmp, path)
    return true
  } catch {
    return false
  }
}
