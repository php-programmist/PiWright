/** Вшитое pi-расширение `gitlab`: tools агента. Ставится только при effective `gitlabEnabled`. */
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import { advancedFlag, type AdvancedSource } from '../../shared/advanced'
import { GITLAB_AGENT_MERGE_ENV } from '../../../resources/gitlab/catalog'
import { installBundledExtension, piwrightExtensionTarget, type ExtensionTarget } from './bundled-extensions'
import gitlabIndexTs from '../../../resources/gitlab/index.ts?raw'
import gitlabCatalogTs from '../../../resources/gitlab/catalog.ts?raw'

export const GITLAB_EXTENSION_VERSION = 'gitlab-1'

const GITLAB_EXTENSION_FILES: Record<string, string> = {
  'index.ts': gitlabIndexTs,
  'catalog.ts': gitlabCatalogTs
}

export async function installGitlabExtension(target: ExtensionTarget): Promise<string> {
  return installBundledExtension(target.pfs, target.dir, GITLAB_EXTENSION_VERSION, GITLAB_EXTENSION_FILES)
}

export async function ensureGitlabExtension(project: ProjectEntry, settings: Settings): Promise<string | null> {
  try {
    const target = await piwrightExtensionTarget(project, settings, 'gitlab')
    if (target === null) return null
    return await installGitlabExtension(target)
  } catch {
    return null
  }
}

/** Env для новых сессий. Без обоих флагов ключа нет — tool Merge не регистрируется. */
export function gitlabMergeEnv(
  settings: AdvancedSource,
  project: { kind: string; dir: string }
): Record<string, string> | null {
  if (!advancedFlag(settings, project, 'gitlabEnabled')) return null
  if (!advancedFlag(settings, project, 'gitlabAgentMerge')) return null
  return { [GITLAB_AGENT_MERGE_ENV]: '1' }
}
