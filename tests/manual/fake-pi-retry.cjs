/* Фейковый pi (--mode rpc) для смоука плашки авто-ретрая: на prompt выдаёт ход с ошибкой
 * модели + auto_retry_start (долгая пауза), на abort_retry — отмену ретрая; повторный
 * промпт «Продолжай/Keep going» — успешный ход. */
const readline = require('node:readline')

const STATE = {
  sessionId: 's-fake-retry',
  sessionFile: 'C:\\proj\\.pi\\sessions\\fake-retry.jsonl',
  model: { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
  thinkingLevel: 'off',
  autoCompactionEnabled: false,
  sessionName: 'Fake Retry Session'
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function respond(id, command, data) {
  send({ type: 'response', id, command, success: true, data: data ?? {} })
}

let retryAttempt = 0

function emitErrorTurn() {
  retryAttempt = 1
  send({ type: 'agent_start' })
  send({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: '' }],
      stopReason: 'error',
      errorMessage: 'Request timed out.: Connect Timeout Error (UND_ERR_CONNECT_TIMEOUT)'
    }
  })
  send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 120000, errorMessage: 'Connect Timeout Error' })
}

function finishCancelledRetry() {
  if (retryAttempt === 0) return
  send({ type: 'auto_retry_end', success: false, attempt: retryAttempt, finalError: 'Retry cancelled' })
  retryAttempt = 0
  send({ type: 'agent_end', messages: [], willRetry: false })
  send({ type: 'agent_settled', aborted: false })
}

function emitSuccessTurn() {
  send({ type: 'agent_start' })
  send({ type: 'message_start', message: { role: 'assistant', content: [] } })
  send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Resumed ok' } })
  send({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Resumed ok' }], stopReason: 'stop' }
  })
  send({ type: 'agent_end', messages: [], willRetry: false })
  send({ type: 'agent_settled', aborted: false })
}

const rl = readline.createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  let frame
  try {
    frame = JSON.parse(line)
  } catch {
    return
  }
  if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return
  const { id, type } = frame
  if (typeof id !== 'string') return
  switch (type) {
    case 'get_state':
      respond(id, type, STATE)
      break
    case 'get_available_models':
      respond(id, type, { models: [] })
      break
    case 'get_commands':
      respond(id, type, { commands: [] })
      break
    case 'get_available_thinking_levels':
      respond(id, type, { levels: ['off'] })
      break
    case 'get_session_stats':
      respond(id, type, { tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 30 } })
      break
    case 'abort_retry':
      respond(id, type, {})
      setTimeout(finishCancelledRetry, 100)
      break
    case 'prompt':
      respond(id, type, { disposition: 'started' })
      setTimeout(() => {
        if (/keep going|продолжай/i.test(typeof frame.message === 'string' ? frame.message : '')) emitSuccessTurn()
        else emitErrorTurn()
      }, 300)
      break
    default:
      respond(id, type, {})
  }
})
