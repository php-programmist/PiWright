/** Handoff: сигнал инструмента `handoff` (custom-entry `piwright:handoff` → транслятор → sink)
 *  превращается в новую сессию-наследника с промптом. Проект/модель/уровень — из сигнала,
 *  lineage — `new_session {parentSession}` в SessionHost. Ошибки — notify в родительской сессии. */
import type { HandoffSignal, UiEvent } from '../../shared/agent-events'
import type { ProjectEntry } from '../../shared/ipc-contracts'
import type { PiHost } from './pi-host'

/** Резолв проекта по имени/пути из сигнала; null — не найден. */
export function resolveHandoffProject(projects: ProjectEntry[], name: string): ProjectEntry | null {
  const query = name.trim().toLowerCase().replace(/[\\/]+/g, '/')
  if (query.length === 0) return null
  const byName = projects.find((p) => (p.name ?? '').toLowerCase() === query)
  if (byName !== undefined) return byName
  const dir = (p: ProjectEntry): string => p.dir.toLowerCase().replace(/[\\/]+/g, '/').replace(/\/$/, '')
  return projects.find((p) => dir(p) === query) ?? projects.find((p) => dir(p).endsWith(`/${query}`)) ?? null
}

export class HandoffService {
  constructor(
    private readonly piHost: PiHost,
    private readonly getProjects: () => ProjectEntry[],
    /** События в renderer: notify об ошибках — в родительскую сессию, handoff_created — в новую. */
    private readonly emit: (hostId: string, event: UiEvent) => void
  ) {}

  /** Fire-and-forget: ошибки уходят notify в родительскую сессию. Промис возвращается для тестов. */
  handle(parentHostId: string, parentProject: ProjectEntry, signal: HandoffSignal): Promise<void> {
    return this.handleAsync(parentHostId, parentProject, signal).catch((err) => {
      this.emit(parentHostId, { type: 'notify', message: `handoff failed: ${errorMessage(err)}`, isError: true })
    })
  }

  private async handleAsync(parentHostId: string, parentProject: ProjectEntry, signal: HandoffSignal): Promise<void> {
    const parent = this.piHost.get(parentHostId)
    if (parent === null) return
    const requested = signal.project?.trim() ?? ''
    let project = parentProject
    if (requested.length > 0) {
      const resolved = resolveHandoffProject(this.getProjects(), requested)
      if (resolved === null) {
        this.emit(parentHostId, {
          type: 'notify',
          message: `handoff failed: project not found: ${requested}`,
          isError: true
        })
        return
      }
      project = resolved
    }
    const parentSessionFile = parent.sessionFilePath
    const created = this.piHost.create(project, undefined, {
      model: signal.model,
      thinkingLevel: signal.thinkingLevel,
      parentSessionFile
    })
    this.emit(created.id, { type: 'handoff_created', project })
    const result = await created.prompt(signal.prompt)
    if (!result.ok) {
      this.emit(created.id, { type: 'turn_error', message: result.error ?? 'Handoff prompt failed to start' })
      this.emit(parentHostId, { type: 'notify', message: `handoff failed: ${result.error ?? 'prompt failed to start'}`, isError: true })
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
