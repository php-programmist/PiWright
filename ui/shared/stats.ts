/** Канонический ключ проекта для группировки статистики токенов. */

/** Проект для группировки: worktree (`<проект>/.pi/worktrees/<имя>`) сворачивается в основной
 *  проект, разделители — к «/», Windows-пути — в нижний регистр. */
export function canonicalProject(cwd: string): string {
  const unified = cwd.replace(/\\/g, '/')
  const wt = unified.search(/\/\.pi\/worktrees\//i)
  const collapsed = wt >= 0 ? unified.slice(0, wt) : unified
  return /^[a-z]:\//i.test(collapsed) ? collapsed.toLowerCase() : collapsed
}
