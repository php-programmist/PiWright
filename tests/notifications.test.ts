import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS, mergeNotifications } from '../src/main/settings/settings'
import { NotificationHub } from '../src/main/notifications/hub'
import { telegramMessage, queueAgentTelegram } from '../src/main/notifications/telegram'
import { TelegramTokenStore } from '../src/main/notifications/token-store'
import type { RemoteBridge } from '../src/main/remote/bridge'
import type { PiEventMessage } from '../src/shared/ipc-contracts'

describe('mergeNotifications', () => {
  it('defaults when value is garbage', () => {
    expect(mergeNotifications(null)).toEqual(DEFAULT_SETTINGS.notifications)
    expect(mergeNotifications('x')).toEqual(DEFAULT_SETTINGS.notifications)
    expect(mergeNotifications([])).toEqual(DEFAULT_SETTINGS.notifications)
  })

  it('overrides known fields only, clamps port', () => {
    const merged = mergeNotifications({
      sounds: { completion: 'C:\\x.wav', await: 5 },
      telegram: { chatId: '42', events: { turnEnd: false, permission: 'yes' } },
      remote: { enabled: true, port: 99999 }
    })
    expect(merged.sounds.completion).toBe('C:\\x.wav')
    expect(merged.sounds.await).toBe(DEFAULT_SETTINGS.notifications.sounds.await)
    expect(merged.sounds.error).toBe(DEFAULT_SETTINGS.notifications.sounds.error)
    expect(merged.telegram).toEqual({ chatId: '42', events: { turnEnd: false, permission: true, question: true, error: true, loopEnd: false } })
    expect(merged.remote).toEqual({ enabled: true, port: 65535, staticPin: '' })
  })

  it('staticPin kept only when exactly 6 digits', () => {
    expect(mergeNotifications({ remote: { staticPin: '123456' } }).remote.staticPin).toBe('123456')
    expect(mergeNotifications({ remote: { staticPin: '12345' } }).remote.staticPin).toBe('')
    expect(mergeNotifications({ remote: { staticPin: '1234567' } }).remote.staticPin).toBe('')
    expect(mergeNotifications({ remote: { staticPin: '12a456' } }).remote.staticPin).toBe('')
    expect(mergeNotifications({ remote: { staticPin: 123456 } }).remote.staticPin).toBe('')
  })

  it('settings file with partial notifications merges over defaults', () => {
    const merged = mergeNotifications({ remote: { enabled: true } })
    expect(merged.remote.enabled).toBe(true)
    expect(merged.remote.port).toBe(7690)
  })

  it('partial sounds keep defaults for pipeline keys, string override is kept', () => {
    const merged = mergeNotifications({ sounds: { completion: 'C:\\x.wav', pipelineSuccess: 'C:\\ok.wav' } })
    expect(merged.sounds.pipelineSuccess).toBe('C:\\ok.wav')
    expect(merged.sounds.pipelineFailure).toBe(DEFAULT_SETTINGS.notifications.sounds.pipelineFailure)
  })
})

describe('telegramMessage', () => {
  it('project · title: kind text', () => {
    expect(telegramMessage('api', 'fix auth', 'turnEnd')).toBe('api · fix auth: ход завершён')
    expect(telegramMessage('api', 'fix auth', 'permission')).toBe('api · fix auth: просит разрешение на команду')
    expect(telegramMessage('api', 'fix auth', 'question')).toBe('api · fix auth: нужен ответ')
    expect(telegramMessage('api', 'fix auth', 'error')).toBe('api · fix auth: ошибка')
    expect(telegramMessage('api', 'fix auth', 'loopEnd')).toBe('api · fix auth: петля завершена')
    expect(telegramMessage('api', 'fix auth', 'loopEnd', 'условие выхода выполнено')).toBe('api · fix auth: петля завершена (условие выхода выполнено)')
  })
})

describe('queueAgentTelegram', () => {
  let fetchMock: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }) as Response)
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('formats project · title: text and returns null without awaiting the send', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})))
    expect(queueAgentTelegram('42', 'tok', 'proj', 'Title', 'hello')).toBeNull()
  })

  it('sends the formatted message once', async () => {
    expect(queueAgentTelegram('42', 'tok', 'proj', 'Title', 'hello')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const init = fetchMock.mock.calls[0]![1] as { body: string }
    expect(JSON.parse(init.body)).toEqual({ chat_id: '42', text: 'proj · Title: hello', disable_web_page_preview: true })
  })

  it('empty chat id returns an error and does not fetch', () => {
    expect(queueAgentTelegram('', 'tok', 'proj', 'Title', 'hello')).toBe('chat_id is empty')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('missing token returns an error and does not fetch', () => {
    expect(queueAgentTelegram('42', null, 'proj', 'Title', 'hello')).toBe('bot token is empty')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('whitespace text returns an error and does not fetch, even with an empty chat id', () => {
    expect(queueAgentTelegram('', 'tok', 'proj', 'Title', '   ')).toBe('text is empty')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('formatted message over 4096 returns an error and does not fetch', () => {
    expect(queueAgentTelegram('42', 'tok', 'proj', 'Title', 'x'.repeat(4096))).toBe('message is too long')
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('TelegramTokenStore', () => {
  it('round-trips through encrypt/decrypt and blanks remove the token', () => {
    const store = new TelegramTokenStore(
      'C:\\tmp',
      (value) => Buffer.from(`enc:${value}`, 'utf8'),
      (buffer) => buffer.toString('utf8').slice(4)
    )
    store.write('123:ABC')
    expect(store.read()).toBe('123:ABC')
    store.write('')
    expect(store.read()).toBeNull()
  })

  it('unreadable file reads as null', () => {
    const store = new TelegramTokenStore(
      'C:\\tmp',
      () => Buffer.from('x'),
      () => {
        throw new Error('boom')
      }
    )
    store.write('t')
    expect(store.read()).toBeNull()
  })
})

describe('NotificationHub', () => {
  const settings = (): typeof DEFAULT_SETTINGS => JSON.parse(JSON.stringify(DEFAULT_SETTINGS))
  let sent: { chatId: string; text: string }[] = []
  let tokenDir = ''

  beforeEach(async () => {
    sent = []
    tokenDir = await fs.mkdtemp(join(tmpdir(), 'piwright-hub-'))
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const body = JSON.parse(init?.body ?? '{}') as { chat_id: string; text: string }
        sent.push({ chatId: body.chat_id, text: body.text })
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response
      })
    )
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await fs.rm(tokenDir, { recursive: true, force: true })
  })

  function hub(
    overrides: Partial<typeof DEFAULT_SETTINGS.notifications.telegram> = {},
    bridge: RemoteBridge | null = null,
    hostTelegramEnabled = true
  ): NotificationHub {
    const s = settings()
    s.notifications.telegram = { ...s.notifications.telegram, ...overrides }
    const store = new TelegramTokenStore(
      tokenDir,
      (value) => Buffer.from(value, 'utf8'),
      (buffer) => buffer.toString('utf8')
    )
    store.write('tok')
    return new NotificationHub(
      () => s,
      store,
      {
        get: (hostId: string) =>
          hostId === 'h1'
            ? {
                telegramEnabled: hostTelegramEnabled,
                lastStatus: () => ({ project: { kind: 'native', dir: 'D:\\Work\\api' }, title: 'fix auth' })
              }
            : null
      } as never,
      () => bridge
    )
  }

  const event = (event: PiEventMessage['event']): PiEventMessage => ({ hostId: 'h1', event })

  it('turn_end sends turnEnd notification with project basename', () => {
    hub({ chatId: '42' }).onEvent(event({ type: 'turn_end' }))
    expect(sent).toEqual([{ chatId: '42', text: 'api · fix auth: ход завершён' }])
  })

  it('empty chat id suppresses sending', () => {
    hub().onEvent(event({ type: 'turn_end' }))
    expect(sent).toEqual([])
  })

  it('check turn_end (loop check prompt) suppresses sending', () => {
    hub({ chatId: '42' }).onEvent(event({ type: 'turn_end', check: true }))
    expect(sent).toEqual([])
  })

  it('confirm dialog sends permission, other dialogs send question', () => {
    const h = hub({ chatId: '42' })
    h.onEvent(event({ type: 'dialog_open', id: '1', dialog: { kind: 'confirm', title: 'run?', message: null, timeoutMs: null } }))
    h.onEvent(event({ type: 'dialog_open', id: '2', dialog: { kind: 'input', title: 'q', placeholder: null, timeoutMs: null } }))
    expect(sent.map((s) => s.text)).toEqual(['api · fix auth: просит разрешение на команду', 'api · fix auth: нужен ответ'])
  })

  it('event checkbox off suppresses sending', () => {
    hub({ events: { turnEnd: false, permission: true, question: true, error: true, loopEnd: true } }).onEvent(event({ type: 'turn_end' }))
    expect(sent).toEqual([])
  })

  it('phone visible or session telegram off suppresses sending', () => {
    hub({}, { isPhoneVisible: () => true } as unknown as RemoteBridge).onEvent(event({ type: 'turn_end' }))
    hub({}, null, false).onEvent(event({ type: 'turn_end' }))
    expect(sent).toEqual([])
  })

  it('missing token suppresses sending', () => {
    const s = settings()
    const h = new NotificationHub(
      () => s,
      new TelegramTokenStore('C:\\tmp', () => Buffer.from(''), () => ''),
      { get: () => null } as never,
      () => null
    )
    h.onEvent(event({ type: 'turn_end' }))
    expect(sent).toEqual([])
  })

  it('notify isError sends error kind, non-error notify does not', () => {
    const h = hub({ chatId: '42' })
    h.onEvent(event({ type: 'notify', message: 'boom', isError: true }))
    h.onEvent(event({ type: 'notify', message: 'info', isError: false }))
    expect(sent).toEqual([{ chatId: '42', text: 'api · fix auth: ошибка' }])
  })

  it('loop stopped sends loopEnd notification with reason', () => {
    hub({ chatId: '42', events: { turnEnd: true, permission: true, question: true, error: true, loopEnd: true } }).onLoopStopped('h1', 'exit')
    expect(sent).toEqual([{ chatId: '42', text: 'api · fix auth: петля завершена (условие выхода выполнено)' }])
  })

  it('loopEnd checkbox off suppresses sending', () => {
    hub({ chatId: '42', events: { turnEnd: true, permission: true, question: true, error: true, loopEnd: false } }).onLoopStopped('h1', 'max')
    expect(sent).toEqual([])
  })

  it('loop stopped: phone visible or session telegram off suppresses sending', () => {
    hub({ chatId: '42' }, { isPhoneVisible: () => true } as unknown as RemoteBridge).onLoopStopped('h1', 'user')
    hub({ chatId: '42' }, null, false).onLoopStopped('h1', 'user')
    expect(sent).toEqual([])
  })
})
