/** Context breakdown for `get_messages`.
 *  Text is chars/4 (same heuristic as pi compaction). Tool results are chars/3:
 *  code and JSON tokenize denser, and that under-count must not land in the system bucket.
 *  System prompt and tool schemas are the replayed system message (`sections` patched by name,
 *  `toolsAdded`/`toolsRemoved` folded to the current loadout). When that replay is non-empty,
 *  leftover context tokens go to `other`. With no system payload, the residual stays in
 *  `systemAndTools`. */
import type { ContextBreakdownData } from '../../shared/ipc-contracts'
import type { PiJsonObject } from '../../shared/protocol-types'
import { array, long, obj, str } from './event-translator'

function textAndImageChars(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let chars = 0
  for (const block of content) {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
    const b = block as PiJsonObject
    if (typeof b['text'] === 'string') chars += (b['text'] as string).length
    // Картинка считается фиксированно: pi не токенизирует изображения в оценке.
    if (b['type'] === 'image') chars += 1600
  }
  return chars
}

/** chars/4, except tool results (chars/3). */
function estimateMessageTokens(message: PiJsonObject): { tokens: number; toolCallTokens: number } {
  const role = str(message, 'role')
  let chars = 0
  let toolCallChars = 0
  switch (role) {
    case 'assistant': {
      const content = array(message, 'content')
      for (const block of content) {
        if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
        const b = block as PiJsonObject
        if (b['type'] === 'text' && typeof b['text'] === 'string') chars += b['text'].length
        else if (b['type'] === 'thinking' && typeof b['thinking'] === 'string') chars += b['thinking'].length
        else if (b['type'] === 'toolCall') {
          toolCallChars += str(b, 'name')?.length ?? 0
          toolCallChars += JSON.stringify(b['arguments'] ?? {}).length
        }
      }
      break
    }
    case 'bashExecution': {
      const m = message
      chars += (typeof m['command'] === 'string' ? m['command'].length : 0) + (typeof m['output'] === 'string' ? m['output'].length : 0)
      break
    }
    case 'branchSummary':
    case 'compactionSummary': {
      chars += typeof message['summary'] === 'string' ? (message['summary'] as string).length : 0
      break
    }
    default:
      chars = textAndImageChars(message['content'])
  }
  const divisor = role === 'toolResult' ? 3 : 4
  const toolCallTokens = Math.ceil(toolCallChars / 4)
  const tokens = Math.ceil((chars + toolCallChars) / divisor)
  return { tokens, toolCallTokens }
}

function asTool(value: unknown): PiJsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as PiJsonObject) : null
}

/** Pi `getCurrentSystemMessage` + `estimateTokens`: one leading prompt, not the sum of patches. */
function estimateSystemAndTools(messages: readonly unknown[]): number {
  const sections = new Map<string, string>()
  const tools = new Map<string, PiJsonObject>()
  const contentParts: string[] = []
  let imageChars = 0
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const message = raw as PiJsonObject
    if (str(message, 'role') !== 'system') continue
    const content = message['content']
    if (typeof content === 'string') {
      if (content.length > 0) contentParts.push(content)
    } else if (Array.isArray(content)) {
      const texts: string[] = []
      for (const block of content) {
        if (block === null || typeof block !== 'object' || Array.isArray(block)) continue
        const b = block as PiJsonObject
        if (b['type'] === 'image') imageChars += 1600
        else if (b['type'] === 'text' && typeof b['text'] === 'string' && b['text'].length > 0) texts.push(b['text'])
      }
      if (texts.length > 0) contentParts.push(texts.join('\n'))
    }
    const patch = obj(message, 'sections')
    if (patch !== null) {
      for (const [name, value] of Object.entries(patch)) {
        if (value === null) sections.delete(name)
        else if (typeof value === 'string') sections.set(name, value)
      }
    }
    for (const tool of array(message, 'toolsRemoved')) {
      const item = asTool(tool)
      const name = item === null ? null : str(item, 'name')
      if (name !== null) tools.delete(name)
    }
    for (const tool of array(message, 'toolsAdded')) {
      const item = asTool(tool)
      if (item === null) continue
      const name = str(item, 'name') ?? JSON.stringify(item)
      tools.set(name, item)
    }
  }
  let chars = imageChars
  if (contentParts.length > 0) chars += contentParts.join('\n\n').length
  for (const text of sections.values()) chars += text.length
  const toolList = [...tools.values()]
  if (toolList.length > 0) chars += JSON.stringify(toolList).length
  return chars === 0 ? 0 : Math.ceil(chars / 4)
}

const MESSAGE_BUCKETS = ['userMessages', 'assistantText', 'assistantToolCalls', 'toolResults', 'other'] as const

function messageBucketSum(breakdown: ContextBreakdownData): number {
  return MESSAGE_BUCKETS.reduce((sum, key) => sum + breakdown[key], 0)
}

/** Make message buckets sum to `budget`. Positive slack goes to `other`; overshoot scales down. */
function fitMessageBuckets(breakdown: ContextBreakdownData, budget: number): void {
  const sum = messageBucketSum(breakdown)
  if (sum === budget) return
  if (sum < budget) {
    breakdown.other += budget - sum
    return
  }
  if (sum === 0 || budget <= 0) {
    for (const key of MESSAGE_BUCKETS) breakdown[key] = 0
    return
  }
  const parts = MESSAGE_BUCKETS.map((key) => {
    const exact = (breakdown[key] * budget) / sum
    const floor = Math.floor(exact)
    return { key, floor, frac: exact - floor }
  })
  let used = parts.reduce((total, part) => total + part.floor, 0)
  parts.sort((a, b) => b.frac - a.frac || b.floor - a.floor)
  for (const part of parts) {
    if (used >= budget) break
    part.floor += 1
    used += 1
  }
  for (const part of parts) breakdown[part.key] = part.floor
}

/** Разбивка по массиву сообщений из ответа `get_messages`. */
export function estimateContextBreakdown(messages: unknown[]): ContextBreakdownData {
  const breakdown: ContextBreakdownData = {
    contextTokens: null,
    userMessages: 0,
    assistantText: 0,
    assistantToolCalls: 0,
    toolResults: 0,
    other: 0,
    systemAndTools: 0
  }
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const message = raw as PiJsonObject
    const role = str(message, 'role')
    if (role === 'system') continue
    const { tokens, toolCallTokens } = estimateMessageTokens(message)
    switch (role) {
      case 'user':
        breakdown.userMessages += tokens
        break
      case 'assistant':
        breakdown.assistantToolCalls += toolCallTokens
        breakdown.assistantText += tokens - toolCallTokens
        break
      case 'toolResult':
        breakdown.toolResults += tokens
        break
      case 'bashExecution':
      case 'custom':
      case 'branchSummary':
      case 'compactionSummary':
        breakdown.other += tokens
        break
    }
    if (role === 'assistant') {
      const usage = obj(message, 'usage')
      const total = long(usage, 'totalTokens')
      if (total > 0) breakdown.contextTokens = total
    }
  }
  const contextTokens = breakdown.contextTokens
  if (contextTokens === null) return breakdown
  const measuredSystem = estimateSystemAndTools(messages)
  if (measuredSystem > 0) {
    breakdown.systemAndTools = Math.min(measuredSystem, contextTokens)
  } else {
    breakdown.systemAndTools = Math.max(0, contextTokens - messageBucketSum(breakdown))
  }
  fitMessageBuckets(breakdown, contextTokens - breakdown.systemAndTools)
  return breakdown
}
