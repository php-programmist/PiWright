import { describe, expect, it, vi } from 'vitest'
import type { ChildProcess } from 'node:child_process'
import { SessionHost } from '../src/main/pi/session-host'
import type { SessionHostListener, SessionHostOptions } from '../src/main/pi/session-host'
import type { PiBackend } from '../src/main/pi/backends/types'
import type { CreateBackendResult } from '../src/main/pi/backends/factory'
import type { PiStatus, Settings } from '../src/shared/ipc-contracts'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { UiEvent } from '../src/shared/agent-events'
import { ScriptedChild } from './helpers/fake-child'
import { DaemonClient, setDaemonClientForTests } from '../src/main/daemon/client'
import type { CodeCheckpoints } from '../src/main/git/code-checkpoints'

const SETTINGS = { ...DEFAULT_SETTINGS }
const PROJECT = { kind: 'native' as const, dir: 'C:\\proj' }

function handshakeData(sessionFile: string): Record<string, unknown> {
  return {
    sessionId: 's-1',
    sessionFile,
    model: { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
    thinkingLevel: 'off',
    autoCompactionEnabled: false
  }
}

function makeHost(
  children: ScriptedChild[],
  settings: Settings = SETTINGS,
  hostOpts: Partial<SessionHostOptions> = {}
): {
  host: SessionHost
  events: UiEvent[]
  statuses: PiStatus[]
  spawnArgs: string[][]
} {
  const events: UiEvent[] = []
  const statuses: PiStatus[] = []
  const spawnArgs: string[][] = []
  const listener: SessionHostListener = {
    onEvent: (e) => events.push(e),
    onStatus: (s) => statuses.push(s),
    onHandoffRequest: () => {}, onBrowserOpenPanel: () => {}
  }
  const backend: PiBackend = {
    displayName: 'fake',
    spawner: async (req) => {
      spawnArgs.push(req.args)
      const child = children.shift()
      if (child === undefined) throw new Error('no more scripted children')
      return child as unknown as ChildProcess
    }
  }
  const created: CreateBackendResult = { backend, error: null }
  const host = new SessionHost(() => settings, listener, PROJECT, {
    createBackend: async () => created,
    installExtensions: async () => [],
    listProviderExtensions: async () => [],
    ...hostOpts
  })
  return { host, events, statuses, spawnArgs }
}

/** Фейковый CodeCheckpoints: capture раздаёт sha по порядку, restore пишет вызовы. */
function fakeCheckpoints(): {
  service: CodeCheckpoints
  captured: string[]
  restored: string[]
  failCapture: boolean
  failRestore: boolean
} {
  const state = {
    captured: [] as string[],
    restored: [] as string[],
    failCapture: false,
    failRestore: false
  }
  const service = {
    capture: async () => {
      if (state.failCapture) return { ok: false, error: 'not a repo', sha: null }
      const sha = `ck${state.captured.length + 1}`
      state.captured.push(sha)
      return { ok: true, error: null, sha }
    },
    restore: async (_project: unknown, sha: string) => {
      if (state.failRestore) return { ok: false, error: 'stash failed' }
      state.restored.push(sha)
      return { ok: true, error: null }
    },
    load: async () => new Map<number, { sha: string; ts: number }>(),
    save: async () => {},
    drop: async () => {}
  }
  return {
    service: service as unknown as CodeCheckpoints,
    captured: state.captured,
    restored: state.restored,
    get failCapture() {
      return state.failCapture
    },
    set failCapture(value: boolean) {
      state.failCapture = value
    },
    get failRestore() {
      return state.failRestore
    },
    set failRestore(value: boolean) {
      state.failRestore = value
    }
  }
}

function scriptedChild(sessionFile: string): ScriptedChild {
  return new ScriptedChild((type) => {
    if (type === 'get_state') return handshakeData(sessionFile)
    if (type === 'get_available_models') return { models: [] }
    if (type === 'get_commands') return { commands: [] }
    if (type === 'get_session_stats') return { tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 30 } }
    if (type === 'get_available_thinking_levels') return { levels: ['off'] }
    if (type === 'prompt') {
      queueMicrotask(() => {
        childEmitAgentTurn()
      })
      return { disposition: 'started' }
    }
    return null
  })
}

let currentChild: ScriptedChild | null = null

function childEmitAgentTurn(): void {
  currentChild?.emitData('{"type":"agent_start"}\n')
  currentChild?.emitData('{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":"pong"}}\n')
  currentChild?.emitData('{"type":"agent_settled","aborted":false}\n')
}

/** Одноразовый pi для generateSessionTitle: отвечает agent_settled без текста — название не генерируется. */
function nullTitleChild(): ScriptedChild {
  const child = new ScriptedChild((type) => {
    if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\title.jsonl')
    if (type === 'prompt') {
      queueMicrotask(() => child.emitData('{"type":"agent_settled","aborted":false}\n'))
      return { disposition: 'started' }
    }
    return null
  })
  return child
}

describe('SessionHost', () => {
  it('starts lazily on first prompt, handshakes and streams', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = child
    const { host, events, statuses } = makeHost([child])
    const result = await host.prompt('ping')
    expect(result.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    expect(statuses.map((s) => s.state)).toContain('ready')
    expect(statuses.some((s) => s.state === 'streaming')).toBe(true)
    host.dispose()
  })

  it('restarts a dead process with --session on the next prompt and replays history', async () => {
    const first = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    const second = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_messages') {
        return {
          messages: [
            { role: 'user', content: [{ type: 'text', text: 'earlier question' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'earlier answer' }] }
          ]
        }
      }
      if (type === 'prompt') {
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = first
    const { host, spawnArgs, statuses, events } = makeHost([first, nullTitleChild(), second], { ...SETTINGS, autoSessionRename: true })
    await host.prompt('one')
    first.closeWith(1)
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'disconnected')).toBe(true)
    })
    currentChild = second
    const result = await host.prompt('two')
    expect(result.ok).toBe(true)
    expect(spawnArgs).toHaveLength(3)
    expect(spawnArgs[0]).toEqual(['--mode', 'rpc'])
    // Первая попытка generateSessionTitle: детей в скрипте нет — спавн падает, промпт уходит без названия.
    expect(spawnArgs[1]).toEqual(['--mode', 'rpc', '--no-session', '--no-extensions', '--no-tools', '--no-mcp'])
    expect(spawnArgs[2]).toEqual(['--mode', 'rpc', '--session', 'C:\\proj\\.pi\\sessions\\a.jsonl'])
    await vi.waitFor(() => {
      // Реплей отдаётся одним пакетом `replay_batch`, а не черёдой мелких событий.
      expect(
        events.some(
          (e) =>
            e.type === 'replay_batch' &&
            e.events.some((ev) => ev.type === 'injected_user_message' && ev.text === 'earlier question')
        )
      ).toBe(true)
    })
    host.dispose()
  })

  it('attach mid-turn: resume starts in streaming state until the turn settles', async () => {
  const child = new ScriptedChild((type) => {
    if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
    if (type === 'get_messages') return { messages: [] }
    if (type === 'get_available_models') return { models: [] }
    if (type === 'get_commands') return { commands: [] }
    if (type === 'get_session_stats') return { tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 30 } }
    if (type === 'get_available_thinking_levels') return { levels: ['off'] }
    return null
  })
  ;(child as unknown as { attachedStreaming: boolean }).attachedStreaming = true
  currentChild = child
  const { host, statuses, events } = makeHost([child], SETTINGS, { sessionFile: 'C:\\proj\\.pi\\sessions\\a.jsonl' })
  await host.ensureStarted()
  expect(statuses[statuses.length - 1].state).toBe('streaming')
  expect(host.inFlight).toBe(true)
  // Renderer не видел agent_start — синтетический turn_start включает streaming-UI («Подсказать», followUp).
  expect(events.some((e) => e.type === 'turn_start' && e.external === true)).toBe(true)

  child.emitData('{"type":"agent_settled","aborted":false}\n')
  await vi.waitFor(() => {
    expect(statuses[statuses.length - 1].state).toBe('ready')
  })
  expect(events.some((e) => e.type === 'turn_end')).toBe(true)
  expect(host.inFlight).toBe(false)
  host.dispose()
})

it('attach mid-turn with a stored dialog: replays dialog_open, dot turns question', async () => {
  const child = new ScriptedChild((type) => {
    if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
    if (type === 'get_messages') return { messages: [] }
    if (type === 'get_available_models') return { models: [] }
    if (type === 'get_commands') return { commands: [] }
    if (type === 'get_session_stats') return { tokens: { input: 100, output: 20, cacheRead: 900, cacheWrite: 30 } }
    if (type === 'get_available_thinking_levels') return { levels: ['off'] }
    return null
  })
  ;(child as unknown as { attachedStreaming: boolean }).attachedStreaming = true
  ;(child as unknown as { attachedDialogs: Record<string, unknown>[] }).attachedDialogs = [
    { type: 'extension_ui_request', id: 'd1', method: 'confirm', title: 'Allow?', message: 'Write files' }
  ]
  currentChild = child
  const { host, statuses, events } = makeHost([child], SETTINGS, { sessionFile: 'C:\\proj\\.pi\\sessions\\a.jsonl' })
  await host.ensureStarted()
  expect(events.some((e) => e.type === 'dialog_open' && e.id === 'd1')).toBe(true)
  const last = statuses[statuses.length - 1]
  expect(last.state).toBe('streaming')
  // confirm старше question в приоритете кружка — жёлтый в обоих случаях.
  expect(last.dot).toBe('confirm')
  // Ответ снимает диалог из реестра — кружок возвращается к идущему ходу.
  host.respondDialog('d1', { kind: 'confirmed', confirmed: true })
  expect(statuses[statuses.length - 1].dot).toBe('busy')
  host.dispose()
})

it('resume from history keeps the persisted session name, not the first prompt', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return { ...handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl'), sessionName: 'Agent-given name' }
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_messages') {
        return { messages: [{ role: 'user', content: [{ type: 'text', text: 'the entire first prompt of a very long session' }] }] }
      }
      return null
    })
    const { host, statuses } = makeHost([child], SETTINGS, { sessionFile: 'C:\\proj\\.pi\\sessions\\a.jsonl' })
    await host.ensureStarted()
    const last = statuses[statuses.length - 1]
    expect(last?.title).toBe('Agent-given name')
    host.dispose()
  })

  it('reports backend resolution failure as an error status', async () => {
    const events: UiEvent[] = []
    const statuses: PiStatus[] = []
    const host = new SessionHost(
      () => SETTINGS,
      { onEvent: (e) => events.push(e), onStatus: (s) => statuses.push(s), onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} },
      PROJECT,
      { createBackend: async () => ({ backend: null, error: 'no pi found' }) }
    )
    const result = await host.prompt('ping')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('no pi found')
    expect(statuses[statuses.length - 1].state).toBe('error')
    host.dispose()
  })

  it('rejects an empty project dir before spawning', async () => {
    const statuses: PiStatus[] = []
    const host = new SessionHost(
      () => ({ ...SETTINGS }),
      { onEvent: () => {}, onStatus: (s) => statuses.push(s), onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} },
      { kind: 'native', dir: ' ' },
      { createBackend: async () => {
        throw new Error('backend factory must not be called')
      } }
    )
    const result = await host.prompt('ping')
    expect(result.ok).toBe(false)
    expect(result.error).toContain('Project directory')
    host.dispose()
  })

  it('extension_ui_request dialogs open, first answer wins, fire-and-forget methods do not open dialogs', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"extension_ui_request","id":"u1","method":"confirm","title":"Run?","message":"rm -rf"}\n' +
              '{"type":"extension_ui_request","id":"u2","method":"notify","message":"hi"}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'dialog_open')).toBe(true)
    })
    expect(events.some((e) => e.type === 'dialog_open' && e.dialog.kind === 'confirm')).toBe(true)
    expect(events.some((e) => e.type === 'dialog_open' && e.dialog.kind === 'input')).toBe(false)
    expect(events.some((e) => e.type === 'notify' && e.message === 'hi' && e.isError === false)).toBe(true)
    expect(host.getPendingDialogs()).toHaveLength(1)

    const first = host.respondDialog('u1', { kind: 'confirmed', confirmed: true })
    expect(first.ok).toBe(true)
    const second = host.respondDialog('u1', { kind: 'confirmed', confirmed: false })
    expect(second.ok).toBe(false)
    expect(host.getPendingDialogs()).toHaveLength(0)
    const sent = child.sent.filter((c) => c['type'] === 'extension_ui_response')
    expect(sent).toEqual([{ type: 'extension_ui_response', id: 'u1', confirmed: true }])
    expect(events.some((e) => e.type === 'dialog_answered' && e.id === 'u1' && e.by === 'pc')).toBe(true)
    host.dispose()
  })

  it('phone answer via respondRemoteUi clears the pending dialog and emits dialog_answered', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData('{"type":"extension_ui_request","id":"u1","method":"confirm","title":"Run?"}\n')
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'dialog_open')).toBe(true)
    })

    host.respondRemoteUi('u1', { confirmed: true })
    expect(host.getPendingDialogs()).toHaveLength(0)
    expect(events.some((e) => e.type === 'dialog_answered' && e.id === 'u1' && e.by === 'phone')).toBe(true)
    expect(child.sent.filter((c) => c['type'] === 'extension_ui_response')).toEqual([
      { type: 'extension_ui_response', id: 'u1', confirmed: true }
    ])
    host.dispose()
  })

  it('ask_question input request opens an ask dialog and the answer is a JSON value', async () => {
    const questions = [
      {
        header: 'Auth',
        question: 'Which auth?',
        options: [
          { label: 'A', description: 'first' },
          { label: 'B', description: 'second' }
        ]
      }
    ]
    const title = 'pi-wrapper:ask:' + Buffer.from(JSON.stringify({ questions }), 'utf8').toString('base64')
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(`{"type":"extension_ui_request","id":"u9","method":"input","title":${JSON.stringify(title)}}\n`)
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'dialog_open' && e.dialog.kind === 'ask')).toBe(true)
    })
    const answer = host.respondDialog('u9', { kind: 'value', value: '{"answers":[],"cancelled":false}' })
    expect(answer.ok).toBe(true)
    const sent = child.sent.filter((c) => c['type'] === 'extension_ui_response')
    expect(sent).toEqual([{ type: 'extension_ui_response', id: 'u9', value: '{"answers":[],"cancelled":false}' }])
    host.dispose()
  })

  it('ask extension path from the installer goes into pi args as -e', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = child
    const events: UiEvent[] = []
    const statuses: PiStatus[] = []
    const spawnArgs: string[][] = []
    let spawns = 0
    const backend: PiBackend = {
      displayName: 'fake',
      spawner: async (req) => {
        spawnArgs.push(req.args)
        if (spawns++ > 0) throw new Error('unexpected second spawn')
        return child as unknown as ChildProcess
      }
    }
    const host = new SessionHost(() => SETTINGS, { onEvent: (e) => events.push(e), onStatus: (s) => statuses.push(s), onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} }, PROJECT, {
      createBackend: async () => ({ backend, error: null }),
      installExtensions: async () => ['C:\\ext\\ask-question', 'C:\\ext\\session-tools']
    })
    await host.prompt('ping')
    expect(spawnArgs[0]).toEqual([
      '--mode',
      'rpc',
      '-e',
      'C:\\ext\\ask-question',
      '-e',
      'C:\\ext\\session-tools'
    ])
    host.dispose()
  })

  it('answers a gitlab tool request without opening a dialog', async () => {
    const title = 'piwright:gitlab:' + Buffer.from('not-json', 'utf8').toString('base64')
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(`{"type":"extension_ui_request","id":"g1","method":"input","title":${JSON.stringify(title)}}\n`)
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(child.sent.some((c) => c['type'] === 'extension_ui_response')).toBe(true)
    })
    expect(events.some((e) => e.type === 'dialog_open')).toBe(false)
    expect(child.sent.find((c) => c['type'] === 'extension_ui_response')).toMatchObject({
      id: 'g1',
      value: '{"ok":false,"error":"Invalid request."}'
    })
    host.dispose()
  })

  it('answers a telegram notify request without opening a dialog', async () => {
    const title = 'piwright:telegram:' + Buffer.from(JSON.stringify({ text: 'done' }), 'utf8').toString('base64')
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(`{"type":"extension_ui_request","id":"t1","method":"input","title":${JSON.stringify(title)}}\n`)
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const calls: [string, string, string][] = []
    const { host, events } = makeHost([child], SETTINGS, {
      initialSessionName: 'Fix auth',
      queueAgentTelegram: (project, sessionTitle, text) => {
        calls.push([project, sessionTitle, text])
        return null
      }
    })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(child.sent.some((c) => c['type'] === 'extension_ui_response')).toBe(true)
    })
    expect(events.some((e) => e.type === 'dialog_open')).toBe(false)
    expect(child.sent.find((c) => c['type'] === 'extension_ui_response')).toMatchObject({ id: 't1', value: 'queued' })
    expect(calls).toEqual([['proj', 'Fix auth', 'done']])
    host.dispose()
  })

  it('seedTitle shows as the first status title without starting pi', () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS, { seedTitle: 'Cached name' })
    expect(statuses[0].title).toBe('Cached name')
    expect(host.lastStatus()?.title).toBe('Cached name')
    host.dispose()
  })

  it('seedTitle is display-only: no set_session_name, file sessionName wins after handshake', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') {
        return { ...handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl'), sessionName: 'File name' }
      }
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    currentChild = child
    const { host } = makeHost([child], SETTINGS, {
      sessionFile: 'C:\\proj\\.pi\\sessions\\parent.jsonl',
      seedTitle: 'Cached name'
    })
    expect(host.lastStatus()?.title).toBe('Cached name')
    await host.ensureStarted()
    expect(child.sent.some((c) => c['type'] === 'set_session_name')).toBe(false)
    expect(host.displayTitle).toBe('File name')
    host.dispose()
  })

  it('telegram notify callback error becomes the tool value without a dialog', async () => {
    const title = 'piwright:telegram:' + Buffer.from(JSON.stringify({ text: 'done' }), 'utf8').toString('base64')
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(`{"type":"extension_ui_request","id":"t2","method":"input","title":${JSON.stringify(title)}}\n`)
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child], SETTINGS, {
      queueAgentTelegram: () => 'chat_id is empty'
    })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(child.sent.some((c) => c['type'] === 'extension_ui_response')).toBe(true)
    })
    expect(events.some((e) => e.type === 'dialog_open')).toBe(false)
    expect(child.sent.find((c) => c['type'] === 'extension_ui_response')).toMatchObject({ id: 't2', value: 'chat_id is empty' })
    host.dispose()
  })

  it('passes the gitlab merge env only into a new pi process', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = child
    const envs: (Record<string, string> | null | undefined)[] = []
    const backend: PiBackend = {
      displayName: 'fake',
      spawner: async (req) => {
        envs.push(req.env)
        return child as unknown as ChildProcess
      }
    }
    const host = new SessionHost(
      () => ({ ...SETTINGS, gitlabEnabled: true, gitlabAgentMerge: true }),
      { onEvent: () => {}, onStatus: () => {}, onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} },
      PROJECT,
      {
        createBackend: async () => ({ backend, error: null }),
        installExtensions: async () => []
      }
    )
    await host.prompt('ping')
    expect(envs[0]?.['PIWRIGHT_GITLAB_AGENT_MERGE']).toBe('1')
    host.dispose()
  })

  it('WSL bundled extension UNC paths are converted to POSIX for pi args', async () => {
    const child = scriptedChild('/home/u/proj/.pi/sessions/a.jsonl')
    currentChild = child
    const spawnArgs: string[][] = []
    let spawns = 0
    const backend: PiBackend = {
      displayName: 'fake',
      spawner: async (req) => {
        spawnArgs.push(req.args)
        if (spawns++ > 0) throw new Error('unexpected second spawn')
        return child as unknown as ChildProcess
      }
    }
    const host = new SessionHost(
      () => SETTINGS,
      { onEvent: () => {}, onStatus: () => {}, onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} },
      { kind: 'wsl', dir: '\\\\wsl.localhost\\Ubuntu\\home\\u\\proj' },
      {
        createBackend: async () => ({ backend, error: null }),
        installExtensions: async () => [
          '\\\\wsl.localhost\\Ubuntu\\home\\u\\.pi\\agent\\piwright\\ask-question',
          '\\\\wsl.localhost\\Ubuntu\\home\\u\\.pi\\agent\\piwright\\session-tools'
        ]
      }
    )
    await host.prompt('ping')
    expect(spawnArgs[0]).toEqual([
      '--mode',
      'rpc',
      '-e',
      '/home/u/.pi/agent/piwright/ask-question',
      '-e',
      '/home/u/.pi/agent/piwright/session-tools'
    ])
    host.dispose()
  })

  it('setWidget and setStatus extension requests become widget and status events', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"extension_ui_request","id":"w1","method":"setWidget","widgetKey":"pi-agent-desktop:todo","widgetLines":["{\\"subject\\":\\"a\\",\\"status\\":\\"pending\\"}"]}\n' +
              '{"type":"extension_ui_request","id":"s1","method":"setStatus","statusKey":"lsp","statusText":"\\u001b[2mLSP: idle\\u001b[22;39m"}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'widget')).toBe(true)
    })
    expect(events.some((e) => e.type === 'widget' && e.key === 'pi-agent-desktop:todo' && e.lines?.length === 1)).toBe(true)
    expect(events.some((e) => e.type === 'extension_status' && e.key === 'lsp' && e.text === 'LSP: idle')).toBe(true)
    host.dispose()
  })

  it('session stats arrive after the handshake and refresh after each turn', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('ping')
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'session_stats').length).toBeGreaterThanOrEqual(2)
    })
    const stats = events.filter((e): e is Extract<UiEvent, { type: 'session_stats' }> => e.type === 'session_stats')
    expect(stats[0].tokens).toEqual({ input: 100, output: 20, cacheRead: 900, cacheWrite: 30 })
    expect(child.sent.some((c) => c['type'] === 'get_session_stats')).toBe(true)
    host.dispose()
  })

  it('prompt with image names sends base64 image blocks only for image-capable models', async () => {
    const { promises: fs } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const dir = join(tmpdir(), `piwright-sh-${Date.now()}`)
    await fs.mkdir(join(dir, '.pi', 'attachments'), { recursive: true })
    await fs.writeFile(join(dir, '.pi', 'attachments', 'pic.png'), Buffer.from([1, 2, 3]))
    const makeTmpHost = (modelInput: string[]): { host: SessionHost; child: ScriptedChild } => {
      const spawns: string[][] = []
      const c = new ScriptedChild((type) => {
        if (type === 'get_state') {
          return {
            ...handshakeData('x'),
            model: { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: modelInput }
          }
        }
        if (type === 'get_available_models') return { models: [] }
        if (type === 'get_commands') return { commands: [] }
        if (type === 'get_available_thinking_levels') return { levels: ['off'] }
        return null
      })
      currentChild = c
      const h = new SessionHost(() => SETTINGS, { onEvent: () => {}, onStatus: () => {}, onHandoffRequest: () => {}, onBrowserOpenPanel: () => {} }, { kind: 'native', dir }, {
        createBackend: async () => ({
          backend: {
            displayName: 'fake',
            spawner: async (req) => {
              spawns.push(req.args)
              if (spawns.length > 1) throw new Error('unexpected second spawn')
              return c as unknown as ChildProcess
            }
          },
          error: null
        }),
        installExtensions: async () => []
      })
      return { host: h, child: c }
    }
    const { host, child } = makeTmpHost(['text', 'image'])
    await host.prompt('look', ['pic.png', 'note.txt'])
    const frame = child.sent.find((c) => c['type'] === 'prompt')
    expect(frame).toMatchObject({
      message: 'look',
      images: [{ type: 'image', data: Buffer.from([1, 2, 3]).toString('base64'), mimeType: 'image/png' }]
    })
    host.dispose()

    const second = makeTmpHost(['text'])
    await second.host.prompt('look', ['pic.png'])
    const frame2 = second.child.sent.find((c) => c['type'] === 'prompt')
    expect(frame2).toMatchObject({ message: 'look' })
    expect(frame2).not.toHaveProperty('images')
    second.host.dispose()
  })

  it('turn with a running subagent goes to waiting and resolves turn_end only after it completes', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"tool_execution_start","toolCallId":"t1","toolName":"Agent","args":{},"parentToolCallId":null}\n' +
              '{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"started","id":"sa-1"}}}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events, statuses } = makeHost([child], SETTINGS, { subagentGraceMs: 20 })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses[statuses.length - 1]?.state).toBe('waiting')
    })
    expect(statuses[statuses.length - 1]?.dot).toBe('waiting')
    expect(events.some((e) => e.type === 'turn_end')).toBe(false)
    child.emitData('{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"completed","id":"sa-1"}}}\n')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    expect(statuses[statuses.length - 1]?.state).toBe('ready')
    expect(statuses[statuses.length - 1]?.dot).toBe('idle')
    host.dispose()
  })

  it('browser_open_panel entry emits a UiEvent only when browserAgentPanel is on', async () => {
    const makeChild = (): ScriptedChild => {
      const child = new ScriptedChild((type) => {
        if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
        if (type === 'get_available_models') return { models: [] }
        if (type === 'get_commands') return { commands: [] }
        if (type === 'get_available_thinking_levels') return { levels: ['off'] }
        if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
        if (type === 'prompt') {
          queueMicrotask(() => {
            child?.emitData(
              '{"type":"agent_start"}\n' +
                '{"type":"entry_appended","entry":{"customType":"piwright:browser-open","data":{}}}\n' +
                '{"type":"agent_end"}\n'
            )
          })
          return { disposition: 'started' }
        }
        return null
      })
      return child
    }
    const on = makeHost([makeChild()], { ...SETTINGS, browserAgentPanel: true })
    await on.host.prompt('go')
    await vi.waitFor(() => {
      expect(on.events.some((e) => e.type === 'browser_open_panel')).toBe(true)
    })
    on.host.dispose()

    const off = makeHost([makeChild()], SETTINGS)
    await off.host.prompt('go')
    await vi.waitFor(() => {
      expect(off.events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    expect(off.events.some((e) => e.type === 'browser_open_panel')).toBe(false)
    off.host.dispose()
  })

  it('late agent_settled after deferred turn_end resolution emits no duplicate turn_end', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"tool_execution_start","toolCallId":"t1","toolName":"Agent","args":{},"parentToolCallId":null}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events, statuses } = makeHost([child], SETTINGS, { subagentGraceMs: 20 })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    // Запоздалый agent_end/agent_settled после разрешения — без нового agent_start.
    child.emitData('{"type":"agent_end"}\n{"type":"agent_settled","aborted":false}\n')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(1)
    expect(statuses[statuses.length - 1]?.state).toBe('ready')
    host.dispose()
  })

  it('errored turn ends with error status and red dot instead of ready', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"Request timed out.: Connect Timeout Error"}}\n' +
              '{"type":"agent_end"}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events, statuses } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    // turn_error ровно один (дубль с agent_settled погашен), turn_end несёт error.
    const errors = events.filter((e) => e.type === 'turn_error')
    expect(errors).toHaveLength(1)
    expect((errors[0] as { message: string }).message).toBe('Request timed out.: Connect Timeout Error')
    const end = events.find((e) => e.type === 'turn_end') as { error?: string }
    expect(end.error).toBe('Request timed out.: Connect Timeout Error')
    expect(statuses[statuses.length - 1]?.state).toBe('error')
    expect(statuses[statuses.length - 1]?.dot).toBe('error')
    host.dispose()
  })

  it('errored turn with subagents emits turn_error once and resolves to error status', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"tool_execution_start","toolCallId":"t1","toolName":"Agent","args":{},"parentToolCallId":null}\n' +
              '{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"started","id":"sa-1"}}}\n' +
              '{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"boom"}}\n' +
              '{"type":"agent_end"}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events, statuses } = makeHost([child], SETTINGS, { subagentGraceMs: 20 })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_error')).toBe(true)
    })
    // Ошибка зафиксирована на agent_settled, до отложенного turn_end.
    expect(events.some((e) => e.type === 'turn_end')).toBe(false)
    expect(statuses[statuses.length - 1]?.state).toBe('error')
    child.emitData('{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"completed","id":"sa-1"}}}\n')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    expect(events.filter((e) => e.type === 'turn_error')).toHaveLength(1)
    const end = events.find((e) => e.type === 'turn_end') as { error?: string }
    expect(end.error).toBe('boom')
    expect(statuses[statuses.length - 1]?.state).toBe('error')
    expect(statuses[statuses.length - 1]?.dot).toBe('error')
    host.dispose()
  })

  it('markCheckTurn tags the next turn_end with check:true', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData('{"type":"agent_start"}\n{"type":"agent_end"}\n')
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    host.markCheckTurn()
    await host.prompt('check exit condition')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end' && (e as { check?: boolean }).check === true)).toBe(true)
    })
    // Флаг одноразовый: следующий обычный ход — обычный turn_end.
    await host.prompt('normal turn')
    await vi.waitFor(() => {
      expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(2)
    })
    const last = events.filter((e) => e.type === 'turn_end')[1] as { check?: boolean }
    expect(last.check).toBeUndefined()
    host.dispose()
  })

  it('turn with the Agent tool but no subagent activity waits the grace window, then resolves', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"tool_execution_start","toolCallId":"t1","toolName":"Agent","args":{},"parentToolCallId":null}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events, statuses } = makeHost([child], SETTINGS, { subagentGraceMs: 20 })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses[statuses.length - 1]?.state).toBe('waiting')
    })
    expect(events.some((e) => e.type === 'turn_end')).toBe(false)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    expect(statuses[statuses.length - 1]?.state).toBe('ready')
    host.dispose()
  })

  it('subagent completion waits for the nudge turn — single turn_end with notification', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"tool_execution_start","toolCallId":"t1","toolName":"Agent","args":{},"parentToolCallId":null}\n' +
              '{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"started","id":"sa-1"}}}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events, statuses } = makeHost([child], SETTINGS, { subagentGraceMs: 30 })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses[statuses.length - 1]?.state).toBe('waiting')
    })
    // Субагент завершился — pi-subagents сразу шлёт nudge (внешний ход-резюме)
    child.emitData('{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"completed","id":"sa-1"}}}\n')
    await new Promise((resolve) => setTimeout(resolve, 10))
    child.emitData('{"type":"agent_start"}\n')
    child.emitData('{"type":"agent_settled","aborted":false}\n')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(1)
    expect(statuses[statuses.length - 1]?.state).toBe('ready')
    host.dispose()
  })

  it('duplicate agent_end/agent_settled emits a single turn_end', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child?.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"agent_end"}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn_end')).toBe(true)
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(events.filter((e) => e.type === 'turn_end')).toHaveLength(1)
    host.dispose()
  })

  it('abort clears the queue then aborts', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'clear_queue') return { steering: ['stop that'], followUp: [] }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    const result = await host.abort()
    expect(result.ok).toBe(true)
    expect(result.error).toBeNull()
    expect(result.cleared).toEqual({ steering: ['stop that'], followUp: [] })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'queue_update' && e.steering.length === 0 && e.followUp.length === 0)).toBe(true)
    })
    const types = child.sent.map((c) => c['type'])
    expect(types.indexOf('clear_queue')).toBeGreaterThanOrEqual(0)
    expect(types.indexOf('abort')).toBeGreaterThan(types.indexOf('clear_queue'))
    host.dispose()
  })

  it('auto retry events forward to renderer; abortRetry sends abort_retry', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    currentChild = child
    const { host, events } = makeHost([child])
    await host.prompt('go')
    child.emitData('{"type":"auto_retry_start","attempt":1,"maxAttempts":3,"delayMs":10000,"errorMessage":"Connect Timeout Error"}\n')
    child.emitData('{"type":"auto_retry_end","success":true,"attempt":1}\n')
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'retry_start' && e.retry.delayMs === 10000 && e.retry.attempt === 1)).toBe(true)
      expect(events.some((e) => e.type === 'retry_end' && e.end.success && e.end.attempt === 1)).toBe(true)
    })
    const result = await host.abortRetry()
    expect(result.ok).toBe(true)
    expect(result.error).toBeNull()
    expect(child.sent.some((c) => c['type'] === 'abort_retry')).toBe(true)
    host.dispose()
  })

  it('seed catalog is visible before start; setModel before start applies right after handshake', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') {
        return { models: [{ provider: 'p', id: 'm2', name: 'm2', contextWindow: 1000, reasoning: true, input: ['text'] }] }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off', 'low'] }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS, {
      seedModels: [{ provider: 'p', id: 'm', name: 'm', contextWindow: 1000, imageInput: false, thinkingLevels: ['off', 'low'] }],
      seedThinkingLevels: ['off', 'low']
    })
    const idle = host.lastStatus()
    expect(idle?.state).toBe('idle')
    expect(idle?.models.length).toBe(1)
    expect(idle?.thinkingLevels).toEqual(['off', 'low'])
    const picked = await host.setModel('p/m2')
    expect(picked.ok).toBe(true)
    expect(statuses[statuses.length - 1]?.model).toBe('p/m2')
    await host.prompt('go')
    expect(child.sent.some((c) => c['type'] === 'set_model' && c['provider'] === 'p' && c['modelId'] === 'm2')).toBe(true)
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready' && s.model === 'p/m2')).toBe(true)
    })
    host.dispose()
  })

  it('setModel and setThinkingLevel send protocol commands and refresh thinking state', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') {
        return { ...handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl'), thinkingLevel: 'low' }
      }
      if (type === 'get_available_models') {
        return { models: [{ provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] }] }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off', 'low'] }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('go')
    const modelResult = await host.setModel('p/m')
    expect(modelResult.ok).toBe(true)
    const setModel = child.sent.find((c) => c['type'] === 'set_model')
    expect(setModel).toMatchObject({ provider: 'p', modelId: 'm' })
    const thinkingResult = await host.setThinkingLevel('low')
    expect(thinkingResult.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'set_thinking_level' && c['level'] === 'low')).toBe(true)
    expect(statuses.some((s) => s.thinkingLevel === 'low')).toBe(true)
    host.dispose()
  })

  it('probes xai usage only for that extension provider, once per visit, and never when the command is absent', async () => {
    const models = [
      { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
      { provider: 'xai', id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 1000, reasoning: true, input: ['text'] },
      { provider: 'xai-auth', id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 1000, reasoning: true, input: ['text'] }
    ]
    const usagePrompts = (child: ScriptedChild): unknown[] =>
      child.sent.filter((c) => c['type'] === 'prompt' && c['message'] === '/xai-usage status on')
    const withCommand = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models }
      if (type === 'get_commands') return { commands: [{ name: 'xai-usage', source: 'extension' }] }
      if (type === 'get_available_thinking_levels') return { levels: ['off', 'low'] }
      return null
    })
    currentChild = withCommand
    const armed = makeHost([withCommand])
    await armed.host.prompt('go')
    expect(usagePrompts(withCommand)).toHaveLength(0)
    expect((await armed.host.setModel('xai/grok-4.7')).ok).toBe(true)
    expect(usagePrompts(withCommand)).toHaveLength(1)
    expect((await armed.host.setModel('xai/grok-4.7')).ok).toBe(true)
    expect(usagePrompts(withCommand)).toHaveLength(1)
    expect((await armed.host.setModel('p/m')).ok).toBe(true)
    expect(usagePrompts(withCommand)).toHaveLength(1)
    expect((await armed.host.setModel('xai-auth/grok-4.7')).ok).toBe(true)
    expect(usagePrompts(withCommand)).toHaveLength(2)
    armed.host.dispose()

    const withoutCommand = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\b.jsonl')
      if (type === 'get_available_models') return { models }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    currentChild = withoutCommand
    const quiet = makeHost([withoutCommand])
    await quiet.host.prompt('go')
    expect((await quiet.host.setModel('xai/grok-4.7')).ok).toBe(true)
    expect(usagePrompts(withoutCommand)).toHaveLength(0)
    expect(withoutCommand.sent.some((c) => c['type'] === 'prompt' && String(c['message']).startsWith('/'))).toBe(false)
    quiet.host.dispose()

    const alreadyXai = new ScriptedChild((type) => {
      if (type === 'get_state') {
        return {
          ...handshakeData('C:\\proj\\.pi\\sessions\\c.jsonl'),
          model: { provider: 'xai', id: 'grok-4.7', name: 'Grok 4.7', contextWindow: 1000, reasoning: true, input: ['text'] }
        }
      }
      if (type === 'get_available_models') return { models }
      if (type === 'get_commands') return { commands: [{ name: 'xai-usage', source: 'extension' }] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    currentChild = alreadyXai
    const opened = makeHost([alreadyXai])
    await opened.host.prompt('go')
    expect(usagePrompts(alreadyXai)).toHaveLength(1)
    opened.host.dispose()
  })

  it('setThinkingLevel before start updates desired level and pushes status without spawning pi', async () => {
    const child = new ScriptedChild(() => null)
    currentChild = child
    const { host, statuses, spawnArgs } = makeHost([child], SETTINGS, {
      seedModels: [{ provider: 'p', id: 'm', name: 'm', contextWindow: 1000, imageInput: false, thinkingLevels: ['off', 'low'] }],
      seedThinkingLevels: ['off', 'low']
    })
    const result = await host.setThinkingLevel('low')
    expect(result.ok).toBe(true)
    expect(spawnArgs.length).toBe(0)
    expect(statuses[statuses.length - 1]?.thinkingLevel).toBe('low')
    host.dispose()
  })

  it('initialModel/initialThinkingLevel apply after handshake; unknown model is skipped', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\proj\.pi\sessions\a.jsonl')
      if (type === 'get_available_models') {
        return {
          models: [
            { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
            { provider: 'p', id: 'm2', name: 'm2', contextWindow: 1000, reasoning: true, input: ['text'] }
          ]
        }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off', 'low'] }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS, {
      initialModel: 'p/m2',
      initialThinkingLevel: 'low'
    })
    expect(host.lastStatus()?.model).toBe('p/m2')
    expect(host.lastStatus()?.thinkingLevel).toBe('low')
    await host.prompt('go')
    expect(child.sent.some((c) => c['type'] === 'set_model' && c['provider'] === 'p' && c['modelId'] === 'm2')).toBe(true)
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready' && s.model === 'p/m2')).toBe(true)
    })
    host.dispose()

    const unknown = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\proj\.pi\sessions\b.jsonl')
      if (type === 'get_available_models') {
        return { models: [{ provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] }] }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    currentChild = unknown
    const second = makeHost([unknown], SETTINGS, { initialModel: 'x/y' })
    await second.host.prompt('go')
    expect(unknown.sent.some((c) => c['type'] === 'set_model')).toBe(false)
    second.host.dispose()
  })

  it('desired thinking level is re-applied after model switch when default model lacks it', async () => {
    let switched = false
    let level = 'off'
    const child = new ScriptedChild((type, fields) => {
      if (type === 'get_state') return { ...handshakeData('C:\proj\.pi\sessions\c.jsonl'), thinkingLevel: level }
      if (type === 'get_available_models') {
        return {
          models: [
            { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
            { provider: 'p', id: 'm2', name: 'm2', contextWindow: 1000, reasoning: true, input: ['text'] }
          ]
        }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: switched ? ['off', 'low', 'max'] : ['off', 'low'] }
      if (type === 'set_model') {
        switched = true
        return null
      }
      if (type === 'set_thinking_level') {
        level = String(fields['level'])
        return null
      }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS, {
      initialModel: 'p/m2',
      initialThinkingLevel: 'max'
    })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready' && s.model === 'p/m2' && s.thinkingLevel === 'max')).toBe(true)
    })
    const levelSets = child.sent.filter((c) => c['type'] === 'set_thinking_level')
    expect(levelSets.length).toBe(1)
    expect(levelSets[0]?.['level']).toBe('max')
    host.dispose()
  })

  it('setModel restores the thinking level remembered for the new model', async () => {
    let switched = false
    let level = 'off'
    const child = new ScriptedChild((type, fields) => {
      if (type === 'get_state') return { ...handshakeData('C:\\proj\\.pi\\sessions\\d.jsonl'), thinkingLevel: level }
      if (type === 'get_available_models') {
        return {
          models: [
            { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
            { provider: 'p', id: 'm2', name: 'm2', contextWindow: 1000, reasoning: true, input: ['text'] }
          ]
        }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: switched ? ['off', 'low', 'high'] : ['off', 'low'] }
      if (type === 'set_model') {
        switched = true
        return null
      }
      if (type === 'set_thinking_level') {
        level = String(fields['level'])
        return null
      }
      return null
    })
    currentChild = child
    const settings = { ...SETTINGS, thinkingLevelByModel: { 'p/m2': 'high' } }
    const { host, statuses } = makeHost([child], settings)
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready')).toBe(true)
    })
    const result = await host.setModel('p/m2')
    expect(result.ok).toBe(true)
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.model === 'p/m2' && s.thinkingLevel === 'high')).toBe(true)
    })
    expect(child.sent.some((c) => c['type'] === 'set_thinking_level' && c['level'] === 'high')).toBe(true)
    host.dispose()
  })

  it('setModel keeps the clamped level when nothing is remembered for the new model', async () => {
    let switched = false
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\e.jsonl')
      if (type === 'get_available_models') {
        return {
          models: [
            { provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] },
            { provider: 'p', id: 'm2', name: 'm2', contextWindow: 1000, reasoning: true, input: ['text'] }
          ]
        }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: switched ? ['off', 'low', 'high'] : ['off', 'low'] }
      if (type === 'set_model') {
        switched = true
        return null
      }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS)
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready')).toBe(true)
    })
    const result = await host.setModel('p/m2')
    expect(result.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'set_thinking_level')).toBe(false)
    host.dispose()
  })

  it('setThinkingLevel reports the chosen level for the current model', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\f.jsonl')
      if (type === 'get_available_models') {
        return { models: [{ provider: 'p', id: 'm', name: 'm', contextWindow: 1000, reasoning: true, input: ['text'] }] }
      }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off', 'low'] }
      return null
    })
    currentChild = child
    const chosen: Array<[string, string]> = []
    const { host, statuses } = makeHost([child], SETTINGS, {
      onThinkingLevelChosen: (modelKey, level) => chosen.push([modelKey, level])
    })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'ready')).toBe(true)
    })
    const result = await host.setThinkingLevel('low')
    expect(result.ok).toBe(true)
    expect(chosen).toContainEqual(['p/m', 'low'])
    host.dispose()
  })

  it('prompt with behavior sends steer/follow_up during the turn and prompt when idle', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          currentChild?.emitData('{"type":"agent_start"}\n')
        })
        return { disposition: 'started' }
      }
      if (type === 'steer' || type === 'follow_up') return { disposition: 'queued' }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'streaming')).toBe(true)
    })
    const steerResult = await host.prompt('fix course', [], 'steer')
    expect(steerResult.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'fix course')).toBe(true)
    const followResult = await host.prompt('after that', [], 'followUp')
    expect(followResult.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'follow_up' && c['message'] === 'after that')).toBe(true)
    child.emitData('{"type":"agent_settled","aborted":false}\n')
    await vi.waitFor(() => {
      expect(statuses[statuses.length - 1].state === 'ready' || statuses[statuses.length - 1].state === 'idle').toBe(true)
    })
    await host.prompt('next', [], 'steer')
    const promptFrames = child.sent.filter((c) => c['type'] === 'prompt')
    expect(promptFrames.some((c) => c['message'] === 'next')).toBe(true)
    host.dispose()
  })

  it('queueClear returns the queued texts', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'clear_queue') return { steering: ['one'], followUp: ['two'] }
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    await host.prompt('go')
    const result = await host.queueClear()
    expect(result.ok).toBe(true)
    expect(result.cleared).toEqual({ steering: ['one'], followUp: ['two'] })
    expect(child.sent.some((c) => c['type'] === 'clear_queue')).toBe(true)
    host.dispose()
  })

  it('queueRemove re-queues the rest while streaming and drops the picked item', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          currentChild?.emitData('{"type":"agent_start"}\n')
        })
        return { disposition: 'started' }
      }
      if (type === 'clear_queue') return { steering: ['a', 'b'], followUp: ['c'] }
      if (type === 'steer' || type === 'follow_up') return { disposition: 'queued' }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'streaming')).toBe(true)
    })
    const result = await host.queueRemove('steering', 0)
    expect(result.ok).toBe(true)
    expect(result.cleared).toEqual({ steering: [], followUp: [] })
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'b')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'follow_up' && c['message'] === 'c')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'a')).toBe(false)
    host.dispose()
  })

  it('queueTake returns the picked text and keeps the rest queued while streaming', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          currentChild?.emitData('{"type":"agent_start"}\n')
        })
        return { disposition: 'started' }
      }
      if (type === 'clear_queue') return { steering: ['a', 'b'], followUp: ['c'] }
      if (type === 'steer' || type === 'follow_up') return { disposition: 'queued' }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'streaming')).toBe(true)
    })
    const result = await host.queueTake('followUp', 0)
    expect(result.ok).toBe(true)
    expect(result.cleared).toEqual({ steering: [], followUp: ['c'] })
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'a')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'b')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'follow_up')).toBe(false)
    host.dispose()
  })

  it('queueConvert moves the item to the other queue while streaming', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          currentChild?.emitData('{"type":"agent_start"}\n')
        })
        return { disposition: 'started' }
      }
      if (type === 'clear_queue') return { steering: ['a'], followUp: ['c'] }
      if (type === 'steer' || type === 'follow_up') return { disposition: 'queued' }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'streaming')).toBe(true)
    })
    const toSteer = await host.queueConvert('followUp', 0, 'steering')
    expect(toSteer.ok).toBe(true)
    expect(toSteer.cleared).toEqual({ steering: [], followUp: [] })
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'a')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'c')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'follow_up')).toBe(false)
    host.dispose()
  })

  it('queueConvert steer to followUp re-queues it as follow_up', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          currentChild?.emitData('{"type":"agent_start"}\n')
        })
        return { disposition: 'started' }
      }
      if (type === 'clear_queue') return { steering: ['a', 'b'], followUp: [] }
      if (type === 'steer' || type === 'follow_up') return { disposition: 'queued' }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.some((s) => s.state === 'streaming')).toBe(true)
    })
    const result = await host.queueConvert('steering', 0, 'followUp')
    expect(result.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'follow_up' && c['message'] === 'a')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'b')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'steer' && c['message'] === 'a')).toBe(false)
    host.dispose()
  })

  it('queueTake with no running turn returns the whole queue to the composer', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'clear_queue') return { steering: ['a'], followUp: ['c'] }
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    await host.prompt('go')
    const result = await host.queueTake('steering', 0)
    expect(result.ok).toBe(true)
    expect(result.cleared).toEqual({ steering: ['a'], followUp: ['c'] })
    host.dispose()
  })

  it('editPrompt forks the session at the matched prompt and resends the new text', async () => {
    const entries = {
      entries: [
        { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: 'hello' } },
        { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
        { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'user', content: 'hello again' } }
      ],
      leafId: 'e3'
    }
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\branch.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_entries') return entries
      if (type === 'prompt') {
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child])
    await host.prompt('warm up')
    const result = await host.editPrompt('hello', 0, 'edited hello')
    expect(result.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'fork' && c['entryId'] === 'e1')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'prompt' && c['message'] === 'edited hello')).toBe(true)
    expect(statuses[statuses.length - 1]?.sessionFile).toBe('C:\\proj\\.pi\\sessions\\branch.jsonl')
    host.dispose()
  })

  it('editPrompt matches repeated prompt texts by occurrence from the tail', async () => {
    const entries = {
      entries: [
        { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: 'same' } },
        { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'assistant', content: 'a' } },
        { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'user', content: 'same' } }
      ],
      leafId: 'e3'
    }
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_entries') return entries
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    await host.prompt('warm up')
    const last = await host.editPrompt('same', 0, 'x')
    expect(last.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'fork' && c['entryId'] === 'e3')).toBe(true)
    const first = await host.editPrompt('same', 1, 'y')
    expect(first.ok).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'fork' && c['entryId'] === 'e1')).toBe(true)
    host.dispose()
  })

  it('editPrompt fails without fork when the prompt is not in the active branch', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_entries') return { entries: [], leafId: null }
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    await host.prompt('warm up')
    const result = await host.editPrompt('missing', 0, 'x')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Prompt not found in session history')
    expect(child.sent.some((c) => c['type'] === 'fork')).toBe(false)
    host.dispose()
  })

  it('fork host branches the parent session at the matched prompt before the handshake', async () => {
    const entries = {
      entries: [
        { id: 'e1', parentId: null, type: 'message', message: { role: 'user', content: 'hello' } },
        { id: 'e2', parentId: 'e1', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
        { id: 'e3', parentId: 'e2', type: 'message', message: { role: 'user', content: 'hello again' } }
      ],
      leafId: 'e3'
    }
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\branch.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_entries') return entries
      return null
    })
    currentChild = child
    const { host, statuses, spawnArgs } = makeHost([child], SETTINGS, {
      sessionFile: 'C:\\proj\\.pi\\sessions\\parent.jsonl',
      forkSpec: { userText: 'hello again', occurrence: 0 },
      initialSessionName: 'Parent (fork)'
    })
    await host.ensureStarted()
    expect(spawnArgs[0]).toContain('--session')
    const forkIndex = child.sent.findIndex((c) => c['type'] === 'fork')
    const handshakeIndex = child.sent.findIndex((c) => c['type'] === 'get_available_models')
    expect(forkIndex).toBeGreaterThanOrEqual(0)
    expect(forkIndex).toBeLessThan(handshakeIndex)
    expect(child.sent[forkIndex]).toMatchObject({ entryId: 'e3' })
    expect(child.sent.some((c) => c['type'] === 'set_session_name' && c['name'] === 'Parent (fork)')).toBe(true)
    expect(statuses[statuses.length - 1]?.sessionFile).toBe('C:\\proj\\.pi\\sessions\\branch.jsonl')
    expect(statuses[statuses.length - 1]?.title).toBe('Parent (fork)')
    host.dispose()
  })

  it('fork host clones the whole session when there is no following prompt', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\clone.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS, {
      sessionFile: 'C:\\proj\\.pi\\sessions\\parent.jsonl',
      forkSpec: { userText: null, occurrence: 0 }
    })
    await host.ensureStarted()
    expect(child.sent.some((c) => c['type'] === 'clone')).toBe(true)
    expect(child.sent.some((c) => c['type'] === 'fork')).toBe(false)
    expect(statuses[statuses.length - 1]?.sessionFile).toBe('C:\\proj\\.pi\\sessions\\clone.jsonl')
    host.dispose()
  })

  it('fork host fails with an error when the fork point is not in the session', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_entries') return { entries: [], leafId: null }
      return null
    })
    currentChild = child
    const { host, statuses } = makeHost([child], SETTINGS, {
      sessionFile: 'C:\\proj\\.pi\\sessions\\parent.jsonl',
      forkSpec: { userText: 'missing', occurrence: 0 }
    })
    await expect(host.ensureStarted()).rejects.toThrow('Prompt not found in session history')
    expect(statuses[statuses.length - 1]?.state).toBe('error')
    host.dispose()
  })

  it('queueRemove when idle returns the remaining texts instead of re-queueing', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'prompt') {
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      if (type === 'clear_queue') return { steering: [], followUp: ['left', 'right'] }
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    const result = await host.queueRemove('followUp', 0)
    expect(result.ok).toBe(true)
    expect(result.cleared).toEqual({ steering: [], followUp: ['right'] })
    expect(child.sent.some((c) => c['type'] === 'steer' || c['type'] === 'follow_up')).toBe(false)
    host.dispose()
  })

  it('rewind forks to the next prompt and restores code from its checkpoint', async () => {
    const sent: string[] = []
    const child = new ScriptedChild((type, fields) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\rewound.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_fork_messages') {
        return { messages: sent.map((text, i) => ({ entryId: `x${i}`, text })) }
      }
      if (type === 'prompt') {
        sent.push(String(fields['message']))
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const fake = fakeCheckpoints()
    const { host, statuses } = makeHost([child], SETTINGS, { checkpoints: fake.service })
    await host.prompt('first')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    await host.prompt('second')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    expect(fake.captured.length).toBe(2)
    const result = await host.rewind('second', 0)
    expect(result.ok).toBe(true)
    expect(result.codeRestored).toBe(true)
    expect(fake.restored).toEqual([fake.captured[1]])
    expect(child.sent.some((c) => c['type'] === 'fork' && c['entryId'] === 'x1')).toBe(true)
    expect(statuses[statuses.length - 1]?.sessionFile).toBe('C:\\proj\\.pi\\sessions\\rewound.jsonl')
    host.dispose()
  })

  it('rewind without a checkpoint rolls back the session only', async () => {
    const sent: string[] = []
    const child = new ScriptedChild((type, fields) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\rewound.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_fork_messages') {
        return { messages: sent.map((text, i) => ({ entryId: `x${i}`, text })) }
      }
      if (type === 'prompt') {
        sent.push(String(fields['message']))
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const fake = fakeCheckpoints()
    fake.failCapture = true
    const { host } = makeHost([child], SETTINGS, { checkpoints: fake.service })
    await host.prompt('first')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    const result = await host.rewind('first', 0)
    expect(result.ok).toBe(true)
    expect(result.codeRestored).toBe(false)
    expect(fake.restored.length).toBe(0)
    expect(child.sent.some((c) => c['type'] === 'fork' && c['entryId'] === 'x0')).toBe(true)
    host.dispose()
  })

  it('rewind without the checkpoints service still rewinds the session', async () => {
    const sent: string[] = []
    const child = new ScriptedChild((type, fields) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\rewound.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_fork_messages') {
        return { messages: sent.map((text, i) => ({ entryId: `x${i}`, text })) }
      }
      if (type === 'prompt') {
        sent.push(String(fields['message']))
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    await host.prompt('first')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    const result = await host.rewind('first', 0)
    expect(result.ok).toBe(true)
    expect(result.codeRestored).toBeNull()
    expect(child.sent.some((c) => c['type'] === 'fork' && c['entryId'] === 'x0')).toBe(true)
    host.dispose()
  })

  it('rewind aborts without fork when code restore fails', async () => {
    const sent: string[] = []
    const child = new ScriptedChild((type, fields) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_fork_messages') {
        return { messages: sent.map((text, i) => ({ entryId: `x${i}`, text })) }
      }
      if (type === 'prompt') {
        sent.push(String(fields['message']))
        queueMicrotask(() => {
          childEmitAgentTurn()
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const fake = fakeCheckpoints()
    fake.failRestore = true
    const { host } = makeHost([child], SETTINGS, { checkpoints: fake.service })
    await host.prompt('first')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    const result = await host.rewind('first', 0)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Code restore failed: stash failed')
    expect(child.sent.some((c) => c['type'] === 'fork')).toBe(false)
    host.dispose()
  })

  it('rewind fails without fork when the prompt is not in the session', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_fork_messages') return { messages: [] }
      return null
    })
    currentChild = child
    const { host } = makeHost([child])
    const result = await host.rewind('missing', 0)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('Prompt not found in session history')
    expect(child.sent.some((c) => c['type'] === 'fork')).toBe(false)
    host.dispose()
  })

  it('detach keeps the child alive: no stdin end and no kill (dispose ends stdin)', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    ;(child as unknown as { sessionKey: string }).sessionKey = 'k-1'
    currentChild = child
    const { host } = makeHost([child])
    await host.ensureStarted()
    expect(host.detach()).toBe('k-1')
    expect(child.stdin.writableEnded).toBe(false)
    expect(child.killed).toBe(false)

    // Локальный спавн (без ключа демона) отвязать нельзя — процесс остановится, иначе сирота.
    const other = scriptedChild('C:\\proj\\.pi\\sessions\\b.jsonl')
    currentChild = other
    const second = makeHost([other])
    await second.host.ensureStarted()
    expect(second.host.detach()).toBeNull()
    expect(other.stdin.writableEnded).toBe(true)
  })

  it('rekeys the daemon child after handshake and reports the session file', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\new.jsonl')
    ;(child as unknown as { sessionKey: string }).sessionKey = 'k-1'
    currentChild = child
    const rekey = vi.fn(async () => {})
    setDaemonClientForTests({ rekey } as unknown as DaemonClient)
    const onSessionFile = vi.fn()
    const { host } = makeHost([child], SETTINGS, { onSessionFile })
    await host.ensureStarted()
    expect(rekey).toHaveBeenCalledWith('k-1', 'C:\\proj\\.pi\\sessions\\new.jsonl')
    expect(onSessionFile).toHaveBeenCalledWith('C:\\proj\\.pi\\sessions\\new.jsonl', 'k-1')
    setDaemonClientForTests(null)
    host.dispose()
  })

  it('stops the pi process when the turn is idle and idleProcessMinutes is 0, then restarts on the next prompt', async () => {
    const first = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    const second = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = first
    const settings = { ...DEFAULT_SETTINGS, idleProcessMinutes: 0 }
    const { host, statuses, spawnArgs } = makeHost([first, nullTitleChild(), second], settings)
    await host.prompt('one')
    await vi.waitFor(() => {
      expect(first.stdin.writableEnded).toBe(true)
    })
    expect(statuses.some((s) => s.state === 'disconnected')).toBe(false)
    expect(statuses.at(-1)?.state).toBe('ready')
    const spawnsAfterKill = spawnArgs.length
    currentChild = second
    const again = await host.prompt('two')
    expect(again.ok).toBe(true)
    expect(spawnArgs.length).toBe(spawnsAfterKill + 1)
    expect(spawnArgs.at(-1)).toContain('--session')
    host.dispose()
  })

  it('does not stop pi while a background subagent is running, even when idleProcessMinutes is 0', async () => {
    const child = new ScriptedChild((type) => {
      if (type === 'get_state') return handshakeData('C:\\proj\\.pi\\sessions\\a.jsonl')
      if (type === 'get_available_models') return { models: [] }
      if (type === 'get_commands') return { commands: [] }
      if (type === 'get_available_thinking_levels') return { levels: ['off'] }
      if (type === 'get_session_stats') return { tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }
      if (type === 'prompt') {
        queueMicrotask(() => {
          child.emitData(
            '{"type":"agent_start"}\n' +
              '{"type":"tool_execution_start","toolCallId":"t1","toolName":"Agent","args":{},"parentToolCallId":null}\n' +
              '{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"started","id":"sa-1"}}}\n' +
              '{"type":"agent_settled","aborted":false}\n'
          )
        })
        return { disposition: 'started' }
      }
      return null
    })
    currentChild = child
    const settings = { ...DEFAULT_SETTINGS, idleProcessMinutes: 0 }
    const { host, events, statuses } = makeHost([child, nullTitleChild()], settings, { subagentGraceMs: 20 })
    await host.prompt('go')
    await vi.waitFor(() => {
      expect(statuses.at(-1)?.state).toBe('waiting')
    })
    expect(events.some((e) => e.type === 'turn_end')).toBe(false)
    await new Promise((r) => setTimeout(r, 50))
    expect(child.stdin.writableEnded).toBe(false)
    child.emitData('{"type":"entry_appended","entry":{"customType":"piwright:subagents","data":{"kind":"completed","id":"sa-1"}}}\n')
    await vi.waitFor(() => {
      expect(child.stdin.writableEnded).toBe(true)
    })
    host.dispose()
  })

  it('cancels the idle stop when a new prompt arrives', async () => {
    const child = scriptedChild('C:\\proj\\.pi\\sessions\\a.jsonl')
    currentChild = child
    const { host, spawnArgs } = makeHost([child, nullTitleChild()], SETTINGS, { idleGraceMs: 400 })
    await host.prompt('one')
    await vi.waitFor(() => {
      expect(host.streaming).toBe(false)
    })
    const spawns = spawnArgs.length
    currentChild = child
    const again = await host.prompt('two')
    expect(again.ok).toBe(true)
    expect(spawnArgs).toHaveLength(spawns)
    expect(child.stdin.writableEnded).toBe(false)
    host.dispose()
  })
})
