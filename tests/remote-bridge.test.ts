import { describe, expect, it, vi } from 'vitest'
import { RemoteBridge, RemoteSession } from '../src/main/remote/bridge'
import { RemoteAuth } from '../src/main/remote/auth'
import type { SessionHost } from '../src/main/pi/session-host'
import type { PiHost } from '../src/main/pi/pi-host'
import type { LoopController } from '../src/main/pi/loop-controller'
import type { PiResponse, PiModelInfo } from '../src/shared/protocol-types'
import type { KanbanBoard } from '../src/shared/kanban'
import type { ProjectEntry, Settings } from '../src/shared/ipc-contracts'
import { DEFAULT_SETTINGS } from '../src/main/settings/settings'
import type { RemoteSocket } from '../src/main/remote/ws'

const project: ProjectEntry = { kind: 'native', dir: 'D:\\Work\\api' }

interface FakeSocket extends RemoteSocket {
  lines: string[]
}

function fakeSocket(seq: number): FakeSocket {
  const socket: FakeSocket = { seq, peer: '127.0.0.1', lines: [], send(line: string) { socket.lines.push(line) }, close() {} }
  return socket
}

/** Фейковый SessionHost: только то, что читает мост. */
function fakeHost(
  overrides: Partial<Record<'streaming' | 'displayTitle' | 'messages', unknown>> = {}
): SessionHost {
  const host = {
    id: 'host-1',
    project,
    streaming: overrides['streaming'] ?? false,
    displayTitle: overrides['displayTitle'] ?? 'fix auth',
    messages: overrides['messages'] ?? [],
    telegramEnabled: false,
    remoteTaps: [] as ((line: string) => void)[],
    sentLines: [] as string[],
    respondUiCalls: [] as unknown[],
    ensureStarted: vi.fn(() => Promise.resolve()),
    addRemoteTap(tap: (line: string) => void) {
      host.remoteTaps.push(tap)
    },
    removeRemoteTap(tap: (line: string) => void) {
      host.remoteTaps = host.remoteTaps.filter((t) => t !== tap)
    },
    sendRemoteLine(line: string) {
      host.sentLines.push(line)
    },
    requestRemote(_type: string): Promise<PiResponse> {
      return Promise.resolve({ id: '1', command: _type, success: true, data: { messages: host.messages ?? [] }, error: null })
    },
    respondRemoteUi(id: string, fields: unknown) {
      host.respondUiCalls.push([id, fields])
    },
    rename() {
      return Promise.resolve({ ok: true, error: null })
    },
    setModel() {
      return Promise.resolve({ ok: true, error: null })
    },
    setThinkingLevel() {
      return Promise.resolve({ ok: true, error: null })
    },
    prompt: vi.fn(() => Promise.resolve({ ok: true, error: null }))
  }
  return host as unknown as SessionHost
}

function fakePiHost(
  hosts: SessionHost[],
  catalog: { models: PiModelInfo[]; thinkingLevels: string[] } | null = null
): PiHost {
  return {
    statuses: () => hosts.map((h) => ({ hostId: (h as unknown as { id: string }).id, project, models: [], thinkingLevels: [] })),
    cachedCatalog: () => catalog,
    get: (hostId: string) => hosts.find((h) => (h as unknown as { id: string }).id === hostId) ?? null,
    create: (proj: ProjectEntry) => {
      const created = fakeHost()
      const mutable = created as unknown as { id: string; project: ProjectEntry }
      mutable.id = `host-${hosts.length + 1}`
      mutable.project = proj
      hosts.push(created)
      return created
    }
  } as unknown as PiHost
}

function fakeLoops(): LoopController {
  return {
    start: vi.fn(() => ({ active: true, remaining: 5, reason: null })),
    stop: vi.fn(() => null),
    setRemaining: vi.fn(() => null),
    get: vi.fn(() => null)
  } as unknown as LoopController
}

const kanbanBoard: KanbanBoard = {
  version: 1,
  id: 'b-12345678',
  name: 'Default',
  rev: 3,
  workflows: [],
  columns: [
    { id: 'col-aaaaaaaa', name: 'Todo' },
    { id: 'col-bbbbbbbb', name: 'In Progress' }
  ],
  cards: [
    {
      id: 'c-11111111',
      title: 'fix auth',
      description: 'do it',
      columnId: 'col-aaaaaaaa',
      order: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      images: [],
      comments: []
    },
    {
      id: 'c-22222222',
      title: 'second',
      description: '',
      columnId: 'col-aaaaaaaa',
      order: 2,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      images: [],
      comments: []
    }
  ]
}

function fakeKanban(board: KanbanBoard | null = kanbanBoard) {
  return {
    listBoards: vi.fn(() =>
      Promise.resolve({
        ok: true,
        error: null,
        boards: [{ id: board?.id ?? 'b-12345678', name: board?.name ?? 'Default', rev: 1, columns: 2, cards: board?.cards.length ?? 0 }]
      })
    ),
    getBoard: vi.fn(() => Promise.resolve({ ok: board !== null, error: board === null ? 'Board not found' : null, board })),
    cardCreate: vi.fn(() => Promise.resolve({ ok: true, error: null, board })),
    cardUpdate: vi.fn(() => Promise.resolve({ ok: true, error: null, board })),
    cardMove: vi.fn(() => Promise.resolve({ ok: true, error: null, board })),
    cardComment: vi.fn(() => Promise.resolve({ ok: true, error: null, board }))
  }
}

function bridgeWith(
  hosts: SessionHost[],
  loops?: LoopController,
  settings?: Partial<Settings>,
  catalog: { models: PiModelInfo[]; thinkingLevels: string[] } | null = null,
  kanban?: ReturnType<typeof fakeKanban>
): { bridge: RemoteBridge; auth: RemoteAuth } {
  const auth = new RemoteAuth('123456')
  const getSettings = (): Settings => ({ ...DEFAULT_SETTINGS, ...settings })
  return { bridge: new RemoteBridge(getSettings, fakePiHost(hosts, catalog), auth, null, loops, kanban), auth }
}

/** Мост с расшаренной первой сессией (шаринг теперь явный — глобус в шапке чата). */
function sharedBridge(
  hosts: SessionHost[],
  loops?: LoopController,
  settings?: Partial<Settings>,
  catalog: { models: PiModelInfo[]; thinkingLevels: string[] } | null = null
): { bridge: RemoteBridge; auth: RemoteAuth } {
  const created = bridgeWith(hosts, loops, settings, catalog)
  if (hosts.length > 0) {
    const hostId = (hosts[0] as unknown as { id: string }).id
    expect(created.bridge.setSharedByHost(hostId, true)).toBe(true)
  }
  return created
}

describe('RemoteBridge', () => {
  it('сессия не видна телефону, пока её не расшарили глобусом; unshare снимает', () => {
    const host = fakeHost()
    const { bridge } = bridgeWith([host])
    bridge.syncSessions()
    expect((host as unknown as { remoteTaps: unknown[] }).remoteTaps).toHaveLength(0)
    expect(bridge.sharedFor('host-1')).toBe(false)
    expect(bridge.setSharedByHost('host-1', true)).toBe(true)
    expect(bridge.sharedFor('host-1')).toBe(true)
    expect((host as unknown as { remoteTaps: unknown[] }).remoteTaps).toHaveLength(1)
    bridge.syncSessions()
    expect((host as unknown as { remoteTaps: unknown[] }).remoteTaps).toHaveLength(1)
    expect(bridge.setSharedByHost('host-1', false)).toBe(true)
    expect((host as unknown as { remoteTaps: unknown[] }).remoteTaps).toHaveLength(0)
    expect(bridge.setSharedByHost('no-such-host', true)).toBe(false)
  })

  it('session list frame carries title/project/status/telegram', () => {
    const host = fakeHost({ streaming: true })
    const { bridge } = sharedBridge([host])
    const socket = fakeSocket(1)
    bridge['onOpen'](socket)
    const frame = JSON.parse(socket.lines[0]) as { type: string; sessions: { status: string; project: string; title: string }[] }
    expect(frame.type).toBe('sessions')
    expect(frame.sessions[0]).toMatchObject({ title: 'fix auth', project: 'api', status: 'busy', telegram: false })
  })

  it('attach sends attached + snapshot + todos, dialog lines are replayed', async () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const rawDialog = JSON.stringify({
      type: 'extension_ui_request',
      id: 'ui-1',
      method: 'confirm',
      title: 'run?',
      timeout: 5000
    })
    remote.tap(rawDialog)
    const socket = fakeSocket(2)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const frames = socket.lines.map((l) => JSON.parse(l) as { type: string; id?: string })
    expect(frames.some((f) => f.type === 'attached')).toBe(true)
    expect(frames.filter((f) => f.type === 'snapshot').length).toBeGreaterThanOrEqual(1)
    expect(frames.some((f) => f.type === 'todos')).toBe(true)
    expect(frames.filter((f) => f.type === 'extension_ui_request')).toEqual([
      { type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'run?', timeout: 5000 }
    ])
  })

  it('snapshot carries messages from get_messages ({messages:[...]})', async () => {
    const host = fakeHost({ messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const snapshot = socket.lines
      .map((l) => JSON.parse(l) as { type: string; messages?: unknown[] })
      .find((f) => f.type === 'snapshot' && Array.isArray(f.messages))
    expect(snapshot?.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }])
  })

  it('phone prompt is forwarded with rewritten id; response is routed back with original id', async () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(7)
    bridge['onOpen'](socket)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'prompt', id: 'p1', text: 'hello' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const sent = (host as unknown as { sentLines: string[] }).sentLines
    expect(sent).toHaveLength(1)
    const forwarded = JSON.parse(sent[0]) as { type: string; id: string; message: string }
    expect(forwarded.type).toBe('prompt')
    expect(forwarded.id).toBe('web-7-p1')
    expect(forwarded.message).toBe('hello')

    remote.tap(JSON.stringify({ type: 'response', id: 'web-7-p1', success: true, command: 'prompt' }))
    const response = socket.lines
      .map((l) => JSON.parse(l) as { type: string; id: string })
      .find((f) => f.type === 'response')
    expect(response?.id).toBe('p1')
  })

  it('events broadcast to attached sockets, agent_start updates status to busy', () => {
    const host = fakeHost({ streaming: false })
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(1)
    bridge['onOpen'](socket)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    remote.tap(JSON.stringify({ type: 'message_update', text: 'x' }))
    expect(socket.lines).toHaveLength(1)
    remote.tap(JSON.stringify({ type: 'agent_start' }))
    const sessions = socket.lines.map((l) => JSON.parse(l) as { type: string; sessions?: { status: string }[] }).find((f) => f.type === 'sessions')
    expect(sessions?.sessions?.[0].status).toBe('busy')
  })

  it('fire-and-forget extension UI (setWidget/setStatus/notify/setTitle) не регистрируется как pending — точка остаётся busy при стриминге', () => {
    const host = fakeHost({ streaming: true })
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    remote.tap(JSON.stringify({ type: 'extension_ui_request', id: 'w-1', method: 'setWidget', widgetKey: 'todo', widgetLines: ['a'] }))
    remote.tap(JSON.stringify({ type: 'extension_ui_request', id: 's-1', method: 'setStatus', statusKey: 'lsp', statusText: 'ok' }))
    remote.tap(JSON.stringify({ type: 'extension_ui_request', id: 'n-1', method: 'notify', message: 'done' }))
    remote.tap(JSON.stringify({ type: 'extension_ui_request', id: 't-1', method: 'setTitle', title: 'x' }))
    const socket = fakeSocket(1)
    bridge['onOpen'](socket)
    const initial = JSON.parse(socket.lines[0]) as { type: string; sessions: { status: string }[] }
    expect(initial.type).toBe('sessions')
    expect(initial.sessions[0].status).toBe('busy')

    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    const replayed = socket.lines.map((l) => JSON.parse(l) as { type: string; method?: string }).filter((f) => f.type === 'extension_ui_request')
    expect(replayed).toEqual([])
  })

  it('ui_response from phone answers dialog once and notifies others', () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    remote.tap(JSON.stringify({ type: 'extension_ui_request', id: 'ui-9', method: 'confirm', title: 'run?' }))
    const phone = fakeSocket(1)
    const desktop = fakeSocket(2)
    bridge['onText'](phone, JSON.stringify({ type: 'attach', id: remote.id }))
    bridge['onText'](desktop, JSON.stringify({ type: 'attach', id: remote.id }))
    bridge['onText'](phone, JSON.stringify({ type: 'ui_response', id: 'ui-9', answer: { confirmed: true } }))
    const answered = desktop.lines.map((l) => JSON.parse(l) as { type: string }).find((f) => f.type === 'ui_answered')
    expect(answered).toBeDefined()
    expect((host as unknown as { respondUiCalls: unknown[] }).respondUiCalls).toEqual([['ui-9', { confirmed: true }]])
    bridge['onText'](phone, JSON.stringify({ type: 'ui_response', id: 'ui-9', answer: { confirmed: true } }))
    expect(JSON.parse(phone.lines[phone.lines.length - 1])).toMatchObject({ type: 'error' })
  })

  it('answerUiFromPc closes the phone card and clears the pending ui', () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    remote.tap(JSON.stringify({ type: 'extension_ui_request', id: 'ui-5', method: 'confirm', title: 'run?' }))
    const phone = fakeSocket(1)
    bridge['onText'](phone, JSON.stringify({ type: 'attach', id: remote.id }))
    phone.lines.length = 0

    expect(bridge.answerUiFromPc('host-1', 'ui-5')).toBe(true)
    const answered = phone.lines.map((l) => JSON.parse(l) as { type: string; by?: string }).find((f) => f.type === 'ui_answered')
    expect(answered).toMatchObject({ type: 'ui_answered', id: 'ui-5', by: 'pc' })
    const sessions = phone.lines.map((l) => JSON.parse(l) as { type: string; sessions?: { status: string }[] }).find((f) => f.type === 'sessions')
    expect(sessions?.sessions?.[0].status).not.toBe('question')

    expect(bridge.answerUiFromPc('host-1', 'ui-5')).toBe(false)
    expect(bridge.answerUiFromPc('no-such-host', 'ui-5')).toBe(false)
  })

  it('telegram toggle from phone updates the host flag (default off, включается явно)', () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    expect(remote.host.telegramEnabled).toBe(false)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    bridge['onText'](socket, JSON.stringify({ type: 'telegram', enabled: true }))
    expect(remote.host.telegramEnabled).toBe(true)
    bridge['onText'](socket, JSON.stringify({ type: 'telegram', enabled: false }))
    expect(remote.host.telegramEnabled).toBe(false)
    expect(bridge.telegramEnabledFor(remote.host.id)).toBe(false)
  })

  it('telegram toggle from PC works for unshared session (независимо от remote)', () => {
    const host = fakeHost()
    const { bridge } = bridgeWith([host])
    expect(bridge.setTelegramEnabledByHost(host.id, true)).toBe(true)
    expect(host.telegramEnabled).toBe(true)
    expect(bridge.telegramEnabledFor(host.id)).toBe(true)
    expect(bridge.setTelegramEnabledByHost(host.id, false)).toBe(true)
    expect(bridge.telegramEnabledFor(host.id)).toBe(false)
  })

  it('setTelegramEnabledByHost unknown host → false', () => {
    const { bridge } = bridgeWith([])
    expect(bridge.setTelegramEnabledByHost('no-such-host', true)).toBe(false)
  })

  it('telegramEnabledFor для неизвестной сессии — false (не слать уведомления)', () => {
    const { bridge } = bridgeWith([])
    expect(bridge.telegramEnabledFor('no-such-host')).toBe(false)
  })

  it('visibility frames drive isPhoneVisible', () => {
    const { bridge } = bridgeWith([])
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'visibility', visible: true }))
    expect(bridge.isPhoneVisible()).toBe(true)
    bridge['onText'](socket, JSON.stringify({ type: 'visibility', visible: false }))
    expect(bridge.isPhoneVisible()).toBe(false)
  })

  it('agent_settled sets unread; attach and visibility+atBottom clear it', () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(1)
    bridge['onOpen'](socket)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    expect(remote.unread).toBe(false)

    remote.tap(JSON.stringify({ type: 'agent_settled' }))
    expect(remote.unread).toBe(true)
    const frames = socket.lines.map((l) => JSON.parse(l) as { type: string; sessions?: { unread: boolean }[] }).filter((f) => f.type === 'sessions')
    expect(frames.at(-1)?.sessions?.[0].unread).toBe(true)

    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    expect(remote.unread).toBe(false)

    remote.tap(JSON.stringify({ type: 'agent_end' }))
    expect(remote.unread).toBe(true)
    bridge['onText'](socket, JSON.stringify({ type: 'visibility', visible: true, atBottom: true }))
    expect(remote.unread).toBe(false)
  })

  it('phone watching the bottom while the turn settles → no unread', () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(1)
    bridge['onOpen'](socket)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    bridge['onText'](socket, JSON.stringify({ type: 'visibility', visible: true, atBottom: true }))
    remote.tap(JSON.stringify({ type: 'agent_settled' }))
    expect(remote.unread).toBe(false)
  })

  it('create_session: сессия сразу расшарена, телефон получает remote id и attach проходит', async () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const socket = fakeSocket(9)
    bridge['onOpen'](socket)
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'create_session', name: 'from phone' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    const created = socket.lines.map((l) => JSON.parse(l) as { type: string; id?: string }).find((f) => f.type === 'session_created')
    expect(created?.id).toBeDefined()
    expect(created?.id).not.toBe('host-2')
    expect(bridge.sharedFor('host-2')).toBe(true)
    const list = socket.lines.map((l) => JSON.parse(l) as { type: string; sessions?: { id: string }[] }).filter((f) => f.type === 'sessions').at(-1)
    expect(list?.sessions?.map((s) => s.id)).toContain(created?.id)
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: created?.id }))
    expect(socket.lines.map((l) => JSON.parse(l) as { type: string }).some((f) => f.type === 'attached')).toBe(true)
  })

  it('create_session поднимает ленивую сессию даже без выбора модели/thinking', async () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const socket = fakeSocket(9)
    bridge['onOpen'](socket)
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'create_session' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const created = [...bridge['sessions'].values()].find((r) => (r.host as unknown as { id: string }).id === 'host-2')
    expect(created).toBeDefined()
    expect((created!.host as unknown as { ensureStarted: ReturnType<typeof vi.fn> }).ensureStarted).toHaveBeenCalledTimes(1)
  })

  it('attach поднимает ленивую сессию (аналог sessions:open на ПК)', () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    expect((host as unknown as { ensureStarted: ReturnType<typeof vi.fn> }).ensureStarted).toHaveBeenCalledTimes(1)
  })

  it('prompt к ленивой сессии сначала поднимает процесс, потом шлёт кадр', async () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(7)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'prompt', text: 'hello' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((host as unknown as { ensureStarted: ReturnType<typeof vi.fn> }).ensureStarted).toHaveBeenCalled()
    expect((host as unknown as { sentLines: string[] }).sentLines).toHaveLength(1)
  })

  it('prompt при неудачном старте — error frame с причиной, в stdin ничего не уходит', async () => {
    const host = fakeHost()
    ;(host as unknown as { ensureStarted: () => Promise<void> }).ensureStarted = () => Promise.reject(new Error('backend down'))
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(7)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'prompt', text: 'hello' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((host as unknown as { sentLines: string[] }).sentLines).toHaveLength(0)
    const error = socket.lines.map((l) => JSON.parse(l) as { type: string; message: string }).find((f) => f.type === 'error')
    expect(error).toMatchObject({ type: 'error', message: 'backend down' })
  })

  it('catalog без живых статусов берётся из кэша хендшейков', async () => {
    const model: PiModelInfo = { provider: 'anthropic', id: 'claude', name: 'Claude', contextWindow: 200000, imageInput: true, thinkingLevels: ['off', 'high'] }
    const { bridge } = sharedBridge([fakeHost()], undefined, undefined, { models: [model], thinkingLevels: ['off', 'high'] })
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'catalog', id: 'c1' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const frame = JSON.parse(socket.lines[0]) as { type: string; models: { key: string }[]; thinkingLevels: string[] }
    expect(frame).toMatchObject({ type: 'catalog', thinkingLevels: ['off', 'high'] })
    expect(frame.models[0]?.key).toBe('anthropic/claude')
  })

  it('catalog без кэша поднимает расшаренную сессию ради хендшейка', async () => {
    const model: PiModelInfo = { provider: 'anthropic', id: 'claude', name: 'Claude', contextWindow: 200000, imageInput: true, thinkingLevels: ['off'] }
    const host = fakeHost()
    ;(host as unknown as { lastStatus: () => unknown }).lastStatus = () => ({
      models: [model],
      thinkingLevels: ['off'],
      model: 'anthropic/claude',
      thinkingLevel: 'off'
    })
    const { bridge } = sharedBridge([host])
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'catalog' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect((host as unknown as { ensureStarted: ReturnType<typeof vi.fn> }).ensureStarted).toHaveBeenCalledTimes(1)
    const frame = JSON.parse(socket.lines[0]) as { type: string; models: unknown[]; defaultModel: string | null }
    expect(frame).toMatchObject({ type: 'catalog', defaultModel: 'anthropic/claude' })
    expect(frame.models).toHaveLength(1)
  })

  it('catalog без статусов, кэша и расшаренных сессий — error frame', async () => {
    const { bridge } = bridgeWith([])
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'catalog' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(JSON.parse(socket.lines[0])).toMatchObject({ type: 'error', message: 'no live session with a model catalog' })
  })

  it('unshare с телефона снимает флаг Remote — сессия не возвращается в список', async () => {
    const host = fakeHost()
    const { bridge } = sharedBridge([host])
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(1)
    bridge['onOpen'](socket)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    bridge['onText'](socket, JSON.stringify({ type: 'unshare', id: remote.id }))
    expect(bridge.sharedFor('host-1')).toBe(false)
    expect([...bridge['sessions'].values()]).toHaveLength(0)
    bridge.syncSessions()
    expect([...bridge['sessions'].values()]).toHaveLength(0)
    const list = socket.lines.map((l) => JSON.parse(l) as { type: string; sessions?: unknown[] }).filter((f) => f.type === 'sessions').at(-1)
    expect(list?.sessions).toHaveLength(0)
  })

  it('unknown frame type answers with error', () => {
    const { bridge } = bridgeWith([])
    const socket = fakeSocket(1)
    bridge['onText'](socket, 'not json')
    expect(JSON.parse(socket.lines[0])).toMatchObject({ type: 'error' })
    bridge['onText'](socket, '{"type":"wat"}')
    expect(JSON.parse(socket.lines[1])).toMatchObject({ type: 'error', message: 'unknown frame type' })
  })

  it('prompt with loop field starts the loop when the setting is on', async () => {
    const host = fakeHost()
    const loops = fakeLoops()
    const { bridge } = sharedBridge([host], loops, { loopsEnabled: true })
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(3)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'prompt', text: 'do it', loop: { max: 5, exit: 'when done' } }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loops.start).toHaveBeenCalledWith('host-1', 'do it', 5, 'when done')
    expect(socket.lines.map((l) => JSON.parse(l) as { type: string }).filter((f) => f.type === 'error')).toHaveLength(0)
  })

  it('prompt with loop field without exit starts the loop with an empty exit condition', async () => {
    const host = fakeHost()
    const loops = fakeLoops()
    const { bridge } = sharedBridge([host], loops, { loopsEnabled: true })
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(3)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'prompt', text: 'do it', loop: { max: 5 } }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loops.start).toHaveBeenCalledWith('host-1', 'do it', 5, '')
    expect(socket.lines.map((l) => JSON.parse(l) as { type: string }).filter((f) => f.type === 'error')).toHaveLength(0)
  })

  it('prompt with loop field is rejected when loops are disabled', async () => {
    const host = fakeHost()
    const loops = fakeLoops()
    const { bridge } = sharedBridge([host], loops)
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(3)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    socket.lines.length = 0
    bridge['onText'](socket, JSON.stringify({ type: 'prompt', text: 'do it', loop: { max: 5, exit: 'when done' } }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loops.start).not.toHaveBeenCalled()
    const error = socket.lines.map((l) => JSON.parse(l) as { type: string; message: string }).find((f) => f.type === 'error')
    expect(error).toMatchObject({ type: 'error', message: 'Loops are disabled in settings' })
  })

  it('loop_stop and loop_set_remaining reach the controller with the host id', () => {
    const host = fakeHost()
    const loops = fakeLoops()
    const { bridge } = sharedBridge([host], loops)
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(4)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    bridge['onText'](socket, JSON.stringify({ type: 'loop_stop' }))
    bridge['onText'](socket, JSON.stringify({ type: 'loop_set_remaining', remaining: 7 }))
    expect(loops.stop).toHaveBeenCalledWith('host-1')
    expect(loops.setRemaining).toHaveBeenCalledWith('host-1', 7)
  })

  it('loopState broadcasts to the session sockets; attach replays current state', () => {
    const host = fakeHost()
    const loops = fakeLoops()
    ;(loops as unknown as { get: ReturnType<typeof vi.fn> }).get.mockReturnValue({ active: true, remaining: 3, reason: null })
    const { bridge } = sharedBridge([host], loops, { loopsEnabled: true })
    const remote = [...bridge['sessions'].values()][0]
    const socket = fakeSocket(5)
    bridge['onText'](socket, JSON.stringify({ type: 'attach', id: remote.id }))
    const attached = socket.lines.map((l) => JSON.parse(l) as { type: string; loops?: boolean }).find((f) => f.type === 'attached')
    expect(attached?.loops).toBe(true)
    const replayed = socket.lines.map((l) => JSON.parse(l) as { type: string; info?: unknown }).find((f) => f.type === 'loop_state')
    expect(replayed).toMatchObject({ type: 'loop_state', id: remote.id, info: { active: true, remaining: 3 } })
    socket.lines.length = 0
    bridge.loopState('host-1', { active: false, remaining: 0, reason: 'exit' })
    expect(JSON.parse(socket.lines[0])).toMatchObject({ type: 'loop_state', info: { active: false, reason: 'exit' } })
  })

  it('kanban_boards: доски всех открытых проектов с именем проекта и флагом петель', async () => {
    const kanban = fakeKanban()
    const { bridge } = bridgeWith([fakeHost()], undefined, { loopsEnabled: true }, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_boards', id: 'p1' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(kanban.listBoards).toHaveBeenCalledTimes(1)
    const frame = JSON.parse(socket.lines[0]) as { type: string; id: string; loopsEnabled: boolean; boards: { project: string; boardId: string; name: string; cards: number }[] }
    expect(frame).toMatchObject({ type: 'kanban_boards', id: 'p1', loopsEnabled: true })
    expect(frame.boards).toEqual([{ project: 'api', boardId: 'b-12345678', name: 'Default', columns: 2, cards: 2 }])
  })

  it('kanban_board: полная доска; неизвестный проект — success:false с ошибкой', async () => {
    const kanban = fakeKanban()
    const { bridge } = bridgeWith([fakeHost()], undefined, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_board', id: 'p2', project: 'api', boardId: 'b-12345678' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const frame = JSON.parse(socket.lines[0]) as { type: string; id: string; success: boolean; board: KanbanBoard | null }
    expect(frame).toMatchObject({ type: 'kanban_board', id: 'p2', success: true })
    expect(frame.board?.columns).toHaveLength(2)

    bridge['onText'](socket, JSON.stringify({ type: 'kanban_board', id: 'p3', project: 'nope', boardId: 'b-12345678' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const miss = JSON.parse(socket.lines[1]) as { type: string; success: boolean; error: string }
    expect(miss).toMatchObject({ type: 'kanban_board', id: 'p3', success: false })
    expect(miss.error).toContain('unavailable')
  })

  it('kanban_card_create: мутация возвращает обновлённую доску с тем же id', async () => {
    const kanban = fakeKanban()
    const { bridge } = bridgeWith([fakeHost()], undefined, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](
      socket,
      JSON.stringify({ type: 'kanban_card_create', id: 'p4', project: 'api', boardId: 'b-12345678', columnId: 'col-aaaaaaaa', title: 'new task' })
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(kanban.cardCreate).toHaveBeenCalledWith(expect.objectContaining({ kind: 'native' }), 'b-12345678', {
      title: 'new task',
      description: undefined,
      columnId: 'col-aaaaaaaa'
    })
    const frame = JSON.parse(socket.lines[0]) as { type: string; id: string; success: boolean; board: KanbanBoard | null }
    expect(frame).toMatchObject({ type: 'kanban_board', id: 'p4', success: true })
    expect(frame.board?.id).toBe('b-12345678')
  })

  it('kanban_card_move и kanban_card_comment доходят до сервиса', async () => {
    const kanban = fakeKanban()
    const { bridge } = bridgeWith([fakeHost()], undefined, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_card_move', id: 'p5', project: 'api', boardId: 'b-12345678', cardId: 'c-11111111', columnId: 'col-bbbbbbbb' }))
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_card_comment', id: 'p6', project: 'api', boardId: 'b-12345678', cardId: 'c-11111111', text: 'hi' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(kanban.cardMove).toHaveBeenCalledWith(expect.objectContaining({ kind: 'native' }), 'b-12345678', { id: 'c-11111111', columnId: 'col-bbbbbbbb' })
    expect(kanban.cardComment).toHaveBeenCalledWith(expect.objectContaining({ kind: 'native' }), 'b-12345678', { cardId: 'c-11111111', text: 'hi' })
  })

  it('kanban_run: новая сессия расшарена, промпт с задачей уходит сразу', async () => {
    const kanban = fakeKanban()
    const hosts: SessionHost[] = [fakeHost()]
    const { bridge } = bridgeWith(hosts, undefined, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_run', id: 'p7', project: 'api', boardId: 'b-12345678', cardId: 'c-11111111' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const created = socket.lines.map((l) => JSON.parse(l) as { type: string; id?: string }).find((f) => f.type === 'session_created')
    expect(created?.id).toBeDefined()
    expect(bridge.sharedFor('host-2')).toBe(true)
    const host2 = hosts.find((h) => (h as unknown as { id: string }).id === 'host-2') as unknown as { prompt: ReturnType<typeof vi.fn>; ensureStarted: ReturnType<typeof vi.fn> }
    expect(host2.ensureStarted).toHaveBeenCalled()
    expect(host2.prompt).toHaveBeenCalledWith('Kanban. Take the task kanban:task:c-11111111 and complete it')
  })

  it('kanban_run: промпт упоминает доску, когда их несколько', async () => {
    const kanban = fakeKanban()
    kanban.listBoards.mockReturnValue(
      Promise.resolve({
        ok: true,
        error: null,
        boards: [
          { id: 'b-12345678', name: 'Default', rev: 1, columns: 2, cards: 2 },
          { id: 'b-99999999', name: 'Second', rev: 1, columns: 2, cards: 0 }
        ]
      })
    )
    const hosts: SessionHost[] = [fakeHost()]
    const { bridge } = bridgeWith(hosts, undefined, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_run', project: 'api', boardId: 'b-12345678', cardId: 'c-11111111' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const host2 = hosts.find((h) => (h as unknown as { id: string }).id === 'host-2') as unknown as { prompt: ReturnType<typeof vi.fn> }
    expect(host2.prompt).toHaveBeenCalledWith('Kanban. Take the task kanban:task:c-11111111 on the Default board and complete it')
  })

  it('kanban_run: неизвестная карточка — error frame', async () => {
    const kanban = fakeKanban()
    const { bridge } = bridgeWith([fakeHost()], undefined, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_run', project: 'api', boardId: 'b-12345678', cardId: 'c-ffffffff' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(socket.lines.map((l) => JSON.parse(l) as { type: string })).toEqual([{ type: 'error', message: 'card not found' }])
  })

  it('kanban_loop count: лимит на единицу меньше числа задач в колонке', async () => {
    const kanban = fakeKanban()
    const loops = fakeLoops()
    const hosts: SessionHost[] = [fakeHost()]
    const { bridge } = bridgeWith(hosts, loops, { loopsEnabled: true }, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_loop', project: 'api', boardId: 'b-12345678', columnId: 'col-aaaaaaaa', mode: 'count' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loops.start).toHaveBeenCalledWith('host-2', 'Kanban. Take a task from the Todo column and complete it', 1, '')
    const created = socket.lines.map((l) => JSON.parse(l) as { type: string }).find((f) => f.type === 'session_created')
    expect(created).toBeDefined()
    const host2 = hosts.find((h) => (h as unknown as { id: string }).id === 'host-2') as unknown as { prompt: ReturnType<typeof vi.fn> }
    expect(host2.prompt).toHaveBeenCalledWith('Kanban. Take a task from the Todo column and complete it')
  })

  it('kanban_loop while: условие выхода «в колонке нет задач», лимит по умолчанию', async () => {
    const kanban = fakeKanban()
    const loops = fakeLoops()
    const { bridge } = bridgeWith([fakeHost()], loops, { loopsEnabled: true }, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_loop', project: 'api', boardId: 'b-12345678', columnId: 'col-bbbbbbbb', mode: 'while' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loops.start).toHaveBeenCalledWith('host-2', 'Kanban. Take a task from the In Progress column and complete it', 20, 'The kanban column In Progress has no tasks')
  })

  it('kanban_loop при выключенных петлях — error frame', async () => {
    const kanban = fakeKanban()
    const loops = fakeLoops()
    const { bridge } = bridgeWith([fakeHost()], loops, undefined, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_loop', project: 'api', boardId: 'b-12345678', columnId: 'col-aaaaaaaa', mode: 'count' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loops.start).not.toHaveBeenCalled()
    expect(JSON.parse(socket.lines[0])).toMatchObject({ type: 'error', message: 'Loops are disabled in settings' })
  })

  it('kanban промпты на русском, когда язык ПК ru', async () => {
    const kanban = fakeKanban()
    const hosts: SessionHost[] = [fakeHost()]
    const { bridge } = bridgeWith(hosts, undefined, { language: 'ru' }, null, kanban)
    const socket = fakeSocket(1)
    bridge['onText'](socket, JSON.stringify({ type: 'kanban_run', project: 'api', boardId: 'b-12345678', cardId: 'c-11111111' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const host2 = hosts.find((h) => (h as unknown as { id: string }).id === 'host-2') as unknown as { prompt: ReturnType<typeof vi.fn> }
    expect(host2.prompt).toHaveBeenCalledWith('Канбан. Возьми задачу kanban:task:c-11111111 и выполни её')
  })
})

describe('RemoteSession', () => {
  it('project name is the basename of the project dir', () => {
    const host = fakeHost()
    const remote = new RemoteSession(host, () => {})
    expect(remote.projectName).toBe('api')
    expect(remote.title).toBe('fix auth')
    expect(remote.streaming).toBe(false)
  })
})
