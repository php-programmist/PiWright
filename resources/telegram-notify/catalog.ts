import { Buffer } from 'node:buffer'

export const TELEGRAM_NOTIFY_PREFIX = 'piwright:telegram:'

export type TelegramNotifyPayload = { text: string }

export function encodeTelegramAgentTitle(payload: TelegramNotifyPayload): string {
  return TELEGRAM_NOTIFY_PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
}

export function decodeTelegramAgentTitle(title: string): TelegramNotifyPayload | null | undefined {
  if (!title.startsWith(TELEGRAM_NOTIFY_PREFIX)) return undefined
  try {
    return JSON.parse(Buffer.from(title.slice(TELEGRAM_NOTIFY_PREFIX.length), 'base64').toString('utf8'))
  } catch {
    return null
  }
}