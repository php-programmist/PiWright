import { draftMap, loopExitMap, useChatStore } from '../stores/chat'
import { parentTabKey, useTabsStore } from '../stores/tabs'
import { useSessionsStore } from '../stores/sessions'
import type { TFunc } from './i18n'
import type { KanbanBoard, KanbanCard } from '../../../shared/kanban'
import type { ProjectEntry } from '../../../shared/ipc-contracts'

export async function startKanbanLoop(
  project: ProjectEntry,
  prompt: string,
  exitCondition: string,
  maxIterations: number,
): Promise<void> {
  const ref = await window.piwright.newSession(project)
  const chatStore = useChatStore.getState()
  chatStore.setLoopEnabled(ref.hostId, true)
  if (exitCondition !== '') loopExitMap.set(ref.hostId, exitCondition)
  else chatStore.setLoopMax(ref.hostId, maxIterations)
  draftMap.set(ref.hostId, prompt)
  useTabsStore.getState().setActiveProject(parentTabKey(project))
  useTabsStore.getState().activateSession(project)
  useSessionsStore.getState().setActive(ref.hostId)
}

/** Новая сессия с промптом «возьми задачу»: кнопка Play в шапке карточки и пункт меню карточки. */
export async function startCardSession(
  project: ProjectEntry,
  board: KanbanBoard,
  card: KanbanCard,
  t: TFunc,
): Promise<void> {
  const boards = await window.piwright.kanbanBoards(project)
  const multiBoard = boards.ok && boards.boards.length > 1
  const ref = await window.piwright.newSession(project)
  draftMap.set(
    ref.hostId,
    multiBoard
      ? t('Kanban. Take the task {task} on the {board} board and complete it', {
          task: `kanban:task:${card.id}`,
          board: board.name,
        })
      : t('Kanban. Take the task {task} and complete it', { task: `kanban:task:${card.id}` }),
  )
  useTabsStore.getState().setActiveProject(parentTabKey(project))
  useTabsStore.getState().activateSession(project)
  useSessionsStore.getState().setActive(ref.hostId)
}
