import { Type } from 'typebox'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { resolveHandoffParams, type ModelLike } from './lib/params'

/** Расширение handoff PiWright: инструмент `handoff` — передача задачи в новую сессию
 *  с указанной моделью, уровнем мышления и проектом. Инструмент валидирует параметры и
 *  сигналит main через custom-entry `piwright:handoff` (доходит по RPC как entry_appended);
 *  сессию создаёт main (HandoffService), линидж родителя — `new_session {parentSession}`. */

const THINKING_LEVEL_PARAM = Type.Optional(
  Type.Union(
    ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((level) => Type.Literal(level)),
    { description: 'Thinking level for the new session; omitted — the default for the model.' }
  )
)

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'handoff',
    label: 'Handoff to a new session',
    description:
      'Hand the current task off to a NEW session: PiWright creates a session linked to this one (lineage), applies the given model and thinking level, and sends the prompt there as the first user message. The new session opens in a new tab. Use when the user asks to hand off / transfer the task to another session or model. If the prompt is unclear, ask a clarifying question instead of calling the tool.',
    promptSnippet:
      'handoff: create a new linked session with the given prompt, model (provider/id), thinking level and project',
    promptGuidelines: [
      'When the user asks to hand off the task to a new session: call handoff with a self-contained prompt (context, decisions, files, next step). If the user did not specify what to pass, compose the handoff prompt yourself from the conversation; if the goal is ambiguous, ask a clarifying question first.',
      'model is "provider/id" (e.g. anthropic/claude-sonnet-4-5); omitted — the current session model is used. thinkingLevel/project are optional; project omitted — the current project.'
    ],
    parameters: Type.Object({
      prompt: Type.String({ description: 'Self-contained prompt for the new session.' }),
      model: Type.Optional(Type.String({ description: 'Model key "provider/id" (e.g. anthropic/claude-sonnet-4-5); omitted — current session model.' })),
      thinkingLevel: THINKING_LEVEL_PARAM,
      project: Type.Optional(Type.String({ description: 'Project name (or path) to open the new session in; omitted — the current project.' }))
    }),
    executionMode: 'sequential',
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const current: ModelLike | null =
        ctx.model !== undefined && ctx.model !== null
          ? {
              provider: ctx.model.provider,
              id: ctx.model.id,
              reasoning: ctx.model.reasoning === true,
              thinkingLevelMap: ctx.model.thinkingLevelMap
            }
          : null
      const resolved = resolveHandoffParams(params, current, (provider, id) => {
        const found = ctx.modelRegistry.find(provider, id)
        if (found === undefined) return undefined
        return {
          provider: found.provider,
          id: found.id,
          reasoning: found.reasoning === true,
          thinkingLevelMap: found.thinkingLevelMap
        }
      })
      if (!resolved.ok) {
        return { content: [{ type: 'text' as const, text: resolved.error }], details: { status: 'error' } }
      }
      pi.appendEntry('piwright:handoff', resolved.value)
      const target = resolved.value.project ?? 'the current project'
      return {
        content: [
          {
            type: 'text' as const,
            text: `Handoff accepted: a new session with model ${resolved.value.model} is being created in ${target}; the prompt was sent as its first message.`
          }
        ],
        details: { status: 'accepted', model: resolved.value.model, project: resolved.value.project }
      }
    }
  })
}
