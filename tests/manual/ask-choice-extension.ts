import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

const PREFIX = 'pi-wrapper:ask:'

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'smoke_ask',
    label: 'Smoke Ask',
    description:
      'Ask the user one multiple-choice question via a question card. Call it and wait for the answer, do not guess.',
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const payload = {
        questions: [
          {
            header: 'Smoke',
            question: 'Продолжить работу?',
            multiSelect: false,
            options: [
              { label: 'Да', description: 'continue the work' },
              { label: 'Нет', description: 'stop here' }
            ]
          }
        ]
      }
      const title = PREFIX + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
      const value = await ctx.ui.input(title, '', signal ? { signal } : undefined)
      return { content: [{ type: 'text', text: value ?? '(cancelled)' }] }
    }
  })
}
