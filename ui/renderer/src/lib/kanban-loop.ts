import { draftMap, loopExitMap, useChatStore } from '../stores/chat'
import { parentTabKey, useTabsStore } from '../stores/tabs'
import { useSessionsStore } from '../stores/sessions'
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
