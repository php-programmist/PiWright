import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { encodeTelegramAgentTitle } from './catalog.ts'

type ToolCtx = {
  ui: {
    input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>
  }
}

function result(text: string, status: 'queued' | 'error'): { content: { type: 'text'; text: string }[]; details: { status: string } } {
  return { content: [{ type: 'text', text }], details: { status } }
}

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'notify_telegram',
    label: 'Telegram: notify the user',
    description:
      'Send a Telegram message to the user. Call it when the user asked to be notified on Telegram, or to ping them when a long task they asked to watch is done. Do not spam routine progress. PiWright adds the `project · session: ` prefix to the text. `queued` means the message was accepted; delivery errors are not reported. If Telegram is not configured, an error is returned and nothing is sent.',
    promptSnippet: 'notify_telegram: send a Telegram message to the user',
    promptGuidelines: [
      'Call notify_telegram when the user asked to be notified on Telegram or to ping them when a long task they asked to watch is done.',
      'Do not spam routine progress with notify_telegram; one message when the result is ready is enough.'
    ],
    parameters: Type.Object({ text: Type.String({ description: 'Message body; the project and session prefix is added automatically.' }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const text = params.text.trim()
      if (text.length === 0) return result('text is empty', 'error')
      const title = encodeTelegramAgentTitle({ text })
      const value = await ctx.ui.input(title, '', signal ? { signal } : undefined)
      if (value === undefined) return result('Telegram notify was cancelled', 'error')
      if (value === 'queued') return result('queued', 'queued')
      return result(value, 'error')
    }
  })
}