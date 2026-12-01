/** Вшитое pi-расширение `handoff` (инструмент `handoff`): verbatim-копия
 *  `resources/handoff`, выкладывается в каталог бэкенда проекта, путь уходит в `pi -e`. */
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import { installBundledExtension, piwrightExtensionTarget, type ExtensionTarget } from './bundled-extensions'
import handoffIndexTs from '../../../resources/handoff/index.ts?raw'
import handoffParamsTs from '../../../resources/handoff/lib/params.ts?raw'

export const HANDOFF_EXTENSION_VERSION = 'handoff-1'

const HANDOFF_EXTENSION_FILES: Record<string, string> = {
  'index.ts': handoffIndexTs,
  'lib/params.ts': handoffParamsTs
}

/** Выкладывает файлы расширения, если маркер версии не совпадает; возвращает каталог. */
export async function installHandoffExtension(target: ExtensionTarget): Promise<string> {
  return installBundledExtension(target.pfs, target.dir, HANDOFF_EXTENSION_VERSION, HANDOFF_EXTENSION_FILES)
}

/** Путь для `pi -e`; null — поставить не удалось (сессия стартует без инструмента). */
export async function ensureHandoffExtension(
  project: ProjectEntry,
  settings: Settings
): Promise<string | null> {
  try {
    const target = await piwrightExtensionTarget(project, settings, 'handoff')
    if (target === null) return null
    return await installHandoffExtension(target)
  } catch {
    return null
  }
}
