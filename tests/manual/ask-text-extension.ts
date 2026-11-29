import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'ask_text',
    label: 'Ask Text',
    description:
      'Ask the user for a short free-form text via an input dialog. Call it and wait for the answer, do not guess.',
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const value = await ctx.ui.input('Какой текст?', 'type here', signal ? { signal } : undefined)
      return { content: [{ type: 'text', text: value ?? '(cancelled)' }] }
    }
  })
  pi.registerTool({
    name: 'ask_edit',
    label: 'Ask Edit',
    description:
      'Ask the user to edit a text via an editor dialog. Call it and wait for the answer, do not guess.',
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const value = await ctx.ui.editor('Правка:', 'prefill-text', signal ? { signal } : undefined)
      return { content: [{ type: 'text', text: value ?? '(cancelled)' }] }
    }
  })
}
