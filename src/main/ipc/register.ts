/** Регистрация каналов RPC в роутере (транспорт-агностично, провод — адаптеры): настройки,
 *  проекты, сессии (список/история/новая/открыть/закрыть/переименовать), prompt/abort/модель/thinking,
 *  диалоги расширений. */
import { homedir } from 'node:os'
import { readFileSync } from 'node:fs'
import { win32, join } from 'node:path'
import type { RpcRouter } from './router'
import { errorMessage } from '../../shared/errors'
import { advancedFlag, mergeProjectAdvancedMap } from '../../shared/advanced'
import { GLAB_BAD_PROJECT, glabErrorResult } from '../../shared/glab-probe'
import { GitLabService } from '../gitlab/gitlab-service'
import { listMergeRequests, listPipelines } from '../gitlab/gitlab-lists'
import { parseCreateMrOptions } from '../../shared/gitlab-mr'
import { approveMergeRequest, cancelAutoMerge, checkoutMergeRequest, commentMergeRequest, createMergeRequest, defaultBranchOf, diffMergeRequest, mergeMergeRequest, viewMergeRequest } from '../gitlab/gitlab-mr'
import { cancelJob, cancelPipeline, downloadJobArtifacts, retryJob, traceJob, triggerJob, viewPipeline } from '../gitlab/gitlab-ci'
import { probeGlab } from '../gitlab/probe-glab'
import { TERMINAL_PROFILE_IDS } from '../../shared/ipc-contracts'
import {
  ATTACHMENTS_CHOOSE_CHANNEL,
  ATTACHMENTS_PUT_CHANNEL,
  FILES_LIST_CHANNEL,
  FILES_SEARCH_CHANNEL,
  FILES_CONTENT_SEARCH_CHANNEL,
  FS_LIST_DIR_CHANNEL,
  FILES_READ_CHANNEL,
  FILES_READ_IMAGE_CHANNEL,
  FILES_RENAME_CHANNEL,
  FILES_MOVE_CHANNEL,
  FILES_DELETE_CHANNEL,
  FILES_DELETE_MANY_CHANNEL,
  FILES_MKDIR_CHANNEL,
  FILES_WATCH_CHANNEL,
  FILES_REVEAL_CHANNEL,
  SHELL_OPEN_EXTERNAL_CHANNEL,
  HTTP_ENVS_CHANNEL,
  HTTP_ENSURE_ENV_CHANNEL,
  HTTP_HISTORY_CHANNEL,
  HTTP_HISTORY_CLEAR_CHANNEL,
  HTTP_RUN_CHANNEL,
  FILES_WRITE_CHANNEL,
  GIT_BRANCHES_CHANNEL,
  GIT_BRANCH_DELETE_CHANNEL,
  GIT_CHERRY_PICK_CHANNEL,
  GIT_REVERT_CHANNEL,
  GIT_RESET_CHANNEL,
  GIT_TAG_CREATE_CHANNEL,
  GIT_TAG_DELETE_CHANNEL,
  GIT_TAG_RENAME_CHANNEL,
  GIT_DROP_COMMIT_CHANNEL,
  GIT_EDIT_MESSAGE_CHANNEL,
  GIT_SQUASH_INTO_CHANNEL,
  GIT_CONFLICT_STATE_CHANNEL,
  GIT_CONFLICT_RESOLVE_CHANNEL,
  GIT_CONFLICT_CONTINUE_CHANNEL,
  GIT_CONFLICT_ABORT_CHANNEL,
  GIT_REBASE_CHANNEL,
  GIT_PUSH_PREVIEW_CHANNEL,
  GIT_CHECKOUT_REBASE_CHANNEL,
  GIT_BRANCH_RENAME_CHANNEL,
  GIT_CHECKOUT_CHANNEL,
  GIT_COMMIT_CHANNEL,
  GIT_HEAD_MESSAGE_CHANNEL,
  GIT_FILE_DIFF_CHANNEL,
  GIT_GENERATE_MESSAGE_CHANNEL,
  GIT_LOG_CHANNEL,
  GIT_FIRST_COMMIT_SUBJECT_CHANNEL,
  GIT_REPOS_CHANNEL,
  GIT_COMMIT_FILES_CHANNEL,
  GIT_COMMIT_FILE_DIFF_CHANNEL,
  GIT_PUSH_CHANNEL,
  GIT_PUSH_BRANCH_CHANNEL,
  GIT_PULL_BRANCH_CHANNEL,
  GIT_BRANCH_SYNC_CHANNEL,
  GIT_FETCH_CHANNEL,
  GIT_STAGE_CHANNEL,
  GIT_STATUS_CHANNEL,
  GIT_UNSTAGE_CHANNEL,
  GIT_DISCARD_CHANNEL,
  GITLAB_CI_ARTIFACTS_CHANNEL,
  GITLAB_CI_CANCEL_JOB_CHANNEL,
  GITLAB_CI_CANCEL_PIPELINE_CHANNEL,
  GITLAB_CI_GET_CHANNEL,
  GITLAB_CI_LIST_CHANNEL,
  GITLAB_CI_RETRY_CHANNEL,
  GITLAB_CI_TRACE_CHANNEL,
  GITLAB_CI_TRIGGER_CHANNEL,
  GITLAB_MR_APPROVE_CHANNEL,
  GITLAB_MR_CHECKOUT_CHANNEL,
  GITLAB_MR_CREATE_CHANNEL,
  GITLAB_MR_DIFF_CHANNEL,
  GITLAB_MR_LIST_CHANNEL,
  GITLAB_MR_MERGE_CHANNEL,
  GITLAB_MR_CANCEL_AUTO_MERGE_CHANNEL,
  GITLAB_MR_NOTE_CHANNEL,
  GITLAB_MR_VIEW_CHANNEL,
  GITLAB_PROBE_CHANNEL,
  GITLAB_REPO_DEFAULT_CHANNEL,
  KANBAN_BOARDS_CHANNEL,
  KANBAN_BOARD_CREATE_CHANNEL,
  KANBAN_BOARD_DELETE_CHANNEL,
  KANBAN_BOARD_GET_CHANNEL,
  KANBAN_BOARD_RENAME_CHANNEL,
  KANBAN_CARD_COMMENT_CHANNEL,
  KANBAN_CARD_CREATE_CHANNEL,
  KANBAN_CARD_DELETE_CHANNEL,
  KANBAN_CARD_MOVE_CHANNEL,
  KANBAN_CARD_UPDATE_CHANNEL,
  KANBAN_COMMENT_DELETE_CHANNEL,
  KANBAN_COMMENT_UPDATE_CHANNEL,
  KANBAN_CHECKLIST_UPDATE_CHANNEL,
  KANBAN_COLUMN_CREATE_CHANNEL,
  KANBAN_COLUMN_CARDS_MOVE_CHANNEL,
  KANBAN_COLUMN_CLEAR_CHANNEL,
  KANBAN_COLUMN_DELETE_CHANNEL,
  KANBAN_COLUMN_MOVE_CHANNEL,
  KANBAN_COLUMN_RENAME_CHANNEL,
  KANBAN_ATTACHMENT_PUT_CHANNEL,
  KANBAN_ATTACHMENT_GET_CHANNEL,
  KANBAN_THEME_DELETE_CHANNEL,
  KANBAN_THEME_EXPORT_CHANNEL,
  KANBAN_THEME_EXPORT_DATA_CHANNEL,
  KANBAN_THEME_IMPORT_CHANNEL,
  KANBAN_THEME_IMPORT_DATA_CHANNEL,
  KANBAN_THEME_LIST_CHANNEL,
  KANBAN_WORKFLOW_DELETE_CHANNEL,
  KANBAN_WORKFLOW_EXPORT_CHANNEL,
  KANBAN_WORKFLOW_IMPORT_CHANNEL,
  KANBAN_WORKFLOW_SET_CHANNEL,
  MCP_LIST_CHANNEL,
  MCP_PROBE_CHANNEL,
  MCP_REVEAL_CHANNEL,
  MCP_SAVE_CHANNEL,
  MODELS_LIST_CHANNEL,
  MODELS_REVEAL_CHANNEL,
  MODELS_REFRESH_CHANNEL,
  MODELS_SAVE_CHANNEL,
  REMOTE_CHECK_PORT_CHANNEL,
  REMOTE_RETRY_CHANNEL,
  REMOTE_SHARE_SESSION_CHANNEL,
  REMOTE_STATUS_CHANNEL,
  SESSION_ABORT_CHANNEL,
  SESSION_ABORT_RETRY_CHANNEL,
  SESSION_QUEUE_CLEAR_CHANNEL,
  SESSION_QUEUE_REMOVE_CHANNEL,
  SESSION_QUEUE_TAKE_CHANNEL,
  SESSION_QUEUE_CONVERT_CHANNEL,
  SESSION_SCHEDULE_CHANNEL,
  SESSION_SCHEDULED_CANCEL_CHANNEL,
  SESSION_SCHEDULED_LIST_CHANNEL,
  SESSIONS_CHOOSE_DIR_CHANNEL,
  PROJECTS_REVEAL_CHANNEL,
  SESSIONS_CLOSE_CHANNEL,
  SESSIONS_BACKGROUND_CHANNEL,
  SESSIONS_ACTIVATE_PROJECT_CHANNEL,
  SESSIONS_DELETE_HISTORY_CHANNEL,
  SESSIONS_HISTORY_CHANNEL,
  SESSIONS_LIST_CHANNEL,
  SESSIONS_NEW_CHANNEL,
  SESSIONS_OPEN_CHANNEL,
  SESSIONS_RENAME_CHANNEL,
  SESSIONS_TRANSCRIPT_CHANNEL,
  SESSION_PENDING_DIALOGS_CHANNEL,
  SESSION_PROMPT_CHANNEL,
  SESSION_EDIT_PROMPT_CHANNEL,
  SESSION_REWIND_CHANNEL,
  SESSION_FORK_CHANNEL,
  LOOP_START_CHANNEL,
  LOOP_STOP_CHANNEL,
  LOOP_RESUME_CHANNEL,
  LOOP_SET_REMAINING_CHANNEL,
  LOOP_GET_CHANNEL,
  LOOPS_SNAPSHOT_CHANNEL,
  SESSION_RESPOND_DIALOG_CHANNEL,
  SESSION_SET_MODEL_CHANNEL,
  SESSION_COMMANDS_CHANNEL,
  SESSION_CONTEXT_BREAKDOWN_CHANNEL,
  SESSION_SET_THINKING_CHANNEL,
  APP_VERSION_CHANNEL,
  APP_CHANGELOG_CHANNEL,
  APP_UPDATE_INFO_CHANNEL,
  APP_UPDATE_STATUS_CHANNEL,
  APP_UPDATE_DOWNLOAD_CHANNEL,
  APP_UPDATE_INSTALL_CHANNEL,
  APP_UPDATE_DISMISS_CHANNEL,
  APP_UPDATE_DEV_EMIT_CHANNEL,
  SETTINGS_GET_CHANNEL,
  SETTINGS_SET_CHANNEL,
  SETTINGS_REVEAL_CHANNEL,
  SSH_FORGET_HOST_KEY_CHANNEL,
  DB_CONNECTIONS_LIST_CHANNEL,
  DB_CONNECTION_SAVE_CHANNEL,
  DB_CONNECTION_DELETE_CHANNEL,
  DB_CONNECTION_TEST_CHANNEL,
  DB_SCHEMAS_CHANNEL,
  DB_TABLES_CHANNEL,
  DB_TABLE_DATA_CHANNEL,
  DB_SUBMIT_PREVIEW_CHANNEL,
  DB_SUBMIT_CHANNEL,
  DB_QUERY_CHANNEL,
  DB_DISCONNECT_CHANNEL,
  DEPLOY_TEST_CHANNEL,
  DEPLOY_SYNC_STATUS_CHANNEL,
  DEPLOY_SYNC_CHECKOUT_CHANNEL,
  DEPLOY_LIST_DIR_CHANNEL,
  DEPLOY_RENAME_CHANNEL,
  DEPLOY_DELETE_CHANNEL,
  DEPLOY_READ_FILE_CHANNEL,
  DEPLOY_WRITE_FILE_CHANNEL,
  DEPLOY_UPLOAD_HERE_CHANNEL,
  DEPLOY_DOWNLOAD_HERE_CHANNEL,
  DEPLOY_CHMOD_CHANNEL,
  DEPLOY_STAT_CHANNEL,
  DEPLOY_COPY_CHANNEL,
  DEPLOY_COMPARE_CHANNEL,
  DEPLOY_SYNC_APPLY_CHANNEL,
  SSH_LIST_DIR_CHANNEL,
  SSH_SECRET_STATUS_CHANNEL,
  SSH_SET_SECRET_CHANNEL,
  SSH_TEST_CHANNEL,
  STATS_QUERY_CHANNEL,
  SKILLS_LIST_CHANNEL,
  SKILLS_REVEAL_CHANNEL,
  SKILLS_TOGGLE_CHANNEL,
  SOUNDS_CHOOSE_CHANNEL,
  SOUNDS_READ_CHANNEL,
  SOUNDS_UPLOAD_CHANNEL,
  TELEGRAM_SET_TOKEN_CHANNEL,
  TELEGRAM_TEST_CHANNEL,
  TELEGRAM_TOKEN_STATUS_CHANNEL,
  TELEGRAM_TOGGLE_SESSION_CHANNEL,
  TERM_CLOSE_CHANNEL,
  TERM_CREATE_CHANNEL,
  TERM_INPUT_CHANNEL,
  TERM_PROFILES_CHANNEL,
  TERM_RESIZE_CHANNEL,
  BROWSER_CREATE_CHANNEL,
  BROWSER_CLOSE_CHANNEL,
  BROWSER_ACTIVATE_CHANNEL,
  BROWSER_NAVIGATE_CHANNEL,
  BROWSER_BACK_CHANNEL,
  BROWSER_FORWARD_CHANNEL,
  BROWSER_RELOAD_CHANNEL,
  BROWSER_SET_BOUNDS_CHANNEL,
  BROWSER_LIST_CHANNEL,
  BROWSER_CDP_ENDPOINT_CHANNEL,
  BROWSER_HISTORY_SEARCH_CHANNEL,
  BROWSER_SUGGEST_CHANNEL,
  BROWSER_REOPEN_CHANNEL,
  BROWSER_PROFILES_LIST_CHANNEL,
  BROWSER_PROFILES_CREATE_CHANNEL,
  BROWSER_PROFILES_DELETE_CHANNEL,
  BROWSER_IMPORT_FILE_CHANNEL,
  BROWSER_IMPORT_SOURCES_CHANNEL,
  BROWSER_IMPORT_CHROME_CHANNEL,
  BROWSER_MUTE_CHANNEL,
  BROWSER_SET_ZOOM_CHANNEL,
  BROWSER_ZOOM_STEP_CHANNEL,
  BROWSER_GET_ZOOM_CHANNEL,
  BROWSER_DEVTOOLS_TOGGLE_CHANNEL,
  BROWSER_SET_DEVTOOLS_BOUNDS_CHANNEL,
  BROWSER_INSPECT_SET_CHANNEL,
  BROWSER_CAPTURE_CHANNEL,
  WORKTREE_CREATE_CHANNEL,
  WORKTREE_REMOVE_CHANNEL
} from '../../shared/ipc-contracts'
import type { ContentSearchQuery } from '../../shared/ipc-contracts'
import type { DialogAnswer } from '../../shared/agent-events'
import type { BackendMode, ChangelogResult, GitLogFilter, KanbanCardCreateInput, KanbanCardMoveInput, KanbanCardUpdateInput, KanbanChecklistInput, KanbanColumnCardsMoveInput, KanbanCommentInput, KanbanCommentUpdateInput, PanelPrefs, ProjectEntry, SchedulePromptInput, ScheduledTrigger, Settings, StatsQuery, TerminalProfileId, UpdateInfo, UpdateStatus } from '../../shared/ipc-contracts'
import { fetchChangelog } from '../changelog'
import { getUpdateStatus, downloadUpdate, installUpdate, dismissUpdate, emitDevUpdate } from '../updater'
import type { GitService } from '../git/git-service'
import type { FileService } from '../files/file-service'
import { resolveWithinRootHost } from '../files/file-service'
import { listHostDir, hostBrowseRoot } from '../files/host-dirs'
import type { KanbanService } from '../kanban/kanban-service'
import type { KanbanThemeService } from '../kanban/kanban-theme-service'
import { KANBAN_DEFAULT_THEME_ID } from '../../shared/kanban-theme'
import type { TerminalService } from '../terminal/terminal-service'
import type { BrowserService } from '../browser/browser-service'
import type { BrowserInspect } from '../browser/browser-inspect'
import type { BrowserDraw } from '../browser/browser-draw'
import type { BrowserCaptureClip } from '../../shared/ipc-contracts'
import type { BrowserHistoryStore } from '../browser/browser-history'
import type { BrowserZoomStore } from '../browser/browser-zoom'
import { rankSuggestions } from '../browser/suggest'
import { BrowserProfileStore } from '../browser/browser-profiles'
import { clearBrowserPartition, importCookiesToSession, listBrowserImportSources, parseCookieFile, readChromeCookies } from '../browser/cookies'
import { optionalElectron } from '../electron-optional'
import { defaultProfileId, profileAvailability, resolveSshTerminalTarget } from '../terminal/profiles'
import type { PiHost } from '../pi/pi-host'
import type { LoopController } from '../pi/loop-controller'
import type { SessionHost } from '../pi/session-host'
import type { ScheduleService } from '../schedule/schedule-service'
import type { TokenStatsService } from '../stats/stats-service'
import type { SettingsService } from '../settings/settings'
import { CHAT_FONT_SIZE_MAX, CHAT_FONT_SIZE_MIN, clampIdleProcessMinutes, mergeDbConnections, mergeExpandedProjects, mergeLoops, mergeNotifications, mergeOpenSessionTabs, mergeProjectBrowserProfiles, mergeProjectDbConnections, mergeProjectDeployTargets, mergeSessionToggles, mergeSshServers, mergeStatusGroupOrder, mergeTerminalTabs, patchSessionToggles } from '../settings/settings'
import type { DeployService } from '../deploy/deploy-service'
import { mergeProjectTabs } from '../../shared/project-tabs'
import { mergePinnedBranches } from '../../shared/pinned-branches'
import { mergeProjectGitRepos } from '../../shared/git-repos'
import { mergeKanbanCardAttention } from '../../shared/kanban'
import { chooseAttachment, putAttachment } from '../attachments/attachments'
import { getSshService } from '../ssh/ssh-service'
import { SshProjectFs } from '../fs/project-fs'
import type { SshSecretInput, SshSecretStatus, SshServerEntry, SshListDirResult, SshOpResult, SshTestResult, FileReadResult } from '../../shared/ipc-contracts'
import type { DbConnectionsResult, DbConnectionEntry, DbOpResult, DbPendingChange, DbQueryResult, DbSchemasResult, DbSecretInput, DbSubmitInput, DbSubmitPreviewResult, DbSubmitResult, DbTablesResult, DbTableDataInput, DbTableDataResult, DbTestResult, DeployCompareResult, DeployOpResult, DeployStatResult, DeploySyncApplyItem, DeploySyncApplyResult, DeployTargetEntry, DeployTestResult } from '../../shared/ipc-contracts'
import type { DbService } from '../db/db-service'
import { chooseSoundFile, readSoundFile, saveSoundFile } from '../sounds/sounds'
import { sendTestTelegram } from '../notifications/telegram'
import type { TelegramTokenStore } from '../notifications/token-store'
import type { RemoteBridge } from '../remote/bridge'
import { isPortBusy } from '../remote/server'
import { listMcpServers, probeMcpServer, revealMcpFile, saveMcpServers } from '../mcp/mcp-config'
import { listModels, revealModelsFile, saveModels } from '../models/models-service'
import { listSkills, revealSkillsFolder, toggleSkill } from '../skills/skills-service'
import { deleteSessionFile, listProjectHistory, projectBackendCwd, resolveSessionsRoot, sessionsFs, toBackendPath, checkSessionPath, readSessionHeader } from '../sessions/session-catalog'
import { readSessionTranscript } from '../sessions/transcript'
import { worktreeNameFromCwd } from '../../shared/worktree'
import { getDaemonClient } from '../daemon/client'
import { buildWslUncPath, stripWslUncPrefix } from '../pi/backends/shell'
import { listWslDistros, resolveWslHome } from '../pi/backends/wsl'
import { HttpService } from '../http/http-service'
import type { HttpRunInput, HttpRunResult } from '../../shared/ipc-contracts'
import type { SessionToggles } from '../../shared/ipc-contracts'

function invalidRunResult(): HttpRunResult {
  return {
    ok: false,
    error: 'Invalid request',
    requestName: '',
    method: '',
    url: '',
    status: null,
    statusText: '',
    durationMs: 0,
    headers: [],
    body: '',
    bodyTruncated: false,
    contentType: '',
    requestBody: null,
    logs: [],
    tests: [],
    scriptError: null,
    unresolved: []
  }
}

/** Запомнить тоггл сессии (settings.sessionToggles по файлу сессии) — восстановится при
 *  повторном открытии из истории. Оба тоггла false — запись удаляется. */
function persistSessionToggles(
  settings: SettingsService,
  piHost: PiHost,
  hostId: string,
  patch: Partial<SessionToggles>
): void {
  const host = piHost.get(hostId)
  const sessionFile = host?.sessionFilePath ?? null
  if (sessionFile === null) return
  settings.set({ sessionToggles: patchSessionToggles(settings.get().sessionToggles, sessionFile, patch) })
}

function isDialogAnswer(value: unknown): value is DialogAnswer {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const kind = (value as Record<string, unknown>)['kind']
  if (kind === 'confirmed') return typeof (value as Record<string, unknown>)['confirmed'] === 'boolean'
  if (kind === 'value') return typeof (value as Record<string, unknown>)['value'] === 'string'
  return kind === 'cancelled'
}

function isContentSearchQuery(value: unknown): value is ContentSearchQuery {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const q = value as Record<string, unknown>
  return (
    typeof q['text'] === 'string' &&
    typeof q['matchCase'] === 'boolean' &&
    typeof q['wholeWord'] === 'boolean' &&
    typeof q['regex'] === 'boolean' &&
    typeof q['fileMask'] === 'string'
  )
}

function isProjectEntry(value: unknown): value is ProjectEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  if (!(typeof entry['dir'] === 'string' && (entry['kind'] === 'native' || entry['kind'] === 'wsl' || entry['kind'] === 'ssh'))) return false
  if (entry['kind'] === 'ssh' && typeof entry['serverId'] !== 'string') return false
  return entry['name'] === undefined || typeof entry['name'] === 'string'
}

function isSshServerEntry(value: unknown): value is SshServerEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (typeof raw['id'] !== 'string' || typeof raw['host'] !== 'string' || typeof raw['user'] !== 'string') return false
  if (raw['host'].length === 0 || raw['user'].length === 0) return false
  if (typeof raw['port'] !== 'number' || !Number.isFinite(raw['port'])) return false
  if (raw['auth'] !== 'password' && raw['auth'] !== 'key' && raw['auth'] !== 'agent') return false
  if (raw['name'] !== undefined && typeof raw['name'] !== 'string') return false
  if (raw['keyPath'] !== undefined && typeof raw['keyPath'] !== 'string') return false
  if (raw['workingDir'] !== undefined && typeof raw['workingDir'] !== 'string') return false
  return true
}

function isSshSecretInput(value: unknown): value is SshSecretInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return (raw['password'] === undefined || typeof raw['password'] === 'string') &&
    (raw['keyPassphrase'] === undefined || typeof raw['keyPassphrase'] === 'string')
}

function isDbConnectionEntry(value: unknown): value is DbConnectionEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (typeof raw['id'] !== 'string' || typeof raw['host'] !== 'string' || typeof raw['user'] !== 'string' || typeof raw['database'] !== 'string') return false
  if (raw['host'].length === 0 || raw['user'].length === 0 || raw['database'].length === 0) return false
  if (typeof raw['port'] !== 'number' || !Number.isFinite(raw['port'])) return false
  if (raw['kind'] !== 'postgres' && raw['kind'] !== 'mysql') return false
  if (raw['authType'] !== 'password' && raw['authType'] !== 'none') return false
  if (raw['name'] !== undefined && typeof raw['name'] !== 'string') return false
  if (raw['ssh'] !== undefined && raw['ssh'] !== null) {
    if (typeof raw['ssh'] !== 'object' || Array.isArray(raw['ssh'])) return false
    const ssh = raw['ssh'] as Record<string, unknown>
    const viaServer = typeof ssh['serverId'] === 'string' && ssh['serverId'].length > 0
    if (!viaServer && (typeof ssh['host'] !== 'string' || typeof ssh['user'] !== 'string')) return false
    if (viaServer && ssh['host'] !== undefined && typeof ssh['host'] !== 'string') return false
    if (viaServer && ssh['user'] !== undefined && typeof ssh['user'] !== 'string') return false
    if (ssh['auth'] !== 'password' && ssh['auth'] !== 'key' && ssh['auth'] !== 'agent') return false
    if (ssh['keyPath'] !== undefined && typeof ssh['keyPath'] !== 'string') return false
  }
  return true
}

function isDbSecretInput(value: unknown): value is DbSecretInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return (raw['password'] === undefined || typeof raw['password'] === 'string') &&
    (raw['sshPassword'] === undefined || typeof raw['sshPassword'] === 'string') &&
    (raw['sshKeyPassphrase'] === undefined || typeof raw['sshKeyPassphrase'] === 'string')
}

function isDeployTargetEntry(value: unknown): value is DeployTargetEntry {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  // id пустой у черновика из формы (кнопка «Проверить» до первого сохранения).
  if (typeof raw['id'] !== 'string') return false
  if (typeof raw['serverId'] !== 'string' || raw['serverId'].length === 0) return false
  if (typeof raw['name'] !== 'string') return false
  if (raw['deployMode'] !== 'off' && raw['deployMode'] !== 'save' && raw['deployMode'] !== 'auto') return false
  if (raw['watchMode'] !== 'watcher' && raw['watchMode'] !== 'events') return false
  if (typeof raw['deleteRemote'] !== 'boolean') return false
  if (!Array.isArray(raw['mappings']) || raw['mappings'].length === 0) return false
  if (raw['exclusions'] !== undefined && (!Array.isArray(raw['exclusions']) || raw['exclusions'].some((e) => typeof e !== 'string'))) return false
  for (const item of raw['mappings']) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return false
    const m = item as Record<string, unknown>
    if (typeof m['local'] !== 'string' || typeof m['remote'] !== 'string') return false
    if (!m['remote'].startsWith('/')) return false
  }
  return true
}

function isSyncApplyItems(value: unknown): value is DeploySyncApplyItem[] {
  if (!Array.isArray(value)) return false
  for (const item of value) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return false
    const raw = item as Record<string, unknown>
    if (typeof raw['path'] !== 'string' || raw['path'].length === 0) return false
    if (raw['op'] !== 'upload' && raw['op'] !== 'download' && raw['op'] !== 'delete-remote' && raw['op'] !== 'delete-local' && raw['op'] !== 'none') return false
  }
  return true
}

function isDbTableDataInput(value: unknown): value is DbTableDataInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (typeof raw['connectionId'] !== 'string' || raw['connectionId'].length === 0) return false
  if (typeof raw['schema'] !== 'string' || raw['schema'].length === 0) return false
  if (typeof raw['table'] !== 'string' || raw['table'].length === 0) return false
  if (typeof raw['limit'] !== 'number' || !Number.isInteger(raw['limit']) || raw['limit'] < 1 || raw['limit'] > 1000) return false
  if (typeof raw['offset'] !== 'number' || !Number.isInteger(raw['offset']) || raw['offset'] < 0) return false
  if (raw['orderBy'] !== undefined && raw['orderBy'] !== null) {
    if (typeof raw['orderBy'] !== 'object' || Array.isArray(raw['orderBy'])) return false
    const order = raw['orderBy'] as Record<string, unknown>
    if (typeof order['column'] !== 'string' || order['column'].length === 0 || typeof order['desc'] !== 'boolean') return false
  }
  if (raw['filters'] !== undefined && raw['filters'] !== null) {
    if (!Array.isArray(raw['filters'])) return false
    for (const filter of raw['filters']) {
      if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) return false
      const f = filter as Record<string, unknown>
      if (typeof f['column'] !== 'string' || f['column'].length === 0 || typeof f['value'] !== 'string') return false
    }
  }
  return true
}

function isDbPendingChange(value: unknown): value is DbPendingChange {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (raw['kind'] !== 'insert' && raw['kind'] !== 'update' && raw['kind'] !== 'delete') return false
  for (const field of ['keys', 'values'] as const) {
    if (raw[field] === null || typeof raw[field] !== 'object' || Array.isArray(raw[field])) return false
    for (const v of Object.values(raw[field] as Record<string, unknown>)) {
      if (v !== null && typeof v !== 'string') return false
    }
  }
  return true
}

function isDbSubmitInput(value: unknown): value is DbSubmitInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (typeof raw['connectionId'] !== 'string' || raw['connectionId'].length === 0) return false
  if (typeof raw['schema'] !== 'string' || raw['schema'].length === 0) return false
  if (typeof raw['table'] !== 'string' || raw['table'].length === 0) return false
  if (!Array.isArray(raw['primaryKeys']) || !raw['primaryKeys'].every((k) => typeof k === 'string' && k.length > 0)) return false
  if (!Array.isArray(raw['changes']) || !raw['changes'].every(isDbPendingChange)) return false
  return true
}

function host(piHost: PiHost, hostId: unknown): SessionHost | null {
  if (typeof hostId !== 'string') return null
  return piHost.get(hostId)
}

function isPathList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((p) => typeof p === 'string' && p.length > 0)
}

function parseLogFilter(value: unknown): GitLogFilter | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const filter: GitLogFilter = {}
  if (typeof raw['query'] === 'string' && raw['query'].length > 0) filter.query = raw['query']
  if (typeof raw['branch'] === 'string' && raw['branch'].length > 0) filter.branch = raw['branch']
  if (raw['all'] === true) filter.all = true
  const repo = parseRepo(raw['repo'])
  if (repo !== undefined) filter.repo = repo
  return Object.keys(filter).length > 0 ? filter : undefined
}

/** Имя вложенного репозитория: один сегмент пути без разделителей (защита от выхода за корень проекта). */
function parseRepo(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  return /^[^\\/]{1,128}$/.test(value) && value !== '.' && value !== '..' ? value : undefined
}

function parseTagList(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 500) return null
  if (!value.every((item) => typeof item === 'string')) return null
  return value
}

const EMPTY_PUSH_PREVIEW = { ok: false, error: 'Invalid request', commits: [], tags: [], upstream: null, commitCount: 0 }

function isProfileId(value: unknown): value is TerminalProfileId {
  return typeof value === 'string' && TERMINAL_PROFILE_IDS.includes(value as TerminalProfileId)
}

function parseScheduleInput(value: unknown): SchedulePromptInput | null {
  if (value === null || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (typeof v['targetHostId'] !== 'string' || v['targetHostId'].length === 0) return null
  if (typeof v['text'] !== 'string' || v['text'].trim().length === 0) return null
  const rawTrigger = v['trigger']
  if (rawTrigger === null || typeof rawTrigger !== 'object') return null
  const t = rawTrigger as Record<string, unknown>
  let trigger: ScheduledTrigger
  if (t['kind'] === 'after') {
    if (typeof t['sourceHostId'] !== 'string' || t['sourceHostId'].length === 0) return null
    trigger = {
      kind: 'after',
      sourceHostId: t['sourceHostId'],
      sourceTitle: typeof t['sourceTitle'] === 'string' ? t['sourceTitle'] : 'Session'
    }
  } else if (t['kind'] === 'at') {
    if (typeof t['atEpochMs'] !== 'number' || !Number.isFinite(t['atEpochMs'])) return null
    trigger = { kind: 'at', atEpochMs: t['atEpochMs'] }
  } else {
    return null
  }
  let loop: { maxIterations: number; exitCondition: string } | null = null
  const rawLoop = v['loop']
  if (rawLoop !== null && rawLoop !== undefined) {
    if (typeof rawLoop !== 'object' || Array.isArray(rawLoop)) return null
    const l = rawLoop as Record<string, unknown>
    if (typeof l['maxIterations'] !== 'number' || !Number.isInteger(l['maxIterations']) || l['maxIterations'] < 1 || l['maxIterations'] > 999) return null
    if (typeof l['exitCondition'] !== 'string') return null
    loop = { maxIterations: l['maxIterations'], exitCondition: l['exitCondition'] }
  }
  return {
    targetHostId: v['targetHostId'],
    text: v['text'],
    images: isPathList(v['images']) ? v['images'] : [],
    model: typeof v['model'] === 'string' ? v['model'] : null,
    thinkingLevel: typeof v['thinkingLevel'] === 'string' ? v['thinkingLevel'] : null,
    trigger,
    loop
  }
}

export interface NotificationServices {
  tokenStore: TelegramTokenStore
  bridge: RemoteBridge
  deploy: DeployService
  onSettingsChanged: (settings: Settings) => void
}

/** Хостовые возможности вне роутера: в Electron — app/dialog/shell, в headless (веб-режим)
 *  — платформенные spawn-аналоги (host-open.ts). */
export interface IpcHost {
  appVersion: string
  userDataPath: string
  showItemInFolder(path: string): void
  openExternal(url: string): Promise<void>
  /** Открыть путь штатным приложением ОС; '' — успех, иначе текст ошибки (как shell.openPath). */
  openPath(path: string): Promise<string>
  /** Нативный выбор каталога; canceled — юзер отказался или возможность недоступна. */
  chooseDirectory(defaultPath?: string): Promise<{ canceled: boolean; paths: string[] }>
}

function parseCaptureClip(value: unknown): BrowserCaptureClip | null | 'bad' {
  if (value === null || value === undefined) return null
  if (typeof value !== 'object' || Array.isArray(value)) return 'bad'
  const raw = value as Record<string, unknown>
  const x = raw['x']
  const y = raw['y']
  const width = raw['width']
  const height = raw['height']
  const scale = raw['scale']
  if (![x, y, width, height, scale].every((n) => typeof n === 'number' && Number.isFinite(n))) return 'bad'
  if ((width as number) <= 0 || (height as number) <= 0 || (scale as number) <= 0) return 'bad'
  return { x: x as number, y: y as number, width: width as number, height: height as number, scale: scale as number }
}

export function registerIpc(
  router: RpcRouter,
  settings: SettingsService,
  piHost: PiHost,
  git: GitService,
  files: FileService,
  terminals: TerminalService,
  browser: BrowserService,
  browserInspect: BrowserInspect,
  browserDraw: BrowserDraw,
  browserHistory: BrowserHistoryStore,
  browserProfiles: BrowserProfileStore,
  browserZoom: BrowserZoomStore,
  loops: LoopController,
  kanban: KanbanService,
  kanbanThemes: KanbanThemeService,
  db: DbService,
  http: HttpService,
  ipc: IpcHost,
  notifications?: NotificationServices,
  scheduled?: ScheduleService,
  stats?: TokenStatsService,
  updateInfo: UpdateInfo = { updatedFrom: null },
  browserCdp: { endpoint(): string | null } | null = null
): void {
  router.handle(SETTINGS_GET_CHANNEL, () => settings.get())

  router.handle(STATS_QUERY_CHANNEL, (query: unknown) => {
    const q = query as Partial<StatsQuery> | null
    const kind = q?.kind === 'day' || q?.kind === 'month' || q?.kind === 'year' || q?.kind === 'custom' ? q.kind : 'day'
    const month = typeof q?.month === 'number' && q.month >= 1 && q.month <= 12 ? Math.floor(q.month) : undefined
    const year = typeof q?.year === 'number' && q.year >= 1970 && q.year <= 2999 ? Math.floor(q.year) : undefined
    const project = typeof q?.project === 'string' && q.project.length > 0 ? q.project : null
    const model = typeof q?.model === 'string' && q.model.length > 0 ? q.model : null
    return stats
      ? stats.ensureScanned().then(() => stats.query({ kind, month, year, project, model }))
      : Promise.resolve({ granularity: 'day' as const, points: [], projects: [], models: [], updatedAt: Date.now() })
  })

  router.handle(SETTINGS_REVEAL_CHANNEL, () => {
    ipc.showItemInFolder(settings.path)
    return { ok: true, error: null }
  })

  router.handle(APP_VERSION_CHANNEL, () => ipc.appVersion)

  router.handle(APP_CHANGELOG_CHANNEL, async (): Promise<ChangelogResult> =>
    fetchChangelog(settings.get().updateUrl, ipc.userDataPath)
  )

  router.handle(APP_UPDATE_INFO_CHANNEL, (): UpdateInfo => updateInfo)

  router.handle(APP_UPDATE_STATUS_CHANNEL, (): UpdateStatus => getUpdateStatus())

  router.handle(APP_UPDATE_DOWNLOAD_CHANNEL, (): UpdateStatus => downloadUpdate())

  router.handle(APP_UPDATE_INSTALL_CHANNEL, (): UpdateStatus => installUpdate())

  router.handle(APP_UPDATE_DISMISS_CHANNEL, (): UpdateStatus => dismissUpdate(settings))

  // Только dev (smoke): эмуляция найденного обновления; в упакованном приложении emitDevUpdate — no-op
  router.handle(APP_UPDATE_DEV_EMIT_CHANNEL, (version: unknown, phase: unknown): UpdateStatus =>
    emitDevUpdate(
      typeof version === 'string' && version.length > 0 ? version : null,
      settings,
      phase === 'downloaded' ? 'downloaded' : 'idle'
    )
  )

  router.handle(SETTINGS_SET_CHANNEL, (patch: unknown) => {
    const safe: Partial<Settings> = {}
    if (patch !== null && typeof patch === 'object' && !Array.isArray(patch)) {
      const raw = patch as Record<string, unknown>
      for (const key of ['wslDistro', 'piPathNative', 'piPathWsl', 'piExtraArgs', 'updateUrl'] as const) {
        if (typeof raw[key] === 'string') safe[key] = raw[key]
      }
      if (raw['selectorPlacement'] === 'top' || raw['selectorPlacement'] === 'bottom') {
        safe.selectorPlacement = raw['selectorPlacement']
      }
      if (raw['theme'] === 'dark' || raw['theme'] === 'light') {
        safe.theme = raw['theme']
      }
      if (typeof raw['chatFontSize'] === 'number' && Number.isFinite(raw['chatFontSize'])) {
        safe.chatFontSize = Math.min(
          CHAT_FONT_SIZE_MAX,
          Math.max(CHAT_FONT_SIZE_MIN, Math.round(raw['chatFontSize']))
        )
      }
      if (typeof raw['idleProcessMinutes'] === 'number' && Number.isFinite(raw['idleProcessMinutes'])) {
        safe.idleProcessMinutes = clampIdleProcessMinutes(raw['idleProcessMinutes'])
      }
      if (typeof raw['sendOnEnter'] === 'boolean') {
        safe.sendOnEnter = raw['sendOnEnter']
      }
      if (typeof raw['autoCopySelection'] === 'boolean') {
        safe.autoCopySelection = raw['autoCopySelection']
      }
      if (typeof raw['loopsEnabled'] === 'boolean') {
        safe.loopsEnabled = raw['loopsEnabled']
      }
      if (typeof raw['loopCloseSession'] === 'boolean') {
        safe.loopCloseSession = raw['loopCloseSession']
      }
      if (typeof raw['kanbanEnabled'] === 'boolean') {
        safe.kanbanEnabled = raw['kanbanEnabled']
      }
      if (typeof raw['browserEnabled'] === 'boolean') {
        safe.browserEnabled = raw['browserEnabled']
      }
      if (typeof raw['browserAgentPanel'] === 'boolean') {
        safe.browserAgentPanel = raw['browserAgentPanel']
      }
      if (typeof raw['backgroundSessions'] === 'boolean') {
        safe.backgroundSessions = raw['backgroundSessions']
      }
      if (typeof raw['autoSessionRename'] === 'boolean') {
        safe.autoSessionRename = raw['autoSessionRename']
      }
      if (typeof raw['handoffEnabled'] === 'boolean') {
        safe.handoffEnabled = raw['handoffEnabled']
      }
      if (typeof raw['gitlabEnabled'] === 'boolean') {
        safe.gitlabEnabled = raw['gitlabEnabled']
      }
      if (typeof raw['gitlabAgentMerge'] === 'boolean') {
        safe.gitlabAgentMerge = raw['gitlabAgentMerge']
      }
      if (typeof raw['gitlabCheckoutDiff'] === 'boolean') {
        safe.gitlabCheckoutDiff = raw['gitlabCheckoutDiff']
      }
      if (typeof raw['dbSqlPreview'] === 'boolean') {
        safe.dbSqlPreview = raw['dbSqlPreview']
      }
      if (raw['projectAdvanced'] !== null && typeof raw['projectAdvanced'] === 'object' && !Array.isArray(raw['projectAdvanced'])) {
        safe.projectAdvanced = mergeProjectAdvancedMap(raw['projectAdvanced'])
      }
      if (typeof raw['kanbanTheme'] === 'string' && raw['kanbanTheme'].trim().length > 0) {
        safe.kanbanTheme = raw['kanbanTheme'].trim().slice(0, 32)
      }
      if (raw['language'] === 'en' || raw['language'] === 'ru') {
        safe.language = raw['language']
      }
      if (raw['panels'] !== null && typeof raw['panels'] === 'object' && !Array.isArray(raw['panels'])) {
        const src = raw['panels'] as Record<string, unknown>
        const panels: Settings['panels'] = {}
        for (const name of ['git', 'files', 'terminal', 'kanban', 'gitlog', 'transferlog', 'db', 'deploy', 'sessions', 'browser', 'gitlab'] as const) {
          const p = src[name]
          if (p === null || typeof p !== 'object' || Array.isArray(p)) continue
          const entry: PanelPrefs = {}
          const rec = p as Record<string, unknown>
          if (typeof rec['open'] === 'boolean') entry.open = rec['open']
          if (typeof rec['width'] === 'number' && Number.isFinite(rec['width'])) entry.width = rec['width']
          if (typeof rec['height'] === 'number' && Number.isFinite(rec['height'])) entry.height = rec['height']
          if (typeof rec['devTools'] === 'boolean') entry.devTools = rec['devTools']
          if (typeof rec['devToolsHeight'] === 'number' && Number.isFinite(rec['devToolsHeight'])) {
            entry.devToolsHeight = Math.min(Math.max(Math.round(rec['devToolsHeight']), 120), 2000)
          }
          panels[name] = entry
        }
        safe.panels = panels
      }
      if (Array.isArray(raw['projects'])) {
        const projects = raw['projects'].filter(isProjectEntry)
        safe.projects = projects
      }
      if (typeof raw['piPathSsh'] === 'string') {
        safe.piPathSsh = raw['piPathSsh']
      }
      if (raw['sshServers'] !== undefined) {
        safe.sshServers = mergeSshServers(raw['sshServers'])
      }
      if (raw['projectDbConnections'] !== null && typeof raw['projectDbConnections'] === 'object' && !Array.isArray(raw['projectDbConnections'])) {
        safe.projectDbConnections = mergeProjectDbConnections(raw['projectDbConnections'])
      }
      if (raw['projectDeployTargets'] !== null && typeof raw['projectDeployTargets'] === 'object' && !Array.isArray(raw['projectDeployTargets'])) {
        safe.projectDeployTargets = mergeProjectDeployTargets(raw['projectDeployTargets'])
      }
      if (raw['projectBrowserProfiles'] !== null && typeof raw['projectBrowserProfiles'] === 'object' && !Array.isArray(raw['projectBrowserProfiles'])) {
        safe.projectBrowserProfiles = mergeProjectBrowserProfiles(raw['projectBrowserProfiles'])
      }
      if (raw['projectGitRepos'] !== null && typeof raw['projectGitRepos'] === 'object' && !Array.isArray(raw['projectGitRepos'])) {
        safe.projectGitRepos = mergeProjectGitRepos(raw['projectGitRepos'])
      }
      if (raw['notifications'] !== null && typeof raw['notifications'] === 'object' && !Array.isArray(raw['notifications'])) {
        safe.notifications = mergeNotifications(raw['notifications'])
      }
      if (raw['expandedProjects'] !== null && typeof raw['expandedProjects'] === 'object' && !Array.isArray(raw['expandedProjects'])) {
        safe.expandedProjects = mergeExpandedProjects(raw['expandedProjects'])
      }
      if (raw['kanbanBoardsExpanded'] !== null && typeof raw['kanbanBoardsExpanded'] === 'object' && !Array.isArray(raw['kanbanBoardsExpanded'])) {
        safe.kanbanBoardsExpanded = mergeExpandedProjects(raw['kanbanBoardsExpanded'])
      }
      if (raw['kanbanColumnsCollapsed'] !== null && typeof raw['kanbanColumnsCollapsed'] === 'object' && !Array.isArray(raw['kanbanColumnsCollapsed'])) {
        safe.kanbanColumnsCollapsed = mergeExpandedProjects(raw['kanbanColumnsCollapsed'])
      }
      if (raw['leftRailPanel'] === 'projects' || raw['leftRailPanel'] === 'status' || raw['leftRailPanel'] === null) {
        safe.leftRailPanel = raw['leftRailPanel']
      }
      if (raw['statusGroupOrder'] !== undefined) {
        safe.statusGroupOrder = mergeStatusGroupOrder(raw['statusGroupOrder'])
      }
      if (raw['statusGroupsCollapsed'] !== null && typeof raw['statusGroupsCollapsed'] === 'object' && !Array.isArray(raw['statusGroupsCollapsed'])) {
        safe.statusGroupsCollapsed = mergeExpandedProjects(raw['statusGroupsCollapsed'])
      }
      if (raw['kanbanCardAttention'] !== null && typeof raw['kanbanCardAttention'] === 'object' && !Array.isArray(raw['kanbanCardAttention'])) {
        safe.kanbanCardAttention = mergeKanbanCardAttention(raw['kanbanCardAttention'])
      }
      if (raw['terminalTabs'] !== null && typeof raw['terminalTabs'] === 'object' && !Array.isArray(raw['terminalTabs'])) {
        safe.terminalTabs = mergeTerminalTabs(raw['terminalTabs'])
      }
      if (raw['projectTabs'] !== null && typeof raw['projectTabs'] === 'object' && !Array.isArray(raw['projectTabs'])) {
        safe.projectTabs = mergeProjectTabs(raw['projectTabs'])
      }
      if (raw['openSessionTabs'] !== undefined) {
        safe.openSessionTabs = mergeOpenSessionTabs(raw['openSessionTabs'])
      }
      if (raw['sessionToggles'] !== undefined) {
        safe.sessionToggles = mergeSessionToggles(raw['sessionToggles'])
      }
      if (raw['loops'] !== undefined) {
        safe.loops = mergeLoops(raw['loops'])
      }
      if (raw['pinnedBranches'] !== null && typeof raw['pinnedBranches'] === 'object' && !Array.isArray(raw['pinnedBranches'])) {
        safe.pinnedBranches = mergePinnedBranches(raw['pinnedBranches'])
      }
      if (typeof raw['lastProjectKey'] === 'string' || raw['lastProjectKey'] === null) {
        safe.lastProjectKey = raw['lastProjectKey'] as string | null
      }
    }
    const next = settings.set(safe)
    loops.stopWhere((project) => !advancedFlag(next, project, 'loopsEnabled'))
    notifications?.onSettingsChanged(next)
    // Секреты удалённых SSH-серверов чистим (id больше нет в списке).
    try {
      const ssh = getSshService()
      const known = new Set(next.sshServers.map((s) => s.id))
      for (const id of ssh.removedServerIds(known)) ssh.deleteSecret(id)
    } catch {
      // ssh-сервис мог не инициализироваться
    }
    // Секреты БД здесь не чистим: merged-карта может временно не видеть подключения проекта
    // (каталог недоступен, например выключенная WSL VM) — очистка стирала бы живые пароли.
    // Секреты удаляются только явно: db:connection-delete и removeProject (перебор подключений).
    return next
  })

  router.handle(SSH_TEST_CHANNEL, async (server: unknown, secret: unknown): Promise<SshTestResult> => {
    if (!isSshServerEntry(server)) return { ok: false, error: 'Invalid server', fingerprint: null, home: null, piPath: null }
    if (!isSshSecretInput(secret)) secret = null
    try {
      return await getSshService().test(server, secret as SshSecretInput | null)
    } catch (err) {
      return { ok: false, error: errorMessage(err), fingerprint: null, home: null, piPath: null }
    }
  })

  router.handle(SSH_LIST_DIR_CHANNEL, async (server: unknown, path: unknown, secret: unknown): Promise<SshListDirResult> => {
    if (!isSshServerEntry(server) || typeof path !== 'string') return { ok: false, error: 'Invalid request', path: '', entries: [] }
    if (!isSshSecretInput(secret)) secret = null
    try {
      const ssh = getSshService()
      const pfs = new SshProjectFs(() => ssh.sftp(server, secret as SshSecretInput | null))
      const entries = await pfs.readdir(path)
      const sorted = entries
        .map((item) => ({ name: item.name, isDir: item.isDir }))
        .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
      return { ok: true, error: null, path, entries: sorted }
    } catch (err) {
      return { ok: false, error: errorMessage(err), path, entries: [] }
    }
  })

  router.handle(SSH_SECRET_STATUS_CHANNEL, (serverId: unknown): SshSecretStatus => {
    if (typeof serverId !== 'string' || serverId.length === 0) return { hasPassword: false, hasKeyPassphrase: false }
    try {
      const ssh = getSshService()
      return { hasPassword: ssh.hasPassword(serverId), hasKeyPassphrase: ssh.hasKeyPassphrase(serverId) }
    } catch {
      return { hasPassword: false, hasKeyPassphrase: false }
    }
  })

  router.handle(SSH_SET_SECRET_CHANNEL, async (serverId: unknown, patch: unknown): Promise<SshOpResult> => {
    if (typeof serverId !== 'string' || serverId.length === 0 || patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
      return { ok: false, error: 'Invalid request' }
    }
    try {
      const raw = patch as Record<string, unknown>
      const clean: { password?: string | null; keyPassphrase?: string | null } = {}
      if (raw['password'] === null || typeof raw['password'] === 'string') clean.password = raw['password'] as string | null
      if (raw['keyPassphrase'] === null || typeof raw['keyPassphrase'] === 'string') clean.keyPassphrase = raw['keyPassphrase'] as string | null
      getSshService().setSecret(serverId, clean)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  })

  router.handle(SSH_FORGET_HOST_KEY_CHANNEL, (server: unknown): SshOpResult => {
    if (!isSshServerEntry(server)) return { ok: false, error: 'Invalid server' }
    try {
      getSshService().forgetHostKey(server)
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  })

  router.handle(DB_CONNECTIONS_LIST_CHANNEL, (projectKey: unknown): DbConnectionsResult => {
    if (typeof projectKey !== 'string' || projectKey.length === 0) return { ok: false, error: 'Invalid request', connections: [] }
    return { ok: true, error: null, connections: settings.get().projectDbConnections[projectKey] ?? [] }
  })

  router.handle(DB_CONNECTION_SAVE_CHANNEL, (projectKey: unknown, entry: unknown, secrets: unknown): Promise<DbConnectionsResult> => {
    if (typeof projectKey !== 'string' || projectKey.length === 0) {
      return Promise.resolve({ ok: false, error: 'Invalid request', connections: [] })
    }
    const current = settings.get().projectDbConnections[projectKey] ?? []
    if (!isDbConnectionEntry(entry)) return Promise.resolve({ ok: false, error: 'Invalid connection', connections: current })
    const clean = mergeDbConnections([entry])
    if (clean.length === 0) return Promise.resolve({ ok: false, error: 'Invalid connection', connections: current })
    const saved = clean[0]
    const map = settings.get().projectDbConnections
    const next = settings.set({
      projectDbConnections: { ...map, [projectKey]: [...(map[projectKey] ?? []).filter((c) => c.id !== saved.id), saved] }
    })
    if (isDbSecretInput(secrets)) {
      const patch: { password?: string | null; sshPassword?: string | null; sshKeyPassphrase?: string | null } = {}
      const raw = secrets as Record<string, unknown>
      if (raw['password'] === null || typeof raw['password'] === 'string') patch.password = raw['password'] as string | null
      if (raw['sshPassword'] === null || typeof raw['sshPassword'] === 'string') patch.sshPassword = raw['sshPassword'] as string | null
      if (raw['sshKeyPassphrase'] === null || typeof raw['sshKeyPassphrase'] === 'string') patch.sshKeyPassphrase = raw['sshKeyPassphrase'] as string | null
      db.setSecrets(saved.id, patch)
    }
    // Конфиг мог измениться — старый пул закрываем, следующий запрос переподключится.
    void db.disconnect(saved.id)
    return Promise.resolve({ ok: true, error: null, connections: next.projectDbConnections[projectKey] ?? [] })
  })

  router.handle(DB_CONNECTION_DELETE_CHANNEL, (projectKey: unknown, connectionId: unknown): Promise<DbConnectionsResult> => {
    if (typeof projectKey !== 'string' || projectKey.length === 0 || typeof connectionId !== 'string' || connectionId.length === 0) {
      return Promise.resolve({ ok: false, error: 'Invalid request', connections: [] })
    }
    const map = settings.get().projectDbConnections
    const next = settings.set({ projectDbConnections: { ...map, [projectKey]: (map[projectKey] ?? []).filter((c) => c.id !== connectionId) } })
    db.deleteSecrets(connectionId)
    void db.disconnect(connectionId)
    return Promise.resolve({ ok: true, error: null, connections: next.projectDbConnections[projectKey] ?? [] })
  })

  router.handle(DB_CONNECTION_TEST_CHANNEL, async (entry: unknown, secrets: unknown): Promise<DbTestResult> => {
    if (!isDbConnectionEntry(entry)) return { ok: false, error: 'Invalid connection', serverVersion: null }
    const draft = isDbSecretInput(secrets) ? (secrets as DbSecretInput) : null
    return await db.test(entry, draft)
  })

  router.handle(DB_SCHEMAS_CHANNEL, (connectionId: unknown): Promise<DbSchemasResult> => {
    if (typeof connectionId !== 'string' || connectionId.length === 0) return Promise.resolve({ ok: false, error: 'Invalid request', schemas: [] })
    return db.schemas(connectionId)
  })

  router.handle(DB_TABLES_CHANNEL, (connectionId: unknown, schema: unknown): Promise<DbTablesResult> => {
    if (typeof connectionId !== 'string' || connectionId.length === 0 || typeof schema !== 'string' || schema.length === 0) {
      return Promise.resolve({ ok: false, error: 'Invalid request', tables: [] })
    }
    return db.tables(connectionId, schema)
  })

  router.handle(DB_TABLE_DATA_CHANNEL, (input: unknown): Promise<DbTableDataResult> => {
    if (!isDbTableDataInput(input)) {
      return Promise.resolve({ ok: false, error: 'Invalid request', columns: [], rows: [], total: null, primaryKeys: [] })
    }
    return db.tableData(input)
  })

  router.handle(DB_SUBMIT_PREVIEW_CHANNEL, (input: unknown): DbSubmitPreviewResult => {
    if (!isDbSubmitInput(input)) return { ok: false, error: 'Invalid request', statements: [] }
    return db.submitPreview(input)
  })

  router.handle(DB_SUBMIT_CHANNEL, (input: unknown): Promise<DbSubmitResult> => {
    if (!isDbSubmitInput(input) || input.changes.length === 0) {
      return Promise.resolve({ ok: false, error: 'Invalid request', rowsAffected: null })
    }
    return db.submit(input)
  })

  router.handle(DB_QUERY_CHANNEL, (connectionId: unknown, sql: unknown): Promise<DbQueryResult> => {
    if (typeof connectionId !== 'string' || connectionId.length === 0 || typeof sql !== 'string' || sql.trim().length === 0) {
      return Promise.resolve({ ok: false, error: 'Invalid request', columns: [], rows: [], rowsAffected: null, isSelect: false })
    }
    return db.query(connectionId, sql)
  })

  router.handle(DB_DISCONNECT_CHANNEL, (connectionId: unknown): Promise<DbOpResult> => {
    if (typeof connectionId !== 'string' || connectionId.length === 0) return Promise.resolve({ ok: false, error: 'Invalid request' })
    return db.disconnect(connectionId)
  })

  router.handle(DEPLOY_TEST_CHANNEL, async (entry: unknown): Promise<DeployTestResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(entry)) return { ok: false, error: 'Invalid deploy target' }
    return await deploy.test(entry)
  })

  router.handle(DEPLOY_SYNC_STATUS_CHANNEL, (project: unknown): Promise<DeployOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isProjectEntry(project)) return Promise.resolve({ ok: false, error: 'Invalid request', uploaded: 0, deleted: 0 })
    return deploy.onTurnEnd(project)
  })

  router.handle(DEPLOY_SYNC_CHECKOUT_CHANNEL, (project: unknown): Promise<DeployOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isProjectEntry(project)) return Promise.resolve({ ok: false, error: 'Invalid request', uploaded: 0, deleted: 0 })
    return deploy.onCheckout(project)
  })

  router.handle(DEPLOY_LIST_DIR_CHANNEL, async (target: unknown, path: unknown): Promise<SshListDirResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid deploy target', path: '', entries: [] }
    }
    return deploy.listDir(target, path)
  })

  router.handle(DEPLOY_RENAME_CHANNEL, async (target: unknown, from: unknown, to: unknown): Promise<SshOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof from !== 'string' || typeof to !== 'string') {
      return { ok: false, error: 'Invalid deploy target' }
    }
    return deploy.rename(target, from, to)
  })

  router.handle(DEPLOY_DELETE_CHANNEL, async (target: unknown, path: unknown): Promise<SshOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid deploy target' }
    }
    return deploy.remove(target, path)
  })

  router.handle(DEPLOY_READ_FILE_CHANNEL, async (target: unknown, path: unknown): Promise<FileReadResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid deploy target', content: '' }
    }
    return deploy.readFile(target, path)
  })

  router.handle(DEPLOY_WRITE_FILE_CHANNEL, async (target: unknown, path: unknown, content: unknown): Promise<SshOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof path !== 'string' || typeof content !== 'string') {
      return { ok: false, error: 'Invalid deploy target' }
    }
    return deploy.writeFile(target, path, content)
  })

  router.handle(DEPLOY_UPLOAD_HERE_CHANNEL, async (project: unknown, target: unknown, path: unknown): Promise<DeployOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isProjectEntry(project) || !isDeployTargetEntry(target) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid deploy target', uploaded: 0, deleted: 0 }
    }
    return deploy.uploadHere(project, target, path)
  })

  router.handle(DEPLOY_DOWNLOAD_HERE_CHANNEL, async (project: unknown, target: unknown, path: unknown): Promise<DeployOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isProjectEntry(project) || !isDeployTargetEntry(target) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid deploy target', uploaded: 0, deleted: 0 }
    }
    return deploy.downloadHere(project, target, path)
  })

  router.handle(DEPLOY_CHMOD_CHANNEL, async (target: unknown, path: unknown, mode: unknown): Promise<SshOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof path !== 'string' || typeof mode !== 'number') {
      return { ok: false, error: 'Invalid deploy target' }
    }
    return deploy.chmod(target, path, mode)
  })

  router.handle(DEPLOY_STAT_CHANNEL, async (target: unknown, path: unknown): Promise<DeployStatResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid deploy target', isDir: false, size: 0, mode: 0 }
    }
    return deploy.statEntry(target, path)
  })

  router.handle(DEPLOY_COPY_CHANNEL, async (target: unknown, from: unknown, to: unknown): Promise<SshOpResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isDeployTargetEntry(target) || typeof from !== 'string' || typeof to !== 'string') {
      return { ok: false, error: 'Invalid deploy target' }
    }
    return deploy.copyPath(target, from, to)
  })

  router.handle(DEPLOY_COMPARE_CHANNEL, async (project: unknown, target: unknown, relPath: unknown): Promise<DeployCompareResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isProjectEntry(project) || !isDeployTargetEntry(target) || typeof relPath !== 'string') {
      return { ok: false, error: 'Invalid deploy target', rootRel: '', remoteRoot: '', rows: [] }
    }
    return deploy.compare(project, target, relPath)
  })

  router.handle(DEPLOY_SYNC_APPLY_CHANNEL, async (project: unknown, target: unknown, rootRel: unknown, items: unknown): Promise<DeploySyncApplyResult> => {
    const deploy = notifications?.deploy
    if (deploy === undefined || !isProjectEntry(project) || !isDeployTargetEntry(target) || typeof rootRel !== 'string' || !isSyncApplyItems(items)) {
      return { ok: false, error: 'Invalid request', uploaded: 0, downloaded: 0, deletedRemote: 0, deletedLocal: 0, failures: [] }
    }
    return deploy.syncApply(project, target, rootRel, items)
  })

  router.handle(SESSIONS_LIST_CHANNEL, () => {
    // Восстановленные вкладки поднимаем при первом списке — окно уже готово получать реплей транскрипта.
    piHost.ensureAllStarted()
    notifications?.bridge.syncSessions()
    return {
      active: piHost.statuses().map((s) => ({
        ...s,
        telegram: notifications?.bridge.telegramEnabledFor(s.hostId) ?? false,
        shared: notifications?.bridge.sharedFor(s.hostId) ?? false
      }))
    }
  })

  router.handle(SESSIONS_HISTORY_CHANNEL, async (project: unknown, limit: unknown) => {
    if (!isProjectEntry(project)) return []
    return listProjectHistory(project, settings.get(), typeof limit === 'number' && Number.isInteger(limit) && limit > 0 ? limit : undefined)
  })

  router.handle(SESSIONS_ACTIVATE_PROJECT_CHANNEL, (key: unknown) => {
    // Переключение проекта в renderer: подъём отложенных восстановленных вкладок (ленивая загрузка).
    if (typeof key === 'string') piHost.activateProject(key)
  })

  router.handle(SESSIONS_NEW_CHANNEL, (project: unknown) => {
    if (!isProjectEntry(project)) throw new Error('Invalid project')
    const created = piHost.create(project)
    // Кэша каталога ещё нет — поднимаем сессию сразу, чтобы модель/thinking были видны до первого промпта.
    if (!piHost.hasCatalog(project.kind)) void created.ensureStarted().catch(() => {})
    return { hostId: created.id }
  })

  router.handle(PROJECTS_REVEAL_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    let target = project.dir
    if (project.kind === 'wsl' && stripWslUncPrefix(target) !== null) {
      const distro = settings.get().wslDistro.trim() || (await listWslDistros())[0]
      if (distro === undefined) return { ok: false, error: 'WSL distro not found' }
      target = buildWslUncPath(distro, stripWslUncPrefix(target)!)
    }
    ipc.showItemInFolder(target)
    return { ok: true, error: null }
  })

  router.handle(SESSIONS_OPEN_CHANNEL, async (project: unknown, sessionFile: unknown, title: unknown) => {
    if (!isProjectEntry(project) || typeof sessionFile !== 'string' || sessionFile.length === 0) {
      return { ok: false, error: 'Invalid session request', hostId: null }
    }
    const current = settings.get()
    const root = await resolveSessionsRoot(project, current)
    if (root === null) return { ok: false, error: 'Sessions directory not found', hostId: null }
    const cwd = await projectBackendCwd(project, current)
    const pfs = sessionsFs(project, current)
    const checked = checkSessionPath(pfs, root, cwd, sessionFile)
    if ('error' in checked) return { ok: false, error: checked.error, hostId: null }
    const backendPath = await toBackendPath(project, current, sessionFile)
    // Сессия worktree: пересоздать worktree по имени из cwd заголовка (порт openSessionTab jb-pi).
    let hostProject = project
    const header = await readSessionHeader(pfs, checked.path)
    const wtName = header !== null ? worktreeNameFromCwd(header.cwd) : null
    if (wtName !== null) {
      const wt = await git.worktreeCreate(project, wtName)
      if (!wt.ok || wt.dir === null) return { ok: false, error: wt.error, hostId: null }
      hostProject = { kind: project.kind, dir: wt.dir }
    }
    const created = piHost.create(hostProject, backendPath, { seedTitle: typeof title === 'string' ? title : null })
    void created.ensureStarted().catch(() => {})
    return { ok: true, error: null, hostId: created.id }
  })

  router.handle(WORKTREE_CREATE_CHANNEL, async (project: unknown, name: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string') {
      return { ok: false, error: 'Invalid request', dir: null, name: '', branch: null }
    }
    return git.worktreeCreate(project, name)
  })

  router.handle(WORKTREE_REMOVE_CHANNEL, async (project: unknown, name: unknown, force: unknown, closeHostIds: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string' || typeof force !== 'boolean') {
      return { ok: false, error: 'Invalid request', uncommitted: false }
    }
    // Запущенная сессия держит cwd внутри worktree — процесс блокирует каталог, git снимает его.
    if (Array.isArray(closeHostIds)) {
      for (const id of closeHostIds) {
        if (typeof id !== 'string') continue
        loops.forget(id)
        await piHost.closeAndWait(id)
      }
    }
    return git.worktreeRemove(project, name, force)
  })

  router.handle(SESSIONS_TRANSCRIPT_CHANNEL, async (project: unknown, sessionPath: unknown) => {
    if (!isProjectEntry(project) || typeof sessionPath !== 'string' || sessionPath.length === 0) {
      return { ok: false, error: 'Invalid request', events: [] }
    }
    const current = settings.get()
    const root = await resolveSessionsRoot(project, current)
    if (root === null) return { ok: false, error: 'Sessions directory not found', events: [] }
    const cwd = await projectBackendCwd(project, current)
    const pfs = sessionsFs(project, current)
    const checked = checkSessionPath(pfs, root, cwd, sessionPath)
    if ('error' in checked) return { ok: false, error: checked.error, events: [] }
    try {
      return { ok: true, error: null, events: await readSessionTranscript(pfs, checked.path) }
    } catch (err) {
      return { ok: false, error: errorMessage(err), events: [] }
    }
  })

  router.handle(SESSIONS_CLOSE_CHANNEL, (hostId: unknown, keepAlive: unknown) => {
    if (typeof hostId === 'string') {
      // keepAlive — крестик вкладки: активную петлю не выбрасываем, а отвязываем — она
      // вернётся при переоткрытии вкладки (или после рестарта — из настроек).
      if (keepAlive === true) loops.detach(hostId)
      else loops.forget(hostId)
      scheduled?.forgetHost(hostId)
    }
    // keepAlive=true — крестик вкладки: отключиться, ребёнок демона живёт. Иначе — остановить процесс.
    piHost.close(typeof hostId === 'string' ? hostId : '', { keepAlive: keepAlive === true })
    return { ok: true, error: null }
  })

  router.handle(SESSIONS_BACKGROUND_CHANNEL, (hostId: unknown) => {
    const session = typeof hostId === 'string' ? host(piHost, hostId) : null
    const enabled = session !== null
      ? advancedFlag(settings.get(), session.project, 'backgroundSessions')
      : settings.get().backgroundSessions === true
    if (!enabled) return { ok: false, error: 'Background sessions are disabled' }
    if (typeof hostId === 'string') piHost.background(hostId)
    return { ok: true, error: null }
  })

  router.handle(SESSIONS_RENAME_CHANNEL, async (hostId: unknown, name: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (typeof name !== 'string') return { ok: false, error: 'Session name is empty' }
    return h.rename(name)
  })

  router.handle(SESSIONS_DELETE_HISTORY_CHANNEL, async (project: unknown, sessionPath: unknown) => {
    if (!isProjectEntry(project) || typeof sessionPath !== 'string' || sessionPath.length === 0) {
      return { ok: false, error: 'Invalid request' }
    }
    const current = settings.get()
    const root = await resolveSessionsRoot(project, current)
    if (root === null) return { ok: false, error: 'Sessions directory not found' }
    const backendPath = await toBackendPath(project, current, sessionPath)
    if (piHost.statuses().some((s) => s.sessionFile !== null && s.sessionFile === backendPath)) {
      return { ok: false, error: 'Session is active — close it first' }
    }
    const cwd = await projectBackendCwd(project, current)
    return deleteSessionFile(sessionsFs(project, current), root, cwd, sessionPath)
  })

  router.handle(SESSIONS_CHOOSE_DIR_CHANNEL, async (kind: unknown) => {
    if (kind !== 'native' && kind !== 'wsl') return { ok: false, dir: null }
    const defaultPath = await chooseDefaultPath(kind, settings.get())
    const result = await ipc.chooseDirectory(defaultPath)
    if (result.canceled || result.paths.length === 0) return { ok: false, dir: null }
    return { ok: true, dir: result.paths[0] }
  })

  router.handle(SESSION_PROMPT_CHANNEL, async (hostId: unknown, text: unknown, images: unknown, behavior: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { ok: false, error: 'Message is empty' }
    }
    const promptBehavior = behavior === 'steer' || behavior === 'followUp' ? behavior : undefined
    return h.prompt(text, isPathList(images) ? images : [], promptBehavior)
  })

  router.handle(SESSION_EDIT_PROMPT_CHANNEL, async (hostId: unknown, text: unknown, occurrence: unknown, newText: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (typeof text !== 'string' || text.trim().length === 0 || typeof newText !== 'string' || newText.trim().length === 0) {
      return { ok: false, error: 'Message is empty' }
    }
    if (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 0) {
      return { ok: false, error: 'Invalid prompt occurrence' }
    }
    return h.editPrompt(text, occurrence, newText)
  })

  router.handle(SESSION_REWIND_CHANNEL, async (hostId: unknown, text: unknown, occurrence: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found', codeRestored: null }
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { ok: false, error: 'Message is empty', codeRestored: null }
    }
    if (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 0) {
      return { ok: false, error: 'Invalid prompt occurrence', codeRestored: null }
    }
    return h.rewind(text, occurrence)
  })

  router.handle(SESSION_FORK_CHANNEL, async (hostId: unknown, userText: unknown, occurrence: unknown) => {
    const parent = host(piHost, hostId)
    if (parent === null) return { ok: false, error: 'Session not found' }
    if (parent.streaming) return { ok: false, error: 'Session is busy — wait for the current turn to finish' }
    if (userText !== null && (typeof userText !== 'string' || userText.trim().length === 0)) {
      return { ok: false, error: 'Invalid fork point' }
    }
    if (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 0) {
      return { ok: false, error: 'Invalid prompt occurrence' }
    }
    const forked = piHost.createFork(parent.id, { userText: typeof userText === 'string' ? userText : null, occurrence })
    if (forked === null) return { ok: false, error: 'Session file is not available for forking' }
    try {
      await forked.ensureStarted()
    } catch (err) {
      piHost.close(forked.id)
      return { ok: false, error: errorMessage(err) }
    }
    return { ok: true, error: null, hostId: forked.id }
  })

  router.handle(SESSION_ABORT_CHANNEL, (hostId: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    // Stop юзера при активной петле — пауза: ход прерывается, следующая итерация не спавнится.
    if (typeof hostId === 'string') loops.pause(hostId)
    return h.abort()
  })

  router.handle(SESSION_ABORT_RETRY_CHANNEL, (hostId: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    return h.abortRetry()
  })

  router.handle(LOOP_START_CHANNEL, (hostId: unknown, prompt: unknown, maxIterations: unknown, exitCondition: unknown) => {
    const session = typeof hostId === 'string' ? host(piHost, hostId) : null
    const loopsOn = session !== null
      ? advancedFlag(settings.get(), session.project, 'loopsEnabled')
      : settings.get().loopsEnabled
    if (!loopsOn) return { ok: false, error: 'Loops are disabled in settings' }
    if (typeof hostId !== 'string' || typeof prompt !== 'string' || prompt.trim().length === 0 || typeof maxIterations !== 'number') {
      return { ok: false, error: 'Invalid loop request' }
    }
    if (typeof exitCondition !== 'string') {
      return { ok: false, error: 'Invalid loop request' }
    }
    const info = loops.start(hostId, prompt, maxIterations, exitCondition.trim())
    return info === null ? { ok: false, error: 'Session not found' } : { ok: true, error: null }
  })

  router.handle(LOOP_STOP_CHANNEL, (hostId: unknown) => {
    if (typeof hostId !== 'string') return { ok: false, error: 'Invalid loop request' }
    const info = loops.stop(hostId)
    return info === null ? { ok: false, error: 'Loop is not active' } : { ok: true, error: null }
  })

  router.handle(LOOP_RESUME_CHANNEL, (hostId: unknown) => {
    const session = typeof hostId === 'string' ? host(piHost, hostId) : null
    const loopsOn = session !== null
      ? advancedFlag(settings.get(), session.project, 'loopsEnabled')
      : settings.get().loopsEnabled
    if (!loopsOn) return { ok: false, error: 'Loops are disabled in settings' }
    if (typeof hostId !== 'string') return { ok: false, error: 'Invalid loop request' }
    const info = loops.resume(hostId)
    return info === null ? { ok: false, error: 'Loop is not found' } : { ok: true, error: null }
  })

  router.handle(LOOP_SET_REMAINING_CHANNEL, (hostId: unknown, remaining: unknown) => {
    if (typeof hostId !== 'string' || typeof remaining !== 'number') return { ok: false, error: 'Invalid loop request' }
    const info = loops.setRemaining(hostId, remaining)
    return info === null ? { ok: false, error: 'Loop is not active' } : { ok: true, error: null }
  })

  router.handle(LOOP_GET_CHANNEL, (hostId: unknown) => {
    return typeof hostId === 'string' ? loops.get(hostId) : null
  })

  router.handle(LOOPS_SNAPSHOT_CHANNEL, () => loops.snapshot())

  router.handle(SESSION_QUEUE_CLEAR_CHANNEL, (hostId: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    return h.queueClear()
  })

  router.handle(SESSION_QUEUE_REMOVE_CHANNEL, (hostId: unknown, kind: unknown, index: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (kind !== 'steering' && kind !== 'followUp') return { ok: false, error: 'Unknown queue kind' }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return { ok: false, error: 'Invalid queue index' }
    }
    return h.queueRemove(kind, index)
  })

  router.handle(SESSION_QUEUE_TAKE_CHANNEL, (hostId: unknown, kind: unknown, index: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (kind !== 'steering' && kind !== 'followUp') return { ok: false, error: 'Unknown queue kind' }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return { ok: false, error: 'Invalid queue index' }
    }
    return h.queueTake(kind, index)
  })

  router.handle(SESSION_QUEUE_CONVERT_CHANNEL, (hostId: unknown, kind: unknown, index: unknown, toKind: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if ((kind !== 'steering' && kind !== 'followUp') || (toKind !== 'steering' && toKind !== 'followUp')) {
      return { ok: false, error: 'Unknown queue kind' }
    }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
      return { ok: false, error: 'Invalid queue index' }
    }
    return h.queueConvert(kind, index, toKind)
  })

  router.handle(SESSION_SCHEDULE_CHANNEL, (input: unknown) => {
    if (scheduled === undefined) return { ok: false, error: 'Scheduler is not available' }
    const parsed = parseScheduleInput(input)
    if (parsed === null) return { ok: false, error: 'Invalid schedule request' }
    return scheduled.schedule(parsed)
  })

  router.handle(SESSION_SCHEDULED_LIST_CHANNEL, () =>
    scheduled === undefined
      ? { ok: false, error: 'Scheduler is not available', items: [] }
      : { ok: true, error: null, items: scheduled.list() }
  )

  router.handle(SESSION_SCHEDULED_CANCEL_CHANNEL, (id: unknown) => {
    if (scheduled === undefined) return { ok: false, error: 'Scheduler is not available' }
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid schedule request' }
    return scheduled.cancel(id)
  })

  router.handle(SESSION_COMMANDS_CHANNEL, (hostId: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found', commands: [] }
    return h.commands().then((commands) => ({ ok: true, error: null, commands }))
  })

  router.handle(SESSION_CONTEXT_BREAKDOWN_CHANNEL, async (hostId: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found', breakdown: null }
    return h.contextBreakdown()
  })

  router.handle(SESSION_SET_MODEL_CHANNEL, (hostId: unknown, key: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (typeof key !== 'string' || key.trim().length === 0) {
      return { ok: false, error: 'Model key is empty' }
    }
    const result = h.setModel(key)
    return result.then((r) => {
      if (r.ok) settings.set({ lastModel: key })
      return r
    })
  })

  router.handle(SESSION_SET_THINKING_CHANNEL, (hostId: unknown, level: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (typeof level !== 'string' || level.trim().length === 0) {
      return { ok: false, error: 'Thinking level is empty' }
    }
    const result = h.setThinkingLevel(level)
    return result.then((r) => {
      if (r.ok) settings.set({ lastThinkingLevel: level })
      return r
    })
  })

  router.handle(SESSION_RESPOND_DIALOG_CHANNEL, (hostId: unknown, id: unknown, answer: unknown) => {
    const h = host(piHost, hostId)
    if (h === null) return { ok: false, error: 'Session not found' }
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Dialog id is empty' }
    if (!isDialogAnswer(answer)) return { ok: false, error: 'Invalid dialog answer' }
    const result = h.respondDialog(id, answer)
    if (result.ok && typeof hostId === 'string') notifications?.bridge.answerUiFromPc(hostId, id)
    return result
  })

  router.handle(SESSION_PENDING_DIALOGS_CHANNEL, () => piHost.pendingDialogs())

  router.handle(GIT_STATUS_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', status: null }
    return git.status(project, parseRepo(repo))
  })

  router.handle(GIT_FILE_DIFF_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string' || path.length === 0) {
      return { ok: false, error: 'Invalid request', original: '', modified: '' }
    }
    return git.fileDiff(project, path)
  })

  router.handle(GIT_STAGE_CHANNEL, async (project: unknown, paths: unknown) => {
    if (!isProjectEntry(project) || !isPathList(paths)) return { ok: false, error: 'Invalid request' }
    return git.stage(project, paths)
  })

  router.handle(GIT_UNSTAGE_CHANNEL, async (project: unknown, paths: unknown) => {
    if (!isProjectEntry(project) || !isPathList(paths)) return { ok: false, error: 'Invalid request' }
    return git.unstage(project, paths)
  })

  router.handle(GIT_DISCARD_CHANNEL, async (project: unknown, paths: unknown) => {
    if (!isProjectEntry(project) || !isPathList(paths)) return { ok: false, error: 'Invalid request' }
    return git.discard(project, paths)
  })

  router.handle(GIT_COMMIT_CHANNEL, async (project: unknown, message: unknown, amend: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    if (typeof message !== 'string' || message.trim().length === 0) {
      return { ok: false, error: 'Commit message is empty' }
    }
    return git.commit(project, message, amend === true, parseRepo(repo))
  })

  router.handle(GIT_HEAD_MESSAGE_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    return git.headMessage(project, parseRepo(repo))
  })

  router.handle(GIT_PUSH_CHANNEL, async (project: unknown, repo: unknown, tags: unknown, tagsOnly: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    const parsed = parseTagList(tags)
    if (parsed === null) return { ok: false, error: 'Invalid request' }
    return git.push(project, parseRepo(repo), parsed, tagsOnly === true)
  })

  router.handle(GIT_PUSH_PREVIEW_CHANNEL, async (project: unknown, branch: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ...EMPTY_PUSH_PREVIEW, error: 'Invalid project' }
    if (branch !== null && typeof branch !== 'string') return EMPTY_PUSH_PREVIEW
    return git.pushPreview(project, typeof branch === 'string' && branch.length > 0 ? branch : undefined, parseRepo(repo))
  })

  router.handle(GIT_PUSH_BRANCH_CHANNEL, async (project: unknown, branch: unknown, forceWithLease: unknown, repo: unknown, tags: unknown, tagsOnly: unknown) => {
    if (!isProjectEntry(project) || typeof branch !== 'string' || typeof forceWithLease !== 'boolean') {
      return { ok: false, error: 'Invalid request' }
    }
    const parsed = parseTagList(tags)
    if (parsed === null) return { ok: false, error: 'Invalid request' }
    return git.pushBranch(project, branch, forceWithLease, parseRepo(repo), parsed, tagsOnly === true)
  })

  router.handle(GIT_PULL_BRANCH_CHANNEL, async (project: unknown, branch: unknown, mode: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof branch !== 'string' || (mode !== 'rebase' && mode !== 'merge' && mode !== 'ff')) {
      return { ok: false, error: 'Invalid request' }
    }
    return git.pullBranch(project, branch, mode, parseRepo(repo))
  })

  router.handle(GIT_BRANCH_SYNC_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', branches: [] }
    return git.branchSync(project, parseRepo(repo))
  })

  router.handle(GIT_FETCH_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    return git.fetch(project, parseRepo(repo))
  })

  router.handle(GIT_LOG_CHANNEL, async (project: unknown, page: unknown, filter: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', entries: [], hasMore: false }
    const parsed = parseLogFilter(filter)
    return git.log(project, typeof page === 'number' && Number.isInteger(page) && page >= 0 ? page : 0, parsed)
  })

  router.handle(GIT_FIRST_COMMIT_SUBJECT_CHANNEL, async (project: unknown, source: unknown, target: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', subject: null }
    return git.firstCommitSubject(
      project,
      typeof source === 'string' ? source : '',
      typeof target === 'string' ? target : '',
      parseRepo(repo)
    )
  })

  router.handle(GIT_REPOS_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', repos: [] }
    return git.repos(project)
  })

  router.handle(GIT_COMMIT_FILES_CHANNEL, async (project: unknown, hash: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string' || hash.length === 0) {
      return { ok: false, error: 'Invalid request', files: [] }
    }
    return git.commitFiles(project, hash, parseRepo(repo))
  })

  router.handle(GIT_COMMIT_FILE_DIFF_CHANNEL, async (project: unknown, hash: unknown, path: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string' || typeof path !== 'string' || path.length === 0) {
      return { ok: false, error: 'Invalid request', original: '', modified: '' }
    }
    return git.commitFileDiff(project, hash, path, parseRepo(repo))
  })

  router.handle(GIT_GENERATE_MESSAGE_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', message: '' }
    return git.generateCommitMessage(project, parseRepo(repo))
  })

  router.handle(GIT_BRANCHES_CHANNEL, async (project: unknown, all: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', branches: [] }
    return git.branches(project, all === true, parseRepo(repo))
  })

  router.handle(GIT_CHECKOUT_CHANNEL, async (project: unknown, name: unknown, create: unknown, startPoint: unknown, repo: unknown, mode: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string' || typeof create !== 'boolean') {
      return { ok: false, error: 'Invalid request' }
    }
    const checkoutMode = mode === 'force' || mode === 'smart' ? mode : undefined
    return git.checkout(
      project,
      name,
      create,
      typeof startPoint === 'string' ? startPoint : undefined,
      parseRepo(repo),
      checkoutMode
    )
  })

  router.handle(GIT_BRANCH_RENAME_CHANNEL, async (project: unknown, oldName: unknown, newName: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof oldName !== 'string' || typeof newName !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return git.renameBranch(project, oldName, newName, parseRepo(repo))
  })

  router.handle(GIT_BRANCH_DELETE_CHANNEL, async (project: unknown, name: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string') return { ok: false, error: 'Invalid request' }
    return git.deleteBranch(project, name, parseRepo(repo))
  })

  router.handle(GIT_CHERRY_PICK_CHANNEL, async (project: unknown, hash: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string') return { ok: false, error: 'Invalid request' }
    return git.cherryPick(project, hash, parseRepo(repo))
  })

  router.handle(GIT_REVERT_CHANNEL, async (project: unknown, hash: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string') return { ok: false, error: 'Invalid request' }
    return git.revertCommit(project, hash, parseRepo(repo))
  })

  router.handle(GIT_RESET_CHANNEL, async (project: unknown, hash: unknown, mode: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string') return { ok: false, error: 'Invalid request' }
    if (mode !== 'soft' && mode !== 'mixed' && mode !== 'hard') return { ok: false, error: 'Invalid request' }
    return git.resetBranch(project, hash, mode, parseRepo(repo))
  })

  router.handle(GIT_TAG_CREATE_CHANNEL, async (project: unknown, name: unknown, hash: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string' || typeof hash !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return git.tagCreate(project, name, hash, parseRepo(repo))
  })

  router.handle(GIT_TAG_RENAME_CHANNEL, async (project: unknown, oldName: unknown, newName: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof oldName !== 'string' || typeof newName !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return git.tagRename(project, oldName, newName, parseRepo(repo))
  })

  router.handle(GIT_TAG_DELETE_CHANNEL, async (project: unknown, name: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string') return { ok: false, error: 'Invalid request' }
    return git.tagDelete(project, name, parseRepo(repo))
  })

  router.handle(GIT_DROP_COMMIT_CHANNEL, async (project: unknown, hash: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string') return { ok: false, error: 'Invalid request' }
    return git.dropCommit(project, hash, parseRepo(repo))
  })

  router.handle(GIT_EDIT_MESSAGE_CHANNEL, async (project: unknown, hash: unknown, message: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string' || typeof message !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return git.editCommitMessage(project, hash, message, parseRepo(repo))
  })

  router.handle(GIT_SQUASH_INTO_CHANNEL, async (project: unknown, hash: unknown, message: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof hash !== 'string' || typeof message !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return git.squashInto(project, hash, message, parseRepo(repo))
  })

  router.handle(GIT_CONFLICT_STATE_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', state: 'none', repoRoot: null }
    return git.conflictState(project)
  })

  router.handle(GIT_CONFLICT_RESOLVE_CHANNEL, async (project: unknown, path: unknown, side: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string' || path.length === 0 || (side !== 'ours' && side !== 'theirs')) {
      return { ok: false, error: 'Invalid request' }
    }
    return git.conflictResolve(project, path, side)
  })

  router.handle(GIT_CONFLICT_CONTINUE_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    return git.conflictContinue(project)
  })

  router.handle(GIT_CONFLICT_ABORT_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project' }
    return git.conflictAbort(project)
  })

  router.handle(GIT_REBASE_CHANNEL, async (project: unknown, onto: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof onto !== 'string') return { ok: false, error: 'Invalid request' }
    return git.rebaseBranch(project, onto, parseRepo(repo))
  })

  router.handle(GIT_CHECKOUT_REBASE_CHANNEL, async (project: unknown, branch: unknown, onto: unknown, repo: unknown) => {
    if (!isProjectEntry(project) || typeof branch !== 'string' || typeof onto !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return git.checkoutAndRebase(project, branch, onto, parseRepo(repo))
  })

  router.handle(FILES_LIST_CHANNEL, async (project: unknown, dir: unknown) => {
    if (!isProjectEntry(project) || typeof dir !== 'string') {
      return { ok: false, error: 'Invalid request', entries: [] }
    }
    return files.listDir(project, dir)
  })

  router.handle(FILES_READ_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid request', content: '' }
    }
    return files.read(project, path)
  })

  router.handle(FILES_READ_IMAGE_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid request', dataUrl: '' }
    }
    return files.readImage(project, path)
  })

  router.handle(FILES_WRITE_CHANNEL, async (project: unknown, path: unknown, content: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string' || typeof content !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return files.write(project, path, content)
  })

  router.handle(HTTP_ENVS_CHANNEL, async (project: unknown, file: unknown) => {
    if (!isProjectEntry(project) || typeof file !== 'string') {
      return { ok: false, error: 'Invalid request', envs: [], hasPublic: false, hasPrivate: false }
    }
    return http.listEnvs(project, file)
  })

  router.handle(HTTP_ENSURE_ENV_CHANNEL, async (project: unknown, kind: unknown, file: unknown) => {
    if (!isProjectEntry(project) || (kind !== 'public' && kind !== 'private') || typeof file !== 'string') {
      return { ok: false, error: 'Invalid request', path: '' }
    }
    return http.ensureEnvFile(project, kind, file)
  })

  router.handle(HTTP_RUN_CHANNEL, async (project: unknown, input: unknown) => {
    if (!isProjectEntry(project) || input === null || typeof input !== 'object') {
      return invalidRunResult()
    }
    const runInput = input as Partial<HttpRunInput>
    if (
      typeof runInput.file !== 'string' ||
      (typeof runInput.content !== 'string' && runInput.content !== null) ||
      typeof runInput.requestIndex !== 'number' ||
      (typeof runInput.env !== 'string' && runInput.env !== null)
    ) {
      return invalidRunResult()
    }
    return http.run(project, {
      file: runInput.file,
      content: runInput.content,
      requestIndex: runInput.requestIndex,
      env: runInput.env
    })
  })

  router.handle(HTTP_HISTORY_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid request', entries: [] }
    return http.history(project)
  })

  router.handle(HTTP_HISTORY_CLEAR_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid request' }
    return http.clearHistory(project)
  })

  router.handle(FILES_RENAME_CHANNEL, async (project: unknown, path: unknown, newName: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string' || typeof newName !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return files.rename(project, path, newName)
  })

  router.handle(FILES_MOVE_CHANNEL, async (project: unknown, path: unknown, newParentDir: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string' || typeof newParentDir !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return files.move(project, path, newParentDir)
  })

  router.handle(FILES_DELETE_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return files.delete(project, path)
  })

  router.handle(FILES_DELETE_MANY_CHANNEL, async (project: unknown, paths: unknown) => {
    if (!isProjectEntry(project) || !isPathList(paths)) return { ok: false, error: 'Invalid request' }
    return files.deleteMany(project, paths)
  })

  router.handle(FILES_MKDIR_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    return files.mkdir(project, path)
  })

  router.handle(FILES_SEARCH_CHANNEL, async (project: unknown) => {
   if (!isProjectEntry(project)) return { ok: false, error: 'Invalid request', files: [] }
   return files.searchFiles(project)
 })

  router.handle(FILES_CONTENT_SEARCH_CHANNEL, async (project: unknown, query: unknown) => {
    if (!isProjectEntry(project) || !isContentSearchQuery(query)) {
      return { ok: false, error: 'Invalid request', hits: [], truncated: false }
    }
    return files.contentSearch(project, query)
  })

 router.handle(FILES_WATCH_CHANNEL, (project: unknown, paths: unknown) => {
    if (!isProjectEntry(project) || !isPathList(paths)) return { ok: false, error: 'Invalid request' }
    files.setWatched(project, paths)
    return { ok: true, error: null }
  })

  router.handle(FILES_REVEAL_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid request' }
    }
    if (project.kind === 'ssh') return { ok: false, error: 'Not available for SSH projects' }
    const abs = resolveWithinRootHost(project.dir, path)
    if (abs === null) return { ok: false, error: 'Path is outside the project' }
    let target = abs
    if (project.kind === 'wsl' && stripWslUncPrefix(target) !== null) {
      const distro = settings.get().wslDistro.trim() || (await listWslDistros())[0]
      if (distro === undefined) return { ok: false, error: 'WSL distro not found' }
      target = buildWslUncPath(distro, stripWslUncPrefix(target)!)
    }
    ipc.showItemInFolder(target)
    return { ok: true, error: null }
  })

  router.handle(SHELL_OPEN_EXTERNAL_CHANNEL, async (url: unknown) => {
    if (typeof url !== 'string' || !/^(https?:\/\/|mailto:)/i.test(url.trim())) {
      return { ok: false, error: 'Invalid url' }
    }
    try {
      await ipc.openExternal(url.trim())
      return { ok: true, error: null }
    } catch (err) {
      return { ok: false, error: errorMessage(err) }
    }
  })

  router.handle(ATTACHMENTS_PUT_CHANNEL, async (project: unknown, name: unknown, base64: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string' || typeof base64 !== 'string') {
      return { ok: false, error: 'Invalid request', name: '', isImage: false, ref: '', dataUrl: '' }
    }
    return putAttachment(project, settings.get(), name, base64)
  })

  router.handle(ATTACHMENTS_CHOOSE_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', name: '', isImage: false, ref: '', dataUrl: '' }
    return chooseAttachment(project, settings.get())
  })

  router.handle(KANBAN_BOARDS_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', boards: [] }
    return kanban.listBoards(project)
  })

  router.handle(KANBAN_BOARD_GET_CHANNEL, async (project: unknown, boardId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string') return { ok: false, error: 'Invalid request', board: null }
    return kanban.getBoard(project, boardId)
  })

  router.handle(KANBAN_BOARD_CREATE_CHANNEL, async (project: unknown, name: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string') return { ok: false, error: 'Invalid request', board: null }
    return kanban.createBoard(project, name)
  })

  router.handle(KANBAN_BOARD_RENAME_CHANNEL, async (project: unknown, boardId: unknown, name: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof name !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.renameBoard(project, boardId, name)
  })

  router.handle(KANBAN_BOARD_DELETE_CHANNEL, async (project: unknown, boardId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string') return { ok: false, error: 'Invalid request' }
    return kanban.deleteBoard(project, boardId)
  })

  router.handle(KANBAN_CARD_CREATE_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.cardCreate(project, boardId, input as KanbanCardCreateInput)
  })

  router.handle(KANBAN_CARD_UPDATE_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.cardUpdate(project, boardId, input as KanbanCardUpdateInput)
  })

  router.handle(KANBAN_CARD_DELETE_CHANNEL, async (project: unknown, boardId: unknown, cardId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof cardId !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.cardDelete(project, boardId, cardId)
  })

  router.handle(KANBAN_CARD_MOVE_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.cardMove(project, boardId, input as KanbanCardMoveInput)
  })

  router.handle(KANBAN_CARD_COMMENT_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.cardComment(project, boardId, input as KanbanCommentInput)
  })

  router.handle(KANBAN_COMMENT_UPDATE_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.commentUpdate(project, boardId, input as KanbanCommentUpdateInput)
  })

  router.handle(
    KANBAN_COMMENT_DELETE_CHANNEL,
    async (project: unknown, boardId: unknown, cardId: unknown, commentId: unknown) => {
      if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof cardId !== 'string' || typeof commentId !== 'string') {
        return { ok: false, error: 'Invalid request', board: null }
      }
      return kanban.commentDelete(project, boardId, cardId, commentId)
    }
  )

  router.handle(KANBAN_CHECKLIST_UPDATE_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.checklistUpdate(project, boardId, input as KanbanChecklistInput)
  })

  router.handle(KANBAN_COLUMN_CREATE_CHANNEL, async (project: unknown, boardId: unknown, name: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof name !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.columnCreate(project, boardId, name)
  })

  router.handle(KANBAN_COLUMN_RENAME_CHANNEL, async (project: unknown, boardId: unknown, columnId: unknown, name: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof columnId !== 'string' || typeof name !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.columnRename(project, boardId, columnId, name)
  })

  router.handle(KANBAN_COLUMN_DELETE_CHANNEL, async (project: unknown, boardId: unknown, columnId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof columnId !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.columnDelete(project, boardId, columnId)
  })

  router.handle(KANBAN_COLUMN_MOVE_CHANNEL, async (project: unknown, boardId: unknown, columnId: unknown, index: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof columnId !== 'string' || typeof index !== 'number') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.columnMove(project, boardId, columnId, index)
  })

  router.handle(KANBAN_COLUMN_CLEAR_CHANNEL, async (project: unknown, boardId: unknown, columnId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof columnId !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.columnClear(project, boardId, columnId)
  })

  router.handle(KANBAN_COLUMN_CARDS_MOVE_CHANNEL, async (project: unknown, boardId: unknown, input: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || input === null || typeof input !== 'object') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.columnCardsMove(project, boardId, input as KanbanColumnCardsMoveInput)
  })

  router.handle(KANBAN_WORKFLOW_SET_CHANNEL, async (project: unknown, boardId: unknown, columnId: unknown, text: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof columnId !== 'string' || typeof text !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.workflowSet(project, boardId, columnId, text)
  })

  router.handle(KANBAN_WORKFLOW_DELETE_CHANNEL, async (project: unknown, boardId: unknown, columnId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string' || typeof columnId !== 'string') {
      return { ok: false, error: 'Invalid request', board: null }
    }
    return kanban.workflowDelete(project, boardId, columnId)
  })

  router.handle(KANBAN_WORKFLOW_EXPORT_CHANNEL, async (project: unknown, boardId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string') return { ok: false, error: 'Invalid request', path: '' }
    return kanban.exportWorkflows(project, boardId)
  })

  router.handle(KANBAN_WORKFLOW_IMPORT_CHANNEL, async (project: unknown, boardId: unknown) => {
    if (!isProjectEntry(project) || typeof boardId !== 'string') return { ok: false, error: 'Invalid request', board: null }
    return kanban.importWorkflows(project, boardId)
  })

  router.handle(KANBAN_ATTACHMENT_PUT_CHANNEL, async (project: unknown, name: unknown, base64: unknown) => {
    if (!isProjectEntry(project) || typeof name !== 'string' || typeof base64 !== 'string') {
      return { ok: false, error: 'Invalid request', name: '', path: '' }
    }
    return kanban.putAttachment(project, name, base64)
  })

  router.handle(KANBAN_ATTACHMENT_GET_CHANNEL, async (project: unknown, path: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string') {
      return { ok: false, error: 'Invalid request', dataUrl: '' }
    }
    return kanban.getAttachment(project, path)
  })

  router.handle(KANBAN_THEME_LIST_CHANNEL, () => kanbanThemes.list())

  router.handle(KANBAN_THEME_IMPORT_CHANNEL, async () => kanbanThemes.importWithDialog())

  router.handle(KANBAN_THEME_IMPORT_DATA_CHANNEL, (json: unknown) => {
    if (typeof json !== 'string' || json.trim().length === 0) {
      return { ok: false, error: 'Invalid request', themes: [], imported: 0, skipped: 0 }
    }
    return kanbanThemes.importFromJson(json)
  })

  router.handle(KANBAN_THEME_EXPORT_CHANNEL, async (id: unknown) => {
    if (typeof id !== 'string' || id.trim().length === 0) return { ok: false, error: 'Invalid request', path: '' }
    return kanbanThemes.exportWithDialog(id.trim())
  })

  router.handle(KANBAN_THEME_EXPORT_DATA_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.trim().length === 0) return { ok: false, error: 'Invalid request', name: '', json: '' }
    return kanbanThemes.exportToJson(id.trim())
  })

  router.handle(KANBAN_THEME_DELETE_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.trim().length === 0) return { ok: false, error: 'Invalid request', themes: [] }
    const result = kanbanThemes.remove(id.trim())
    if (result.ok && settings.get().kanbanTheme === id.trim()) settings.set({ kanbanTheme: KANBAN_DEFAULT_THEME_ID })
    return result
  })

  router.handle(SOUNDS_READ_CHANNEL, (path: unknown) => {
    return readSoundFile(typeof path === 'string' ? path : '')
  })

  router.handle(SOUNDS_CHOOSE_CHANNEL, () => chooseSoundFile())

  router.handle(SOUNDS_UPLOAD_CHANNEL, (name: unknown, base64: unknown) => {
    if (typeof name !== 'string' || typeof base64 !== 'string') return { ok: false, error: 'Invalid request', path: '' }
    return saveSoundFile(name, base64, join(ipc.userDataPath, 'sounds'))
  })

  router.handle(FS_LIST_DIR_CHANNEL, (path: unknown) => {
    if (typeof path !== 'string' || path.trim().length === 0) return listHostDir(hostBrowseRoot())
    return listHostDir(path)
  })

  router.handle(TELEGRAM_SET_TOKEN_CHANNEL, (token: unknown) => {
    if (typeof token !== 'string') return { ok: false, error: 'Invalid token' }
    notifications?.tokenStore.write(token)
    // Демон получил hello до сохранения токена — обновить на живом канале (фоновые уведомления).
    if (token.trim().length > 0) getDaemonClient()?.sendTelegramToken(token)
    return { ok: true, error: null }
  })

  router.handle(TELEGRAM_TOKEN_STATUS_CHANNEL, () => ({ configured: (notifications?.tokenStore.read() ?? null) !== null }))

  router.handle(TELEGRAM_TEST_CHANNEL, async (chatId: unknown, token: unknown) => {
    const id = typeof chatId === 'string' ? chatId : ''
    const key = typeof token === 'string' && token.trim().length > 0 ? token : (notifications?.tokenStore.read() ?? '')
    return { error: await sendTestTelegram(id, key) }
  })

  router.handle(TELEGRAM_TOGGLE_SESSION_CHANNEL, (hostId: unknown, enabled: unknown) => {
    if (typeof hostId !== 'string' || typeof enabled !== 'boolean') return { ok: false, error: 'Invalid arguments' }
    const done = notifications?.bridge.setTelegramEnabledByHost(hostId, enabled) ?? false
    if (done) persistSessionToggles(settings, piHost, hostId, { telegram: enabled })
    return done ? { ok: true, error: null } : { ok: false, error: 'Session not found' }
  })

  router.handle(REMOTE_SHARE_SESSION_CHANNEL, (hostId: unknown, shared: unknown) => {
    if (typeof hostId !== 'string' || typeof shared !== 'boolean') return { ok: false, error: 'Invalid arguments' }
    const done = notifications?.bridge.setSharedByHost(hostId, shared) ?? false
    if (done) persistSessionToggles(settings, piHost, hostId, { shared })
    return done ? { ok: true, error: null } : { ok: false, error: 'Session not found' }
  })

  router.handle(
    REMOTE_STATUS_CHANNEL,
    () => notifications?.bridge.connectionInfo() ?? { running: false, port: 0, pin: '', lanAddresses: [], error: null }
  )

  router.handle(REMOTE_RETRY_CHANNEL, () => notifications?.bridge.retryNow() ?? false)

  router.handle(REMOTE_CHECK_PORT_CHANNEL, async (port: unknown) => {
    const p = typeof port === 'number' && Number.isFinite(port) ? Math.round(port) : NaN
    if (p < 1 || p > 65535) return { busy: true }
    // Порт, который уже слушает собственный мост PiWright, для проверки НЕ занят (баг 7):
    // внешний конфликт исключён — сокет держим мы сами.
    const info = notifications?.bridge.connectionInfo()
    if (info !== undefined && info.running && info.port === p) return { busy: false }
    return { busy: await isPortBusy(p) }
  })

  router.handle(MODELS_LIST_CHANNEL, async (backend: unknown, serverId: unknown) => {
    if (backend !== 'native' && backend !== 'wsl' && backend !== 'ssh') {
      return { ok: false, error: 'Invalid request', file: '', exists: false, doc: null }
    }
    if (backend === 'ssh' && typeof serverId !== 'string') {
      return { ok: false, error: 'Invalid request', file: '', exists: false, doc: null }
    }
    return listModels(backend, settings.get(), undefined, typeof serverId === 'string' ? serverId : undefined)
  })

  router.handle(MODELS_SAVE_CHANNEL, async (backend: unknown, doc: unknown, serverId: unknown) => {
    if (backend !== 'native' && backend !== 'wsl' && backend !== 'ssh') return { ok: false, error: 'Invalid request' }
    if (backend === 'ssh' && typeof serverId !== 'string') return { ok: false, error: 'Invalid request' }
    return saveModels(backend, settings.get(), doc, undefined, typeof serverId === 'string' ? serverId : undefined)
  })

  router.handle(MODELS_REVEAL_CHANNEL, async (backend: unknown, serverId: unknown) => {
    if (backend !== 'native' && backend !== 'wsl' && backend !== 'ssh') return { ok: false, error: 'Invalid request' }
    return revealModelsFile(backend, settings.get(), (path) => ipc.openPath(path), undefined, typeof serverId === 'string' ? serverId : undefined)
  })

  router.handle(MODELS_REFRESH_CHANNEL, () => piHost.refreshCatalogs())

  router.handle(MCP_LIST_CHANNEL, async (project: unknown, scope: unknown) => {
    if (!isProjectEntry(project) || (scope !== 'user' && scope !== 'project')) {
      return { ok: false, error: 'Invalid request', file: '', exists: false, servers: [] }
    }
    return listMcpServers(project, scope, settings.get())
  })

  router.handle(MCP_SAVE_CHANNEL, async (project: unknown, scope: unknown, servers: unknown) => {
    if (!isProjectEntry(project) || (scope !== 'user' && scope !== 'project') || !Array.isArray(servers)) {
      return { ok: false, error: 'Invalid request' }
    }
    return saveMcpServers(project, scope, settings.get(), servers)
  })

  router.handle(MCP_PROBE_CHANNEL, async (project: unknown, scope: unknown, name: unknown) => {
    if (!isProjectEntry(project) || (scope !== 'user' && scope !== 'project') || typeof name !== 'string') {
      return { ok: false, error: 'Invalid request', toolCount: 0, serverError: null }
    }
    return probeMcpServer(project, scope, settings.get(), name)
  })

  const gitlab = new GitLabService(() => settings.get())

  router.handle(GITLAB_PROBE_CHANNEL, async (project: unknown) => {
    if (project === null) return probeGlab(null, settings.get())
    if (!isProjectEntry(project)) return glabErrorResult(GLAB_BAD_PROJECT)
    return probeGlab(project, settings.get())
  })

  const gitlabRepo = (value: unknown): { ok: true; repo: string | undefined } | { ok: false } => {
    if (value === null || value === undefined || value === '') return { ok: true, repo: undefined }
    const repo = parseRepo(value)
    return repo === undefined ? { ok: false } : { ok: true, repo }
  }

  router.handle(GITLAB_MR_LIST_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, items: [], error: GLAB_BAD_PROJECT }
    const parsed = gitlabRepo(repo)
    if (!parsed.ok) return { ok: false, items: [], error: 'Invalid repository.' }
    return listMergeRequests(gitlab, project, parsed.repo)
  })

  router.handle(GITLAB_CI_LIST_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, items: [], error: GLAB_BAD_PROJECT }
    const parsed = gitlabRepo(repo)
    if (!parsed.ok) return { ok: false, items: [], error: 'Invalid repository.' }
    return listPipelines(gitlab, project, parsed.repo)
  })

  const gitlabIid = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER) {
      return String(value).length <= 16 ? value : null
    }
    if (typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value)) return Number(value)
    return null
  }

  const emptyView = (error: string) => ({ ok: false, detail: null, comments: [], error, commentsError: null, pipelines: [] })
  const emptyAction = (error: string) => ({ ok: false, error, stdout: '', stderr: '' })

  router.handle(GITLAB_MR_VIEW_CHANNEL, async (project: unknown, iid: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyView(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    if (!parsed.ok) return emptyView('Invalid repository.')
    if (id === null) return emptyView('Invalid request.')
    return viewMergeRequest(gitlab, project, parsed.repo, id)
  })

  router.handle(GITLAB_MR_MERGE_CHANNEL, async (project: unknown, iid: unknown, options: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    const flags = options !== null && typeof options === 'object' && !Array.isArray(options) ? (options as Record<string, unknown>) : null
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (
      id === null ||
      flags === null ||
      typeof flags['squash'] !== 'boolean' ||
      typeof flags['removeSourceBranch'] !== 'boolean' ||
      typeof flags['autoMerge'] !== 'boolean'
    ) {
      return emptyAction('Invalid request.')
    }
    return mergeMergeRequest(gitlab, project, parsed.repo, id, {
      squash: flags['squash'],
      removeSourceBranch: flags['removeSourceBranch'],
      autoMerge: flags['autoMerge']
    })
  })

  router.handle(GITLAB_MR_CANCEL_AUTO_MERGE_CHANNEL, async (project: unknown, iid: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (id === null) return emptyAction('Invalid request.')
    return cancelAutoMerge(gitlab, project, parsed.repo, id)
  })

  router.handle(GITLAB_MR_APPROVE_CHANNEL, async (project: unknown, iid: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (id === null) return emptyAction('Invalid request.')
    return approveMergeRequest(gitlab, project, parsed.repo, id)
  })

  const emptyDiff = (error: string) => ({ ok: false, files: [], error })
  const gitlabCheckoutOn = (project: ProjectEntry): boolean => {
    const current = settings.get()
    return advancedFlag(current, project, 'gitlabEnabled') && advancedFlag(current, project, 'gitlabCheckoutDiff')
  }

  router.handle(GITLAB_MR_CHECKOUT_CHANNEL, async (project: unknown, iid: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (id === null) return emptyAction('Invalid request.')
    if (!gitlabCheckoutOn(project)) return emptyAction('Checkout and diff are disabled.')
    return checkoutMergeRequest(gitlab, project, parsed.repo, id)
  })

  router.handle(GITLAB_MR_DIFF_CHANNEL, async (project: unknown, iid: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyDiff(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    if (!parsed.ok) return emptyDiff('Invalid repository.')
    if (id === null) return emptyDiff('Invalid request.')
    if (!gitlabCheckoutOn(project)) return emptyDiff('Checkout and diff are disabled.')
    return diffMergeRequest(gitlab, project, parsed.repo, id)
  })

  router.handle(GITLAB_MR_NOTE_CHANNEL, async (project: unknown, iid: unknown, message: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(iid)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (id === null || typeof message !== 'string' || message.trim().length === 0) return emptyAction('Invalid request.')
    return commentMergeRequest(gitlab, project, parsed.repo, id, message.trim())
  })

  const emptyCreate = (error: string) => ({ ok: false, iid: null, error, stdout: '', stderr: '' })
  const emptyBranch = (error: string) => ({ ok: false, branch: null, error })

  router.handle(GITLAB_MR_CREATE_CHANNEL, async (project: unknown, options: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyCreate(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const create = parseCreateMrOptions(options)
    if (!parsed.ok) return emptyCreate('Invalid repository.')
    if (create === null) return emptyCreate('Invalid request.')
    return createMergeRequest(gitlab, project, parsed.repo, create)
  })

  router.handle(GITLAB_REPO_DEFAULT_CHANNEL, async (project: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyBranch(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    if (!parsed.ok) return emptyBranch('Invalid repository.')
    return defaultBranchOf(gitlab, project, parsed.repo)
  })

  const emptyCi = (error: string) => ({ ok: false, pipeline: null, error })
  const emptyTrace = (error: string) => ({ ok: false, text: '', truncated: false, error })
  const emptyArtifact = (error: string | null, canceled = false) => ({ ok: false, canceled, path: null, error })

  router.handle(GITLAB_CI_GET_CHANNEL, async (project: unknown, pipelineId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyCi(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(pipelineId)
    if (!parsed.ok) return emptyCi('Invalid repository.')
    if (id === null) return emptyCi('Invalid request.')
    return viewPipeline(gitlab, project, parsed.repo, id)
  })

  router.handle(GITLAB_CI_TRACE_CHANNEL, async (project: unknown, pipelineId: unknown, jobId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyTrace(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const pipeline = gitlabIid(pipelineId)
    const job = gitlabIid(jobId)
    if (!parsed.ok) return emptyTrace('Invalid repository.')
    if (pipeline === null || job === null) return emptyTrace('Invalid request.')
    return traceJob(gitlab, project, parsed.repo, pipeline, job)
  })

  router.handle(GITLAB_CI_RETRY_CHANNEL, async (project: unknown, jobId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const job = gitlabIid(jobId)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (job === null) return emptyAction('Invalid request.')
    return retryJob(gitlab, project, parsed.repo, job)
  })

  router.handle(GITLAB_CI_CANCEL_JOB_CHANNEL, async (project: unknown, jobId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const job = gitlabIid(jobId)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (job === null) return emptyAction('Invalid request.')
    return cancelJob(gitlab, project, parsed.repo, job)
  })

  router.handle(GITLAB_CI_CANCEL_PIPELINE_CHANNEL, async (project: unknown, pipelineId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const id = gitlabIid(pipelineId)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (id === null) return emptyAction('Invalid request.')
    return cancelPipeline(gitlab, project, parsed.repo, id)
  })

  router.handle(GITLAB_CI_TRIGGER_CHANNEL, async (project: unknown, jobId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyAction(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const job = gitlabIid(jobId)
    if (!parsed.ok) return emptyAction('Invalid repository.')
    if (job === null) return emptyAction('Invalid request.')
    return triggerJob(gitlab, project, parsed.repo, job)
  })

  router.handle(GITLAB_CI_ARTIFACTS_CHANNEL, async (project: unknown, pipelineId: unknown, jobId: unknown, repo: unknown) => {
    if (!isProjectEntry(project)) return emptyArtifact(GLAB_BAD_PROJECT)
    const parsed = gitlabRepo(repo)
    const pipeline = gitlabIid(pipelineId)
    const job = gitlabIid(jobId)
    if (!parsed.ok) return emptyArtifact('Invalid repository.')
    if (pipeline === null || job === null) return emptyArtifact('Invalid request.')
    const picked = await ipc.chooseDirectory()
    if (picked.canceled || picked.paths.length === 0 || picked.paths[0] === undefined) return emptyArtifact(null, true)
    return downloadJobArtifacts(gitlab, project, parsed.repo, pipeline, job, picked.paths[0])
  })

  router.handle(MCP_REVEAL_CHANNEL, async (project: unknown, scope: unknown) => {
    if (!isProjectEntry(project) || (scope !== 'user' && scope !== 'project')) return { ok: false, error: 'Invalid request' }
    return revealMcpFile(project, scope, settings.get(), (path) => ipc.openPath(path))
  })

  router.handle(SKILLS_LIST_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', skills: [] }
    return listSkills(project, settings.get())
  })

  router.handle(SKILLS_TOGGLE_CHANNEL, async (project: unknown, path: unknown, enabled: unknown) => {
    if (!isProjectEntry(project) || typeof path !== 'string' || typeof enabled !== 'boolean') {
      return { ok: false, error: 'Invalid request' }
    }
    return toggleSkill(project, settings.get(), path, enabled)
  })

  router.handle(SKILLS_REVEAL_CHANNEL, async (project: unknown, source: unknown) => {
    if (!isProjectEntry(project) || (source !== 'user' && source !== 'project')) return { ok: false, error: 'Invalid request' }
    return revealSkillsFolder(project, settings.get(), source, (path) => ipc.openPath(path))
  })

  router.handle(TERM_PROFILES_CHANNEL, async (project: unknown) => {
    if (!isProjectEntry(project)) {
      return { ok: false, error: 'Invalid project', profiles: [], defaultProfileId: null }
    }
    const avail = await profileAvailability(settings.get(), project)
    return { ok: true, error: null, ...terminals.profiles(project, avail) }
  })

  router.handle(TERM_CREATE_CHANNEL, async (project: unknown, profileId: unknown, serverId: unknown) => {
    if (!isProjectEntry(project)) return { ok: false, error: 'Invalid project', terminal: null }
    const avail = await profileAvailability(settings.get(), project)
    const requested = isProfileId(profileId) ? profileId : null
    let sshTarget: { server: SshServerEntry; cwd: string } | null = null
    if ((requested ?? defaultProfileId(project.kind, avail)) === 'ssh') {
      const requestedServer = typeof serverId === 'string' && serverId.length > 0 ? serverId : null
      sshTarget = await resolveSshTerminalTarget(project, avail, settings.get().sshServers, requestedServer, (server) =>
        getSshService().homeDir(server)
      )
      if (sshTarget === null) return { ok: false, error: 'Profile is not available', terminal: null }
    }
    const terminal = await terminals.create(project, requested, avail, sshTarget)
    if (terminal === null) return { ok: false, error: 'Profile is not available', terminal: null }
    return { ok: true, error: null, terminal }
  })

  router.handle(TERM_CLOSE_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request' }
    terminals.close(id)
    return { ok: true, error: null }
  })

  router.handle(TERM_INPUT_CHANNEL, (id: unknown, data: unknown) => {
    if (typeof id !== 'string' || typeof data !== 'string') return
    terminals.input(id, data)
  })

  router.handle(TERM_RESIZE_CHANNEL, (id: unknown, cols: unknown, rows: unknown) => {
    if (typeof id !== 'string' || typeof cols !== 'number' || typeof rows !== 'number') return
    terminals.resize(id, cols, rows)
  })

  router.handle(BROWSER_CREATE_CHANNEL, (url: unknown, profileId: unknown) => {
    if (typeof url !== 'string' || url.trim().length === 0) return { ok: false, error: 'Invalid request', tab: null }
    if (profileId !== undefined && (typeof profileId !== 'string' || profileId.length === 0 || !browserProfiles.exists(profileId))) {
      return { ok: false, error: 'Unknown profile', tab: null }
    }
    const tab = browser.create(url.trim(), typeof profileId === 'string' ? profileId : 'default')
    return tab === null ? { ok: false, error: 'Browser is not available', tab: null } : { ok: true, error: null, tab }
  })

  router.handle(BROWSER_CLOSE_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request' }
    browser.close(id)
    return { ok: true, error: null }
  })

  router.handle(BROWSER_ACTIVATE_CHANNEL, (id: unknown) => {
    if (id !== null && (typeof id !== 'string' || id.length === 0)) return { ok: false, error: 'Invalid request' }
    return browser.activate(typeof id === 'string' ? id : null)
      ? { ok: true, error: null }
      : { ok: false, error: 'Unknown tab' }
  })

  router.handle(BROWSER_NAVIGATE_CHANNEL, (id: unknown, url: unknown) => {
    if (typeof id !== 'string' || typeof url !== 'string' || url.trim().length === 0) return { ok: false, error: 'Invalid request' }
    return browser.navigate(id, url.trim()) ? { ok: true, error: null } : { ok: false, error: 'Unknown tab' }
  })

  router.handle(BROWSER_BACK_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string') return { ok: false, error: 'Invalid request' }
    return browser.back(id) ? { ok: true, error: null } : { ok: false, error: 'Unknown tab' }
  })

  router.handle(BROWSER_FORWARD_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string') return { ok: false, error: 'Invalid request' }
    return browser.forward(id) ? { ok: true, error: null } : { ok: false, error: 'Unknown tab' }
  })

  router.handle(BROWSER_RELOAD_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string') return { ok: false, error: 'Invalid request' }
    return browser.reload(id) ? { ok: true, error: null } : { ok: false, error: 'Unknown tab' }
  })

  router.handle(BROWSER_SET_BOUNDS_CHANNEL, (id: unknown, rect: unknown) => {
    if (typeof id !== 'string' || rect === null || typeof rect !== 'object' || Array.isArray(rect)) return
    const r = rect as Record<string, unknown>
    const { x, y, width, height } = r
    if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return
    if (![x, y, width, height].every(Number.isFinite)) return
    browser.setBounds(id, { x, y, width, height })
  })

  router.handle(BROWSER_MUTE_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request' }
    return browser.toggleMute(id) ? { ok: true, error: null } : { ok: false, error: 'Unknown tab' }
  })

  router.handle(BROWSER_SET_ZOOM_CHANNEL, (id: unknown, percent: unknown) => {
    if (typeof id !== 'string' || id.length === 0 || typeof percent !== 'number' || !Number.isFinite(percent)) {
      return { ok: false, error: 'Invalid request', level: null }
    }
    const applied = browser.setZoomPercent(id, percent)
    return applied === null ? { ok: false, error: 'Unknown tab', level: null } : { ok: true, error: null, level: applied }
  })

  router.handle(BROWSER_ZOOM_STEP_CHANNEL, (id: unknown, action: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request', level: null }
    if (action !== 'in' && action !== 'out' && action !== 'reset') return { ok: false, error: 'Invalid request', level: null }
    const applied = browser.zoomStep(id, action)
    return applied === null ? { ok: false, error: 'Unknown tab', level: null } : { ok: true, error: null, level: applied }
  })

  router.handle(BROWSER_GET_ZOOM_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request', level: null }
    const level = browser.zoomLevel(id)
    return level === null ? { ok: false, error: 'Unknown tab', level: null } : { ok: true, error: null, level }
  })

  router.handle(BROWSER_DEVTOOLS_TOGGLE_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request', open: null }
    const open = browser.toggleDevTools(id)
    return open === null ? { ok: false, error: 'Unknown tab', open: null } : { ok: true, error: null, open }
  })

  router.handle(BROWSER_INSPECT_SET_CHANNEL, (id: unknown, on: unknown) => {
    if (typeof id !== 'string' || id.length === 0 || typeof on !== 'boolean') return { ok: false, error: 'Invalid request', on: null }
    return browserInspect.set(id, on)
  })

  router.handle(BROWSER_CAPTURE_CHANNEL, (id: unknown, clip: unknown) => {
    const parsed = parseCaptureClip(clip)
    if (typeof id !== 'string' || id.length === 0 || parsed === 'bad') {
      return { ok: false, error: 'Invalid request', data: '', width: 0, height: 0, multiplier: 1 }
    }
    return browserDraw.capture(id, parsed)
  })

  router.handle(BROWSER_SET_DEVTOOLS_BOUNDS_CHANNEL, (rect: unknown) => {
    if (rect === null || typeof rect !== 'object' || Array.isArray(rect)) return
    const r = rect as Record<string, unknown>
    const { x, y, width, height } = r
    if (typeof x !== 'number' || typeof y !== 'number' || typeof width !== 'number' || typeof height !== 'number') return
    if (![x, y, width, height].every(Number.isFinite)) return
    browser.setDevToolsBounds({ x, y, width, height })
  })

  router.handle(BROWSER_LIST_CHANNEL, () => ({ ok: true, error: null, tabs: browser.list(), closedCount: browser.closedCount() }))

  router.handle(BROWSER_CDP_ENDPOINT_CHANNEL, () => browserCdp?.endpoint() ?? null)

  router.handle(BROWSER_HISTORY_SEARCH_CHANNEL, (profileId: unknown, query: unknown, limit: unknown) => {
    if (typeof profileId !== 'string' || profileId.length === 0 || typeof query !== 'string') {
      return { ok: false, error: 'Invalid request', visits: [] }
    }
    const max = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : undefined
    return { ok: true, error: null, visits: browserHistory.search(profileId, query, max) }
  })

  router.handle(BROWSER_SUGGEST_CHANNEL, (profileId: unknown, query: unknown, limit: unknown) => {
    if (typeof profileId !== 'string' || profileId.length === 0 || typeof query !== 'string') {
      return { ok: false, error: 'Invalid request', suggestions: [] }
    }
    const max = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), 200) : undefined
    return { ok: true, error: null, suggestions: rankSuggestions(browserHistory.entries(profileId), query, max) }
  })

  router.handle(BROWSER_REOPEN_CHANNEL, () => {
    const tab = browser.reopenLast()
    return tab === null ? { ok: false, error: 'No closed tabs', tab: null } : { ok: true, error: null, tab }
  })

  router.handle(BROWSER_PROFILES_LIST_CHANNEL, () => ({ ok: true, error: null, profiles: browserProfiles.list() }))

  router.handle(BROWSER_PROFILES_CREATE_CHANNEL, (name: unknown) => {
    if (typeof name !== 'string') return { ok: false, error: 'Invalid request', profile: null }
    const profile = browserProfiles.create(name)
    return profile === null
      ? { ok: false, error: 'Profile name is empty', profile: null }
      : { ok: true, error: null, profile }
  })

  router.handle(BROWSER_PROFILES_DELETE_CHANNEL, (id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) return { ok: false, error: 'Invalid request' }
    if (!browserProfiles.exists(id)) return { ok: false, error: 'Unknown profile' }
    browser.closeTabsOfProfile(id)
    clearBrowserPartition(id)
    browserHistory.remove(id)
    browserZoom.remove(id)
    return browserProfiles.delete(id)
      ? { ok: true, error: null }
      : { ok: false, error: 'The default profile cannot be deleted' }
  })

  router.handle(BROWSER_IMPORT_FILE_CHANNEL, async (profileId: unknown, filePath: unknown) => {
    if (typeof profileId !== 'string' || profileId.length === 0 || !browserProfiles.exists(profileId)) {
      return { ok: false, error: 'Unknown profile', imported: 0, skipped: 0, warnings: [] }
    }
    let path = typeof filePath === 'string' ? filePath.trim() : ''
    if (path === '') {
      const picked = await optionalElectron()?.dialog.showOpenDialog({
        properties: ['openFile'],
        filters: [
          { name: 'Cookies (Netscape, JSON)', extensions: ['txt', 'json', 'cookies'] },
          { name: 'All files', extensions: ['*'] }
        ]
      })
      if (picked === undefined || picked.canceled || picked.filePaths.length === 0) {
        return { ok: false, error: 'Canceled', imported: 0, skipped: 0, warnings: [] }
      }
      path = picked.filePaths[0] ?? ''
    }
    try {
      const text = readFileSync(path, 'utf8')
      const { cookies } = parseCookieFile(text)
      const { imported, skipped } = await importCookiesToSession(profileId, cookies)
      return { ok: true, error: null, imported, skipped, warnings: [] }
    } catch (error) {
      return { ok: false, error: errorMessage(error), imported: 0, skipped: 0, warnings: [] }
    }
  })

  router.handle(BROWSER_IMPORT_SOURCES_CHANNEL, () => {
    try {
      return { ok: true, error: null, sources: listBrowserImportSources() }
    } catch (error) {
      return { ok: false, error: errorMessage(error), sources: [] }
    }
  })

  router.handle(BROWSER_IMPORT_CHROME_CHANNEL, async (profileId: unknown, sourceDir: unknown) => {
    if (typeof profileId !== 'string' || profileId.length === 0 || !browserProfiles.exists(profileId)) {
      return { ok: false, error: 'Unknown profile', imported: 0, skipped: 0, warnings: [] }
    }
    if (typeof sourceDir !== 'string' || sourceDir.trim().length === 0) {
      return { ok: false, error: 'Invalid request', imported: 0, skipped: 0, warnings: [] }
    }
    try {
      const { cookies, warnings } = await readChromeCookies(sourceDir.trim())
      const { imported, skipped } = await importCookiesToSession(profileId, cookies)
      return { ok: true, error: null, imported, skipped, warnings }
    } catch (error) {
      return { ok: false, error: errorMessage(error), imported: 0, skipped: 0, warnings: [] }
    }
  })
}

async function chooseDefaultPath(kind: BackendMode, settings: Settings): Promise<string | undefined> {
  if (kind === 'native') return homedir()
  const distro = settings.wslDistro.trim() || (await listWslDistros())[0]
  if (distro === undefined) return undefined
  const home = await resolveWslHome(distro)
  return win32.join(`\\\\wsl.localhost\\${distro}`, home ?? '\\')
}
