import type { ProjectEntry } from '../../../shared/ipc-contracts'
import { useGitLogStore } from './gitlog'
import { projectKey } from './sessions'

export function refreshOpenGitLog(project: ProjectEntry, repo?: string): void {
  const log = useGitLogStore.getState()
  if (!log.open) return
  if (log.projectKey !== projectKey(project)) return
  if (repo !== undefined && log.repo !== repo) return
  void log.refresh(project)
}
