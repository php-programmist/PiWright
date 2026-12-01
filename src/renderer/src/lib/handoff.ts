/** Промпт-композер handoff: текст для агента, который вызовет инструмент `handoff`. */

export interface HandoffSelection {
  instructions: string
  model: string
  thinkingLevel: string | null
  project: string | null
}

function bullet(value: string): string {
  return value.replace(/\r?\n/g, '\n  ')
}

export function handoffPromptText(sel: HandoffSelection): string {
  const instructions = sel.instructions.trim()
  const promptParam =
    instructions.length > 0
      ? bullet(instructions)
      : '<compose it yourself from this conversation: relevant context, decisions, files, next steps; if the goal is ambiguous, ask a clarifying question instead of calling the tool>'
  return [
    'Hand this task off to a new session: call the handoff tool once with these exact parameters (copy the prompt parameter verbatim, do not add anything to it):',
    `- prompt: ${promptParam}`,
    `- model: ${sel.model}`,
    `- thinkingLevel: ${sel.thinkingLevel ?? '<omit>'}`,
    `- project: ${sel.project ?? '<omit>'}`
  ].join('\n')
}
