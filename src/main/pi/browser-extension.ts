/** Вшитое pi-расширение `browser` (тулзы агента поверх CDP-прокси встроенного браузера):
 *  verbatim-копия `resources/browser`, выкладывается в каталог бэкенда проекта, путь уходит
 *  в `pi -e` при включённом browserEnabled. */
import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import { installBundledExtension, piwrightExtensionTarget, type ExtensionTarget } from './bundled-extensions'
import browserIndexTs from '../../../resources/browser/index.ts?raw'
import browserCdpTs from '../../../resources/browser/lib/cdp.ts?raw'
import browserToolsTs from '../../../resources/browser/lib/tools.ts?raw'

export const BROWSER_EXTENSION_VERSION = 'browser-5'

const BROWSER_EXTENSION_FILES: Record<string, string> = {
  'index.ts': browserIndexTs,
  'lib/cdp.ts': browserCdpTs,
  'lib/tools.ts': browserToolsTs
}

/** Выкладывает файлы расширения, если маркер версии не совпадает; возвращает каталог. */
export async function installBrowserExtension(target: ExtensionTarget): Promise<string> {
  return installBundledExtension(target.pfs, target.dir, BROWSER_EXTENSION_VERSION, BROWSER_EXTENSION_FILES)
}

/** Путь для `pi -e`; null — поставить не удалось (сессия стартует без расширения). */
export async function ensureBrowserExtension(
  project: ProjectEntry,
  settings: Settings
): Promise<string | null> {
  try {
    const target = await piwrightExtensionTarget(project, settings, 'browser')
    if (target === null) return null
    return await installBrowserExtension(target)
  } catch {
    return null
  }
}
