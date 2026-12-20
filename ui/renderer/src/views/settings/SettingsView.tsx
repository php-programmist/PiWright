import { useEffect, useRef, useState } from 'react'
import { ModelsTab } from './ModelsTab'
import { SshTab } from './SshTab'
import { KanbanThemeSection } from './KanbanThemeSection'
import { useKanbanThemeStore } from '../../stores/kanban-theme'
import { useSessionsStore } from '../../stores/sessions'
import { useT } from '../../lib/i18n'
import { previewSound } from '../../lib/sounds'
import { isWindows } from '../../lib/platform'
import { canReveal } from '../../api/web'
import { KANBAN_BUILTIN_THEMES } from '../../../../shared/kanban-theme'
import type { TFunc } from '../../lib/i18n'
import type { NotificationSounds, ProjectEntry, Settings, Theme, UiLanguage } from '../../../../shared/ipc-contracts'
import type { GlabProbeResult } from '../../../../shared/glab-probe'
import {
  advancedFlag,
  advancedProjectKey,
  clearProjectAdvanced,
  withAdvancedOverride,
  withGitlabSoundsOverride,
  withKanbanThemeOverride,
  type AdvancedKey
} from '../../../../shared/advanced'

const AUTOSAVE_DEBOUNCE_MS = 500

/** Опрос статуса remote-моста: первый — после автосейва, дальше — пока сервер не поднялся. */
const REMOTE_STATUS_FIRST_MS = 1200
const REMOTE_STATUS_POLL_MS = 3000
const REMOTE_STATUS_RETRY_MS = 300

const CHAT_FONT_SIZES = [12, 13, 14, 16, 18]

type Tab = 'general' | 'ssh' | 'appearance' | 'notifications' | 'models' | 'advanced'

const TABS: { id: Tab; key: string }[] = [
  { id: 'general', key: 'General' },
  { id: 'ssh', key: 'SSH' },
  { id: 'appearance', key: 'Appearance' },
  { id: 'notifications', key: 'Notifications' },
  { id: 'models', key: 'Models' },
  { id: 'advanced', key: 'Advanced features' }
]

export function SettingsView(): React.JSX.Element {
  const settings = useSessionsStore((s) => s.settings)
  const project = useSessionsStore((s) => s.settingsProject)
  const closeSettings = useSessionsStore((s) => s.closeSettings)
  const t = useT()

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') closeSettings()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeSettings])

  return (
    <div
      className="settings-modal-overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeSettings()
      }}
    >
      <div className="settings-modal">
        {settings === null ? (
          <div className="settings-body">
            <div className="panel-hint">{t('loading…')}</div>
          </div>
        ) : (
          <SettingsForm
            key={project !== null ? advancedProjectKey(project) : 'global'}
            settings={settings}
            project={project}
            onClose={closeSettings}
          />
        )}
      </div>
    </div>
  )
}

function SettingsForm({ settings, project, onClose }: { settings: Settings; project: ProjectEntry | null; onClose: () => void }): React.JSX.Element {
  const projectMode = project !== null
  const projectFileBacked = projectMode && (project.kind === 'native' || project.kind === 'wsl')
  const kanbanTab = projectFileBacked && advancedFlag(settings, project, 'kanbanEnabled')
  const gitlabTab = projectFileBacked && advancedFlag(settings, project, 'gitlabEnabled')
  const [tab, setTab] = useState<Tab>(projectMode ? 'advanced' : 'general')
  const [draft, setDraft] = useState<Settings>(settings)
  const [saved, setSaved] = useState(false)
  const dirtyRef = useRef(false)
  const t = useT()

  useEffect(() => {
    if (tab === 'appearance' && projectFileBacked && !kanbanTab) setTab('advanced')
    else if (tab === 'notifications' && projectFileBacked && !gitlabTab) setTab('advanced')
  }, [tab, projectFileBacked, kanbanTab, gitlabTab])

  useEffect(() => {
    if (!dirtyRef.current) return
    const timer = setTimeout(async () => {
      dirtyRef.current = false
      const next = await window.piwright.setSettings(draft)
      useSessionsStore.getState().setSettings(next)
      setSaved(true)
      setTimeout(() => setSaved(false), 1500)
    }, AUTOSAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [draft])

  const update = (patch: Partial<Settings>): void => {
    dirtyRef.current = true
    setDraft({ ...draft, ...patch })
  }

  const hasOverrides =
    project !== null &&
    (Object.keys(settings.projectAdvanced[advancedProjectKey(project)] ?? {}).length > 0 ||
      settings.projectKanbanTheme[advancedProjectKey(project)] !== undefined ||
      settings.projectGitlabSounds[advancedProjectKey(project)] !== undefined)

  const toggleProject = (key: AdvancedKey, checked: boolean): void => {
    if (project === null) return
    const current = useSessionsStore.getState().settings
    if (current === null) return
    void window.piwright.setSettings({
      projectAdvanced: withAdvancedOverride(current, project, key, checked)
    }).then((next) => useSessionsStore.getState().setSettings(next))
  }

  const syncProject = (): void => {
    if (project === null) return
    const current = useSessionsStore.getState().settings
    if (current === null) return
    const key = advancedProjectKey(project)
    const kanbanTheme = { ...current.projectKanbanTheme }
    delete kanbanTheme[key]
    const gitlabSounds = { ...current.projectGitlabSounds }
    delete gitlabSounds[key]
    void window.piwright.setSettings({
      projectAdvanced: clearProjectAdvanced(current, project),
      projectKanbanTheme: kanbanTheme,
      projectGitlabSounds: gitlabSounds
    }).then((next) => useSessionsStore.getState().setSettings(next))
  }

  return (
    <>
      <header className="settings-head">
        <span>{t('Settings')}</span>
        {saved && <span className="saved">{t('saved')}</span>}
        <span className="spacer" />
        {canReveal && !projectMode && (
          <button className="ghost" onClick={() => void window.piwright.revealSettings()}>
            {t('Open configuration file')}
          </button>
        )}
        <button className="settings-close" title={t('Close settings')} onClick={onClose}>×</button>
      </header>
      <div className="settings-body">
        <nav className="settings-nav">
          {(projectMode
            ? TABS.filter((tb) => tb.id === 'advanced' || (tb.id === 'appearance' && kanbanTab) || (tb.id === 'notifications' && gitlabTab))
            : TABS
          ).map((tb) => (
            <button key={tb.id} className={tb.id === tab ? 'current' : ''} onClick={() => setTab(tb.id)}>
              {t(tb.key)}
            </button>
          ))}
        </nav>
        <div className="settings-content">
          {tab === 'ssh' && <SshTab draft={draft} update={update} />}
          {tab === 'general' && (
            <>
              <section className="settings-section">
                <h3>{t('Chat')}</h3>
                <label>
                  {t('Send message with')}
                  <select
                    value={draft.sendOnEnter ? 'enter' : 'ctrlEnter'}
                    onChange={(e) => update({ sendOnEnter: e.target.value === 'enter' })}
                  >
                    <option value="enter">{t('Enter (Shift+Enter — newline)')}</option>
                    <option value="ctrlEnter">Ctrl+Enter</option>
                  </select>
                </label>
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={draft.autoCopySelection}
                    onChange={(e) => update({ autoCopySelection: e.target.checked })}
                  />
                  {t('Automatically copy selected text in chat')}
                </label>
                <label>
                  {t('Interface language')}
                  <select
                    value={draft.language}
                    onChange={(e) => update({ language: e.target.value as UiLanguage })}
                  >
                    <option value="en">English</option>
                    <option value="ru">Русский</option>
                  </select>
                </label>
              </section>
              <section className="settings-section">
                <h3>{isWindows ? 'Windows' : 'Linux'}</h3>
                <label>
                  {t('Pi path')}
                  <input
                    value={draft.piPathNative}
                    placeholder={isWindows ? 'Авто (%USERPROFILE%\.pi\agent\bin\pi.cmd)' : t('Auto (~/.local/bin/pi)')}
                    onChange={(e) => update({ piPathNative: e.target.value })}
                  />
                </label>
              </section>
              <section className="settings-section">
                <h3>{t('Launch')}</h3>
                <label>
                  {t('Extra pi args')}
                  <input
                    value={draft.piExtraArgs}
                    placeholder="--no-extensions -e C:\path\to\ext"
                    onChange={(e) => update({ piExtraArgs: e.target.value })}
                  />
                </label>
                <label>
                  {t('Update feed URL')}
                  <input
                    value={draft.updateUrl}
                    placeholder={t('https://server/updates/ (empty = off)')}
                    onChange={(e) => update({ updateUrl: e.target.value })}
                  />
                </label>
              </section>
              <section className="settings-section">
                <h3>{t('Remote (phone browser)')}</h3>
                <label className="settings-check">
                  <input
                    type="checkbox"
                    checked={draft.notifications.remote.enabled}
                    onChange={(e) =>
                      update({
                        notifications: { ...draft.notifications, remote: { ...draft.notifications.remote, enabled: e.target.checked } }
                      })
                    }
                  />
                  {t('Enable remote bridge (sessions are shared on the LAN)')}
                </label>
                {draft.notifications.remote.enabled && <RemotePortField draft={draft} update={update} />}
                {draft.notifications.remote.enabled && <RemoteStaticPinField draft={draft} update={update} />}
                <RemoteStatus draft={draft} />
              </section>
              {isWindows && (
                <section className="settings-section">
                  <h3>WSL</h3>
                  <label>
                    {t('Distro')}
                    <input
                      value={draft.wslDistro}
                      placeholder={t('Auto (first distro)')}
                      onChange={(e) => update({ wslDistro: e.target.value })}
                    />
                  </label>
                  <label>
                    {t('Pi path')}
                    <input
                      value={draft.piPathWsl}
                      placeholder={t('Auto (command -v pi)')}
                      onChange={(e) => update({ piPathWsl: e.target.value })}
                    />
                  </label>
                </section>
              )}
            </>
          )}
          {tab === 'appearance' && projectFileBacked && project !== null && (
            <ProjectKanbanThemeSection project={project} />
          )}
          {tab === 'appearance' && !projectMode && (
            <>
              <section className="settings-section">
                <h3>{t('Chat toolbar')}</h3>
                <label>
                  {t('Model / thinking selectors and Stop button')}
                  <select
                    value={draft.selectorPlacement}
                    onChange={(e) => update({ selectorPlacement: e.target.value as 'top' | 'bottom' })}
                  >
                    <option value="top">{t('Top — in the chat header')}</option>
                    <option value="bottom">{t('Bottom — above the message input')}</option>
                  </select>
                </label>
              </section>
              <section className="settings-section">
                <h3>{t('Theme')}</h3>
                <label>
                  {t('Color theme')}
                  <select value={draft.theme} onChange={(e) => update({ theme: e.target.value as Theme })}>
                    <option value="dark">{t('Dark')}</option>
                    <option value="light">{t('Light')}</option>
                  </select>
                </label>
                <label>
                  {t('Chat font size')}
                  <select
                    value={String(draft.chatFontSize)}
                    onChange={(e) => update({ chatFontSize: Number(e.target.value) })}
                  >
                    {CHAT_FONT_SIZES.map((size) => (
                      <option key={size} value={String(size)}>
                        {size} px
                      </option>
                    ))}
                  </select>
                </label>
              </section>
              {draft.kanbanEnabled && <KanbanThemeSection draft={draft} update={update} />}
            </>
          )}
          {tab === 'notifications' && projectFileBacked && project !== null && (
            <ProjectGitlabSoundsSection project={project} settings={settings} />
          )}
          {tab === 'notifications' && !projectMode && (
            <NotificationsTab
              draft={draft}
              update={update}
              gitlabSounds={draft.gitlabEnabled || Object.values(draft.projectAdvanced).some((override) => override.gitlabEnabled === true)}
            />
          )}
          {tab === 'models' && <ModelsTab />}
          {tab === 'advanced' && (
            <AdvancedFeatures
              values={projectMode && project !== null ? {
                loopsEnabled: advancedFlag(settings, project, 'loopsEnabled'),
                loopCloseSession: advancedFlag(settings, project, 'loopCloseSession'),
                kanbanEnabled: advancedFlag(settings, project, 'kanbanEnabled'),
                dbSqlPreview: advancedFlag(settings, project, 'dbSqlPreview'),
                backgroundSessions: advancedFlag(settings, project, 'backgroundSessions'),
                autoSessionRename: advancedFlag(settings, project, 'autoSessionRename'),
                handoffEnabled: advancedFlag(settings, project, 'handoffEnabled'),
                gitlabEnabled: advancedFlag(settings, project, 'gitlabEnabled'),
                gitlabAgentMerge: advancedFlag(settings, project, 'gitlabAgentMerge'),
                gitlabCheckoutDiff: advancedFlag(settings, project, 'gitlabCheckoutDiff')
              } : {
                loopsEnabled: draft.loopsEnabled,
                loopCloseSession: draft.loopCloseSession,
                kanbanEnabled: draft.kanbanEnabled,
                dbSqlPreview: draft.dbSqlPreview,
                backgroundSessions: draft.backgroundSessions,
                autoSessionRename: draft.autoSessionRename,
                handoffEnabled: draft.handoffEnabled,
                gitlabEnabled: draft.gitlabEnabled,
                gitlabAgentMerge: draft.gitlabAgentMerge,
                gitlabCheckoutDiff: draft.gitlabCheckoutDiff
              }}
              project={project}
              onToggle={projectMode ? toggleProject : (key, checked) => update({ [key]: checked })}
              numbers={projectMode ? null : {
                grace: draft.notifications.backgroundGraceMinutes,
                idle: draft.idleProcessMinutes,
                onGrace: (n) => update({ notifications: { ...draft.notifications, backgroundGraceMinutes: n } }),
                onIdle: (n) => update({ idleProcessMinutes: n })
              }}
              sync={projectMode ? { disabled: !hasOverrides, run: syncProject } : null}
            />
          )}
        </div>
      </div>
    </>
  )
}

function ProjectKanbanThemeSection({ project }: { project: ProjectEntry }): React.JSX.Element {
  const t = useT()
  const key = advancedProjectKey(project)
  const settings = useSessionsStore((s) => s.settings)
  const custom = useKanbanThemeStore((s) => s.projectCustom[key])
  const loaded = useKanbanThemeStore((s) => s.projectLoaded[key] === true)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    if (!loaded) void useKanbanThemeStore.getState().loadProject(project)
  }, [loaded, project])

  if (settings === null) return <></>
  const selected = settings.projectKanbanTheme[key] ?? settings.kanbanTheme
  const themes = [...KANBAN_BUILTIN_THEMES, ...(custom ?? [])]

  const select = (id: string): void => {
    const current = useSessionsStore.getState().settings
    if (current === null) return
    void window.piwright.setSettings({
      projectKanbanTheme: withKanbanThemeOverride(current.projectKanbanTheme, project, id, current.kanbanTheme)
    }).then((next) => useSessionsStore.getState().setSettings(next))
  }

  const importThemes = async (): Promise<void> => {
    const result = await useKanbanThemeStore.getState().importThemes(project)
    if (result === null) return
    if (result.error === 'cancelled') return
    setMessage(result.ok ? t('{imported} imported, {skipped} replaced', { imported: result.imported, skipped: result.skipped }) : result.error ?? '')
  }

  const exportTheme = async (id: string): Promise<void> => {
    const path = await useKanbanThemeStore.getState().exportTheme(id, project)
    setMessage(path === null ? useKanbanThemeStore.getState().error ?? '' : path)
  }

  const removeTheme = async (id: string): Promise<void> => {
    await useKanbanThemeStore.getState().remove(id, project)
    const current = useSessionsStore.getState().settings
    if (current !== null && current.projectKanbanTheme[key] === id) {
      const map = { ...current.projectKanbanTheme }
      delete map[key]
      void window.piwright.setSettings({ projectKanbanTheme: map }).then((next) => useSessionsStore.getState().setSettings(next))
    }
    setMessage(t('Theme deleted'))
  }

  return (
    <section className="settings-section">
      <h3>{t('Kanban theme')}</h3>
      <div className="kanban-theme-list">
        {themes.map((theme) => (
          <div key={theme.id} className={theme.id === selected ? 'kanban-theme current' : 'kanban-theme'}>
            <label className="kanban-theme-pick">
              <input
                type="radio"
                name="kanban-theme"
                checked={theme.id === selected}
                onChange={() => select(theme.id)}
              />
              <span className="kanban-theme-preview" style={{ background: theme.columnTint, borderColor: theme.columnBorder }}>
                <span className="kanban-theme-stripe" style={{ background: theme.accents[0] }} />
                <span className="kanban-theme-card" style={{ background: theme.cardTint, borderColor: theme.cardBorder }}>
                  <span className="kanban-theme-dot" style={{ background: theme.accents[1 % theme.accents.length] }} />
                  <span className="kanban-theme-badge" style={{ color: theme.badge }}>💬 3</span>
                </span>
              </span>
              <span className="kanban-theme-name">{theme.name}</span>
            </label>
            <span className="spacer" />
            <button className="ghost" onClick={() => void exportTheme(theme.id)}>{t('Export')}</button>
            {KANBAN_BUILTIN_THEMES.every((builtin) => builtin.id !== theme.id) && (
              <button className="ghost" onClick={() => void removeTheme(theme.id)}>{t('Delete')}</button>
            )}
          </div>
        ))}
      </div>
      <div className="settings-row">
        <button className="ghost" onClick={() => void importThemes()}>{t('Import theme (JSON)…')}</button>
        <button className="ghost" onClick={() => void exportTheme('*')} disabled={(custom ?? []).length === 0}>
          {t('Export all (JSON)')}
        </button>
        {message !== null && <span className="kanban-theme-message">{message}</span>}
      </div>
      <div className="panel-hint">
        {t("A theme sets column accents and card tinting. Custom themes live in the project's .piwright/kanban-themes.json; import accepts a single theme, an array of themes, or { version, themes }.")}
      </div>
    </section>
  )
}

function ProjectGitlabSoundsSection({ project, settings }: { project: ProjectEntry; settings: Settings }): React.JSX.Element {
  const t = useT()
  const key = advancedProjectKey(project)
  const current = settings.projectGitlabSounds[key] ?? settings.notifications.sounds
  const [values, setValues] = useState({ pipelineSuccess: current.pipelineSuccess, pipelineFailure: current.pipelineFailure })
  const dirtyRef = useRef(false)

  useEffect(() => {
    if (!dirtyRef.current) return
    const timer = setTimeout(() => {
      dirtyRef.current = false
      const live = useSessionsStore.getState().settings
      if (live === null) return
      void window.piwright.setSettings({
        projectGitlabSounds: withGitlabSoundsOverride(live.projectGitlabSounds, project, values, live.notifications.sounds)
      }).then((next) => useSessionsStore.getState().setSettings(next))
    }, AUTOSAVE_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [values, project])

  const updateValue = (patch: { pipelineSuccess?: string; pipelineFailure?: string }): void => {
    dirtyRef.current = true
    setValues((prev) => ({ ...prev, ...patch }))
  }

  const browseSound = async (field: 'pipelineSuccess' | 'pipelineFailure'): Promise<void> => {
    const res = await window.piwright.soundsChoose()
    if (res.ok && res.path.length > 0) updateValue({ [field]: res.path })
    else if (!res.ok && res.error !== null) window.alert(res.error)
  }

  const soundField = (field: 'pipelineSuccess' | 'pipelineFailure', label: string): React.JSX.Element => (
    <label key={field}>
      {t(label)}
      <span className="sound-row">
        <input
          value={values[field]}
          placeholder={t('empty = off (wav / aif / aiff / au)')}
          onChange={(e) => updateValue({ [field]: e.target.value })}
        />
        <button className="ghost" title={t('Choose audio file')} onClick={() => void browseSound(field)}>
          …
        </button>
        <button
          className="ghost"
          title={t('Play sound')}
          disabled={values[field].trim().length === 0}
          onClick={() => previewSound(values[field])}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden style={{ display: 'block' }}>
            <path d="M8 5v14l11-7z" />
          </svg>
        </button>
      </span>
    </label>
  )

  return (
    <section className="settings-section">
      <h3>{t('GitLab')}</h3>
      {soundField('pipelineSuccess', 'Pipeline succeeded')}
      {soundField('pipelineFailure', 'Pipeline failed')}
    </section>
  )
}

const LOOPS_EXPLANATION =
  'The loop repeats the same prompt in a new session after each turn. Tick the “Loop” checkbox next to the input field, write an exit condition and send the prompt: after each turn the condition is checked — if it is not met, the next iteration starts (20 by default, the limit can be changed on the fly) in a new session named “name (2)”, “name (3)”… The loop stops when the agent reports that the condition is met, a turn passes without tool calls, the limit is exhausted, or 3 iterations in a row start faster than 10 seconds. Useful for long multi-step tasks — working through a task list, refactoring in chunks, iterative debugging: each iteration starts with a clean context and the same prompt.'

const KANBAN_EXPLANATION =
  'The extension adds kanban board tools to the agent: pick up a task, create and move cards, leave a comment with links to the session and commits. Boards are stored in .piwright/kanban at the root of the main repository (worktree sessions see a single board) and are committed together with the code; attachments go to .piwright/kanban/attachments (not committed to git).'

const BACKGROUND_SESSIONS_EXPLANATION =
  'Sessions run in a separate background daemon: they keep working after the app is closed and survive its restart, and the “Stop session” buttons become available. When off, sessions live in the app process (as in 0.5.0) and stop together with it, and the stop buttons are hidden. New sessions pick up the toggle immediately; a restart is recommended after switching.'

const AUTO_SESSION_RENAME_EXPLANATION =
  'When enabled, the first prompt of a new session asks the model for a 2–3 word title and renames the session. When off, the session keeps its default title until you rename it. Manual rename and the agent rename_session tool stay available.'

const HANDOFF_EXPLANATION =
  'When enabled, the chat header shows a handoff button and new sessions get the handoff tool, which opens a linked session with a prompt. When off, the button is hidden and the tool is not loaded. A session that is already running keeps the tool until it restarts.'

const GITLAB_EXPLANATION =
  'Uses the glab binary on the project backend (native, WSL, or SSH). PiWright does not store a token or a host; glab takes the host from the git remote. While this is off, there is no GitLab dock icon and new sessions do not get GitLab tools.'

const GITLAB_MERGE_EXPLANATION =
  'Lets the agent merge merge requests. The Merge button on the merge request tab does not depend on this checkbox. The tool is added only to new sessions, and only while GitLab is enabled.'

const GITLAB_CHECKOUT_DIFF_EXPLANATION =
  'Checks out the merge request branch in this repository with glab mr checkout. Does not use a worktree and does not clean or stash local changes. Diff runs glab mr diff --color never and opens each file in the diff view. Shown only while GitLab is enabled. Can be overridden per project.'

function AdvancedFeatures({
  values,
  project,
  onToggle,
  numbers,
  sync
}: {
  values: Record<AdvancedKey, boolean>
  project: ProjectEntry | null
  onToggle: (key: AdvancedKey, checked: boolean) => void
  numbers: {
    grace: number
    idle: number
    onGrace: (n: number) => void
    onIdle: (n: number) => void
  } | null
  sync: { disabled: boolean; run: () => void } | null
}): React.JSX.Element {
  const t = useT()
  return (
    <>
      {sync !== null && (
        <section className="settings-section">
          <button className="ghost" disabled={sync.disabled} onClick={sync.run}>
            {t('Sync with global')}
          </button>
        </section>
      )}
      <section className="settings-section">
        <h3>{t('Loops')}</h3>
        <label className="settings-check">
          <input type="checkbox" checked={values.loopsEnabled} onChange={(e) => onToggle('loopsEnabled', e.target.checked)} />
          {t('Enable loops (the Loop checkbox near the prompt field and in Remote)')}
          <Hint text={t(LOOPS_EXPLANATION)} />
        </label>
        {values.loopsEnabled && (
          <label className="settings-check">
            <input type="checkbox" checked={values.loopCloseSession} onChange={(e) => onToggle('loopCloseSession', e.target.checked)} />
            {t('Close the session after the loop cycle ends')}
            <Hint text={t('When enabled, the parent session tab closes as soon as the loop opens its next iteration')} />
          </label>
        )}
      </section>
      <section className="settings-section">
        <h3>{t('Kanban')}</h3>
        <label className="settings-check">
          <input type="checkbox" checked={values.kanbanEnabled} onChange={(e) => onToggle('kanbanEnabled', e.target.checked)} />
          {t('Enable kanban boards (agent tools and the boards panel)')}
          <Hint text={t(KANBAN_EXPLANATION)} />
        </label>
      </section>
      <section className="settings-section">
        <h3>{t('GitLab')}</h3>
        <label className="settings-check">
          <input type="checkbox" checked={values.gitlabEnabled} onChange={(e) => onToggle('gitlabEnabled', e.target.checked)} />
          {t('Enable GitLab (merge requests and pipelines via glab)')}
          <Hint text={t(GITLAB_EXPLANATION)} />
        </label>
        {values.gitlabEnabled && (
          <GlabProbeStatus
            key={project === null ? 'window' : `${project.kind}\0${project.dir}\0${project.serverId ?? ''}`}
            project={project}
          />
        )}
        {values.gitlabEnabled && (
          <label className="settings-check">
            <input type="checkbox" checked={values.gitlabAgentMerge} onChange={(e) => onToggle('gitlabAgentMerge', e.target.checked)} />
            {t('Let the agent merge merge requests')}
            <Hint text={t(GITLAB_MERGE_EXPLANATION)} />
          </label>
        )}
        {values.gitlabEnabled && (
          <label className="settings-check">
            <input type="checkbox" checked={values.gitlabCheckoutDiff} onChange={(e) => onToggle('gitlabCheckoutDiff', e.target.checked)} />
            {t('Checkout merge requests and view their diffs')}
            <Hint text={t(GITLAB_CHECKOUT_DIFF_EXPLANATION)} />
          </label>
        )}
      </section>
      <section className="settings-section">
        <h3>{t('Database')}</h3>
        <label className="settings-check">
          <input type="checkbox" checked={values.dbSqlPreview} onChange={(e) => onToggle('dbSqlPreview', e.target.checked)} />
          {t('Show SQL preview before applying table changes')}
          <Hint text={t('When enabled, the green arrow button opens a preview of the generated INSERT/UPDATE/DELETE statements before they run')} />
        </label>
      </section>
      <section className="settings-section">
        <h3>{t('Background sessions')}</h3>
        <label className="settings-check">
          <input type="checkbox" checked={values.backgroundSessions} onChange={(e) => onToggle('backgroundSessions', e.target.checked)} />
          {t('Run sessions in the background daemon')}
          <Hint text={t(BACKGROUND_SESSIONS_EXPLANATION)} />
        </label>
        {numbers !== null && values.backgroundSessions && (
          <>
            <label>
              {t('Grace before stopping a background session, min')}
              <input
                type="number"
                min={0}
                max={1440}
                value={numbers.grace}
                onChange={(e) => {
                  const n = Number(e.target.value)
                  if (Number.isFinite(n)) numbers.onGrace(Math.min(1440, Math.max(0, Math.round(n))))
                }}
              />
            </label>
            <p className="settings-hint">
              {t('After a background turn or dialog the agent waits this long, then its process is stopped. 0 — stop right after the notification.')}
            </p>
          </>
        )}
      </section>
      <section className="settings-section">
        <h3>{t('Sessions')}</h3>
        <label className="settings-check">
          <input type="checkbox" checked={values.autoSessionRename} onChange={(e) => onToggle('autoSessionRename', e.target.checked)} />
          {t('Automatic session titles')}
          <Hint text={t(AUTO_SESSION_RENAME_EXPLANATION)} />
        </label>
        <label className="settings-check">
          <input type="checkbox" checked={values.handoffEnabled} onChange={(e) => onToggle('handoffEnabled', e.target.checked)} />
          {t('Session handoff')}
          <Hint text={t(HANDOFF_EXPLANATION)} />
        </label>
      </section>
      {numbers !== null && (
        <section className="settings-section">
          <h3>{t('Idle session process')}</h3>
          <label>
            {t('Stop the pi process after idle, min')}
            <input
              type="number"
              min={0}
              max={1440}
              value={numbers.idle}
              onChange={(e) => {
                const n = Number(e.target.value)
                if (Number.isFinite(n)) numbers.onIdle(Math.min(1440, Math.max(0, Math.round(n))))
              }}
            />
          </label>
          <p className="settings-hint">
            {t('After a turn ends and the session is idle, the pi process stops after this many minutes if no new prompt arrives and no background subagents are running. The tab and transcript stay; the next prompt starts the process again. 0 — stop right after the turn.')}
          </p>
        </section>
      )}
    </>
  )
}

/** Иконка «?» с тултипом: поповер позиционируется fixed, чтобы не обрезался скроллом модалки настроек. */
function Hint({ text }: { text: string }): React.JSX.Element {
  const [anchor, setAnchor] = useState<{ x: number; y: number; above: boolean } | null>(null)

  const show = (el: HTMLElement): void => {
    const rect = el.getBoundingClientRect()
    const above = rect.bottom + 240 > window.innerHeight && rect.top > 240
    setAnchor({ x: rect.left + rect.width / 2, y: above ? rect.top : rect.bottom, above })
  }

  const half = anchor === null ? 0 : Math.min(210, (window.innerWidth - 24) / 2)
  const left = anchor === null ? 0 : Math.min(Math.max(anchor.x, half + 12), window.innerWidth - 12 - half)

  return (
    <span
      className="hint-icon"
      onMouseEnter={(e) => show(e.currentTarget)}
      onMouseLeave={() => setAnchor(null)}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
    >
      ?
      {anchor !== null && (
        <span className={anchor.above ? 'hint-popover above' : 'hint-popover'} style={{ left, top: anchor.y }}>
          {text}
        </span>
      )}
    </span>
  )
}

function GlabProbeStatus({ project }: { project: ProjectEntry | null }): React.JSX.Element {
  const t = useT()
  const [result, setResult] = useState<GlabProbeResult | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    void window.piwright.gitlabProbe(project).then(
      (next) => {
        if (!cancelled) setResult(next)
      },
      () => {
        if (!cancelled) setFailed(true)
      }
    )
    return () => {
      cancelled = true
    }
  }, [project])

  if (failed) return <div className="settings-error" data-testid="glab-probe">{t('Could not check glab.')}</div>
  if (result === null) return <div className="settings-hint" data-testid="glab-probe">{t('Checking glab…')}</div>
  return (
    <div className={result.error !== null ? 'settings-error glab-probe' : 'settings-hint glab-probe'} data-testid="glab-probe">
      {result.lines.map((line, index) =>
        line.kind === 'command' ? (
          <code key={index} className="glab-probe-cmd">{line.text}</code>
        ) : (
          <p key={index}>{t(line.text)}</p>
        )
      )}
    </div>
  )
}

const SOUND_FIELDS: { key: keyof NotificationSounds; key2: string }[] = [
  { key: 'completion', key2: 'Turn completed' },
  { key: 'await', key2: 'Pi asks a question' },
  { key: 'error', key2: 'Error' }
]

/** Поле порта remote + проверка занятости (Settings → General). */
function RemotePortField({
  draft,
  update
}: {
  draft: Settings
  update: (patch: Partial<Settings>) => void
}): React.JSX.Element {
  const remotePrefs = draft.notifications.remote
  const [check, setCheck] = useState<'idle' | 'checking' | 'free' | 'busy'>('idle')
  const t = useT()

  const checkPort = async (): Promise<void> => {
    setCheck('checking')
    const result = await window.piwright.remoteCheckPort(remotePrefs.port)
    setCheck(result.busy ? 'busy' : 'free')
  }

  return (
    <>
      <label>
        {t('Port')}
        <span className="sound-row">
          <input
            type="number"
            value={remotePrefs.port}
            min={1}
            max={65535}
            onChange={(e) => {
              updateRemotePort(update, draft, Number(e.target.value))
              setCheck('idle')
            }}
          />
          <button className="ghost" onClick={() => void checkPort()} disabled={check === 'checking'}>
            {t('Check')}
          </button>
        </span>
      </label>
      {check === 'free' && <div className="panel-hint">{t('Port is free')}</div>}
      {check === 'busy' && <div className="settings-error">{t('Port is busy')}</div>}
    </>
  )
}

function updateRemotePort(update: (patch: Partial<Settings>) => void, draft: Settings, port: number): void {
  if (!Number.isFinite(port)) return
  update({ notifications: { ...draft.notifications, remote: { ...draft.notifications.remote, port } } })
}

/** Статичный пин remote: 6 цифр, пусто — случайный пин на процесс. */
function RemoteStaticPinField({
  draft,
  update
}: {
  draft: Settings
  update: (patch: Partial<Settings>) => void
}): React.JSX.Element {
  const remotePrefs = draft.notifications.remote
  const t = useT()
  const incomplete = remotePrefs.staticPin.length > 0 && remotePrefs.staticPin.length < 6
  return (
    <label>
      {t('Static PIN code')}
      <input
        value={remotePrefs.staticPin}
        placeholder={t('6 digits (empty = random PIN)')}
        inputMode="numeric"
        maxLength={6}
        onChange={(e) => {
          const digits = e.target.value.replace(/\D/g, '').slice(0, 6)
          update({ notifications: { ...draft.notifications, remote: { ...remotePrefs, staticPin: digits } } })
        }}
      />
      {incomplete && <div className="settings-error">{t('PIN must be exactly 6 digits')}</div>}
    </label>
  )
}

/** Статус remote-моста: адрес+PIN, ошибка старта с кнопкой «Повторить». */
function RemoteStatus({ draft }: { draft: Settings }): React.JSX.Element {
  const remotePrefs = draft.notifications.remote
  const [remote, setRemote] = useState<Awaited<ReturnType<typeof window.piwright.remoteStatus>> | null>(null)
  const [attempt, setAttempt] = useState(0)
  const t = useT()

  // Первый опрос — после автосейва (500 мс) и попытки старта сервера; пока сервер не поднялся,
  // опрашиваем дальше: авто-ретрай старта с backoff поднимает его сам, без ре-тумблера.
  useEffect(() => {
    if (!remotePrefs.enabled) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const poll = async (): Promise<void> => {
      const status = await window.piwright.remoteStatus()
      if (cancelled) return
      setRemote(status)
      if (!status.running) timer = setTimeout(() => void poll(), REMOTE_STATUS_POLL_MS)
    }
    timer = setTimeout(() => void poll(), attempt === 0 ? REMOTE_STATUS_FIRST_MS : REMOTE_STATUS_RETRY_MS)
    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [remotePrefs.enabled, remotePrefs.port, attempt])

  const retry = async (): Promise<void> => {
    await window.piwright.remoteRetry()
    setAttempt((value) => value + 1)
  }

  const startError = remotePrefs.enabled && remote !== null && !remote.running ? remote.error : null

  return (
    <>
      {remote !== null && remote.running && (
        <div className="panel-hint">
          {remote.lanAddresses.length > 0 ? `http://${remote.lanAddresses[0]}:${remote.port}/` : `port ${remote.port}`} · PIN{' '}
          {remote.pin}
        </div>
      )}
      {startError !== null && (
        <div className="settings-error">
          {remoteStartErrorText(startError, remotePrefs.port, t)}
          <button className="ghost" onClick={() => void retry()}>
            {t('Retry')}
          </button>
        </div>
      )}
    </>
  )
}

function remoteStartErrorText(code: string, port: number, t: TFunc): string {
  if (code === 'EADDRINUSE') return t('Port {port} is busy — retrying automatically', { port })
  if (code === 'EACCES') return t('No permission to listen on port {port}', { port })
  return t('Remote server did not start on port {port}: {error}', { port, error: code })
}

function NotificationsTab({
  draft,
  update,
  gitlabSounds
}: {
  draft: Settings
  update: (patch: Partial<Settings>) => void
  gitlabSounds: boolean
}): React.JSX.Element {
  const [tokenConfigured, setTokenConfigured] = useState(false)
  const [tokenInput, setTokenInput] = useState('')
  const [testResult, setTestResult] = useState<string | null>(null)
  const t = useT()

  useEffect(() => {
    void window.piwright.telegramTokenStatus().then((s) => setTokenConfigured(s.configured))
  }, [])

  const sounds = draft.notifications.sounds
  const telegram = draft.notifications.telegram

  const updateSounds = (patch: Partial<NotificationSounds>): void =>
    update({ notifications: { ...draft.notifications, sounds: { ...sounds, ...patch } } })
  const updateTelegram = (patch: Partial<typeof telegram>): void =>
    update({ notifications: { ...draft.notifications, telegram: { ...telegram, ...patch } } })

  const browseSound = async (key: keyof NotificationSounds): Promise<void> => {
    const res = await window.piwright.soundsChoose()
    if (res.ok && res.path.length > 0) updateSounds({ [key]: res.path })
    else if (!res.ok && res.error !== null) window.alert(res.error)
  }

  const soundField = (key: keyof NotificationSounds, label: string): React.JSX.Element => (
    <label key={key}>
      {t(label)}
      <span className="sound-row">
        <input
          value={sounds[key]}
          placeholder={t('empty = off (wav / aif / aiff / au)')}
          onChange={(e) => updateSounds({ [key]: e.target.value })}
        />
        <button className="ghost" title={t('Choose audio file')} onClick={() => void browseSound(key)}>
          …
        </button>
        <button
          className="ghost"
          title={t('Play sound')}
          disabled={sounds[key].trim().length === 0}
          onClick={() => previewSound(sounds[key])}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden style={{ display: 'block' }}>
            <path d="M8 5v14l11-7z" />
          </svg>
        </button>
      </span>
    </label>
  )

  const saveToken = async (): Promise<void> => {
    const res = await window.piwright.setTelegramToken(tokenInput)
    if (res.ok) {
      setTokenInput('')
      setTokenConfigured(tokenInput.trim().length === 0 ? false : true)
    }
  }

  const sendTest = async (): Promise<void> => {
    setTestResult('…')
    const res = await window.piwright.telegramTest(telegram.chatId, tokenInput)
    setTestResult(res.error ?? 'sent')
    if (res.error === null) setTokenConfigured(true)
  }

  return (
    <>
      <section className="settings-section">
        <h3>{t('Sounds')}</h3>
        {SOUND_FIELDS.map(({ key, key2 }) => soundField(key, key2))}
      </section>
      {gitlabSounds && (
        <section className="settings-section">
          <h3>{t('GitLab')}</h3>
          {soundField('pipelineSuccess', 'Pipeline succeeded')}
          {soundField('pipelineFailure', 'Pipeline failed')}
        </section>
      )}
      <section className="settings-section">
        <h3>Telegram</h3>
        <label>
          {t('Chat id')}
          <input
            value={telegram.chatId}
            placeholder="123456789 (from @userinfobot)"
            onChange={(e) => updateTelegram({ chatId: e.target.value })}
          />
        </label>
        <label>
          {t('Bot token')}
          <span className="sound-row">
            <input
              type="password"
              value={tokenInput}
              placeholder={tokenConfigured ? t('Token saved — type to replace') : '123456:ABC-DEF…'}
              onChange={(e) => setTokenInput(e.target.value)}
            />
            <button className="ghost" onClick={() => void saveToken()} disabled={tokenInput.trim().length === 0 && !tokenConfigured}>
              {t('Save')}
            </button>
          </span>
        </label>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={telegram.events.turnEnd}
            onChange={(e) => updateTelegram({ events: { ...telegram.events, turnEnd: e.target.checked } })}
          />
          {t('Turn completed')}
        </label>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={telegram.events.permission}
            onChange={(e) => updateTelegram({ events: { ...telegram.events, permission: e.target.checked } })}
          />
          {t('Asks permission (confirm)')}
        </label>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={telegram.events.question}
            onChange={(e) => updateTelegram({ events: { ...telegram.events, question: e.target.checked } })}
          />
          {t('Needs an answer (question)')}
        </label>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={telegram.events.error}
            onChange={(e) => updateTelegram({ events: { ...telegram.events, error: e.target.checked } })}
          />
          {t('Extension error')}
        </label>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={telegram.events.loopEnd}
            onChange={(e) => updateTelegram({ events: { ...telegram.events, loopEnd: e.target.checked } })}
          />
          {t('Loop completed')}
        </label>
        <div className="settings-row">
          <button className="ghost" onClick={() => void sendTest()} disabled={telegram.chatId.trim().length === 0}>
            {t('Send test message')}
          </button>
          {testResult !== null && (
            <span className={testResult === 'sent' || testResult === '…' ? 'saved' : 'settings-error'}>
              {testResult === 'sent' ? t('sent') : testResult}
            </span>
          )}
        </div>
      </section>
    </>
  )
}
