import { useEffect } from 'react'
import { advancedFlag } from '../../../shared/advanced'
import type { ProjectEntry, Settings } from '../../../shared/ipc-contracts'
import { projectKey, useSessionsStore } from '../stores/sessions'
import { notePipelineStatuses } from './gitlab-pipeline-sounds'
import { playSoundPath } from './sounds'

const FIRST_TICK_MS = 2000
const POLL_MS = 60000

interface WatchedProject {
  project: ProjectEntry
  repo: string | undefined
}

function watchedProjects(settings: Settings): WatchedProject[] {
  return settings.projects
    .filter((project) => advancedFlag(settings, project, 'gitlabEnabled'))
    .map((project) => {
      const repo = settings.projectGitRepos[projectKey(project)]
      return { project, repo: repo !== undefined && repo.length > 0 ? repo : undefined }
    })
}

function watchSignature(settings: Settings | null): string | null {
  if (settings === null) return null
  const sounds = settings.notifications.sounds
  if (sounds.pipelineSuccess.trim().length === 0 && sounds.pipelineFailure.trim().length === 0) return null
  const watched = watchedProjects(settings)
  if (watched.length === 0) return null
  return JSON.stringify({
    paths: [sounds.pipelineSuccess, sounds.pipelineFailure],
    projects: watched.map(({ project, repo }) => [projectKey(project), repo ?? null])
  })
}

export function GitLabPipelineWatch(): null {
  const settings = useSessionsStore((state) => state.settings)
  const signature = watchSignature(settings)

  useEffect(() => {
    if (signature === null) return
    const current = useSessionsStore.getState().settings
    if (current === null) return
    const { pipelineSuccess, pipelineFailure } = current.notifications.sounds
    const watched = watchedProjects(current)
    const seen = new Map<string, Map<number, string>>()
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async (): Promise<void> => {
      let success = false
      let failure = false
      for (const { project, repo } of watched) {
        const result = await window.piwright.gitlabPipelines(project, repo).catch(() => null)
        if (cancelled) return
        if (result === null || !result.ok) continue
        const key = projectKey(project)
        let statuses = seen.get(key)
        if (statuses === undefined) {
          statuses = new Map()
          seen.set(key, statuses)
        }
        const outcome = notePipelineStatuses(statuses, result.items)
        success = success || outcome.success
        failure = failure || outcome.failure
      }
      if (success) playSoundPath(pipelineSuccess)
      if (failure) playSoundPath(pipelineFailure)
      if (!cancelled) timer = setTimeout(() => void tick(), POLL_MS)
    }

    timer = setTimeout(() => void tick(), FIRST_TICK_MS)
    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [signature])

  return null
}