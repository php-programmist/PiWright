import type { PiSlashCommand } from '../../shared/protocol-types'

/** One extension's usage command, fired only for the providers that extension serves. */
export interface UsageProbe {
  providers: readonly string[]
  command: string
  /** Arguments after the command name. `status on` asks pi-xai-oauth to setStatus;
   *  a bare `/xai-usage` dumps the full report into the chat via notify. */
  args: string
}

export const USAGE_PROBES: readonly UsageProbe[] = [
  { providers: ['xai', 'xai-auth'], command: 'xai-usage', args: 'status on' }
]

/** Slash prompt for the active provider, or null when this provider has no probe
 *  or the extension did not register the command. */
export function usagePromptFor(provider: string | null | undefined, commands: readonly Pick<PiSlashCommand, 'name'>[]): string | null {
  if (provider === undefined || provider === null || provider.length === 0) return null
  const probe = USAGE_PROBES.find((item) => item.providers.includes(provider))
  if (probe === undefined) return null
  if (!commands.some((command) => command.name === probe.command)) return null
  return probe.args.length > 0 ? `/${probe.command} ${probe.args}` : `/${probe.command}`
}
