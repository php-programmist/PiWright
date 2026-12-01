/** Промпт-композер handoff: текст для агента, который вызовет инструмент `handoff`.
 *  Текст из модалки — инструкция текущему агенту о том, что передавать; промпт новой
 *  сессии агент составляет сам. */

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
  const what =
    instructions.length > 0
      ? `The user says what to transfer: ${bullet(instructions)}`
      : 'The user gave no instruction: decide yourself what the next session needs.'
  return [
    'Hand this task off to a new session: call the handoff tool once.',
    what,
    'Compose the prompt parameter yourself as a self-contained brief for a session that has not seen this conversation: the relevant context, decisions, files, and what to do next. Rewrite the user instruction into that brief, do not copy it verbatim.',
    'If what to transfer is ambiguous, ask a clarifying question instead of calling the tool.',
    'Call the tool with these exact parameters (copy them verbatim):',
    `- model: ${sel.model}`,
    `- thinkingLevel: ${sel.thinkingLevel ?? '<omit>'}`,
    `- project: ${sel.project ?? '<omit>'}`
  ].join('\n')
}
