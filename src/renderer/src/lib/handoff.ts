/** Промпт-композер handoff: текст для агента, который вызовет инструмент `handoff`. */

export interface HandoffSelection {
  instructions: string
  model: string
  thinkingLevel: string | null
  project: string | null
}

export function handoffPromptText(sel: HandoffSelection): string {
  const lines = [
    'Hand this task off to a new session by calling the handoff tool with these parameters:',
    `- model: ${sel.model}`,
    `- thinkingLevel: ${sel.thinkingLevel ?? '<omit — use the default for the model>'}`,
    `- project: ${sel.project ?? '<omit — use the current project>'}`
  ]
  const instructions = sel.instructions.trim()
  if (instructions.length > 0) {
    lines.push('', 'prompt for the new session (pass it to the tool as-is):', instructions)
  } else {
    lines.push(
      '',
      'prompt: compose it yourself from this conversation so the new session can continue the work without this context (relevant decisions, files, next steps). If the goal is ambiguous, ask a clarifying question instead of calling the tool.'
    )
  }
  return lines.join('\n')
}
