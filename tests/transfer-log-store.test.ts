import { describe, expect, it, beforeEach } from 'vitest'
import { useTransferLogStore } from '../src/renderer/src/stores/transfer-log'
import { useTerminalStore } from '../src/renderer/src/stores/terminal'
import { useGitLogStore } from '../src/renderer/src/stores/gitlog'
import { useGitLabStore } from '../src/renderer/src/stores/gitlab'
import type { DeployJournalEntry } from '../src/shared/ipc-contracts'

/** Док «Журнал передачи файлов»: кольцевой буфер записей, авто-открытие по ошибке автозагрузки,
 *  эксклюзивность с терминалом и Историей Git (GitLab правого рельса не закрывает). */

const entry = (over: Partial<DeployJournalEntry> = {}): DeployJournalEntry => ({
  ts: Date.now(),
  project: 'proj',
  target: 'prod',
  op: 'upload',
  localPath: 'D:/tmp/proj/a.txt',
  remotePath: '/var/www/a.txt',
  ok: true,
  error: null,
  source: 'auto',
  ...over
})

describe('transfer log store', () => {
  beforeEach(() => {
    useTransferLogStore.setState({ open: false, height: 300, entries: [], filter: 'all' })
    useTerminalStore.setState({ open: false })
    useGitLogStore.setState({ open: false })
    useGitLabStore.setState({ open: false })
  })

  it('addEntry appends and caps the buffer at 1000', () => {
    const s = useTransferLogStore.getState()
    for (let i = 0; i < 1005; i++) s.addEntry(entry({ ts: i }))
    const { entries } = useTransferLogStore.getState()
    expect(entries).toHaveLength(1000)
    expect(entries[0].ts).toBe(5)
    expect(entries[999].ts).toBe(1004)
  })

  it('auto-upload error opens the dock, success and manual errors do not', () => {
    const s = useTransferLogStore.getState()
    s.addEntry(entry({ ok: true }))
    expect(useTransferLogStore.getState().open).toBe(false)
    s.addEntry(entry({ ok: false, error: 'boom', source: 'manual' }))
    expect(useTransferLogStore.getState().open).toBe(false)
    s.addEntry(entry({ ok: false, error: 'boom', source: 'auto' }))
    expect(useTransferLogStore.getState().open).toBe(true)
  })

  it('openDock closes terminal and git log, gitlab stays open', () => {
    useTerminalStore.setState({ open: true })
    useGitLogStore.setState({ open: true })
    useGitLabStore.setState({ open: true })
    useTransferLogStore.getState().openDock()
    expect(useTransferLogStore.getState().open).toBe(true)
    expect(useTerminalStore.getState().open).toBe(false)
    expect(useGitLogStore.getState().open).toBe(false)
    expect(useGitLabStore.getState().open).toBe(true)
  })

  it('toggleOpen closes other dock panels when opening, keeps them when closing', () => {
    useTerminalStore.setState({ open: true })
    useTransferLogStore.getState().toggleOpen()
    expect(useTransferLogStore.getState().open).toBe(true)
    expect(useTerminalStore.getState().open).toBe(false)
    useGitLogStore.setState({ open: true })
    useTransferLogStore.getState().toggleOpen()
    expect(useTransferLogStore.getState().open).toBe(false)
    expect(useGitLogStore.getState().open).toBe(true)
  })

  it('setFilter switches between all/errors/success', () => {
    const s = useTransferLogStore.getState()
    s.addEntry(entry({ ok: true }))
    s.addEntry(entry({ ok: false, error: 'x' }))
    s.setFilter('errors')
    expect(useTransferLogStore.getState().filter).toBe('errors')
    s.clear()
    expect(useTransferLogStore.getState().entries).toHaveLength(0)
  })
})
