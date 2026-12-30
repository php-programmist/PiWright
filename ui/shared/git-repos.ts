/** Выбранный репозиторий git-панели/шапки на проект (ключ projectKey → rel из GitRepoInfo).
 *  Хранится в settings.projectGitRepos, переживает перезапуск. */
import type { Settings, SettingsPatch } from './ipc-contracts'

/** Валидный rel репозитория: один сегмент пути без '.'/'..' (как parseRepo на границе IPC). */
export function isValidGitRepoRel(rel: unknown): rel is string {
  return typeof rel === 'string' && /^[^\\/]{1,128}$/.test(rel) && rel !== '.' && rel !== '..'
}

/** projectGitRepos из файла/settings:set поверх дефолтов: строковые ключи, валидные rel. */
export function mergeProjectGitRepos(value: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (key.length === 0 || !isValidGitRepoRel(raw)) continue
    out[key] = raw
  }
  return out
}

/** A null repo is stored as null so the core deletes the field. */
export function setProjectGitRepo(settings: Settings, key: string, repo: string | null): SettingsPatch {
  const next: Record<string, string | null> = { ...settings.projectGitRepos }
  next[key] = repo
  return { projectGitRepos: next }
}
