/** Маппинг путей деплой-цели: local (rel от корня проекта) ↔ remote (абсолютный POSIX).
 *  Общая чистая логика для main (DeployService) и renderer (дерево внешнего хоста). */
import type { DeployMapping } from './ipc-contracts'

/** rel-путь → удалённый путь по маппингам (самый длинный префикс); null — вне маппингов. */
export function mapDeployPath(mappings: DeployMapping[], relPath: string): string | null {
  let best: DeployMapping | null = null
  for (const mapping of mappings) {
    if (mapping.local === '') {
      // Весь проект — самый низкий приоритет: конкретный префикс всегда точнее.
      if (best === null) best = mapping
      continue
    }
    if (relPath === mapping.local || relPath.startsWith(`${mapping.local}/`)) {
      if (best === null || mapping.local.length > best.local.length) best = mapping
    }
  }
  if (best === null) return null
  const tail = best.local === '' ? relPath : relPath.slice(best.local.length + 1)
  if (tail.length === 0) return best.remote
  return `${best.remote}/${tail}`
}

/** Удалённый путь → rel-путь от корня проекта (обратный mapDeployPath); null — вне маппингов. */
export function reverseMapDeployPath(mappings: DeployMapping[], remotePath: string): string | null {
  let best: DeployMapping | null = null
  for (const mapping of mappings) {
    if (mapping.remote === '') continue
    if (remotePath === mapping.remote || remotePath.startsWith(`${mapping.remote}/`)) {
      if (best === null || mapping.remote.length > best.remote.length) best = mapping
    }
  }
  if (best === null) return null
  const tail = remotePath.slice(best.remote.length)
  const relTail = tail.startsWith('/') ? tail.slice(1) : tail
  if (best.local === '') return relTail
  if (relTail.length === 0) return best.local
  return `${best.local}/${relTail}`
}
