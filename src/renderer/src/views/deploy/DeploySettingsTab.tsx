/** Вкладка настроек подключения внешнего хоста (деплой): сервер из настроек SSH, маппинг
 *  папок проекта на папки сервера, режим деплоя (не загружать / по Ctrl+S / автоматически),
 *  способ отслеживания изменений (вотчер / явные события), удаление файлов на сервере. */
import { useEffect, useState } from 'react'
import { useT } from '../../lib/i18n'
import { useSessionsStore } from '../../stores/sessions'
import { parentTabKey, type ProjectTab } from '../../stores/tabs'
import { useDeployStore } from '../../stores/deploy'
import { DEFAULT_DEPLOY_EXCLUSIONS, withDefaultDeployExclusions } from '../../../../shared/deploy-paths'
import type { DeployMapping, DeployMode, DeployTargetEntry, DeployWatchMode, SshDirEntry, SshServerEntry } from '../../../../shared/ipc-contracts'

type DraftTarget = DeployTargetEntry & { exclusions: string[] }

function emptyDraft(): DraftTarget {
  return {
    id: '',
    name: '',
    serverId: '',
    mappings: [{ local: '', remote: '' }],
    exclusions: [...DEFAULT_DEPLOY_EXCLUSIONS],
    deployMode: 'off',
    watchMode: 'watcher',
    deleteRemote: true
  }
}

function mappingValid(m: DeployMapping): boolean {
  if (!m.remote.startsWith('/')) return false
  if (m.local === '') return true
  const local = m.local.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return local.length > 0 && local.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..')
}

function exclusionValid(e: string): boolean {
  const cleaned = e.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return cleaned.length === 0 || cleaned.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..')
}

function draftValid(draft: DraftTarget): boolean {
  if (draft.serverId.length === 0) return false
  if (!draft.exclusions.every(exclusionValid)) return false
  return draft.mappings.length > 0 && draft.mappings.every(mappingValid)
}

function draftEntry(draft: DraftTarget): DraftTarget {
  return {
    id: draft.id,
    name: draft.name.trim(),
    serverId: draft.serverId,
    mappings: draft.mappings.map((m) => ({
      local: m.local.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      remote: m.remote.trim().replace(/\/+$/g, '') || '/'
    })),
    exclusions: draft.exclusions
      .map((e) => e.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
      .filter((e) => e.length > 0),
    deployMode: draft.deployMode,
    watchMode: draft.watchMode,
    deleteRemote: draft.deleteRemote
  }
}

function parentRemotePath(p: string): string {
  const trimmed = p.replace(/\/+$/, '')
  const slash = trimmed.lastIndexOf('/')
  if (slash <= 0) return '/'
  return trimmed.slice(0, slash)
}

function joinRemotePath(base: string, name: string): string {
  return base === '/' ? `/${name}` : `${base.replace(/\/+$/, '')}/${name}`
}

/** Браузер папок на сервере (SFTP readdir) для выбора remote-пути маппинга. */
function RemoteFolderBrowser({ server, initialPath, onPick, onClose }: {
  server: SshServerEntry
  initialPath: string
  onPick: (path: string) => void
  onClose: () => void
}): React.JSX.Element {
  const t = useT()
  const [path, setPath] = useState(initialPath)
  const [entries, setEntries] = useState<SshDirEntry[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      setLoading(true)
      const result = await window.piwright.sshListDir(server, path)
      if (cancelled) return
      if (result.ok) {
        setEntries(result.entries.filter((e) => e.isDir))
        setError(null)
      } else {
        setError(result.error ?? 'Failed to list directory')
        setEntries([])
      }
      setLoading(false)
    })()
    return () => {
      cancelled = true
    }
  }, [server, path])

  return (
    <div className="ssh-dialog-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="ssh-dialog">
        <div className="ssh-dialog-head">
          <span>{t('Choose folder on server')}</span>
          <span className="spacer" />
          <button className="icon" onClick={onClose}>×</button>
        </div>
        <div className="ssh-dialog-body">
          <div className="ssh-dialog-path">
            <button className="ghost" disabled={path === '/'} onClick={() => setPath(parentRemotePath(path))}>↑</button>
            <input
              value={path}
              onChange={(e) => setPath(e.target.value)}
              placeholder="/var/www/project"
              spellCheck={false}
            />
          </div>
          <div className="ssh-dialog-list">
            {loading && <div className="panel-hint">{t('loading…')}</div>}
            {!loading && error !== null && <div className="ssh-test-result err">{error}</div>}
            {!loading &&
              entries.map((entry) => (
                <button
                  key={entry.name}
                  className="ssh-dialog-entry"
                  onClick={() => setPath(joinRemotePath(path, entry.name))}
                >
                  <span className="ssh-entry-icon">▸</span>
                  {entry.name}
                </button>
              ))}
          </div>
          <div className="ssh-dialog-actions">
            <button className="primary" disabled={loading || !path.startsWith('/')} onClick={() => onPick(path)}>
              {t('Select')}
            </button>
            <button className="ghost" onClick={onClose}>{t('Cancel')}</button>
          </div>
        </div>
      </div>
    </div>
  )
}

export function DeploySettingsTab({ tab }: { tab: ProjectTab }): React.JSX.Element {
  const t = useT()
  const settings = useSessionsStore((s) => s.settings)
  const key = parentTabKey(tab.project)
  const targets = settings?.projectDeployTargets[key] ?? []
  const servers = settings?.sshServers ?? []
  const original = tab.connectionId !== undefined ? targets.find((x) => x.id === tab.connectionId) : undefined

  const [editing, setEditing] = useState<DraftTarget | null>(() =>
    original !== undefined
      ? { ...original, mappings: original.mappings.map((m) => ({ ...m })), exclusions: [...(original.exclusions ?? [])] }
      : (useDeployStore.getState().addEditorPending === key ? emptyDraft() : null)
  )
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [savedFlash, setSavedFlash] = useState(false)
  const [busy, setBusy] = useState(false)
  const [browseIdx, setBrowseIdx] = useState<number | null>(null)

  useEffect(() => {
    useDeployStore.getState().clearAddEditor(key)
    return useDeployStore.subscribe((s, prev) => {
      if (s.addEditorPending !== key || prev.addEditorPending === s.addEditorPending) return
      setEditing(emptyDraft())
      setTestResult(null)
      setSavedFlash(false)
    })
  }, [key])

  if (tab.connectionId !== undefined && original === undefined) {
    return (
      <div className="db-settings-tab">
        <div className="panel-hint">{t('not found')}</div>
      </div>
    )
  }

  if (editing === null) {
    return (
      <div className="db-settings-tab">
        <section className="settings-section">
          <h3>{t('Remote host')}</h3>
          {targets.length === 0 && <div className="panel-hint">{t('No targets yet — add one with the + button above')}</div>}
          {targets.map((target) => (
            <div key={target.id} className="ssh-server-row">
              <span className="ssh-server-name">{target.name}</span>
              <span className="ssh-server-meta">
                {servers.find((s) => s.id === target.serverId)?.name ?? target.serverId} · {target.mappings.length} mapping(s)
              </span>
              <span className="spacer" />
              <button className="ghost" onClick={() => { setEditing({ ...target, mappings: target.mappings.map((m) => ({ ...m })), exclusions: [...(target.exclusions ?? [])] }); setTestResult(null); setSavedFlash(false) }}>{t('Edit')}</button>
              <button
                className="ghost danger"
                onClick={() => {
                  void (async () => {
                    const current = useSessionsStore.getState().settings
                    if (current === null) return
                    const next = await window.piwright.setSettings({
                      projectDeployTargets: { ...current.projectDeployTargets, [key]: (current.projectDeployTargets[key] ?? []).filter((x) => x.id !== target.id) }
                    })
                    useSessionsStore.getState().setSettings(next)
                    void useDeployStore.getState().refresh(key)
                  })()
                }}
              >
                {t('Delete')}
              </button>
            </div>
          ))}
          <button className="ghost" onClick={() => { setEditing(emptyDraft()); setTestResult(null); setSavedFlash(false) }}>+ {t('Add connection')}</button>
        </section>
      </div>
    )
  }

  const save = async (): Promise<void> => {
    if (!draftValid(editing)) return
    const id = editing.id.length > 0 ? editing.id : `dep-${crypto.randomUUID().slice(0, 8)}`
    const entry = draftEntry({ ...editing, id })
    entry.name = editing.name.trim() || (servers.find((s) => s.id === editing.serverId)?.name ?? editing.serverId)
    entry.exclusions = withDefaultDeployExclusions(entry.exclusions)
    setBusy(true)
    try {
      const current = useSessionsStore.getState().settings
      if (current === null) return
      const list = (current.projectDeployTargets[key] ?? []).filter((x) => x.id !== id).concat(entry)
      const next = await window.piwright.setSettings({ projectDeployTargets: { ...current.projectDeployTargets, [key]: list } })
      useSessionsStore.getState().setSettings(next)
      void useDeployStore.getState().refresh(key)
      setTestResult(null)
      setEditing({ ...entry, mappings: entry.mappings.map((m) => ({ ...m })) })
      setSavedFlash(true)
    } finally {
      setBusy(false)
    }
  }

  const test = async (): Promise<void> => {
    if (!draftValid(editing)) return
    setBusy(true)
    setTestResult(null)
    setSavedFlash(false)
    try {
      const result = await window.piwright.deployTest(draftEntry(editing))
      setTestResult({ ok: result.ok, text: result.ok ? t('Connected') : (result.error ?? t('Connection failed')) })
    } catch (err) {
      setTestResult({ ok: false, text: err instanceof Error ? err.message : String(err) })
    } finally {
      setBusy(false)
    }
  }

  const patchMapping = (index: number, patch: Partial<DeployMapping>): void => {
    if (editing === null) return
    setEditing({ ...editing, mappings: editing.mappings.map((m, i) => (i === index ? { ...m, ...patch } : m)) })
  }

  const patchExclusion = (index: number, value: string): void => {
    if (editing === null) return
    setEditing({ ...editing, exclusions: editing.exclusions.map((e, i) => (i === index ? value : e)) })
  }

  return (
    <div className="db-settings-tab">
      <section className="settings-section ssh-edit db-conn-form">
        <h3>{editing.id.length > 0 ? t('Edit connection') : t('New connection')}</h3>
        <div className="ssh-form-grid">
          <label>
            {t('Name')}
            <input value={editing.name} placeholder={t('empty = server name')} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          </label>
          <label>
            {t('SSH server')}
            <select value={editing.serverId} onChange={(e) => setEditing({ ...editing, serverId: e.target.value })}>
              <option value="">{t('Select SSH server')}</option>
              {servers.map((server) => (
                <option key={server.id} value={server.id}>{server.name} ({server.user}@{server.host}:{server.port})</option>
              ))}
            </select>
          </label>
        </div>
        <div className="settings-check" style={{ marginTop: 8 }}>{t('Folder mapping')}</div>
        {editing.mappings.map((mapping, index) => (
          <div key={index} className="ssh-form-grid" style={{ gridTemplateColumns: '1fr 1fr auto', alignItems: 'end', gap: 8 }}>
            <label>
              {t('Local folder')}
              <input
                value={mapping.local}
                placeholder={t('empty = whole project')}
                onChange={(e) => patchMapping(index, { local: e.target.value })}
              />
            </label>
            <label>
              {t('Remote folder')}
              <div className="mapping-remote">
                <input
                  value={mapping.remote}
                  placeholder="/var/www/project"
                  onChange={(e) => patchMapping(index, { remote: e.target.value })}
                />
                <button
                  className="ghost mapping-browse"
                  title={t('Choose folder on server')}
                  disabled={editing.serverId.length === 0}
                  onClick={() => setBrowseIdx(index)}
                >
                  …
                </button>
              </div>
            </label>
            <button
              className="ghost mapping-remove"
              title={t('Remove mapping')}
              disabled={editing.mappings.length === 1}
              onClick={() => setEditing({ ...editing, mappings: editing.mappings.filter((_, i) => i !== index) })}
            >
              ×
            </button>
          </div>
        ))}
        <button className="ghost" onClick={() => setEditing({ ...editing, mappings: [...editing.mappings, { local: '', remote: '' }] })}>
          + {t('Add mapping')}
        </button>
        <div className="settings-check" style={{ marginTop: 8 }}>{t('Exclusions')}</div>
        <div className="panel-hint">{t('Skipped during sync and upload. .git, .idea, .piwright, var are added back on save')}</div>
        {editing.exclusions.map((exclusion, index) => (
          <div key={index} className="ssh-form-grid exclusion-row" style={{ gridTemplateColumns: '1fr auto', alignItems: 'end', gap: 8 }}>
            <label>
              {t('Local path')}
              <input
                value={exclusion}
                placeholder={t('e.g. var/cache or config/local.yml')}
                onChange={(e) => patchExclusion(index, e.target.value)}
              />
            </label>
            <button
              className="ghost mapping-remove"
              title={t('Remove exclusion')}
              onClick={() => setEditing({ ...editing, exclusions: editing.exclusions.filter((_, i) => i !== index) })}
            >
              ×
            </button>
          </div>
        ))}
        <button className="ghost" onClick={() => setEditing({ ...editing, exclusions: [...editing.exclusions, ''] })}>
          + {t('Add exclusion')}
        </button>
        <div className="settings-check" style={{ marginTop: 8 }}>{t('Deployment')}</div>
        <div className="ssh-form-grid">
          <label>
            {t('Upload changes')}
            <select
              value={editing.deployMode}
              onChange={(e) => setEditing({ ...editing, deployMode: e.target.value as DeployMode })}
            >
              <option value="off">{t('Do not upload')}</option>
              <option value="save">{t('Upload on save (Ctrl+S)')}</option>
              <option value="auto">{t('Upload automatically')}</option>
            </select>
          </label>
          {editing.deployMode === 'auto' && (
            <label>
              {t('Change detection')}
              <select
                value={editing.watchMode}
                onChange={(e) => setEditing({ ...editing, watchMode: e.target.value as DeployWatchMode })}
              >
                <option value="watcher">{t('Watch project files')}</option>
                <option value="events">{t('Explicit events only')}</option>
              </select>
            </label>
          )}
        </div>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={editing.deleteRemote}
            onChange={(e) => setEditing({ ...editing, deleteRemote: e.target.checked })}
          />
          {t('Delete removed files on server')}
        </label>
        {testResult !== null && <div className={`ssh-test-result ${testResult.ok ? 'ok' : 'err'}`}>{testResult.text}</div>}
        {savedFlash && <div className="ssh-test-result ok">{t('Connection saved')}</div>}
        {browseIdx !== null && editing.serverId.length > 0 && servers.find((s) => s.id === editing.serverId) !== undefined && (
          <RemoteFolderBrowser
            server={servers.find((s) => s.id === editing.serverId)!}
            initialPath={editing.mappings[browseIdx]?.remote.startsWith('/') === true ? editing.mappings[browseIdx].remote : '/'}
            onPick={(p) => {
              patchMapping(browseIdx, { remote: p })
              setBrowseIdx(null)
            }}
            onClose={() => setBrowseIdx(null)}
          />
        )}
        <div className="ssh-edit-actions">
          <button className="primary" disabled={!draftValid(editing) || busy} onClick={() => void save()}>
            {t('Save connection')}
          </button>
          <button disabled={!draftValid(editing) || busy} onClick={() => void test()}>{t('Test connection')}</button>
          <button
            className="ghost"
            onClick={() => {
              setTestResult(null)
              setSavedFlash(false)
              if (tab.connectionId !== undefined && original !== undefined) setEditing({ ...original, mappings: original.mappings.map((m) => ({ ...m })), exclusions: [...(original.exclusions ?? [])] })
              else setEditing(null)
            }}
          >
            {t('Cancel')}
          </button>
        </div>
      </section>
    </div>
  )
}
