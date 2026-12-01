/* Фейковый pi (--mode rpc) для смоука паузы петли: ход идёт долго, чтобы смоук успел
 * нажать Stop посреди хода. agent_start уходит сразу при промпте, завершение — через
 * FAKE_PI_FIRST_TURN_MS (первый ход процесса, по умолчанию 6000) или FAKE_PI_TURN_MS
 * (остальные, по умолчанию 400). По команде abort отвечает и завершает текущий ход
 * (agent_end/agent_settled с aborted), не давая отложенному ходу дозреть. */
const readline = require('node:readline')

const STATE = {
  sessionId: 's-fake-1',
  sessionFile: 'C:\\proj\\.pi\\sessions\\fake.jsonl',
  model: { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
  thinkingLevel: 'off',
  autoCompactionEnabled: false,
  sessionName: 'Fake Loop Session'
}

const FIRST_TURN_MS = Number(process.env.FAKE_PI_FIRST_TURN_MS ?? 6000)
const TURN_MS = Number(process.env.FAKE_PI_TURN_MS ?? 400)

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function respond(id, command, data) {
  send({ type: 'response', id, command, success: true, data: data ?? {} })
}

let turnTimer = null
let turnNo = 0

function finishTurn() {
  turnTimer = null
  send({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'stop'
    }
  })
  send({ type: 'agent_end', messages: [], willRetry: false })
  send({ type: 'agent_settled', aborted: false })
}

function abortTurn() {
  if (turnTimer === null) return
  clearTimeout(turnTimer)
  turnTimer = null
  send({ type: 'agent_end', messages: [], willRetry: false })
  send({ type: 'agent_settled', aborted: true })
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
    case 'prompt':
      respond(id, type, { disposition: 'started' })
      if (turnTimer !== null) break
      turnNo += 1
      // Эхо user-сообщения — как у реального pi: без него в ленте итерации петли нет промпта.
      if (typeof frame.message === 'string' && frame.message.length > 0) {
        send({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: frame.message }] } })
      }
      send({ type: 'agent_start' })
      turnTimer = setTimeout(finishTurn, turnNo === 1 ? FIRST_TURN_MS : TURN_MS)
      break
    case 'abort':
      respond(id, type, {})
      abortTurn()
      break
    default:
      respond(id, type, {})
  }
})
