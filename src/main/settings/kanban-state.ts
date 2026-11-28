/** Канбан-стейт проекта (сворачивание досок/колонок, внимание карточек): отдельный JSON
 *  в `<проект>/.piwright/kanban/settings.json` — рядом с досками, не в общем файле
 *  настроек проекта. Атомарная запись (tmp + rename) + .bak, как у остальных файлов.
 *  SSH-проекты сюда не пишутся (удалённый POSIX-путь): их стейт остаётся в глобальном
 *  settings.json. */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mergeKanbanCardAttention } from '../../shared/kanban'
import { mergeExpandedProjects } from './settings-sanitize'

export interface KanbanStateFile {
  version?: number
  kanbanBoardsExpanded?: Record<string, boolean>
  kanbanColumnsCollapsed?: Record<string, boolean>
  kanbanCardAttention?: { sessions: string[]; dismissed: string[] }
}

const KANBAN_STATE_VERSION = 1

/** Файл канбан-стейта внутри каталога досок проекта. */
export function kanbanStatePath(projectDir: string): string {
  return join(projectDir, '.piwright', 'kanban', 'settings.json')
}

/** Санитайзер плоского файла: битые поля выбрасываются. */
export function mergeKanbanStateFile(raw: unknown): KanbanStateFile {
  const out: KanbanStateFile = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const value = raw as Record<string, unknown>
  const boards = mergeExpandedProjects(value['kanbanBoardsExpanded'])
  if (Object.keys(boards).length > 0) out.kanbanBoardsExpanded = boards
  const columns = mergeExpandedProjects(value['kanbanColumnsCollapsed'])
  if (Object.keys(columns).length > 0) out.kanbanColumnsCollapsed = columns
  const attention = mergeKanbanCardAttention({ p: value['kanbanCardAttention'] })['p']
  if (attention !== undefined) out.kanbanCardAttention = attention
  return out
}

/** Хранилище файлов канбан-стейта с кэшем по projectKey. */
export class KanbanStateStore {
  private readonly cache = new Map<string, KanbanStateFile>()

  /** Читает (и кэширует) файл; нет файла/битый JSON — пустой стейт. */
  read(projectKey: string, projectDir: string): KanbanStateFile {
    const cached = this.cache.get(projectKey)
    if (cached !== undefined) return cached
    const filePath = kanbanStatePath(projectDir)
    let parsed: unknown = null
    if (existsSync(filePath)) {
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8'))
      } catch {
        parsed = null
      }
    }
    const merged = mergeKanbanStateFile(parsed)
    this.cache.set(projectKey, merged)
    return merged
  }

  /** Патчит файл (null/undefined в patch — удалить поле); создаёт каталог, .bak. Кэш
   *  обновляется только после успешной записи на диск. */
  write(projectKey: string, projectDir: string, patch: KanbanStateFile): KanbanStateFile {
    const base = this.read(projectKey, projectDir)
    const next: Record<string, unknown> = { ...base }
    for (const [field, value] of Object.entries(patch)) {
      if (value === null || value === undefined) delete next[field]
      else next[field] = value
    }
    const merged = mergeKanbanStateFile(next)
    const filePath = kanbanStatePath(projectDir)
    mkdirSync(dirname(filePath), { recursive: true })
    if (existsSync(filePath)) copyFileSync(filePath, `${filePath}.bak`)
    const payload = Object.keys(merged).length > 0 ? { version: KANBAN_STATE_VERSION, ...merged } : merged
    const tmp = `${filePath}.tmp`
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8')
    renameSync(tmp, filePath)
    this.cache.set(projectKey, merged)
    return merged
  }
}
