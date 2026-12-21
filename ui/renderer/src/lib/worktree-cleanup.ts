/** Закрытие worktree-сессии: если закрылась последняя — предложить удалить worktree (ветку храним).
 *  Порт логики удаления ChatView: обычный remove → при uncommitted переспрос → force. */
import { confirmDialog } from '../components/ConfirmDialog'
import { useSessionsStore } from '../stores/sessions'
import { useErrorToastsStore } from '../stores/error-toasts'
import { tFor, type TFunc } from './i18n'
import { sameProjectDir, splitWorktreeHostDir } from '../../../shared/worktree'

function translator(): TFunc {
  return tFor(useSessionsStore.getState().settings?.language ?? 'en')
}

/** Закрыть вкладку сессии: процесс агента останавливается (сессии живут в процессе приложения).
 *  Worktree-сессия — всегда kill (живой агент держит каталог и `git worktree remove` упадёт).
 *  askCleanup=false — не дергать диалог. */
export async function closeSessionAndSweepWorktree(hostId: string, askCleanup = true): Promise<void> {
  const sessions = useSessionsStore.getState()
  const row = sessions.active.find((r) => r.hostId === hostId)
  await sessions.closeSessionRow(hostId)
  if (row === undefined || !askCleanup) return
  const wt = splitWorktreeHostDir(row.project.dir)
  if (wt === null) return
  const stillOpen = useSessionsStore.getState().active.some((r) => {
    const w = splitWorktreeHostDir(r.project.dir)
    return w !== null && w.name === wt.name && sameProjectDir(w.root, wt.root)
  })
  if (stillOpen) return
  const t = translator()
  if (!(await confirmDialog({ message: t("Remove worktree '{name}'? The branch stays.", { name: wt.name }), confirmLabel: t('Delete'), danger: true }))) return
  let result = await window.piwright.worktreeRemove(row.project, wt.name, false)
  if (!result.ok && result.uncommitted && (await confirmDialog({ message: t('There are uncommitted changes. Force remove?') }))) {
    result = await window.piwright.worktreeRemove(row.project, wt.name, true)
  }
  if (!result.ok && result.error !== null) useErrorToastsStore.getState().push(result.error)
}
