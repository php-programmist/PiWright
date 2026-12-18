import type { ProjectEntry, Settings } from '../../shared/ipc-contracts'
import { installBundledExtension, piwrightExtensionTarget, type ExtensionTarget } from './bundled-extensions'
import telegramNotifyIndexTs from '../../../resources/telegram-notify/index.ts?raw'
import telegramNotifyCatalogTs from '../../../resources/telegram-notify/catalog.ts?raw'

export const TELEGRAM_NOTIFY_EXTENSION_VERSION = 'telegram-notify-1'

const TELEGRAM_NOTIFY_EXTENSION_FILES: Record<string, string> = {
  'index.ts': telegramNotifyIndexTs,
  'catalog.ts': telegramNotifyCatalogTs
}

export async function installTelegramNotifyExtension(target: ExtensionTarget): Promise<string> {
  return installBundledExtension(target.pfs, target.dir, TELEGRAM_NOTIFY_EXTENSION_VERSION, TELEGRAM_NOTIFY_EXTENSION_FILES)
}

export async function ensureTelegramNotifyExtension(project: ProjectEntry, settings: Settings): Promise<string | null> {
  try {
    const target = await piwrightExtensionTarget(project, settings, 'telegram-notify')
    if (target === null) return null
    return await installTelegramNotifyExtension(target)
  } catch {
    return null
  }
}