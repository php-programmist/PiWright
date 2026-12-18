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
  const byDir = projects.find((p) => dir(p) === query)
  if (byDir !== undefined) return byDir
  const bySuffix = projects.find((p) => dir(p).endsWith(`/${query}`))
  if (bySuffix !== undefined) return bySuffix
  if (query.startsWith('/')) {
    const guest = query.replace(/\/$/, '')
    const byGuest = projects.find((p) => wslGuestPath(dir(p)) === guest)
    if (byGuest !== undefined) return byGuest
  }
  return null
}

// strips the `<distro>`-rooted WSL UNC prefix to the guest POSIX path; leading slashes collapsed to one
function wslGuestPath(normalizedDir: string): string | null {
  const m = /^\/{1,2}(?:wsl\.localhost|wsl\$)\/([^/]+)\/(.+)$/.exec(normalizedDir)
  return m === null ? null : `/${m[2]}`
}

export interface HandoffToggleCopy {
  telegram: boolean
  shared: boolean
}

export interface HandoffToggleApply {
  setTelegram: (hostId: string, enabled: boolean) => void
  setShared: (hostId: string, shared: boolean) => void
  pushStatus: (hostId: string) => void
  persist: (sessionFile: string, toggles: HandoffToggleCopy) => void
  defer: (hostId: string) => void
}

export function copyHandoffToggles(
  parent: HandoffToggleCopy | null,
  createdHostId: string,
  sessionFile: string | null,
  apply: HandoffToggleApply
): void {
  if (parent === null || (!parent.telegram && !parent.shared)) return
  const toggles = { telegram: parent.telegram, shared: parent.shared }
  if (toggles.telegram) apply.setTelegram(createdHostId, true)
  if (toggles.shared) apply.setShared(createdHostId, true)
  apply.pushStatus(createdHostId)
  if (sessionFile !== null) apply.persist(sessionFile, toggles)
  else apply.defer(createdHostId)
}

export function flushHandoffToggles(
  pending: Set<string>,
  hostId: string,
  sessionFile: string,
  toggles: HandoffToggleCopy,
  persist: (sessionFile: string, toggles: HandoffToggleCopy) => void
): boolean {
  if (!pending.delete(hostId)) return false
  if (toggles.telegram || toggles.shared) persist(sessionFile, toggles)
  return true
}

export class HandoffService {
  constructor(
    private readonly piHost: PiHost,
    private readonly getProjects: () => ProjectEntry[],
    /** События в renderer: notify об ошибках — в родительскую сессию, handoff_created — в новую. */
    private readonly emit: (hostId: string, event: UiEvent) => void,
    private readonly onCreated?: (parentHostId: string, createdHostId: string) => void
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
    this.onCreated?.(parentHostId, created.id)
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
