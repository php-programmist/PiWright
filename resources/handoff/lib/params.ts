/** Чистая логика инструмента `handoff` — валидация параметров до сигнала в main. */

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** Копия правила pi (`getSupportedThinkingLevels`): без reasoning остаётся только «off»;
 *  `null` в `thinkingLevelMap` уровень запрещает, «xhigh»/«max» нужны только с явным маппингом. */
export function supportedThinkingLevels(
  reasoning: boolean,
  levelMap: Record<string, string | null> | undefined
): string[] {
  if (!reasoning) return ['off']
  const map = levelMap ?? {}
  return THINKING_LEVELS.filter((level) => {
    if (!(level in map)) return level !== 'xhigh' && level !== 'max'
    return map[level] !== null
  })
}

export interface HandoffToolParams {
  prompt: string
  model?: string
  thinkingLevel?: string
  project?: string
}

export interface ResolvedHandoff {
  prompt: string
  /** Ключ `provider/id` — из параметра или текущая модель сессии. */
  model: string
  thinkingLevel: string | null
  project: string | null
}

export type ModelLike = {
  provider: string
  id: string
  reasoning: boolean
  thinkingLevelMap?: Record<string, string | null>
}

export type HandoffResolution =
  | { ok: true; value: ResolvedHandoff }
  | { ok: false; error: string }

/** Резолв параметров handoff: модель — из параметра (`provider/id`) или текущая; уровень —
 *  проверяется по уровням выбранной модели; проект/промпт — строки. */
export function resolveHandoffParams(
  params: HandoffToolParams,
  currentModel: ModelLike | null,
  findModel: (provider: string, id: string) => ModelLike | undefined
): HandoffResolution {
  const prompt = params.prompt.trim()
  if (prompt.length === 0) return { ok: false, error: 'handoff: prompt is required' }

  let model: ModelLike
  if (params.model !== undefined && params.model.trim().length > 0) {
    const slash = params.model.indexOf('/')
    if (slash <= 0 || slash === params.model.length - 1) {
      return { ok: false, error: `handoff: invalid model key "${params.model}", expected "provider/id"` }
    }
    const provider = params.model.slice(0, slash)
    const id = params.model.slice(slash + 1)
    const found = findModel(provider, id)
    if (found === undefined) {
      return { ok: false, error: `handoff: unknown model "${params.model}"` }
    }
    model = found
  } else {
    if (currentModel === null) return { ok: false, error: 'handoff: no model specified and the session has no model' }
    model = currentModel
  }

  let thinkingLevel: string | null = null
  if (params.thinkingLevel !== undefined && params.thinkingLevel.trim().length > 0) {
    const level = params.thinkingLevel.trim()
    if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
      return { ok: false, error: `handoff: invalid thinking level "${level}"` }
    }
    const levels = supportedThinkingLevels(model.reasoning, model.thinkingLevelMap)
    if (!levels.includes(level)) {
      return { ok: false, error: `handoff: model "${model.provider}/${model.id}" does not support thinking level "${level}" (supported: ${levels.join(', ')})` }
    }
    thinkingLevel = level
  }

  const project = params.project?.trim()
  return {
    ok: true,
    value: {
      prompt,
      model: `${model.provider}/${model.id}`,
      thinkingLevel,
      project: project !== undefined && project.length > 0 ? project : null
    }
  }
}
