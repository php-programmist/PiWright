/** Включаемые фичи «Расширенных возможностей». Числа (idle, grace) и тема канбана сюда не входят.
 *  Переопределение проекта — разреженный набор: нет ключа = значение глобальное. */
import { normalizeDir, splitWorktreeHostDir } from './worktree'

export const ADVANCED_KEYS = [
  'loopsEnabled',
  'loopCloseSession',
  'kanbanEnabled',
  'dbSqlPreview',
  'backgroundSessions',
  'autoSessionRename',
  'handoffEnabled',
  'gitlabEnabled',
  'gitlabAgentMerge',
  'gitlabCheckoutDiff'
] as const

export type AdvancedKey = (typeof ADVANCED_KEYS)[number]

export type AdvancedOverrides = Partial<Record<AdvancedKey, boolean>>

/** Глобальные флаги + карта переопределений. Структурный тип, чтобы не циклиться с ipc-contracts. */
export interface AdvancedSource {
  loopsEnabled: boolean
  loopCloseSession: boolean
  kanbanEnabled: boolean
  dbSqlPreview: boolean
  backgroundSessions: boolean
  autoSessionRename: boolean
  handoffEnabled: boolean
  gitlabEnabled: boolean
  gitlabAgentMerge: boolean
  gitlabCheckoutDiff: boolean
  projectAdvanced: Record<string, AdvancedOverrides>
}

export function readAdvancedOverrides(raw: unknown): AdvancedOverrides {
  const out: AdvancedOverrides = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const rec = raw as Record<string, unknown>
  for (const key of ADVANCED_KEYS) {
    if (typeof rec[key] === 'boolean') out[key] = rec[key]
  }
  return out
}

/** Карта projectKey → overrides. Пустые объекты не храним. */
export function mergeProjectAdvancedMap(raw: unknown): Record<string, AdvancedOverrides> {
  const out: Record<string, AdvancedOverrides> = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key.length === 0 || key.length > 512) continue
    const overrides = readAdvancedOverrides(value)
    if (Object.keys(overrides).length > 0) out[key] = overrides
  }
  return out
}

/** Ключ переопределений: worktree сидит на настройках корневого проекта. SSH файла не имеет. */
export function advancedProjectKey(project: { kind: string; dir: string }): string {
  const root = splitWorktreeHostDir(project.dir)?.root ?? project.dir
  return `${project.kind}\u0000${normalizeDir(root)}`
}

function projectFileBacked(project: { kind: string; dir: string }): boolean {
  return project.kind === 'native' || project.kind === 'wsl'
}

/** Эффективный флаг. SSH и неизвестный проект — только глобальное значение. */
export function advancedFlag(settings: AdvancedSource, project: { kind: string; dir: string } | null | undefined, key: AdvancedKey): boolean {
  const global = settings[key]
  if (project === undefined || project === null || !projectFileBacked(project)) return global
  const override = settings.projectAdvanced[advancedProjectKey(project)]?.[key]
  return override ?? global
}

/** Сервис на процесс (демон): жив, если глобально включён или хотя бы один проект явно включил.
 *  Явный false проекта глобальный сервис не гасит — он ещё нужен остальным. */
export function advancedFlagAny(settings: AdvancedSource, key: AdvancedKey): boolean {
  if (settings[key]) return true
  for (const overrides of Object.values(settings.projectAdvanced)) {
    if (overrides[key] === true) return true
  }
  return false
}

/** Одно переопределение. Совпадение с глобальным снимает ключ, пустой набор снимает проект. */
export function withAdvancedOverride(
  settings: AdvancedSource,
  project: { kind: string; dir: string },
  key: AdvancedKey,
  value: boolean
): Record<string, AdvancedOverrides> {
  const map: Record<string, AdvancedOverrides> = { ...settings.projectAdvanced }
  const id = advancedProjectKey(project)
  const current: AdvancedOverrides = { ...(map[id] ?? {}) }
  if (value === settings[key]) delete current[key]
  else current[key] = value
  if (Object.keys(current).length === 0) delete map[id]
  else map[id] = current
  return map
}

/** Сброс всех переопределений проекта. Остальные проекты карты не трогает. */
export function clearProjectAdvanced(
  settings: AdvancedSource,
  project: { kind: string; dir: string }
): Record<string, AdvancedOverrides> {
  const map: Record<string, AdvancedOverrides> = { ...settings.projectAdvanced }
  delete map[advancedProjectKey(project)]
  return map
}

/** Звуки пайплайна GitLab на проект (ключ advancedProjectKey). */
export interface GitlabSoundsOverride {
  pipelineSuccess: string
  pipelineFailure: string
}

/** Тема канбана на проект: совпадение с глобальной темой снимает ключ (наследование). */
export function withKanbanThemeOverride(
  map: Record<string, string>,
  project: { kind: string; dir: string },
  id: string,
  globalId: string
): Record<string, string> {
  const next: Record<string, string> = { ...map }
  const key = advancedProjectKey(project)
  if (id === globalId) delete next[key]
  else next[key] = id
  return next
}

/** Звуки пайплайна на проект: оба пути равны глобальным — снимаем запись (наследование). */
export function withGitlabSoundsOverride(
  map: Record<string, GitlabSoundsOverride>,
  project: { kind: string; dir: string },
  value: GitlabSoundsOverride,
  global: GitlabSoundsOverride
): Record<string, GitlabSoundsOverride> {
  const next: Record<string, GitlabSoundsOverride> = { ...map }
  const key = advancedProjectKey(project)
  if (value.pipelineSuccess === global.pipelineSuccess && value.pipelineFailure === global.pipelineFailure) delete next[key]
  else next[key] = { pipelineSuccess: value.pipelineSuccess, pipelineFailure: value.pipelineFailure }
  return next
}
